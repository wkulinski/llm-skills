// Admission and process evidence extend the existing private index state. The
// admission lock is never an issue lease and is never held during backend work.
import {AsyncLocalStorage} from "node:async_hooks";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync} from "node:fs";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {performance} from "node:perf_hooks";
import {withLock} from "./lock.mjs";
import {INDEX_STORAGE_VERSION} from "./config.mjs";
import {agentPaths, prepareAgentDirectories} from "./agent-runtime.mjs";
import {assertLocksHeld, assertNotAborted, isAborted, taskLockLifelines} from "./signals.mjs";
import {beginPhase, phase, progressLog} from "./progress.mjs";

export const INDEX_GENERATION = "MULTIENV_INDEX_GENERATION";
export const INDEX_TICKET = "MULTIENV_INDEX_TICKET";
const ROOT = "MULTIENV_INDEX_ROOT", NONCE = "MULTIENV_INDEX_LAUNCH";
const GENERATION = INDEX_GENERATION;

export function createIndexControl({registry, paths}, configuration) {
    const operation = new AsyncLocalStorage();

    function indexControl(directoryPath) {
        const root = path.resolve(directoryPath);
        const issue = configuration.issueFromAlias(path.basename(root));
        if (path.dirname(root) !== paths.worktrees || issue === null) {
            throw new Error("Index control requires an issue worktree of the managing checkout.");
        }
        return {root, issue, filename: registry.indexStatePath(paths, issue),
            lock: path.join(paths.locks, `issue-${issue}-admission.lock`), installation: paths.main};
    }

    function read(control) {
        if (!existsSync(control.filename)) { return {issue: control.issue, status: "missing", storageVersion: INDEX_STORAGE_VERSION}; }
        const stat = lstatSync(control.filename);
        if (!stat.isFile() || stat.isSymbolicLink()) { throw new Error("Index admission state must be a regular file."); }
        const state = JSON.parse(readFileSync(control.filename, "utf8"));
        return state.storageVersion === INDEX_STORAGE_VERSION ? state : {issue: control.issue, status: "missing", storageVersion: INDEX_STORAGE_VERSION};
    }

    function save(control, state) {
        registry.atomicWrite(control.filename, `${JSON.stringify({...state, storageVersion: INDEX_STORAGE_VERSION, updatedAt: new Date().toISOString()}, null, 2)}\n`);
    }

    async function indexAdmission(root, callback, {reportWait = true} = {}) {
        const control = indexControl(root);
        mkdirSync(path.dirname(control.lock), {recursive: true, mode: 0o700});
        return withLock(control.lock, "exclusive", async () => {
            const state = read(control);
            const before = JSON.stringify(state);
            if (state.path && state.path !== root) { throw new Error("Index state belongs to another worktree."); }
            const installation = lstatSync(control.installation);
            const identity = {root: control.installation, device: installation.dev, inode: installation.ino};
            if (state.installation && Object.entries(state.installation).some(([key, value]) => identity[key] !== value)) {
                throw new Error("Index admission belongs to another installation.");
            }
            state.installation = identity;
            state.path = root;
            const result = await callback(state, control);
            if (JSON.stringify(state) !== before || !existsSync(control.filename)) { save(control, state); }
            return result;
        }, {reportWait});
    }

    function birth(root) {
        const stat = lstatSync(root, {throwIfNoEntry: false});
        if (!stat) { return null; }
        if (!stat.isDirectory() || stat.isSymbolicLink()) { throw new Error("Index root must be a real directory."); }
        return {device: stat.dev, inode: stat.ino};
    }

    function ensureIndexGeneration(state, root) {
        const current = birth(root);
        if (!current) { return null; }
        if (!state.generation || current.device !== state.generation.device || current.inode !== state.generation.inode) {
            if ((state.actors ?? []).some(actor => actor.pid && sameProcess(actor))) { throw new Error("Previous index generation still owns runtime processes."); }
            Object.assign(state, {generation: {...current, id: randomUUID()}, status: "missing", project: null, ticket: null, builder: null, actors: []});
        }
        return state.generation.id;
    }

    function processIdentity(pid) {
        try {
            const location = `/proc/${pid}`;
            const uid = statSync(location).uid;
            const parse = () => {
                const text = readFileSync(`${location}/stat`, "utf8");
                const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
                // Linux sched.h PF_EXITING=0x4; /proc stat field 9 is task flags.
                // Exiting is still alive until zombie/absence, so it remains in the
                // barrier but must not be signaled or required to retain an mm/env.
                return {started: fields[19], state: fields[0], parent: Number(fields[1]), exiting: Boolean(Number(fields[6]) & 0x4)};
            };
            const before = parse();
            if (before.state === "Z" || before.state === "X") { return null; }
            const after = parse();
            if (before.started !== after.started) { throw new Error("Process identity changed during inspection."); }
            if (after.state === "Z" || after.state === "X") { return null; }
            return {pid: Number(pid), uid, started: after.started, parent: after.parent, exiting: after.exiting};
        } catch (error) {
            if (["ENOENT", "ESRCH"].includes(error.code)) { return null; }
            throw error;
        }
    }

    function sameProcess(fact) {
        const current = processIdentity(fact.pid);
        if (!current) { return null; }
        // A different birth time proves the registered process ended. Leave the
        // recycled PID alone; launch nonces still identify any surviving children.
        if (current.started !== fact.started) { return null; }
        if (current.uid !== fact.uid) { throw new Error("Private process identity changed; no signal sent."); }
        if (current.exiting) { return current; }
        return fact.paths ? processWithPaths(fact, current) : current;
    }

    function rereadProcess(fact) {
        const after = processIdentity(fact.pid);
        if (!after || after.started !== fact.started) { return null; }
        if (after.uid !== fact.uid) { throw new Error("Private process identity changed; no signal sent."); }
        return after;
    }

    function processWithPaths(fact, current) {
        let environment;
        try { environment = readFileSync(`/proc/${fact.pid}/environ`, "utf8").split("\0"); }
        catch (error) {
            if (["ENOENT", "ESRCH"].includes(error.code)) { return null; }
            if (error.code !== "EACCES") { throw error; }
            const after = rereadProcess(fact);
            if (!after || after.exiting) { return after; }
            throw error;
        }
        if (Object.entries(fact.paths).some(([key, value]) => !environment.includes(`${key}=${value}`))) {
            const after = processIdentity(fact.pid);
            if (!after) { return null; }
            if (after.uid === fact.uid && after.started === fact.started && after.exiting) { return after; }
            throw new Error("Private process paths changed; no signal sent.");
        }
        return rereadProcess(fact) ? current : null;
    }

    function validRoot(state, root, generation) {
        const current = birth(root);
        return Boolean(current && state.generation?.id === generation && current.device === state.generation.device && current.inode === state.generation.inode);
    }

    function allowed(state, root, expected) {
        const generation = ensureIndexGeneration(state, root);
        if (!generation || expected && generation !== expected) { throw new Error("Stale index generation; backend start refused."); }
        const capability = operation.getStore() ?? process.env.MULTIENV_INDEX_OPERATION;
        if (state.intent && (state.intent.id !== capability || state.intent.finished || state.intent.operation !== "destroy")) { throw new Error(`Index admission closed for ${state.intent.operation}.`); }
        if (state.intent) {
            const owner = sameProcess(state.intent.owner);
            // A capability is valid only inside the owning operation's process tree.
            let pid = process.pid;
            while (pid && pid !== owner?.pid) { pid = processIdentity(pid)?.parent; }
            if (!owner || !pid) { throw new Error("Index operation owner cannot be confirmed."); }
        }
        return generation;
    }

    // Record before releasing admission. A native child cannot escape the barrier
    // by daemonizing: all descendants inherit the private launch nonce and paths.
    async function runIndexProcess(root, backend, command, args, {capture = false, environment = process.env, cleanup = false} = {}) {
        let child, launch, childFact;
        const stores = prepareAgentDirectories(root, {cmm: backend === "cmm"});
        const lifelines = taskLockLifelines({cleanup});
        await indexAdmission(root, state => {
            const generation = allowed(state, root, process.env[GENERATION]);
            const nonce = randomUUID();
            const env = {...environment, ...stores, [ROOT]: root, [GENERATION]: generation, [NONCE]: nonce};
            child = spawn(command, args, {cwd: root, env, stdio: [...(capture ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", "inherit"]), ...lifelines]});
            const buffers = {stdout: [], stderr: []};
            if (capture) {
                for (const stream of ["stdout", "stderr"]) { child[stream].on("data", chunk => buffers[stream].push(chunk)); }
            }
            launch = new Promise((resolve, reject) => {
                child.once("error", reject);
                child.once("close", (code, signal) => resolve({code, signal,
                    stdout: Buffer.concat(buffers.stdout).toString("utf8").trim(),
                    stderr: Buffer.concat(buffers.stderr).toString("utf8").trim()}));
            });
            launch.catch(() => null);
            childFact = child.pid ? processIdentity(child.pid) : null;
            state.actors = [...(state.actors ?? []), {...childFact, nonce, generation, backend, paths: stores}];
        });
        const onTerm = () => forward("SIGTERM");
        const onInt = () => forward("SIGINT");
        function forward(signal) {
            if (!cleanup && childFact && sameProcess(childFact) && !processIdentity(child.pid)?.exiting) {
                try { process.kill(child.pid, signal); } catch (error) { if (error.code !== "ESRCH") { throw error; } }
            }
        }
        process.on("SIGTERM", onTerm);
        process.on("SIGINT", onInt);
        try { return await launch; } finally {
            process.off("SIGTERM", onTerm);
            process.off("SIGINT", onInt);
            if (!isAborted()) {
                await indexAdmission(root, state => {
                    const live = privateProcesses(state, root);
                    state.actors = (state.actors ?? []).filter(actor => live.some(fact => fact.nonce === actor.nonce));
                });
            }
        }
    }

    function privateProcesses(state, root) {
        const actors = state.actors ?? [];
        const result = new Map();
        for (const actor of [...actors, ...(state.supervisors ?? []), ...(state.builder ? [state.builder] : [])]) {
            if (actor.pid && sameProcess(actor)) { result.set(actor.pid, actor); }
        }
        for (const name of readdirSync("/proc").filter(value => /^\d+$/.test(value))) {
            const fact = processIdentity(Number(name));
            if (!fact || fact.uid !== process.getuid() || fact.pid === process.pid) { continue; }
            const env = privateProcessEnvironment(fact, result);
            if (!env) { continue; }
            if (env[ROOT] !== root) { continue; }
            const actor = actors.find(value => value.nonce === env[NONCE] && value.generation === env[GENERATION]);
            if (!actor || !validRoot(state, root, env[GENERATION]) || Object.entries(agentPaths(root)).some(([key, value]) => env[key] !== value)) {
                throw new Error("Private native process generation or paths cannot be confirmed.");
            }
            if (sameProcess(fact)) { result.set(fact.pid, {...fact, nonce: actor.nonce, generation: actor.generation, backend: actor.backend, paths: agentPaths(root)}); }
        }
        return [...result.values()];
    }

    function privateProcessEnvironment(fact, registered) {
        try {
            return Object.fromEntries(readFileSync(`/proc/${fact.pid}/environ`, "utf8").split("\0").filter(Boolean).map(pair => {
                const at = pair.indexOf("=");
                return [pair.slice(0, at), pair.slice(at + 1)];
            }));
        } catch (error) {
            if (["ENOENT", "ESRCH"].includes(error.code)) { return null; }
            if (error.code !== "EACCES") { throw error; }
            const after = processIdentity(fact.pid);
            if (!after || after.exiting && registered.has(fact.pid)) { return null; }
            // Unrelated same-UID sandbox/setuid processes may hide their environment.
            if (!registered.has(fact.pid) && !registered.has(fact.parent)) { return null; }
            throw error;
        }
    }

    function stopPrivateProcess(fact, signaled) {
        const current = sameProcess(fact);
        if (!current || current.exiting) { return; }
        const identity = `${fact.pid}:${fact.started}`;
        if (signaled.has(identity)) { return; }
        try { process.kill(fact.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") { throw error; } }
        signaled.add(identity);
    }

    function reportIndexWait(root, event) {
        if (!progressLog()) { process.stderr.write(`[env] ${JSON.stringify({...event, resource: root})}\n`); }
    }

    async function stopIndexProcesses(root, {destroy = false, notify = () => null} = {}) {
        return phase("index-stop", async () => {
            const started = performance.now();
            let announced = false;
            const signaled = new Set();
            for (;;) {
                assertNotAborted();
                const remaining = await indexAdmission(root, state => {
                    if (!state.intent || state.intent.id !== operation.getStore()) { throw new Error("Index cancellation lost its admission intent."); }
                    const found = privateProcesses(state, root).filter(fact => fact.pid !== state.intent.owner.pid);
                    state.actors = found.filter(fact => fact.nonce);
                    state.supervisors = found.filter(fact => !fact.nonce && fact.pid !== state.builder?.pid);
                    found.forEach(fact => stopPrivateProcess(fact, signaled));
                    return found.length;
                });
                if (!remaining) { return; }
                const slow = performance.now() - started >= 20000;
                if (slow && destroy) { throw new Error("Private native runtime did not stop within 20 seconds; data preserved."); }
                if (!announced && slow) {
                    const event = {step: "index-stop", status: "waiting", message: "Own native runtime is still shutting down; activation continues waiting."};
                    notify(event);
                    beginPhase("index-stop-wait", {resource: root})("waiting", {elapsedMs: performance.now() - started});
                    reportIndexWait(root, event);
                    announced = true;
                }
                await sleep(50);
            }
        }, {resource: root});
    }

    // The CLI client may exit before its daemon's asynchronous index worker. During
    // lifecycle cancellation, retain the existing global/issue/index leases until
    // that operation has stopped the whole private runtime. This is read-only
    // cleanup: acquiring admission after SIGTERM would itself reject the abort.
    async function joinCancelledIndex(root) {
        const control = indexControl(root), intent = read(control).intent;
        if (!intent) { return; }
        for (;;) {
            assertLocksHeld();
            const state = read(control);
            if (state.intent?.id !== intent.id) { throw new Error("Index admission intent changed while joining cancellation."); }
            const remaining = privateProcesses(state, root).filter(fact => fact.pid !== process.pid && fact.pid !== intent.owner.pid);
            if (!remaining.length) { return; }
            await sleep(50);
        }
    }

    async function waitForIndexAdmission(root, callback) {
        for (;;) {
            assertNotAborted();
            const acquired = await indexAdmission(root, callback, {reportWait: false});
            if (acquired) { return acquired; }
            await sleep(50);
        }
    }

    async function acquireIndexPriority(root, kind, id) {
        let finishWaiting;
        try {
            const acquired = await waitForIndexAdmission(root, state => {
                if (state.intent && !state.intent.finished && sameProcess(state.intent.owner)) {
                    if (!finishWaiting) { finishWaiting = beginPhase("lifecycle-operation-wait", {resource: root, waitingForOperation: state.intent.operation}); }
                    return null;
                }
                // Adopt the live directory before deriving recovery for a record
                // written by the previous manager, which had no generation field.
                const legacyStatus = !state.generation ? state.status : null;
                ensureIndexGeneration(state, root);
                if (legacyStatus && ["queued", "building", "ready"].includes(legacyStatus)) { state.status = "deferred"; }
                // A ready session keeps watching edits during ordinary activation.
                // Recovery of a failed intent and cancellation of any build still
                // require the complete process barrier, as does every destroy.
                const stopRuntime = ["destroy", "down"].includes(kind) || Boolean(state.intent) || configuration.features.cmm && state.status !== "ready" || Boolean(state.builder);
                const interruptedGeneration = stopRuntime && ["queued", "building", "ready", "deferred"].includes(state.status) ? state.generation?.id : null;
                state.intent = {id, operation: kind, owner: processIdentity(process.pid)};
                if (["queued", "building"].includes(state.status) || stopRuntime && state.status === "ready") { state.status = "deferred"; state.ticket = null; }
                return {stopRuntime, interruptedGeneration};
            });
            finishWaiting?.("ok");
            return acquired;
        } finally { finishWaiting?.("failed"); }
    }

    async function withIndexPriority(root, kind, callback, {notify = () => null, resumeIndex = () => null, completeActivation = () => null} = {}) {
        const id = randomUUID();
        const {stopRuntime, interruptedGeneration} = await acquireIndexPriority(root, kind, id);
        return operation.run(id, async () => {
            let successful = false, barrierComplete = false, safeRefusal = false, value;
            try {
                if (stopRuntime) { await stopIndexProcesses(root, {destroy: kind === "destroy", notify}); }
                barrierComplete = true;
                value = await callback();
                successful = true;
                return value;
            } catch (error) {
                safeRefusal = barrierComplete && (kind === "prepare" && error.code === "PREPARE_INFRASTRUCTURE_ENABLED"
                    || kind === "destroy" && error.code === "DESTROY_SAFETY_REFUSAL");
                throw error;
            } finally {
                // Keep a failed barrier closed; a later invocation may recover only
                // once this owner is gone (or the operation is explicitly finished).
                if (successful || safeRefusal) {
                    await indexAdmission(root, async state => {
                        if (state.intent?.id !== id) { throw new Error("Index admission intent changed."); }
                        state.intent = null;
                        if (kind === "destroy" && successful) { Object.assign(state, {generation: null, ticket: null, builder: null, actors: [], supervisors: [], status: "missing"}); }
                        if (successful && !["destroy", "down"].includes(kind)) {
                            const warning = await completeActivation(null, state);
                            if (warning) { (value.warnings ??= []).push(warning); }
                        }
                        if (safeRefusal && interruptedGeneration && validRoot(state, root, interruptedGeneration) && state.status === "deferred") {
                            await resumeIndex(interruptedGeneration, state);
                        }
                    });
                } else {
                    await indexAdmission(root, state => { if (state.intent?.id === id) { state.intent.finished = true; } });
                }
            }
        });
    }

    function indexIsCurrent(state, root, generation, ticket) {
        return !state.intent && validRoot(state, root, generation) && state.ticket === ticket;
    }

    function privateWorkers(root) {
        return existsSync(root) ? privateProcesses(read(indexControl(root)), root) : [];
    }

    return {indexAdmission, ensureIndexGeneration, processIdentity, sameProcess, runIndexProcess,
        stopIndexProcesses, joinCancelledIndex, withIndexPriority, indexIsCurrent, privateWorkers};
}
