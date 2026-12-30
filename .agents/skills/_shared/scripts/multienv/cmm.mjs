import {existsSync, lstatSync, realpathSync} from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {agentPaths, prepareAgentDirectories, resolveAgentTool} from "./agent-runtime.mjs";
import {INDEX_GENERATION, INDEX_TICKET} from "./index-control.mjs";
import {AbortError, isAborted} from "./signals.mjs";

const cli = fileURLToPath(new URL("../../../multienv/scripts/cli.mjs", import.meta.url));
const budget = {CBM_WORKERS: "2", CBM_MEM_BUDGET_MB: "1536"};

export function createCmm({exec: {exec, spawnDetached}, git, lock: {withLock}, naming, registry, index_control}, configuration, configFile) {
    const {indexAdmission, ensureIndexGeneration, indexIsCurrent, joinCancelledIndex, processIdentity, sameProcess, runIndexProcess} = index_control;
    const worktreePath = (paths, issue) => path.join(paths.worktrees, naming.envAlias(issue));

    async function run(paths, worktree, args, options) {
        const command = await resolveAgentTool(exec, paths.main, "codebase-memory-mcp");
        const result = await runIndexProcess(worktree, "cmm", command, args, {environment: {...process.env, ...budget}, ...options});
        if (isAborted()) { throw new AbortError(); }
        return result;
    }

    async function launch(paths, worktree, args = []) {
        if (!args.length || args[0] === "cli") {
            for (const [key, value] of [["auto_index", "false"], ["auto_watch", "true"], ["ui_enabled", "false"]]) {
                const result = await run(paths, worktree, ["config", "set", key, value], {capture: true});
                if (result.code !== 0) { throw new Error(`Cannot configure Codebase Memory ${key}: ${result.stderr}`); }
            }
            return run(paths, worktree, args);
        }
        throw new Error("The managed Codebase Memory launcher accepts stdio MCP or CLI tool calls.");
    }

    async function deleteIndex(paths, issue) {
        const worktree = worktreePath(paths, issue);
        if (!existsSync(worktree)) {
            registry.writeIndexState(paths, issue, {status: "missing"});
            return;
        }
        await withLock(registry.indexLock(paths, issue), "exclusive", async () => {
            const state = registry.readIndexState(paths, issue);
            if (state.project && git.gitOptional(worktree, "rev-parse", "--show-toplevel") === worktree) {
                const result = await run(paths, worktree, ["cli", "delete_project", "--project", state.project], {capture: true, cleanup: true});
                if (result.code !== 0) { throw new Error(result.stderr || "Cannot delete the private Codebase Memory index."); }
            }
            await indexAdmission(worktree, current => { current.status = "missing"; current.project = null; });
        });
    }

    async function queueIndexBuild(paths, worktree, issue, expectedGeneration = null, admissionState = null) {
        if (!configuration.features.cmm) { return; }
        const enqueue = async state => {
            const generation = ensureIndexGeneration(state, worktree);
            if (!generation || (expectedGeneration && generation !== expectedGeneration) || state.intent
                || ["queued", "building", "ready"].includes(state.status)) { return; }
            const ticket = randomUUID();
            const previousStatus = state.status;
            Object.assign(state, {status: "queued", ticket});
            try {
                if ((!configuration.adapterRoot && configFile === undefined) || !lstatSync(cli, {throwIfNoEntry: false})?.isFile() || realpathSync(cli) !== cli) {
                    throw new Error("The installed multienv CLI or its configuration path is unavailable.");
                }
                const explicit = configFile ? ["--config", configFile] : [];
                const source = configuration.adapterRoot ? ["--adapter-root", configuration.adapterRoot] : explicit;
                const pid = await spawnDetached(process.execPath, [cli, "--management-root", paths.main, "--caller-root", worktree,
                    ...source, "index-build", String(issue)], {
                    cwd: worktree, env: {...process.env, [INDEX_GENERATION]: generation, [INDEX_TICKET]: ticket},
                });
                // Admission is still locked. The child cannot claim this ticket yet.
                const supervisor = processIdentity(pid);
                if (!supervisor) {
                    Object.assign(state, {status: "failed", ticket: null});
                    return;
                }
                state.supervisors = (state.supervisors ?? []).filter(sameProcess);
                state.supervisors.push({...supervisor, generation, ticket});
            } catch (error) {
                Object.assign(state, {status: previousStatus, ticket: null});
                return `Codebase Memory index was not queued: ${error.message}`;
            }
        };
        // A refusal recovery already holds admission while publishing the new ticket.
        return admissionState ? enqueue(admissionState) : indexAdmission(worktree, enqueue);
    }

    async function buildIndex(paths, issueValue) {
        const issue = naming.assertIssue(issueValue);
        const worktree = worktreePath(paths, issue);
        if (registry.findEnvironment(registry.readRegistry(paths), issue)?.worktree !== worktree
            || git.gitOptional(worktree, "rev-parse", "--show-toplevel") !== worktree) {
            throw new Error(`No prepared worktree for Codebase Memory index ${issue}.`);
        }
        const claim = await indexAdmission(worktree, state => {
            const generation = ensureIndexGeneration(state, worktree);
            if (!generation || state.intent || (process.env[INDEX_GENERATION] && process.env[INDEX_GENERATION] !== generation)
                || (process.env[INDEX_TICKET] && process.env[INDEX_TICKET] !== state.ticket)) { return null; }
            if (state.builder && sameProcess(state.builder)) { return null; }
            const ticket = state.ticket ?? randomUUID();
            state.ticket = ticket;
            state.builder = {...processIdentity(process.pid), generation, ticket};
            return {generation, ticket};
        });
        if (!claim) { return {issue, status: "deferred"}; }
        try {
            return await waitForIndexBuild(paths, issue, worktree, claim);
        } finally {
            if (!isAborted()) {
                await indexAdmission(worktree, state => {
                    if (state.builder?.ticket === claim.ticket && state.builder.pid === process.pid) { state.builder = null; }
                });
            }
        }
    }

    async function waitForIndexBuild(paths, issue, worktree, claim) {
        const current = () => indexAdmission(worktree, state => indexIsCurrent(state, worktree, claim.generation, claim.ticket));
        for (;;) {
            // Do not retain a shared issue lease while waiting for the global index slot.
            const result = await withLock(registry.indexBuildLock(paths), "exclusive", async () => {
                if (!await current()) { return {issue, status: "deferred"}; }
                const attempt = await withLock(registry.issueLock(paths, issue), "shared", async () => {
                    if (!await current()) { return {issue, status: "deferred"}; }
                    prepareAgentDirectories(worktree);
                    return withLock(registry.indexLock(paths, issue), "exclusive", async () => {
                        if (!await current()) { return {issue, status: "deferred"}; }
                        return buildIndexLocked(paths, issue, worktree, claim);
                    });
                }, {nonblocking: true});
                return attempt.acquired ? attempt.value : null;
            });
            if (result) { return result; }
            await withLock(registry.issueLock(paths, issue), "shared", async () => null);
        }
    }

    async function buildIndexLocked(paths, issue, worktree, claim) {
        const state = registry.readIndexState(paths, issue);
        const publish = fields => indexAdmission(worktree, current => {
            if (!indexIsCurrent(current, worktree, claim.generation, claim.ticket)) { return false; }
            Object.assign(current, fields);
            return true;
        });
        if (state.status === "ready" && state.project) { return {issue, status: "ready", project: state.project}; }
        if (!await publish({status: "building", error: null})) { return {issue, status: "deferred"}; }
        try {
            const result = await run(paths, worktree, ["cli", "--json", "index_repository", "--repo-path", worktree, "--mode", "full"], {capture: true});
            if (result.code !== 0) { throw new Error(result.stderr || "Codebase Memory indexing failed."); }
            const response = JSON.parse(result.stdout);
            const detail = response.content?.find(item => item.type === "text")?.text;
            if (response.isError) { throw new Error(detail ?? "Codebase Memory indexing failed."); }
            const payload = response.structuredContent ?? JSON.parse(detail ?? "null");
            if (payload?.status !== "indexed" || !payload.project) { throw new Error("Codebase Memory did not return a project name."); }
            if (!await publish({status: "ready", project: payload.project, cache: agentPaths(worktree).CBM_CACHE_DIR})) { return {issue, status: "deferred"}; }
            return {issue, status: "ready", project: payload.project};
        } catch (error) {
            if (isAborted()) { await joinCancelledIndex(worktree); throw error; }
            if (!await publish({status: "failed", error: error.message})) { return {issue, status: "deferred"}; }
            return {issue, status: "failed", error: error.message};
        }
    }

    return {queueIndexBuild, buildIndex, deleteIndex, launch};
}
