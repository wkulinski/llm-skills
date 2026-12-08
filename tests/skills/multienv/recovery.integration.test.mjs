import {fork, execFileSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, expect, it} from "vitest";
const roots = [], children = [];
afterEach(async () => {
    for (const root of roots) { writeFileSync(path.join(root, "release-child"), "release"); }
    for (const child of children) { (child.messages ?? []).forEach(killProtectedChild); }
    for (const child of children.splice(0)) { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await child.closed; } }
    roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true}));
});

function killProtectedChild(message) {
    if (message.event !== "child-spawned") { return; }
    try {
        const command = readFileSync(`/proc/${message.pid}/cmdline`, "utf8");
        if (roots.some(root => command.includes(path.join(root, "release-child")))) { process.kill(message.pid, "SIGKILL"); }
    } catch (error) { if (!["ENOENT", "ESRCH"].includes(error.code)) { throw error; } }
}

function protocolWorker(root, options) {
    return start(root, "", options);
}
function fixture() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-recovery-")); roots.push(root);
    execFileSync("git", ["init", "-q", "--initial-branch=main", root]);
    execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"]);
    return root;
}
function start(root, pause = "", protocol = null) {
    const child = fork(fileURLToPath(new URL("../../fixtures/multienv/worker.mjs", import.meta.url)), [root, pause, ...(protocol ? [JSON.stringify(protocol)] : [])], {stdio: ["ignore", "pipe", "pipe", "ipc"]});
    child.messages = [];
    child.errors = "";
    child.stderr.on("data", data => { child.errors += data.toString(); });
    child.on("message", message => child.messages.push(message));
    child.closed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({code, signal})); });
    child.boundary = new Promise((resolve, reject) => { child.once("message", resolve); child.once("exit", code => reject(new Error(`Worker exited before boundary: ${code}`))); });
    // Normal completion does not request the boundary promise.
    child.boundary.catch(() => { return; });
    children.push(child); return child;
}
it.each(["SIGKILL", "SIGTERM"])("resumes after effect before checkpoint on %s and preserves durable identity", async signal => {
    const root = fixture(), first = start(root, "synthetic:before-checkpoint");
    expect(await first.boundary).toEqual({boundary: "synthetic:before-checkpoint"});
    const directory = path.join(root, ".worktree/state");
    const identity = readFileSync(path.join(directory, "installation-id"), "utf8");
    expect(JSON.parse(readFileSync(path.join(directory, "environments.json"))).environments[0].creation.stage).toBe("pending");
    first.kill(signal); await first.closed;
    const resumed = start(root); expect(await resumed.closed).toEqual({code: 0, signal: null});
    expect(readFileSync(path.join(directory, "installation-id"), "utf8")).toBe(identity);
    expect(readFileSync(path.join(root, "effect"), "utf8")).toBe("one-generation");
    expect(JSON.parse(readFileSync(path.join(directory, "environments.json"))).environments[0].creation.stage).toBe("complete");
});

function event(child, name) {
    const previous = child.messages.find(message => message.event === name);
    if (previous) { return Promise.resolve(previous); }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error(`Worker did not report ${name}`)); }, 5000);
        const message = value => { if (value.event === name) { cleanup(); resolve(value); } };
        const close = code => { cleanup(); reject(new Error(`Worker closed (${code}) before ${name}: ${child.errors}`)); };
        const cleanup = () => { clearTimeout(timer); child.off("message", message); child.off("close", close); };
        child.on("message", message); child.on("close", close);
    });
}

// By default this tests two processes of the current supported protocol. The
// acceptance run supplies an archived pre-extraction module directory as well.
const compatibleModules = process.env.MULTIENV_COMPAT_BASELINE_MODULES;

it.each(["baseline", "candidate"])("preserves persisted evidence when the %s reader rejects an unsupported registry version", async version => {
    const root = fixture(), directory = path.join(root, ".worktree/state");
    mkdirSync(directory, {recursive: true});
    const content = '{"version":999,"environments":[{"issue":7,"generation":"preserve"}]}\n';
    const identity = "4d0b830c-4c46-4c34-aaff-622e1bb52d0f\n";
    writeFileSync(path.join(directory, "environments.json"), content);
    writeFileSync(path.join(directory, "installation-id"), identity);
    const worker = protocolWorker(root, {moduleRoot: version === "baseline" ? compatibleModules : null, generation: "must-not-write"});
    expect(await worker.closed).toEqual({code: 1, signal: null});
    expect(worker.errors).toContain("Invalid environment registry");
    expect(readFileSync(path.join(directory, "environments.json"), "utf8")).toBe(content);
    expect(readFileSync(path.join(directory, "installation-id"), "utf8")).toBe(identity);
});

it("serializes two engine processes on the same metadata lease and reads both records in both versions", async () => {
    const root = fixture();
    const first = protocolWorker(root, {moduleRoot: compatibleModules, issue: 7, generation: "first", pauseMetadata: true});
    const second = protocolWorker(root, {issue: 8, generation: "second"});
    const [oldReady, newReady] = await Promise.all([event(first, "ready"), event(second, "ready")]);
    expect(oldReady.identity).toBe(newReady.identity);
    expect(oldReady.directory).toBe(newReady.directory);
    expect(oldReady.metadataLock).toBe(newReady.metadataLock);
    first.send("go"); await event(first, "metadata-held");
    second.send("go"); await event(second, "metadata-wait");
    await sleep(100);
    expect(second.messages.some(message => message.event === "metadata-held")).toBe(false);
    first.send("release");
    expect(await first.closed, first.errors).toEqual({code: 0, signal: null});
    expect(await second.closed, second.errors).toEqual({code: 0, signal: null});
    const expected = [{issue: 7, generation: "first"}, {issue: 8, generation: "second"}];
    for (const moduleRoot of [compatibleModules, null]) {
        const reader = protocolWorker(root, {moduleRoot, action: "read"});
        expect((await event(reader, "ready")).identity).toBe(oldReady.identity);
        reader.send("go");
        const registry = (await event(reader, "registry")).value;
        expect(registry).toMatchObject({version: 1, installationId: oldReady.identity, environments: expected});
        expect(await reader.closed).toEqual({code: 0, signal: null});
    }
});

it.each(["baseline", "candidate"])("keeps the common issue lease after killing the %s owner until its protected child closes", async ownerVersion => {
    const root = fixture();
    const ownerModules = ownerVersion === "baseline" ? compatibleModules : null;
    const waiterModules = ownerVersion === "baseline" ? null : compatibleModules;
    const owner = protocolWorker(root, {moduleRoot: ownerModules, action: "protected-child"});
    const waiter = protocolWorker(root, {moduleRoot: waiterModules, generation: "after-close"});
    const [oldReady, newReady] = await Promise.all([event(owner, "ready"), event(waiter, "ready")]);
    expect(oldReady.issueLock).toBe(newReady.issueLock);
    expect(oldReady.identity).toBe(newReady.identity);
    owner.send("go"); await event(owner, "child-spawned");
    await expect.poll(() => existsSync(path.join(root, "child-started"))).toBe(true);
    waiter.send("go"); await sleep(100);
    expect(waiter.messages.some(message => message.event === "issue-held")).toBe(false);
    owner.kill("SIGKILL"); expect(await owner.closed).toEqual({code: null, signal: "SIGKILL"});
    await sleep(100);
    expect(waiter.messages.some(message => message.event === "issue-held")).toBe(false);
    writeFileSync(path.join(root, "release-child"), "release");
    expect(await waiter.closed, waiter.errors).toEqual({code: 0, signal: null});
    expect(readFileSync(path.join(root, "child-closed"), "utf8")).toBe("closed");
    const registry = JSON.parse(readFileSync(path.join(root, ".worktree/state/environments.json"), "utf8"));
    expect(registry).toMatchObject({installationId: oldReady.identity, environments: [{issue: 7, generation: "after-close"}]});
});

it("F1 permits protected cleanup after cancellation while refusing ordinary task lifelines", async () => {
    const root = fixture(), worker = protocolWorker(root, {action: "cleanup-child"});
    await event(worker, "ready"); worker.send("go");
    expect(await worker.closed, worker.errors).toEqual({code: 143, signal: null});
    expect(readFileSync(path.join(root, "cleanup-complete"), "utf8")).toBe("cleaned");
});
