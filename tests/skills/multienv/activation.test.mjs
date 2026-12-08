import {expect, it, vi} from "vitest";
import {createActivation} from "../../../.agents/skills/_shared/scripts/multienv/activation.mjs";
import {createResources} from "../../../.agents/skills/_shared/scripts/multienv/resources.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";

function fixture() {
    const configuration = syntheticConfiguration();
    const resources = createResources({}, configuration), owner = "owner-a";
    const generation = {installationId: owner, issue: 7, kind: "test", role: "environment", attemptId: "generation-a"};
    const item = (id, type = "container", identity = generation) => ({id, type, labels: resources.resourceLabels(identity), value: {State: {Running: false}}});
    const existing = item("existing", "volume"), current = [existing], effects = [];
    const environment = {issue: 7, runtimeResources: {test: generation}};
    const state = {installationId: owner, environments: [environment]};
    const registry = {readRegistry: () => state, findEnvironment: () => environment,
        checkpointIntent: async (_paths, _issue, field, patch) => { environment[field] = {...environment[field], ...patch}; }};
    let inspectionError = null;
    const teardown = {issueResources: async () => { if (inspectionError) { throw inspectionError; } return current; }, resourceGeneration: value => ({...value}),
        assertOwnedResource(value) { if (value.labels["com.synthetic.installation"] !== owner) { throw new Error("foreign owner"); } },
        assertCurrentGeneration(value) { if (value.labels["com.synthetic.attempt"] !== generation.attemptId) { throw new Error("generation changed"); } },
        actOnResource: vi.fn(async value => { effects.push(value.id); })};
    teardown.assertCurrentResource = value => {
        teardown.assertOwnedResource(value);
        if (value.type !== "volume") { teardown.assertCurrentGeneration(value); }
    };
    return {activation: createActivation({registry, resources, teardown, signals: {assertLocksHeld() { return; }}}, configuration),
        current, item, effects, environment, teardown, setInspectionError: error => { inspectionError = error; }};
}
it("retains existing data and foreign owners, cleans only its new inactive generation and refuses uncertain retry", async () => {
    const f = fixture(), error = Object.assign(new Error("bind conflict"), {code: "COMPOSE_PORT_CONFLICT"});
    await expect(f.activation.withActivationAttempt({}, 7, () => {
        f.current.push(f.item("own-new"), f.item("foreign", "container", {installationId: "owner-b", issue: 7, kind: "test", role: "environment", attemptId: "other"}));
        throw error;
    })).rejects.toMatchObject({cause: error});
    expect(f.effects).toEqual(["own-new"]);
    expect(f.environment.activation.composeAttempt.status).toBe("failed");
    expect(f.environment.activation.composeAttempt.residuals).toEqual([expect.objectContaining({id: "foreign", uncertain: true})]);
    const retry = vi.fn();
    await expect(f.activation.withActivationAttempt({}, 7, retry)).rejects.toThrow("ownership is unconfirmed");
    expect(retry).not.toHaveBeenCalled();
});
it("records inspection failure without treating it as empty resources or invoking an unconfirmed retry", async () => {
    const f = fixture();
    await expect(f.activation.withActivationAttempt({}, 7, () => { f.setInspectionError(new Error("inspection unavailable")); throw new Error("start failed"); })).rejects.toThrow("preserved");
    expect(f.effects).toEqual([]);
    expect(f.environment.activation.composeAttempt.residuals).toEqual([{reason: "inspection unavailable", uncertain: true}]);
});
it("keeps new data and running services for a successful reconciled retry", async () => {
    const f = fixture();
    await expect(f.activation.withActivationAttempt({}, 7, () => {
        f.current.push(f.item("new-data", "volume"), {...f.item("running"), value: {State: {Running: true}}}); throw new Error("interrupted");
    })).rejects.toThrow("preserved");
    expect(f.effects).toEqual([]);
    expect(f.environment.activation.composeAttempt.residuals.every(value => !value.uncertain)).toBe(true);
    expect(await f.activation.withActivationAttempt({}, 7, () => 42)).toBe(42);
    expect(f.environment.activation.composeAttempt.status).toBe("complete");
});
