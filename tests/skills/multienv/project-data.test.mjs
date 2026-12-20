import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {loadProjectConfiguration, normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createCommands} from "../../../.agents/skills/_shared/scripts/multienv/commands.mjs";
import {applicationConnection, databaseBinding, expectedConnection, verifyCredentials} from "../../../.agents/skills/_shared/scripts/multienv/postgresql.mjs";
import {createTeardown, privateComposeVolumes} from "../../../.agents/skills/_shared/scripts/multienv/teardown.mjs";
import {createResources} from "../../../.agents/skills/_shared/scripts/multienv/resources.mjs";
import {createEdge} from "../../../.agents/skills/_shared/scripts/multienv/edge.mjs";

const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));
async function fixture(source, extra = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-project-data-")); roots.push(root);
    writeFileSync(path.join(root, "adapter.mjs"), source);
    const file = path.join(root, "config.json");
    writeFileSync(file, JSON.stringify({version: 2, namespace: "sample", git: {baseRef: "origin/main"},
        hooks: {module: "adapter.mjs"}, ports: {base: 20000, issueStep: 10, bindings: {http: {offset: 0, kinds: ["dev"]}}}, ...extra}));
    const configuration = await loadProjectConfiguration(file, {managementRoot: root});
    const execute = vi.fn(async () => ({stdout: "", code: 0}));
    const commands = createCommands({signals: {assertNotAborted: vi.fn()}, exec: {exec: execute},
        git: {}, lock: {},
        registry: {atomicWrite: writeFileSync}, docker: {imageEnvironment: () => ({})}}, configuration);
    const context = {paths: {main: root}, managementRoot: root, worktree: root, issue: 7, kind: "test", images: {dev: "dev-image", test: "test-image"}};
    return {root, configuration, commands, context, execute};
}

it("loads the adapter lifecycle without executing it, then preserves ordered cold steps", async () => {
    const f = await fixture(`
        export async function start({run}) { await run('trace', ['start']); }
        export async function migrate({run}) { await run('trace', ['migrate']); }
        export async function fixtures({run}) { await run('trace', ['fixtures']); }
        export const lifecycle = {testDependencies: [start, {id: 'migrate-test', run: migrate}, {id: 'fixtures-test', run: fixtures, when: 'cold'}]};
    `);
    expect(f.execute).not.toHaveBeenCalled();
    await f.commands.run("testDependencies", {...f.context, cold: false});
    expect(f.execute.mock.calls.map(([, args]) => args[0])).toEqual(["start", "migrate"]);
    f.execute.mockClear();
    const completeInitializationStep = vi.fn();
    await f.commands.run("testDependencies", {...f.context, cold: true, completeInitializationStep});
    expect(f.execute.mock.calls.map(([, args]) => args[0])).toEqual(["start", "migrate", "fixtures"]);
    expect(completeInitializationStep).toHaveBeenCalledWith("testDependencies:fixtures-test");
    f.execute.mockClear();
    await f.commands.run("testDependencies", {...f.context, cold: true, initializationSteps: {"testDependencies:fixtures-test": true}});
    expect(f.execute.mock.calls.map(([, args]) => args[0])).toEqual(["start", "migrate"]);
});

it("merges adapter file values without overwriting user entries or source env files", async () => {
    const f = await fixture(`export function environmentFiles(v) { return {
        'generated.env': {COOKIE: 'session_' + v.alias, TITLE: v.title, IMAGE: v.appImageTest},
        'dev.local.env': {PLAYWRIGHT_GUI_BASE_URL: 'http://localhost:' + v['port.http']}
    }; }`);
    writeFileSync(path.join(f.root, "generated.env"), "# user\nOTHER=keep\nCOOKIE=old\nCOOKIE=duplicate\n");
    writeFileSync(path.join(f.root, ".env.test"), "SOURCE=unchanged\n");
    const context = {...f.context, title: "Żółć O'Neill"};
    const rendered = [...f.commands.renderEnvironmentFiles(context)];
    expect(readFileSync(path.join(f.root, "generated.env"), "utf8")).toContain("COOKIE=old");
    expect(rendered[0].content).toContain("OTHER=keep");
    expect(rendered[0].content.match(/COOKIE=/g)).toHaveLength(1);
    expect(rendered[0].content).toContain("COOKIE='session_i7'");
    expect(rendered[0].content).toContain('TITLE="Żółć O\'Neill"');
    await f.commands.environmentFiles(context);
    expect(readFileSync(path.join(f.root, "dev.local.env"), "utf8")).toContain("http://localhost:20070");
    expect(readFileSync(path.join(f.root, ".env.test"), "utf8")).toBe("SOURCE=unchanged\n");
    expect([...f.commands.renderEnvironmentFiles(context)].every(file => !file.changed)).toBe(true);
});

it.each(["export const lifecycle = {unknown: []};", "export const lifecycle = {testDependencies: ['missing']};",
    "export const lifecycle = {testDependencies: [() => {}]};", "export const lifecycle = Promise.resolve({});", "export const environmentFiles = 3;"])("rejects invalid adapter declarations: %s", async source => {
    await expect(fixture(source)).rejects.toThrow();
});

it("refuses execution when a pure normalizer has not loaded the v2 adapter declarations", async () => {
    const f = await fixture("export const lifecycle = {testDependencies: []};");
    const config = normalizeConfiguration({version: 2, namespace: "sample", git: {baseRef: "origin/main"}, hooks: {module: "adapter.mjs"}});
    const commands = createCommands({git: {}, registry: {}, lock: {}}, config);
    await expect(commands.validate(f.root)).rejects.toThrow("loadProjectConfiguration");
});

it("adds standard installer results to project generated directories", () => {
    const config = normalizeConfiguration({version: 2, namespace: "sample", git: {baseRef: "origin/main"},
        workspace: {generatedDirectories: ["var/cache"]}, installers: {composer: {service: "app", args: ["composer", "install"]}, yarn: {service: "node", args: ["yarn", "install"]}}});
    expect(config.workspace.generatedDirectories).toEqual(["vendor", "node_modules", ".yarn/install-state.gz", "var/cache"]);
});

const databaseConfig = (extraFields = {}) => normalizeConfiguration({version: 2, namespace: "sample", git: {baseRef: "origin/main"},
    stack: {services: {database: "db", application: "app", web: "web"}},
    database: {expectedEnvironmentFiles: {dev: ".env.dev", test: ".env.test"}, fields: {host: "DB_HOST", port: "DB_PORT", role: "DB_USER", database: "DB_NAME", ...extraFields}, passwordEnvironment: "DB_PASS"}});
const model = () => ({services: {db: {volumes: [{type: "volume", source: "data", target: "/var/lib/postgresql"}]}},
    volumes: {data: {name: "sample-i7-dev_data"}, custom_cache: {name: "renamed-cache", external: true}}});

it("derives private volumes and one database mount while preserving external cache", () => {
    const config = databaseConfig(), compose = model();
    expect([...privateComposeVolumes(config, compose, 7, "dev").keys()]).toEqual(["data"]);
    expect(databaseBinding(config, compose, 7, "dev")).toMatchObject({name: "sample-i7-dev_data", volumeKey: "data", mountPath: "/var/lib/postgresql"});
    compose.services.db.volumes.push({type: "volume", source: "other", target: "/var/lib"});
    compose.volumes.other = {name: "sample-i7-dev_other"};
    expect(() => databaseBinding(config, compose, 7, "dev")).toThrow("binding");
    const explicit = {...config, database: {...config.database, kinds: {dev: {...config.database.kinds.dev, volumeKey: "data"}}}};
    expect(databaseBinding(explicit, compose, 7, "dev").name).toBe("sample-i7-dev_data");
    compose.volumes.data.external = true;
    expect(() => databaseBinding(explicit, compose, 7, "dev")).toThrow("binding");
    compose.volumes.data = {name: "foreign-data"};
    expect(() => privateComposeVolumes(config, compose, 7, "dev")).toThrow("private");
});

it("refuses explicit selectors when PGDATA is on another or shadowed mount", () => {
    const config = databaseConfig(), compose = model();
    const explicit = {...config, database: {...config.database, kinds: {dev: {...config.database.kinds.dev, volumeKey: "data", mountPath: "/var/lib/postgresql"}}}};
    compose.services.db.environment = {PGDATA: "/other/pg"};
    compose.services.db.volumes.push({type: "bind", target: "/other"});
    expect(() => databaseBinding(explicit, compose, 7, "dev")).toThrow("binding");
    compose.services.db.environment.PGDATA = "/var/lib/postgresql/data/pg";
    compose.services.db.volumes.push({type: "bind", target: "/var/lib/postgresql/data"});
    expect(() => databaseBinding(explicit, compose, 7, "dev")).toThrow("binding");
});

it("ignores database field comments in both committed and application connections", () => {
    const plain = databaseConfig(), annotated = databaseConfig({_comment: "approved mapping"});
    const git = {git: () => "commit", gitRaw: () => "DB_HOST=db\nDB_PORT=5432\nDB_USER=sample\nDB_NAME=approved\n"};
    const compose = {services: {app: {environment: {DB_HOST: "db", DB_PORT: "5432", DB_USER: "sample", DB_NAME: "approved"}}}};
    expect(expectedConnection(git, annotated, "/source", "dev")).toStrictEqual(expectedConnection(git, plain, "/source", "dev"));
    expect(applicationConnection(annotated, compose, "dev")).toStrictEqual(applicationConnection(plain, compose, "dev"));
});

it("reads independent committed expectations and refuses a different application target before authentication", async () => {
    const config = databaseConfig(), git = {git: vi.fn(() => "commit"), gitRaw: vi.fn(() => "DB_HOST=db\nDB_PORT=5432\nDB_USER=sample\nDB_NAME=approved\n")};
    expect(expectedConnection(git, config, "/source", "dev").application).toMatchObject({host: "db", port: 5432, database: "approved"});
    expect(git.gitRaw).toHaveBeenCalledWith("/source", "show", "commit:.env.dev");
    const execute = vi.fn();
    await expect(verifyCredentials({git, exec: {exec: execute}}, config, {kind: "dev", worktree: "/source", verifyMount: async () => ({
        connection: {host: "db", port: "5432", role: "sample", database: "foreign"},
    })})).rejects.toThrow("committed expectations");
    expect(execute).not.toHaveBeenCalled();
});

it("removes the template password from edge render and operation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-edge-")); roots.push(root);
    writeFileSync(path.join(root, "edge.yaml"), "");
    const config = databaseConfig();
    const settings = {...config, database: {kinds: {dev: {template: {passwordEnvironment: "EDGE_TEST_SECRET"}}}},
        edge: {composeFile: "edge.yaml", configEnvironment: "EDGE_DIRECTORY"}};
    const edgeModel = {name: "edge", services: {proxy: {volumes: [{type: "bind", source: root}, {type: "volume", source: "state"}],
        networks: {edge: {}}}}, volumes: {state: {name: "state"}}, networks: {edge: {name: "edge"}}};
    const exec = vi.fn(async () => ({stdout: JSON.stringify(edgeModel)}));
    const edge = createEdge({exec: {exec}, git: {safeDirectory: () => root}}, settings);
    vi.stubEnv("EDGE_TEST_SECRET", "synthetic");
    try { await edge.stopEdge({main: root}); }
    finally { vi.unstubAllEnvs(); }
    expect(exec.mock.calls.at(-1)[1]).toContain("stop");
    expect(exec.mock.calls[0][1]).toContain("config");
    for (const [, , {env}] of exec.mock.calls) {
        expect(env).not.toHaveProperty("EDGE_TEST_SECRET");
        expect(env.EDGE_DIRECTORY).toBe(root);
    }
});

it("derives one edge web alias and target port and refuses ambiguity", () => {
    const config = {...databaseConfig(), edge: {}, features: {edge: true}};
    const edge = createEdge({exec: {}, docker: {}, git: {}, naming: config.naming, lock: {}, registry: {}}, config);
    const compose = {services: {web: {networks: {edge: {aliases: ["i7-web"]}}, ports: [{target: 80, protocol: "tcp"}]}}, networks: {edge: {name: "shared-edge"}}};
    expect(edge.webTarget(compose, 7, {network: "shared-edge"})).toBe("http://i7-web:80");
    compose.services.web.ports.push({target: 8080});
    expect(() => edge.webTarget(compose, 7, {network: "shared-edge"})).toThrow("Ambiguous");
});

it.each([["exec", "ci"], ["config", "ci"], ["config", "local"]])("limits %s in %s mode to the recorded generation of local-only services and volumes", async (action, mode) => {
    const config = databaseConfig(), selected = model(), local = model(), project = config.projectName(7, "dev");
    const identity = {role: "environment", installationId: "owner", attemptId: "runtime", kind: "dev", issue: 7};
    const resources = createResources({}, config);
    const volume = project + "_logs";
    local.services.logs = {volumes: [{type: "volume", target: "/logs", source: "logs"}]};
    local.volumes.logs = {name: volume};
    const attempt = {...identity, attemptId: "logs"};
    const environment = {worktree: "/fixture", runtimeResources: {dev: identity},
        privateResources: {dev: {version: 1, project, identity, model: {
            services: {db: local.services.db}, volumes: Object.fromEntries(privateComposeVolumes(config, local, 7, "dev")),
        }}},
        attempts: {logs: {identity: attempt, volume, generation: {name: volume, createdAt: "original"}}}};
    const container = {type: "container", id: "local", created: "start", value: {Name: "logs"},
        labels: {...resources.resourceLabels(identity), "com.docker.compose.project": project, "com.docker.compose.service": "logs"}};
    const storage = {type: "volume", id: volume, created: "original", value: {},
        labels: {...resources.resourceLabels(attempt), "com.docker.compose.project": project}};
    const teardown = createTeardown({exec: {exec: async (_, args) => ({code: 0, stdout: args[0] === "ps" ? "local" : args[0] === "volume" ? volume : ""})},
        resources, naming: config.naming, signals: {assertLocksHeld: vi.fn()}, progress: {}, git: {managementPaths: () => ({})},
        registry: {readRegistry: () => ({installationId: "owner"}), findEnvironment: () => environment},
        docker: {composeModel: async () => selected, validateEnvironmentIdentity: async (...args) => { expect(args.at(-1).profiles).toEqual(["*"]); return local; },
            inspectResource: async (type, id) => type === "container" ? container : id === volume ? storage : null}}, config);
    const inspect = () => teardown.assertComposeProjectOwned("/fixture", 7, "dev", false, config, {action, mode});
    await expect(inspect()).resolves.toHaveLength(2);
    storage.created = "changed";
    await expect(inspect()).rejects.toThrow("generation");
    storage.created = "original";
    storage.labels[config.labelPrefix + "installation"] = "foreign";
    await expect(inspect()).rejects.toThrow("identity");
    storage.labels[config.labelPrefix + "installation"] = "owner";
    delete environment.privateResources.dev.model.volumes.logs;
    await expect(inspect()).rejects.toThrow("Unrecorded");
});

it("authorizes variant storage from the selected model with separate local generation evidence", async () => {
    const config = databaseConfig(), labels = {"com.sample.issue": "7", "com.docker.compose.project": "sample-i7-dev"};
    const item = {type: "volume", id: "sample-i7-dev_variant", created: "generation", labels, value: {}};
    const environment = {worktree: "/fixture", legacyResources: [{...item, installationId: "owner"}]};
    const composeModel = vi.fn(() => { throw new Error("default model must not replace the selected variant"); });
    const teardown = createTeardown({exec: {}, resources: {hasResourceIdentity: () => false}, naming: config.naming, signals: {},
        docker: {composeModel}, progress: {}, git: {}, registry: {}}, config);
    const selected = {volumes: {variant: {name: item.id}}};
    await expect(teardown.assertOwnedResource(item, 7, "owner", environment, selected)).resolves.toBeUndefined();
    selected.volumes.variant.external = true;
    await expect(teardown.assertOwnedResource(item, 7, "owner", environment, selected)).rejects.toThrow("outside private");
    expect(composeModel).not.toHaveBeenCalled();
});
