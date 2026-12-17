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
