import {existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {execFileSync, spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {loadConfiguration, loadProjectConfiguration, normalizeConfiguration, validateConfiguration, branchSlug, INDEX_STORAGE_VERSION} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {collecta} from "../../fixtures/multienv/collecta-config.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TEMPLATE = new URL("../../../.agents/skills/multienv/templates/multienv.dist.json", import.meta.url);
const CLI = path.join(ROOT, ".agents/skills/multienv/scripts/cli.mjs");
const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));
const raw = () => JSON.parse(readFileSync(new URL("../../fixtures/multienv/legacy-v1.json", import.meta.url), "utf8"));
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
function repo(origin) {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-config-")); roots.push(root);
    if (origin) {
        git(root, "clone", "-q", origin, ".");
        return root;
    }
    git(root, "init", "-q", "--initial-branch=main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture", "--allow-empty");
    return root;
}
function cli(root, args) { return spawnSync(process.execPath, [CLI, ...args], {cwd: root, encoding: "utf8"}); }
function save(root, config) {
    mkdirSync(path.join(root, ".agents/config"), {recursive: true});
    writeFileSync(path.join(root, ".agents/config/multienv.json"), JSON.stringify(config));
}

describe("named project commands", () => {
    const named = {id: "assets", operation: "devDependencies", use: "frontend"};
    const definition = {mode: "host", args: ["yarn", "build"], completion: "Build succeeds.", resume: "Build again."};
    const declaration = () => ({version: 1, namespace: "example", git: {baseRef: "origin/main"}, hooks: {module: "project-hooks.mjs"},
        commands: [{id: "yarn", operations: ["devDependencies", "testDependencies"], mode: "host", args: ["yarn", "install"]}, named,
            {id: "after", operation: "devDependencies", mode: "host", args: ["true"]}]});

    it("expands once before operation splitting and preserves explicit commands and evidence bytes", () => {
        const data = declaration();
        data.evidenceDefaults = {inputs: [], readyFiles: [], sharedDirectories: [], allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []};
        const preset = vi.fn(project => {
            expect(project.commands[0].operations).toEqual(["devDependencies", "testDependencies"]);
            expect(Object.isFrozen(project.commands[0])).toBe(true);
            return {...definition, evidence: {inputs: [{path: "package.json"}, {path: "assets"}]}};
        });
        const explicit = {...data, commands: data.commands.map(command => command === named
            ? {id: named.id, operation: named.operation, ...definition, evidence: {inputs: [{path: "package.json"}, {path: "assets"}]}} : command)};
        const result = normalizeConfiguration(data, {commandPresets: {frontend: preset}});
        const previous = normalizeConfiguration(explicit);
        expect(result.commands).toEqual(previous.commands);
        expect(JSON.stringify(result.commands)).toBe(JSON.stringify(previous.commands));
        expect(result.commands.map(command => command.id)).toEqual(["yarn", "yarn", "assets", "after"]);
        expect(preset).toHaveBeenCalledTimes(1);
        expect(data.commands[1]).toEqual(named);
    });

    it.each(["args", "evidence", "mode", "operations", "_comment"])("rejects shorthand override %s before calling the factory", field => {
        const data = declaration(), preset = vi.fn(() => definition);
        data.commands[1] = {...named, [field]: field === "_comment" ? "comment" : []};
        const result = validateConfiguration(data, {commandPresets: {frontend: preset}});
        expect(result.valid).toBe(false);
        expect(result.errors.some(error => error.path === `$.commands[1].${field}`)).toBe(true);
        expect(preset).not.toHaveBeenCalled();
    });

    it.each([null, "", 1, "absent", "toString", "constructor", "__proto__"])("rejects invalid or inherited preset %s", use => {
        const data = declaration(); data.commands[1] = {...named, use};
        const result = validateConfiguration(data, {commandPresets: {frontend: () => definition}});
        expect(result.valid).toBe(false); expect(result.errors[0].path).toBe("$.commands[1].use");
    });

    it.each([void 0, null, [], "command", {mode: "invalid"}, {mode: "host", args: []}, {...definition, id: "other"},
        {...definition, operation: "testDependencies"}, {...definition, operations: ["devDependencies"]}, {...definition, use: "frontend"},
        {...definition, evidence: {inputs: [{path: "../outside"}]}}])("rejects invalid expanded command %#", result => {
        expect(validateConfiguration(declaration(), {commandPresets: {frontend: () => result}}).valid).toBe(false);
    });

    it("rejects missing exports, async definitions and thrown errors with the original entry path", async () => {
        for (const commandPresets of [void 0, [], {}, {frontend: "value"}, {frontend: async () => definition},
            {frontend: async () => { throw new Error("async failed"); }}, {frontend: () => { throw new Error("invalid dependency step"); }},
            {frontend: () => { const failure = null; throw failure; }}]) {
            const result = validateConfiguration(declaration(), {commandPresets});
            expect(result.valid).toBe(false); expect(result.errors[0].path).toBe("$.commands[1].use");
        }
        await Promise.resolve();
    });

    it("loads presets for CLI while retaining synchronous explicit file loading", async () => {
        const root = repo(), data = declaration(); save(root, data);
        writeFileSync(path.join(root, "project-hooks.mjs"), `export const commandPresets = {frontend: () => (${JSON.stringify(definition)})};`);
        const file = path.join(root, ".agents/config/multienv.json");
        const loaded = await loadProjectConfiguration(file, {managementRoot: root});
        expect(loaded.commands[2]).toMatchObject({id: "assets", ...definition});
        save(root, {...data, commands: [{id: "assets", operation: "devDependencies", ...definition}]});
        expect(loadConfiguration(file).commands[0].id).toBe("assets");
        expect(loadConfiguration(file)).not.toBeInstanceOf(Promise);
    });

    it.each(["absent", "args"])("CLI refuses %s before creating state and identifies the entry", invalid => {
        const root = repo(), data = declaration();
        data.commands[1] = invalid === "absent" ? {...named, use: "absent"} : {...named, args: ["wrong"]};
        save(root, data);
        writeFileSync(path.join(root, "project-hooks.mjs"), `export const commandPresets = {frontend: () => (${JSON.stringify(definition)})};`);
        const run = cli(root, ["prepare", "7"]);
        expect(run.status).toBe(1); expect(run.stderr).toContain("$.commands[1]");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("rejects sparse preset arguments before preparing a worktree", () => {
        const remote = repo(), root = repo(remote);
        save(root, {...declaration(), commands: [{...named, operation: "prepareWorkspace"}]});
        writeFileSync(path.join(root, "project-hooks.mjs"), `
            export const commandPresets = {frontend: () => ({mode: "host", args: ["true", , "--fixture"]})};
        `);
        const run = cli(root, ["prepare", "7", "--branch", "issue/7-review"]);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("$.commands[0].args[1]: Expected text.");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("keeps module and preset diagnostics off the status output", () => {
        const root = repo();
        save(root, declaration());
        writeFileSync(path.join(root, "project-hooks.mjs"), `
            console.log("Loading project module");
            export const commandPresets = {frontend: () => {
                process.stdout.write("Preparing assets definition\\n");
                return ${JSON.stringify(definition)};
            }};
        `);
        const run = cli(root, ["initialization-state", "7", "dev"]);
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toBe("unknown\n");
        expect(run.stderr).toBe("Loading project module\nPreparing assets definition\n");
    });

    it.each([
        [data => { data.version = 3; }, "$.version: Expected 1."],
        [data => { delete data.git.baseRef; }, "$.git.baseRef: Expected string."],
        [data => { data.commands[2].args = []; }, "$.commands[2].args: Command requires a nonempty executable and arguments."],
    ])("validates the manifest before importing presets (%#)", (change, error) => {
        const root = repo(), data = declaration();
        change(data);
        save(root, data);
        writeFileSync(path.join(root, "project-hooks.mjs"), 'throw new Error("Fixture module evaluated");');
        const run = cli(root, ["check-config"]);
        expect(run.status).toBe(1);
        expect(run.stderr).toBe(`${error}\n`);
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });
});

describe("v2 standard installers", () => {
    const installers = {yarn: {service: "node", args: ["yarn", "install", "--immutable"], extraInputs: [".docker/node"]},
        composer: {service: "app", args: ["composer", "install", "--no-scripts"], extraInputs: ["symfony.lock"]}};
    const declaration = () => ({version: 2, namespace: "example", git: {baseRef: "origin/main"}, installers,
        writers: ["bin/composer", "bin/yarn"], hooks: {module: "hooks.mjs"},
        commands: [{id: "assets", operation: "devDependencies", use: "frontend"}]});

    it("expands standard installers before the unchanged ordered preset input contract", () => {
        const preset = vi.fn(project => {
            expect(project.commands.slice(0, 2).map(command => command.id)).toEqual(["composer", "yarn"]);
            const yarn = project.commands[1];
            expect(Object.isFrozen(yarn.evidence.inputs)).toBe(true);
            expect(yarn.evidence.inputs).toContainEqual({path: "package.json", discover: "yarn"});
            expect(yarn.evidence.inputs).toContainEqual({path: ".docker/node"});
            return {mode: "host", args: ["true"], evidence: {...yarn.evidence, installer: void 0,
                readyFiles: [], sharedDirectories: [], ownershipDirectories: []}};
        });
        const data = declaration(), before = JSON.stringify(data);
        const result = normalizeConfiguration(data, {commandPresets: {frontend: preset}});
        expect(result.commands.filter(command => command.operation === "devDependencies").map(command => command.id)).toEqual(["composer", "yarn", "assets"]);
        expect(result.commands.filter(command => command.operation === "testDependencies").map(command => command.id)).toEqual(["composer", "yarn"]);
        expect(result.commands[0].evidence.wrappers).toEqual([{path: "bin/composer", marker: "dependency-invalidate", protocol: 4}, {path: "bin/yarn", marker: "dependency-invalidate", protocol: 4}]);
        expect(JSON.stringify(data)).toBe(before);
        expect(preset).toHaveBeenCalledTimes(1);
    });

    it.each([
        {installers: {npm: {service: "node", args: ["npm", "install"]}}},
        {installers: {composer: {...installers.composer, extraInputs: ["../escape"]}}},
        {writers: ["../escape"]}, {writers: ["bin/yarn"], evidenceDefaults: {wrappers: []}},
        {commands: [{id: "yarn", operation: "devDependencies", mode: "host", args: ["true"]}]},
    ])("rejects malformed or duplicate declarations before named factory execution %#", override => {
        const preset = vi.fn(() => ({mode: "host", args: ["true"]}));
        expect(validateConfiguration({...declaration(), ...override}, {commandPresets: {frontend: preset}}).valid).toBe(false);
        expect(preset).not.toHaveBeenCalled();
    });
});

describe("multienv configuration v2", () => {
    const minimal = () => ({version: 2, namespace: "example", git: {baseRef: "origin/main"}});
    it("uses a private manifest alone, inherits sibling fields and isolates explicit files", async () => {
        const root = repo();
        const file = path.join(root, ".agents/config/multienv.json");
        const local = file.replace("multienv.json", "multienv.local.json");
        const load = selected => loadProjectConfiguration(selected, {managementRoot: root});
        writeFileSync(path.join(root, ".gitignore"), ".agents/config/*.local.json\n");
        mkdirSync(path.dirname(file), {recursive: true});
        writeFileSync(local, JSON.stringify(minimal()));
        expect((await load()).namespace).toBe("example");
        save(root, {...minimal(), integrations: ["plans"]});
        writeFileSync(local, JSON.stringify({git: {branchPrefix: "private/", branchName: "private/{issue}-{slug}"}, integrations: []}));
        expect(await load()).toMatchObject({git: {baseRef: "origin/main", branchPrefix: "private/"}, features: {plans: false}});
        expect((await load(file)).features.plans).toBe(true);
        save(root, {...minimal(), commands: [123]});
        writeFileSync(local, JSON.stringify({commands: []}));
        await expect(load()).rejects.toThrow("$.commands[0]: Expected object.");
        save(root, {...minimal(), integrations: ["plans"]});
        writeFileSync(local, "{private-marker");
        await expect(load()).rejects.toThrow("INVALID_JSON");
        expect((await load(file)).namespace).toBe("example");
    });

    const declaration = () => ({...minimal(),
        ports: {base: 20000, issueStep: 10, bindings: {
            http: {offset: 0, kinds: ["dev"]}, db: {offset: 1, kinds: ["dev"]}, testDb: {offset: 2, kinds: ["test"]},
            filer: {offset: 6, kinds: ["dev"]},
        }},
        integrations: ["plans", "serena"],
        stack: {services: {database: "db", application: "app", web: "web"}, image: {tag: "example:{kind}-{hash}", inputs: ["docker/app"]}, kinds: {
            dev: {composeFiles: {local: ["compose.dev.yaml"], worktree: ["compose.issue.yaml"]}},
            test: {composeFiles: {local: ["compose.test.yaml"]}, services: {application: "test-app"}},
        }},
        workspace: {links: ["docs/drafts", {source: "shared", target: "local"}]},
        database: {expectedEnvironmentFiles: {dev: "database.env", test: "database.env"},
            fields: {host: "HOST", port: "PORT", role: "ROLE", database: "DATABASE"}, passwordEnvironment: "DB_PASSWORD", templatePasswordEnvironment: "TEMPLATE_PASSWORD"},
        templates: {kinds: {dev: {imageComposeFile: "compose.dev.yaml"}, test: {imageComposeFile: "compose.test.yaml"}}}, edge: {enabled: false},
    });

    it("binds only a v2 function to an immutable snapshot of the chosen declaration", () => {
        const input = declaration();
        expect(() => normalizeConfiguration(input, {projectHooks: {composeBase: "bad"}})).toThrow("$.hooks.composeBase");
        const composeBase = vi.fn();
        const config = normalizeConfiguration(input, {projectHooks: {composeBase}});
        input.stack.kinds.test.composeFiles.local[0] = "changed.yaml";
        expect(config.composeDeclaration.stack.kinds.test.composeFiles.local).toEqual(["compose.test.yaml"]);
        expect(Object.isFrozen(config.composeDeclaration.stack.kinds.test)).toBe(true);
        expect(config.composeBase).toBe(composeBase);
        expect(composeBase).not.toHaveBeenCalled();
        expect(normalizeConfiguration(raw(), {projectHooks: {composeBase}}).composeBase).toBeUndefined();
        expect(normalizeConfiguration(input).composeBase).toBeUndefined();
    });

    it("accepts adapter seed paths only in v2 and preserves historical paths", () => {
        const data = declaration();
        const seed = {source: "adapter", path: "templates/dev.yaml"};
        data.templates.kinds.dev.seedComposeFile = seed;
        data.templates.kinds.test.seedComposeFile = "legacy.yaml";
        const {kinds} = normalizeConfiguration(data).templates;
        expect(kinds.dev.seedComposeFile).toEqual(seed);
        expect(kinds.test.seedComposeFile).toBe("legacy.yaml");
        const legacy = raw();
        legacy.templates = {projectName: "example", imageTag: "example", kinds: {
            dev: {composeFile: "compose.yaml", seedComposeFile: seed, migrationPaths: [], seedPaths: []},
        }};
        expect(validateConfiguration(legacy).errors).toContainEqual(expect.objectContaining({path: "$.templates.kinds.dev.seedComposeFile"}));
    });

    it.each([
        {source: "git", path: "seed.yaml"}, {source: "adapter"}, {path: "seed.yaml"},
        {source: "adapter", path: "seed.yaml", extra: true},
        ...["", "/seed.yaml", "dir/../seed.yaml", "dir//seed.yaml", "dir\\seed.yaml"].map(file => ({source: "adapter", path: file})),
    ])("rejects malformed seed %j before importing hooks", async seed => {
        const data = declaration(), root = repo();
        data.templates.kinds.dev.seedComposeFile = seed;
        data.hooks = {module: "hooks.mjs"};
        writeFileSync(path.join(root, "hooks.mjs"), 'throw new Error("unexpected import");');
        save(root, data);
        await expect(loadProjectConfiguration(path.join(root, ".agents/config/multienv.json"), {managementRoot: root}))
            .rejects.toThrow("$.templates.kinds.dev.seedComposeFile");
    });

    it("requires a Compose file only for enabled edge", () => {
        const data = declaration();
        expect(validateConfiguration({...data, edge: {}}).errors).toContainEqual(expect.objectContaining({path: "$.edge.composeFile"}));
        expect(normalizeConfiguration({...data, edge: {enabled: false}}).features.edge).toBe(false);
        expect(normalizeConfiguration({...data, edge: {composeFile: "edge.yaml"}}).features.edge).toBe(true);
    });

    it.each([
        [data => { delete data.templates.kinds.test; }, "$.templates.kinds.test"],
        [data => { delete data.database; }, "$.database"],
        [data => { delete data.database.templatePasswordEnvironment; }, "$.database.templatePasswordEnvironment"],
        [data => { delete data.database.expectedEnvironmentFiles.test; }, "$.database.expectedEnvironmentFiles.test"],
        [data => { delete data.templates.kinds.test.imageComposeFile; }, "$.templates.kinds.test.imageComposeFile"],
        [data => { delete data.stack.services.database; }, "$.stack.kinds.test.services.database"],
    ])("rejects incomplete enabled templates before activation (%s)", (mutate, field) => {
        const data = declaration(); mutate(data);
        const result = validateConfiguration(data);
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(expect.objectContaining({path: field}));
        const root = repo(); save(root, data);
        const run = cli(root, ["prepare", "7"]);
        expect(run.status).toBe(1); expect(run.stderr).toContain(field);
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("requires a template kind and accepts CI image fallback and disabled templates", () => {
        expect(validateConfiguration({...minimal(), templates: {}}).errors).toContainEqual(expect.objectContaining({path: "$.templates.kinds"}));
        const data = declaration();
        delete data.templates.kinds.test.imageComposeFile;
        data.stack.kinds.test.composeFiles.ci = ["ci.yaml"];
        expect(normalizeConfiguration(data).templates.kinds.test.composeFile).toBe("ci.yaml");
        expect(validateConfiguration({...minimal(), templates: {enabled: false}}).valid).toBe(true);
    });

    it("requires an image tag for each enabled kind", () => {
        const data = declaration();
        delete data.stack.image;
        expect(() => normalizeConfiguration(data)).toThrow("Enabled stack requires an image tag");
    });

    it("derives static names, features, addresses and the complete safe port limit without Compose", () => {
        const data = declaration(), before = JSON.stringify(data), config = normalizeConfiguration(data);
        expect(config.version).toBe(2);
        expect(config.maxIssue).toBe(4552);
        expect(config.portNames).toEqual({dev: ["http", "db", "filer"], test: ["testDb"]});
        expect(config.ports(4552)).toEqual({http: 65520, db: 65521, testDb: 65522, filer: 65526});
        expect(() => config.ports(4553)).toThrow("4552");
        expect(config.projectName(7, "dev")).toBe("example-i7-dev");
        expect(config.templateVolumeName("test", "key")).toBe("example-tpl-test-key");
        expect(config.templates).toMatchObject({projectName: "example-tpl-{key}", imageTag: "example-tpl-app:{commit}-{kind}"});
        expect(config.naming.localAddress(7)).toBe("http://localhost:20070");
        expect(config.naming.tailnetAddress("node", 7)).toBe("https://node:20070");
        expect(config.stack.readiness.dev).toBe("http://localhost:{port.http}");
        expect(config.stack.imageEnvironment).toEqual({dev: "APP_IMAGE", test: "APP_IMAGE"});
        expect(config.stack.services.test).toEqual({database: "db", application: "test-app", web: "web"});
        expect(config.capabilities).toMatchObject({dev: true, test: true, templates: true, edge: false, cmm: false, serena: true, phpactor: false, plans: true, indexing: true});
        expect(config.workspace.links).toEqual([{source: "docs/drafts", target: "docs/drafts"}, {source: "shared", target: "local"}]);
        expect(Object.isFrozen(config.stack.kinds.dev)).toBe(true);
        expect(JSON.stringify(data)).toBe(before);
    });

    it("honors explicit static overrides, lower limits and disabled sections", () => {
        const data = declaration();
        data.maxIssue = 100;
        data.names = {envAlias: "task-{issue}", projectBase: "example-{alias}", localAddress: "http://127.0.0.1:{port.http}", tailnetAddress: "https://{nodeName}.example:{port.http}"};
        data.stack.kinds.dev.readiness = "http://localhost:{port.http}/health";
        data.stack.kinds.test.image = {environment: "TEST_IMAGE"};
        data.templates.enabled = false;
        const config = normalizeConfiguration(data, {launcherName: "bin/environment"});
        expect(config.maxIssue).toBe(100);
        expect(config.projectName(7, "dev")).toBe("example-task-7-dev");
        expect(config.naming.localAddress(7)).toBe("http://127.0.0.1:20070");
        expect(config.stack.readiness.dev).toBe("http://localhost:{port.http}/health");
        expect(config.stack.imageEnvironment.test).toBe("TEST_IMAGE");
        expect(config.features.templates).toBe(false);
        expect(config.launcherName).toBe("bin/environment");
        expect(normalizeConfiguration({...minimal(), stack: {kinds: {dev: {enabled: false}, test: {enabled: false}}}, templates: {enabled: false}, edge: {enabled: false}}).features)
            .toMatchObject({dev: false, test: false, templates: false, edge: false});
    });

    it("requires web only for DEV and an address override when the HTTP binding is absent", () => {
        const data = declaration();
        delete data.stack.kinds.dev; delete data.stack.services.web;
        expect(validateConfiguration(data).valid).toBe(true);
        data.stack.kinds.dev = {composeFiles: {local: ["compose.dev.yaml"]}};
        expect(validateConfiguration(data).errors).toContainEqual(expect.objectContaining({path: "$.stack.kinds.dev.services.web"}));
        delete data.stack.kinds.dev;
        delete data.ports.bindings.http;
        expect(validateConfiguration(data).valid).toBe(false);
        data.names = {localAddress: "http://localhost:12345"};
        expect(validateConfiguration(data).valid).toBe(true);
    });

    it.each([
        data => { data.maxIssue = 4553; },
        data => { data.ports.bindings.http.offset = 11; },
        data => { data.ports.bindings.http.kinds = []; },
        data => { data.ports.bindings.http.kinds = ["dev", "dev"]; },
        data => { data.ports.bindings.http.kinds = ["prod"]; },
        data => { data.ports.issueStep = 0; },
        data => { data.ports.base = 65535; },
        data => { data.ports.bindings.http.extra = true; },
        data => { data.stack.kinds.dev.extra = true; },
        data => { data.integrations = ["serena", "serena"]; },
        data => { data.integrations = ["github"]; },
        data => { data.features = {dev: true}; },
        data => { data.launcherName = "bin/env"; },
        data => { data.workspace.links = ["../outside"]; },
    ])("rejects unsafe or ambiguous static declarations before a preset executes (%#)", mutate => {
        const data = declaration(), factory = vi.fn(() => ({mode: "host", args: ["true"]}));
        data.hooks = {module: "project-hooks.mjs"};
        data.commands = [{id: "setup", operation: "prepareWorkspace", use: "neutral"}];
        mutate(data);
        expect(validateConfiguration(data, {commandPresets: {neutral: factory}}).valid).toBe(false);
        expect(factory).not.toHaveBeenCalled();
    });

    it("expands a neutral declaration once after static normalization and rejects recursion", () => {
        const data = minimal();
        data.hooks = {module: "project-hooks.mjs"};
        data.commands = [{id: "setup", operation: "prepareWorkspace", use: "neutral"}];
        const factory = vi.fn(project => {
            expect(project.features.dev).toBe(false);
            expect(Object.isFrozen(project.workspace)).toBe(true);
            return {mode: "host", args: ["true"]};
        });
        expect(normalizeConfiguration(data, {commandPresets: {neutral: factory}}).commands).toEqual([
            {id: "setup", operation: "prepareWorkspace", mode: "host", args: ["true"]},
        ]);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(validateConfiguration(data, {commandPresets: {neutral: () => ({use: "neutral"})}}).valid).toBe(false);
    });
});

describe("multienv configuration v1", () => {
    it.each([
        [data => { data.unexpected = true; }, "$.unexpected"],
        [data => { delete data.git.baseRef; }, "$.git.baseRef"],
        [data => { data.indexStorageVersion = 9; }, "$.indexStorageVersion"],
        [data => { data.ports.offsets.testDb = 0; }, "$.ports.offsets.testDb"],
        [data => { data.ports.offsets.testDb = data.ports.issueStep; }, "$.ports.offsets.testDb"],
        [data => { data.worktreesDirectory = "../external"; }, "$.worktreesDirectory"],
        [data => { data.names.projectName = "example-{kind}"; }, "$.names.projectName"],
        [data => { data.names.tailnetAddress = "https://{unknown}:{port.http}"; }, "$.names.tailnetAddress"],
        [data => { data.names.tailnetAddress = "https://localhost:{port.http}"; }, "$.names.tailnetAddress"],
        [data => { data.ports.offsets._comment = "Named ports"; data.names.tailnetAddress = "https://{nodeName}:{port._comment}"; }, "$.names.tailnetAddress"],
        [data => { data.git.branchName = "issue/{issue}{slug}"; }, "$.git.branchName"],
        [data => { data.git.branchPrefix = "task/"; }, "$.git.branchPrefix"],
        [data => { data.names.envAlias = "../i{issue}"; }, "$.names.envAlias"],
    ])("returns field errors before CLI can create state", (mutate, field) => {
        const root = repo(), data = raw(); mutate(data); save(root, data);
        const result = validateConfiguration(data);
        expect(result).toMatchObject({valid: false, configuration: null});
        expect(result.errors.some(error => error.path === field)).toBe(true);
        const run = cli(root, ["prepare", "7"]);
        expect(run.status).toBe(1); expect(run.stderr).toContain(field);
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("represents Collecta database, template identity inputs, edge and installer evidence without dropping declarations", () => {
        const data = collecta(), config = normalizeConfiguration(data);
        expect(config.database.kinds.dev).toEqual(data.database.kinds.dev);
        expect(config.templates.kinds).toEqual(data.templates.kinds);
        expect(config.templates.kinds.dev.seedPaths.at(-1)).toEqual({path: "src/Core/UI/Command/UserMegaRoleCliCommand.php", optional: true});
        expect(config.commands.map(command => command.id)).toEqual(["composer", "yarn", "assets"]);
        expect(config.commands[2].evidence.inputs[0].include).toContain("*.ts");
        expect(config.stack.composeFiles.dev.local).toContain(".worktree/config/skills-installation.yaml");
        expect(config.edge).toEqual(data.edge);
        expect(config.indexStorageVersion).toBe(2); expect(INDEX_STORAGE_VERSION).toBe(2);
    });

    it.each([
        [data => { delete data.database; }, "$.database"],
        [data => { data.database.kinds.test.mountPath = "../data"; }, "$.database.kinds.test.mountPath"],
        [data => { data.database.kinds.dev.volumeKey = "other"; }, "$.database.kinds.dev.volumeKey"],
        [data => { delete data.edge; }, "$.edge"],
        [data => { delete data.edge.webPort; }, "$.edge.webPort"],
        [data => { delete data.templates.projectName; }, "$.templates.projectName"],
        [data => { delete data.templates.imageTag; }, "$.templates.imageTag"],
        [data => { data.commands[0].evidence.unknown = true; }, "$.commands[0].evidence.unknown"],
        [data => { delete data.hooks; }, "$.commands[0].evidence.qualificationHook"],
    ])("rejects incomplete enabled-stack and evidence declarations", (mutate, field) => {
        const root = repo(), data = collecta(); mutate(data); save(root, data);
        const result = cli(root, ["prepare", "7"]);
        expect(result.status).toBe(1); expect(result.stderr).toContain(field);
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it.each([1, 7, 4552])("renders reference Collecta names, branches and every port for issue %i", issue => {
        const config = normalizeConfiguration(collecta()), naming = config.naming;
        expect(naming.envAlias(issue)).toBe(`i${issue}`);
        expect(naming.projectBase(issue)).toBe(`collecta-i${issue}`);
        for (const kind of ["dev", "test"]) { expect(config.projectName(issue, kind)).toBe(`collecta-i${issue}-${kind}`); }
        expect(config.templateVolumeName("test", "key123")).toBe("collecta-tpl-test-key123");
        expect(config.branchName(issue, "Zażółć gęślą jaźń!")).toBe(`issue/${issue}-zazolc-gesla-jazn`);
        expect(naming.ports(issue)).toEqual(Object.fromEntries(["http", "db", "testDb", "sftp", "redis", "s3", "filer"].map((name, offset) => [name, 20000 + issue * 10 + offset])));
        expect(naming.localAddress(issue)).toBe(`http://localhost:${20000 + issue * 10}`);
        expect(naming.tailnetAddress("example-node", issue)).toBe(`https://example-node:${20000 + issue * 10}`);
        expect(() => naming.tailnetAddress("", issue)).toThrow("node name");
        expect(branchSlug("___")).toBe("issue");
    });

    it("rejects a declared issue limit that overflows the Collecta port formula", () => {
        expect(validateConfiguration({...collecta(), maxIssue: 4553}).errors).toContainEqual({
            path: "$.ports.offsets.filer", message: "Port for maxIssue 4553 is outside 1..65535.",
        });
    });

    it("rejects the first overflowing full port map before effects when no issue limit is set", async () => {
        const data = collecta(); data.features = raw().features;
        delete data.maxIssue;
        const config = normalizeConfiguration(data), root = repo();
        expect(config.ports(4552).filer).toBe(65526);
        expect(config.naming.envAlias(4553)).toBe("i4553");
        expect(config.branchName(4553, "Example")).toBe("issue/4553-example");
        expect(() => config.ports(4553)).toThrow("65536");
        const effect = vi.fn();
        const engine = createEngine(config, {managementRoot: root, callerRoot: root, execute: effect});
        await expect(engine.run("prepare", 4553)).rejects.toThrow("65536");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false); expect(effect).not.toHaveBeenCalled();
    });

    it("init-config writes exactly the neutral template and refuses an existing file without effects", () => {
        const root = repo();
        let result = cli(root, ["init-config"]);
        expect(result.status, result.stderr).toBe(0);
        const file = path.join(root, ".agents/config/multienv.json"), bytes = readFileSync(file, "utf8");
        expect(bytes).toBe(readFileSync(TEMPLATE, "utf8"));
        expect(loadConfiguration(file).namespace).toBe("example");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
        result = cli(root, ["init-config"]);
        expect(result.status).toBe(1); expect(readFileSync(file, "utf8")).toBe(bytes);
        result = cli(root, ["init-config", "--config", "config/custom.json"]);
        expect(result.status, result.stderr).toBe(0); expect(readFileSync(path.join(root, "config/custom.json"), "utf8")).toBe(bytes);
        result = cli(root, ["init-config", "--namespace", "custom", "--config", "config/named.json"]);
        expect(result.status, result.stderr).toBe(0);
        expect(loadConfiguration(path.join(root, "config/named.json")).namespace).toBe("custom");
    });

    it.each([1, 2])("prepares a v%s worktree without a stack or Docker tools", async version => {
        const root = repo(), remote = repo();
        git(root, "remote", "add", "origin", remote);
        expect(cli(root, ["init-config"]).status).toBe(0);
        const file = path.join(root, ".agents/config/multienv.json");
        save(root, {...JSON.parse(readFileSync(file, "utf8")), version});
        expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual(["git", "namespace", "version"]);
        const execute = vi.fn(async command => {
            if (command === "docker") { throw new Error("Docker unavailable"); }
            return {code: 0, stdout: "", stderr: ""};
        });
        const config = loadConfiguration(file);
        const engine = createEngine(config, {managementRoot: root, callerRoot: root, execute});
        expect(await engine.run("checkConfig")).toMatchObject({status: "ok", stacks: [], tools: ["git --version", "flock --version", "gh auth status"]});
        expect(cli(root, ["prepare", "7", "--branch", "issue/7-minimal"]).status).toBe(0);
        expect(JSON.parse(cli(root, ["resolve", "7"]).stdout)).toMatchObject({environment: "prepared", worktree: path.join(root, ".worktree/i7")});
    });

    it("accepts a TEST-only binding and preserves per-operation installer order", () => {
        const data = collecta();
        data.features = {test: true};
        delete data.templates;
        delete data.database.kinds.dev;
        delete data.database.kinds.test.template;
        for (const field of Object.values(data.stack)) { delete field.dev; }
        delete data.ports.dev;
        const [composer, yarn] = data.commands;
        const shared = {...composer, operations: ["devDependencies", "testDependencies"]};
        delete shared.operation;
        delete shared.completion;
        delete shared.resume;
        data.commands = [{id: "start", operation: "testDependencies", mode: "host", args: ["true"]}, shared, yarn];
        const config = normalizeConfiguration(data);
        expect(config.commands.filter(c => c.operation === "testDependencies").map(c => c.id)).toEqual(["start", "composer"]);
        expect(config.commands.filter(c => c.operation === "devDependencies").map(c => c.id)).toEqual(["composer", "yarn"]);
        expect(config.database.kinds.dev).toBeUndefined();
        for (const invalid of [{...shared, operation: "devDependencies"}, {...shared, operations: []},
            {...shared, operations: ["devDependencies", "devDependencies"]}]) {
            expect(validateConfiguration({...data, commands: [invalid]}).valid).toBe(false);
        }
        expect(validateConfiguration({...data, database: {driver: "postgresql", kinds: {}}}).errors)
            .toContainEqual(expect.objectContaining({path: "$.database.kinds.test"}));
    });

    it.each(["hook", "qualificationHook", "readinessHook"])("check-config rejects an absent %s before tool probes or state creation", async field => {
        const root = repo(), data = collecta();
        const cmd = data.commands[0];
        if (field === "hook") { data.commands = [{id: "setup", mode: "hook", operation: "prepareWorkspace", hook: "absent"}]; }
        else { data.commands = [cmd]; cmd.evidence[field] = "absent"; }
        mkdirSync(path.join(root, "tools/env"), {recursive: true});
        writeFileSync(path.join(root, data.hooks.module), "export function qualifyComposer() {}\nexport function composerReady() {}");
        const execute = vi.fn(), engine = createEngine(normalizeConfiguration(data), {managementRoot: root, callerRoot: root, execute});
        await expect(engine.run("checkConfig")).rejects.toThrow("Missing project hook export: absent");
        expect(execute).not.toHaveBeenCalled();
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("requires a validated configuration and keeps it immutable", () => {
        const root = repo(), options = {managementRoot: root, callerRoot: root};
        expect(() => createEngine(null, options)).toThrow("normalized configuration");
        expect(() => createEngine(raw(), options)).toThrow("normalized configuration");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
        const config = normalizeConfiguration(raw());
        const engine = createEngine(config, options);
        expect(engine.configuration).toBe(config);
        expect(engine.configuration.capabilities.test).toBe(false);
        expect(() => { config.namespace = "other"; }).toThrow();
    });

    it("uses the configured alias for first prepare, index lease, and inverse directory discovery", async () => {
        const root = repo(), remote = repo(), data = raw(); data.names.envAlias = "issue-{issue}";
        git(root, "remote", "add", "origin", remote);
        const config = normalizeConfiguration(data), engine = createEngine(config, {managementRoot: root, callerRoot: root});
        await engine.run("prepare", 7, {branch: "issue/7-original"});
        const directory = path.join(root, ".worktree/issue-7");
        expect(engine.modules.lifecycle.worktreePath(engine.paths, 7)).toBe(directory);
        expect(existsSync(path.join(directory, ".git"))).toBe(true);
        expect(engine.modules.registry.indexLock(engine.paths, 7)).toBe(path.join(directory, "var/agent/locks/codebase-memory.lock"));
        mkdirSync(path.join(root, ".worktree/i70")); mkdirSync(path.join(root, ".worktree/issue-0"));
        expect(engine.modules.registry.worktreeIssueNames(engine.paths)).toEqual([7]);
        const existing = createEngine(config, {managementRoot: root, callerRoot: directory});
        expect((await existing.run("resolve", 7)).payload.worktree).toBe(directory);
    });

    it.each(["local", "origin"])("reuses %s branch for task/{issue}/{slug} after its title changed and excludes issue 70", async location => {
        const remote = repo(), root = repo(remote), data = raw();
        data.git.branchPrefix = "task/"; data.git.branchName = "task/{issue}/{slug}";
        const tip = git(root, "rev-parse", "HEAD");
        if (location === "local") { git(root, "branch", "task/7/original"); }
        else { git(remote, "update-ref", "refs/heads/task/7/original", git(remote, "rev-parse", "HEAD")); }
        git(root, "branch", "task/70/original");
        const config = normalizeConfiguration(data);
        const engine = createEngine(config, {managementRoot: root, callerRoot: root});
        await engine.modules.git.fetchSnapshot(root);
        expect(config.branchName(7, "Changed title")).toBe("task/7/changed-title");
        expect(engine.modules.git.issueBranches(root, 7)).toEqual([{name: "task/7/original", local: location === "local", remote: location === "origin"}]);
        expect(engine.modules.git.issueCommit(root, 7)).toMatch(/^[a-f0-9]{40}$/);
        const prepared = await engine.run("prepare", 7);
        expect(prepared.git_update.continued).toBe(true);
        const branch = git(path.join(root, ".worktree/i7"), "branch", "--show-current");
        expect(branch).toBe("task/7/original");
        expect(git(root, "rev-parse", "task/70/original")).toBe(tip);
    });

    it("treats literal pattern punctuation exactly when recognizing branches", () => {
        const data = raw(); data.git.branchPrefix = "task+v1/"; data.git.branchName = "task+v1/{issue}/{slug}";
        const config = normalizeConfiguration(data);
        expect(config.matchesBranch("task+v1/7/original", 7)).toBe(true);
        expect(config.matchesBranch("taskv1/7/original", 7)).toBe(false);
        expect(config.matchesBranch("task+v1/70/original", 7)).toBe(false);
    });

    it("recognizes only the configured template project, its attempt suffix or exact image tag", () => {
        const config = normalizeConfiguration(collecta()), identity = {key: "abc123", commit: "f".repeat(40), kind: "dev"};
        const values = [`collecta-tpl-${identity.key}`, `collecta-tpl-${identity.key}-attempt`, `collecta-tpl-app:${identity.commit}-dev`, "collecta-tpl-other", `collecta-tpl-dev-${identity.key}`, `collecta-tpl-${identity.key}suffix`, `collecta-tpl-app:${identity.commit}-test`];
        expect(values.map(value => config.targetsTemplateProcess(value, identity))).toEqual([true, true, true, false, false, false, false]);
    });

    it("renders the declared environment file and migration-change policy without Collecta code in the engine", () => {
        const naming = normalizeConfiguration(collecta()).naming;
        const [file] = naming.environmentFile({issue: 7, edgeEnabled: true, appImage: "app:dev", appImageTest: "app:test", defaultUri: "https://node:20070", title: "A'B\nC", runtimeMode: "test"});
        expect(file.path).toBe(".env.worktree.local");
        expect(file.content).toContain("ENV_ISSUE_TITLE='A\\'B C'\nENV_ALIAS=i7\n");
        expect(file.content).toContain("FILER_PORT=20076\nAPP_IMAGE=app:dev\nAPP_IMAGE_TEST=app:test\n");
        expect(naming.migrationChanges("A\tmigrations/new.php\nM\tsrc/Core/Infrastructure/Doctrine/Migration/old.php")).toEqual({changed: true, files: ["src/Core/Infrastructure/Doctrine/Migration/old.php"]});
    });
});

it("loads hooks from a registered adapter and keeps initialization in the caller", async () => {
    const main = repo(), caller = path.join(main, "caller"), adapter = path.join(main, "adapter");
    for (const root of [caller, adapter]) { git(main, "worktree", "add", "-q", "--detach", root); }
    const input = {version: 2, namespace: "selected", git: {baseRef: "origin/main"}, hooks: {module: "hook.mjs"}};
    const preview = cli(main, ["--adapter-root", adapter, "compose", "--env", "dev", "--dry-run", "--", "ps"]);
    expect(preview.stderr).toContain(".agents/config/multienv.json");
    save(adapter, input);
    writeFileSync(path.join(adapter, "hook.mjs"), "export const lifecycle = {};");
    writeFileSync(path.join(main, "hook.mjs"), "throw Error('wrong checkout')");
    const load = adapterRoot => loadProjectConfiguration(void 0, {managementRoot: main, adapterRoot});
    expect((await load(adapter)).namespace).toBe("selected");
    await expect(load(repo())).rejects.toThrow(/managing checkout/);
    await expect(load(path.join(adapter, ".agents"))).rejects.toThrow(/registered/);
    await expect(loadProjectConfiguration(void 0, {managementRoot: main, adapterRoot: adapter, configJson: "{}"})).rejects.toThrow(/one configuration/);
    save(adapter, {...input, hooks: {module: "../hook.mjs"}});
    await expect(load(adapter)).rejects.toThrow(/hooks.module/);
    const init = (...args) => cli(main, ["--caller-root", caller, "init-config", ...args]);
    const absolute = path.join(adapter, "other.json");
    for (const args of [[], ["--config", absolute]]) {
        expect(init("--adapter-root", adapter, ...args).stderr).toContain("--adapter-root");
    }
    const file = root => path.join(root, ".agents/config/multienv.json");
    expect([file(main), file(caller), absolute].some(existsSync)).toBe(false);
    expect(init().status).toBe(0);
    expect(readFileSync(file(main))).toEqual(readFileSync(TEMPLATE));
    for (const target of ["custom.json", absolute]) {
        const name = path.resolve(main, target);
        expect(init("--config", target, "--namespace", "picked").status).toBe(0);
        const before = readFileSync(name);
        expect(JSON.parse(before).namespace).toBe("picked");
        expect(init("--config", target).status).toBe(1);
        expect(readFileSync(name)).toEqual(before);
    }
    expect(existsSync(path.join(caller, "custom.json"))).toBe(false);
});

it("refuses a plain directory in the old place of a moved worktree before loading its hook", async () => {
    const main = repo(), adapter = path.join(main, "adapter"), marker = path.join(main, "executed");
    git(main, "worktree", "add", "-q", "--detach", adapter);
    renameSync(adapter, path.join(main, "moved"));
    mkdirSync(adapter);
    save(adapter, {version: 2, namespace: "stale", git: {baseRef: "origin/main"}, hooks: {module: "hook.mjs"}});
    writeFileSync(path.join(adapter, "hook.mjs"), `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`);
    await expect(loadProjectConfiguration(void 0, {managementRoot: main, adapterRoot: adapter})).rejects.toThrow(/registered/);
    expect(existsSync(marker)).toBe(false);
});

it("reads both configuration layers from the selected adapter only", async () => {
    const main = repo(), adapter = path.join(main, "adapter");
    writeFileSync(path.join(main, ".gitignore"), ".agents/config/*.local.json\n");
    git(main, "add", ".gitignore");
    git(main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "ignore");
    git(main, "worktree", "add", "-q", "--detach", adapter);
    const team = path.join(adapter, ".agents/config/multienv.json"), local = team.replace(".json", ".local.json");
    const input = {version: 2, namespace: "team", git: {baseRef: "origin/main"}};
    save(main, input);
    writeFileSync(path.join(main, ".agents/config/multienv.local.json"), JSON.stringify({namespace: "manager"}));
    const load = () => loadProjectConfiguration(void 0, {managementRoot: main, adapterRoot: adapter});
    await expect(load()).rejects.toMatchObject({code: "MULTIENV_ADAPTER_MISSING"});
    save(adapter, input);
    expect((await load()).namespace).toBe("team");
    writeFileSync(local, JSON.stringify({git: {baseRef: "origin/release"}}));
    expect(await load()).toMatchObject({namespace: "team", git: {baseRef: "origin/release"}, adapterRoot: adapter});
    writeFileSync(local, JSON.stringify({...input, namespace: "private"}));
    rmSync(team);
    expect((await load()).namespace).toBe("private");
    symlinkSync(path.join(main, ".agents/config/multienv.json"), team);
    await expect(load()).rejects.toThrow("INVALID_PATH");
});

it("resolves a relative adapter from the invocation directory and reports an unused private layer", () => {
    const main = repo(), adapter = path.join(main, "adapter");
    git(main, "worktree", "add", "-q", "--detach", adapter);
    writeFileSync(path.join(main, ".git/info/exclude"), ".agents/config/*.local.json\n");
    save(adapter, {version: 2, namespace: "team", git: {baseRef: "origin/main"}});
    save(main, {version: 2, namespace: "team", git: {baseRef: "origin/main"}});
    const guard = (cwd, selected = "adapter") => cli(cwd, ["--caller-root", main, "--adapter-root", selected, "guard-runtime", "dev"]);
    const privateLayer = root => path.join(root, ".agents/config/multienv.local.json");
    expect(guard(main)).toMatchObject({status: 0, stderr: ""});
    expect(guard(path.join(main, ".agents")).status).toBe(2);
    writeFileSync(privateLayer(main), "{}");
    const warned = guard(main);
    expect(warned.status).toBe(0);
    expect(warned.stderr).toContain(`Warning: ${privateLayer(main)} is not used.`);
    expect(guard(main, ".")).toMatchObject({status: 0, stderr: ""});
    writeFileSync(privateLayer(adapter), "{}");
    expect(guard(main)).toMatchObject({status: 0, stderr: ""});
});
