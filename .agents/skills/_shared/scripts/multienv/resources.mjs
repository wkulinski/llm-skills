

export function createResources(dependencies, configuration) {


    // Resource facts are independent: ownership never implies completeness or inactivity.
    const RESOURCE_PROTOCOL = "1";
    const CONTROL_DIRECTORY = configuration.marker;
    const COMPLETION_FILE = `${CONTROL_DIRECTORY}/complete.json`;

    const prefix = configuration.labelPrefix;
    const fields = {installationId: "installation", attemptId: "attempt", role: "role", kind: "kind"};
    const roles = ["database-copy", "database-empty", "template", "environment", "copy-task", "database-task", "template-task"];

    function resourceLabels(identity) {
        if (!identity?.installationId || !identity.attemptId || !roles.includes(identity.role) || !["dev", "test"].includes(identity.kind)
            || [identity.installationId, identity.attemptId].some(value => typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value))) {
            throw new Error("A resource requires installation, attempt, role and kind.");
        }
        if ((!identity.issue) === (!identity.templateKey)) {
            throw new Error("A resource requires exactly one issue or template key.");
        }
        if (identity.issue && (!Number.isSafeInteger(Number(identity.issue)) || Number(identity.issue) < 1)
            || identity.templateKey && !/^[a-f0-9]{64}$/.test(identity.templateKey)) {
            throw new Error("Invalid resource subject.");
        }
        return {
            [`${prefix}protocol`]: RESOURCE_PROTOCOL,
            ...Object.fromEntries(Object.entries(fields).map(([field, label]) => [`${prefix}${label}`, String(identity[field])])),
            ...(identity.issue ? {[`${prefix}issue`]: String(identity.issue)} : {[`${prefix}template`]: identity.templateKey}),
        };
    }

    function volumeGeneration(volume) {
        const labels = volume.labels ?? {};
        return {
            name: volume.name, createdAt: volume.createdAt,
            protocol: labels[`${prefix}protocol`],
            ...Object.fromEntries(Object.entries(fields).map(([field, label]) => [field, labels[`${prefix}${label}`]])),
            ...(labels[`${prefix}issue`] ? {issue: labels[`${prefix}issue`]} : {templateKey: labels[`${prefix}template`]}),
        };
    }

    function completionMarker(volume) {
        const generation = volumeGeneration(volume);
        resourceLabels(generation);
        if (generation.protocol !== RESOURCE_PROTOCOL || !generation.name || !generation.createdAt || Number.isNaN(Date.parse(generation.createdAt))
            || volume.labels[`${configuration.labelPrefix}issue`] && volume.labels[`${configuration.labelPrefix}template`]) {
            throw new Error("Completion requires an inspected resource generation.");
        }
        return {version: 1, generation};
    }

    function markerMatches(marker, volume) {
        if (marker?.version !== 1) { return false; }
        const generation = volumeGeneration(volume);
        return Object.keys(generation).every(key => marker.generation?.[key] === generation[key])
            && Object.keys(marker.generation ?? {}).length === Object.keys(generation).length;
    }

    function labelsMatch(labels, expected) {
        return Object.entries(expected).every(([key, value]) => labels?.[key] === String(value));
    }

    function hasResourceIdentity(labels) {
        return ["protocol", ...Object.values(fields)].some(label => Object.hasOwn(labels ?? {}, `${prefix}${label}`));
    }

    function classifyResource({inspection, expected, installationId = expected?.[`${configuration.labelPrefix}installation`], marker = null, attachments, attemptActive, legacyEvidence = null, checkpoint = null, intent = null}) {
        const result = (status, reason, extra = {}) => ({status, reason, mayRecreate: false, ...extra});
        if (inspection?.status === "absent") { return result("absent", "Confirmed absent."); }
        if (inspection?.status !== "present") { return result("inspection-error", inspection?.reason ?? "Resource inspection failed."); }
        const volume = inspection.volume;
        const labels = volume.labels ?? {};
        const modern = hasResourceIdentity(labels);
        const ownership = modern
            ? modernOwnership(volume, labels, expected, installationId, result)
            : legacyOwnership(volume, labels, expected, installationId, legacyEvidence, result);
        if (ownership) { return ownership; }
        const generation = modern ? volumeGeneration(volume) : void 0;
        if (modern && marker !== null) { return classifyCompletion(marker, volume, generation, result); }
        const activity = classifyActivity(attachments, attemptActive, generation, result);
        if (activity) { return activity; }
        return classifyInactive({generation, intent, checkpoint, modern}, result);
    }

    function modernOwnership(volume, labels, expected, installationId, result) {
        const generation = volumeGeneration(volume);
        try { completionMarker(volume); } catch { return result("ambiguous", "Incomplete or contradictory resource identity."); }
        if (!installationId || generation.installationId !== installationId || !expected?.[`${configuration.labelPrefix}role`]
            || !expected[`${configuration.labelPrefix}kind`] || !(expected[`${configuration.labelPrefix}issue`] || expected[`${configuration.labelPrefix}template`])
            || generation.protocol !== RESOURCE_PROTOCOL || !generation.createdAt || !labelsMatch(labels, expected)) {
            return result("ambiguous", "Resource identity conflicts with the expected owner or role.");
        }
        return null;
    }

    function legacyOwnership(volume, labels, expected, installationId, legacyEvidence, result) {
        if (!expected || !Object.keys(expected).length || !labelsMatch(labels, expected)) { return result("ambiguous", "Legacy resource labels conflict."); }
        // An old name/checkpoint alone does not establish this particular generation.
        if (!installationId || legacyEvidence?.installationId !== installationId || !legacyEvidence.attemptId || legacyEvidence.name !== volume.name
            || legacyEvidence.createdAt !== volume.createdAt || !volume.createdAt || legacyEvidence.creationConfirmed !== true) {
            return result("ambiguous", "No local creation evidence for this legacy generation.", {preserveData: true});
        }
        return null;
    }

    function classifyInactive({generation, intent, checkpoint, modern}, result) {
        if (generation?.role === "database-empty" && !(intent?.attemptId === generation.attemptId && intent.applicationExposed === false)) {
            return result("ambiguous", "No proof that this initial cluster was never exposed to the application.");
        }
        if ((checkpoint && ["ready", "credentials-pending"].includes(checkpoint.stage)) || checkpoint?.copied === false) {
            return result(modern ? "ambiguous" : "owned-complete", "Existing database state is protected; absence of a marker is not permission to reset.", {generation, preserveData: true});
        }
        if (!modern && checkpoint?.stage !== "copying") {
            return result("ambiguous", "Legacy completeness is unknown.", {preserveData: true});
        }
        if (modern && !["database-copy", "database-empty", "template"].includes(generation.role)) {
            return result("ambiguous", "This resource role does not prove an unfinished database or template.");
        }
        return result("owned-incomplete", "Owned inactive unfinished generation.", {generation, mayRecreate: true});
    }

    function classifyActivity(attachments, attemptActive, generation, result) {
        if (attachments?.status !== "ok" || typeof attemptActive !== "boolean") {
            return result("inspection-error", "Inactivity has not been established.");
        }
        if (attachments.containers.length || attemptActive) {
            return result("active", "Attached containers or attempt processes remain.", {generation});
        }
        return null;
    }

    function classifyCompletion(marker, volume, generation, result) {
        if (!markerMatches(marker, volume)) { return result("ambiguous", "Completion marker belongs to another generation."); }
        return result("owned-complete", "Generation completion takes precedence over checkpoints.", {generation});
    }

    return {RESOURCE_PROTOCOL, CONTROL_DIRECTORY, COMPLETION_FILE, resourceLabels, volumeGeneration, completionMarker, markerMatches, labelsMatch, hasResourceIdentity, classifyResource};
}
