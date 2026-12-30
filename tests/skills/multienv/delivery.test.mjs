import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {execFileSync, spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {installMultienv, SKILL} from "../../fixtures/multienv/selective-install.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UUID = "12345678-1234-4234-8234-123456789abc";
const temporary = [];
function temp() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "multienv-delivery-"));
    temporary.push(root);
    return root;
}
function write(root, relative, data) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), {recursive: true});
    fs.writeFileSync(path.join(root, relative), data);
}
const read = (root, relative) => fs.readFileSync(path.join(root, relative), "utf8");
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8"}).trim();
function repository() {
    const root = temp();
    git(root, "init", "-q", "--initial-branch=main");
    write(root, ".gitignore", ".worktree\nvar\n");
    git(root, "add", ".gitignore");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
    return root;
}

function cli(installed, cwd, args, environment = {}) {
    return spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"),
        ...args], {
        cwd, encoding: "utf8", env: {...process.env, MULTIENV_DELIVERY_PROBE: path.join(cwd, "var/observation.json"), ...environment},
    });
}

function configureObservation(root) {
    const configuration = JSON.parse(read(ROOT, "tests/fixtures/multienv/config.json"));
    configuration.hooks = {module: "project-hooks.mjs"};
    configuration.commands = [{id: "observe", operation: "environmentFiles", mode: "hook", hook: "observe", completion: "Recorded.", resume: "Repeat."}];
    write(root, ".agents/config/multienv.json", JSON.stringify(configuration));
    write(root, "project-hooks.mjs", `import fs from "node:fs";
import path from "node:path";
import {spawnSync} from "node:child_process";
export function observe({managementRoot}) {
    const directory = path.join(managementRoot, ".worktree/state");
    const paths = {main: managementRoot, directory, locks: path.join(directory, "locks"), configRoot: path.join(managementRoot, ".worktree/config")};
    const files = ${JSON.stringify(["templates/probe.json", "template-builds/probe.json", "dependency-cache/probe.json", "codebase-memory/probe.json"])};
    const observation = {
        id: fs.readFileSync(path.join(paths.directory, "installation-id"), "utf8").trim(),
        registry: JSON.parse(fs.readFileSync(path.join(paths.directory, "environments.json"), "utf8")),
        state: files.map(file => fs.readFileSync(path.join(paths.directory, file), "utf8")),
        config: fs.readFileSync(path.join(paths.configRoot, "edge/probe.json"), "utf8"),
        lock: fs.readFileSync(path.join(paths.locks, "issue-7.lock"), "utf8"),
        lockHeld: spawnSync("flock", ["-n", path.join(paths.locks, "issue-7.lock"), "true"]).status === 1,
        privateData: fs.readFileSync(path.join(process.cwd(), "var/private.txt"), "utf8"),
        paths,
    };
    fs.writeFileSync(process.env.MULTIENV_DELIVERY_PROBE, JSON.stringify(observation));
}
`);
}

function snapshot(root) {
    const entries = [];
    function walk(directory) {
        if (!fs.existsSync(directory)) { return; }
        for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
            if (entry.name === ".git") { continue; }
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) { entries.push([path.relative(root, full), "directory"]); walk(full); }
            else { entries.push([path.relative(root, full), fs.readFileSync(full).toString("base64")]); }
        }
    }
    walk(root);
    return entries;
}
afterEach(() => { for (const root of temporary.splice(0)) { fs.rmSync(root, {recursive: true, force: true}); } });

describe("selective multienv delivery", {timeout: 30_000}, () => {
    it("resolves plans without planning tools or read access to the source checkout", () => {
        const installed = installMultienv(temp), root = repository();
        const scripts = ".agents/skills/_shared/scripts";
        for (const file of ["task-plan/validate.mjs", "task-plan/difficulty.mjs", "model-hierarchy.mjs"]) {
            expect(fs.existsSync(path.join(installed, scripts, file))).toBe(false);
        }
        const flags = ["--permission", "--allow-child-process", `--allow-fs-read=${installed}`, `--allow-fs-read=${root}`];
        const run = (...args) => spawnSync(process.execPath, [...flags, ...args], {cwd: root, encoding: "utf8"});
        const denied = run("-e", "require('node:fs').readFileSync(process.argv[1])", path.join(ROOT, scripts, "task-plan/document.mjs"));
        expect(denied.status).toBe(1);
        expect(denied.stderr).toContain("ERR_ACCESS_DENIED");

        const config = JSON.parse(read(ROOT, "tests/fixtures/multienv/config.json"));
        const worktree = path.join(root, ".worktree/i7");
        git(root, "worktree", "add", "-qb", "issue/7-test", worktree);
        write(root, ".worktree/state/environments.json", JSON.stringify({version: 1, environments: [
            {issue: 7, worktree, runtimeMode: "prepared"},
        ]}));
        for (const enabled of [false, true]) {
            config.features.plans = enabled;
            write(root, ".agents/config/multienv.json", JSON.stringify(config));
            if (enabled) {
                write(worktree, "docs/plans/sample.md", "---\nplan_id: sample\nsource_identity: org/repo#7\n---\n## Execution\n- [ ] WP2\n");
            }
            const result = run(path.join(installed, SKILL, "scripts/cli.mjs"), "resolve", "7");
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({
                plan: enabled ? "docs/plans/sample.md" : null, next_wp: enabled ? "WP2" : null,
            });
        }
    });

    it("loads the complete v2 example and historical data contracts from the prepared package", async () => {
        const installed = installMultienv(temp), root = repository();
        fs.cpSync(path.join(installed, SKILL, "examples/project"), root, {recursive: true});
        git(root, "add", ".");
        git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "v2 example");
        const {loadProjectConfiguration} = await import(pathToFileURL(path.join(installed, ".agents/skills/_shared/scripts/multienv/config.mjs")));
        const {createEngine} = await import(pathToFileURL(path.join(installed, ".agents/skills/_shared/scripts/multienv/engine.mjs")));
        const config = await loadProjectConfiguration(path.join(root, ".agents/config/multienv-v2.json"), {managementRoot: root});
        expect(config.commands.filter(command => command.operation === "testDependencies").map(command => command.id)).toEqual(["cold-test", "testDependency"]);
        expect(config.database.kinds.dev.volumeKey).toBeUndefined();
        const engine = createEngine(config, {managementRoot: root, callerRoot: root});
        const identity = engine.modules.templates.templateIdentity(root, "HEAD", "dev");
        expect(identity).toMatchObject({database: "example", image: "postgres:18.6", migrations: [["migrations", expect.any(String)]]});
        expect(fs.existsSync(path.join(root, ".worktree"))).toBe(false);
    });
    it("loads the installer facade and v2 definitions from only the delivered closure", async () => {
        const installed = installMultienv(temp), root = temp();
        const facade = await import(pathToFileURL(path.join(installed, SKILL, "scripts/installers.mjs")));
        const {normalizeConfiguration} = await import(pathToFileURL(path.join(installed, ".agents/skills/_shared/scripts/multienv/config.mjs")));
        const configuration = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"},
            installers: {yarn: {service: "node", args: ["yarn", "install", "--immutable"]}}});
        write(root, "package.json", JSON.stringify({dependencies: {local: "file:vendor/acme/assets"}}));
        write(root, "yarn.lock", "lock"); write(root, ".yarnrc.yml", "nodeLinker: node-modules\n");
        write(root, "composer.lock", "{}"); write(root, "vendor/acme/assets/package.json", "{}");
        const evidence = configuration.commands[0].evidence;
        expect(facade.qualifyYarn({root, evidence})).toBe(true);
        expect(facade.yarnInputs({root, evidence}).paths.has("vendor/acme/assets/package.json")).toBe(true);
    });
    it("delivers only the declared closure, executable modes and help outside any consumer", () => {
        const installed = installMultienv(temp);
        const result = spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"), "--help"], {cwd: temp(), encoding: "utf8"});
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("--management-root");
        expect(fs.existsSync(path.join(installed, ".worktree"))).toBe(false);
        const consumer = repository();
        const initialized = spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"), "init-config"], {cwd: consumer, encoding: "utf8"});
        expect(initialized.status, initialized.stderr).toBe(0);
        expect(read(consumer, ".agents/config/multienv.json")).toBe(read(installed, `${SKILL}/templates/multienv.dist.json`));
        expect(fs.existsSync(path.join(consumer, ".worktree"))).toBe(false);
    });

    it("uses seeded manager state, config and the same issue lease from main and a .git-file worktree", () => {
        const installed = installMultienv(temp), main = repository(), remote = repository();
        git(main, "remote", "add", "origin", remote);
        const caller = path.join(main, ".worktree/i91");
        git(main, "worktree", "add", "-qb", "issue/91-test", caller);
        expect(fs.statSync(path.join(caller, ".git")).isFile()).toBe(true);
        configureObservation(main);
        write(main, ".gitignore", ".worktree\nvar\n.agents/config/*.local.json\n");
        write(main, ".agents/config/multienv.local.json", JSON.stringify({maxIssue: 100}));
        write(caller, ".agents/config/multienv.local.json", "invalid from another checkout");

        write(caller, "explicit.json", read(main, ".agents/config/multienv.json"));
        write(caller, "explicit.local.json", "must be ignored");

        write(main, "var/private.txt", "main-private");
        write(caller, "var/private.txt", "worktree-private");
        const registry = {version: 1, installationId: UUID, environments: [
            {issue: 91, branch: "issue/91-test", worktree: caller, runtimeMode: "prepared", initialization: {test: {status: "pending"}}},
        ]};
        write(main, ".worktree/state/installation-id", `${UUID}\n`);
        write(main, ".worktree/state/environments.json", JSON.stringify(registry));
        for (const file of ["templates", "template-builds", "dependency-cache", "codebase-memory"]) {
            write(main, `.worktree/state/${file}/probe.json`, `state-${file}`);
        }
        write(main, ".worktree/state/locks/issue-7.lock", "existing-shared-lock");
        const lockInode = fs.statSync(path.join(main, ".worktree/state/locks/issue-7.lock")).ino;
        write(main, ".worktree/config/edge/probe.json", "shared-config");
        for (const [cwd, privateData] of [[main, "main-private"], [caller, "worktree-private"]]) {
            const result = cli(installed, cwd, ["prepare", "7", "--branch", "issue/7-test"]);
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({environment: "prepared", runtimeMode: "prepared", git_update: {fetch: "ok"}});
            const seen = JSON.parse(read(cwd, "var/observation.json"));
            expect(seen).toMatchObject({id: UUID, config: "shared-config", lock: "existing-shared-lock", lockHeld: true, privateData});
            expect(seen.registry.environments).toContainEqual(registry.environments[0]);
            expect(seen.paths).toMatchObject({main, directory: path.join(main, ".worktree/state"), locks: path.join(main, ".worktree/state/locks"), configRoot: path.join(main, ".worktree/config")});
            expect(seen.state).toEqual(["state-templates", "state-template-builds", "state-dependency-cache", "state-codebase-memory"]);
            expect(cli(installed, cwd, ["initialization-state", "91", "test"]).stdout).toBe("pending\n");
            expect(fs.statSync(path.join(main, ".worktree/state/locks/issue-7.lock")).ino).toBe(lockInode);
        }
        expect(cli(installed, main, ["resolve", "101"]).stderr).toContain("between 1 and 100");
        const explicit = cli(installed, caller, ["--config", "explicit.json", "initialization-state", "91", "test"]);
        expect(explicit.status, explicit.stderr).toBe(0);
        expect(explicit.stdout).toBe("pending\n");
        const resolution = cli(installed, caller, ["resolve", "7"]);
        expect(resolution.status, resolution.stderr).toBe(0);
        expect(JSON.parse(resolution.stdout)).toMatchObject({worktree: path.join(main, ".worktree/i7"), environment: "prepared"});
        expect(read(main, "var/private.txt")).toBe("main-private");
        expect(read(caller, "var/private.txt")).toBe("worktree-private");
        expect(fs.existsSync(path.join(caller, ".worktree/state"))).toBe(false);
        expect(fs.existsSync(path.join(installed, ".worktree"))).toBe(false);
    });

    it("rejects the old option, mismatched roots and missing dependencies before filesystem effects", () => {
        const installed = installMultienv(temp), main = repository(), other = repository();
        configureObservation(main);
        const before = snapshot(main);
        const incompatible = cli(installed, main, ["--adapter", "adapter.mjs", "prepare", "7"]);
        expect(incompatible.status).toBe(1);
        expect(incompatible.stderr).toContain("Unknown option: --adapter");
        expect(snapshot(main)).toEqual(before);
        const otherBefore = snapshot(other);
        const mismatch = cli(installed, other, ["--management-root", main, "prepare", "7"]);
        expect(mismatch.status).toBe(1);
        expect(mismatch.stderr).toContain("does not belong");
        expect(snapshot(main)).toEqual(before);
        expect(snapshot(other)).toEqual(otherBefore);
        fs.unlinkSync(path.join(installed, ".agents/skills/_shared/scripts/multienv/registry.mjs"));
        const missing = cli(installed, main, ["prepare", "7"]);
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain("Multienv installation could not load its dependencies");
        expect(missing.stderr).toContain("registry.mjs");
        expect(snapshot(main)).toEqual(before);
    });

    it("rejects malformed or inapplicable arguments before creating state", () => {
        const installed = installMultienv(temp), root = repository();
        configureObservation(root);
        const before = snapshot(root);
        for (const args of [["prepare", "7", "--force"], ["destroy", "7", "extra"], ["prepare", "7", "--branch"], ["unknown"], ["prepare", "9007199254740992"],
            ["test-start", "7", "--on-demand"], ["guard-runtime", "dev", "--resume-pending-test"], ["template", "build"], ["template", "gc", "7"]]) {
            expect(cli(installed, root, args).status).toBe(1);
        }
        const unsupported = cli(installed, root, ["up", "7"]);
        expect(unsupported.status).toBe(1);
        expect(unsupported.stderr).toContain("Disabled multienv feature: dev");
        expect(snapshot(root)).toEqual(before);
    });

    it("renders a cleanup hint with the configured launcher or the bare command", () => {
        const installed = installMultienv(temp), root = repository();
        const data = JSON.parse(read(ROOT, "tests/fixtures/multienv/config.json"));
        write(root, ".worktree/state/environments.json", JSON.stringify({version: 1, environments: [
            {issue: 7, worktree: path.join(root, ".worktree/i7"), runtimeMode: "prepared", removal: {stage: "intent"}},
        ]}));
        for (const options of [{launcherName: "bin/env"}, {}]) {
            write(root, ".agents/config/multienv.json", JSON.stringify({...data, ...options}));
            const result = cli(installed, root, ["resolve", "7"]);
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({
                cleanup_candidates: [{type: "environment", issue: 7, reasons: ["unfinished removal"]}],
                cleanup_hint: options.launcherName ? "bin/env gc --apply" : "gc --apply",
            });
        }
    });

    it("guards the caller with matching runtime identity and keeps refusals read-only", () => {
        const installed = installMultienv(temp), main = repository(), branch = "issue/7-guard", worktree = path.join(main, ".worktree/i7");
        const data = JSON.parse(read(ROOT, "tests/fixtures/multienv/config.json"));
        data.features.dev = true;
        data.features.test = true;
        write(main, ".agents/config/multienv.json", JSON.stringify(data));
        const guard = (cwd, kind, ...flags) => cli(installed, cwd, ["guard-runtime", kind, ...flags]);
        const ordinary = snapshot(main);
        expect(guard(main, "test").status).toBe(0);
        expect(snapshot(main)).toEqual(ordinary);
        git(main, "worktree", "add", "-qb", branch, worktree);
        expect(guard(worktree, "dev").status).toBe(2);
        const registry = ".worktree/state/environments.json", description = "var/agent/env.json";
        const base = {issue: 7, branch, projectBase: "synthetic-i7", worktree};
        const state = (fields, identity = {}) => {
            const record = {...base, ...fields};
            write(main, registry, JSON.stringify({version: 1, environments: [record]}));
            write(worktree, description, JSON.stringify({version: 1, ...base, runtimeMode: record.runtimeMode, ...identity}));
            return read(main, registry);
        };
        let before = state({runtimeMode: "prepared"});
        expect(guard(worktree, "dev").status).toBe(2);
        expect(guard(worktree, "test", "--resume-pending-test").status).toBe(2);
        expect(read(main, registry)).toBe(before);
        const pending = {infrastructureAttempted: true, activation: {mode: "test", stage: "intent"}};
        before = state({runtimeMode: "prepared", ...pending});
        expect(guard(worktree, "test").status).toBe(2);
        expect(guard(worktree, "test", "--resume-pending-test").status).toBe(0);
        expect(read(main, registry)).toBe(before);
        state({runtimeMode: "prepared", ...pending, activation: {mode: "full", stage: "intent"}});
        expect(guard(worktree, "test", "--resume-pending-test").status).toBe(2);
        before = state({runtimeMode: "full"});
        expect(guard(worktree, "dev").status).toBe(0);
        expect(guard(worktree, "test").status).toBe(2);
        expect(read(main, registry)).toBe(before);
        const ready = {initialization: {test: {status: "ready"}}};
        state({runtimeMode: "test", ...ready});
        expect(guard(worktree, "dev").status).toBe(2);
        expect(guard(worktree, "test").status).toBe(0);
        before = state({runtimeMode: "full", ...ready}, {projectBase: "wrong-project"});
        expect(guard(worktree, "test").stderr).toContain("does not match the registry");
        expect(read(main, registry)).toBe(before);
        before = state({runtimeMode: "full", ...ready, removal: {stage: "intent"}});
        expect(guard(worktree, "dev").stderr).toContain("unfinished removal");
        expect(guard(worktree, "test", "--resume-pending-test").status).toBe(2);
        expect(read(main, registry)).toBe(before);
    });

    it("invalidates through the wrapper and runs the writer from the installed skill before prepare", async () => {
        const installed = installMultienv(temp), root = repository();
        const data = JSON.parse(read(ROOT, "tests/fixtures/multienv/config.json"));
        const command = {id: "install", operation: "testDependencies", mode: "service", service: "app",
            args: ["true"], completion: "Installed.", resume: "Retry.",
            evidence: {inputs: [], readyFiles: ["result"], sharedDirectories: [], allowedSymlinkTargets: [],
                environmentPrefixes: [], ownershipDirectories: [], wrappers: []}};
        data.commands = [command];
        const configFile = ".agents/config/multienv.json";
        write(root, configFile, JSON.stringify(data));
        const invalidated = cli(installed, root, ["dependency-invalidate", "install"]);
        expect(invalidated.status, invalidated.stderr).toBe(0);
        expect(invalidated.stdout).toBe("install\n");
        const generation = "var/agent/dependency-evidence/install.generation", previous = read(root, generation);
        const importInstalled = name => import(pathToFileURL(path.join(installed, ".agents/skills/_shared/scripts/multienv", `${name}.mjs`)).href);
        const [{createEvidence}, {createEngine}, {loadConfiguration}] = await Promise.all(["evidence", "engine", "config"].map(importInstalled));
        const configuration = loadConfiguration(path.join(root, configFile));
        const engine = createEngine(configuration, {managementRoot: root, callerRoot: root});
        const implementation = createEvidence(engine.modules, configuration);
        const context = {worktree: root, paths: engine.paths};
        let writer;
        await implementation.execute(command, context, {
            runtime: () => ({image: "fixture", workingDirectory: root, user: "0:0"}),
            contract: runtime => runtime,
            hook: () => null,
            run: args => {
                writer = args[4];
                const result = spawnSync(args[0], [...args.slice(1), "sh", "-c", "printf installed > result"], {cwd: root, encoding: "utf8"});
                return {code: result.status, stderr: result.stderr};
            },
        }, implementation.start([command], context));
        expect(writer).toBe(read(installed, `${SKILL}/assets/dependency-writer.sh`));
        const guarded = implementation.manualWriter(root, root, {stage: "install", noWait: true, program: ["touch", "manual"]});
        expect(spawnSync(guarded[0], guarded.slice(1), {cwd: root}).status).toBe(0);
        expect(fs.existsSync(path.join(root, "manual"))).toBe(true);
        expect(read(root, "result")).toBe("installed");
        expect(read(root, generation)).not.toBe(previous);
        expect(fs.existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("delivers the public module and reads both generations of worktree metadata", async () => {
        const installed = installMultienv(temp), main = repository(), branch = "issue/7-delivery", worktree = path.join(main, ".worktree/i7");
        const api = await import(pathToFileURL(path.join(installed, SKILL, "scripts/project-runtime.mjs")));
        expect(api.capabilities).toEqual({composeBase: 1, projectRuntime: 1, dependencyWrite: 1});
        write(main, ".gitignore", ".agents/config/*.local.json\n");
        write(main, ".agents/config/multienv.local.json", read(ROOT, "tests/fixtures/multienv/config.json"));
        git(main, "worktree", "add", "-qb", branch, worktree);
        write(main, ".worktree/state/locks/issue-7.lock", "");
        write(main, ".worktree/state/installation-id", UUID);
        const identity = () => api.withProjectRuntime({callerRoot: worktree, operation: "identity"}, info => info);
        for (const runtimeMode of [void 0, "prepared"]) {
            const record = {issue: 7, worktree, branch, projectBase: "synthetic-i7", runtimeMode};
            write(main, ".worktree/state/environments.json", JSON.stringify({version: 1, installationId: UUID, environments: [record]}));
            write(worktree, "var/agent/env.json", JSON.stringify({version: 1, ...record}));
            expect(await identity()).toEqual({installationId: UUID, issue: 7, edge: false});
            write(worktree, "var/agent/env.json", JSON.stringify({version: 1, ...record, worktree: main}));
            await expect(identity()).rejects.toThrow(/identity/);
        }
    });
});

it.each(["multienv/engine.mjs", "consumer-config.mjs", "shared-settings.mjs"])("loads the public entry lazily and checks %s before linking", {timeout: 30_000}, module => {
    const installed = installMultienv(temp), root = repository();
    const scripts = path.join(installed, SKILL, "scripts");
    const shared = path.join(installed, ".agents/skills/_shared/scripts");
    const marker = path.join(root, "executed");
    const original = path.join(shared, module);
    const outside = path.join(temp(), "engine.mjs");
    fs.writeFileSync(outside, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, "yes"); export function createEngine() {}`);
    fs.rmSync(original);
    fs.symlinkSync(outside, original);
    const program = `import {adapterVersion, ready} from "${pathToFileURL(path.join(scripts, "adapter.mjs"))}";
        console.log(adapterVersion);`;
    const run = args => spawnSync(process.execPath, args, {cwd: root, encoding: "utf8"});
    const loaded = run(["--input-type=module", "-e", program]);
    expect(loaded.stdout).toBe("1\n");
    expect(loaded.status).toBe(0);
    for (const args of [["--input-type=module", "-e", program + "await ready()"],
        [path.join(scripts, "cli.mjs"), "index-build", "7"], [path.join(scripts, "phpactor.mjs"), "/usr/bin/true"]]) {
        const denied = run(args);
        expect(denied.status).not.toBe(0);
        expect(denied.stderr).toContain("inside the Multienv installation");
        expect(fs.existsSync(marker)).toBe(false);
    }
});

it("checks the environment loader when a tool needs it", {timeout: 30_000}, () => {
    const installed = installMultienv(temp), root = repository();
    const loader = path.join(installed, ".agents/skills/_shared/scripts/env-load.sh");
    const outside = path.join(temp(), "env-load.sh"), marker = path.join(root, "executed");
    write(root, ".phpactor.json", "{}");
    // A project INI directory makes the wrapper resolve PHP through the loader.
    fs.mkdirSync(path.join(root, ".serena/php-conf.d"), {recursive: true});
    const {PHP_INI_SCAN_DIR: _, ...env} = process.env;
    fs.writeFileSync(outside, `touch ${JSON.stringify(marker)}; resolve_tool_cmd() { echo true; }`);
    const phpactor = () => spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/phpactor.mjs"), "/usr/bin/true"], {cwd: root, env, encoding: "utf8"});
    fs.rmSync(loader);
    expect(cli(installed, root, ["--help"]).status).toBe(0);
    fs.symlinkSync(outside, loader);
    expect(cli(installed, root, ["--help"]).status).toBe(0);
    const denied = phpactor();
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toContain("inside the Multienv installation: _shared/scripts/env-load.sh");
    expect(fs.existsSync(marker)).toBe(false);
});

it("runs the guard through a linked skills directory", {timeout: 30_000}, () => {
    const installed = installMultienv(temp), root = repository();
    const linked = path.join(temp(), "skills");
    fs.symlinkSync(path.join(installed, ".agents/skills"), linked);
    const guard = spawnSync(process.execPath, [path.join(linked, "multienv/scripts/cli.mjs"), "guard-runtime", "dev", "--config", "missing.json"],
        {cwd: root, encoding: "utf8"});
    expect(guard.status).toBe(2);
    expect(guard.stderr).toContain("missing.json");
});

it("names the adapter checkout that has no declaration", {timeout: 30_000}, () => {
    const installed = installMultienv(temp), root = repository();
    const missingAdapter = cli(installed, root, ["guard-runtime", "dev", "--adapter-root", root]);
    expect(missingAdapter.status).toBe(2);
    expect(missingAdapter.stderr).toContain("selected adapter checkout");
});

it("lets a project hook load the adapter while the CLI is starting", {timeout: 30_000}, () => {
    const installed = installMultienv(temp), root = repository();
    write(root, ".agents/config/multienv.json", JSON.stringify({version: 2, namespace: "sample", git: {baseRef: "origin/main"}, hooks: {module: "hooks.mjs"}}));
    write(root, "hooks.mjs", `import {ready} from ${JSON.stringify(pathToFileURL(path.join(installed, SKILL, "scripts/adapter.mjs")).href)};
export const {installers} = await ready();`);
    const result = cli(installed, root, ["guard-runtime", "dev"]);
    expect(result.status, result.stderr).toBe(0);
});

it("admits a selective installation without documentation and ignores program arguments after --", {timeout: 30_000}, async () => {
    const installed = installMultienv(temp), root = repository();
    fs.rmSync(path.join(installed, ".agents/skills/_shared/references/runtime-core.md"));
    const {ready} = await import(pathToFileURL(path.join(installed, SKILL, "scripts/adapter.mjs")));
    const api = await ready({dependencyWrite: true});
    expect(api.withProjectRuntime).toBeTypeOf("function");
    expect(api.installers.yarnInputs).toBeTypeOf("function");
    const prepared = [];
    const result = await api.runCli(["--caller-root", root, "compose", "--env", "dev", "--dry-run", "--", "ps", "--adapter-root", "compose"],
        {prepare: selection => prepared.push(selection)});
    expect(result).toBe(1);
    expect(prepared).toMatchObject([{preview: true, tools: [], callerRoot: root}]);
});
