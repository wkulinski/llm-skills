import path from "node:path";
import {databaseDeclaration, verifyCredentials} from "./postgresql.mjs";

export function validateInitializationSteps(steps) {
    if (steps !== undefined && (!steps || typeof steps !== "object" || Array.isArray(steps)
        || Object.values(steps).some(value => value !== true && value !== false && value !== "in-progress"))) {
        throw new Error("Invalid database initialization steps; data preserved.");
    }
}

export function createDatabase(dependencies, configuration) {
    const {docker} = dependencies;
    const {projectName} = dependencies.naming;
    const {checkpointAttempt, checkpointDatabase, clearDatabaseCheckpoint, findEnvironment, readRegistry, installationId, issueLock} = dependencies.registry;
    const {classifyResource, completionMarker, hasResourceIdentity, labelsMatch, markerMatches, resourceLabels} = dependencies.resources;
    const {attemptProcesses, discoverAttemptProcesses, stopAttemptProcesses, stopAttemptContainers} = dependencies.resource_attempts;
    const {assertNotAborted, heldLock} = dependencies.signals;

    function databaseState(paths, issue, kind) {
        return findEnvironment(readRegistry(paths), issue)?.databases?.[kind];
    }

    function assertCopyComplete(state, volume, issue) {
        if (state?.stage === "copying") {
            throw new Error(`Database copy is not confirmed for ${volume} (issue ${issue}); refusing credential recovery.`);
        }
    }

    function requireLease(paths, issue, lease) {
        if (lease?.filename !== issueLock(paths, issue)) { throw new Error("Database recovery requires the already held issue lock."); }
        if (heldLock(issueLock(paths, issue)) !== lease) { throw new Error("Database recovery lease does not belong to this operation."); }
        lease.assertHeld();
    }

    function ownedLabels(issue, kind, binding = databaseDeclaration(configuration, kind)) {
        return {[`${configuration.labelPrefix}issue`]: String(issue), "com.docker.compose.project": projectName(issue, kind), "com.docker.compose.volume": binding.volumeKey};
    }

    async function bindingFor(paths, issue, kind) {
        const binding = databaseDeclaration(configuration, kind);
        if (configuration.version !== 2) { return {...binding, name: `${projectName(issue, kind)}_${binding.volumeKey}`}; }
        const environment = findEnvironment(readRegistry(paths), issue);
        const worktree = environment?.worktree ?? path.join(paths.main, configuration.worktreesDirectory, configuration.naming.envAlias(issue));
        return docker.assertDatabaseMount(worktree, issue, kind, dependencies.registry.readConfig(paths).tailscaleEnabled);
    }

    async function databaseFacts(paths, issue, kind, image) {
        const owner = await installationId(paths);
        const binding = await bindingFor(paths, issue, kind);
        const {name} = binding;
        const inspection = await docker.inspectVolume(name);
        if (inspection?.status === "absent") { return {absent: true, owner, binding}; }
        if (inspection?.status !== "present") { throw new Error(`Cannot inspect database ${name}: ${inspection?.reason}`); }
        const volume = inspection.volume;
        if (!labelsMatch(volume.labels, ownedLabels(issue, kind, binding))) { throw new Error(`Cannot verify ownership of database volume ${name}; refusing recovery.`); }
        const environment = findEnvironment(readRegistry(paths), issue);
        const previous = environment?.databases?.[kind];
        validateInitializationSteps(previous?.initializationSteps);
        const modern = hasResourceIdentity(volume.labels);
        const {identity, marker, record, matching} = modern
            ? await modernDatabaseFacts(volume, owner, issue, kind, previous, environment, image)
            : legacyDatabaseFacts(volume, owner, previous, environment);
        const attempt = {id: identity?.attemptId ?? record?.id, installationId: owner, identity: {issue, kind, volume: name, project: projectName(issue, kind)}};
        const [attachments, processes] = await Promise.all([
            docker.volumeAttachments(name),
            attempt.id ? attemptProcesses(attempt) : Promise.resolve(null),
        ]);
        const preExposure = hasPreExposureEvidence({modern, record, owner, identity, kind, issue, name, matching, volume});
        const legacyEvidence = record?.legacyCreation ? {...record.legacyCreation, installationId: owner, attemptId: record.id} : null;
        const classified = classifyResource({inspection, expected: modern ? {...ownedLabels(issue, kind, binding), ...resourceLabels(identity)} : ownedLabels(issue, kind, binding),
            installationId: owner, marker, attachments, attemptActive: processes === null ? null : processes.length > 0,
            checkpoint: matching, legacyEvidence, intent: preExposure ? {attemptId: identity.attemptId, applicationExposed: false} : null});
        return {volume, modern, identity, previous: matching, record, marker, attempt, attachments, classified, preExposure, binding};
    }

    async function saveDescription(paths, worktree, issue, kind, facts, image, templateKey) {
        const {volume, identity} = facts;
        const state = descriptionState(facts, image, templateKey);
        await checkpointDatabase(paths, issue, kind, state, state.templateKey);
        if (identity) {
            await checkpointAttempt(paths, issue, {...facts.record, id: identity.attemptId, installationId: identity.installationId,
                operation: facts.record?.operation ?? "reconciled-database", volume: volume.name, identity,
                generation: completionMarker(volume).generation, databaseImage: state.databaseImage, templateKey: state.templateKey,
                applicationExposed: state.applicationExposed, creationConfirmed: facts.record?.creationConfirmed === true});
        }
        if (identity && worktree) { docker.setDatabaseGeneration(worktree, issue, kind, volume); }
        return state;
    }

    function recordedExposure(facts) {
        return facts.record?.applicationExposed === true && (markerMatches({version: 1, generation: facts.record.generation}, facts.volume)
            || facts.record.legacyCreation?.name === facts.volume.name && facts.record.legacyCreation.createdAt === facts.volume.createdAt);
    }

    function completeCheckpoint(facts) {
        return ["ready", "credentials-pending"].includes(facts.previous?.stage) || typeof facts.previous?.copied === "boolean" || recordedExposure(facts);
    }

    async function assertUsableAttachments(issue, kind, facts) {
        if (facts.modern && facts.attachments?.containers?.some(item => item.Config?.Labels?.[`${configuration.labelPrefix}role`] === "copy-task")) {
            await stopAttemptContainers(facts.attempt, {onlyRoles: ["copy-task"]});
            const attachments = await docker.volumeAttachments(facts.volume.name);
            Object.assign(facts, {attachments});
        }
        if (facts.attachments?.status !== "ok") { throw new Error("Cannot verify database attachments; preserving data."); }
        const expected = {[`${configuration.labelPrefix}issue`]: String(issue), "com.docker.compose.project": projectName(issue, kind), "com.docker.compose.service": databaseDeclaration(configuration, kind).service,
            ...(facts.identity ? resourceLabels({...facts.identity, role: "database-task"}) : {})};
        if (facts.attachments.containers.some(item => !labelsMatch(item.Config?.Labels, expected))) {
            throw new Error("Database has a foreign or ambiguous attachment; preserving data.");
        }
    }

    async function removeGenerationLocked(paths, issue, kind, facts, {lease, image, empty = false, uncertainTest = false}) {
        requireLease(paths, issue, lease);
        assertNotAborted();
        if (!facts.attempt.id) { throw new Error(`No local attempt evidence for ${facts.volume.name}; preserving data.`); }
        await stopAttemptProcesses(facts.attempt);
        await stopAttemptContainers(facts.attempt);
        // A task may have completed while it was being stopped. Re-read the marker.
        const current = await databaseFacts(paths, issue, kind, image);
        if (current.absent) { await clearDatabaseCheckpoint(paths, issue, kind); return {removed: true}; }
        if (generationCompleted(current, empty, uncertainTest)) { return {removed: false, complete: current}; }
        if (current.volume.createdAt !== facts.volume.createdAt || !labelsMatch(current.volume.labels, facts.volume.labels)) {
            throw new Error("Database generation changed during recovery; preserving data.");
        }
        if (current.attachments?.status !== "ok" || current.attachments.containers.length) { throw new Error("Database still has an attached or unverified container; preserving data."); }
        const permitted = empty ? current.preExposure : (uncertainTest
            ? kind === "test" && current.modern && current.identity.role === "database-empty"
            : current.classified.mayRecreate);
        if (!permitted) {
            throw new Error(`Database is not a confirmed inactive unfinished generation: ${current.classified.reason}`);
        }
        requireLease(paths, issue, lease);
        assertNotAborted();
        await docker.removeVolume(current.volume.name, {generation: current.volume, attempt: facts.attempt});
        await stopAttemptProcesses(facts.attempt);
        const absent = await docker.inspectVolume(current.volume.name);
        if (absent?.status !== "absent") { throw new Error(`Cannot confirm removal of database ${current.volume.name}; checkpoint was kept.`); }
        await clearDatabaseCheckpoint(paths, issue, kind);
        return {removed: true};
    }

    async function quiesceAbsentDatabase(paths, issue, kind, owner, lease) {
        requireLease(paths, issue, lease); assertNotAborted();
        const {name: volume} = await bindingFor(paths, issue, kind);
        const identity = {issue, kind, volume, project: projectName(issue, kind)};
        const clients = await discoverAttemptProcesses(owner, identity);
        if (clients.some(item => item.ambiguous)) { throw new Error("A foreign or unidentified database request is still active; refusing name reuse."); }
        // A journal alone is not authority to signal a PID or reuse a Docker name.
        // Candidate attempts come from current client facts and inspected task labels.
        const ids = new Set([
            ...clients.map(item => item.attemptId),
            ...await docker.databaseTaskAttempts(owner, issue, kind),
        ]);
        for (const id of ids) {
            const attempt = {id, installationId: owner, identity};
            await stopAttemptProcesses(attempt); await stopAttemptContainers(attempt);
            if ((await attemptProcesses(attempt)).length) { throw new Error("Database name still has an active attempt."); }
        }
        const [remaining, tasks, attached] = await Promise.all([
            discoverAttemptProcesses(owner, identity), docker.databaseTaskAttempts(owner, issue, kind), docker.volumeAttachments(volume),
        ]);
        if (remaining.length || tasks.length || attached?.status !== "ok" || attached.containers.length) {
            throw new Error("Database name still has active or unverified resources; refusing name reuse.");
        }
    }

    // This helper never acquires the issue lock: both startup and reset-db use their lease.
    async function reconcileDatabaseLocked(paths, worktree, issue, kind, {lease, image, templateKey = null, afterAbsence = false} = {}) {
        requireLease(paths, issue, lease);
        const facts = await databaseFacts(paths, issue, kind, image);
        if (facts.absent) { return reconcileAbsent(paths, worktree, issue, kind, {lease, image, templateKey, afterAbsence}, facts.owner); }
        // TEST has no DEV data guarantee, but identity and inactivity are still required.
        const uncertainTest = kind === "test" && facts.modern && facts.identity.role === "database-empty"
            && !facts.marker && facts.previous?.initializationSteps === undefined && facts.previous?.stage !== "ready" && !recordedExposure(facts);
        if (!uncertainTest && (facts.marker || completeCheckpoint(facts)
            || facts.modern && facts.identity.role === "database-empty")) {
            await assertUsableAttachments(issue, kind, facts);
            // Never infer an empty-cluster reset merely from missing markers or rejected credentials.
            const state = await saveDescription(paths, worktree, issue, kind, facts, image, templateKey);
            return {exists: true, state, protected: Boolean(facts.marker || completeCheckpoint(facts))};
        }
        if (!uncertainTest && !["owned-incomplete", "active"].includes(facts.classified.status)) {
            throw new Error(`Database ${facts.volume.name} is ambiguous: ${facts.classified.reason} Preserving data.`);
        }
        const result = await removeGenerationLocked(paths, issue, kind, facts, {lease, image, uncertainTest});
        if (result.complete) {
            return {exists: true, state: await saveDescription(paths, worktree, issue, kind, result.complete, image, templateKey), protected: true};
        }
        return {exists: false, state: null, removed: true};
    }

    async function recoverFailedEmptyLocked(paths, issue, kind, {lease, image} = {}) {
        requireLease(paths, issue, lease);
        const facts = await databaseFacts(paths, issue, kind, image);
        if (!recoverableEmpty(facts)) { return null; }
        // A timeout or rejected password is not proof of a failed cluster. Require an
        // exited DB container of this exact attempt, not merely `compose up` failure.
        if (facts.attachments?.status !== "ok" || !facts.attachments.containers.length) { return null; }
        if (!failedEmptyContainers(facts, issue, kind)) { return null; }
        const template = {key: facts.previous?.templateKey ?? facts.record?.templateKey, image: facts.previous?.databaseImage ?? facts.record?.databaseImage ?? image};
        if (!template.key || !template.image) { throw new Error("Cannot reconstruct the first initialization intent; preserving data."); }
        const result = await removeGenerationLocked(paths, issue, kind, facts, {lease, image, empty: true});
        return result.removed ? template : null;
    }

    function hasPreExposureEvidence({modern, record, owner, identity, kind, issue, name, matching, volume}) {
        return Boolean(modern && record?.installationId === owner && record?.identity?.attemptId === identity.attemptId
            && record.identity.role === identity.role && record.identity.kind === kind && Number(record.identity.issue) === Number(issue) && record.volume === name
            && record.creationConfirmed === true && record.applicationExposed === false && matching?.applicationExposed !== true
            && markerMatches({version: 1, generation: record.generation}, volume));
    }

    function descriptionState(facts, image, templateKey) {
        const {volume, identity, previous, marker, preExposure} = facts;
        // Describing a resource does not establish application-step execution.
        const state = {
            ...previous, stage: previous?.stage === "ready" ? "ready" : "credentials-pending",
            origin: identity ? (identity.role === "database-empty" ? "empty" : "template") : (previous?.origin ?? "legacy"),
            templateKey: previous?.templateKey ?? facts.record?.templateKey ?? templateKey ?? null,
            ...(identity ? {identity, generation: volume, databaseImage: previous?.databaseImage ?? facts.record?.databaseImage ?? image,
                applicationExposed: Boolean(marker) || !preExposure} : {legacyVolume: {name: volume.name, createdAt: volume.createdAt, installationId: facts.attempt.installationId}}),
        };
        return state;
    }

    function generationCompleted(current, empty, uncertainTest) {
        return current.marker || current.previous?.stage === "ready" || recordedExposure(current)
            || !empty && !uncertainTest && completeCheckpoint(current);
    }

    async function reconcileAbsent(paths, worktree, issue, kind, {lease, image, templateKey, afterAbsence}, owner) {
        await quiesceAbsentDatabase(paths, issue, kind, owner, lease);
        const {name} = await bindingFor(paths, issue, kind);
        const current = await docker.inspectVolume(name);
        if (current?.status === "present") {
            if (afterAbsence) { throw new Error("Database generation is still changing; preserving it."); }
            return reconcileDatabaseLocked(paths, worktree, issue, kind, {lease, image, templateKey, afterAbsence: true});
        }
        if (current?.status !== "absent") { throw new Error("Cannot confirm database absence after stopping old requests."); }
        return {exists: false, state: null};
    }

    function failedEmptyContainers(facts, issue, kind) {
        const labels = resourceLabels({...facts.identity, role: "database-task"});
        return facts.attachments.containers.every(container => labelsMatch(container.Config?.Labels, labels)
            && container.Config.Labels["com.docker.compose.service"] === databaseDeclaration(configuration, kind).service
            && container.Config.Labels["com.docker.compose.project"] === projectName(issue, kind)
            && container.State?.Running === false && container.State.ExitCode > 0);
    }

    async function exposeDatabase(paths, issue, kind, volume, state) {
        if (kind === "dev" && state?.generation) {
            // Both template copies and first empty-cluster initialization must have a
            // durable generation marker before services may expose this database.
            await docker.publishCompletion(state.generation, state.databaseImage);
        }
        if (state?.identity && state.generation) {
            const record = findEnvironment(readRegistry(paths), issue)?.attempts?.[state.identity.attemptId];
            await checkpointAttempt(paths, issue, {...record, id: state.identity.attemptId, installationId: state.identity.installationId,
                operation: record?.operation ?? "reconciled-database", volume, identity: state.identity,
                generation: completionMarker(state.generation).generation, applicationExposed: true,
                creationConfirmed: record?.creationConfirmed === true});
        }
    }

    async function modernDatabaseFacts(volume, owner, issue, kind, previous, environment, image) {
        const name = volume.name;
        const generation = completionMarker(volume).generation;
        const identity = {installationId: owner, attemptId: generation.attemptId, role: generation.role, issue, kind};
        if (!["database-copy", "database-empty"].includes(identity.role) || !labelsMatch(volume.labels, resourceLabels(identity))) {
            throw new Error(`Database ${name} is not owned by this installation and environment kind.`);
        }
        const matching = previous?.identity?.attemptId === identity.attemptId ? previous : null;
        if (matching?.generation && !markerMatches(completionMarker(matching.generation), volume)) {
            throw new Error(`Database checkpoint generation conflicts with ${name}; preserving data.`);
        }
        const record = environment?.attempts?.[identity.attemptId];
        if (record && (record.id !== identity.attemptId || record.installationId !== owner
            || record.generation && !markerMatches({version: 1, generation: record.generation}, volume))) {
            throw new Error(`Attempt journal generation conflicts with ${name}; preserving data.`);
        }
        const marker = await databaseCompletion(volume, matching, record, image);
        return {identity, marker, record, matching};
    }
    function legacyDatabaseFacts(volume, owner, previous, environment) {
        const name = volume.name;
        if (previous?.identity) { throw new Error("Database protocol identity conflicts with its checkpoint; preserving data."); }
        const journal = previous?.legacyVolume;
        if (previous?.copied !== undefined && (typeof previous.copied !== "boolean"
            || previous.copied && previous.origin === "empty" || !previous.copied && previous.origin === "template")) {
            throw new Error("Conflicting legacy database copy evidence; preserving data.");
        }
        if ((journal !== undefined || previous?.initializationSteps !== undefined) && (journal?.name !== name || journal.createdAt !== volume.createdAt || journal.installationId !== owner)) {
            throw new Error("Legacy database generation changed; preserving data.");
        }
        const record = Object.values(environment?.attempts ?? {}).find(item => item.installationId === owner
            && item.legacyCreation?.name === name && item.legacyCreation?.createdAt === volume.createdAt);
        return {identity: null, marker: null, record, matching: previous};
    }


    async function databaseCompletion(volume, matching, record, image) {
        const name = volume.name;
        const markerImage = matching?.databaseImage ?? record?.databaseImage ?? image;
        if (typeof markerImage !== "string" || !markerImage) { throw new Error("Cannot determine the completion inspection image; preserving database data."); }
        const completion = await docker.readCompletion(volume, markerImage);
        if (completion?.status !== "ok") { throw new Error(`Cannot inspect database completion for ${name}: ${completion?.reason}`); }
        const marker = completion.marker;
        if (marker && !markerMatches(marker, volume)) { throw new Error(`Completion marker belongs to another database generation: ${name}.`); }
        if (!marker && record?.applicationExposed === true && !record.generation) { throw new Error("Unbound application exposure evidence; preserving database data."); }
        return marker;
    }

    function recoverableEmpty(facts) {
        return !(facts.absent || facts.marker || facts.identity?.role !== "database-empty" || !facts.preExposure || facts.previous?.stage === "ready");
    }

    async function ensureDatabaseCredentials(paths, worktree, issue, kind, edgeEnabled, image) {
        requireLease(paths, issue, heldLock(issueLock(paths, issue)));
        const facts = await databaseFacts(paths, issue, kind, await docker.databaseImage(worktree, kind, issue, edgeEnabled));
        if (facts.absent) { throw new Error("Cannot verify ownership of the database volume."); }
        const {volume, identity, previous: state} = facts;
        assertCopyComplete(state, volume.name, issue);
        if (identity && !state?.generation) { throw new Error("Missing PostgreSQL generation checkpoint."); }
        if (state?.stage === "ready") {
            await checkpointDatabase(paths, issue, kind, {...state, stage: "credentials-pending"});
        }
        const origin = identity ? (identity.role === "database-empty" ? "empty" : "template") : (state?.origin ?? "legacy");
        const allowRecovery = identity ? identity.role === "database-copy" && Boolean(facts.marker || state?.stage === "ready")
            : (origin === "legacy" || origin === "template") && Boolean(completeCheckpoint(facts));
        const verifyMount = async () => {
            const current = await docker.inspectResource("volume", volume.name);
            if (!current || current.created !== volume.createdAt
                || !labelsMatch(current.labels, volume.labels) || !labelsMatch(volume.labels, current.labels)) {
                throw new Error("PostgreSQL volume generation changed; data preserved.");
            }
            const records = readRegistry(paths);
            await dependencies.teardown.assertCurrentResource(current, issue, records.installationId, findEnvironment(records, issue));
            return docker.databaseEndpoint(worktree, issue, kind, edgeEnabled, volume.name, image);
        };
        const outcome = await verifyCredentials(dependencies, configuration, {kind, identity, allowRecovery, verifyMount, worktree});
        await exposeDatabase(paths, issue, kind, volume.name, state);
        await checkpointDatabase(paths, issue, kind, {
            ...state, stage: "ready", origin, templateKey: state?.templateKey ?? null, applicationExposed: true,
        });
        return outcome;
    }

    return {databaseState, reconcileDatabaseLocked, recoverFailedEmptyLocked, ensureDatabaseCredentials};
}
