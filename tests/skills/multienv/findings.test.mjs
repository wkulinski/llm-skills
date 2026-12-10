import {createCommands} from "../../../.agents/skills/_shared/scripts/multienv/commands.mjs";
import {execFileSync, fork, spawnSync, spawn} from "node:child_process";
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {withLock} from "../../../.agents/skills/_shared/scripts/multienv/lock.mjs";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {createGitHub} from "../../../.agents/skills/_shared/scripts/multienv/github.mjs";
import {createLifecycle} from "../../../.agents/skills/_shared/scripts/multienv/lifecycle.mjs";
import {createActivation} from "../../../.agents/skills/_shared/scripts/multienv/activation.mjs";
import {createTeardown} from "../../../.agents/skills/_shared/scripts/multienv/teardown.mjs";
import {createDocker} from "../../../.agents/skills/_shared/scripts/multienv/docker.mjs";
import {createResourceAttempts} from "../../../.agents/skills/_shared/scripts/multienv/resource-attempts.mjs";
import {dockerProcess} from "../../fixtures/multienv/docker.mjs";
import {createServer} from "node:http";
import {createHash, randomUUID} from "node:crypto";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";

const removalProbe = vi.hoisted(() => ({target: null, failed: false}));
vi.mock("node:fs/promises", async importOriginal => {
    const original = await importOriginal();
    return {...original, rm: async (target, options) => {
        if (target === removalProbe.target && !removalProbe.failed) {
            removalProbe.failed = true;
            throw Object.assign(new Error("permission denied"), {code: "EACCES"});
        }
        return original.rm(target, options);
    }};
});
const roots = [], servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }))); });
afterEach(() => { removalProbe.target = null; removalProbe.failed = false; });
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));
function git(root, ...args) { return execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim(); }
function repo() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-findings-")); roots.push(root);
    git(root, "init", "-q", "--initial-branch=main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture");
    return root;
}
function githubProcess(args) {
    const stdout = args[0] === "api" ? "fixture-user" : args[0] === "pr" ? "[]"
        : args.includes("assignees") ? '{"assignees":[]}' : args.includes("state") ? '{"state":"OPEN"}' : '{"title":"Fixture"}';
    return {code: 0, stdout, stderr: ""};
}

function fixture(operations = {}, overrides = {}) {
    const root = repo(), remote = repo(), configuration = syntheticConfiguration(overrides);
    git(root, "remote", "add", "origin", remote);
    const project = {...operations};
    const engine = createEngine(configuration, {managementRoot: root, callerRoot: root,
        execute: (command, args, options) => command === "gh" ? (project.github ?? githubProcess)(args) : exec(command, args, options)});
    for (const name of ["prepareWorkspace", "environmentFiles"]) { if (project[name]) { engine.modules.commands[name] = project[name]; } }
    const prepare = () => engine.run("prepare", 7, {branch: "issue/7-test"});
    return {root, remote, configuration, engine, paths: engine.paths, registry: engine.modules.registry, prepare, project};
}

// Keep real Docker operations and ownership guards; control only the process.
let runtimeSerial = 0;
async function runtime(f, capabilities = {}) {
    const server = createServer((_request, response) => response.end("ready")); servers.push(server);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const stack = {...f.configuration.stack,
        imageTag: {dev: "fixture:dev", test: "fixture:test"},
        readiness: {dev: `http://127.0.0.1:${server.address().port}`, test: `http://127.0.0.1:${server.address().port}`}};
    const configuration = syntheticConfiguration({maxIssue: 100, stack, names: f.configuration.names, workspace: f.configuration.workspace, commands: f.configuration.commands, ports: {...f.configuration.portFormula, base: 61000 + runtimeSerial++ * 2},
        features: {dev: true, test: true, ...capabilities}, ...(capabilities.templates ? {templates: {
            projectName: "synthetic-tpl-{key}", imageTag: "synthetic-tpl:{commit}-{kind}",
            kinds: Object.fromEntries(["dev", "test"].map(kind => [kind, {composeFile: `compose.${kind}.yaml`, migrationPaths: [], seedPaths: []}]))}} : {})});
    const project = {...f.project, prepareFiles: vi.fn(), ensureImage: vi.fn(), initializeCaches: vi.fn(), devDependencies: vi.fn(), testDependencies: vi.fn()};
    await f.registry.installationId(f.paths);
    const fake = dockerProcess(configuration);
    const processExec = vi.fn(async (command, args, options) => command === "gh" ? githubProcess(args) : fake.exec(command, args, options));
    const dependencies = {...f.engine.modules, naming: {...configuration.naming, migrationChanges: vi.fn(configuration.naming.migrationChanges)}, exec: {...f.engine.modules.exec, exec: processExec},
        database: {ensureDatabaseCredentials: vi.fn(), databaseState: (_paths, issue, kind) => f.registry.findEnvironment(f.registry.readRegistry(f.paths), issue)?.databases?.[kind] ?? null}};
    function injectExec(execute) {
        dependencies.exec = {...dependencies.exec, exec: execute};
        dependencies.resource_attempts = createResourceAttempts(dependencies, configuration);
        dependencies.docker = createDocker(dependencies, configuration);
        dependencies.teardown = createTeardown(dependencies, configuration);
        dependencies.activation = createActivation(dependencies, configuration);
        return dependencies.teardown;
    }
    injectExec(processExec);
    dependencies.github = createGitHub(dependencies);
    const docker = dependencies.docker;
    const prepareDatabase = async () => ({changed: false, files: []});
    project.prepareDatabase = vi.fn(prepareDatabase);
    project.testDependencies = vi.fn(async context => {
        await docker.compose(context.worktree, context.issue, "test", context.edgeEnabled, ["up", "-d", configuration.stack.services.test.application, configuration.stack.services.test.database]);
    });
    const commands = createCommands(dependencies, configuration), execute = commands.run, selected = commands.selected;
    commands.run = async (operation, context, step) => project[operation] ? project[operation](context, step) : execute(operation, context, step);
    commands.selected = (operation, kind) => project[operation] ? [{id: operation}] : selected(operation, kind);
    for (const name of ["prepareFiles", "environmentFiles"]) { if (project[name]) { commands[name] = project[name]; } }
    dependencies.commands = commands;
    dependencies.database.reconcileDatabaseLocked = async (paths, worktree, issue, kind) => {
        const inspected = await docker.inspectVolume(`${configuration.projectName(issue, kind)}_${configuration.database.kinds[kind].volumeKey}`);
        return {exists: inspected.status === "present", state: dependencies.database.databaseState(paths, issue, kind)};
    };
    dependencies.database.recoverFailedEmptyLocked = async () => null;
    for (const name of ["discoverAttemptProcesses", "stopAttemptProcesses", "stopAttemptContainers"]) { vi.spyOn(dependencies.resource_attempts, name); }
    const publishTemplate = async (kind, label, image = `fixture:${kind}`) => {
        const key = createHash("sha256").update(label).digest("hex");
        const name = configuration.templateVolumeName(kind, key), owner = await f.registry.installationId(f.paths);
        await docker.ensureVolume(name, dependencies.resources.resourceLabels({installationId: owner, kind, role: "template", templateKey: key, attemptId: randomUUID()}));
        const {volume} = await docker.inspectVolume(name);
        return {volume: name, key, kind, image, createdAt: volume.createdAt, generation: dependencies.resources.completionMarker(volume).generation};
    };
    dependencies.templates = {...dependencies.templates, withTemplateCopy: async (_paths, _key, action) => action()};
    const effects = () => processExec.mock.calls.filter(([, args]) => args[0] === "compose" && args.some(arg => ["up", "stop", "rm", "exec", "run"].includes(arg)));
    return {configuration, project, docker, fake, processExec, effects, injectExec, publishTemplate, prepareDatabase, database: dependencies.database,
        teardown: dependencies.teardown, dependencies, lifecycle: createLifecycle(dependencies, configuration)};
}

describe("multienv process findings", {timeout: 30_000}, () => {
    it("WP3 rejects a new database container's wrong mount before credential checks or recovery", async () => {
        const f = fixture(); await f.prepare(); const r = await runtime(f);
        r.fake.mountOverride = "unexpected-volume";
        const recovery = vi.spyOn(r.database, "recoverFailedEmptyLocked");
        await expect(r.lifecycle.up(f.paths, 7)).rejects.toThrow("volume binding mismatch");
        expect(r.database.ensureDatabaseCredentials).not.toHaveBeenCalled();
        expect(recovery).not.toHaveBeenCalled();
    });

    it("WP3 refuses ambiguous database mounts before creating any volume", async () => {
        const f = fixture(); await f.prepare(); const r = await runtime(f);
        r.fake.modelTransform = model => {
            model.services.db.volumes.push({...model.services.db.volumes[0], target: "/unexpected"}); return model;
        };
        await expect(r.lifecycle.up(f.paths, 7)).rejects.toThrow("volume binding");
        expect(r.processExec.mock.calls.some(([, args]) => args[0] === "volume" && args[1] === "create")).toBe(false);
        expect(r.database.ensureDatabaseCredentials).not.toHaveBeenCalled();
    });

    it("WP3 directory evidence follows generated directories and always omits engine state", async () => {
        const f = fixture(), directory = path.join(f.root, "work");
        for (const relative of ["build/result.txt", "vendor/user.txt"]) {
            mkdirSync(path.dirname(path.join(directory, relative)), {recursive: true});
            writeFileSync(path.join(directory, relative), "first");
        }
        const workspace = {...f.configuration.workspace, generatedDirectories: ["build"]};
        const teardown = createTeardown(f.engine.modules, syntheticConfiguration({workspace}));
        const approved = await teardown.directoryEvidence(directory);
        writeFileSync(path.join(directory, "build/result.txt"), "rebuilt");
        expect(teardown.withinApprovedDirectory(approved, await teardown.directoryEvidence(directory))).toBe(true);
        writeFileSync(path.join(directory, "vendor/user.txt"), "user edit");
        expect(teardown.withinApprovedDirectory(approved, await teardown.directoryEvidence(directory))).toBe(false);
        const empty = path.join(f.root, "without-generated"); mkdirSync(empty);
        const noGenerated = createTeardown(f.engine.modules, syntheticConfiguration({workspace: {...workspace, generatedDirectories: []}}));
        const before = await noGenerated.directoryEvidence(empty);
        for (const relative of ["var/agent/logs/runtime.log", "var/agent/env.json", "var/agent/locks/index.lock"]) {
            mkdirSync(path.dirname(path.join(empty, relative)), {recursive: true}); writeFileSync(path.join(empty, relative), "engine state");
        }
        expect(noGenerated.withinApprovedDirectory(before, await noGenerated.directoryEvidence(empty))).toBe(true);
    });

    it("WP3 memory warning names the configured issue alias and Compose retains bind-race causes", async () => {
        const names = {...syntheticConfiguration().names, envAlias: "issue-{issue}"};
        const f = fixture({}, {names}); await f.prepare();
        const r = await runtime(f);
        f.registry.writeConfig(f.paths, {tailscaleEnabled: false, memoryWarnMb: Number.MAX_SAFE_INTEGER});
        const result = await r.lifecycle.up(f.paths, 7);
        expect(result.warnings).toContainEqual(expect.stringContaining("Running environments: issue-7."));
        const error = new Error("address already in use"); r.fake.composeError = error;
        await expect(r.docker.compose(result.worktree, 7, "dev", false, ["up", "-d"])).rejects.toMatchObject({code: "COMPOSE_PORT_CONFLICT", cause: error});
    });

    it("F2 refuses the first destroy when the observed volume conflicts with the registry generation", async () => {
        const f = fixture();
        mkdirSync(f.paths.locks, {recursive: true});
        const owner = await f.registry.installationId(f.paths);
        const name = "synthetic-i7-test_db_data", created = "2026-01-01T00:00:00Z";
        const labels = attemptId => f.engine.modules.resources.resourceLabels({installationId: owner, issue: 7, kind: "test", role: "database-copy", attemptId});
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full", databases: {test: {generation: {name, createdAt: created, labels: labels("a")}}}});
        const dockerExec = vi.fn(async (_command, args) => {
            if (args[0] === "volume" && args[1] === "ls") { return {code: 0, stdout: name, stderr: ""}; }
            if (args[0] === "volume" && args[1] === "inspect") { return {code: 0, stdout: JSON.stringify([{Name: name, CreatedAt: created, Labels: labels("b")}]), stderr: ""}; }
            return {code: 0, stdout: "", stderr: ""};
        });
        const r = await runtime(f);
        r.dependencies.teardown = r.injectExec(dockerExec);
        const recorded = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
        expect(() => r.dependencies.teardown.assertOwnedResource({type: "volume", id: name, created, labels: labels("a"), value: {}}, 7, owner, recorded)).not.toThrow();
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        await expect(lifecycle.destroy(f.paths, 7)).rejects.toThrow("generation proof mismatch");
        const record = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
        expect(record.removal).toBeUndefined();
        expect(dockerExec.mock.calls.some(([, args]) => args[0] === "volume" && args[1] === "rm")).toBe(false);
    });

    it("F3 preserves an environment when querying its tracked remote fails", async () => {
        const f = fixture(); await f.prepare();
        git(f.root, "config", "branch.issue/7-test.remote", "origin");
        git(f.root, "config", "branch.issue/7-test.merge", "refs/heads/issue/7-test");
        git(f.root, "remote", "set-url", "origin", path.join(f.root, "missing-remote"));
        const before = readFileSync(f.registry.registryPath(f.paths), "utf8");
        await expect(f.engine.run("gc", {apply: true})).rejects.toThrow();
        expect(readFileSync(f.registry.registryPath(f.paths), "utf8")).toBe(before);
        expect(existsSync(path.join(f.root, ".worktree/i7/.git"))).toBe(true);
    });

    it("F3 distinguishes successful absence of a remote branch from query failure", () => {
        const f = fixture();
        expect(f.engine.modules.git.remoteBranchExists(f.root, "issue/7-test")).toBe(false);
        git(f.remote, "branch", "issue/7-test");
        expect(f.engine.modules.git.remoteBranchExists(f.root, "issue/7-test")).toBe(true);
    });

    it("F4 propagates a failing TEST stop through the guarded Compose operation", async () => {
        const f = fixture(); await f.prepare();
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "test"});
        const r = await runtime(f);
        r.fake.stopCode = 9;
        await expect(r.lifecycle.testStop(f.paths, 7)).rejects.toThrow("Compose failed (9)");
        expect(r.effects()).toHaveLength(1);
    });

    it("F5 destroys a prepared worktree with indexing disabled", async () => {
        const f = fixture(); await f.prepare();
        expect(await f.engine.run("destroy", 7, {force: true})).toMatchObject({status: "destroyed"});
        expect(existsSync(path.join(f.root, ".worktree/i7"))).toBe(false);
        expect(f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7)).toBeFalsy();
    });

    it("F5/F6 completes DEV up with indexing disabled and assigns through gh", async () => {
        const f = fixture(); await f.prepare();
        const r = await runtime(f, {test: false});
        const result = await r.lifecycle.up(f.paths, 7);
        expect(result.initialization.dev.status).toBe("ready");
        expect(result.assignee_added).toBe(true);
        expect(r.project.prepareFiles).toHaveBeenCalled();
        expect(r.processExec.mock.calls.filter(([command, args]) =>
            command === "gh" && (args.includes("assignees") || args[0] === "api" || args[1] === "edit"))
            .map(([, args, {cwd}]) => [args, cwd])).toEqual([
            [["issue", "view", "7", "--json", "assignees"], f.root],
            [["api", "user", "--jq", ".login"], f.root],
            [["issue", "edit", "7", "--add-assignee", "@me"], f.root],
        ]);
    });

    function deferred() {
        let resolve, reject;
        const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
        return {promise, resolve, reject};
    }

    it.each(["prepareWorkspace", "environmentFiles"])("F7 awaits async %s before publishing prepared state", async operation => {
        const started = deferred(), release = deferred();
        let finished = false;
        const f = fixture({[operation]: vi.fn(async () => { started.resolve(); await release.promise; finished = true; })});
        const preparing = f.prepare();
        await started.promise;
        expect(f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7)?.runtimeMode).not.toBe("prepared");
        expect(finished).toBe(false);
        release.resolve();
        expect(await preparing).toMatchObject({runtimeMode: "prepared"});
        expect(finished).toBe(true);
        f.project[operation].mockRejectedValue(new Error("async write failed"));
        await expect(f.prepare()).rejects.toThrow("async write failed");
    });

    it.each(["up", "testStart"])("F7 rejects async environment file failure during %s without publishing activation success", async command => {
        const f = fixture({environmentFiles: vi.fn()}); await f.prepare();
        const r = await runtime(f);
        f.project.environmentFiles.mockImplementation(async () => { await Promise.resolve(); throw new Error("async runtime write failed"); });
        await expect(r.lifecycle[command](f.paths, 7)).rejects.toThrow("async runtime write failed");
        const environment = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
        expect(environment.runtimeMode).toBe("prepared");
        expect(environment.activation.stage).toBe("intent");
        expect(environment.initialization[command === "up" ? "dev" : "test"].status).toBe("failed");
        expect(r.project.prepareDatabase).not.toHaveBeenCalled();
    });

    it("F8 repeats explicit TEST start without requiring template integrations", async () => {
        const f = fixture({}, {commands: [{id: "install-test", operation: "testDependencies", mode: "host", args: ["true"], completion: "installed", resume: "repeat",
            evidence: {inputs: [], readyFiles: ["vendor/autoload.php"], sharedDirectories: [], allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []}}]}); await f.prepare();
        const worktree = path.join(f.root, ".worktree/i7");
        mkdirSync(path.join(worktree, "vendor")); writeFileSync(path.join(worktree, "vendor/autoload.php"), "<?php");
        const r = await runtime(f, {dev: false});
        r.dependencies.naming.migrationChanges.mockReturnValue({changed: true, files: ["schema.sql"]});
        for (let count = 0; count < 2; count++) { expect(await r.lifecycle.testStart(f.paths, 7)).toMatchObject({status: "running", cold_database: true}); }
        expect(r.project.prepareDatabase).toHaveBeenCalledTimes(2);
        expect(r.project.testDependencies.mock.calls.every(([context]) => context.cold)).toBe(true);
    });

    it.each(["ready", "missing", "undeclared"])("WP4 TEST ready files select the full database path when %s", async status => {
        const evidence = {inputs: [], readyFiles: ["vendor/autoload.php"], sharedDirectories: [], allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []};
        const command = {id: "install-test", operation: "testDependencies", mode: "host", args: ["true"], completion: "installed", resume: "repeat", ...(status === "undeclared" ? {} : {evidence})};
        const f = fixture({}, {commands: [command]}); await f.prepare();
        const worktree = path.join(f.root, ".worktree/i7");
        if (status !== "missing") { mkdirSync(path.join(worktree, "vendor")); writeFileSync(path.join(worktree, "vendor/autoload.php"), "<?php"); }
        const r = await runtime(f, {dev: false, templates: true});
        r.dependencies.naming.migrationChanges.mockReturnValue({changed: true, files: ["schema.sql"]});
        const published = await r.publishTemplate("test", "wp4-test");
        const buildTemplate = vi.fn(async () => published);
        r.dependencies.templates = {...r.dependencies.templates, buildTemplate, withDatabasePreparation: async (_paths, action) => action({})};
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        for (let count = 0; count < 2; count++) { await lifecycle.testStart(f.paths, 7); }
        expect(buildTemplate).toHaveBeenCalledTimes(status === "ready" ? 1 : 2);
        expect(r.project.testDependencies.mock.calls.map(([context]) => context.cold)).toEqual([true, true]);
        expect(f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7).initialization.test.status).toBe("ready");
    });

    it.each([null, "prepared", "full"])("WP1 up prepares only DEV from mode %s", async mode => {
        const f = fixture(); await f.prepare();
        if (mode === null) { await f.registry.removeEnvironment(f.paths, 7); }
        else { await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: mode}); }
        const r = await runtime(f);
        r.dependencies.naming.migrationChanges.mockReturnValue({changed: true, files: ["dev.sql"]});
        const result = await r.lifecycle.up(f.paths, 7);
        expect(result).toMatchObject({cold_database: true, cold_database_reasons: ["dev.sql"]});
        expect(result.initialization.test).toBeUndefined();
        expect(r.project.prepareDatabase.mock.calls.map(([context]) => context.kind)).toEqual(["dev"]);
        expect(r.effects().every(([, args]) => args.includes("synthetic-i7-dev"))).toBe(true);
        expect(r.project.testDependencies).not.toHaveBeenCalled();
        expect(f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7).runtimeMode).toBe("full");
    });

    it("WP1 requires explicit TEST start after DEV reactivation and reuses only confirmed readiness", async () => {
        const f = fixture(); await f.prepare(); const r = await runtime(f);
        await r.lifecycle.up(f.paths, 7);
        expect((await r.lifecycle.testReadiness(f.paths, 7)).current).toBe(false);
        // Controlled Docker discovery for down, then DEV restart through the same up path used by edge.
        r.dependencies.edge = {stopEdge: vi.fn()};
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        await lifecycle.down(f.paths, 7);
        await lifecycle.up(f.paths, 7);
        expect(await lifecycle.edgeControl(f.paths, "disable")).toMatchObject({environments: [{runtimeMode: "full"}]});
        expect((await lifecycle.testReadiness(f.paths, 7)).current).toBe(false);
        expect(r.project.testDependencies).not.toHaveBeenCalled();
        expect(await lifecycle.testStart(f.paths, 7, {ifNeeded: true})).not.toHaveProperty("reused");
        expect(await lifecycle.testStart(f.paths, 7, {ifNeeded: true})).toMatchObject({reused: true});
        expect(r.project.testDependencies).toHaveBeenCalledOnce();
        r.fake.profile = "changed-profile";
        expect((await lifecycle.testReadiness(f.paths, 7)).current).toBe(false);
        r.fake.profile = null;
        r.fake.running = false;
        expect((await lifecycle.testReadiness(f.paths, 7)).current).toBe(false);
    });

    it("WP1 leaves unfinished TEST copying untouched during DEV up and recovers it on test-start", async () => {
        const f = fixture(); await f.prepare(); const r = await runtime(f, {templates: true});
        const owner = await f.registry.installationId(f.paths);
        const attempt = {id: "pending-test-copy", operation: "create-volume", installationId: owner, identity: {kind: "test", issue: 7}, volume: "synthetic-i7-test_db_data"};
        await f.registry.checkpointAttempt(f.paths, 7, attempt);
        await f.registry.checkpointDatabase(f.paths, 7, "test", {stage: "copying", origin: "template"}, "old-key");
        const before = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
        r.dependencies.naming = {...r.dependencies.naming, migrationChanges: () => ({changed: false, files: []})};
        r.dependencies.templates = {withDatabasePreparation: async (_paths, action) => action({}),
            buildTemplate: vi.fn(async (_paths, _commit, kind) => r.publishTemplate(kind, `${kind}-key`)), withTemplateCopy: async (_paths, _key, action) => action()};
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        await lifecycle.up(f.paths, 7);
        const after = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
        expect(after.attempts[attempt.id]).toEqual(before.attempts[attempt.id]);
        expect(after.databases.test).toEqual(before.databases.test);
        expect(r.dependencies.resource_attempts.stopAttemptProcesses).not.toHaveBeenCalled();
        expect(r.dependencies.resource_attempts.stopAttemptContainers.mock.calls.every(([item]) => item.identity.kind !== "test")).toBe(true);
        expect(r.dependencies.resource_attempts.discoverAttemptProcesses.mock.calls.every(([, identity]) => identity.kind === "dev")).toBe(true);
        await lifecycle.testStart(f.paths, 7);
        expect(r.dependencies.resource_attempts.stopAttemptProcesses).toHaveBeenCalledWith(expect.objectContaining({id: attempt.id}));
        expect(r.dependencies.resource_attempts.stopAttemptContainers).toHaveBeenCalledWith(expect.objectContaining({id: attempt.id}), {onlyRoles: ["copy-task"]});
    });

    it("WP1 ignores project-only logs while untagged mutating commands and volume mounts block", async () => {
        const f = fixture(), project = `wp1-project-${process.pid}`, volume = `wp1-volume-${process.pid}`;
        const requests = [
            ["compose", "--progress", "quiet", "--ansi", "never", "-p", project, "logs", "-f"],
            ["compose", "-p", project, "run", "--rm", "app", "true"],
            ["compose", `--project-name=${project}`, "exec", "app", "bin/console", "about"],
            ["--mount", `source=${volume},target=/data`],
        ];
        const children = requests.map(args => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], {env: {}, stdio: "ignore"}));
        try {
            await Promise.all(children.map(child => new Promise(resolve => child.once("spawn", resolve))));
            const resources = f.engine.modules.resource_attempts;
            const attempt = {id: "wp1-test-attempt", installationId: "owner", identity: {project, volume, kind: "dev", issue: 7}};
            const facts = await resources.attemptProcesses(attempt);
            expect(facts.map(fact => fact.pid).sort()).toEqual(children.slice(1).map(child => child.pid).sort());
            await expect(resources.stopAttemptProcesses(attempt)).rejects.toThrow(new RegExp(`PID=${children[1].pid}.*resource=${project}.*kill -TERM ${children[1].pid}`));
            for (const child of children.slice(1)) { child.kill(); }
            await Promise.all(children.slice(1).map(child => new Promise(resolve => child.once("exit", resolve))));
            await expect(resources.stopAttemptProcesses(attempt)).resolves.toBeUndefined();
            expect(children[0].exitCode).toBeNull();
        } finally {
            for (const child of children) { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); } }
            await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? null : new Promise(resolve => child.once("exit", resolve))));
        }
    });

    it.each([false, true])("blocks an untagged project process only for an unfinished database attempt (completed=%s)", async completed => {
        const f = fixture();
        await f.prepare();
        const r = await runtime(f);
        const installationId = await f.registry.installationId(f.paths);
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full", infrastructureAttempted: true});
        await f.registry.checkpointAttempt(f.paths, 7, {id: "test-database-attempt", installationId, operation: "create-volume",
            identity: {issue: 7, kind: "test", role: "database-empty"}, applicationExposed: completed,
            ...(completed ? {generation: {name: "synthetic-i7-test_db_data"}} : {}),
        });
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "compose", "-p",
            "synthetic-i7-test", "exec", "app", "true"], {env: {}, stdio: "ignore"});
        const exited = new Promise(resolve => child.once("exit", resolve));
        try {
            await new Promise(resolve => child.once("spawn", resolve));
            if (completed) { await expect(r.lifecycle.down(f.paths, 7)).resolves.toMatchObject({status: "stopped"}); }
            else { await expect(r.lifecycle.down(f.paths, 7)).rejects.toThrow("Cannot confirm resource task ownership"); }
            expect(child.exitCode).toBeNull();
        } finally {
            child.kill();
            await exited;
        }
    });

    it.each(["dev", "test"])("F10 rejects reset before effects for a %s-only stack", async kind => {
        const f = fixture(); await f.prepare();
        const r = await runtime(f, {dev: kind === "dev", test: kind === "test", templates: true});
        await expect(r.lifecycle.resetDb(f.paths, 7)).rejects.toThrow("requires both DEV and TEST");
        expect(r.project.ensureImage).not.toHaveBeenCalled();
        expect(r.effects()).toHaveLength(0);
    });

    it("F10 rejects reset without the project migration operation before effects", async () => {
        const f = fixture(); await f.prepare();
        const r = await runtime(f, {templates: true});
        await expect(r.lifecycle.resetDb(f.paths, 7)).rejects.toThrow("Missing project command: migrateDatabase");
        expect(r.project.ensureImage).not.toHaveBeenCalled();
    });

    it.each([0, 9])("F4/F10 delegates DEV migrations and handles TEST reset stop code %s", async code => {
        const f = fixture(); await f.prepare();
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full"});
        const r = await runtime(f, {templates: true});
        r.dependencies.naming = {...r.dependencies.naming, migrationChanges: () => ({changed: true, files: ["schema.sql"]})};
        r.dependencies.naming = {...r.dependencies.naming, migrationChanges: () => ({changed: false, files: []})};
        r.dependencies.templates = {withDatabasePreparation: async (_paths, action) => action({}),
            buildTemplate: vi.fn(async (_paths, _commit, kind) => r.publishTemplate(kind, `${kind}-template`)), withTemplateCopy: async (_paths, _key, action) => action()};
        const migrate = vi.fn(); r.project.migrateDatabase = migrate;
        r.fake.stopCode = code;
        const resetting = createLifecycle(r.dependencies, r.configuration).resetDb(f.paths, 7);
        if (code) { await expect(resetting).rejects.toThrow("Compose failed (9)"); }
        else { expect(await resetting).toMatchObject({status: "reset"}); }
        expect(migrate).toHaveBeenCalledOnce();
        expect(migrate).toHaveBeenCalledWith(expect.objectContaining({kind: "dev", issue: 7, image: "fixture:dev"}), expect.any(Function));
        expect(r.effects().some(([, args]) => args.includes("app:migration:migrate:all"))).toBe(false);
        const testState = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7).initialization.test;
        expect(testState).toMatchObject(code ? {status: "failed", lastFailedStage: "stop-test"} : {status: "pending", stage: "awaiting-test-start"});
    });

    it.each(["null", "[]", "{}", "false"])("F11 preserves an existing invalid registry document %s", async content => {
        const f = fixture(); mkdirSync(f.paths.locks, {recursive: true});
        writeFileSync(f.registry.registryPath(f.paths), content);
        expect(() => f.registry.readRegistry(f.paths)).toThrow("Invalid environment registry");
        await expect(f.registry.upsertEnvironment(f.paths, {issue: 7})).rejects.toThrow("Invalid environment registry");
        expect(readFileSync(f.registry.registryPath(f.paths), "utf8")).toBe(content);
    });

    it("F12 resolves from a registered worktree after an earlier worktree directory disappears", async () => {
        const root = repo(), missing = path.join(root, "missing"), caller = path.join(root, "caller");
        git(root, "worktree", "add", "-b", "missing", missing);
        git(root, "worktree", "add", "-b", "caller", caller);
        renameSync(missing, `${missing}-moved`);
        const engine = createEngine(syntheticConfiguration(), {managementRoot: root, callerRoot: caller});
        expect(engine.callerRoot).toBe(caller);
        expect((await engine.run("resolve", 7)).payload.environment).toBe("missing");
    });


    // Findings below refer to code-review-multienv-cf794d07.md.
    it.each(["container", "network"])("review F1 refuses first approval of a foreign %s generation and rechecks before effect", async type => {
        const f = fixture(); mkdirSync(f.paths.locks, {recursive: true});
        const owner = await f.registry.installationId(f.paths);
        const identity = attemptId => ({installationId: owner, issue: 7, kind: "test", role: "environment", attemptId});
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full", runtimeResources: {test: identity("a")}});
        const labels = {...f.engine.modules.resources.resourceLabels(identity("b")), "com.docker.compose.project": "synthetic-i7-test"};
        const value = {Id: "resource", Name: type === "network" ? "synthetic-i7-test_default" : "/app", Created: "2026-01-01T00:00:00Z", Labels: labels, Config: {Labels: labels}, State: {Running: true}, Mounts: [], Containers: {}};
        const item = {type, id: value.Id, created: value.Created, labels, value};
        const dockerExec = vi.fn(async (_command, args) => {
            if (args.includes("inspect")) { return {code: 0, stdout: JSON.stringify([value]), stderr: ""}; }
            if (type === "container" && args[0] === "ps" || args[0] === type && args[1] === "ls") {
                return {code: 0, stdout: "resource", stderr: ""};
            }
            return {code: 0, stdout: "", stderr: ""};
        });
        const r = await runtime(f);
        const teardown = r.injectExec(dockerExec);
        const environment = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
        await expect(teardown.assertCurrentResource(item, 7, owner, environment)).rejects.toThrow(/generation proof mismatch/);
        // Even an internally consistent approved snapshot cannot authorize a different registry generation.
        await expect(teardown.actOnResource(item, "remove", {issue: 7, installationId: owner, environment})).rejects.toThrow(/generation proof mismatch/);
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        if (type === "container") { await expect(lifecycle.down(f.paths, 7)).rejects.toThrow(/generation proof mismatch/); }
        await expect(lifecycle.destroy(f.paths, 7)).rejects.toThrow(/generation proof mismatch/);
        expect(f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7).removal).toBeUndefined();
        expect(dockerExec.mock.calls.every(([, args]) => !["rm", "stop"].some(action => args.includes(action)))).toBe(true);
        const own = {...item, labels: {...labels, "com.synthetic.attempt": "a"}};
        await expect(teardown.assertCurrentResource(own, 7, owner, environment)).resolves.toBeUndefined();
    });

    it.each(["stale", "missing", "unavailable-history"])("review F2 preserves local commits with %s tracking evidence", async evidence => {
        const f = fixture(); await f.prepare();
        const worktree = path.join(f.root, ".worktree/i7");
        git(worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "local-only");
        const local = git(worktree, "rev-parse", "HEAD");
        git(f.root, "push", "-u", "origin", "issue/7-test");
        if (evidence === "stale") { git(f.remote, "update-ref", "refs/heads/issue/7-test", git(f.remote, "rev-parse", "main")); }
        else {
            if (evidence === "missing") { git(f.root, "update-ref", "-d", "refs/remotes/origin/issue/7-test"); }
            git(f.remote, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "server-only");
            git(f.remote, "update-ref", "refs/heads/issue/7-test", "HEAD");
        }
        if (evidence === "unavailable-history") {
            git(f.remote, "config", "uploadpack.hideRefs", "refs/heads/main");
            const original = f.engine.modules.git.confirmedRemoteTip;
            f.engine.modules.git.confirmedRemoteTip = async () => { throw new Error("server history unavailable"); };
            try { await expect(f.engine.run("destroy", 7)).rejects.toThrow("Cannot confirm remote branch history"); }
            finally { f.engine.modules.git.confirmedRemoteTip = original; }
        } else { await expect(f.engine.run("destroy", 7)).rejects.toThrow("unpushed commit"); }
        expect(existsSync(path.join(worktree, ".git"))).toBe(true);
        expect(git(worktree, "rev-parse", "HEAD")).toBe(local);
        const tracking = f.engine.modules.git.remoteHead(f.root, "issue/7-test");
        expect(tracking).toBe(evidence === "missing" ? null : local);
    });

    it("review F5 refuses prepare before Git and configuration effects after a partial activation", async () => {
        const files = vi.fn(), f = fixture({environmentFiles: files}); await f.prepare();
        await f.registry.upsertEnvironment(f.paths, {issue: 7, infrastructureAttempted: true, activation: {composeAttempt: {status: "failed", residuals: [{uncertain: true}]}}});
        const before = readFileSync(f.registry.registryPath(f.paths), "utf8");
        files.mockClear();
        const fetch = vi.spyOn(f.engine.modules.git, "fetchSnapshot");
        await expect(f.prepare()).rejects.toThrow(/infrastructure|activation/i);
        expect(fetch).not.toHaveBeenCalled(); expect(files).not.toHaveBeenCalled();
        expect(readFileSync(f.registry.registryPath(f.paths), "utf8")).toBe(before);
    });

    it("review F6 resolves local worktrees and lists warnings even when another tracked issue has an offline remote", async () => {
        const f = fixture(); await f.prepare();
        await f.engine.run("prepare", 8, {branch: "issue/8-test"});
        git(f.root, "config", "branch.issue/8-test.remote", "origin");
        git(f.root, "config", "branch.issue/8-test.merge", "refs/heads/issue/8-test");
        git(f.root, "remote", "set-url", "origin", path.join(f.root, "offline"));
        expect((await f.engine.run("resolve", 7)).payload).toMatchObject({worktree: path.join(f.root, ".worktree/i7"), warnings: [expect.stringContaining("issue 8")]});
        expect(await f.engine.run("list")).toMatchObject({environments: expect.any(Array), warnings: [expect.stringContaining("Cleanup candidates incomplete")]});
        await expect(f.engine.run("gc", {apply: true})).rejects.toThrow();
        await expect(f.engine.run("destroy", 7)).rejects.toThrow("Cannot confirm remote branch history");
    });

    it("preserves an environment when the only cleanup reason was cached before reopening", async () => {
        const issueState = vi.fn(() => "CLOSED");
        const f = fixture({github: args => args.includes("state")
            ? {code: 0, stdout: JSON.stringify({state: issueState()}), stderr: ""}
            : githubProcess(args)});
        await f.prepare();
        writeFileSync(path.join(f.root, ".git/info/exclude"), "var/\n");
        git(f.root, "push", "-u", "origin", "issue/7-test");
        expect(await f.engine.run("gc")).toMatchObject({candidates: [{issue: 7, reasons: ["closed issue"]}]});
        expect(issueState).toHaveBeenCalledTimes(1);

        issueState.mockReturnValue("OPEN");
        expect(await f.engine.run("gc", {apply: true})).toMatchObject({
            removed: [], skipped: [{issue: 7, reasons: [expect.stringContaining("Issue 7 is open")]}],
        });
        expect(issueState).toHaveBeenCalledTimes(2);
        expect(existsSync(path.join(f.root, ".worktree/i7/.git"))).toBe(true);
        expect(f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7).removal).toBeUndefined();
    });

    it("review F7 restores a remote-only branch upstream when creation resumes after worktree add", async () => {
        const f = fixture(); git(f.remote, "branch", "issue/7-test");
        await expect(f.engine.run("prepare", 7, {branch: "issue/7-test", observe: boundary => {
            if (boundary === "creation:after-worktree") { throw new Error("interrupted creation"); }
        }})).rejects.toThrow("interrupted creation");
        expect(f.engine.modules.git.tracksOwnRemoteBranch(f.root, "issue/7-test")).toBe(false);
        expect(await f.prepare()).toMatchObject({environment: "prepared"});
        expect(f.engine.modules.git.tracksOwnRemoteBranch(f.root, "issue/7-test")).toBe(true);
        expect(git(path.join(f.root, ".worktree/i7"), "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/issue/7-test");
    });

    it("review F8 ignores disabled edge during reads and refuses activation before effects", async () => {
        const f = fixture(); await f.prepare();
        f.registry.writeConfig(f.paths, {tailscaleEnabled: true, memoryWarnMb: 2048});
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full"});
        const r = await runtime(f, {cmm: true}), edgeCall = vi.fn(() => { throw new Error("disabled edge called"); });
        r.dependencies.edge = {enabled: false, tailnetNodeName: edgeCall};
        const priority = vi.fn((_worktree, _kind, callback) => callback());
        r.dependencies.index_control = {...r.dependencies.index_control, withIndexPriority: priority};
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        expect((await lifecycle.resolve(f.paths, 7)).payload).toMatchObject({addresses: {tailnet: null}, warnings: expect.arrayContaining([expect.stringContaining("project configuration disables edge")])});
        expect((await lifecycle.list(f.paths)).environments).toHaveLength(1);
        for (const command of ["up", "testStart"]) { await expect(lifecycle[command](f.paths, 7)).rejects.toThrow("migrate the configuration before activation"); }
        expect(priority).not.toHaveBeenCalled();
        expect(edgeCall).not.toHaveBeenCalled();
        expect(r.project.prepareFiles).not.toHaveBeenCalled();
        expect(r.project.ensureImage).not.toHaveBeenCalled();
    });

    it("review F9 rejects an enabled template capability without declarative build policies", () => {
        expect(() => syntheticConfiguration({features: {templates: true}})).toThrow("$.templates");
    });

    it("review F10 tags permission recovery with the configured environment variable", async () => {
        const f = fixture(); await f.prepare();
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full"});
        const worktree = path.join(f.root, ".worktree/i7"), r = await runtime(f);
        const run = vi.fn(async (command, args, options) => {
            if (command === "git" && args[0] === "worktree") { return {code: 1, stdout: "", stderr: "permission denied"}; }
            return f.engine.modules.exec.exec(command, args, options);
        });
        run.mockImplementation(async (command, args, options) => {
            if (command === "git" && args[0] === "worktree") { return {code: 1, stdout: "", stderr: "permission denied"}; }
            if (command === "docker") { return r.fake.exec(command, args, options); }
            return f.engine.modules.exec.exec(command, args, options);
        });
        r.dependencies.exec = {...r.dependencies.exec, exec: run};
        removalProbe.target = worktree;
        await expect(createLifecycle(r.dependencies, r.configuration).destroy(f.paths, 7, {force: true})).rejects.toThrow("registration remains");
        const call = run.mock.calls.find(([command, args]) => command === "docker" && args[0] === "run");
        expect(call).toBeDefined();
        const token = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7).removal.cleanup.token;
        expect(call[2].env.SYNTHETIC_ATTEMPT).toBe(token);
        expect(call[2].env.COLLECTA_TEMPLATE_ATTEMPT).toBeUndefined();
    });

    it("review F11 checks the newly prepared environment after waiting for the issue lease", async () => {
        const f = fixture(); await f.prepare();
        await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "full"});
        const r = await runtime(f, {templates: true});
        r.project.migrateDatabase = vi.fn();
        const lifecycle = createLifecycle(r.dependencies, r.configuration);
        const entered = deferred(), release = deferred();
        const owner = withLock(f.registry.issueLock(f.paths, 7), "exclusive", async () => {
            entered.resolve(); await release.promise;
            await f.registry.upsertEnvironment(f.paths, {issue: 7, runtimeMode: "prepared"});
        });
        await entered.promise;
        const resetting = lifecycle.resetDb(f.paths, 7);
        const assertion = expect(resetting).rejects.toThrow("explicitly before resetting");
        release.resolve(); await owner; await assertion;
        expect(r.project.ensureImage).not.toHaveBeenCalled();
        expect(r.effects()).toHaveLength(0);
    });

    it("review F12 supports factory resolve with omitted issue", async () => {
        const f = fixture();
        expect(await f.engine.run("resolve")).toEqual(await f.engine.run("resolve", null));
        await f.prepare();
        expect((await f.engine.run("resolve")).payload).toMatchObject({issue: 7, worktree: path.join(f.root, ".worktree/i7")});
    });


    function worker(root, options, env = process.env) {
        const child = fork(fileURLToPath(new URL("../../fixtures/multienv/worker.mjs", import.meta.url)), [root, "", JSON.stringify(options)], {env, stdio: ["ignore", "pipe", "pipe", "ipc"]});
        child.messages = []; child.errors = "";
        child.on("message", message => child.messages.push(message));
        child.stderr.on("data", data => { child.errors += data; });
        child.closed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({code, signal})); });
        return child;
    }
    function killPid(pid) {
        if (!pid) { return; }
        try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") { throw error; } }
    }
    async function until(predicate) {
        const deadline = Date.now() + 10_000;
        while (!predicate()) {
            if (Date.now() > deadline) { throw new Error("Process did not reach expected boundary."); }
            await sleep(10);
        }
    }

    it.each(["push", "apply"])("review F3 keeps the issue lease while the real stash %s path survives its owner", async action => {
        const f = fixture();
        writeFileSync(path.join(f.root, ".git/info/exclude"), ".worktree/\nvar/\n");
        await f.prepare();
        writeFileSync(path.join(f.root, "user.txt"), "preserve this work");
        const bin = path.join(f.root, "fake-bin"); mkdirSync(bin);
        // Keep the shim outside the source snapshot; it pauses exactly the production stash path.
        const exclude = path.join(f.root, ".git/info/exclude");
        writeFileSync(exclude, `${readFileSync(exclude, "utf8")}fake-bin/\nstash-started\nrelease-stash\nstash-output\n`);
        const realGit = execFileSync("which", ["git"], {encoding: "utf8"}).trim();
        const shim = path.join(bin, "git");
        writeFileSync(shim, `#!/usr/bin/env bash
    set -euo pipefail
    if [[ "\${1:-}" == stash && "\${2:-}" == ${action} ]]; then
        echo $$ > "$STASH_PROBE_ROOT/stash-started"
        while [[ ! -f "$STASH_PROBE_ROOT/release-stash" ]]; do sleep 0.02; done
        exec "$STASH_REAL_GIT" "$@" > "$STASH_PROBE_ROOT/stash-output" 2>&1
    fi
    exec "$STASH_REAL_GIT" "$@"
    `); chmodSync(shim, 0o755);
        const child = worker(f.root, {action: "move-changes", worktree: path.join(f.root, ".worktree/i7")}, {...process.env, PATH: `${bin}:${process.env.PATH}`, STASH_PROBE_ROOT: f.root, STASH_REAL_GIT: realGit});
        let pid;
        try {
            await until(() => child.messages.some(message => message.event === "ready")); child.send("go");
            await until(() => existsSync(path.join(f.root, "stash-started")));
            pid = Number(readFileSync(path.join(f.root, "stash-started"), "utf8"));
            child.kill("SIGKILL"); await child.closed;
            const filename = f.registry.issueLock(f.paths, 7);
            expect(spawnSync("flock", ["-n", filename, "true"]).status).toBe(1);
            writeFileSync(path.join(f.root, "release-stash"), "release");
            await until(() => spawnSync("flock", ["-n", filename, "true"]).status === 0);
            if (action === "apply") { expect(readFileSync(path.join(f.root, ".worktree/i7/user.txt"), "utf8")).toBe("preserve this work"); }
            else { expect(git(f.root, "stash", "show", "--include-untracked", "--name-only")).toContain("user.txt"); }
        } finally {
            writeFileSync(path.join(f.root, "release-stash"), "release");
            if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
            await child.closed;
            killPid(pid);
        }
    });

    it("review F4 persists cancellation failure and reconciles new inactive resources before releasing the issue lease", async () => {
        const f = fixture(), child = worker(f.root, {action: "activation-cancel"});
        try {
            await until(() => child.messages.some(message => message.event === "ready")); child.send("go");
            await until(() => child.messages.some(message => message.event === "activation-running"));
            child.kill("SIGTERM");
            expect(await child.closed, child.errors).toEqual({code: 143, signal: null});
            const environment = f.registry.findEnvironment(f.registry.readRegistry(f.paths), 7);
            expect(environment.initialization.test).toMatchObject({status: "failed", lastFailedStage: "compose"});
            expect(environment.activation.composeAttempt).toMatchObject({status: "failed", residuals: []});
            expect(readFileSync(path.join(f.root, "activation-cleaned"), "utf8")).toBe("cleaned");
            expect(spawnSync("flock", ["-n", f.registry.issueLock(f.paths, 7), "true"]).status).toBe(0);
        } finally {
            if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
            await child.closed;
        }
    });


    it("review F1 accepts only locally recorded copy and cleanup task generations", async () => {
        const f = fixture(); mkdirSync(f.paths.locks, {recursive: true});
        const owner = await f.registry.installationId(f.paths);
        const identity = {installationId: owner, issue: 7, kind: "test", role: "database-copy", attemptId: "copy-a"};
        const environment = {attempts: {"copy-a": {identity, volume: "copy-volume"}}};
        const labels = f.engine.modules.resources.resourceLabels({...identity, role: "copy-task"});
        const item = {type: "container", id: "copy", labels, value: {Mounts: [{Type: "volume", Name: "copy-volume"}]}};
        await expect(f.engine.modules.teardown.assertCurrentResource(item, 7, owner, environment)).resolves.toBeUndefined();
        await expect(f.engine.modules.teardown.assertCurrentResource(item, 7, owner, {})).rejects.toThrow("generation proof mismatch");
        const cleanupLabels = {...f.engine.modules.resources.resourceLabels({...identity, role: "environment", attemptId: "removal-a"}), "com.docker.compose.project": "synthetic-i7-test"};
        const cleanup = {type: "container", id: "cleanup", labels: cleanupLabels, value: {Name: "/cleanup-name"}};
        environment.removal = {id: "removal-a", cleanup: {name: "cleanup-name", labels: cleanupLabels}};
        await expect(f.engine.modules.teardown.assertCurrentResource(cleanup, 7, owner, environment)).resolves.toBeUndefined();
        await expect(f.engine.modules.teardown.assertCurrentResource({...cleanup, value: {Name: "/other"}}, 7, owner, environment)).rejects.toThrow("generation proof mismatch");
    });

    it("review F4 refuses failure checkpoint and cleanup after losing the issue lease", async () => {
        const f = fixture(), child = worker(f.root, {action: "activation-cancel", loseLease: true});
        try {
            await until(() => child.messages.some(message => message.event === "ready")); child.send("go");
            await until(() => child.messages.some(message => message.event === "activation-running"));
            const before = readFileSync(f.registry.registryPath(f.paths), "utf8");
            child.kill("SIGTERM");
            expect(await child.closed).toEqual({code: 143, signal: null});
            expect(child.errors).toContain("Lock ownership lost");
            expect(readFileSync(f.registry.registryPath(f.paths), "utf8")).toBe(before);
            expect(existsSync(path.join(f.root, "activation-cleaned"))).toBe(false);
        } finally {
            if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
            await child.closed;
        }
    });

});
