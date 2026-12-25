import {readdir, lstat, readlink, open} from "node:fs/promises";

import {constants, existsSync} from "node:fs";

import {createHash} from "node:crypto";

import path from "node:path";
import {assertVolumePurposes, databaseBinding, databaseDeclaration, databaseMountMatches} from "./postgresql.mjs";


export function privateComposeVolumes(configuration, model, issue, kind, description = kind) {
    const required = configuration.stack.volumes[kind];
    const allowed = new Set([...required, ...configuration.stack.optionalVolumes[kind]]);
    const project = configuration.projectName(issue, kind);
    const volumes = new Map();
    for (const [name, volume] of Object.entries(model.volumes ?? {})) {
        if (volume.external) {
            if (allowed.has(name) || configuration.version !== 2 && !configuration.stack.sharedVolumes.includes(volume.name)) {
                throw new Error(`${description} Compose volume "${name}" is not approved shared storage.`);
            }
            continue;
        }
        if (configuration.version !== 2 && !allowed.has(name) || volume.name !== `${project}_${name}` || configuration.stack.sharedVolumes.includes(volume.name)) {
            throw new Error(`${description} Compose volume "${name}" must be declared as private project storage.`);
        }
        volumes.set(name, volume);
    }
    for (const name of required) {
        if (!volumes.has(name)) { throw new Error(`${description} Compose model is missing private volume "${name}".`); }
    }
    return volumes;
}

// Ownership checks and teardown must still work for existing resources.
export function privateVolumesForActivation(configuration, model, issue, kind, description = kind) {
    const volumes = privateComposeVolumes(configuration, model, issue, kind, description);
    for (const [name, volume] of volumes) {
        if ((volume.driver && volume.driver !== "local") || Object.keys(volume.driver_opts ?? {}).length) {
            throw new Error(`${description} private volume "${name}" requires the local driver without driver_opts.`);
        }
    }
    return volumes;
}

export function privateComposeNetworks(configuration, model, issue, kind, description = kind) {
    const networks = new Map(), project = configuration.projectName(issue, kind);
    for (const [name, network] of Object.entries(model.networks ?? {})) {
        if (network.external) { continue; }
        if (network.name !== `${project}_${name}`) { throw new Error(`${description} Compose network "${name}" must use its private project name.`); }
        networks.set(name, network);
    }
    if (!networks.has("default")) { throw new Error(`${description} Compose model requires a private default network.`); }
    return networks;
}

// This registry projection contains resource names and PostgreSQL mounts only;
// interpolated environment values and credentials never leave the worktree.
export function recordedResourceModel(configuration, environment, issue, kind) {
    const saved = environment?.privateResources?.[kind], identity = environment?.runtimeResources?.[kind];
    if (saved?.version !== 1 || saved.project !== configuration.projectName(issue, kind) || !identity
        || !["installationId", "attemptId", "role", "issue", "kind"].every(field => saved.identity?.[field] === identity[field])
        || Number(identity.issue) !== Number(issue) || identity.kind !== kind || identity.role !== "environment"
        || !identity.installationId || !identity.attemptId || !saved.model?.services) {
        throw new Error(`Missing or conflicting recorded private resource model for ${kind}; restore the worktree to verify ownership.`);
    }
    return saved.model;
}

export function createTeardown(dependencies, configuration) {
    const {exec} = dependencies.exec;
    const {hasResourceIdentity, resourceLabels, labelsMatch, completionMarker} = dependencies.resources;
    const {projectName} = dependencies.naming;
    const {assertLocksHeld, assertNotAborted} = dependencies.signals;
    const {compose, composeModel, validateEnvironmentIdentity, readEnvironmentIdentity, readDatabaseGeneration, inspectResource} = dependencies.docker;
    const {phase} = dependencies.progress;
    const {managementPaths} = dependencies.git;
    const {readRegistry, findEnvironment} = dependencies.registry;


    const TYPES = ["container", "volume", "network"];
    function resourceGeneration(item) {
        return {type: item.type, id: item.id, created: item.created, labels: Object.fromEntries(Object.entries(item.labels).sort(([a], [b]) => a.localeCompare(b)))};
    }
    const key = item => `${item.type}:${item.id}`;
    const sameGeneration = (a, b) => JSON.stringify(resourceGeneration(a)) === JSON.stringify(resourceGeneration(b));

    function assertOwnedResource(item, issue, installationId, environment, selectedModel = null) {
        const labels = item.labels;
        const kind = labels[`${configuration.labelPrefix}kind`] ?? (configuration.version === 2
            ? ["dev", "test"].find(value => labels["com.docker.compose.project"] === projectName(issue, value)) : undefined);
        if (labels[`${configuration.labelPrefix}template`] || labels[`${configuration.labelPrefix}issue`] !== String(issue)) { throw new Error(`Unconfirmed ownership of ${key(item)}.`); }
        const project = labels["com.docker.compose.project"];
        if ((item.type === "network" || labels[`${configuration.labelPrefix}role`] === "environment") && !project) { throw new Error(`Missing private project for ${key(item)}.`); }
        if (configuration.version !== 2 && item.type === "network" && item.value.Name !== `${project}_default`) { throw new Error(`Network ${item.id} is outside private issue storage.`); }
        if (project && !["dev", "test"].some(value => project === projectName(issue, value))) { throw new Error(`Conflicting project for ${key(item)}.`); }
        assertResourceIdentity(item, issue, installationId, environment, project, kind);
        if (configuration.version === 2 && ["volume", "network"].includes(item.type)) {
            return assertModelResource(item, issue, kind, environment, selectedModel);
        } else if (item.type === "volume" && !["dev", "test"].some(value =>
            (!kind || value === kind) && [...configuration.stack.volumes[value], ...configuration.stack.optionalVolumes[value]]
                .some(name => item.id === `${projectName(issue, value)}_${name}`))) {
            throw new Error(`Volume ${item.id} is outside issue storage.`);
        }
    }

    async function assertModelResource(item, issue, kind, environment, selectedModel) {
        if (!environment?.worktree || !["dev", "test"].includes(kind)) { throw new Error(`Missing model context for ${key(item)}.`); }
        let model = selectedModel;
        if (!model) {
            model = await resourceModel(environment, issue, kind);
        }
        const definitions = Object.fromEntries(item.type === "volume" ? privateComposeVolumes(configuration, model, issue, kind) : privateComposeNetworks(configuration, model, issue, kind));
        const physical = item.type === "network" ? item.value.Name : item.id;
        if (!Object.entries(definitions).some(([name, value]) => !value.external && value.name === physical && value.name === `${projectName(issue, kind)}_${name}`)) {
            throw new Error(`Resource ${key(item)} is outside private issue storage.`);
        }
    }

    async function resourceModel(environment, issue, kind) {
        if (!environment?.worktree || !existsSync(environment.worktree)) { return recordedResourceModel(configuration, environment, issue, kind); }
        const paths = managementPaths(environment.worktree), edgeEnabled = dependencies.registry.readConfig(paths).tailscaleEnabled;
        return composeModel(environment.worktree, issue, kind, edgeEnabled, {profiles: ["*"]});
    }

    async function issueResources(issue) {
        const result = [];
        for (const type of TYPES) { result.push(...await resourcesOfType(issue, type)); }
        return result;
    }

    async function actOnResource(snapshot, operation, {issue, installationId, environment, log, cleanup = false, stopTimeout = "2"}) {
        if (!cleanup) { assertNotAborted(); }
        assertLocksHeld();
        let current = await inspectResource(snapshot.type, snapshot.id);
        if (!current) { return; }
        await assertCurrentResource(current, issue, installationId, environment);
        if (!sameGeneration(snapshot, current)) { throw new Error(`Generation changed: ${key(snapshot)}.`); }
        if (current.type === "volume") {
            const attached = await exec("docker", ["ps", "-aq", "--filter", `volume=${current.id}`], {cleanup: true});
            if (attached.stdout.trim()) { throw new Error(`Volume ${current.id} remains attached.`); }
        }
        if (current.type === "network" && Object.keys(current.value.Containers ?? {}).length) { throw new Error(`Network ${current.id} remains attached.`); }
        const args = operation === "stop" ? ["stop", "--time", stopTimeout, current.id]
            : current.type === "container" ? ["rm", current.id] : [current.type, "rm", current.id];
        if (operation === "stop" && !current.value.State?.Running) { return; }
        if (!cleanup) { assertNotAborted(); }
        assertLocksHeld();
        const effect = await exec("docker", args, {allowFailure: true, cleanup: true, log});
        current = await inspectResource(snapshot.type, snapshot.id);
        if (!current) { return; }
        if (!sameGeneration(snapshot, current)) { throw new Error(`Generation changed after ${operation}: ${key(snapshot)}.`); }
        if (operation === "stop" && !current.value.State?.Running) { return; }
        throw new Error(`${operation} failed for ${key(snapshot)}: ${effect.stderr.trim() || "resource remains present"}`);
    }

    // Include ignored user files, without following links into shared installations.
    // Known generated/cache directories are not user work. Plans are separately
    // compared and recovered before removing their source.
    async function directoryEvidence(root, excluded = [], scan = "directory-scan") {
        const counters = {visitedEntries: 0, hashedFiles: 0, omittedDirectories: []};
        return phase(scan, () => scanDirectory(root, excluded, counters), {resource: root}, counters);
    }

    async function scanDirectory(root, excluded, counters) {
        let info;
        try { info = await lstat(root); } catch (error) { if (error.code === "ENOENT") { return null; } throw error; }
        if (!info.isDirectory() || info.isSymbolicLink()) { throw new Error("Worktree is not a regular directory."); }
        const files = {}, pending = new Set();
        let failure;
        const cacheDirectories = [".serena/cache"];
        const omitted = [".git", "var/agent", ...configuration.workspace.generatedDirectories, ...excluded];
        const hashFile = async (filename, mode) => {
        // A file replaced by a symlink after discovery must fail, not read its target.
            const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                const buffer = Buffer.allocUnsafe(64 * 1024), hash = createHash("sha256");
                let result = await handle.read(buffer, 0, buffer.length, null);
                while (result.bytesRead) {
                    hash.update(buffer.subarray(0, result.bytesRead));
                    result = await handle.read(buffer, 0, buffer.length, null);
                }
                return `${mode & 0o777}:${hash.digest("hex")}`;
            } finally { await handle.close(); }
        };
        const visit = async (name, relative) => {
            if (failure) { throw failure; }
            const entry = relative ? `${relative}/${name}` : name;
            if (omitted.some(value => entry === value || entry.startsWith(`${value}/`))) { counters.omittedDirectories.push(entry); return; }
            const filename = path.join(root, entry), stat = await lstat(filename);
            if (stat.isDirectory() && cacheDirectories.includes(entry)) { counters.omittedDirectories.push(entry); return; }
            counters.visitedEntries++;
            if (stat.isDirectory()) {
                if (![...omitted, ...cacheDirectories].some(value => value.startsWith(`${entry}/`))) { files[entry] = "directory"; }
                await walk(filename, entry);
            }
            else if (stat.isSymbolicLink()) { files[entry] = `link:${await readlink(filename)}`; }
            else if (stat.isFile()) {
                // Reserve discovery order; completion order cannot reorder evidence.
                files[entry] = null;
                const task = hashFile(filename, stat.mode).then(value => {
                    files[entry] = value; counters.hashedFiles++;
                }, error => { failure ??= error; }).finally(() => pending.delete(task));
                pending.add(task);
                if (pending.size === 4) { await Promise.race(pending); }
            }
            else { throw new Error(`Unrecognized worktree entry ${entry}.`); }
        };
        const walk = async (directory, relative = "") => {
            for (const name of (await readdir(directory)).sort()) {
                await visit(name, relative);
            }
        };
        try { await walk(root); } catch (error) { failure ??= error; }
        // Drain every reader before returning or reporting an error to removal.
        await Promise.all(pending);
        if (failure) { throw failure; }
        return {device: info.dev, inode: info.ino, files};
    }

    function withinApprovedDirectory(approved, current) {
        return !current || approved && (!current.branch || current.branch === approved.branch) && (!current.head || current.head === approved.head) && approved.device === current.device && approved.inode === current.inode
            && (!current.index || current.index === approved.index)
            && Object.entries(current.files).every(([name, hash]) => approved.files[name] === hash);
    }

    function assertResourceIdentity(item, issue, installationId, environment, project, kind) {
        const labels = item.labels;
        if (hasResourceIdentity(labels)) {
            const roles = item.type === "container" ? ["environment", "database-task", "copy-task"]
                : item.type === "volume" ? ["environment", "database-copy", "database-empty"] : ["environment"];
            if (!roles.includes(labels[`${configuration.labelPrefix}role`]) || !["dev", "test"].includes(kind)
                || project && project !== projectName(issue, kind)
                || !labelsMatch(labels, resourceLabels({installationId, issue, kind, attemptId: labels[`${configuration.labelPrefix}attempt`], role: labels[`${configuration.labelPrefix}role`]}))) {
                throw new Error(`Foreign or contradictory identity of ${key(item)}.`);
            }
            if (item.type === "volume") { assertVolumeGeneration(item, kind, environment); }
        } else {
        // Legacy labels/names alone never grant ownership to another clone.
            const evidence = environment?.legacyResources?.find(value => value.type === item.type && value.id === item.id);
            if (!evidence || evidence.installationId !== installationId || !sameGeneration(evidence, item)) {
                throw new Error(`Legacy ${key(item)} lacks local generation evidence.`);
            }
        }
    }

    async function assertCurrentResource(item, issue, installationId, environment, selectedModel = null) {
        await assertOwnedResource(item, issue, installationId, environment, selectedModel);
        if (!hasResourceIdentity(item.labels) || item.type === "volume") { return; }
        const kind = item.labels[`${configuration.labelPrefix}kind`];
        if (item.type === "container") { await assertCurrentGeneration(item, issue, installationId, environment, kind, selectedModel); }
        else {
            const identity = environment?.runtimeResources?.[kind];
            if (!identity || !labelsMatch(item.labels, resourceLabels(identity))) {
                throw new Error(`Current generation proof mismatch for ${key(item)}.`);
            }
        }
    }

    async function listCandidates(ids, args, filter, kind) {
        const listed = await exec("docker", [...args, "--filter", filter], {cleanup: true, allowFailure: true});
        if (listed.code !== 0) { throw new Error("Resource listing failed."); }
        for (const id of listed.stdout.split(/\s+/).filter(Boolean)) {
            if (!ids.has(id)) { ids.set(id, new Set()); }
            if (kind) { ids.get(id).add(kind); }
        }
    }

    async function resourceCandidates(issue, type) {
        const ids = new Map(), inspectionErrors = [];
        for (const kind of [null, "dev", "test"]) {
            const filter = kind ? `label=com.docker.compose.project=${projectName(issue, kind)}` : `label=${configuration.labelPrefix}issue=${issue}`;
            const args = type === "container" ? ["ps", "-aq"] : [type, "ls", "-q"];
            try {
                await listCandidates(ids, args, filter, kind);
            } catch {
                inspectionErrors.push({kind, stage: `${type}-list`, reason: "Resource listing failed."});
            }
        }
        return {ids, inspectionErrors};
    }

    async function resourcesOfType(issue, type) {
        const result = [], {ids, inspectionErrors} = await resourceCandidates(issue, type);
        if (inspectionErrors.length) { throw new Error(`Cannot list ${type} candidates: ${JSON.stringify(inspectionErrors)}`); }
        for (const id of ids.keys()) {
            const item = await inspectResource(type, id);
            if (item) { result.push(item); }
        }
        return result;
    }

    async function collectContainer(containers, id) {
        const item = await inspectResource("container", id);
        if (item) { containers.push(item); }
    }

    async function inspectIssueContainers(issue) {
        const {ids, inspectionErrors} = await resourceCandidates(issue, "container");
        const containers = [];
        for (const [id, kinds] of ids) {
            try {
                await collectContainer(containers, id);
            } catch {
                inspectionErrors.push({id, kind: kinds.size === 1 ? [...kinds][0] : null, stage: "container-inspect", reason: "Container inspection failed."});
            }
        }
        return {containers, inspectionErrors};
    }

    function databaseGeneration(environment, issue, kind, subject) {
        const overlay = environment?.worktree ? readDatabaseGeneration(environment.worktree, issue, kind) : null;
        const recorded = environment?.databases?.[kind]?.generation;
        const checkpoint = recorded && hasResourceIdentity(recorded.labels) ? completionMarker(recorded).generation : null;
        if (overlay && checkpoint && Object.entries(checkpoint).some(([field, value]) => overlay[field] !== value)) {
            throw new Error(`Conflicting database generation proof for ${subject}.`);
        }
        return overlay ?? checkpoint;
    }

    async function assertTestDatabaseGeneration(item, issue, installationId, environment, role, kind = "test", selectedModel = null) {
        const generation = databaseGeneration(environment, issue, kind, `container:${item.id}`);
        if (!generation) { throw new Error(`Missing database generation proof for container:${item.id}.`); }
        const binding = configuration.version === 2
            ? databaseBinding(configuration, selectedModel ?? await resourceModel(environment, issue, kind), issue, kind)
            : databaseDeclaration(configuration, kind);
        if (role !== "database-task" || binding.name && binding.name !== generation.name || !databaseMountMatches(configuration, item.value.Mounts, kind, generation.name, binding)) {
            throw new Error(`Database container generation proof mismatch for container:${item.id}.`);
        }
        const volume = await inspectResource("volume", generation.name);
        if (!volume || volume.created !== generation.createdAt || !labelsMatch(volume.labels, resourceLabels(generation))) {
            throw new Error(`Database generation changed for container:${item.id}.`);
        }
        await assertOwnedResource(volume, issue, installationId, environment, selectedModel);
        return generation;
    }

    async function assertLegacyDatabaseMount(item, issue, installationId, environment, kind, selectedModel = null) {
        const binding = configuration.version === 2
            ? databaseBinding(configuration, selectedModel ?? await resourceModel(environment, issue, kind), issue, kind)
            : databaseDeclaration(configuration, kind);
        const {volumeKey} = binding;
        const project = projectName(issue, kind), name = `${project}_${volumeKey}`;
        const overlay = environment?.worktree ? readDatabaseGeneration(environment.worktree, issue, kind) : null;
        if (overlay || hasResourceIdentity(environment?.databases?.[kind]?.generation?.labels)
            || !databaseMountMatches(configuration, item.value.Mounts, kind, name, binding)) {
            throw new Error(`Legacy database container mount proof mismatch for container:${item.id}.`);
        }
        const volume = await inspectResource("volume", name);
        if (!volume || hasResourceIdentity(volume.labels) || !labelsMatch(volume.labels, {
            "com.docker.compose.project": project, "com.docker.compose.volume": volumeKey,
        })) {
            throw new Error(`Missing legacy database generation proof for container:${item.id}.`);
        }
        await assertOwnedResource(volume, issue, installationId, environment, selectedModel);
    }

    async function assertCurrentGeneration(item, issue, installationId, environment, kind = "test", selectedModel = null) {
        const role = item.labels[`${configuration.labelPrefix}role`];
        const service = item.labels["com.docker.compose.service"];
        let identity;
        const cleanup = environment?.removal?.cleanup;
        if (item.type === "container" && cleanup && item.value.Name?.replace(/^\//, "") === cleanup.name
            && labelsMatch(item.labels, cleanup.labels)) {
            identity = {installationId, issue, kind, role, attemptId: environment.removal.id};
        } else if (role === "environment") {
            if (service === databaseDeclaration(configuration, kind).service) {
                await assertLegacyDatabaseMount(item, issue, installationId, environment, kind, selectedModel);
            }
            identity = environment?.runtimeResources?.[kind] ?? (environment?.worktree ? readEnvironmentIdentity(environment.worktree, issue, kind) : null);
        } else if (service === databaseDeclaration(configuration, kind).service) {
            const generation = await assertTestDatabaseGeneration(item, issue, installationId, environment, role, kind, selectedModel);
            identity = {...generation, role: "database-task"};
        } else {
            const attempt = environment?.attempts?.[item.labels[`${configuration.labelPrefix}attempt`]];
            identity = attempt?.identity;
            if (role === "copy-task") {
                if (!attempt?.volume || !item.value.Mounts.some(mount => mount.Type === "volume" && mount.Name === attempt.volume)) { throw new Error(`Copy task generation proof mismatch for container:${item.id}.`); }
                identity = identity ? {...identity, role: "copy-task"} : null;
            }
        }
        if (!identity || identity.installationId !== installationId || !labelsMatch(item.labels, resourceLabels(identity))) {
            throw new Error(`Current generation proof mismatch for container:${item.id}.`);
        }
    }

    // Compose can recreate stopped services and remove orphans. A project/name alone
    // is never permission to mutate any of those candidates.
    async function assertTestProjectOwned(issue, installationId, environment) {
        const snapshot = await inspectIssueContainers(issue);
        const errors = snapshot.inspectionErrors.filter(error => error.kind !== "dev");
        if (errors.length) { throw new Error(`Cannot confirm TEST candidates: ${JSON.stringify(errors)}`); }
        const project = projectName(issue, "test");
        const candidates = snapshot.containers.filter(item => item.labels["com.docker.compose.project"] === project
            || !item.labels["com.docker.compose.project"] && item.labels[`${configuration.labelPrefix}kind`] === "test" && item.labels[`${configuration.labelPrefix}role`] === "environment");
        for (const item of candidates) {
            await assertOwnedResource(item, issue, installationId, environment);
            if (hasResourceIdentity(item.labels)) { await assertCurrentGeneration(item, issue, installationId, environment); }
            const current = await inspectResource("container", item.id);
            if (!current) { continue; }
            await assertOwnedResource(current, issue, installationId, environment);
            if (!sameGeneration(item, current)) { throw new Error(`Generation changed: container:${item.id}.`); }
        }
        return candidates;
    }

    function assertVolumeGeneration(item, kind, environment) {
        const recorded = environment?.databases?.[kind]?.generation;
        const attempt = environment?.attempts?.[item.labels[`${configuration.labelPrefix}attempt`]];
        const imported = environment?.legacyResources?.find(value => value.type === "volume" && value.id === item.id);
        if (item.labels[`${configuration.labelPrefix}role`] === "environment" && !attempt && imported
            && imported.installationId === item.labels[`${configuration.labelPrefix}installation`] && sameGeneration(imported, item)) { return; }
        const expected = recorded?.name === item.id ? recorded.labels : attempt?.volume === item.id && attempt.identity ? resourceLabels(attempt.identity) : null;
        if (!expected || !labelsMatch(item.labels, expected) || recorded?.name === item.id && recorded.createdAt !== item.created
            || attempt?.generation && (attempt.generation.name !== item.id || attempt.generation.createdAt !== item.created)) {
            throw new Error(`Current generation proof mismatch for ${key(item)}.`);
        }
    }

    function execService(args) {
        const values = new Set(["--user", "-u", "--workdir", "-w", "--env", "-e", "--index"]);
        const flags = new Set(["-T", "--no-TTY", "-d", "--detach", "--privileged", "--interactive", "--tty"]);
        for (let index = args.indexOf("exec") + 1; index < args.length; index++) {
            const argument = args[index];
            if (values.has(argument)) { index++; continue; }
            if (flags.has(argument) || /^(--user|--workdir|--env|--index|--interactive|--tty)=/.test(argument)) { continue; }
            if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(argument)) { return argument; }
            throw new Error("Cannot determine Compose exec target.");
        }
        throw new Error("Missing Compose exec target.");
    }

    // Exec neither starts dependencies nor removes orphans. Its actual Docker target
    // is the selected existing container and the volumes already mounted by it.
    // A CI selection may address a running local container. Confirm the whole
    // set of mounts against one model, never a union of allowed volume names.
    function matchesVolumes(model, service, actual) {
        const mounts = model.services[service]?.volumes?.filter(mount => mount.type === "volume") ?? [];
        return mounts.length === actual.length && new Set(actual.map(mount => mount.Destination)).size === actual.length
            && actual.every(mount => mounts.filter(expected => expected.target === mount.Destination
                && model.volumes?.[expected.source]?.name === mount.Name && mount.RW === !expected.read_only).length === 1);
    }

    async function assertComposeExecOwned(worktree, issue, kind, edgeEnabled, args, policy, options = {}) {
        assertLocksHeld();
        const state = readRegistry(managementPaths(worktree)), environment = findEnvironment(state, issue);
        if (!state.installationId || !environment) { throw new Error("Compose requires a registered installation and environment."); }
        const service = execService(args);
        let model = configuration.version === 2 ? await composeModel(worktree, issue, kind, edgeEnabled, options) : null;
        if (model) {
            if (!Object.hasOwn(model.services, service)) { throw new Error("Missing selected Compose exec service."); }
            assertVolumePurposes(configuration, model, issue, kind, null, environment.privateResources?.[kind]?.model.volumes);
        }
        const selected = await compose(worktree, issue, kind, edgeEnabled, ["ps", "-q", service], {...options, allowFailure: true, cleanup: true});
        if (selected.code !== 0 || !/^[a-f0-9]{12,64}$/.test(selected.stdout)) { throw new Error(`Cannot confirm Compose exec target: ${service}.`); }
        const container = await inspectResource("container", selected.stdout);
        if (!container) { throw new Error("Compose exec target disappeared."); }
        await assertOwnedResource(container, issue, state.installationId, environment, model);
        if (container.labels["com.docker.compose.project"] !== projectName(issue, kind)
            || container.labels["com.docker.compose.service"] !== service) { throw new Error("Compose exec target identity mismatch."); }
        if (hasResourceIdentity(container.labels)) { await assertCurrentGeneration(container, issue, state.installationId, environment, kind, model); }
        const mounts = container.value.Mounts.filter(mount => mount.Type === "volume");
        if (model && !matchesVolumes(model, service, mounts)) {
            if (options.mode !== "ci") { throw new Error("Compose exec volume mismatch."); }
            const local = await validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, environment.runtimeResources?.[kind]);
            assertVolumePurposes(configuration, local, issue, kind, null, recordedResourceModel(configuration, environment, issue, kind).volumes);
            if (!matchesVolumes(local, service, mounts)) { throw new Error("Compose exec local volume mismatch."); }
            model = local;
        }
        let target = container.value;
        const targets = [container];
        const sharedVolumes = configuration.version === 2 ? Object.values(model.volumes ?? {})
            .filter(volume => volume.external).map(volume => volume.name) : policy.sharedVolumes;
        for (const name of new Set(mounts.map(mount => mount.Name))) {
            if (sharedVolumes.includes(name) && !model) { continue; }
            const volume = await inspectResource("volume", name);
            if (!volume) { throw new Error("Compose exec mount disappeared."); }
            if (sharedVolumes.includes(name)) {
                if (hasResourceIdentity(volume.labels) || volume.labels[configuration.labelPrefix + "issue"]
                    || volume.labels[configuration.labelPrefix + "template"]) { throw new Error("Unexpected private exec volume."); }
            } else {
                await assertOwnedResource(volume, issue, state.installationId, environment, model);
            }
            targets.push(volume);
        }
        for (const item of targets) {
            const current = await inspectResource(item.type, item.id);
            if (!current || !sameGeneration(item, current)) { throw new Error(`Generation changed: ${key(item)}.`); }
            if (item.type === "volume" && sharedVolumes.includes(item.id)) { continue; }
            if (model && item.type === "container" && !matchesVolumes(model, service, current.value.Mounts.filter(mount => mount.Type === "volume"))) {
                throw new Error("Compose exec mounts changed.");
            }
            await assertOwnedResource(current, issue, state.installationId, environment, model);
            if (item === container) { target = current.value; }
        }
        return target;
    }

    // Compose would create a missing private volume without generation evidence.
    // Public starts therefore require storage prepared by up or test-start.
    async function assertActivationVolumes(model, issue, kind, requirePrepared) {
        const volumes = privateVolumesForActivation(configuration, model, issue, kind);
        if (!requirePrepared) { return; }
        for (const [name, volume] of volumes) {
            if (!await inspectResource("volume", volume.name)) {
                throw new Error(`${kind.toUpperCase()} private volume "${name}" is not prepared. Run ${kind === "dev" ? "up" : "test-start"} ${issue} first.`);
            }
        }
    }

    // A pending TEST activation records new storage before CI exec. Never defer
    // proof for an existing volume, a renamed recorded volume or the database.
    async function localInventory(worktree, issue, kind, edgeEnabled, environment, beforeActivation) {
        const saved = recordedResourceModel(configuration, environment, issue, kind), identity = environment.runtimeResources[kind];
        const validateLocal = selection => validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, identity, null, {...selection, profiles: ["*"]});
        const local = beforeActivation
            ? await dependencies.docker.withVariantOverlay(worktree, issue, kind, edgeEnabled, {}, validateLocal, {refresh: true})
            : await validateLocal();
        assertVolumePurposes(configuration, local, issue, kind, null, saved.volumes);
        for (const [name, volume] of privateComposeVolumes(configuration, local, issue, kind)) {
            if (saved.volumes?.[name]?.name === volume.name) { continue; }
            if (beforeActivation && !Object.hasOwn(saved.volumes, name)
                && name !== databaseBinding(configuration, local, issue, kind).volumeKey
                && !await inspectResource("volume", volume.name)) { continue; }
            throw new Error("Unrecorded private Compose volume.");
        }
        return local;
    }

    function environmentForInspection(recorded, kind, preparingTest, pending) {
        return preparingTest && kind === "test" && pending
            ? {...recorded, privateResources: pending.privateResources, legacyResources: pending.legacyResources}
            : recorded;
    }

    // Inspect candidates broadly (issue + Compose project + concrete model names),
    // then authorize the actual project. A modern-label filter would hide legacy.
    async function assertComposeProjectOwned(worktree, issue, kind, edgeEnabled, policy, {starting = false, action, preparingTest = false, requirePrepared = false, onVerifiedModel, ...options} = {}, pending = null) {
        assertLocksHeld();
        const state = readRegistry(managementPaths(worktree)), recorded = findEnvironment(state, issue);
        const owner = state.installationId;
        if (!owner || !recorded) { throw new Error("Compose requires a registered installation and environment."); }
        const environment = environmentForInspection(recorded, kind, preparingTest, pending);
        const identity = environment.runtimeResources?.[kind];
        // A named service can use storage outside the active profiles. Widen
        // only the inspection, never the arguments passed to Compose for execution.
        const model = starting
            ? await validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, identity, null,
                configuration.version === 2 ? {...options, profiles: ["*"]} : options)
            : await composeModel(worktree, issue, kind, edgeEnabled, options);
        if (starting || action === "exec") {
            if (configuration.version === 2) {
                assertVolumePurposes(configuration, model, issue, kind, null, environment.privateResources?.[kind]?.model.volumes);
            }
            if (starting) { await assertActivationVolumes(model, issue, kind, requirePrepared); }
            else { privateComposeVolumes(configuration, model, issue, kind); }
        }
        let local;
        if ((action === "exec" || action === "config") && options.mode === "ci" && configuration.version === 2 && identity) {
            local = await localInventory(worktree, issue, kind, edgeEnabled, environment, preparingTest && kind === "test" && action === "exec");
        }
        const omitted = item => {
            if (item.type === "volume") { return !Object.values(model.volumes ?? {}).some(volume => volume.name === item.id); }
            return item.type === "network" && !Object.values(model.networks ?? {}).some(network => network.name === item.value.Name);
        };
        const proof = item => {
            if (!local) { return model; }
            if (omitted(item)) {
                if (item.type === "network") {
                    const saved = recordedResourceModel(configuration, environment, issue, kind);
                    if (!Object.values(saved.networks ?? {}).some(network => network.name === item.value.Name)) {
                        throw new Error("Unrecorded private Compose network.");
                    }
                }
                return local;
            }
            const service = item.labels["com.docker.compose.service"];
            if (item.type === "container" && !model.services[service]) {
                if (!local.services[service]) { throw new Error("Unconfirmed local service."); }
                return local;
            }
            return model;
        };
        const project = projectName(issue, kind), snapshots = new Map();
        for (const item of await issueResources(issue)) {
            if (item.labels["com.docker.compose.project"] === project
                || item.labels[`${configuration.labelPrefix}kind`] === kind && !item.labels["com.docker.compose.project"]) { snapshots.set(key(item), item); }
        }
        // A disabled profile can still own storage from activation. Verify
        // omitted resources against the recorded inventory and the full local
        // model without enabling those services for the requested command.
        if (!local && configuration.version === 2 && identity && [...snapshots.values()].some(omitted)) {
            local = await localInventory(worktree, issue, kind, edgeEnabled, environment, false);
        }
        for (const [type, definitions, shared] of [["volume", {...local?.volumes, ...model.volumes}, policy.sharedVolumes], ["network", model.networks, policy.sharedNetworks]]) {
            for (const [name, definition] of Object.entries(definitions ?? {})) {
                const target = definition.name ?? `${project}_${name}`;
                if (definition.external && (configuration.version === 2 || shared.includes(target))) { continue; }
                if (definition.external) { throw new Error(`Unapproved shared ${type}: ${target}.`); }
                const item = await inspectResource(type, target);
                if (item) { snapshots.set(key(item), item); }
            }
        }
        for (const service of Object.values(model.services)) {
            if (!service.container_name) { continue; }
            const item = await inspectResource("container", service.container_name);
            if (item) { snapshots.set(key(item), item); }
        }
        for (const item of snapshots.values()) {
            await assertCurrentResource(item, issue, owner, environment, proof(item));
        }
        // Reinspect the complete approved set immediately before Compose's effect.
        for (const item of snapshots.values()) {
            const current = await inspectResource(item.type, item.id);
            if (!current) { continue; }
            await assertCurrentResource(current, issue, owner, environment, proof(current));
            if (!sameGeneration(item, current)) { throw new Error(`Generation changed: ${key(item)}.`); }
        }
        onVerifiedModel?.(model);
        return [...snapshots.values()];
    }

    function containerProjectKind(item, issue) {
        return ["dev", "test"].find(kind => item.labels["com.docker.compose.project"] === projectName(issue, kind)) ?? null;
    }

    function addMissingTestAppResiduals(test, residuals) {
        for (const item of test) {
            if (!residuals.some(value => value.id === item.id)) {
                residuals.push({id: item.id, name: item.value.Name?.replace(/^\//, "") ?? item.id, kind: "test", reason: "TEST app is not running."});
            }
        }
    }

    async function issueContainerStatus(issue, installationId, environment) {
        const snapshot = await inspectIssueContainers(issue), residuals = [];
        const running = snapshot.containers.filter(item => item.value.State.Running);
        for (const item of running) {
            try { await assertOwnedResource(item, issue, installationId, environment); }
            catch (error) { residuals.push({id: item.id, name: item.value.Name?.replace(/^\//, "") ?? item.id, kind: containerProjectKind(item, issue), reason: error.message}); }
        }
        const test = running.filter(item => containerProjectKind(item, issue) === "test");
        const testApplication = configuration.stack.services.test?.application;
        if (test.length && (!testApplication || !test.some(item => item.labels["com.docker.compose.service"] === testApplication))) {
            addMissingTestAppResiduals(test, residuals);
        }
        const state = kind => snapshot.inspectionErrors.some(error => error.kind === null || error.kind === kind) ? "unknown"
            : residuals.some(item => item.kind === null || item.kind === kind) ? "partial"
                : running.some(item => containerProjectKind(item, issue) === kind) ? "running" : "stopped";
        return {...snapshot, residuals, testStack: state("test"),
            environment: snapshot.inspectionErrors.length ? "unknown" : residuals.length ? "partial" : running.length ? "running" : "stopped"};
    }

    return {databaseGeneration, inspectResource, resourceGeneration, sameGeneration, assertOwnedResource, assertCurrentResource, issueResources, actOnResource, directoryEvidence, withinApprovedDirectory, inspectIssueContainers, assertCurrentGeneration, assertTestProjectOwned, assertComposeExecOwned, assertComposeProjectOwned, containerProjectKind, issueContainerStatus};
}
