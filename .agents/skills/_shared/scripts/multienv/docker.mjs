import {createHash, randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import {realpathSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, lstatSync} from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import {parseEnv} from "node:util";
import {templatePasswordKeys, composeOperation, composeSelection, composeInvocation as buildComposeInvocation} from "./compose-invocation.mjs";
import {renderTemplate} from "./config.mjs";
import {assertVolumePurposes, applicationConnection, applicationNetwork, assertApplicationConnection, databaseBinding, databaseDeclaration, databaseMountMatches} from "./postgresql.mjs";
import {isComposePortConflict} from "./compose.mjs";
import {privateComposeNetworks, privateComposeVolumes, privateVolumesForActivation} from "./teardown.mjs";

export function createDocker(dependencies, configuration) {
    const exec = (...args) => dependencies.exec.exec(...args);
    const {projectName} = dependencies.naming;
    const {COMPLETION_FILE, CONTROL_DIRECTORY, classifyResource, completionMarker, labelsMatch, resourceLabels} = dependencies.resources;
    const {atomicWrite, installationId, readRegistry, findEnvironment, upsertEnvironment} = dependencies.registry;
    const {ATTEMPT_ENV, attemptToken, publicationMatches} = dependencies.resource_attempts;
    const {managementPaths, safeDirectory} = dependencies.git;
    const {assertLocksHeld, assertNotAborted} = dependencies.signals;

    const idOf = (type, value) => type === "volume" ? value.Name : value.Id;
    const labelsOf = (type, value) => type === "container" ? value.Config?.Labels : value.Labels;
    function missing(type, id, result) {
        const text = result.stderr.trim().toLowerCase();
        return text === `error: no such ${type}: ${id}` || text === `error: no such object: ${id}`
            || type === "volume" && text === `error response from daemon: get ${id}: no such volume`
            || type === "network" && text === `error response from daemon: network ${id} not found`;
    }

    async function inspectResource(type, id, {cleanup = true} = {}) {
        const args = type === "container" ? ["inspect", id] : [type, "inspect", id];
        const result = await exec("docker", args, {allowFailure: true, cleanup});
        if (result.code !== 0) {
            if (missing(type, id, result)) { return null; }
            throw new Error(`Cannot inspect ${type} ${id}: ${result.stderr.trim()}`);
        }
        const values = JSON.parse(result.stdout), value = values[0];
        if (values.length !== 1 || !value || !idOf(type, value) || typeof labelsOf(type, value) !== "object"
            || (type === "volume" ? value.Name !== id : !value.Id.startsWith(id) && value.Name?.replace(/^\//, "") !== id)) { throw new Error(`Invalid ${type} inspection for ${id}.`); }
        if (type === "container" && (typeof value.State?.Running !== "boolean" || !Array.isArray(value.Mounts))) { throw new Error(`Invalid container state for ${id}.`); }
        const created = type === "container" ? value.Created : value.CreatedAt ?? value.Created;
        if (!created || Number.isNaN(Date.parse(created))) { throw new Error(`Missing generation of ${type} ${id}.`); }
        return {type, id: idOf(type, value), created, labels: labelsOf(type, value) ?? {}, value};
    }


    // One immutable base per engine and request. Generated inputs, credentials
    // and generation overlays are deliberately read again under the issue lock.
    const selections = new Map();
    function select(worktree, issue, kind, edgeEnabled, options) {
        const input = {...options, worktree, issue, kind, edgeEnabled};
        if (!configuration.composeBase) { return composeSelection(configuration, input); }
        const {mode = "local", variant, envFile, environmentFiles, profiles} = options;
        if (options.projectName !== undefined) { throw new Error("Invalid Compose role."); }
        const key = JSON.stringify({worktree, issue, kind, edgeEnabled, mode, variant, envFile});
        if (!selections.has(key)) {
            selections.set(key, composeSelection(configuration, {...input, environmentFiles: undefined, profiles: undefined}));
        }
        const base = selections.get(key);
        const root = realpathSync(worktree);
        for (const file of [...base.files, ...configuration.stack.environmentFiles[kind].map(name => path.resolve(worktree, name))]) {
            if (existsSync(file) && !realpathSync(file).startsWith(root + path.sep)) {
                throw new Error("Compose input resolves outside the selected checkout.");
            }
        }
        return {...base, environmentFiles: environmentFiles ?? base.environmentFiles, profiles: profiles ?? base.profiles};
    }

    function composeInvocation(worktree, issue, kind, edgeEnabled, {env = {}, includeEnvironment = true,
        includeDatabase = true, ...options} = {}) {
        const selection = select(worktree, issue, kind, edgeEnabled, options);
        if (options.envFile !== undefined && !existsSync(path.resolve(worktree, options.envFile))) { throw new Error("Missing explicit Compose env-file."); }
        // Ownership comes from the adapter. Values must come from the selected
        // files, including the temporary ones rendered by check-config.
        const generated = issue !== null && configuration.projectEnvironmentFiles
            ? dependencies.commands.projectEnvironment({worktree, issue, kind, edgeEnabled}) : {};
        // A service env_file still reads the original input when --env-file
        // replaces it for interpolation. Check both sets before even a preview.
        const reserved = templatePasswordKeys(configuration, kind);
        if (reserved.size) {
            const files = configuration.stack.environmentFiles[kind].map(file => path.resolve(worktree, file));
            for (const filename of new Set([...files, ...selection.environmentFiles])) {
                if (!existsSync(filename)) { continue; }
                const source = readFileSync(filename, "utf8");
                for (const match of source.matchAll(/^\s*(?:export\s+)?([\w]+)\s*(?:[=:]|$)/gm)) {
                    if (reserved.has(match[1])) { throw new Error("Reserved template password in Compose environment file."); }
                }
            }
        }
        const values = {}, projectValues = {};
        const present = [];
        for (const [index, filename] of selection.environmentFiles.entries()) {
            if (!existsSync(filename)) { continue; }
            present.push(filename);
            const entries = parseEnv(readFileSync(filename, "utf8"));
            Object.assign(values, entries);
            if (index === 0 && options.envFile !== undefined) { continue; }
            const relative = configuration.stack.environmentFiles[kind][index];
            for (const key of Object.keys(generated[relative] ?? {})) {
                if (Object.hasOwn(entries, key)) { projectValues[key] = entries[key]; }
            }
        }
        selection.environmentFiles = present;
        const runtime = issue !== null && includeEnvironment ? readEnvironmentOverlay(worktree, issue, kind)?.filename : null;
        const database = issue !== null && includeDatabase ? readDatabaseOverlay(worktree, issue, kind) : null;
        return buildComposeInvocation(configuration, selection, {environment: process.env, values, projectValues,
            environmentOverlay: runtime ? options.variantOverlay ?? runtime : null, databaseOverlay: database?.filename, extraEnvironment: env,
            attempt: database ? attemptToken({installationId: database.generation.installationId, id: database.generation.attemptId}) : null,
            uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000});
    }

    const composeEnvironment = (worktree, issue, kind, extra = {}, options = {}) =>
        composeInvocation(worktree, issue, kind, false, {...options, env: extra}).env;
    const composeArguments = (worktree, issue, kind, edgeEnabled, options = {}) =>
        composeInvocation(worktree, issue, kind, edgeEnabled, options).args;

    // Docker can leave a stopped container without endpoints after a failed port
    // allocation. Compose reuses that container on retry without restoring its DNS.
    async function restoreDetachedNetworks(worktree, issue, kind, edgeEnabled, args, snapshots, teardown, invocationOptions = {}) {
        const up = args.indexOf("up");
        if (up < 0 || !args.slice(up + 1).every(arg => ["-d", "--wait", "--remove-orphans"].includes(arg))) { return; }
        const candidates = snapshots.filter(item => item.type === "container" && item.labels[`${configuration.labelPrefix}protocol`] === "1"
            && !item.value.State.Running && item.value.NetworkSettings?.Networks && Object.keys(item.value.NetworkSettings.Networks).length === 0);
        if (!candidates.length) { return; }
        const model = await composeModel(worktree, issue, kind, edgeEnabled, invocationOptions);
        const definition = model.networks?.default;
        if (!definition || definition.external) { return; }
        const network = snapshots.find(item => item.type === "network" && item.value.Name === (definition.name ?? `${projectName(issue, kind)}_default`));
        if (!network) { return; }
        const {profiles} = select(worktree, issue, kind, edgeEnabled, invocationOptions);
        const state = readRegistry(managementPaths(worktree)), owner = state.installationId;
        const environment = findEnvironment(state, issue);
        let restored = false;
        for (const candidate of candidates) {
            const name = candidate.labels["com.docker.compose.service"], service = model.services[name];
            if (!service || service.network_mode || service.profiles?.length && !service.profiles.some(profile => profiles.includes(profile))) { continue; }
            const networks = service.networks ?? {default: null};
            if (Object.keys(networks).length !== 1 || !Object.hasOwn(networks, "default")) { continue; }
            const endpoint = networks.default ?? {};
            if (Object.keys(endpoint).some(key => key !== "aliases") || endpoint.aliases && (!Array.isArray(endpoint.aliases) || endpoint.aliases.some(alias => typeof alias !== "string"))) { continue; }
            const current = await teardown.inspectResource("container", candidate.id);
            const currentNetwork = await teardown.inspectResource("network", network.id);
            if (!current || !currentNetwork || !teardown.sameGeneration(candidate, current) || !teardown.sameGeneration(network, currentNetwork)) { throw new Error("Generation changed before network recovery."); }
            await teardown.assertOwnedResource(current, issue, owner, environment, model);
            await teardown.assertOwnedResource(currentNetwork, issue, owner, environment, model);
            await teardown.assertCurrentGeneration(current, issue, owner, environment, kind, model);
            if (current.value.State.Running || !current.value.NetworkSettings?.Networks || Object.keys(current.value.NetworkSettings.Networks).length) { throw new Error("Container state changed before network recovery."); }
            const aliases = [...new Set([name, current.value.Name.replace(/^\//, ""), ...(endpoint.aliases ?? [])])];
            await exec("docker", ["network", "connect", ...aliases.flatMap(alias => ["--alias", alias]), currentNetwork.id, current.id]);
            const connected = await teardown.inspectResource("container", current.id);
            // A stopped container records the configured network and aliases first;
            // Docker assigns NetworkID/EndpointID when the container actually starts.
            const configured = connected?.value.NetworkSettings?.Networks?.[currentNetwork.value.Name];
            if (!connected || !teardown.sameGeneration(current, connected)
                || !configured || configured.NetworkID && configured.NetworkID !== currentNetwork.id
                || !aliases.every(alias => configured.Aliases?.includes(alias))) { throw new Error("Cannot confirm recovered container network."); }
            restored = true;
        }
        return restored;
    }

    async function withVariantOverlay(worktree, issue, kind, edgeEnabled, options, run, {refresh = false} = {}) {
        if (!refresh && !options.variant && options.mode !== "ci") { return run(options); }
        const current = readEnvironmentOverlay(worktree, issue, kind);
        const source = await composeModel(worktree, issue, kind, edgeEnabled, {...options, profiles: ["*"], includeEnvironment: false, includeDatabase: false});
        // Only the base issue model is prepared and available to teardown.
        const base = await composeModel(worktree, issue, kind, edgeEnabled, {profiles: ["*"], includeEnvironment: false});
        for (const [type, select] of [["volume", privateComposeVolumes], ["network", privateComposeNetworks]]) {
            const prepared = select(configuration, base, issue, kind);
            for (const name of select(configuration, source, issue, kind).keys()) {
                if (!prepared.has(name)) { throw new Error(`Compose variant cannot add private ${type} "${name}" to an issue project.`); }
            }
        }
        if (!current) { return run(options); }
        const {overlay, identity} = current;
        const labels = resourceLabels(identity);
        const assertCompatible = (definition, expected) => {
            const actual = definition.labels ?? {};
            if (Object.entries(expected).some(([key, value]) => Object.hasOwn(actual, key) && actual[key] !== value)
                || actual[configuration.labelPrefix + "template"]) {
                throw new Error("Conflicting Compose ownership labels.");
            }
        };
        const services = {};
        for (const [name, service] of Object.entries(source.services)) {
            const database = name === configuration.stack.services[kind].database && readDatabaseOverlay(worktree, issue, kind);
            const expected = database ? resourceLabels({...database.generation, role: "database-task"}) : labels;
            assertCompatible(service, expected);
            services[name] = overlay.services[name] ?? {labels};
        }
        const networks = {};
        for (const [name, network] of privateComposeNetworks(configuration, source, issue, kind)) {
            assertCompatible(network, labels);
            networks[name] = overlay.networks[name] ?? {labels};
        }
        const sameKeys = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key));
        if (sameKeys(services, overlay.services) && sameKeys(networks, overlay.networks)) { return run(options, base); }
        Object.assign(overlay, {services, networks});
        const directory = mkdtempSync(path.join(tmpdir(), "multienv-variant-"));
        try {
            const variantOverlay = path.join(directory, "environment.json");
            writeFileSync(variantOverlay, JSON.stringify(overlay), {mode: 0o600});
            return await run({...options, variantOverlay}, base);
        } finally { rmSync(directory, {recursive: true, force: true}); }
    }

    async function compose(worktree, issue, variantKind, edgeEnabled, rawArgs, options = {}) {
        assertLocksHeld();
        if (!options.cleanup) { assertNotAborted(); }
        const {args, action, starting, mutating, help, profiles} = composeOperation(rawArgs, {allowProfiles: configuration.version === 1, fixedModel: Boolean(configuration.composeBase)});
        const {write, env: extraEnv = {}, mode = "local", variant, envFile, variantOverlay, projectName: mainProjectName, profiles: selectedProfiles, ...rest} = options;
        const modelOptions = {mode, variant, envFile, variantOverlay, ...(mainProjectName ? {projectName: mainProjectName} : {}), env: extraEnv};
        if (profiles.length || selectedProfiles) {
            modelOptions.profiles = [...new Set([...(selectedProfiles ?? configuration.stack.profiles[variantKind]), ...profiles])];
        }
        const invocation = composeInvocation(worktree, issue, variantKind, edgeEnabled, modelOptions);
        if (issue === null && starting && configuration.version === 2 && configuration.database) {
            // Compose also starts profiled services selected explicitly by name.
            const model = await composeModel(worktree, issue, variantKind, edgeEnabled, {...modelOptions, profiles: ["*"]});
            assertApplicationConnection(dependencies.git, configuration, worktree, model, variantKind);
            assertVolumePurposes(configuration, model, issue, variantKind);
        }
        let target;
        if (!help && (mutating || action === "exec") && issue !== null) {
            const teardown = dependencies.teardown;
            if (action === "exec") {
                if (configuration.version === 2) {
                    await teardown.assertComposeProjectOwned(worktree, issue, variantKind, edgeEnabled, configuration, {...modelOptions, action});
                }
                target = await teardown.assertComposeExecOwned(worktree, issue, variantKind, edgeEnabled, args, configuration, modelOptions);
            }
            else {
                const snapshots = await teardown.assertComposeProjectOwned(worktree, issue, variantKind, edgeEnabled, configuration, {
                    starting, ...modelOptions, requirePrepared: Boolean(write),
                    onVerifiedModel: write ? model => { target = model.services[write.service]; } : undefined,
                });
                if (action === "up") {
                    if (await restoreDetachedNetworks(worktree, issue, variantKind, edgeEnabled, args, snapshots, teardown, modelOptions)) {
                        await teardown.assertComposeProjectOwned(worktree, issue, variantKind, edgeEnabled, configuration, {starting: true, ...modelOptions});
                    }
                }
            }
        }
        let command = args;
        if (write) {
            const directory = await writerDirectory(worktree, target, action, projectName(issue, variantKind), write.service);
            write.check();
            assertLocksHeld();
            assertNotAborted();
            const writer = dependencies.commands.manualWriter(worktree, directory, write);
            command = action === "exec" ? [...args, ...writer]
                : [...args.slice(0, -1), "--pull", "never", "--entrypoint", "sh", write.service, "-c", 'exec "$@"', "sh", ...writer];
        }
        try {
            const result = await exec("docker", ["compose", ...invocation.args, ...command], {
                cwd: worktree, env: invocation.env, ...rest,
            });
            assertLocksHeld();
            if (!options.cleanup) { assertNotAborted(); }
            if (!Number.isInteger(result?.code)) { throw new Error("Invalid Compose operation result."); }
            if (result.code !== 0 && !options.allowFailure && !isComposePortConflict(result.stderr)) { throw new Error(`Compose failed (${result.code}): ${result.stderr}`); }
            if (result.code !== 0 && isComposePortConflict(result.stderr)) { throw new Error(result.stderr); }
            return result;
        } catch (error) {
            if (!isComposePortConflict(error)) { throw error; }
            const refusal = new Error(`Ports already in use during ${variantKind} Compose start. Existing data preserved; retry after releasing the conflicting port.`, {cause: error});
            refusal.code = "COMPOSE_PORT_CONFLICT";
            throw refusal;
        }
    }


    function readEnvironmentOverlay(worktree, issue, kind) {
        const filename = path.join(worktree, "var/agent", `environment-${kind}.compose.json`);
        const stat = lstatSync(filename, {throwIfNoEntry: false});
        if (!stat) { return null; }
        safeDirectory(worktree, "var/agent");
        if (stat.isSymbolicLink() || !stat.isFile()) { throw new Error("Environment overlay must be a regular file."); }
        const value = readComposeOverlay(filename, "environment"), identity = (value["x-multienv-environment"] ?? value["x-collecta-environment"]);
        if (Number(identity?.issue) !== Number(issue) || identity.kind !== kind || identity.role !== "environment") { throw new Error("Environment overlay identity mismatch."); }
        const required = resourceLabels(identity);
        for (const [name, service] of Object.entries(value.services ?? {})) {
            if (!labelsMatch(service.labels, required)) { throw new Error(`Environment overlay labels mismatch: ${name}.`); }
        }
        if (!labelsMatch(value.networks?.default?.labels, required)) { throw new Error("Environment overlay labels mismatch: default network."); }
        for (const [name, network] of Object.entries(value.networks)) {
            if (!labelsMatch(network.labels, required)) { throw new Error(`Environment overlay labels mismatch: ${name} network.`); }
        }
        return {filename, overlay: value, identity};
    }

    function readEnvironmentIdentity(worktree, issue, kind) {
        return readEnvironmentOverlay(worktree, issue, kind)?.identity ?? null;
    }

    function readDatabaseGeneration(worktree, issue, kind) {
        return readDatabaseOverlay(worktree, issue, kind)?.generation ?? null;
    }

    // The projection deliberately excludes environment values, credentials, images
    // and unrelated service settings. Ordering and comments are not identity.
    async function environmentFingerprint(worktree, issue, kind, edgeEnabled, identity) {
        for (const file of configuration.stack.environmentFiles[kind]) {
            if (!existsSync(path.join(worktree, file))) { throw new Error(`Missing ${kind} Compose environment input.`); }
        }
        // Readiness covers the same inventory as prepareEnvironmentIdentity.
        const model = await validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, identity, null, {profiles: ["*"]});
        const labelKeys = Object.keys(resourceLabels(identity)).sort();
        const ownershipLabels = labels => Object.fromEntries(labelKeys.map(key => [key, labels[key]]));
        const services = Object.fromEntries(Object.keys(model.services).sort().map(name => [name, {
            profiles: [...new Set(model.services[name].profiles ?? [])].sort(),
            labels: ownershipLabels(model.services[name].labels),
        }]));
        const generation = readDatabaseGeneration(worktree, issue, kind);
        const profiles = [...new Set(select(worktree, issue, kind, edgeEnabled, {}).profiles)].sort();
        const supportVolumes = [...privateVolumesForActivation(configuration, model, issue, kind).values()]
            .map(volume => volume.name).filter(name => name !== generation?.name).sort();
        const projection = {version: 1, project: projectName(issue, kind), services, ...(profiles.length ? {profiles} : {}),
            ...(supportVolumes.length ? {supportVolumes} : {}),
            network: {name: model.networks.default.name, labels: ownershipLabels(model.networks.default.labels)},
            database: generation ? Object.fromEntries(["name", "createdAt", "protocol", "installationId", "attemptId", "role", "kind", "issue"].map(key => [key, generation[key]])) : null};
        return {version: 1, sha256: createHash("sha256").update(JSON.stringify(projection)).digest("hex")};
    }

    // Render with exactly the activation inputs, including optional profiles. This
    // only reads configuration; neither the model nor interpolated stderr is logged.
    async function composeModel(worktree, issue, kind, edgeEnabled, {env = {}, serviceFiles = false, ...options} = {}) {
        const invocation = composeInvocation(worktree, issue, kind, edgeEnabled, {...(!configuration.composeBase && options.variant === undefined || serviceFiles ? {profiles: ["*"]} : {}), ...options, env});
        let result;
        try {
            // Compose 2.38 expands env_file despite --no-env-resolution in interpolated JSON.
            result = await exec("docker", ["compose", ...invocation.args, "config", "--format", "json", ...(serviceFiles ? ["--no-env-resolution", "--no-interpolate"] : [])], {
                cwd: worktree, env: invocation.env, allowFailure: true, cleanup: true,
            });
        } catch { throw new Error(`Cannot read ${kind} Compose model.`); }
        if (result.code !== 0) { throw new Error(`Cannot read ${kind} Compose model.`); }
        let model;
        try { model = JSON.parse(result.stdout); } catch { throw new Error(`Invalid ${kind} Compose model.`); }
        if (!model?.services || !Object.keys(model.services).length) { throw new Error(`Empty ${kind} Compose service model.`); }
        return model;
    }

    function environmentEntries(values) {
        if (values == null) { return {}; }
        if (!Array.isArray(values) || values.some(value => typeof value !== "string" || !value.includes("="))) { return null; }
        const entries = values.map(value => [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)]);
        const environment = Object.fromEntries(entries);
        return entries.length === Object.keys(environment).length ? environment : null;
    }

    function containerMounts(container) {
        return container.Mounts.map(mount => ({type: mount.Type, source: mount.Source, target: mount.Destination, writable: mount.RW}));
    }

    async function execDependencyBinding(projectCompose, service) {
        const container = await projectCompose(["ps", "-q", service], {allowFailure: true, log: undefined});
        if (container.code !== 0 || !/^[a-f0-9]{12,64}$/.test(container.stdout)) { return null; }
        const result = await exec("docker", ["inspect", "--format", "{{json .}}", container.stdout], {allowFailure: true});
        if (result.code !== 0) { return null; }
        let inspected;
        try { inspected = JSON.parse(result.stdout); } catch { return null; }
        const environment = environmentEntries(inspected?.Config?.Env);
        if (!inspected?.State?.Running || !inspected.Config || !environment || !Array.isArray(inspected.Mounts)) { return null; }
        return {image: inspected.Image, workingDirectory: inspected.Config.WorkingDir, user: inspected.Config.User, environment,
            mounts: containerMounts(inspected)};
    }

    async function runDependencyBinding({worktree, issue, kind, edgeEnabled = false}, service, env) {
        const model = await composeModel(worktree, issue, kind, edgeEnabled, {env});
        const definition = model.services[service];
        if (!definition?.image || definition.entrypoint?.length || definition.volumes_from?.length
            || ![null, "missing", "never"].includes(definition.pull_policy ?? null)
            || !definition.pull_policy && definition.image.endsWith(":latest")) { return null; }
        const inspected = await dependencyImage(definition.image);
        const environment = environmentEntries(inspected?.Config?.Env);
        if (!inspected?.Config || !environment || definition.entrypoint == null && inspected.Config.Entrypoint?.length) { return null; }
        return {image: inspected.Id, workingDirectory: definition.working_dir ?? inspected.Config.WorkingDir,
            user: definition.user ?? inspected.Config.User, environment: {...environment, ...definition.environment},
            mounts: serviceMounts(definition, inspected.Config)};
    }

    async function dependencyImage(image) {
        const result = await exec("docker", ["image", "inspect", image], {allowFailure: true});
        if (result.code !== 0) { return null; }
        try {
            const images = JSON.parse(result.stdout);
            return images.length === 1 ? images[0] : null;
        } catch { return null; }
    }

    function serviceMounts(definition, image) {
        const mounts = (definition.volumes ?? []).map(item => ({...item, writable: !item.read_only}));
        for (const target of Object.keys(image.Volumes ?? {})) {
            if (!mounts.some(mount => mount.target === target)) { mounts.push({type: "volume", target}); }
        }
        return mounts;
    }

    function writableWorktree(worktree, workingDirectory, mounts) {
        if (typeof workingDirectory !== "string" || workingDirectory === "/" || !path.posix.isAbsolute(workingDirectory)
            || path.posix.normalize(workingDirectory) !== workingDirectory || workingDirectory.endsWith("/")) { return false; }
        const matching = mounts.filter(mount => mount.target === workingDirectory);
        return matching.length === 1 && matching[0].type === "bind" && matching[0].source === worktree && matching[0].writable === true
            && !mounts.some(mount => mount.target?.startsWith(`${workingDirectory}/`));
    }

    // Manual repair does not need a reusable image or the service's normal entrypoint.
    async function writerDirectory(worktree, target, action, project, service) {
        if (action === "exec" && target?.State?.Running) {
            const directory = target.Config.WorkingDir;
            if (writableWorktree(worktree, directory, containerMounts(target))) { return directory; }
        } else if (action === "run" && target && !target.volumes_from?.length && !target.tmpfs?.length) {
            // Build-only services default to the selected Compose project and service.
            const image = await dependencyImage(target.image ?? `${project}-${service}`);
            if (!image?.Config) { throw new Error("Cannot verify dependency write image. Build or pull the service image first."); }
            const directory = target.working_dir ?? image.Config.WorkingDir;
            if (writableWorktree(worktree, directory, serviceMounts(target, image.Config))) { return directory; }
        }
        throw new Error("Dependency write requires a writable worktree bind at the working directory.");
    }

    async function dependencyRuntime(context, {action, service, user, env, compose: projectCompose, environmentPrefixes}) {
        const {worktree, issue, kind} = context;
        if (context.compose || issue == null || !kind) { return null; }
        const binding = action === "exec" ? await execDependencyBinding(projectCompose, service) : await runDependencyBinding(context, service, env);
        if (!binding) { return null; }
        const {image, workingDirectory, mounts} = binding;
        if (!/^sha256:[a-f0-9]{64}$/.test(image) || typeof binding.user !== "string"
            || !writableWorktree(worktree, workingDirectory, mounts)) { return null; }
        const environment = Object.freeze(Object.fromEntries(Object.entries({...binding.environment, ...env})
            .filter(([name]) => environmentPrefixes.some(prefix => name.startsWith(prefix)))
            .sort(([left], [right]) => left.localeCompare(right))));
        // The source is normalized after checking that it is this worktree.
        // Distinct worktrees of one project can then use the same artifact.
        return Object.freeze({image, workingDirectory, user: user ?? (binding.user || "0:0"), environment,
            mount: Object.freeze({type: "bind", source: ".", target: workingDirectory, writable: true})});
    }

    function assertDatabaseOverlay(model, database, identity, issue, kind) {
        const binding = databaseBinding(configuration, model, issue, kind);
        if (database && database.generation.installationId !== identity.installationId) { throw new Error("Compose database installation mismatch."); }
        if (database && binding.name !== database.generation.name) { throw new Error("Compose database volume mismatch."); }
    }

    async function validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, identity, sourceModel = null, options = {}) {
        if (!identity || identity.issue !== Number(issue) && identity.issue !== String(issue) || identity.kind !== kind) { throw new Error("Missing or mismatched environment identity."); }
        const source = sourceModel ?? await composeModel(worktree, issue, kind, edgeEnabled, {...options, includeEnvironment: false});
        const model = await composeModel(worktree, issue, kind, edgeEnabled, options);
        const expectedNames = Object.keys(source.services).sort(), actualNames = Object.keys(model.services).sort();
        const changed = [...new Set([...expectedNames, ...actualNames])].filter(name => !expectedNames.includes(name) || !actualNames.includes(name));
        if (changed.length) { throw new Error(`Compose service set mismatch: ${changed.join(", ")}.`); }
        const database = readDatabaseOverlay(worktree, issue, kind), labels = resourceLabels(identity);
        assertDatabaseOverlay(model, database, identity, issue, kind);
        assertApplicationConnection(dependencies.git, configuration, worktree, model, kind);
        for (const name of expectedNames) {
            const expected = name === configuration.stack.services[kind].database && database ? resourceLabels({...database.generation, role: "database-task"}) : labels;
            if (!labelsMatch(model.services[name]?.labels, expected) || model.services[name].labels[`${configuration.labelPrefix}template`]) {
                throw new Error(`Compose ownership labels mismatch: ${name}.`);
            }
        }
        const sourceNetworks = privateComposeNetworks(configuration, source, issue, kind), networks = privateComposeNetworks(configuration, model, issue, kind);
        if (JSON.stringify([...sourceNetworks.keys()].sort()) !== JSON.stringify([...networks.keys()].sort())) { throw new Error("Compose private network set mismatch."); }
        for (const [name, network] of networks) {
            if (!labelsMatch(network.labels, labels) || network.labels[`${configuration.labelPrefix}template`]) { throw new Error(`Compose ownership labels mismatch: ${name} network.`); }
        }
        return model;
    }

    // Older Compose overlays labelled support volumes with the service identity.
    // Capture their generation once, while a container still pins the original mount.
    async function legacySupportVolumes(environment, worktree, issue, kind, model, volumes, binding) {
        const identity = environment?.runtimeResources?.[kind];
        if (identity?.role !== "environment" || environment.privateResources?.[kind]
            || environment.databases?.[kind]?.generation?.name !== binding.name) { return []; }
        const previous = readEnvironmentOverlay(worktree, issue, kind)?.overlay;
        const labels = resourceLabels(identity);
        const expected = {...labels, "com.docker.compose.project": projectName(issue, kind)};
        const matches = actual => labelsMatch(actual, expected) && !actual[configuration.labelPrefix + "template"];
        const imported = [];
        for (const [key, {name}] of volumes) {
            if (key === binding.volumeKey || !previous?.volumes?.[key]
                || environment.legacyResources?.some(item => item.type === "volume" && item.id === name)
                || Object.values(environment.attempts ?? {}).some(attempt => attempt.volume === name)) { continue; }
            const item = await inspectResource("volume", name);
            if (!item) { continue; }
            if (!labelsMatch(previous.volumes[key].labels, labels) || !matches(item.labels)
                || item.labels["com.docker.compose.volume"] !== key || item.value.Driver !== "local"
                || Object.keys(item.value.Options ?? {}).length) {
                throw new Error(`Invalid legacy volume identity: ${name}.`);
            }
            const attached = await volumeAttachments(name);
            const ownsMount = container => {
                const actual = container.Config.Labels;
                const service = actual["com.docker.compose.service"];
                return matches(actual) && labelsMatch(previous.services?.[service]?.labels, labels)
                    && model.services[service]?.volumes?.some(mount => mount.type === "volume" && mount.source === key
                        && container.Mounts.some(ref => ref.Type === "volume" && ref.Name === name && ref.Destination === mount.target));
            };
            if (attached.status !== "ok" || !attached.containers.length || !attached.containers.every(ownsMount)) {
                throw new Error(`Cannot confirm legacy volume mounts: ${name}.`);
            }
            const current = await inspectResource("volume", name);
            if (!current || !dependencies.teardown.sameGeneration(item, current)) {
                throw new Error(`Legacy volume generation changed during inspection: ${name}.`);
            }
            imported.push({...dependencies.teardown.resourceGeneration(item), installationId: identity.installationId});
        }
        return imported;
    }

    async function privateResourceUpdate(environment, worktree, issue, kind, identity, model, volumes) {
        const databaseService = configuration.stack.services[kind].database, service = model.services[databaseService];
        // Project only the private resource names and database mounts needed for ownership checks.
        const binding = databaseBinding(configuration, model, issue, kind);
        const saved = {version: 1, project: projectName(issue, kind), identity, model: {
            services: {[databaseService]: {volumes: service.volumes.map(({type, source, target, read_only}) => ({type, source, target, ...(read_only === undefined ? {} : {read_only})})),
                ...(service.environment?.PGDATA ? {environment: {PGDATA: service.environment.PGDATA}} : {})}},
            volumes: Object.fromEntries([...volumes].map(([key, volume]) => [key, {name: volume.name}])),
            networks: Object.fromEntries([...privateComposeNetworks(configuration, model, issue, kind)].map(([key, network]) => [key, {name: network.name}])),
        }};
        const imported = await legacySupportVolumes(environment, worktree, issue, kind, model, volumes, binding);
        return {privateResources: {...environment?.privateResources, [kind]: saved},
            ...(imported.length ? {legacyResources: [...(environment.legacyResources ?? []), ...imported]} : {})};
    }

    // The first on-demand inspection runs before activation records the base model.
    // Only verified legacy mounts can supply the missing evidence, never a CI variant.
    async function pendingTestImport(environment, worktree, issue, base) {
        const identity = environment.runtimeResources?.test;
        if (configuration.version !== 2 || !base || !identity || environment.privateResources?.test) { return null; }
        const volumes = privateVolumesForActivation(configuration, base, issue, "test");
        const update = await privateResourceUpdate(environment, worktree, issue, "test", identity, base, volumes);
        return update.legacyResources ? update : null;
    }

    async function prepareEnvironmentIdentity(paths, worktree, issue, kind, edgeEnabled = false, {mode = "local"} = {}) {
        const owner = await installationId(paths), environment = findEnvironment(readRegistry(paths), issue);
        let identity = environment?.runtimeResources?.[kind] ?? readEnvironmentIdentity(worktree, issue, kind);
        if (!identity) {
            identity = {installationId: owner, attemptId: randomUUID(), role: "environment", issue, kind};
        }
        if (identity.installationId !== owner || Number(identity.issue) !== Number(issue) || identity.kind !== kind) { throw new Error("Recorded environment identity mismatch."); }
        await upsertEnvironment(paths, {issue, runtimeResources: {...environment?.runtimeResources, [kind]: identity}});
        const labels = resourceLabels(identity);
        // Label optional services too, even if they are started later by name.
        const inventory = {mode, profiles: ["*"]};
        const model = await composeModel(worktree, issue, kind, edgeEnabled, {...inventory, includeEnvironment: false});
        const names = Object.keys(model.services);
        const volumes = privateVolumesForActivation(configuration, model, issue, kind);
        if (configuration.version === 2) {
            const update = await privateResourceUpdate(environment, worktree, issue, kind, identity, model, volumes);
            await upsertEnvironment(paths, {issue, ...update});
        }
        safeDirectory(worktree, "var/agent");
        const filename = path.join(worktree, "var/agent", `environment-${kind}.compose.json`);
        if (existsSync(filename) && (lstatSync(filename).isSymbolicLink() || !lstatSync(filename).isFile())) { throw new Error("Environment overlay must be a regular file."); }
        atomicWrite(filename, `${JSON.stringify({
            "x-multienv-environment": identity,
            services: Object.fromEntries(names.map(name => [name, {labels}])),
            networks: Object.fromEntries([...privateComposeNetworks(configuration, model, issue, kind).keys()].map(name => [name, {labels}])),
        })}\n`);
        await validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, identity, model, inventory);
        return identity;
    }

    function databaseOverlayPath(worktree, kind) {
        if (!["dev", "test"].includes(kind)) { throw new Error("Invalid database environment kind."); }
        return path.join(worktree, "var/agent", `database-${kind}.compose.json`);
    }

    function readComposeOverlay(filename, kind) {
        try { return JSON.parse(readFileSync(filename, "utf8")); }
        catch { throw new Error(`Invalid ${kind} Compose overlay.`); }
    }

    function validDatabaseName(name, issue, kind) {
        const {volumeKey} = databaseDeclaration(configuration, kind);
        return volumeKey ? name === `${projectName(issue, kind)}_${volumeKey}`
            : typeof name === "string" && name.startsWith(`${projectName(issue, kind)}_`) && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name);
    }

    function readDatabaseOverlay(worktree, issue, kind) {
        const filename = databaseOverlayPath(worktree, kind);
        const stat = lstatSync(filename, {throwIfNoEntry: false});
        if (!stat) { return null; }
        safeDirectory(worktree, "var/agent");
        if (stat.isSymbolicLink() || !stat.isFile()) { throw new Error("Database overlay must be a regular file."); }
        const data = readComposeOverlay(filename, "database");
        const generation = data["x-multienv-generation"] ?? data["x-collecta-generation"];
        if (generation?.protocol !== "1" || !["database-copy", "database-empty"].includes(generation.role)
            || !generation.createdAt || Number.isNaN(Date.parse(generation.createdAt))
            || !validDatabaseName(generation.name, issue, kind) || generation.issue !== String(issue) || generation.kind !== kind
            || !labelsMatch(data.services?.[configuration.stack.services[kind].database]?.labels, resourceLabels({...generation, role: "database-task"}))) {
            throw new Error("Database overlay generation does not match this environment.");
        }
        return {filename, generation};
    }

    function setDatabaseGeneration(worktree, issue, kind, volume) {
        const generation = completionMarker(volume).generation;
        if (!["database-copy", "database-empty"].includes(generation.role) || !validDatabaseName(generation.name, issue, kind) || generation.issue !== String(issue) || generation.kind !== kind) {
            throw new Error("Database generation does not match this environment.");
        }
        safeDirectory(worktree, "var/agent");
        const filename = databaseOverlayPath(worktree, kind);
        if (existsSync(filename) && (lstatSync(filename).isSymbolicLink() || !lstatSync(filename).isFile())) { throw new Error("Database overlay must be a regular file."); }
        atomicWrite(filename, `${JSON.stringify({
            "x-multienv-generation": generation,
            services: {[configuration.stack.services[kind].database]: {labels: resourceLabels({...generation, role: "database-task"})}},
        })}\n`);
    }

    function taskEnvironment(volume) {
        const generation = completionMarker(volume).generation;
        return {...process.env, [ATTEMPT_ENV]: attemptToken({installationId: generation.installationId, id: generation.attemptId})};
    }

    function hashTree(directory, root = directory) {
        if (!existsSync(directory)) {
            throw new Error(`Missing Docker build directory: ${directory}`);
        }
        if (lstatSync(directory).isFile()) { return createHash("sha256").update(readFileSync(directory)).digest("hex"); }
        if (lstatSync(directory).isSymbolicLink()) { throw new Error("Docker image input must not be a symlink."); }
        const hash = createHash("sha256");
        const entries = readdirSync(directory).sort();
        for (const name of entries) {
            const filename = path.join(directory, name);
            const stat = lstatSync(filename);
            if (stat.isDirectory()) {
                hash.update(name);
                hash.update("\u0000");
                hash.update(hashTree(filename, root));
                hash.update("\u0000");
                continue;
            }
            if (stat.isFile()) {
                hash.update(path.relative(root, filename));
                hash.update("\u0000");
                hash.update(readFileSync(filename));
                hash.update("\u0000");
            }
        }
        return hash.digest("hex");
    }


    async function volumeExists(name) { return Boolean(await inspectResource("volume", name)); }
    async function volumeLabels(name) { return (await inspectResource("volume", name))?.labels ?? null; }

    async function ensureVolume(name, labels = {}) {
        if (labels[`${configuration.labelPrefix}protocol`]) {
            completionMarker({name, createdAt: new Date().toISOString(), labels});
        }
        if (await volumeExists(name)) {
            if (labels[`${configuration.labelPrefix}protocol`] && !labelsMatch(await volumeLabels(name), labels)) {
                throw new Error(`Volume ${name} is not owned by the expected installation and attempt.`);
            }
            return {name, created: false};
        }
        const args = ["volume", "create"];
        for (const [key, value] of Object.entries(labels)) {
            args.push("--label", `${key}=${value}`);
        }
        args.push(name);
        await exec("docker", args, labels[`${configuration.labelPrefix}protocol`] ? {
            env: {...process.env, [ATTEMPT_ENV]: attemptToken({installationId: labels[`${configuration.labelPrefix}installation`], id: labels[`${configuration.labelPrefix}attempt`]})},
        } : {});
        // Docker create returns success for an already occupied name, too.
        const actual = await volumeLabels(name);
        if (!labelsMatch(actual ?? {}, labels) || (actual === null && (Object.keys(labels).length > 0 || !await volumeExists(name)))) {
            throw new Error(`Volume ${name} creation identity could not be confirmed.`);
        }
        return {name, created: true};
    }

    async function removeVolume(name, {generation, attempt, cleanup = false} = {}) {
        if (generation) {
            if (generation.name !== name) { throw new Error("Removal target does not match its generation."); }
            const current = await inspectVolume(name, {cleanup});
            if (current.status !== "present" || current.volume.createdAt !== generation.createdAt
                || !labelsMatch(current.volume.labels, generation.labels) || !labelsMatch(generation.labels, current.volume.labels)) {
                throw new Error("Volume generation changed before removal.");
            }
        }
        if (generation) {
            const attached = await volumeAttachments(name, {cleanup});
            if (attached.status !== "ok" || attached.containers.length) { throw new Error(`Volume ${name} is not confirmed inactive.`); }
        }
        const env = attempt ? {...process.env, [ATTEMPT_ENV]: attemptToken(attempt)} : (generation ? taskEnvironment(generation) : null);
        const removed = await exec("docker", ["volume", "rm", name], {allowFailure: true, cleanup, ...(env ? {env} : {})});
        if (generation && removed.code !== 0) { throw new Error(`Volume ${name} removal failed; generation preserved.`); }
    }

    async function databaseTaskAttempts(ownerId, issue, kind, {isComplete = () => false} = {}) {
        const roles = ["database-task", "copy-task"];
        const ids = new Set();
        for (const role of roles) {
            const listed = await exec("docker", ["ps", "-aq", "--filter", `label=${configuration.labelPrefix}installation=${ownerId}`,
                "--filter", `label=${configuration.labelPrefix}issue=${issue}`, "--filter", `label=${configuration.labelPrefix}kind=${kind}`, "--filter", `label=${configuration.labelPrefix}role=${role}`]);
            for (const id of listed.stdout.split(/\s+/).filter(Boolean)) { ids.add(id); }
        }
        const attempts = new Set();
        for (const id of ids) {
            const item = await inspectResource("container", id);
            if (!item) { continue; }
            const labels = item.labels;
            const role = labels?.[`${configuration.labelPrefix}role`];
            if (!roles.includes(role) || labels?.[`${configuration.labelPrefix}template`]
                || !labelsMatch(labels, resourceLabels({installationId: ownerId, attemptId: labels?.[`${configuration.labelPrefix}attempt`], role, issue, kind}))) {
                throw new Error("Database task candidate identity is ambiguous.");
            }
            const attempt = labels[`${configuration.labelPrefix}attempt`];
            if (role === "copy-task" || !isComplete(attempt)) { attempts.add(attempt); }
        }
        return [...attempts];
    }

    const COPY_VOLUME_SCRIPT = `
    for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        [ "\${entry##*/}" != '${CONTROL_DIRECTORY}' ] || continue
        cp -a "$entry" "$2/"
    done
    chmod "$(stat -c %a "$1")" "$2"
    chown "$(stat -c %u:%g "$1")" "$2"
    touch -r "$1" "$2"`;

    async function copyVolume(source, target, image, log, {generation, template, installationId: owner} = {}) {
        if (!generation || !template || source !== template.volume || source === target || owner !== generation.labels[`${configuration.labelPrefix}installation`]) {
            throw new Error("Copy requires confirmed source publication and target generation.");
        }
        await assertTemplateCopySource(template, owner);
        const attachments = await volumeAttachments(target);
        if (attachments.status !== "ok" || attachments.containers.length) { throw new Error("Copy target is attached or cannot be inspected."); }
        let labels = [];
        if (generation) {
            if (generation.name !== target) { throw new Error("Copy target does not match its generation."); }
            await assertGeneration(generation);
            labels = Object.entries(resourceLabels({...completionMarker(generation).generation, role: "copy-task"}))
                .flatMap(([key, value]) => ["--label", `${key}=${value}`]);
        }
        await exec("docker", [
            "run", "--rm", "--network", "none", "--user", "0",
            ...labels,
            "--mount", `type=volume,source=${source},target=/source,readonly`,
            "--mount", `type=volume,source=${target},target=/target`,
            "--entrypoint", "sh", image, "-ec", COPY_VOLUME_SCRIPT, "copy-volume", "/source", "/target",
        ], {log, ...(generation ? {env: taskEnvironment(generation)} : {})});
    }

    async function assertTemplateCopySource(template, ownerId, {cleanup = false} = {}) {
        const source = await inspectVolume(template.volume, {cleanup});
        if (source.status !== "present" || !publicationMatches(template, source.volume, ownerId)) {
            throw new Error("Template copy source generation is not confirmed.");
        }
        const attached = await volumeAttachments(template.volume, {cleanup});
        if (attached.status !== "ok" || attached.containers.length) { throw new Error("Template copy source is attached or cannot be inspected."); }
    }

    async function inspectVolume(name, {cleanup = false} = {}) {
        try {
            const item = await inspectResource("volume", name, {cleanup});
            return item ? {status: "present", volume: {name, createdAt: item.created, labels: item.labels}} : {status: "absent"};
        } catch (error) { return {status: "error", reason: error.message}; }
    }

    async function volumeAttachments(name, {cleanup = false} = {}) {
        try {
            // -a includes stopped containers: they still own a mount reference.
            const listed = await exec("docker", ["ps", "-aq", "--filter", `volume=${name}`], {cleanup});
            const ids = listed.stdout.split(/\s+/).filter(Boolean);
            if (!ids.length) { return {status: "ok", containers: []}; }
            const inspected = await Promise.all(ids.map(id => inspectResource("container", id, {cleanup})));
            if (inspected.some(item => !item)) { throw new Error("Attached container disappeared during inspection."); }
            const containers = inspected.map(item => item.value);
            return {status: "ok", containers: containers.filter(item => item.Mounts.some(mount => mount.Type === "volume" && mount.Name === name))};
        } catch (error) {
            return {status: "error", reason: error.message};
        }
    }

    function markerCommand(volume, image, script, readonly = false) {
        const generation = completionMarker(volume).generation;
        const labels = resourceLabels({...generation, role: "copy-task"});
        return ["run", "--rm", "-i", "--network", "none", "--user", "0",
            ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
            "--mount", `type=volume,source=${volume.name},target=/target${readonly ? ",readonly" : ""}`,
            "--entrypoint", "sh", image, "-ec", script];
    }

    async function assertGeneration(volume) {
        const current = await inspectVolume(volume.name);
        if (current.status !== "present" || JSON.stringify(completionMarker(current.volume)) !== JSON.stringify(completionMarker(volume))) {
            throw new Error(`Volume generation changed: ${volume.name}`);
        }
    }

    async function readCompletion(volume, image) {
        try {
            await assertGeneration(volume);
            const result = await exec("docker", markerCommand(volume, image, `
                test ! -L /target/${CONTROL_DIRECTORY}
                test ! -L /target/${COMPLETION_FILE}
                if test -e /target/${COMPLETION_FILE}; then
                    test -f /target/${COMPLETION_FILE}
                    printf 'present\\n'
                    cat /target/${COMPLETION_FILE}
                else
                    printf 'absent\\n'
                fi`, true), {env: taskEnvironment(volume)});
            if (result.stdout === "absent") { return {status: "ok", marker: null}; }
            if (!result.stdout.startsWith("present\n")) { throw new Error("Invalid completion marker response."); }
            let marker;
            try { marker = JSON.parse(result.stdout.slice("present\n".length)); } catch { throw new Error("Malformed completion marker."); }
            if (marker?.version !== 1 || !marker.generation || typeof marker.generation !== "object" || Array.isArray(marker.generation)) {
                throw new Error("Malformed completion marker.");
            }
            return {status: "ok", marker};
        } catch (error) {
            return {status: "error", reason: error.message};
        }
    }

    async function publishCompletion(volume, image, log) {
        await assertGeneration(volume);
        const input = JSON.stringify(completionMarker(volume));
        await exec("docker", markerCommand(volume, image, `
            test ! -L /target/${CONTROL_DIRECTORY}
            mkdir -p /target/${CONTROL_DIRECTORY}
            temporary=$(mktemp /target/${CONTROL_DIRECTORY}/.complete.XXXXXX)
            trap 'rm -f "$temporary"' EXIT
            cat > "$temporary"
            if test -e /target/${COMPLETION_FILE} || test -L /target/${COMPLETION_FILE}; then
                test ! -L /target/${COMPLETION_FILE}
                cmp -s "$temporary" /target/${COMPLETION_FILE}
            else
                sync "$temporary"
                mv "$temporary" /target/${COMPLETION_FILE}
                sync /target/${CONTROL_DIRECTORY}
            fi`), {input, log, env: taskEnvironment(volume)});
    }

    async function recognizeVolume(name, options) {
        const inspection = await inspectVolume(name);
        if (inspection.status !== "present") { return classifyResource({...options, inspection}); }
        const attachments = await volumeAttachments(name);
        const initial = classifyResource({...options, inspection, attachments});
        const labels = inspection.volume.labels;
        // Never mount an unverified or legacy volume just to search for a marker.
        if (labels[`${configuration.labelPrefix}protocol`] !== "1" || !labelsMatch(labels, options.expected ?? {})
            || labels[`${configuration.labelPrefix}installation`] !== (options.installationId ?? options.expected?.[`${configuration.labelPrefix}installation`])
        ) {
            return initial;
        }
        if (!options.expected?.[`${configuration.labelPrefix}role`] || !options.expected[`${configuration.labelPrefix}kind`]
            || !(options.expected[`${configuration.labelPrefix}issue`] || options.expected[`${configuration.labelPrefix}template`])) { return initial; }
        const completion = await readCompletion(inspection.volume, options.image);
        if (completion.status !== "ok") { return {status: "inspection-error", reason: completion.reason, mayRecreate: false}; }
        return classifyResource({...options, inspection, attachments, marker: completion.marker});
    }


    async function containerRunning(project, service) {
        const result = await exec("docker", [
            "ps", "--filter", `label=com.docker.compose.project=${project}`,
            "--filter", `label=com.docker.compose.service=${service}`,
            "--format", "{{.Names}}",
        ], {allowFailure: true});
        return result.code === 0 && result.stdout.length > 0;
    }

    async function assertDatabaseMount(worktree, issue, kind, edgeEnabled, {allowAbsent = true} = {}) {
        const model = await composeModel(worktree, issue, kind, edgeEnabled);
        assertApplicationConnection(dependencies.git, configuration, worktree, model, kind);
        const binding = databaseBinding(configuration, model, issue, kind);
        await mountedDatabase(worktree, issue, kind, edgeEnabled, binding, allowAbsent);
        return binding;
    }

    async function mountedDatabase(worktree, issue, kind, edgeEnabled, binding, allowAbsent) {
        const selected = await compose(worktree, issue, kind, edgeEnabled, ["ps", "-aq", binding.service], {allowFailure: true});
        if (selected.code !== 0) { throw new Error("Cannot inspect PostgreSQL container selection."); }
        const ids = selected.stdout.split(/\s+/).filter(Boolean);
        if (!ids.length && allowAbsent) { return null; }
        if (ids.length !== 1 || !/^[a-f0-9]{12,64}$/.test(ids[0])) { throw new Error("Cannot confirm PostgreSQL container."); }
        const item = await inspectResource("container", ids[0]);
        if (!item || item.labels["com.docker.compose.project"] !== projectName(issue, kind)
            || item.labels["com.docker.compose.service"] !== binding.service
            || !databaseMountMatches(configuration, item.value.Mounts, kind, binding.name, binding)) {
            throw new Error("PostgreSQL container volume binding mismatch; data preserved.");
        }
        const paths = managementPaths(worktree), state = readRegistry(paths), environment = findEnvironment(state, issue);
        await dependencies.teardown.assertCurrentResource(item, issue, state.installationId, environment);
        return item;
    }

    async function databaseEndpoint(worktree, issue, kind, edgeEnabled, volume, image) {
        const model = await composeModel(worktree, issue, kind, edgeEnabled, {env: imageEnvironment(kind, image)});
        const binding = databaseBinding(configuration, model, issue, kind);
        const item = await mountedDatabase(worktree, issue, kind, edgeEnabled, binding, false);
        if (binding.name !== volume || !item.value.State.Running) { throw new Error("Cannot confirm running PostgreSQL container and volume."); }
        const service = model.services[binding.service];
        const application = model.services[configuration.stack.services[kind].application];
        const networkKey = applicationNetwork(application, service);
        const name = model.networks?.[networkKey]?.name ?? `${projectName(issue, kind)}_${networkKey}`;
        const endpoint = item.value.NetworkSettings?.Networks?.[name];
        if (!endpoint?.NetworkID || !endpoint.EndpointID || !net.isIPv4(endpoint.IPAddress) || endpoint.GlobalIPv6Address) {
            throw new Error("Cannot confirm a unique IPv4 endpoint for PostgreSQL.");
        }
        const network = await inspectResource("network", endpoint.NetworkID);
        if (network?.value.Name !== name || network.value.Containers?.[item.id]?.IPv4Address?.split("/")[0] !== endpoint.IPAddress) {
            throw new Error("PostgreSQL network endpoint changed.");
        }
        const password = application.environment?.[binding.application.passwordEnvironment];
        const templateKey = binding.template?.passwordEnvironment;
        const templatePassword = templateKey ? process.env[templateKey] ?? service.environment?.[templateKey] : undefined;
        return {id: item.id, endpoint: endpoint.EndpointID, network: network.id, address: endpoint.IPAddress,
            image: item.value.Image, password, templatePassword,
            ...(configuration.version === 2 ? {connection: applicationConnection(configuration, model, kind)} : {})};
    }
    async function databaseVolumeMounted(worktree, issue, kind, edgeEnabled, volume) {
        try { return (await assertDatabaseMount(worktree, issue, kind, edgeEnabled, {allowAbsent: false})).name === volume; }
        catch { return false; }
    }

    async function containersForIssue(issue) {
        const result = await exec("docker", ["ps", "-a", "--filter", `label=${configuration.labelPrefix}issue=${issue}`, "--format", "{{.Names}}"], {allowFailure: true});
        return result.code === 0 ? result.stdout.split("\n").filter(Boolean) : [];
    }

    async function runningContainersForIssue(issue) {
        const result = await exec("docker", ["ps", "--filter", `label=${configuration.labelPrefix}issue=${issue}`, "--format", "{{.Names}}"], {allowFailure: true});
        return result.code === 0 ? result.stdout.split("\n").filter(Boolean) : [];
    }

    async function portsUsedByIssue(issue, installationId, environment, kind = null) {
        if (!installationId) { throw new Error("Port ownership requires an installation identity."); }
        const {inspectIssueContainers, assertOwnedResource, assertCurrentGeneration} = dependencies.teardown;
        const snapshot = await inspectIssueContainers(issue);
        if (snapshot.inspectionErrors.length) { throw new Error("Cannot inspect port ownership."); }
        const ports = [];
        for (const item of snapshot.containers) {
            if (!item.value.State.Running || kind && item.labels["com.docker.compose.project"] !== projectName(issue, kind)) { continue; }
            // Foreign candidates still occupy their ports; they never grant an exemption.
            if (item.labels[`${configuration.labelPrefix}installation`] && item.labels[`${configuration.labelPrefix}installation`] !== installationId) { continue; }
            await assertOwnedResource(item, issue, installationId, environment);
            if (item.labels[`${configuration.labelPrefix}protocol`] === "1") { await assertCurrentGeneration(item, issue, installationId, environment, kind ?? item.labels[`${configuration.labelPrefix}kind`]); }
            const bindingsByPort = item.value.NetworkSettings?.Ports;
            if (!bindingsByPort || typeof bindingsByPort !== "object") { throw new Error("Cannot inspect container port bindings."); }
            for (const bindings of Object.values(bindingsByPort)) {
                if (bindings !== null && !Array.isArray(bindings)) { throw new Error("Invalid container port bindings."); }
                for (const binding of bindings ?? []) {
                    const port = Number(binding.HostPort);
                    if (!Number.isInteger(port) || port < 1 || port > 65535) { throw new Error("Invalid container host port."); }
                    ports.push(port);
                }
            }
        }
        return [...new Set(ports)];
    }

    async function isPortFree(port) {
        return new Promise(resolve => {
            const server = net.createServer();
            server.once("error", () => {
                resolve(false);
            });
            server.once("listening", () => {
                server.close(() => resolve(true));
            });
            server.listen({host: "127.0.0.1", port, exclusive: true});
        });
    }

    function availableMemoryMb() {
        try {
            const text = readFileSync("/proc/meminfo", "utf8");
            const match = text.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
            return match ? Math.floor(Number(match[1]) / 1024) : null;
        } catch {
            return null;
        }
    }

    async function httpAlive(url) {
        try {
            const response = await fetch(url, {redirect: "manual", signal: AbortSignal.timeout(3000)});
            return response.status < 500;
        } catch {
            return false;
        }
    }

    async function waitForHttp(url, {attempts = 40, delayMs = 1500} = {}) {
        for (let attempt = 0; attempt < attempts; attempt++) {
            if (await httpAlive(url)) {
                return true;
            }
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
        return false;
    }

    async function labeledValues(kind) {
        const result = await exec("docker", [
            ...(kind === "ps" ? ["ps", "-a"] : [kind, "ls"]), "--filter", `label=${configuration.labelPrefix}issue`, "--format", `{{.Label "${configuration.labelPrefix}issue"}}`,
        ], {allowFailure: true});
        if (result.code !== 0) { throw new Error(`Cannot list ${kind} issue candidates: ${result.stderr.trim()}`); }
        return result.stdout.split("\n").map(line => line.trim()).filter(line => /^[1-9]\d*$/.test(line)).map(Number);
    }

    async function labeledIssues() {
        const values = new Set([
            ...await labeledValues("ps"),
            ...await labeledValues("volume"),
            ...await labeledValues("network"),
        ]);
        return [...values].sort((a, b) => a - b);
    }

    function imageTag(worktree, kind) {
        const inputs = configuration.stack.imageInputs[kind];
        const hash = inputs.length === 1 ? hashTree(path.join(worktree, inputs[0]))
            : createHash("sha256").update(JSON.stringify(inputs.map(file => [file, hashTree(path.join(worktree, file))]))).digest("hex");
        return renderTemplate(configuration.stack.imageTag[kind], {kind, hash: hash.slice(0, 16)});
    }
    async function imageExists(tag) { return (await exec("docker", ["image", "inspect", tag], {allowFailure: true})).code === 0; }
    async function databaseImage(worktree, kind, issue, edgeEnabled = false) {
        const model = await composeModel(worktree, issue, kind, edgeEnabled);
        const {service} = databaseBinding(configuration, model, issue, kind);
        const image = model.services[service].image;
        if (!image) { throw new Error("PostgreSQL service requires an image."); }
        return image;
    }
    function imageEnvironment(kind, image) { return {[configuration.stack.imageEnvironment[kind]]: image}; }
    function readinessAddress(issue, kind) {
        return renderTemplate(configuration.stack.readiness[kind], {issue, alias: configuration.naming.envAlias(issue),
            ...Object.fromEntries(Object.entries(configuration.ports(issue)).map(([key, value]) => [`port.${key}`, value]))});
    }
    async function readiness({issue, kind = "dev"}) { return waitForHttp(readinessAddress(issue, kind)); }
    return {withVariantOverlay, pendingTestImport, composeInvocation, composeArguments, composeEnvironment, compose, composeModel, dependencyRuntime, containerRunning, inspectResource, inspectVolume, ensureVolume, removeVolume, volumeLabels, copyVolume, assertTemplateCopySource, publishCompletion, readCompletion, recognizeVolume, readDatabaseGeneration, setDatabaseGeneration, prepareEnvironmentIdentity, readEnvironmentIdentity, validateEnvironmentIdentity, environmentFingerprint, databaseTaskAttempts, isPortFree, portsUsedByIssue, labeledIssues, runningContainersForIssue, availableMemoryMb, databaseImage, imageTag, imageExists, imageEnvironment, readiness, readinessAddress, waitForHttp, databaseVolumeMounted, assertDatabaseMount, databaseEndpoint, volumeAttachments, containersForIssue, COPY_VOLUME_SCRIPT};
}
