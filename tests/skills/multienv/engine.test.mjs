import {mkdtempSync, rmSync, mkdirSync, readFileSync, symlinkSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {assertAdapter, portsForKind} from "../../../.agents/skills/_shared/scripts/multienv/adapter.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {syntheticAdapter} from "../../fixtures/multienv/adapter.mjs";
const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));
function repo() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-")); roots.push(root);
    execFileSync("git", ["init", "-q", "--initial-branch=main", root]);
    execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"]);
    return root;
}
it("rejects incompatible API and declared missing effects before creating state", () => {
    const root = repo(), adapter = syntheticAdapter(); adapter.apiVersion = 2;
    expect(() => createEngine(adapter, {configuration: syntheticConfiguration(), managementRoot: root, callerRoot: root})).toThrow("Unsupported");
    adapter.apiVersion = 1;
    expect(() => assertAdapter(adapter, {test: true})).not.toThrow();
    expect(() => assertAdapter(adapter, {plans: true, github: true})).toThrow("Missing adapter operation");
});
it("keeps state and durable UUID in each manager, reuses it and isolates the same issue", async () => {
    const a = repo(), b = repo(), adapter = syntheticAdapter();
    const first = createEngine(adapter, {configuration: syntheticConfiguration(), managementRoot: a, callerRoot: a}), second = createEngine(adapter, {configuration: syntheticConfiguration(), managementRoot: b, callerRoot: b});
    for (const engine of [first, second]) { mkdirSync(engine.paths.locks, {recursive: true}); }
    const id = await first.modules.registry.installationId(first.paths);
    expect(await first.modules.registry.installationId(first.paths)).toBe(id);
    expect(await second.modules.registry.installationId(second.paths)).not.toBe(id);
    await first.modules.registry.upsertEnvironment(first.paths, {issue: 7, runtimeMode: "prepared"});
    expect(second.modules.registry.readRegistry(second.paths).environments).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(first.paths.directory, "environments.json"))).version).toBe(1);
    await expect(first.run("testStart", 7)).rejects.toThrow("Unsupported adapter capability");
});
it("refuses a caller from a different managing checkout without creating state", () => {
    const a = repo(), b = repo();
    expect(() => createEngine(syntheticAdapter(), {configuration: syntheticConfiguration(), managementRoot: a, callerRoot: b})).toThrow("does not belong");
});
it("preserves namespace-specific ownership and detects a changed generation", () => {
    const root = repo(), engine = createEngine(syntheticAdapter(), {configuration: syntheticConfiguration(), managementRoot: root, callerRoot: root});
    const resources = engine.modules.resources;
    const identity = {installationId: "owner-a", attemptId: "generation-a", issue: 7, kind: "test", role: "environment"};
    const volume = {name: "synthetic-i7-test_db_data", createdAt: "2026-01-01T00:00:00Z", labels: resources.resourceLabels(identity)};
    expect(volume.labels["com.synthetic.installation"]).toBe("owner-a");
    const marker = resources.completionMarker(volume);
    expect(resources.markerMatches(marker, volume)).toBe(true);
    expect(resources.markerMatches(marker, {...volume, labels: resources.resourceLabels({...identity, attemptId: "generation-b"})})).toBe(false);
    expect(resources.classifyResource({inspection: {status: "error"}, expected: volume.labels}).status).toBe("inspection-error");
});
it("checks selected ports and rejects duplicate mappings", async () => {
    const configuration = syntheticConfiguration({features: {test: true}});
    const adapter = {...syntheticAdapter(), configuration: {...configuration}, capabilities: {...configuration.capabilities}};
    expect(portsForKind(adapter, 7, "test")).toEqual([20015]);
    adapter.configuration.ports = () => ({http: 1, testDb: 1});
    expect(() => portsForKind(adapter, 7, "test")).toThrow("Invalid adapter ports");

});
it("prepares and resolves through real Git with optional infrastructure disabled", async () => {
    const root = repo(), remote = repo();
    execFileSync("git", ["-C", root, "remote", "add", "origin", remote]);
    const adapter = syntheticAdapter();
    const engine = createEngine(adapter, {configuration: syntheticConfiguration(), managementRoot: root, callerRoot: root});
    const result = await engine.run("prepare", 7, {branch: "issue/7-test"});
    expect(result.environment).toBe("prepared");
    expect(result.runtimeMode).toBe("prepared");
    expect(result.git_update.fetch).toBe("ok");
    const resolution = await engine.run("resolve", 7);
    expect(resolution.payload.environment).toBe("prepared");
    expect(resolution.payload.test_stack).toBe("stopped");
    expect(resolution.payload.next_wp).toBe(null);
});
it("admits only selected stack ports, retains owned bindings and propagates inspection failure", async () => {
    const {checkPorts} = await import("../../../.agents/skills/_shared/scripts/multienv/ports.mjs");
    const configuration = syntheticConfiguration({features: {test: true}});
    const adapter = {...syntheticAdapter(), configuration: {...configuration}, capabilities: {...configuration.capabilities, dev: true}};
    const registry = {installationId: async () => "owner-a", readRegistry: () => ({}), findEnvironment: () => ({})};
    const probe = vi.fn(async port => port !== 20014), docker = {portsUsedByIssue: async () => [], isPortFree: probe};
    await checkPorts(adapter, registry, docker, {}, 7, "test");
    expect(probe.mock.calls).toEqual([[20015]]);
    await expect(checkPorts(adapter, registry, docker, {}, 7, "dev")).rejects.toThrow("Ports already in use");
    docker.portsUsedByIssue = async () => [20014];
    await checkPorts(adapter, registry, docker, {}, 7, "dev");
    docker.portsUsedByIssue = async () => { throw new Error("inspection unavailable"); };
    await expect(checkPorts(adapter, registry, docker, {}, 7, "test")).rejects.toThrow("inspection unavailable");
});

it("runs list through a symlink to the managing checkout", async () => {
    const root = repo(), parent = mkdtempSync(path.join(tmpdir(), "multienv-link-")); roots.push(parent);
    const link = path.join(parent, "checkout"); symlinkSync(root, link);
    const engine = createEngine(syntheticAdapter(), {configuration: syntheticConfiguration(), managementRoot: link, callerRoot: link});
    await expect(engine.run("list")).resolves.toMatchObject({environments: []});
});
