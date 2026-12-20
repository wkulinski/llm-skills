import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {existsSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import {expect, it} from "vitest";
import {git} from "../../fixtures/multienv/project-runtime.mjs";
import {privateRuntime as fixture} from "../../fixtures/multienv/private-runtime.mjs";

it("labels every private network, refuses tampering and destroys its own networks while preserving external", async () => {
    const f = await fixture(); await f.engine.run("up", 7);
    const overlayFile = path.join(f.worktree, "var/agent/environment-dev.compose.json");
    const saved = readFileSync(overlayFile, "utf8"), overlay = JSON.parse(saved);
    expect(overlay.networks.private.labels[`${f.configuration.labelPrefix}issue`]).toBe("7");
    expect(overlay.networks.shared).toBeUndefined();
    const privateNetwork = [...f.fake.networks.values()].find(item => item.Name.endsWith("_private"));
    expect(privateNetwork.Labels[`${f.configuration.labelPrefix}installation`]).toBe(f.record().runtimeResources.dev.installationId);
    delete overlay.networks.private.labels[`${f.configuration.labelPrefix}issue`];
    writeFileSync(overlayFile, JSON.stringify(overlay));
    await expect(f.engine.modules.docker.validateEnvironmentIdentity(f.worktree, 7, "dev", false, f.record().runtimeResources.dev)).rejects.toThrow(/labels mismatch/);
    writeFileSync(overlayFile, saved);
    git(f.worktree, "push", "-q", "origin", "HEAD:refs/heads/issue/7-test");
    await f.engine.run("destroy", 7);
    expect([...f.fake.networks.keys()]).toEqual(["external"]);
    expect(f.fake.volumes.size).toBe(0);
});

it("rejects a private network outside the project before creating resources", async () => {
    const f = await fixture(), transform = f.fake.modelTransform;
    f.fake.modelTransform = model => {
        const result = transform(model); result.networks.private.name = "foreign-private"; return result;
    };
    await expect(f.engine.run("up", 7)).rejects.toThrow(/private project name/);
    expect(f.fake.volumes.size).toBe(0);
    expect([...f.fake.networks.keys()]).toEqual(["external"]);
});

it.each(["destroy", "gc"])("removes confirmed v2 resources through %s after losing the worktree", async action => {
    const f = await fixture(); await f.engine.run("up", 7);
    expect(JSON.stringify(f.record().privateResources)).not.toContain("fixture-password");
    rmSync(f.worktree, {recursive: true, force: true});
    if (action === "gc") { expect(await f.engine.run("gc", {apply: true})).toMatchObject({skipped: [], removed: [7]}); }
    else { await f.engine.run("destroy", 7); }
    expect(f.record()).toBeNull();
    expect(f.fake.volumes.size).toBe(0);
    expect(f.fake.containers.size).toBe(0);
    expect([...f.fake.networks.keys()]).toEqual(["external"]);
    expect(existsSync(f.worktree)).toBe(false);
});

it.each(["missing-model", "identity", "generation", "unlisted-volume"])("refuses all removal after losing worktree with %s", async mutation => {
    const f = await fixture(); await f.engine.run("up", 7);
    const record = f.record();
    if (mutation === "missing-model") { record.privateResources = {}; }
    else if (mutation === "identity") { record.privateResources.dev.identity.attemptId = "foreign"; }
    else if (mutation === "generation") { [...f.fake.volumes.values()][0].CreatedAt = "2020-01-01T00:00:00Z"; }
    else { record.privateResources.dev.model.volumes = {}; }
    await f.engine.modules.registry.upsertEnvironment(f.engine.paths, record);
    rmSync(f.worktree, {recursive: true, force: true});
    f.execute.mockClear();
    await expect(f.engine.run("destroy", 7)).rejects.toThrow(/Refusing to destroy/);
    expect(f.fake.volumes.size).toBeGreaterThan(0);
    expect(f.fake.containers.size).toBeGreaterThan(0);
    expect(f.execute.mock.calls.some(([command, args]) => command === "docker" && ["rm", "stop"].includes(args[0]))).toBe(false);
});

it("prepares profile storage before a later explicit start without enabling the profile", async () => {
    const f = await fixture(), transform = f.fake.modelTransform;
    f.fake.modelTransform = (model, args) => {
        const result = transform(model);
        if (args.includes("*")) {
            result.volumes.jobs = {name: result.name + "_jobs"};
            result.services.jobs = {profiles: ["jobs"], labels: result.services.jobs?.labels ?? {},
                volumes: [{type: "volume", source: "jobs", target: "/jobs"}]};
        }
        return result;
    };
    await f.engine.run("up", 7);
    const volume = f.configuration.projectName(7, "dev") + "_jobs";
    expect(f.fake.volumes.has(volume)).toBe(true);
    const effects = f.execute.mock.calls.filter(([cmd, args]) => cmd === "docker" && args[0] === "compose" && args.includes("up"));
    expect(effects.length).toBeGreaterThan(0);
    for (const [, args] of effects) {
        expect(args).not.toContain("*");
        expect(args).not.toContain("jobs");
    }
    await f.engine.run("up", 7);
    expect(f.fake.volumes.has(volume)).toBe(true);
});

function profileEngine(f) {
    const {stack} = normalizeConfiguration(f.declaration);
    const composeBase = (_, {kind, worktree}) => ({
        kind, main: false, files: stack.composeFiles[kind].local.map(file => path.resolve(worktree, file)),
        environmentFiles: stack.environmentFiles[kind].map(file => path.resolve(worktree, file)),
        profiles: stack.profiles[kind], imageKey: stack.imageEnvironment[kind], unsetEnvironment: stack.unsetEnvironment,
    });
    const configuration = normalizeConfiguration(f.declaration, {projectHooks: {composeBase}});
    return createEngine(configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
}

it("checks hidden profile storage after activation but leaves the requested profiles unchanged", async () => {
    const f = await fixture({logs: {composeFiles: [], profiles: ["logs"]}});
    const transform = f.fake.modelTransform;
    let mount;
    f.fake.modelTransform = (model, args) => {
        const result = transform(model);
        if (!args.includes("*")) {
            delete result.services.jobs;
            if (!args.includes("up")) { delete result.networks.private; }
            return result;
        }
        const {database} = f.configuration.stack.services.dev;
        const data = result.services[database].volumes[0].source;
        if (mount === "jobs") { result.volumes.jobs = {name: result.name + "_jobs"}; }
        result.services.jobs = {profiles: ["jobs"], labels: result.services.jobs?.labels ?? {},
            volumes: mount ? [{type: "volume", source: mount === "jobs" ? "jobs" : data, target: "/jobs"}] : []};
        return result;
    };
    await f.engine.run("up", 7);
    const engine = profileEngine(f);
    expect([...f.fake.networks.values()].some(item => item.Name.endsWith("_private"))).toBe(true);
    await expect(engine.run("compose", "dev", ["ps"])).resolves.toMatchObject({code: 0});
    mount = "jobs";
    f.execute.mockClear();
    const start = () => engine.run("compose", "dev", ["run", "jobs"]);
    await expect(start()).rejects.toThrow(/not prepared/);
    mount = "database";
    await expect(start()).rejects.toThrow(/Conflicting PostgreSQL data mount/);
    const options = {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute};
    await expect(createEngine(f.configuration, options).run("compose", "dev", ["run", "jobs"], {variant: "logs"}))
        .rejects.toThrow(/Conflicting PostgreSQL data mount/);
    expect(f.execute.mock.calls.some(([cmd, args]) => cmd === "docker" && args.includes("run"))).toBe(false);
    mount = null;
    const record = f.record();
    delete record.privateResources.dev.model.networks.private;
    await f.engine.modules.registry.upsertEnvironment(f.engine.paths, record);
    await expect(engine.run("compose", "dev", ["ps"])).rejects.toThrow(/Unrecorded private Compose network/);
}, 30000);

it("invalidates TEST readiness and prepares storage added to a disabled profile", async () => {
    const f = await fixture(), {stack, database} = f.declaration;
    stack.kinds.test = {composeFiles: stack.kinds.dev.composeFiles};
    f.declaration.ports.bindings.http.kinds.push("test");
    database.kinds.test = database.kinds.dev;
    database.expectedEnvironmentFiles.test = "expected.env";
    const engine = profileEngine(f), transform = f.fake.modelTransform;
    let added = false;
    f.fake.modelTransform = (model, args) => {
        const result = transform(model);
        if (!args.includes("*")) {
            delete result.services.jobs;
            return result;
        }
        if (added) { result.volumes.jobs = {name: result.name + "_jobs"}; }
        result.services.jobs = {profiles: ["jobs"], labels: result.services.jobs?.labels ?? {},
            volumes: added ? [{type: "volume", source: "jobs", target: "/jobs"}] : []};
        return result;
    };
    await engine.run("testStart", 7);
    await engine.modules.docker.compose(f.worktree, 7, "test", false, ["up", "-d"]);
    expect(await engine.run("testReadiness", 7)).toEqual({current: true});
    added = true;
    expect(await engine.run("testReadiness", 7)).toEqual({current: false, reason: "configuration-changed"});
    await engine.run("testStart", 7, {ifNeeded: true});
    expect(f.fake.volumes.has(engine.configuration.projectName(7, "test") + "_jobs")).toBe(true);
    expect(await engine.run("testReadiness", 7)).toEqual({current: true});
}, 30000);
