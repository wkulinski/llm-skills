import {readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {privateRuntime} from "../../fixtures/multienv/private-runtime.mjs";
import {expect, it, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {createLifecycle} from "../../../.agents/skills/_shared/scripts/multienv/lifecycle.mjs";
import {projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";

it.each([
    {driver: "local", driver_opts: {type: "tmpfs", device: "tmpfs", o: "size=16m"}},
    {driver: "custom"},
])("rejects unsupported private storage before creating a default volume ($driver)", async options => {
    const f = await projectRuntime({stack: {optionalVolumes: {dev: [], test: ["queue"]}}});
    await f.prepare();
    await f.engine.run("testStart", 7);
    const database = f.record().databases.test.generation;
    const name = `${f.configuration.projectName(7, "test")}_queue`;
    f.fake.modelTransform = model => {
        model.volumes.queue = {name, ...options};
        return model;
    };
    await expect(f.engine.run("testStart", 7, {ifNeeded: true})).rejects.toThrow('private volume "queue" requires the local driver without driver_opts');
    expect(f.fake.volumes.has(name)).toBe(false);
    expect(Object.values(f.record().attempts).some(attempt => attempt.volume === name)).toBe(false);
    expect(f.record().databases.test.generation).toEqual(database);
}, 30_000);

it("refuses an unrecorded support volume when reusing a running TEST database", async () => {
    const f = await projectRuntime({stack: {optionalVolumes: {dev: [], test: ["queue"]}}});
    await f.prepare();
    await f.engine.run("testStart", 7);
    const {modules, paths} = f.engine;
    const project = f.configuration.projectName(7, "test"), name = `${project}_queue`;
    const database = f.record().databases.test.generation;
    f.fake.modelTransform = model => {
        model.volumes.queue = {name};
        return model;
    };
    const labels = {[`${f.configuration.labelPrefix}issue`]: "7",
        "com.docker.compose.project": project, "com.docker.compose.volume": "queue"};
    await modules.docker.ensureVolume(name, labels);
    const original = await modules.docker.inspectVolume(name);
    vi.spyOn(modules.commands, "readyFiles").mockReturnValue(true);
    vi.spyOn(modules.docker, "containerRunning").mockResolvedValue(true);
    const lifecycle = createLifecycle(modules, {...f.configuration, capabilities: {...f.configuration.capabilities, templates: true}});
    await expect(lifecycle.testStart(paths, 7)).rejects.toThrow("lacks local generation evidence");
    expect(await modules.docker.inspectVolume(name)).toEqual(original);
    expect(f.record().databases.test.generation).toEqual(database);
    expect(Object.values(f.record().attempts).some(attempt => attempt.volume === name)).toBe(false);
}, 30_000);

it("refuses a public DEV start until up prepares newly declared storage", async () => {
    const f = await projectRuntime({stack: {optionalVolumes: {dev: ["queue"], test: []}}});
    await f.prepare();
    await f.engine.run("up", 7);
    const name = `${f.configuration.projectName(7, "dev")}_queue`;
    f.fake.modelTransform = model => {
        model.volumes.queue = {name};
        return model;
    };
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const effect = () => f.execute.mock.calls.filter(([command, args, options]) => command === "docker" && args[0] === "compose" && options?.stdio === "inherit");
    f.execute.mockClear();
    await expect(engine.run("compose", "dev", ["up", "-d"])).rejects.toThrow(`DEV private volume "queue" is not prepared. Run up 7 first.`);
    expect(effect()).toHaveLength(0);
    expect(f.fake.volumes.has(name)).toBe(false);

    await f.engine.run("up", 7);
    expect(Object.values(f.record().attempts).some(attempt => attempt.volume === name && attempt.creationConfirmed)).toBe(true);
    await expect(engine.run("compose", "dev", ["up", "-d"])).resolves.toMatchObject({code: 0});
    expect(effect()).toHaveLength(1);
}, 30_000);

async function legacyStorage() {
    const f = await privateRuntime();
    await f.engine.run("up", 7);
    const {paths, modules: {registry, resources}} = f.engine;
    const project = f.configuration.projectName(7, "dev"), name = `${project}_queue`;
    const labels = resources.resourceLabels(f.record().runtimeResources.dev);
    const file = path.join(f.worktree, "var/agent/environment-dev.compose.json");
    const overlay = JSON.parse(readFileSync(file, "utf8"));
    overlay.volumes = {queue: {labels}};
    writeFileSync(file, JSON.stringify(overlay));
    await registry.upsertEnvironment(paths, {issue: 7, privateResources: {}});
    const transform = f.fake.modelTransform;
    f.fake.modelTransform = (model, args) => {
        model.volumes.queue = {name};
        model.services.app.volumes.push({type: "volume", source: "queue", target: "/queue"});
        return transform(model, args);
    };
    const storage = {Name: name, CreatedAt: "2025-01-01T00:00:00Z", Driver: "local", Labels: {
        ...labels, "com.docker.compose.project": project, "com.docker.compose.volume": "queue",
    }};
    f.fake.volumes.set(name, storage);
    const app = [...f.fake.containers.values()].find(c => c.Config.Labels["com.docker.compose.service"] === "app");
    app.State.Running = false;
    app.Mounts.push({Type: "volume", Name: name, Destination: "/queue"});
    return {...f, storage, app, start: () => f.engine.run("up", 7)};
}

it("retains a stopped service's legacy support volume and pins its original generation", async () => {
    const f = await legacyStorage();
    const database = f.record().databases.dev.generation;
    await f.start();
    expect(f.record().legacyResources).toMatchObject([{type: "volume", id: f.storage.Name, created: f.storage.CreatedAt}]);
    expect(f.record().databases.dev.generation).toEqual(database);
    await f.start();
    f.storage.CreatedAt = "2026-01-01T00:00:00Z";
    await expect(f.start()).rejects.toThrow("generation");
}, 30_000);

it.each([
    ["foreign installation", f => { f.storage.Labels[f.configuration.labelPrefix + "installation"] = "foreign"; }],
    ["different service attempt", f => { f.app.Config.Labels[f.configuration.labelPrefix + "attempt"] = "foreign"; }],
    ["missing attachment", f => { f.app.Mounts = []; }],
    ["wrong mount path", f => { f.app.Mounts.at(-1).Destination = "/other"; }],
    ["redirected local driver", f => { f.storage.Options = {type: "none", o: "bind", device: "/other"}; }],
])("does not import legacy storage with a %s", async (_, change) => {
    const f = await legacyStorage();
    change(f);
    const database = f.record().databases.dev.generation;
    await expect(f.start()).rejects.toThrow(/legacy volume/);
    expect(f.record().legacyResources).toBeUndefined();
    expect(f.record().databases.dev.generation).toEqual(database);
    expect(f.fake.volumes.get(f.storage.Name)).toBe(f.storage);
}, 30_000);

it("does not checkpoint a different generation discovered during mount inspection", async () => {
    const f = await legacyStorage();
    const execute = f.execute.getMockImplementation();
    f.execute.mockImplementation((command, args, options) => {
        if (command === "docker" && args[0] === "ps" && args.includes(`volume=${f.storage.Name}`)) {
            f.storage.CreatedAt = "2026-01-01T00:00:00Z";
        }
        return execute(command, args, options);
    });
    await expect(f.start()).rejects.toThrow("generation changed during inspection");
    expect(f.record().legacyResources).toBeUndefined();
}, 30_000);
