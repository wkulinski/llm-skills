import {randomUUID} from "node:crypto";


export function createActivation(dependencies, configuration) {
    const {checkpointIntent, findEnvironment, readRegistry} = dependencies.registry;
    const {actOnResource, assertCurrentResource, issueResources, resourceGeneration} = dependencies.teardown;
    const {hasResourceIdentity} = dependencies.resources;
    const {assertLocksHeld} = dependencies.signals;


    const key = item => `${item.type}:${item.id}`;

    // Persist the pre-effect set. On retry it is still evidence about this attempt,
    // even if the previous process died after Compose and before its checkpoint.
    async function reconcileActivation(paths, issue, attempt) {
        assertLocksHeld();
        const state = readRegistry(paths), environment = findEnvironment(state, issue);
        const existing = new Set(attempt.before.map(key)), residuals = [];
        for (const item of await issueResources(issue)) {
            if (existing.has(key(item))) { continue; }
            try {
                await assertCurrentResource(item, issue, state.installationId, environment);
                if (!hasResourceIdentity(item.labels)) { throw new Error("New resources require recorded modern generation proof."); }
                // Data is retained, including newly created database volumes. Running
                // services may be reused on retry; cleanup never stops them blindly.
                if (item.type === "volume" || item.value.State?.Running
                    || item.type === "container" && item.labels[`${configuration.labelPrefix}role`] !== "environment"
                    || item.type === "network" && Object.keys(item.value.Containers ?? {}).length) {
                    residuals.push({...resourceGeneration(item), reason: "Retained for safe retry.", uncertain: false});
                    continue;
                }
                await actOnResource(item, "remove", {issue, installationId: state.installationId, environment, cleanup: true});
            } catch (error) {
                residuals.push({...resourceGeneration(item), reason: error.message, uncertain: true});
            }
        }
        return residuals;
    }

    async function withActivationAttempt(paths, issue, action) {
        const previous = findEnvironment(readRegistry(paths), issue)?.activation?.composeAttempt;
        if (previous && previous.status !== "complete") {
            const residuals = await reconcileActivation(paths, issue, previous);
            await checkpointIntent(paths, issue, "activation", {composeAttempt: {...previous, residuals}});
            if (residuals.some(item => item.uncertain)) {
                const reasons = residuals.filter(item => item.uncertain).map(item => `${item.type ?? "inspection"}:${item.id ?? "unknown"}: ${item.reason}`).join("; ");
                throw new Error(`Activation cleanup ownership is unconfirmed; resources preserved. ${reasons}. Inspect activation.composeAttempt.residuals before retry.`);
            }
        }
        const before = (await issueResources(issue)).map(resourceGeneration);
        const attempt = {id: randomUUID(), status: "pending", before, residuals: []};
        await checkpointIntent(paths, issue, "activation", {composeAttempt: attempt});
        try {
            const result = await action();
            await checkpointIntent(paths, issue, "activation", {composeAttempt: {...attempt, status: "complete"}});
            return result;
        } catch (error) {
            assertLocksHeld();
            await checkpointIntent(paths, issue, "activation", {composeAttempt: {...attempt, status: "cleanup-pending"}}, {cleanup: true});
            let residuals;
            try { residuals = await reconcileActivation(paths, issue, attempt); }
            catch (inspection) { residuals = [{reason: inspection.message, uncertain: true}]; }
            await checkpointIntent(paths, issue, "activation", {composeAttempt: {...attempt, status: "failed", residuals}}, {cleanup: true});
            if (residuals.length) {
                throw new Error(`${error.message}\nActivation resources preserved for safe retry; see activation.composeAttempt.residuals.`, {cause: error});
            }
            throw error;
        }
    }

    return {reconcileActivation, withActivationAttempt};
}
