import {readFileSync, writeFileSync, readdirSync, existsSync, lstatSync, openSync, fsyncSync, closeSync} from "node:fs";
import {unlink} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import process from "node:process";
import path from "node:path";
import {renderTemplate} from "./config.mjs";
import {expectedConnection} from "./postgresql.mjs";
import {templateIdentityFromGit, templateInputsFromGit} from "./template-key.mjs";

export function createTemplates(dependencies, configuration) {
    const {docker} = dependencies;
    const {chooseBase, gcCandidates, safeDirectory} = dependencies.git;
    const {withLock, withLockSlot} = dependencies.lock;
    const {AbortError, assertLocksHeld, assertNotAborted, isAborted, heldLock} = dependencies.signals;
    const {beginPhase, phase} = dependencies.progress;
    const {exec} = dependencies.exec;
    const {atomicWrite, installationId: getInstallationId, readRegistry, worktreeIssueNames} = dependencies.registry;
    const {resourceLabels, hasResourceIdentity, labelsMatch} = dependencies.resources;
    const {checkpointedEffect} = dependencies.checkpoints;
    const {ATTEMPT_ENV, attemptToken, attemptPath, buildDirectory, saveAttempt, readAttempts, publicationMatches, assertAttemptVolume,
        stopAttemptProcesses, stopAttemptContainers, attemptProcesses, assertBuildDirectory, removeBuildDirectory, removeAttemptJournal, generationOf} = dependencies.resource_attempts;

    const templateIdentity = (root, commit, kind) => templateIdentityFromGit(dependencies.git, configuration, root, commit, kind);

    async function run(command, args, options = {}) {
        try {
            return await exec(command, args, options);
        } catch (error) {
            assertLocksHeld();
            if (error instanceof AbortError) { throw error; }
            // stdout/stderr may contain console input or credential diagnostics.
            throw new Error(`${command} failed; see private build log.`, {cause: error});
        }
    }

    function readJson(filename) {
        if (!lstatSync(filename).isFile() || lstatSync(filename).isSymbolicLink()) {
            throw new Error("State must be a regular file.");
        }
        return JSON.parse(readFileSync(filename, "utf8"));
    }

    function readTemplates(paths) {
        if (!existsSync(paths.templates)) {
            return [];
        }
        return readdirSync(paths.templates).filter(name => /^(dev|test)-[a-f0-9]{64}\.json$/.test(name)).flatMap(name => {
            let item;
            try { item = readJson(path.join(paths.templates, name)); } catch (error) {
                if (error.code === "ENOENT") { return []; } // Another key may invalidate its missing volume.
                throw error;
            }
            if (item.version !== 1 || !["dev", "test"].includes(item.kind) || !/^[a-f0-9]{64}$/.test(item.key) || name !== `${item.kind}-${item.key}.json` || item.volume !== configuration.templateVolumeName(item.kind, item.key) || !/^[a-f0-9]{40}$/.test(item.commit) || Number.isNaN(Date.parse(item.createdAt))) {
                throw new Error("Invalid template metadata; refusing catalog operation.");
            }
            return [item];
        });
    }

    function templateOperations() {
        return {
            inspect: name => docker.inspectVolume(name, {cleanup: true}),
            attachments: name => docker.volumeAttachments(name, {cleanup: true}),
            create: docker.ensureVolume,
            command: run,
            git: (cwd, args, options = {}) => run("git", args, {cwd, ...options}),
            isAncestor: async (cwd, ancestor, descendant) => {
                const result = await exec("git", ["merge-base", "--is-ancestor", ancestor, descendant], {cwd, allowFailure: true});
                if (![0, 1].includes(result.code)) { throw new Error("Cannot inspect template commit ancestry."); }
                return result.code === 0;
            },
            publish: atomicWrite,
            invalidate: async filename => {
                assertLocksHeld();
                await unlink(filename);
                const directory = openSync(path.dirname(filename), "r");
                try { fsyncSync(directory); } finally { closeSync(directory); }
            },
            removeVolume: (name, generation) => docker.removeVolume(name, {generation, cleanup: true}),
            stopProcesses: stopAttemptProcesses, stopContainers: stopAttemptContainers, processes: attemptProcesses,
            removeDirectory: removeBuildDirectory, removeJournal: removeAttemptJournal,

        };
    }

    async function inspected(ops, name) {
        const result = await ops.inspect(name);
        if (result.status === "absent") { return null; }
        if (result.status !== "present") { throw new Error(`Cannot inspect template volume ${name}: ${result.reason}`); }
        return result.volume;
    }

    async function detached(ops, name) {
        const result = await ops.attachments(name);
        if (result.status !== "ok") { throw new Error(`Cannot inspect template attachments: ${result.reason}`); }
        if (result.containers.length) { throw new Error("Template is attached to a container; refusing copy/removal."); }
    }

    async function quiesce(ops, attempt) {
        assertLocksHeld();
        await ops.stopProcesses(attempt);
        await ops.stopContainers(attempt);
        if ((await ops.processes(attempt)).length) { throw new Error("Template attempt is still active."); }
    }

    async function removeAttemptFiles(paths, attempt, ops) {
        assertLocksHeld();
        assertBuildDirectory(paths, attempt);
        const worktree = path.join(buildDirectory(paths, attempt), "source");
        const env = {...process.env, [ATTEMPT_ENV]: attemptToken(attempt)};
        if (existsSync(path.join(worktree, ".git"))) {
            await ops.git(paths.main, ["worktree", "remove", "--force", worktree], {cleanup: true, env});
        }
        // A killed Git cleanup may have deleted .git first. The owned attempt
        // directory is still removable; Git cannot validate that partial worktree.
        await ops.removeDirectory(paths, attempt);
        await ops.git(paths.main, ["worktree", "prune"], {cleanup: true, env});
        if (existsSync(attemptPath(paths, attempt))) { await ops.removeJournal(paths, attempt); }
    }

    async function withDatabasePreparation(paths, callback, lease = null) {
        const slots = [0, 1].map(index => path.join(paths.locks, `database-preparation-${index}.lock`));
        const catalog = path.join(paths.locks, "template-catalog.lock");
        if (lease) {
            if (!slots.includes(lease.filename) || heldLock(lease.filename) !== lease) { throw new Error("Invalid database preparation lease."); }
            heldLock(catalog).assertHeld();
            return callback(lease);
        }
        const waiting = beginPhase("database-preparation-slot-wait");
        try {
            return await withLockSlot(slots, slot => {
                waiting("ok", {resource: slot.filename});
                return phase("database-preparation", () => withLock(catalog, "shared", () => callback(slot)));
            });
        } finally { waiting("failed"); }
    }

    function withTemplateCopy(paths, key, callback) {
        if (!/^[a-f0-9]{64}$/.test(key)) { throw new Error("Invalid template copy key."); }
        heldLock(path.join(paths.locks, "template-catalog.lock")).assertHeld();
        return withLock(path.join(paths.locks, `copy-${key}.lock`), "exclusive", callback);
    }

    async function buildTemplate(paths, commit, kind, notify = () => { /* No-op by default. */ }, {observe = async () => { /* Test checkpoint. */ }, preparationLease = null} = {}) {
        const ops = templateOperations();
        const {identity, adapterSeed} = templateInputsFromGit(dependencies.git, configuration, paths.main, commit, kind);
        const installationId = await getInstallationId(paths);
        return withDatabasePreparation(paths, async () => {
            const result = await withLock(path.join(paths.locks, `template-${identity.key}.lock`), "exclusive", () =>
                buildTemplateLocked(paths, identity, kind, installationId, ops, observe, notify, adapterSeed));
            // A published source can be attached by a legitimate reader. Wait for
            // its copy lease only after releasing this key's builder lease.
            return withTemplateCopy(paths, identity.key, async () => {
                const current = await inspected(ops, identity.volume);
                if (!current || !publicationMatches(result, current, installationId)) { throw new Error("Published template generation changed."); }
                await detached(ops, identity.volume);
                return result;
            });
        }, preparationLease);
    }

    async function buildForIssue(paths, issue, notify, {branch} = {}) {
        const number = configuration.assertIssue(issue);
        const environment = dependencies.registry.findEnvironment(readRegistry(paths), number);
        const assigned = environment?.branch ?? environment?.creation?.branch;
        if (assigned && branch && branch !== assigned) {
            throw new Error(`Issue ${number} is assigned to ${assigned}. Omit --branch or select the assigned branch.`);
        }
        const commit = dependencies.git.issueCommit(paths.main, number, assigned ?? branch);
        const templates = [];
        for (const kind of ["dev", "test"].filter(kind => configuration.templates.kinds[kind])) {
            templates.push(await buildTemplate(paths, commit, kind, notify));
        }
        return {commit, templates};
    }

    async function performBuild(paths, identity, base, installationId, ops, observe, notify, adapterSeed) {
        const started = Date.now();
        const binding = expectedConnection(dependencies.git, configuration, paths.main, identity.kind, identity.commit);
        const password = process.env[binding.template.passwordEnvironment];
        if (!password) { throw new Error("Missing declared PostgreSQL template password."); }
        const id = randomUUID();
        const project = `${renderTemplate(configuration.templates.projectName, identity)}-${id}`;
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) { throw new Error("Invalid template Compose project name."); }
        const attempt = {version: 1, id, installationId, identity: {...identity, project}};
        const resource = {installationId, attemptId: attempt.id, role: "template", kind: identity.kind, templateKey: identity.key};
        const buildRoot = safeDirectory(paths.main, path.relative(paths.main, buildDirectory(paths, attempt)));
        const worktree = path.join(buildRoot, "source");
        const logs = safeDirectory(paths.main, `${configuration.worktreesDirectory}/state/template-logs`);
        const log = path.join(logs, `${identity.kind}-${identity.key}-${attempt.id}.log`);
        writeFileSync(log, "", { mode: 0o600, flag: "wx" });
        saveAttempt(paths, attempt);
        const composeFile = path.join(buildRoot, "compose.json");
        const seed = configuration.templates.kinds[identity.kind].seedComposeFile;
        const seedFile = adapterSeed ? path.join(buildRoot, "seed.yaml") : seed && path.join(worktree, seed);
        const image = renderTemplate(configuration.templates.imageTag, identity);
        const commandEnv = {...process.env, [ATTEMPT_ENV]: attemptToken(attempt),
            MULTIENV_TEMPLATE_PASSWORD: password, [configuration.stack.imageEnvironment[identity.kind]]: image};
        delete commandEnv.COMPOSE_PROJECT_NAME;
        const verify = async () => {
            const volume = await inspected(ops, identity.volume);
            if (!volume) { throw new Error("Template volume disappeared."); }
            assertAttemptVolume(attempt, volume);
            return volume;
        };
        const command = async (args, options = {}) => {
            await verify();
            return ops.command("docker", args, {cwd: paths.main, log, env: commandEnv, ...options});
        };
        const composeArgs = ["compose", "--project-directory", worktree, "-p", project,
            ...(seedFile ? ["-f", seedFile] : []), "-f", composeFile];
        const compose = (args, options = {}) => command([...composeArgs, ...args], {...options, env: {...options.env, ...commandEnv}});
        let failure = null;
        try {
            await ops.git(paths.main, ["worktree", "add", "--detach", worktree, identity.commit], {env: commandEnv, log});
            assertLocksHeld();
            if (adapterSeed) { writeFileSync(seedFile, adapterSeed, {mode: 0o600, flag: "wx"}); }
            writeFileSync(composeFile, JSON.stringify(composeDefinition(binding, identity, resource)), {mode: 0o600, flag: "wx"});
            await checkpointedEffect("template-create", async () => {
                await ops.create(identity.volume, resourceLabels(resource));
                return verify();
            }, volume => {
                attempt.generation = generationOf(volume);
                saveAttempt(paths, attempt);
            }, observe);
            if (base) { await copyTemplateBase(paths, base, identity, installationId, resource, attempt, ops, command); }
            if (seedFile) {
                const names = (await compose(["--profile", "*", "config", "--services"], {log: undefined})).stdout.split(/\s+/).filter(Boolean);
                const definition = composeDefinition(binding, identity, resource, names);
                writeFileSync(composeFile, JSON.stringify(definition), {mode: 0o600});
            }
            await assertBuildStack(ops, composeArgs, commandEnv, worktree, binding, identity, resource);
            await compose(["up", "-d", "--wait", binding.service]);
            await dependencies.commands.run("templateSeed", {
                paths, issue: null, worktree, kind: identity.kind, image, log, cold: !base, templateVolume: identity.volume,
                compose, composeModel: async () => JSON.parse((await compose(["--profile", "*", "config", "--format", "json"], {log: undefined})).stdout),
                environment: commandEnv, assertActive: assertLocksHeld,
                variables: {projectName: project, templateAttempt: attempt.id},
            });
            await compose(["down", "--remove-orphans"]);
            await detached(ops, identity.volume);
            const volume = await verify();
            const metadata = { ...identity, generation: generationOf(volume), createdAt: new Date().toISOString(), baseKey: base?.key ?? null, durationMs: Date.now() - started };
            const destination = path.join(paths.templates, `${identity.kind}-${identity.key}.json`);
            await checkpointedEffect("template-publication", () => ops.publish(destination, `${JSON.stringify(metadata, null, 2)}\n`), () => {
                attempt.published = true;
                saveAttempt(paths, attempt);
            }, observe);
        } catch (error) {
            failure = error;
        }
        const publication = {item: null};
        const warnings = [];
        try {
            await cleanupTemplateBuild(paths, identity, installationId, attempt, ops, verify, observe, publication);
        } catch (error) {
            if (error instanceof AbortError || isAborted()) { failure = failure instanceof AbortError ? failure : error; }
            else { warnings.push(error.message); }
        }
        return finishTemplateBuild(paths, identity, installationId, attempt, ops, notify, publication.item, failure, warnings, log);
    }

    function environmentReferences(records, worktrees) {
        if (records.version !== 1 || !Array.isArray(records.environments)) {
            throw new Error("Invalid environment registry; refusing template GC.");
        }
        const registeredIssues = new Set(records.environments.map(item => String(item.issue)));
        if (worktrees.some(name => !registeredIssues.has(String(name)))) {
            throw new Error("Unregistered issue worktree exists; refusing template GC.");
        }
        return records.environments.flatMap(item => {
            // An entry recorded only by an unfinished creation/move intent has never
            // started infrastructure or selected templates; it must not block GC.
            // Once activation begins, missing references still fail closed.
            if (!item.runtimeMode && !item.templates && !item.activation && !item.infrastructureAttempted
                && ["creation", "move"].some(field => item[field])) { return []; }
            const valid = value => /^[a-f0-9]{64}$/.test(value) || (["prepared", "test", "full"].includes(item.runtimeMode) && value === null);
            if (!item.templates || !valid(item.templates.dev) || !valid(item.templates.test)) {
                throw new Error("Unknown environment template references; refusing GC.");
            }
            return [item.templates.dev, item.templates.test].filter(value => value !== null);
        });
    }

    async function collectTemplates(paths) {
        const installationId = await getInstallationId(paths);
        return withLock(path.join(paths.locks, "template-catalog.lock"), "exclusive", async () => {
            const used = environmentReferences(readRegistry(paths), worktreeIssueNames(paths));
            const ops = templateOperations();
            const removed = [];
            for (const item of gcCandidates(readTemplates(paths), used)) {
                const volume = await inspected(ops, item.volume);
                if (volume) {
                    if (!publicationMatches(item, volume, installationId)) { throw new Error("Template publication generation or ownership mismatch."); }
                    await detached(ops, item.volume);
                    await docker.removeVolume(item.volume, {generation: volume});
                }
                await ops.invalidate(path.join(paths.templates, `${item.kind}-${item.key}.json`));
                removed.push(item.key);
            }
            return removed;
        });
    }

    // Older v2 publications recorded the database but omitted the role. Only
    // use them as incremental sources when the original commit proves both.
    function compatibleBase(root, item, target) {
        if (item.kind !== target.kind || item.database !== target.database) { return null; }
        if (item.databaseRole !== undefined) { return item.databaseRole === target.databaseRole ? item : null; }
        if (configuration.version !== 2) { return null; }
        try {
            const {template} = expectedConnection(dependencies.git, configuration, root, item.kind, item.commit);
            if (template.database === item.database && template.role === target.databaseRole) {
                return {...item, databaseRole: template.role};
            }
        } catch { /* Missing historical expectations require a fresh build. */ }
        return null;
    }

    async function buildTemplateLocked(paths, identity, kind, installationId, ops, observe, notify, adapterSeed) {
        const templates = readTemplates(paths);
        const existing = templates.find(item => item.key === identity.key);
        const attempts = readAttempts(paths, identity.key, installationId);
        const volume = await inspected(ops, identity.volume);
        const warnings = [];
        const warn = error => {
            if (error instanceof AbortError) { throw error; }
            if (isAborted()) { throw new AbortError(); }
            warnings.push(error.message);
            notify({kind, key: identity.key, status: "warning", message: error.message});
        };
        if (existing && (existing.database !== identity.database || existing.databaseRole !== identity.databaseRole)) {
            throw new Error("Published template database identity mismatch.");
        }
        if (existing && volume) { return reusePublishedTemplate(paths, identity, kind, installationId, ops, existing, volume, attempts, warn, warnings, notify); }
        const seed = configuration.templates.kinds[kind].seedComposeFile;
        if (typeof seed === "string" && dependencies.git.gitOptional(paths.main, "cat-file", "-t", `${identity.commit}:${seed}`) !== "blob") {
            throw new Error(`Missing ${kind.toUpperCase()} seed Compose file "${seed}" at template commit ${identity.commit}. Publish from a compatible base or update the issue branch to a base containing this file.`);
        }
        if (existing) {
            await observe("publication:before-invalidate");
            await ops.invalidate(path.join(paths.templates, `${kind}-${identity.key}.json`));
            if (existsSync(path.join(paths.templates, `${kind}-${identity.key}.json`))) { throw new Error("Old publication was not invalidated."); }
            await observe("publication:after-invalidate");
        }
        if (volume) { await removeUnfinishedTemplate(identity, volume, attempts, installationId, ops); }
        for (const attempt of attempts) {
            await quiesce(ops, attempt);
            await removeAttemptFiles(paths, attempt, ops);
        }
        const bases = [];
        for (const item of templates) {
            if (item.key === identity.key) { continue; }
            const candidate = await inspected(ops, item.volume);
            if (candidate && !publicationMatches(item, candidate, installationId)) { throw new Error("Base template publication generation mismatch."); }
            const base = candidate && compatibleBase(paths.main, item, identity);
            if (base) { bases.push(base); }
        }
        const ancestors = new Set();
        for (const item of bases) {
            if (await ops.isAncestor(paths.main, item.commit, identity.commit)) { ancestors.add(item.commit); }
        }
        const base = chooseBase(identity, bases, ancestor => ancestors.has(ancestor));
        notify({ kind, key: identity.key, status: base ? "incremental" : "cold" });
        return performBuild(paths, identity, base, installationId, ops, observe, notify, adapterSeed);
    }

    async function reusePublishedTemplate(paths, identity, kind, installationId, ops, existing, volume, attempts, warn, warnings, notify) {
        if (!publicationMatches(existing, volume, installationId)) { throw new Error("Template publication generation or ownership mismatch."); }
        for (const attempt of attempts) {
            try {
                await quiesce(ops, attempt);
                await removeAttemptFiles(paths, attempt, ops);
            } catch (error) { warn(error); }
            if ((await ops.processes(attempt)).length) { throw new Error("Published template still has active attempt processes."); }
        }
        const current = await inspected(ops, identity.volume);
        if (!current || !publicationMatches(existing, current, installationId)) { throw new Error("Published template generation changed during cleanup."); }
        assertNotAborted();
        notify({kind, key: identity.key, status: "reused"});
        return warnings.length ? {...existing, warnings} : existing;
    }

    async function removeUnfinishedTemplate(identity, volume, attempts, installationId, ops) {
        const attempt = attempts.find(item => item.id === volume.labels?.[`${configuration.labelPrefix}attempt`])
            ?? attempts.find(item => item.legacyCreation?.name === volume.name && item.legacyCreation.createdAt === volume.createdAt);
        const owner = attempt ?? {version: 1, id: volume.labels?.[`${configuration.labelPrefix}attempt`], installationId, identity};
        // Missing journal is not permission to adopt an old generation.
        assertAttemptVolume(owner, volume);
        await quiesce(ops, owner);
        await detached(ops, identity.volume);
        const current = await inspected(ops, identity.volume);
        if (current) {
            assertAttemptVolume({...owner, generation: owner.generation ?? (hasResourceIdentity(volume.labels) ? generationOf(volume) : void 0)}, current);
            await ops.removeVolume(identity.volume, current);
            if (await inspected(ops, identity.volume)) { throw new Error("Unfinished template volume was not removed."); }
        }
    }

    async function cleanupTemplateBuild(paths, identity, installationId, attempt, ops, verify, observe, publication) {
        let published = null;
        assertLocksHeld();
        const volume = await inspected(ops, identity.volume);
        const item = readTemplates(paths).find(candidate => candidate.key === identity.key);
        if (item && volume && publicationMatches(item, volume, installationId)) { published = item; publication.item = item; }
        if (item && !published) { throw new Error("Publication cannot attest the current generation; refusing cleanup."); }
        if (volume) { assertAttemptVolume(attempt, volume); }
        await quiesce(ops, attempt);
        if (volume) {
            if (!published) { await detached(ops, identity.volume); }
            const current = await verify();
            if (!published) {
                await removeTemplateVolume(ops, identity, current);
            }
        }
        await observe("template-cleanup:before-files");
        await removeAttemptFiles(paths, attempt, ops);
        await observe("template-cleanup:after-files");
        return published;
    }

    async function copyTemplateBase(paths, base, identity, installationId, resource, attempt, ops, command) {
        return withTemplateCopy(paths, base.key, async () => {
            const source = await inspected(ops, base.volume);
            if (!source || !publicationMatches(base, source, installationId)) { throw new Error("Base template generation changed."); }
            await detached(ops, base.volume);
            const labels = Object.entries(resourceLabels({...resource, role: "copy-task"})).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
            try {
                await command(["run", "--rm", "--network", "none", "--user", "0", ...labels, "--mount", `type=volume,source=${base.volume},target=/source,readonly`, "--mount", `type=volume,source=${identity.volume},target=/target`, "--entrypoint", "sh", identity.image, "-ec", docker.COPY_VOLUME_SCRIPT, "copy-volume", "/source", "/target"]);
            } finally {
                await ops.stopContainers(attempt, {onlyRoles: ["copy-task"]});
                await detached(ops, base.volume);
            }
        });
    }

    async function finishTemplateBuild(paths, identity, installationId, attempt, ops, notify, published, failure, warnings, log) {
        if (failure instanceof AbortError || isAborted()) {
            const error = failure instanceof AbortError ? failure : new AbortError();
            error.buildLog = path.relative(paths.main, log);
            throw error;
        }
        if (!published) {
            const error = failure ?? new Error("Template publication was not confirmed.");
            error.buildLog = path.relative(paths.main, log);
            if (warnings.length) { error.message += ` Cleanup incomplete: ${warnings.join("; ")}`; }
            throw error;
        }
        if (failure) { warnings.push(failure.message); }
        const current = await inspected(ops, identity.volume);
        if (!current || !publicationMatches(published, current, installationId)) { throw new Error("Published template generation changed during cleanup."); }
        if ((await ops.processes(attempt)).length) { throw new Error("Published template still has active attempt processes."); }
        assertNotAborted();
        for (const message of warnings) { notify({kind: identity.kind, key: identity.key, status: "warning", message}); }
        return warnings.length ? {...published, warnings} : published;
    }

    async function removeTemplateVolume(ops, identity, generation) {
        await ops.removeVolume(identity.volume, generation);
        if (await inspected(ops, identity.volume)) { throw new Error("Template volume removal was not confirmed."); }
    }

    function composeDefinition(binding, identity, resource, seedServices = []) {
        const labels = resourceLabels({...resource, role: "template-task"});
        return {
            services: {...Object.fromEntries(seedServices.map(name => [name, {labels}])), [binding.service]: {
                labels, image: identity.image,
                environment: {POSTGRES_DB: binding.template.database, POSTGRES_USER: binding.template.role,
                    POSTGRES_PASSWORD: `\${MULTIENV_TEMPLATE_PASSWORD:?missing template password}`, PGPORT: String(binding.application.port)},
                networks: {default: {aliases: [binding.application.host]}},
                volumes: [{type: "volume", source: "template-data", target: binding.mountPath}],
                healthcheck: {test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-p", String(binding.application.port),
                    "-U", binding.template.role, "-d", binding.template.database], interval: "1s", timeout: "3s", retries: 60},
            }},
            volumes: {"template-data": {external: true, name: identity.volume}},
            networks: {default: {labels}},
        };
    }

    async function assertBuildStack(ops, args, env, cwd, binding, identity, resource) {
        const rendered = await ops.command("docker", [...args, "--profile", "*", "config", "--format", "json"], {env, cwd});
        const model = JSON.parse(rendered.stdout), database = model.services?.[binding.service];
        const labels = resourceLabels({...resource, role: "template-task"});
        const mounts = database?.volumes ?? [];
        if (!database || database.image !== identity.image || mounts.length !== 1 || mounts[0].target !== binding.mountPath
            || mounts[0].source !== "template-data" || mounts[0].read_only
            || model.volumes?.["template-data"]?.name !== identity.volume || !model.volumes["template-data"].external
            || !labelsMatch(model.networks?.default?.labels, labels) || model.networks.default.external
            || Object.keys(model.networks).some(name => name !== "default")
            || Object.values(model.volumes).some(volume => !volume.external)
            || Object.values(model.services).some(service => !labelsMatch(service.labels, labels) || service.network_mode || service.ports?.length)) {
            throw new Error("Template Compose stack does not match the confirmed attempt.");
        }
    }

    async function gc(paths) {
        return {removed: await collectTemplates(paths)};
    }

    return {readTemplates, environmentReferences, collectTemplates, buildTemplate, buildForIssue, gc, withDatabasePreparation, withTemplateCopy, templateIdentity};
}
