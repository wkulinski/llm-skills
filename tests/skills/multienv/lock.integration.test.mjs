import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {privateRuntime} from "../../fixtures/multienv/private-runtime.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {projectOperation} from "../../../.agents/skills/_shared/scripts/multienv/project-runtime.mjs";
import {evidence, git, projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";
import {withProjectRuntime} from "../../../.agents/skills/multienv/scripts/project-runtime.mjs";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {afterEach, expect, it, vi} from "vitest";
import {withLock, withLockSlot} from "../../../.agents/skills/_shared/scripts/multienv/lock.mjs";

const roots = [];
const filename = () => { const root = mkdtempSync(path.join(tmpdir(), "env-try-lock-")); roots.push(root); return path.join(root, "lease"); };
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, {recursive: true, force: true}); } });

it("returns a real nonblocking conflict without entering the callback, then acquires after release", async () => {
    const lock = filename(), entered = vi.fn();
    await withLock(lock, "exclusive", async () => {
        expect(await withLock(lock, "shared", entered, {nonblocking: true})).toEqual({acquired: false});
        expect(entered).not.toHaveBeenCalled();
    });
    expect(await withLock(lock, "shared", () => 42, {nonblocking: true})).toEqual({acquired: true, value: 42});
});

it("reports OS errors rather than a retryable conflict", async () => {
    const lock = filename();
    await expect(withLock(path.join(lock, "absent", "lease"), "shared", () => null, {nonblocking: true})).rejects.toThrow("Lock acquisition failed");
});

it("reports loss of the holder after a successful try-lock", async () => {
    const lock = filename();
    await expect(withLock(lock, "shared", async () => {
        const children = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
        const holder = children.find(pid => {
            try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(lock); } catch { return false; }
        });
        expect(holder).toBeDefined();
        process.kill(-Number(holder), "SIGKILL");
        await sleep(30);
    }, {nonblocking: true})).rejects.toThrow("Lock ownership lost");
});

it("allows exactly two slot owners, admits a waiter when either is free, and releases on failure", async () => {
    const first = filename(), slots = [first, `${first}-second`], entered = [], active = new Set(), observed = [];
    let releaseFirst, releaseSecond;
    const gates = [new Promise(resolve => { releaseFirst = resolve; }), new Promise(resolve => { releaseSecond = resolve; }), Promise.resolve()];
    const owner = index => withLockSlot(slots, async () => {
        entered.push(index); active.add(index); observed.push(active.size);
        try { await gates[index]; return index; } finally { active.delete(index); }
    });
    const owners = [owner(0), owner(1)];
    try {
        const deadline = Date.now() + 5000;
        while (entered.length < 2 && Date.now() < deadline) { await sleep(10); }
        expect(entered).toHaveLength(2);
        owners.push(owner(2)); await sleep(100);
        expect(entered).toHaveLength(2);
        releaseSecond(); expect(await owners[1]).toBe(1); expect(await owners[2]).toBe(2);
        expect(active.has(0)).toBe(true); expect(Math.max(...observed)).toBe(2);
    } finally { releaseFirst(); releaseSecond(); await Promise.allSettled(owners); }
    await expect(withLockSlot(slots, () => { throw new Error("section failed"); })).rejects.toThrow("section failed");
    expect(await withLockSlot(slots, () => "reused")).toBe("reused");
});

it.each(["capture", "inherit"])("retains the lease until a protected %s child has closed after its callback returns", async stdio => {
    const {exec} = await import("../../../.agents/skills/_shared/scripts/multienv/exec.mjs");
    const lock = filename(), marker = `${lock}.closed`;
    let entered, task;
    const started = new Promise(resolve => { entered = resolve; });
    const owner = withLock(lock, "exclusive", () => {
        task = exec(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'done'), 120)", marker], {stdio});
        entered();
    });
    await started;
    const waiter = withLock(lock, "exclusive", () => expect(existsSync(marker)).toBe(true));
    await Promise.all([owner, waiter]);
    expect((await task).code).toBe(0);
});

it("binds first prepare to a durable installation without Docker and never repairs during reads", async () => {
    const f = await projectRuntime({}, [7, 8]);
    const file = path.join(f.engine.paths.directory, "installation-id");
    const registry = f.engine.modules.registry.registryPath(f.engine.paths);
    const read = () => withProjectRuntime({callerRoot: f.worktree, operation: "identity"}, info => info);
    const state = () => [readFileSync(file, "utf8"), readFileSync(registry, "utf8")];
    mkdirSync(path.join(f.root, ".agents/config"), {recursive: true});
    writeFileSync(path.join(f.root, ".agents/config/multienv.json"), readFileSync(new URL("../../fixtures/multienv/config.json", import.meta.url)));
    await f.prepare();
    const before = state(), id = before[0].trim();
    expect(JSON.parse(before[1]).installationId).toBe(id);
    for (let i = 0; i < 2; i++) {
        expect(await read()).toEqual({installationId: id, issue: 7, edge: false});
        expect(state()).toEqual(before);
    }
    await f.prepare();
    await f.engine.run("prepare", 8, {branch: "issue/8-other"});
    expect((await read()).installationId).toBe(id);
    expect(f.execute.mock.calls.some(([binary]) => binary === "docker")).toBe(false);
    const saved = state();
    git(f.worktree, "switch", "-qc", "foreign");
    await expect(read()).rejects.toThrow(/branch/i);
    expect(state()).toEqual(saved);
    git(f.worktree, "switch", "-q", "issue/7-test");
    writeFileSync(file, "99999999-1111-2222-3333-444444444444");
    const conflict = state();
    await expect(read()).rejects.toThrow(/identity/);
    await expect(f.prepare()).rejects.toThrow(/identity/);
    expect(state()).toEqual(conflict);
    rmSync(file);
    await f.prepare();
    expect((await read()).installationId).toBe(id);
    const legacy = JSON.parse(saved[1]);
    delete legacy.installationId;
    writeFileSync(registry, JSON.stringify(legacy));
    await f.prepare();
    expect((await read()).installationId).toBe(id);
    writeFileSync(registry, JSON.stringify(legacy));
    rmSync(file);
    await expect(read()).rejects.toThrow(/prepare/);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(registry, "utf8")).toBe(JSON.stringify(legacy));
    await f.prepare();
    expect((await read()).installationId).toBeTruthy();
    rmSync(file);
    legacy.environments[1].infrastructureAttempted = true;
    writeFileSync(registry, JSON.stringify(legacy));
    await expect(read()).rejects.toThrow(/provenance/);
    await expect(f.prepare()).rejects.toThrow(/provenance/);
    expect(existsSync(file)).toBe(false);
}, 30000);

it("holds the issue lease through a failed write and lets destroy proceed only afterwards", async () => {
    const f = await privateRuntime();
    await f.engine.run("up", 7);
    git(f.worktree, "push", "-q", "origin", "HEAD:refs/heads/issue/7-test");
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    let finished = false;
    const start = Promise.withResolvers();
    const removal = start.promise.then(() => f.engine.run("destroy", 7)).then(() => { finished = true; });
    await expect(projectOperation(engine, {operation: "write", kind: "dev"}, async runtime => {
        const app = runtime.containers.find(item => item.labels["com.docker.compose.service"] === "app");
        expect(app).toBeDefined();
        start.resolve();
        await sleep(100);
        expect(finished).toBe(false);
        expect(f.record().removal).toBeUndefined();
        await runtime.control(app.id, runtime.labels, "stop");
        await runtime.control(app.id, runtime.labels, "remove");
        expect(f.execute.mock.calls.filter(([cmd, args]) => cmd === "docker" && ["stop", "rm"].includes(args[0])).map(([, args]) => args)).toEqual([
            ["stop", "--time", "-1", app.id], ["rm", app.id],
        ]);
        expect(f.fake.containers.has(app.id)).toBe(false);
        throw new Error("project callback failed");
    })).rejects.toThrow("project callback failed");
    await removal;
    expect(finished).toBe(true);
    expect(f.record()).toBeNull();
}, 30000);

it("resumes first prepare after persisting the ID and before publishing the prepared record", async () => {
    const f = await projectRuntime();
    const registry = f.engine.modules.registry;
    const records = () => registry.readRegistry(f.engine.paths);
    const file = path.join(f.engine.paths.directory, "installation-id");
    const note = path.join(f.worktree, "user.txt");
    vi.spyOn(f.engine.modules.commands, "environmentFiles").mockImplementationOnce(async () => {
        writeFileSync(note, "keep");
        throw new Error("interrupted after ID");
    });
    await expect(f.prepare()).rejects.toThrow("interrupted after ID");
    const id = readFileSync(file, "utf8").trim();
    expect(records().installationId).toBe(id);
    expect(f.record().runtimeMode).toBeUndefined();
    await f.prepare();
    expect(records().installationId).toBe(id);
    expect(readFileSync(file, "utf8").trim()).toBe(id);
    expect(records().environments).toHaveLength(1);
    expect(f.record()).toMatchObject({worktree: f.worktree, branch: "issue/7-test", runtimeMode: "prepared"});
    expect(readFileSync(note, "utf8")).toBe("keep");
    expect(f.execute.mock.calls.some(([binary]) => binary === "docker")).toBe(false);
}, 30000);

it("rechecks the registry after target inspection before releasing a manual writer", async () => {
    const f = await privateRuntime();
    await f.engine.run("up", 7);
    const configuration = normalizeConfiguration({...f.declaration, commands: [
        {id: "build", operation: "devDependencies", mode: "service", service: "app", args: ["true"],
            evidence: evidence([]), completion: "Built.", resume: "Retry."},
    ]});
    const engine = createEngine(configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const transform = f.fake.modelTransform;
    f.fake.modelTransform = (model, args) => {
        const rendered = transform(model, args);
        delete rendered.services.app.image;
        Object.assign(rendered.services.app, {build: {context: f.worktree}, entrypoint: ["custom"], working_dir: "/src",
            volumes: [{type: "bind", source: f.worktree, target: "/src"}]});
        return rendered;
    };
    const run = () => engine.run("compose", "dev", ["run", "--rm", "app", "--", "install-probe"], {dependencyWrite: "build"});
    const marker = path.join(f.worktree, "var/agent/dependency-evidence/build.generation");
    f.fake.imageVolumes = {"/src/var": {}};
    await expect(run()).rejects.toThrow(/writable worktree/);
    expect(f.execute.mock.calls.some(([, args]) => args.join(" ") === "image inspect " + configuration.projectName(7, "dev") + "-app")).toBe(true);
    expect(existsSync(marker)).toBe(false);
    f.fake.imageVolumes = {"/src": {}, "/logs": {}};
    const guard = engine.modules.teardown.assertComposeProjectOwned;
    const spy = vi.spyOn(engine.modules.teardown, "assertComposeProjectOwned").mockImplementation(async (...args) => {
        const result = await guard(...args);
        if (args[5].requirePrepared && !args[5].action) {
            await engine.modules.registry.upsertEnvironment(engine.paths, {issue: 7, removal: {stage: "intent"}});
        }
        return result;
    });
    await expect(run()).rejects.toThrow(/removal/);
    expect(existsSync(marker)).toBe(false);
    expect(f.execute.mock.calls.some(([, args]) => args.includes("install-probe"))).toBe(false);
    spy.mockRestore();
    await engine.modules.registry.upsertEnvironment(engine.paths, {issue: 7, removal: null});
    await expect(run()).resolves.toMatchObject({code: 0});
    expect(existsSync(marker)).toBe(true);
});
