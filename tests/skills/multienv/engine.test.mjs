import {mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync, symlinkSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {portsForKind, checkPorts} from "../../../.agents/skills/_shared/scripts/multienv/ports.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));
function repo() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-")); roots.push(root);
    execFileSync("git", ["init", "-q", "--initial-branch=main", root]);
    execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"]);
    return root;
}
it("rejects an API v1 adapter before creating state", () => {
    const root = repo(), adapter = {apiVersion: 1, steps: {configuration: {completion: "Complete.", resume: "Retry."}}};
    expect(() => createEngine(adapter, {managementRoot: root, callerRoot: root})).toThrow("normalized configuration");
    expect(existsSync(path.join(root, ".worktree"))).toBe(false);
});
it("keeps state and durable UUID in each manager, reuses it and isolates the same issue", async () => {
    const a = repo(), b = repo();
    const first = createEngine(syntheticConfiguration(), {managementRoot: a, callerRoot: a}), second = createEngine(syntheticConfiguration(), {managementRoot: b, callerRoot: b});
    for (const engine of [first, second]) { mkdirSync(engine.paths.locks, {recursive: true}); }
    const id = await first.modules.registry.installationId(first.paths);
    expect(await first.modules.registry.installationId(first.paths)).toBe(id);
    expect(await second.modules.registry.installationId(second.paths)).not.toBe(id);
    await first.modules.registry.upsertEnvironment(first.paths, {issue: 7, runtimeMode: "prepared"});
    expect(second.modules.registry.readRegistry(second.paths).environments).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(first.paths.directory, "environments.json"))).version).toBe(1);
    await expect(first.run("testStart", 7)).rejects.toThrow("Disabled multienv feature");
});
it("refuses a caller from a different managing checkout without creating state", () => {
    const a = repo(), b = repo();
    expect(() => createEngine(syntheticConfiguration(), {managementRoot: a, callerRoot: b})).toThrow("does not belong");
});
it("preserves namespace-specific ownership and detects a changed generation", () => {
    const root = repo(), engine = createEngine(syntheticConfiguration(), {managementRoot: root, callerRoot: root});
    const resources = engine.modules.resources;
    const identity = {installationId: "owner-a", attemptId: "generation-a", issue: 7, kind: "test", role: "environment"};
    const volume = {name: "synthetic-i7-test_db_data", createdAt: "2026-01-01T00:00:00Z", labels: resources.resourceLabels(identity)};
    expect(volume.labels["com.synthetic.installation"]).toBe("owner-a");
    const marker = resources.completionMarker(volume);
    expect(resources.markerMatches(marker, volume)).toBe(true);
    expect(resources.markerMatches(marker, {...volume, labels: resources.resourceLabels({...identity, attemptId: "generation-b"})})).toBe(false);
    expect(resources.classifyResource({inspection: {status: "error"}, expected: volume.labels}).status).toBe("inspection-error");
});
it("maps only the configured TEST ports", () => {
    const configuration = syntheticConfiguration({features: {test: true}});
    expect(portsForKind(configuration, 7, "test")).toEqual([20015]);
    const ports = {...configuration.portFormula, offsets: {...configuration.portFormula.offsets, testDb: 0}};
    expect(() => syntheticConfiguration({ports})).toThrow("Port collides");
});
it("prepares and resolves through real Git with optional infrastructure disabled", async () => {
    const root = repo(), remote = repo();
    execFileSync("git", ["-C", root, "remote", "add", "origin", remote]);
    const engine = createEngine(syntheticConfiguration(), {managementRoot: root, callerRoot: root});
    const result = await engine.run("prepare", 7, {branch: "issue/7-test"});
    expect(result.environment).toBe("prepared");
    expect(result.runtimeMode).toBe("prepared");
    expect(result.git_update.fetch).toBe("ok");
    const resolution = await engine.run("resolve", 7);
    expect(resolution.payload.environment).toBe("prepared");
    expect(resolution.payload.test_stack).toBe("stopped");
    expect(resolution.payload.next_wp).toBe(null);
});
it.each([
    ["prepare", "online"], ["prepare", "offline"],
    ["up", "online"], ["up", "offline"],
])("%s rejects another issue's branch without environment metadata (%s)", async (command, access) => {
    const root = repo(), worktree = path.join(root, ".worktree/i7");
    const git = (...args) => execFileSync("git", ["-C", root, ...args]).toString().trim();
    git("remote", "add", "origin", access === "online" ? repo() : path.join(root, "unavailable.git"));
    git("worktree", "add", "-q", "-b", "issue/8-other", worktree, "HEAD");
    const configuration = syntheticConfiguration({features: {dev: true}});
    const engine = createEngine(configuration, {managementRoot: root, callerRoot: root});
    const before = git("-C", worktree, "rev-parse", "HEAD");
    await expect(engine.run(command, 7)).rejects.toThrow("worktree identity");
    expect(git("-C", worktree, "rev-parse", "HEAD")).toBe(before);
    expect(git("-C", worktree, "branch", "--show-current")).toBe("issue/8-other");
    expect(engine.modules.registry.readRegistry(engine.paths).environments).toEqual([]);
    expect(existsSync(path.join(worktree, "var/agent/env.json"))).toBe(false);
});
it("prepares an existing worktree offline without using stale refs or relaxing identity checks", async () => {
    const root = repo(), remote = repo();
    const git = (...args) => execFileSync("git", ["-C", root, ...args]).toString().trim();
    git("remote", "add", "origin", remote);
    const engine = createEngine(syntheticConfiguration(), {managementRoot: root, callerRoot: root});
    const {worktree} = await engine.run("prepare", 7, {branch: "issue/7-test"});
    const before = git("-C", worktree, "rev-parse", "HEAD");
    git("remote", "set-url", "origin", path.join(root, "unavailable.git"));
    const result = await engine.run("prepare", 7);
    expect(result.git_update).toMatchObject({fetch: "error", sync: "skipped", rebase: "skipped", reason: "fetch_failed",
        continued: true, "base_sha": null, "head_before": before, "head_after": before});
    expect(result.warnings).toContain(result.git_update.message);
    await expect(engine.run("prepare", 7, {branch: "issue/7-other"})).rejects.toThrow("identity");
    await expect(engine.run("prepare", 8, {branch: "issue/8-new"})).rejects.toThrow("fetch");
    expect(git("worktree", "list")).not.toContain("issue/8-new");
});
it("admits only selected stack ports, retains owned bindings and propagates inspection failure", async () => {
    const configuration = syntheticConfiguration({features: {test: true}});
    const registry = {installationId: async () => "owner-a", readRegistry: () => ({}), findEnvironment: () => ({})};
    const probe = vi.fn(async port => port !== 20014), docker = {portsUsedByIssue: async () => [], isPortFree: probe};
    await checkPorts(configuration, registry, docker, {}, 7, "test");
    expect(probe.mock.calls).toEqual([[20015]]);
    await expect(checkPorts(configuration, registry, docker, {}, 7, "dev")).rejects.toThrow("Ports already in use");
    docker.portsUsedByIssue = async () => [20014];
    await checkPorts(configuration, registry, docker, {}, 7, "dev");
    docker.portsUsedByIssue = async () => { throw new Error("inspection unavailable"); };
    await expect(checkPorts(configuration, registry, docker, {}, 7, "test")).rejects.toThrow("inspection unavailable");
});

it("runs list through a symlink to the managing checkout", async () => {
    const root = repo(), parent = mkdtempSync(path.join(tmpdir(), "multienv-link-")); roots.push(parent);
    const link = path.join(parent, "checkout"); symlinkSync(root, link);
    const engine = createEngine(syntheticConfiguration(), {managementRoot: link, callerRoot: link});
    await expect(engine.run("list")).resolves.toMatchObject({environments: []});
});

it("reports a lost queue owner only for the current ticket and rechecks completion", async () => {
    const root = repo();
    const engine = createEngine(syntheticConfiguration(), {managementRoot: root, callerRoot: root,
        execute: async () => ({code: 0, stdout: '{"title":"fixture","state":"OPEN"}'})});
    const {paths, modules: {registry, index_control}} = engine;
    mkdirSync(paths.locks, {recursive: true});
    await registry.installationId(paths);
    await registry.upsertEnvironment(paths, {issue: 7, runtimeMode: "prepared", branch: "issue/7-test", worktree: path.join(root, ".worktree/i7")});
    const state = {status: "queued", ticket: "current", generation: {id: "generation"}};
    const owner = {...index_control.processIdentity(process.pid), ticket: "current", generation: "generation"};
    const read = vi.spyOn(registry, "readIndexState").mockReturnValue(state);
    const status = async () => (await engine.run("list")).environments[0].index;
    expect(await status()).toBe("queued");
    state.supervisors = [owner];
    expect(await status()).toBe("queued");
    const recycled = {...owner, started: "0"};
    state.supervisors = [{...recycled, ticket: "old"}];
    expect(await status()).toBe("queued");
    state.supervisors = [recycled];
    expect(await status()).toBe("failed");
    state.builder = owner;
    expect(await status()).toBe("queued");
    state.builder = {...owner, ticket: "old"};
    expect(await status()).toBe("failed");
    state.builder = recycled;
    expect(await status()).toBe("failed");
    read.mockReturnValueOnce(state).mockReturnValueOnce({status: "ready"});
    expect(await status()).toBe("ready");
});

it("reports project prerequisites without treating Compose program data as launcher flags", async () => {
    const {requirements} = await import("../../../.agents/skills/_shared/scripts/multienv/cli.mjs");
    expect(requirements({command: "compose", flags: {dryRun: true}})).toMatchObject({tools: [], preview: true, useCaller: true});
    expect(requirements({command: "up"})).toMatchObject({tools: ["codebase-memory-mcp"], template: true});
    expect(requirements({command: "agent-tool", rest: ["serena"]})).toMatchObject({tools: ["serena"], useCaller: true});
    expect(requirements({command: "template", rest: ["build"]}).template).toBe(true);
    expect(requirements({command: "resolve"}).tools).toEqual([]);
});
