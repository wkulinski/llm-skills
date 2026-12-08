import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {spawn} from "node:child_process";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {createActivation} from "../../../.agents/skills/_shared/scripts/multienv/activation.mjs";
import {createDocker} from "../../../.agents/skills/_shared/scripts/multienv/docker.mjs";
import {createTeardown} from "../../../.agents/skills/_shared/scripts/multienv/teardown.mjs";
import {withLock} from "../../../.agents/skills/_shared/scripts/multienv/lock.mjs";
import {checkpointedEffect} from "../../../.agents/skills/_shared/scripts/multienv/checkpoints.mjs";
import {installSignalHandlers, assertNotAborted, abortExitCode} from "../../../.agents/skills/_shared/scripts/multienv/signals.mjs";
import {syntheticConfiguration} from "./config.mjs";
import {syntheticAdapter} from "./adapter.mjs";
const [root, pause, protocol] = process.argv.slice(2);
if (protocol) {
    await runProtocol(JSON.parse(protocol));
} else {
    installSignalHandlers();
    const engine = createEngine(syntheticAdapter(), {configuration: syntheticConfiguration(), managementRoot: root, callerRoot: root});
    mkdirSync(engine.paths.locks, {recursive: true});
    const registry = engine.modules.registry, issue = 7;
    try {
        await withLock(registry.issueLock(engine.paths, issue), "exclusive", async () => {
            await registry.installationId(engine.paths);
            await registry.checkpointIntent(engine.paths, issue, "creation", {stage: "pending"});
            await checkpointedEffect("synthetic", async () => {
                // Reconcile an effect whose completion checkpoint was interrupted.
                if (!existsSync(path.join(root, "effect"))) { writeFileSync(path.join(root, "effect"), "one-generation"); }
            }, () => registry.checkpointIntent(engine.paths, issue, "creation", {stage: "complete"}), async boundary => {
                if (boundary === pause) {
                    process.send?.({boundary});
                    for (;;) { await sleep(20); assertNotAborted(); }
                }
            });
        });
    } catch (error) {
        process.stderr.write(error.message);
        process.exitCode = abortExitCode() ?? 1;
    }
}

// The optional module directory is a controlled compatibility input. Production
// code never imports an old engine or adapts its API this way.
async function runProtocol(options) {
    let modules, paths;
    if (options.moduleRoot) {
        const load = name => import(pathToFileURL(path.join(options.moduleRoot, `${name}.mjs`)).href);
        const [registry, lock, signals, git] = await Promise.all(["registry", "lock", "signals", "git"].map(load));
        modules = {registry, lock, signals};
        paths = git.managementPaths(root);
    } else {
        const engine = createEngine(syntheticAdapter(), {configuration: syntheticConfiguration(), managementRoot: root, callerRoot: root});
        ({modules, paths} = engine);
    }
    const {registry, lock, signals} = modules;
    mkdirSync(paths.locks, {recursive: true});
    signals.installSignalHandlers();
    const issue = options.issue ?? 7;
    const nextMessage = () => new Promise(resolve => process.once("message", resolve));
    const send = (event, extra = {}) => process.send?.({event, ...extra});
    try {
        const identity = await registry.installationId(paths);
        send("ready", {identity, directory: paths.directory, issueLock: registry.issueLock(paths, issue), metadataLock: path.join(paths.locks, "environments.lock")});
        await nextMessage();
        if (options.action === "read") {
            send("registry", {value: registry.readRegistry(paths)});
        } else {
            await lock.withLock(registry.issueLock(paths, issue), "exclusive", async () => {
                send("issue-held");
                if (options.action === "activation-cancel") {
                    const generation = {installationId: identity, issue, kind: "test", role: "environment", attemptId: "runtime-a"};
                    const labels = {...modules.resources.resourceLabels(generation), "com.docker.compose.project": `synthetic-i${issue}-test`};
                    let present = false, running = false;
                    const value = () => ({Id: "cancelled-container", Created: "2026-01-01T00:00:00Z", Config: {Labels: labels}, State: {Running: false}, Mounts: []});
                    const runtimeDependencies = {...modules, exec: {exec: async (_cmd, args) => {
                        if (running) { signals.assertLocksHeld(); }
                        if (args[0] === "inspect") { return present ? {code: 0, stdout: JSON.stringify([value()]), stderr: ""} : {code: 1, stdout: "", stderr: "Error: No such object: cancelled-container"}; }
                        if (args[0] === "ps") { return {code: 0, stdout: present ? "cancelled-container" : "", stderr: ""}; }
                        if (args[0] === "rm") { present = false; writeFileSync(path.join(root, "activation-cleaned"), "cleaned"); }
                        return {code: 0, stdout: "", stderr: ""};
                    }}};
                    runtimeDependencies.docker = createDocker(runtimeDependencies, syntheticConfiguration());
                    const teardown = createTeardown(runtimeDependencies, syntheticConfiguration());
                    runtimeDependencies.teardown = teardown;
                    await registry.upsertEnvironment(paths, {issue, runtimeMode: "prepared", runtimeResources: {test: generation}});
                    const activation = createActivation({...modules, teardown}, syntheticConfiguration());
                    await activation.withActivationAttempt(paths, issue, () => modules.initialization.withInitialization(paths, issue, "test", path.join(root, "build.log"), async step => {
                        await step("compose", async () => {
                            present = true; running = true; send("activation-running");
                            for (;;) {
                                await sleep(10);
                                if (options.loseLease && signals.isAborted()) {
                                    const children = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
                                    const holder = children.find(pid => {
                                        try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(registry.issueLock(paths, issue)); }
                                        catch (error) { if (error.code === "ENOENT") { return false; } throw error; }
                                    });
                                    if (!holder) { throw new Error("Issue holder not found."); }
                                    process.kill(-Number(holder), "SIGKILL");
                                    await sleep(30);
                                }
                                signals.assertNotAborted();
                            }
                        });
                    }));
                } else if (options.action === "move-changes") {
                    await modules.lifecycle.moveChangesToWorktree(paths, options.worktree, issue);
                } else if (options.action === "cleanup-child") {
                    process.kill(process.pid, "SIGTERM");
                    while (!signals.isAborted()) { await sleep(10); }
                    try {
                        signals.taskLockLifelines();
                        throw new Error("Ordinary task admitted after cancellation.");
                    } catch (error) { if (error.name !== "AbortError") { throw error; } }
                    await modules.exec.exec(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'cleaned')", path.join(root, "cleanup-complete")], {cleanup: true});
                } else if (options.action === "protected-child") {
                    const script = `
                        const fs = require('node:fs');
                        fs.writeFileSync(process.argv[2], String(process.pid));
                        const timer = setInterval(() => {
                            if (fs.existsSync(process.argv[1])) {
                                clearInterval(timer);
                                fs.writeFileSync(process.argv[3], 'closed');
                            }
                        }, 10);
                    `;
                    const args = ["-e", script, path.join(root, "release-child"), path.join(root, "child-started"), path.join(root, "child-closed")];
                    if (options.moduleRoot) {
                        const child = signals.trackChild(spawn(process.execPath, args, {
                            stdio: ["ignore", "ignore", "ignore", ...signals.taskLockLifelines()],
                        }));
                        send("child-spawned", {pid: child.pid});
                        await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
                    } else {
                        // Exercise the production spawn path, including inherited leases.
                        const task = modules.exec.exec(process.execPath, args);
                        while (!existsSync(path.join(root, "child-started"))) { await sleep(10); }
                        send("child-spawned", {pid: Number(readFileSync(path.join(root, "child-started"), "utf8"))});
                        await task;
                    }
                } else {
                    send("metadata-wait");
                    if (options.pauseMetadata) {
                        await lock.withLock(path.join(paths.locks, "environments.lock"), "exclusive", async () => {
                            send("metadata-held");
                            await nextMessage();
                        });
                    }
                    await registry.upsertEnvironment(paths, {issue, generation: options.generation});
                    if (!options.pauseMetadata) { send("metadata-held"); }
                }
            });
        }
    } catch (error) {
        process.stderr.write(error.message);
        process.exitCode = signals.abortExitCode() ?? 1;
    } finally {
        process.disconnect();
    }
}
