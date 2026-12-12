import {existsSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import {expect, it} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {git, projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";

async function fixture() {
    const f = await projectRuntime(), base = f.configuration;
    const execute = f.execute.getMockImplementation();
    f.execute.mockImplementation((command, args, options) => command === "gh"
        ? Promise.resolve({code: 0, stdout: JSON.stringify(args[0] === "pr" ? [] : {title: "Fixture", state: "CLOSED", assignees: [{login: "fixture"}]}), stderr: ""})
        : execute(command, args, options));
    const fields = {host: "DB_HOST", port: "DB_PORT", role: "DB_ROLE", database: "DB_NAME"};
    const connection = base.database.kinds.dev.application;
    writeFileSync(path.join(f.root, "expected.env"), Object.entries(fields).map(([field, key]) => `${key}=${connection[field]}`).join("\n"));
    writeFileSync(path.join(f.root, ".gitignore"), ".worktree/\nvar/\n");
    git(f.root, "add", "."); git(f.root, "commit", "-qm", "resource model fixture");
    const configuration = normalizeConfiguration({version: 2, namespace: base.namespace, names: base.names, marker: base.marker,
        git: base.git, labelPrefix: base.labelPrefix, maxIssue: 100,
        ports: {base: base.portFormula.base, issueStep: base.portFormula.issueStep, bindings: {http: {offset: 0, kinds: ["dev"]}}},
        stack: {services: base.stack.services.dev, image: {tag: base.stack.imageTag.dev},
            kinds: {dev: {composeFiles: base.stack.composeFiles.dev, readiness: base.stack.readiness.dev}}},
        database: {expectedEnvironmentFiles: {dev: "expected.env"}, fields, passwordEnvironment: "DB_PASS",
            kinds: {dev: {mountPath: base.database.kinds.dev.mountPath}}}});
    f.fake.modelTransform = model => {
        Object.assign(model.services[base.stack.services.dev.application].environment,
            Object.fromEntries(Object.entries(fields).map(([field, key]) => [key, String(connection[field])])));
        model.networks.private = {name: `${model.name}_private`, labels: {}, ...model.networks.private};
        model.networks.shared = {name: "fixture-external", external: true};
        model.services[base.stack.services.dev.application].networks = {default: {}, private: {}, shared: {}};
        return model;
    };
    f.fake.networks.set("external", {Id: "external", Name: "fixture-external", Labels: {}, Containers: {}});
    await f.prepare();
    // prepare starts from origin/main; commit the independent expectations on
    // the issue branch whose database the v2 engine will actually inspect.
    for (const file of ["expected.env", ".gitignore"]) { writeFileSync(path.join(f.worktree, file), readFileSync(path.join(f.root, file))); }
    git(f.worktree, "add", "expected.env", ".gitignore"); git(f.worktree, "commit", "-qm", "worktree expectations");
    const engine = createEngine(configuration, {managementRoot: f.root, callerRoot: f.root, execute: f.execute});
    const record = () => engine.modules.registry.findEnvironment(engine.modules.registry.readRegistry(engine.paths), 7);
    return {...f, engine, configuration, record};
}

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
