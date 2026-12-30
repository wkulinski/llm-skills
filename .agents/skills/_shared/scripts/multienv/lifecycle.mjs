import {composerAutoloadPresent} from "./installers.mjs";
import {validateInitializationSteps} from "./database.mjs";
import {composeOperation, composePreview, dependencyOperation} from "./compose-invocation.mjs";
import {privateVolumesForActivation, recordedResourceModel} from "./teardown.mjs";
import {databaseBinding} from "./postgresql.mjs";
import {prepareAgentDirectories, removeExternalCmmRuntime} from "./agent-runtime.mjs";
import {createHooks} from "./hooks.mjs";
import {samePath} from "./git.mjs";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";

import {rm} from "node:fs/promises";

import path from "node:path";

import process from "node:process";

import {randomUUID} from "node:crypto";


export function createLifecycle(dependencies, configuration) {
    const { exec } = dependencies.exec;
    const docker = dependencies.docker;
    const commands = dependencies.commands;
    const configurationHooks = createHooks(configuration);
    const git = dependencies.git;
    const naming = dependencies.naming;
    const plans = dependencies.plans;
    const {capabilities, baseRef, launcherName} = configuration;
    const launch = command => launcherName ? `${launcherName} ${command}` : command;
    const registry = dependencies.registry;
    const {databaseState, ensureDatabaseCredentials, reconcileDatabaseLocked, recoverFailedEmptyLocked} = dependencies.database;
    const {withInitialization} = dependencies.initialization;
    const { withLock } = dependencies.lock;
    const {phase, progressLog, withLifecycleProgress} = dependencies.progress;
    const { preparePhpactorConfig } = dependencies.phpactor;
    const { withDatabasePreparation, withTemplateCopy } = dependencies.templates;
    const {resourceLabels, labelsMatch, completionMarker} = dependencies.resources;
    const {checkpointedEffect} = dependencies.checkpoints;
    const {assertNotAborted, assertLocksHeld, heldLock, AbortError, isAborted} = dependencies.signals;
    const {issueResources, inspectIssueContainers, issueContainerStatus, assertTestProjectOwned, assertOwnedResource, assertCurrentResource, resourceGeneration, sameGeneration, actOnResource, directoryEvidence, withinApprovedDirectory} = dependencies.teardown;
    const {privateWorkers, stopPrivateWorkers} = dependencies.teardown_runtime;
    const {stopIndexProcesses, withIndexPriority} = dependencies.index_control;
    const {discoverAttemptProcesses, stopAttemptProcesses, stopAttemptContainers} = dependencies.resource_attempts;
    const {withActivationAttempt} = dependencies.activation;

     



    const edge = dependencies.edge;
    const {buildTemplate, environmentReferences, readTemplates} = dependencies.templates;

    async function ensureProjectImage(context, step) {
        if (await docker.imageExists(context.image)) { return {tag: context.image, built: false}; }
        if (!commands.selected("ensureImage", context.kind).length) { throw new Error(`Missing project command: ensureImage (required because the ${context.kind.toUpperCase()} image is absent locally).`); }
        await commands.run("ensureImage", context, step);
        if (!await docker.imageExists(context.image)) { throw new Error(`Project image build did not produce ${context.image}.`); }
        return {tag: context.image, built: true};
    }

    function stackContext(paths, worktree, issue, kind, edgeEnabled, options = {}) {
        const state = registry.readRegistry(paths), environment = registry.findEnvironment(state, issue);
        return {paths, worktree, issue, kind, edgeEnabled, owner: state.installationId,
            generation: environment?.runtimeResources?.[kind] ?? null, assertActive: assertNotAborted, ...options};
    }

    const BUILD_LOG_DIRECTORY = "var/agent/logs";
    const ENVIRONMENT_JSON = "var/agent/env.json";

    function notifyEvent(notify, event) {
        notify(event);
    }

    function worktreePath(paths, issue) {
        return path.join(paths.worktrees, naming.envAlias(issue));
    }

    function worktreeBranch(worktree) {
        return git.currentBranch(worktree);
    }

    function worktreeForBranch(paths, branch) {
        return git.worktreeList(paths.main).find(entry => entry.branch === `refs/heads/${branch}`)?.path ?? null;
    }

    function planEntriesForIssue(root, issue) {
        return capabilities.plans ? plans.plansForIssue(plans.planEntries(root), issue) : [];
    }

    const {issueTitle, issueState, mergedPullRequest, pullRequest, assignIssue} = dependencies.github;

    async function optionalGitHub(action, warnings) {
        try { return await action(); }
        catch (error) {
            if (isAborted()) { throw error; }
            warnings.push(error.message);
            return null;
        }
    }

    async function resolveBranch(paths, issue, options, notify) {
        const snapshot = options.gitSnapshot ?? await git.fetchSnapshot(paths.main);
        const prefix = "refs/remotes/origin/";
        const branches = [...new Set([
            ...git.issueBranches(paths.main, issue).filter(item => item.local).map(item => item.name),
            ...[...snapshot.refs.keys()].filter(ref => ref.startsWith(prefix) && configuration.matchesBranch(ref.slice(prefix.length), issue)).map(ref => ref.slice(prefix.length)),
        ])].sort().map(name => ({name}));
        let branch = options.branch ?? null;
        if (!branch && branches.length > 1) {
            throw new Error(`Multiple issue branches: ${branches.map(item => item.name).join(", ")}. Use --branch.`);
        }
        if (!branch) {
            branch = branches[0]?.name ?? null;
        }
        if (!branch) {
            const title = await issueTitle(paths, issue);
            if (!title) {
                throw new Error(`Cannot read the title of issue ${issue}; provide --branch explicitly.`);
            }
            branch = naming.branchName(issue, title);
            notifyEvent(notify, {step: "branch", branch, created: true});
        }
        if (!configuration.matchesBranch(branch, issue)) {
            throw new Error(`Invalid branch for issue ${issue}. Retry with --branch ${naming.branchName(issue, "topic")} or another matching name.`);
        }
        const active = worktreeForBranch(paths, branch);
        if (active) {
            throw new Error(`Branch ${branch} is already checked out in ${active}.`);
        }
        const local = git.branchExists(paths.main, branch);
        const remote = snapshot.refs.get(`refs/remotes/origin/${branch}`);
        const warnings = [];
        if (!local && !remote) {
            git.git(paths.main, "branch", branch, snapshot.base);
            warnings.push(`Created ${branch} from ${configuration.baseRef}.`);
            return {branch, target: branch, head: snapshot.base, kind: "new_branch", warnings, created: true};
        }
        if (!local) {
            return {branch, target: `origin/${branch}`, head: remote, kind: "remote_only", warnings, created: false};
        }
        return {branch, target: branch, warnings, created: false};
    }



    function coldDatabaseReason(worktree, baseCommit) {
        return naming.migrationChanges(git.diffNameStatus(worktree, baseCommit, "HEAD"));
    }

    async function prepareVolumes(paths, issue, kind, template, {cold, log, supportOnly = false}) {
        const state = {};
        await registry.installationId(paths);
        const worktree = worktreePath(paths, issue);
        const lease = heldLock(registry.issueLock(paths, issue));
        const edgeEnabled = runtimeConfig(paths).tailscaleEnabled;
        const binding = await docker.assertDatabaseMount(worktree, issue, kind, edgeEnabled);
        const model = await docker.composeModel(worktree, issue, kind, edgeEnabled, {profiles: ["*"]});
        for (const [name, {name: volume, labels = {}}] of privateVolumesForActivation(configuration, model, issue, kind)) {
            const isDatabase = name === binding.volumeKey;
            if (isDatabase && supportOnly) { continue; }
            if (await reuseIssueVolume(paths, worktree, issue, kind, name, volume, template, lease, state, binding)) { continue; }
            const attemptId = randomUUID();
            const identity = {
                installationId: await registry.installationId(paths), attemptId, issue, kind,
                role: isDatabase ? (cold ? "database-empty" : "database-copy") : "environment",
            };
            const ownedLabels = {...labels, ...resourceLabels(identity),
                "com.docker.compose.project": naming.projectName(issue, kind), "com.docker.compose.volume": name};
            await registry.checkpointAttempt(paths, issue, {
                id: attemptId, installationId: identity.installationId, operation: "create-volume",
                volume, identity, applicationExposed: false, templateKey: template.key, databaseImage: template.image,
            });
            if (isDatabase) {
                const database = {stage: cold ? "credentials-pending" : "copying", origin: cold ? "empty" : "template", templateKey: template.key, databaseImage: template.image, identity, applicationExposed: false, ...(cold ? {initializationSteps: {}} : {})};
                Object.assign(state, {db: database});
                // Persist intent before volume creation/copy, not after preparing TEST.
                await registry.checkpointDatabase(paths, issue, kind, state.db, template.key);
            }
            await docker.ensureVolume(volume, ownedLabels);
            const created = await docker.inspectVolume(volume);
            if (created?.status !== "present" || !labelsMatch(created.volume.labels, ownedLabels)) {
                throw new Error(`Cannot confirm created volume generation: ${volume}`);
            }
            await registry.checkpointAttempt(paths, issue, {
                ...registry.findEnvironment(registry.readRegistry(paths), issue).attempts[attemptId],
                generation: isDatabase ? completionMarker(created.volume).generation : {name: volume, createdAt: created.volume.createdAt},
                creationConfirmed: true,
            });
            if (isDatabase) {
                state.db = {...state.db, generation: created.volume};
                await registry.checkpointDatabase(paths, issue, kind, state.db, template.key);
                docker.setDatabaseGeneration(worktree, issue, kind, created.volume);
            }
            if (isDatabase && !cold) {
                await checkpointedEffect("database-copy", async () => {
                    await withTemplateCopy(paths, template.key, async () => {
                        await docker.assertTemplateCopySource(template, identity.installationId);
                        try {
                            await phase("database-copy", () => docker.copyVolume(template.volume, volume, template.image, log, {generation: created.volume, template, installationId: identity.installationId}), {resource: volume, kind});
                        } finally {
                            const attempt = registry.findEnvironment(registry.readRegistry(paths), issue).attempts[attemptId];
                            await stopAttemptContainers(attempt, {onlyRoles: ["copy-task"]});
                            await docker.assertTemplateCopySource(template, identity.installationId, {cleanup: true});
                        }
                        await docker.publishCompletion(created.volume, template.image, log);
                    });
                }, async () => {
                    state.db = {...state.db, stage: "credentials-pending"};
                    await registry.checkpointDatabase(paths, issue, kind, state.db, template.key);
                });
            }
        }
        return state;
    }

    async function startDatabase(paths, worktree, issue, kind, edgeEnabled, image, log) {
        const validate = async () => {
            const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
            if (kind === "test") { await assertTestProjectOwned(issue, registry.readRegistry(paths).installationId, environment); }
            return docker.validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, environment.runtimeResources?.[kind]);
        };
        const start = () => docker.compose(worktree, issue, kind, edgeEnabled, ["up", "-d", "--wait", configuration.stack.services[kind].database], {env: docker.imageEnvironment(kind, image), log});
        await docker.assertDatabaseMount(worktree, issue, kind, edgeEnabled);
        await validate();
        let result;
        try { result = await start(); } catch (error) {
            if (error instanceof AbortError || isAborted() || error.code === "COMPOSE_PORT_CONFLICT") { throw error; }
            const template = await recoverFailedEmptyLocked(paths, issue, kind, {lease: heldLock(registry.issueLock(paths, issue)), image});
            if (!template) { throw error; }
            await withDatabasePreparation(paths, () => prepareVolumes(paths, issue, kind, template, {cold: true, log}));
            await validate();
            result = await start();
        }
        // A mount mismatch after creation must never trigger database recovery.
        await docker.assertDatabaseMount(worktree, issue, kind, edgeEnabled, {allowAbsent: false});
        return result;
    }

    function databaseInitialization(context) {
        const {paths, issue, kind} = context;
        const state = databaseState(paths, issue, kind);
        const steps = state?.initializationSteps;
        validateInitializationSteps(steps);
        if (state?.identity?.role === "database-copy" || state?.origin === "template" || state?.copied === true) {
            return {...context, cold: false, templateCopy: true};
        }
        async function checkedState() {
            const current = databaseState(paths, issue, kind);
            if (state?.generation && state.identity) {
                if (current?.generation?.createdAt !== state.generation.createdAt || current?.identity?.attemptId !== state.identity.attemptId) {
                    throw new Error("Database generation changed during initialization.");
                }
                return current;
            }
            const legacy = state?.legacyVolume;
            const volume = legacy?.name && await docker.inspectResource("volume", legacy.name);
            if (!volume || !legacy.createdAt || volume.created !== legacy.createdAt || current?.legacyVolume?.createdAt !== legacy.createdAt
                || current.legacyVolume.name !== legacy.name || current.identity) {
                throw new Error("Legacy database generation is unconfirmed; data preserved.");
            }
            const records = registry.readRegistry(paths);
            await assertCurrentResource(volume, issue, records.installationId, registry.findEnvironment(records, issue));
            return current;
        }
        // An absent journal keeps the caller's cold policy. Record only steps
        // actually selected and executed, without reconstructing past commands.
        return {...context, cold: steps === undefined ? context.cold : true, initializationSteps: steps,
            async beginInitializationStep(key) {
                const current = await checkedState();
                if (current.initializationSteps?.[key] === "in-progress") { throw new Error("Database initialization step or generation is unconfirmed; data preserved."); }
                await registry.checkpointDatabase(paths, issue, kind, {...current, initializationSteps: {...current.initializationSteps, [key]: "in-progress"}});
            },
            async completeInitializationStep(key) {
                const current = await checkedState();
                await registry.checkpointDatabase(paths, issue, kind, {
                    ...current, initializationSteps: {...current.initializationSteps, [key]: true},
                });
            },
        };
    }

    async function prepareProjectDatabase(paths, worktree, issue, kind, edgeEnabled, log, step, image = docker.imageTag(worktree, kind)) {
        const changes = coldDatabaseReason(worktree, git.mergeBase(worktree, "HEAD", configuration.baseRef));
        const template = {key: null, image: await docker.databaseImage(worktree, kind, issue, edgeEnabled)};
        await step(`database-${kind}-volumes`, () => prepareVolumes(paths, issue, kind, template, {cold: true, log}));
        await commands.run("prepareDatabase", databaseInitialization(stackContext(paths, worktree, issue, kind, edgeEnabled, {image, log, cold: changes.changed})), step);
        return changes;
    }

    async function prepareDatabases(paths, worktree, issue, baseCommit, notify, log, kinds = ["dev", "test"], step = (_stage, action) => action()) {
        if (!capabilities.templates) {
            const states = {};
            for (const kind of kinds) {
                await docker.assertDatabaseMount(worktree, issue, kind, false);
                states[kind] = await prepareProjectDatabase(paths, worktree, issue, kind, false, log, step);
            }
            return {templates: {}, cold: Object.values(states).some(state => state.changed),
                reasons: [...new Set(Object.values(states).flatMap(state => state.files))], states};
        }
        const changes = coldDatabaseReason(worktree, baseCommit);
        const templates = {};
        const states = {};
        await withDatabasePreparation(paths, async preparationLease => {
            if (kinds.includes("test")) { await assertTestProjectOwned(issue, registry.readRegistry(paths).installationId, registry.findEnvironment(registry.readRegistry(paths), issue)); }
            await stopIssueTasks(paths, issue, await registry.installationId(paths), registry.findEnvironment(registry.readRegistry(paths), issue), {kinds});
            for (const kind of kinds) {
                const template = await step(`database-${kind}-template`, () => buildTemplate(paths, baseCommit, kind, event => notifyEvent(notify, event), {preparationLease}));
                templates[kind] = template.key;
                states[kind] = (await step(`database-${kind}-volumes`, () => prepareVolumes(paths, issue, kind, template, {cold: changes.changed, log}))).db;
                await registry.upsertEnvironment(paths, {issue, templates: {...registry.findEnvironment(registry.readRegistry(paths), issue)?.templates, [kind]: template.key}});
            }
        });
        return {templates, cold: changes.changed, reasons: changes.files, states};
    }

    async function prepareDevDatabases(paths, worktree, issue, notify, log, step) {
        const baseCommit = git.mergeBase(worktree, "HEAD", baseRef);
        const previous = registry.findEnvironment(registry.readRegistry(paths), issue);
        const kinds = ["dev"];
        const databases = await prepareDatabases(paths, worktree, issue, baseCommit, notify, log, kinds, step);
        return {
            databases,
            templates: {dev: null, test: null, ...previous?.templates, ...databases.templates},
        };
    }

    function runtimeConfig(paths, {activation = false} = {}) {
        const config = registry.readConfig(paths);
        if (config.tailscaleEnabled && !edge.enabled) {
            const reason = "Saved edge configuration is enabled but the project configuration disables edge; migrate the configuration before activation.";
            if (activation) { throw new Error(reason); }
            return {...config, tailscaleEnabled: false, warnings: [reason]};
        }
        return config;
    }

    async function ensureEdgeStarted(paths, config, log) {
        if (!edge.enabled || !config.tailscaleEnabled) {
            return;
        }
        const ready = await edge.edgeReady(paths);
        if (!ready.ready) {
            throw new Error("Tailscale is enabled but no auth key or saved node state exists. Check the multienv edge configuration.");
        }
        await edge.startEdge(paths, log);
    }

    async function startDev(paths, issue, worktree, edgeEnabled, image, log, step, cold) {
        const environment = {env: docker.imageEnvironment("dev", image), log};
        await step("database-dev-start", () => startDatabase(paths, worktree, issue, "dev", edgeEnabled, image, log));
        await step("database-dev-credentials", () => ensureDatabaseCredentials(paths, worktree, issue, "dev", edgeEnabled, image));
        await docker.validateEnvironmentIdentity(worktree, issue, "dev", edgeEnabled, registry.findEnvironment(registry.readRegistry(paths), issue).runtimeResources?.dev);
        await step("services-dev", () => docker.compose(worktree, issue, "dev", edgeEnabled, ["up", "-d", "--remove-orphans"], environment));
        await commands.run("devDependencies", databaseInitialization(stackContext(paths, worktree, issue, "dev", edgeEnabled, {image, log, cold})), step);
    }


    function readEnvJson(worktree) {
        const filename = path.join(worktree, ENVIRONMENT_JSON);
        return existsSync(filename) ? JSON.parse(readFileSync(filename, "utf8")) : {};
    }

    function writeEnvironmentJson(worktree, issue, details) {
        const filename = path.join(worktree, ENVIRONMENT_JSON);
        mkdirSync(path.dirname(filename), {recursive: true});
        registry.atomicWrite(filename, `${JSON.stringify({version: 1, issue, worktree, ...details}, null, 2)}\n`);
    }

    function ensureBuildLog(paths, issue) {
        if (progressLog()) { return progressLog(); }
        const directory = path.join(paths.main, BUILD_LOG_DIRECTORY);
        mkdirSync(directory, {recursive: true, mode: 0o700});
        return path.join(directory, `env-${issue}-${Date.now()}.log`);
    }

    async function serveIssues(paths) {
        const environments = registry.readRegistry(paths).environments;
        const running = [];
        if (!configuration.stack.services.dev) { return running; }
        for (const environment of environments) {
            if (!environment.removal && await docker.containerRunning(naming.projectName(environment.issue, "dev"), configuration.stack.services.dev.web)) {
                running.push(environment.issue);
            }
        }
        return running;
    }

    async function refreshServe(paths, edgeEnabled) {
        if (!edgeEnabled) {
            return null;
        }
        return edge.writeServeConfiguration(paths, () => serveIssues(paths));
    }

    async function memoryWarning(paths, config) {
        const available = docker.availableMemoryMb();
        if (available === null || available >= config.memoryWarnMb) {
            return null;
        }
        const environments = registry.readRegistry(paths).environments;
        const running = [];
        for (const environment of environments) {
            if ((await docker.runningContainersForIssue(environment.issue)).length > 0) {
                running.push(environment.issue);
            }
        }
        const suffix = running.length ? ` Running environments: ${running.map(issue => naming.envAlias(issue)).join(", ")}.` : "";
        return `Available memory ${available} MiB is below ${config.memoryWarnMb} MiB.${suffix} Run ${launch("down <n>")} to free memory.`;
    }

    function checkPorts(paths, issue, kind = "dev") {
        return dependencies.port_admission.checkPorts(configuration, registry, docker, paths, issue, kind);
    }

    async function cleanupCandidates(paths, inspectDocker = true, warnings = null) {
        const environments = registry.readRegistry(paths).environments;
        const candidates = [];
        for (const environment of environments) {
            const reasons = environment.removal ? ["unfinished removal"] : [];
            const read = action => warnings ? optionalGitHub(action, warnings) : action();
            const merged = await read(() => mergedPullRequest(paths, environment.branch));
            if (merged) { reasons.push(`merged pull request #${merged.number}`); }
            if ((await read(() => issueState(paths, environment.issue))) === "CLOSED") { reasons.push("closed issue"); }
            try {
                if (git.tracksOwnRemoteBranch(paths.main, environment.branch) && !(await git.remoteBranchExists(paths.main, environment.branch))) {
                    reasons.push("remote branch deleted");
                }
            } catch (error) {
                if (!warnings) { throw error; }
                warnings.push(`Cleanup candidates incomplete for issue ${environment.issue}: ${error.message}`);
            }
            if (reasons.length > 0) {
                candidates.push({type: "environment", issue: environment.issue, reasons});
            }
        }
        const known = new Set(environments.map(item => Number(item.issue)));
        for (const issue of inspectDocker && (capabilities.dev || capabilities.test) ? await docker.labeledIssues() : []) {
            if (!known.has(issue)) {
                candidates.push({type: "orphan", issue, reasons: ["labeled resources without registry entry"]});
            }
        }
        try {
            if (!capabilities.templates) { return candidates; }
            const used = environmentReferences(registry.readRegistry(paths), registry.worktreeIssueNames(paths));
            for (const item of git.gcCandidates(readTemplates(paths), used)) {
                candidates.push({type: "template", kind: item.kind, key: item.key, reasons: ["unused template"]});
            }
        } catch {
        // A broken catalog is reported by gc; listing commands stay read-only.
        }
        return candidates;
    }

    async function safetyReasons(paths, issue, worktree, branch) {
        const reasons = [];
        const dirty = git.statusEntries(worktree);
        if (dirty.length > 0) {
            const sample = dirty.slice(0, 5).map(line => line.slice(3));
            reasons.push(`${dirty.length} uncommitted change(s): ${sample.join(", ")}`);
        }
        const head = git.headOid(worktree);
        let remote;
        try { remote = await git.confirmedRemoteTip(paths.main, branch); }
        catch (error) { reasons.push(`Cannot confirm remote branch history: ${error.message}`); }
        if (remote) {
            if (!git.isAncestor(worktree, head, remote)) {
                const count = git.gitOptional(worktree, "rev-list", "--count", `${remote}..HEAD`) ?? "?";
                reasons.push(`${count} unpushed commit(s)`);
            }
        } else if (remote === null) {
            try {
                const pr = await pullRequest(paths, branch);
                const merged = pr?.state === "MERGED" && pr.headRefOid === head ? pr : await mergedPullRequest(paths, branch, head);
                if (!merged) { reasons.push("local HEAD is not the head of a merged pull request"); }
            } catch (error) {
                if (isAborted()) { throw error; }
                reasons.push(`No GitHub evidence: ${error.message}`);
            }
        }
        const entries = [...planEntriesForIssue(worktree, issue), ...planEntriesForIssue(paths.main, issue)];
        for (const plan of entries) {
            const execution = plans.planExecution(plan.content);
            if (execution.next) { reasons.push(`plan has unfinished work package ${execution.next}`); }
            else if (execution.invalid) { reasons.push(`cannot verify the Execution section of ${plan.relative}`); }
        }
        return reasons;
    }

    function stashConflictFiles(worktree) {
        const entries = git.statusEntries(worktree);
        return entries.map(line => line.slice(3).trim()).filter(Boolean).slice(0, 20);
    }

    async function removeWorktree(paths, worktree, {approval, excluded = [], log, cleanup} = {}) {
        await exec("git", ["worktree", "remove", "--force", worktree], {cwd: paths.main, allowFailure: true});
        if (existsSync(worktree)) {
            assertLocksHeld();
            try { await rm(worktree, {recursive: true, force: true}); }
            catch (error) { await recoverWorktreePermissions(paths, worktree, {approval, excluded, log, cleanup}, error); }
            await exec("git", ["worktree", "remove", "--force", worktree], {cwd: paths.main, allowFailure: true});
        }
        if (git.worktreeList(paths.main).some(entry => samePath(entry.path, worktree))) { throw new Error(`Worktree registration remains: ${worktree}`); }
        if (existsSync(worktree)) { throw new Error(`Worktree remains: ${worktree}`); }
    }

    function changedFiles(root) {
        return git.statusEntries(root).map(line => line.slice(3));
    }

    function stashMessage(issue) { return `multienv: przeniesienie do issue ${issue}`; }

    // Snapshots include ignored-independent tracked and untracked changes, with Git
    // doing the quoting. They let retry prove application without applying twice.
    function moveSnapshot(root) {
        const files = git.gitRaw(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean);
        return git.digest([...new Set(files)].sort().map(relative => {
            const filename = path.join(root, relative);
            if (!existsSync(filename)) { return [relative, null]; }
            const info = lstatSync(filename);
            return [relative, info.isSymbolicLink() ? `symlink:${readlinkSync(filename)}` : git.digest(readFileSync(filename).toString("base64")), info.mode & 0o777];
        }));
    }

    async function moveIsApplied(paths, worktree, intent) {
        if (git.git(worktree, "ls-files", "--unmerged")) { return false; }
        const patch = git.gitRaw(paths.main, "diff", "--binary", `${intent.stash}^1`, intent.stash);
        if (patch) {
            const result = await exec("git", ["apply", "--check", "--reverse", "-"], {cwd: worktree, input: patch, allowFailure: true});
            if (result.code !== 0) { return false; }
        }
        const untracked = git.gitOptional(paths.main, "rev-parse", "--verify", `${intent.stash}^3`);
        if (!untracked) { return true; }
        return git.gitRaw(paths.main, "ls-tree", "-rz", untracked).split("\0").filter(Boolean).every(entry => {
            const [meta, relative] = entry.split("\t"), filename = path.join(worktree, relative);
            return existsSync(filename) && !lstatSync(filename).isSymbolicLink() && git.git(worktree, "hash-object", "--", relative) === meta.split(" ")[2];
        });
    }

    function stashesByToken(root, token) {
        return git.gitRaw(root, "stash", "list", "--format=%H %gs").split("\n")
            .filter(line => line.split(" ").slice(1).includes(token)).map(line => line.split(" ")[0]);
    }

    async function moveChangesToWorktree(paths, worktree, issue, observe = async () => { return; }) {
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        let intent = environment?.move;
        if (intent && intent.stage !== "complete") {
            if (intent.worktree !== worktree) { throw new Error("Move target differs from recorded intent; stash preserved."); }
            // Recover the specific stash even if the process died before recording its SHA.
            if (!intent.stash) { intent = await recoverMoveStash(paths, issue, intent); }
            if (intent.stage === "applied") {
            // A durable applied checkpoint proves we must never reapply, even
            // when the user subsequently edits the destination.
                await registry.checkpointIntent(paths, issue, "move", {stage: "complete"});
                return intent.files;
            }
            if (await moveIsApplied(paths, worktree, intent)) {
                await registry.checkpointIntent(paths, issue, "move", {stage: "complete"});
                return intent.files;
            }
            if (moveSnapshot(worktree) !== intent.before) {
            // Partial or conflicting application never authorizes reset/clean.
                throw new Error(`Interrupted move to ${worktree} needs confirmation; stash ${intent.stash} preserved. Nothing was overwritten.`);
            }
        } else {
            const files = changedFiles(paths.main);
            if (!files.length) { return []; }
            const own = changedFiles(worktree);
            if (own.length) { throw new Error(`Cannot move changes to ${worktree}: it has its own uncommitted changes (${own.slice(0, 5).join(", ")}). Nothing was moved.`); }
            const token = randomUUID();
            await registry.checkpointIntent(paths, issue, "move", {token, worktree, files, source: moveSnapshot(paths.main), before: moveSnapshot(worktree), stage: "intent", stash: null});
            await git.stashPush(paths.main, `${stashMessage(issue)} ${token}`);
            await observe("move:after-stash");
            // The stash stack is shared with other worktrees and sessions: identify
            // our entry by its token, never by whatever is on top of refs/stash.
            const matches = stashesByToken(paths.main, token);
            if (matches.length !== 1) { throw new Error(`Cannot identify the move stash (token ${token}); both checkouts preserved.`); }
            intent = await registry.checkpointIntent(paths, issue, "move", {stash: matches[0], stage: "stashed"});
        }
        validateExistingWorktree(paths.main, worktree, issue, environment);
        try { await git.stashApply(worktree, intent.stash); }
        catch (error) { throw new Error(`Cannot move changes to ${worktree}; stash ${intent.stash} preserved. Conflicting files: ${changedFiles(worktree).join(", ")}. ${String(error.stderr ?? "").trim()}`); }
        await observe("move:after-apply");
        await registry.checkpointIntent(paths, issue, "move", {stage: "applied", after: moveSnapshot(worktree)});
        // The retained stash is the recovery copy; it is never dropped implicitly.
        await registry.checkpointIntent(paths, issue, "move", {stage: "complete"});
        return intent.files;
    }

    async function finishCreation(paths, issue, worktree, intent, observe, gitSnapshot) {
        const entry = git.worktreeList(paths.main).find(item => samePath(item.path, worktree));
        if (!entry || entry.branch !== `refs/heads/${intent.branch}` || git.headOid(worktree) !== intent.head) {
            throw new Error(`Cannot confirm partial worktree ${worktree}; existing files preserved.`);
        }
        const entries = git.gitRaw(worktree, "ls-tree", "-rz", intent.head).split("\0").filter(Boolean);
        const managed = new Map(entries.map(treeEntry => { const [meta, relative] = treeEntry.split("\t"); return [relative, meta.split(" ")]; }));
        const visit = directory => {
            readdirSync(directory).forEach(name => {
                const filename = path.join(directory, name), relative = path.relative(worktree, filename);
                if (relative === ".git") { return; }
                const info = lstatSync(filename);
                if (info.isDirectory()) {
                    if (![...managed.keys()].some(item => item.startsWith(`${relative}/`))) { throw new Error(`Unconfirmed directory ${relative}; files preserved.`); }
                    visit(filename); return;
                }
                const expected = managed.get(relative);
                if (!expected || (expected[0] === "120000"
                    ? !info.isSymbolicLink() || readlinkSync(filename) !== git.gitRaw(worktree, "show", `${intent.head}:${relative}`)
                    : !info.isFile() || git.git(worktree, "hash-object", "--", relative) !== expected[2] || Boolean(info.mode & 0o111) !== (expected[0] === "100755"))) {
                    throw new Error(`Cannot repair partial checkout: ${relative} contains unconfirmed work. Files preserved.`);
                }
            });
        };
        visit(worktree);
        await exec("git", ["read-tree", intent.head], {cwd: worktree});
        const missing = [...managed.keys()].filter(relative => !existsSync(path.join(worktree, relative)));
        if (missing.length) { await exec("git", ["checkout-index", "-z", "--stdin"], {cwd: worktree, input: `${missing.join("\0")}\0`}); }
        await observe("creation:after-checkout");
        // A checkout created from a pinned SHA needs tracking only at creation.
        if (intent.source === `origin/${intent.branch}` && gitSnapshot?.refs.has(`refs/remotes/${intent.source}`)
            && !git.tracksOwnRemoteBranch(paths.main, intent.branch)) {
            git.git(paths.main, "branch", `--set-upstream-to=${intent.source}`, intent.branch);
        }
        await registry.checkpointIntent(paths, issue, "creation", {stage: "complete"});
    }

    // Resume from the recorded source, but never accept a changed branch tip.
    function resumedBranch(paths, intent) {
        const branch = intent.branch;
        const target = git.branchExists(paths.main, branch) ? branch : (intent.source ?? `origin/${branch}`);
        if (git.git(paths.main, "rev-parse", target) !== intent.head) {
            throw new Error("Branch head differs from creation intent; existing files preserved.");
        }
        return {branch, target, warnings: [], created: false};
    }

    async function createEnvironment(paths, issue, options, notify = () => null) {
        const worktree = worktreePath(paths, issue), observe = options.observe ?? (async () => { return; });
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        let intent = environment?.creation;
        const assigned = environment?.branch ?? intent?.branch;
        if (assigned && options.branch && assigned !== options.branch) {
            throw new Error(`Worktree identity mismatch: issue ${issue} is assigned to ${assigned}.`);
        }
        if (existsSync(worktree) && (!intent || intent.stage === "complete")) { throw new Error(`Worktree ${worktree} already exists.`); }
        const resolved = intent && intent.stage !== "complete" ? resumedBranch(paths, intent) : await resolveBranch(paths, issue, {...options, branch: assigned ?? options.branch}, notify);
        if (!intent || intent.stage === "complete") {
            intent = await registry.checkpointIntent(paths, issue, "creation", {stage: "intent", setupComplete: false, worktree, branch: resolved.branch, source: resolved.target, head: resolved.head ?? git.git(paths.main, "rev-parse", resolved.target)});
        }
        await observe("creation:after-intent");
        if (intent.worktree !== worktree) { throw new Error("Worktree path differs from creation intent."); }
        if (!existsSync(worktree)) {
            const args = ["worktree", "add", "--no-checkout"];
            if (resolved.target.startsWith("origin/")) { args.push("-b", resolved.branch, worktree, intent.head); }
            else { args.push(worktree, resolved.branch); }
            await exec("git", args, {cwd: paths.main});
            await observe("creation:after-worktree");
        }
        await finishCreation(paths, issue, worktree, intent, observe, options.gitSnapshot);
        if (options.updateGit) { await options.updateGit(worktree, resolved.branch, resolved.kind); }
        await prepareWorkspace(paths, issue, worktree, resolved.branch);
        const moved = options.moveChanges ? await moveChangesToWorktree(paths, worktree, issue, observe) : [];
        if (capabilities.plans) { plans.movePlansToWorktree(paths.main, worktree, issue, relative => git.isTracked(paths.main, relative)); }
        await registry.checkpointIntent(paths, issue, "creation", {setupComplete: true});
        return {metadata: resolved, worktree, moved};
    }

    async function prepareWorkspace(paths, issue, worktree, branch) {
        await commands.prepareWorkspace({paths, worktree, issue});
        // Project commands can switch or detach HEAD outside the issue lock.
        if (worktreeBranch(worktree) !== branch) {
            throw new Error(`Branch changed during preparation. Switch back to ${branch} in ${worktree} and retry.`);
        }
    }

    function validateExistingWorktree(main, worktree, issue, environment, requestedBranch) {
        const entry = git.worktreeList(main).find(item => samePath(item.path, worktree));
        if (!entry || lstatSync(worktree).isSymbolicLink() || !existsSync(path.join(worktree, ".git"))) {
            throw new Error(`Directory ${worktree} is not a registered issue worktree; files preserved.`);
        }
        const branch = worktreeBranch(worktree);
        const description = readEnvJson(worktree);
        const assigned = environment?.branch ?? environment?.creation?.branch ?? description.branch;
        if (environment?.worktree && path.resolve(environment.worktree) !== worktree
            || description.issue !== undefined && description.issue !== issue
            || description.worktree !== undefined && description.worktree !== worktree
            || description.branch && description.branch !== assigned) {
            throw new Error(`Inconsistent worktree identity for issue ${issue} in ${worktree}. Files preserved.`);
        }
        if (!branch || !configuration.matchesBranch(branch, issue) || assigned && branch !== assigned) {
            const owner = naming.issueFromBranch(branch);
            const current = branch ? `branch ${branch}${owner ? ` (issue ${owner})` : ""}` : "detached HEAD";
            const hint = assigned && configuration.matchesBranch(assigned, issue)
                ? `Switch back to ${assigned} in ${worktree}.`
                : `In ${worktree}, use a branch matching ${configuration.git.branchName}, for example ${naming.branchName(issue, "topic")}.`;
            throw new Error(`Existing worktree identity conflict for issue ${issue}: ${current}. ${hint}`);
        }
        if (entry.branch !== `refs/heads/${branch}` || requestedBranch && requestedBranch !== branch) {
            throw new Error(`Worktree identity mismatch in ${worktree}. Expected ${branch} for issue ${issue}.`);
        }
        return branch;
    }

    async function existingWorktree(paths, worktree, issue, options) {
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        const branch = validateExistingWorktree(paths.main, worktree, issue, environment, options.branch);
        const intent = environment?.creation;
        if (intent && intent.stage !== "complete") {
            await finishCreation(paths, issue, worktree, intent, options.observe ?? (async () => { return; }), options.gitSnapshot);
        }
        if (options.updateGit) { await options.updateGit(worktree, branch); }
        if (!environment?.runtimeMode) { await restoreEnvironmentDescription(paths, worktree, issue); }
        if (intent && !intent.setupComplete) {
            if (capabilities.plans) { plans.movePlansToWorktree(paths.main, worktree, issue, relative => git.isTracked(paths.main, relative)); }
        }
        await prepareWorkspace(paths, issue, worktree, branch);
        if (intent && !intent.setupComplete) { await registry.checkpointIntent(paths, issue, "creation", {setupComplete: true}); }
        // A manual worktree has no creation record to pin the destination if stash is interrupted.
        if (options.moveChanges && !environment?.branch && !intent) {
            // Persist identity before an interrupted stash can leave a branch-only record.
            if (options.preparing && !environment) { await registry.installationId(paths, {preparing: true}); }
            await registry.upsertEnvironment(paths, {issue, worktree, branch});
        }
        return branch;
    }

    function mainDirtyHint(issue, worktree, dirty) {
        if (dirty.length === 0) {
            return null;
        }
        if (changedFiles(worktree).length > 0) {
            return "Uncommitted main-checkout changes stay in the main checkout; --move-changes requires a clean issue worktree.";
        }
        return `Uncommitted main-checkout changes stay in the main checkout; run ${launch(`up ${issue} --move-changes`)} to move them.`;
    }

    // Worktree preparation deliberately has no Docker dependency.
    async function prepare(paths, issueValue, options = {}, notify = () => null) {
        await commands.validate(paths.main);
        return withLifecycleProgress(paths, naming.assertIssue(issueValue), "prepare", () => withGitUpdate(paths, issueValue, options, notify, (p, i, o, n) => priorityActivation(p, i, "prepare", () => prepareLocked(p, i, o, n), n)));
    }

    async function priorityActivation(paths, issue, kind, callback, notify = () => null) {
        const worktree = worktreePath(paths, issue);
        if (!capabilities.indexing) { return callback(); }
        const enqueue = (generation, state) => phase("index-queue", () => queueIndexBuild(paths, worktree, issue, generation, state));
        return withIndexPriority(worktree, kind, callback, {notify, resumeIndex: enqueue, completeActivation: enqueue});
    }

    async function withGitUpdate(paths, issueValue, options, notify, callback) {
        const result = git.gitUpdateResult();
        let branch = null, worktree = null;
        let currentSnapshot;
        try {
            const response = await callback(paths, issueValue, {...options, gitPreflight: async () => {
                try {
                    const allowOffline = existsSync(worktreePath(paths, issueValue));
                    const snapshot = await phase("git-fetch", () => git.fetchSnapshot(paths.main, {allowOffline}));
                    if (snapshot.code) {
                        result.fetch = "error";
                        currentSnapshot = null;
                        return null;
                    }
                    currentSnapshot = snapshot;
                    result.fetch = "ok"; result.base_sha = snapshot.base;
                    return snapshot;
                } catch (error) { result.fetch = "error"; result.reason = "fetch_failed"; throw error; }
            }, updateGit: async (root, name, kind) => {
                worktree = root; branch = name;
                await phase("git-update", () => git.updateIssueBranch(root, currentSnapshot, name, result, kind));
            }, gitResult: result}, notify);
            if (result.reason === "remote_diverged" || result.reason === "fetch_failed") {
                response.warnings.push(result.message);
            }
            return response;
        } catch (error) {
            if (!result.continued && result.sync === "not_needed") { result.sync = "error"; }
            if (!result.continued) { result.message = `Branch update stopped: ${error.message}`; }
            else { result.message += ` Setup stopped: ${error.message}`; }
            error.gitUpdatePayload = {issue: issueValue, branch, worktree, git_update: result, error: error.message};
            throw error;
        }
    }

    function prepareInfrastructureEnabled(issue) {
        return Object.assign(new Error(`Environment ${issue} has runtime state or an unfinished activation/removal; reconcile that state before prepare can rewrite its files.`), {code: "PREPARE_INFRASTRUCTURE_ENABLED"});
    }

    async function prepareLocked(paths, issueValue, inputOptions = {}, notify = () => null) {
        const issue = naming.assertIssue(issueValue);
        return withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            const worktree = worktreePath(paths, issue);
            const previous = registry.findEnvironment(registry.readRegistry(paths), issue);
            if (previous && !purePrepared(previous) && (previous.runtimeMode || previous.infrastructureAttempted || previous.activation || previous.removal)) {
                throw prepareInfrastructureEnabled(issue);
            }
            const gitSnapshot = await inputOptions.gitPreflight();
            const options = {...inputOptions, gitSnapshot};
            let branch;
            let moved = [];
            if (existsSync(worktree)) {
                branch = await existingWorktree(paths, worktree, issue, {...options, preparing: true});
                const restored = registry.findEnvironment(registry.readRegistry(paths), issue);
                if (restored && !purePrepared(restored) && (restored.runtimeMode || restored.infrastructureAttempted || restored.activation || restored.removal)) { throw prepareInfrastructureEnabled(issue); }
                if (options.moveChanges) {
                    moved = await moveChangesToWorktree(paths, worktree, issue, options.observe);
                }
            } else {
                const result = await createEnvironment(paths, issue, options, notify);
                branch = result.metadata.branch;
                moved = result.moved;
            }
            await registry.installationId(paths, {preparing: true});
            if (capabilities.indexing) { prepareAgentDirectories(worktree); }
            if (configuration.features.phpactor) { await phase("configuration-phpactor", () => preparePhpactorConfig(paths, worktree, {log: progressLog()})); }
            const images = Object.fromEntries(["dev", "test"].filter(kind => capabilities[kind]).map(kind => [kind, docker.imageTag(worktree, kind)]));
            const warnings = [];
            const title = await optionalGitHub(() => issueTitle(paths, issue), warnings);
            await commands.environmentFiles({paths, worktree, issue, edgeEnabled: false, nodeName: null, images, title: title ?? "", runtimeMode: "prepared"});
            const details = {
                branch, worktree, projectBase: naming.projectBase(issue), runtimeMode: "prepared",
                templates: previous?.templates ?? {dev: null, test: null}, createdAt: previous?.createdAt ?? new Date().toISOString(),
            };
            await registry.upsertEnvironment(paths, {issue, ...details});
            writeEnvironmentJson(worktree, issue, details);
            return {issue, ...details, environment: "prepared", warnings, moved_changes: moved, git_update: options.gitResult,
                main_dirty: git.statusEntries(paths.main).map(line => line.slice(3))};
        });
    }

    async function up(paths, issueValue, options = {}, notify = () => null) {
        await commands.validate(paths.main);
        runtimeConfig(paths, {activation: true});
        return withLifecycleProgress(paths, naming.assertIssue(issueValue), "up", () => withGitUpdate(paths, issueValue, options, notify, (p, i, o, n) => priorityActivation(p, i, "up", () => upLocked(p, i, o, n), n)));
    }

    async function upLocked(paths, issueValue, inputOptions = {}, notify = () => null) {
        const issue = naming.assertIssue(issueValue);
        return withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            const config = runtimeConfig(paths, {activation: true});
            const gitSnapshot = await inputOptions.gitPreflight?.();
            const options = {...inputOptions, gitSnapshot};
            const worktree = worktreePath(paths, issue);
            if (!options.gitPreflight && !existsSync(worktree)) { throw new Error("Issue worktree missing; run explicit prepare or up before changing edge configuration."); }
            let resolved;
            let moved = [];
            if (existsSync(worktree)) {
                const branch = await existingWorktree(paths, worktree, issue, options);
                resolved = {branch, target: branch, warnings: [], created: false};
                if (options.moveChanges) {
                    moved = await moveChangesToWorktree(paths, worktree, issue, options.observe);
                }
            } else {
                const result = await createEnvironment(paths, issue, options, notify);
                resolved = result.metadata;
                moved = result.moved;
            }
            const log = ensureBuildLog(paths, issue);
            await registry.upsertEnvironment(paths, {issue, branch: resolved.branch, worktree, projectBase: naming.projectBase(issue)});
            return withActivationAttempt(paths, issue, () => withInitialization(paths, issue, "dev", log, async step => {
                const warnings = [...resolved.warnings];
                const currentDirty = git.statusEntries(paths.main).map(line => line.slice(3));
                if (capabilities.indexing) { prepareAgentDirectories(worktree); }
                await step("configuration", async () => {
                    if (configuration.features.phpactor) { await preparePhpactorConfig(paths, worktree, {log}); }
                    await commands.prepareFiles({paths, worktree, issue, kind: "dev", log}, step);
                });
                await registry.checkpointIntent(paths, issue, "activation", {mode: "full", stage: "intent"});
                await registry.upsertEnvironment(paths, {issue, infrastructureAttempted: true});
                const images = Object.fromEntries(["dev", "test"].filter(kind => capabilities[kind]).map(kind => [kind, docker.imageTag(worktree, kind)]));
                await step("edge", () => ensureEdgeStarted(paths, config, log));
                const nodeName = config.tailscaleEnabled ? await edge.tailnetNodeName(paths) : null;
                await commands.environmentFiles({paths, worktree, issue, kind: "dev", log, edgeEnabled: config.tailscaleEnabled, nodeName, images, title: await optionalGitHub(() => issueTitle(paths, issue), warnings) ?? ""}, step);
                await step("image-dev", () => ensureProjectImage(stackContext(paths, worktree, issue, "dev", config.tailscaleEnabled, {image: images.dev, log}), step));
                await step("ports", () => checkPorts(paths, issue));
                const cache = {kind: "cache", status: "initialized"};
                await step("dependency-caches", () => withLock(registry.cacheLock(paths), "shared", async () => {
                    await commands.run("initializeCaches", stackContext(paths, worktree, issue, "dev", config.tailscaleEnabled, {image: images.dev, log}), step);
                }));
                notifyEvent(notify, cache);
                await step("identity-dev", () => docker.prepareEnvironmentIdentity(paths, worktree, issue, "dev", config.tailscaleEnabled));
                const {databases, templates} = await prepareDevDatabases(paths, worktree, issue, notify, log, step);
                await registry.upsertEnvironment(paths, {
                    issue,
                    branch: resolved.branch,
                    worktree,
                    projectBase: naming.projectBase(issue),
                    templates,
                });
                await startDev(paths, issue, worktree, config.tailscaleEnabled, images.dev, log, step, databases.cold);
                await step("http-dev", async () => {
                    if (!(await docker.readiness({issue, kind: "dev"}))) {
                        throw new Error(`Application did not respond at ${docker.readinessAddress(issue, "dev")}.`);
                    }
                });
                const tailnet = config.tailscaleEnabled ? naming.tailnetAddress(nodeName, issue) : null;
                await step("finalize", () => registry.upsertEnvironment(paths, {issue, runtimeMode: "full"}));
                const details = {
                    runtimeMode: "full",
                    branch: resolved.branch,
                    projectBase: naming.projectBase(issue),
                    projects: {dev: naming.projectName(issue, "dev"), test: naming.projectName(issue, "test")},
                    ports: naming.ports(issue),
                    addresses: {local: naming.localAddress(issue), tailnet},
                    edge: config.tailscaleEnabled,
                    plans: planEntriesForIssue(worktree, issue).map(entry => entry.relative),
                    createdAt: new Date().toISOString(),
                };
                writeEnvironmentJson(worktree, issue, details);
                await refreshServe(paths, config.tailscaleEnabled);
                await registry.checkpointIntent(paths, issue, "activation", {stage: "complete"});
                const memory = await memoryWarning(paths, config);
                if (memory) {
                    warnings.push(memory);
                }
                const assignee = await optionalGitHub(() => assignIssue(paths, issue), warnings) ?? false;
                const result = {
                    issue,
                    ...(options.gitResult ? {git_update: options.gitResult} : {}),
                    worktree,
                    branch: resolved.branch,
                    ...details,
                    main_dirty: currentDirty,
                    main_dirty_hint: mainDirtyHint(issue, worktree, currentDirty),
                    moved_changes: moved,
                    assignee_added: assignee,
                    cold_database: databases.cold,
                    cold_database_reasons: databases.reasons,
                    warnings,
                    log: path.relative(paths.main, log),
                };
                const candidates = await cleanupCandidates(paths, true, warnings);
                result.cleanup_candidates = candidates;
                result.cleanup_hint = candidates.length ? launch("gc --apply") : null;
                return result;
            }));
        });
    }

    async function stopIssueTasks(paths, issue, installationId, environment, {kinds = ["dev", "test"]} = {}) {
        const attempts = new Map();
        async function taskIdentity(kind) {
            const project = naming.projectName(issue, kind);
            let binding = configuration.database?.kinds[kind];
            if (configuration.version === 2) {
                binding = null;
                if (!existsSync(environment?.worktree ?? "")) {
                    if (environment?.databases?.[kind] || environment?.runtimeResources?.[kind]) {
                        binding = databaseBinding(configuration, recordedResourceModel(configuration, environment, issue, kind), issue, kind);
                    }
                } else if (configuration.database && (capabilities[kind] || environment.databases?.[kind] || environment.runtimeResources?.[kind])) {
                    binding = await docker.assertDatabaseMount(environment.worktree, issue, kind, runtimeConfig(paths).tailscaleEnabled);
                }
            }
            return {issue, kind, project, ...(binding?.volumeKey ? {volume: binding.name ?? `${project}_${binding.volumeKey}`} : {})};
        }
        for (const kind of kinds) {
            const identity = await taskIdentity(kind);
            const records = Object.values(environment?.attempts ?? {}).filter(record =>
                record.installationId === installationId && record.identity?.kind === kind);
            const completed = new Set();
            for (const record of records) {
                if (record.applicationExposed === true && record.generation
                    || record.identity.role === "environment" && record.creationConfirmed === true) {
                    completed.add(record.id);
                    continue;
                }
                // Older support-volume journals recorded the intent and labels only.
                if (record.operation !== "create-volume" || record.identity.role !== "environment" || !record.volume) { continue; }
                const current = await docker.inspectResource("volume", record.volume);
                if (current?.labels[`${configuration.labelPrefix}attempt`] === record.id) {
                    await assertCurrentResource(current, issue, installationId, environment);
                    completed.add(record.id);
                }
            }
            const found = await discoverAttemptProcesses(installationId, identity);
            for (const id of await docker.databaseTaskAttempts(installationId, issue, kind, {isComplete: id => completed.has(id)})) {
                attempts.set(id, {id, installationId, identity});
            }
            // Untagged mutating commands block an unfinished attempt.
            for (const {ambiguous, attemptId} of found) {
                if (!ambiguous && attemptId && !completed.has(attemptId)) {
                    attempts.set(attemptId, {id: attemptId, installationId, identity});
                }
            }
            for (const {id} of records) {
                if (!completed.has(id)) { attempts.set(id, {id, installationId, identity}); }
            }
        }
        if (kinds.includes("dev") && environment?.removal?.cleanup) {
            attempts.set(environment.removal.id, {id: environment.removal.id, installationId, nativeOnly: true, identity: await taskIdentity("dev")});
        }
        for (const attempt of attempts.values()) {
            await stopAttemptProcesses(attempt);
            if (!attempt.nativeOnly) { await stopAttemptContainers(attempt, {onlyRoles: ["copy-task"]}); }
        }
    }

    async function stopPrivateTools(paths, issue, worktree, options) {
        if (!capabilities.indexing) { return; }
        const evidence = await privateWorkers(worktree);
        if (evidence.length) { await registry.upsertEnvironment(paths, {issue, privateWorkers: evidence}); }
        await stopPrivateWorkers(worktree, options);
    }

    function purePrepared(environment) {
        return environment?.runtimeMode === "prepared" && !environment.infrastructureAttempted && !environment.activation && !environment.removal;
    }

    async function down(paths, issueValue) {
        const issue = naming.assertIssue(issueValue);
        const stop = () => withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            const worktree = worktreePath(paths, issue), config = runtimeConfig(paths);
            const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
            const installationId = purePrepared(environment) ? null : await registry.installationId(paths);
            const preflight = purePrepared(environment) ? null : await inspectIssueContainers(issue);
            const errors = [...(preflight?.inspectionErrors ?? []).map(error => JSON.stringify(error))];
            for (const item of preflight?.containers ?? []) {
                try { await assertCurrentResource(item, issue, installationId, environment); }
                catch (error) {
                    errors.push(JSON.stringify({name: item.value.Name?.replace(/^\//, "") ?? item.id,
                        kind: item.labels[`${configuration.labelPrefix}kind`] ?? dependencies.teardown.containerProjectKind(item, issue), reason: error.message}));
                }
            }
            if (errors.length) { throw new Error(`Environment ${issue} stop incomplete: ${errors.join("; ")}`); }
            const attempt = async action => { try { await action(); } catch (error) { errors.push(error.message); } };
            await attempt(() => stopPrivateTools(paths, issue, worktree));
            if (purePrepared(environment)) {
                if (errors.length) { throw new Error(errors.join("; ")); }
                return {issue, status: "prepared"};
            }
            await attempt(() => stopIssueTasks(paths, issue, installationId, environment));
            const snapshot = preflight;
            errors.push(...snapshot.inspectionErrors.map(error => JSON.stringify(error)));
            for (const item of snapshot.containers) {
                await attempt(async () => {
                    await assertCurrentResource(item, issue, installationId, environment);
                    await actOnResource(item, "stop", {issue, installationId, environment});
                });
            }
            const remaining = await issueContainerStatus(issue, installationId, environment);
            errors.push(...remaining.inspectionErrors.map(error => JSON.stringify(error)));
            for (const item of remaining.containers.filter(container => container.value.State.Running)) {
                const residual = remaining.residuals.find(value => value.id === item.id);
                errors.push(JSON.stringify(residual ?? {id: item.id, name: item.value.Name ?? item.id, reason: "Container remains running."}));
            }
            await attempt(() => refreshServe(paths, config.tailscaleEnabled));
            if (errors.length) { throw new Error(`Environment ${issue} stop incomplete: ${errors.join("; ")}`); }
            return {issue, status: "stopped"};
        });
        return capabilities.indexing ? withIndexPriority(worktreePath(paths, issue), "down", stop) : stop();
    }

    async function deleteIndex(...args) {
        if (configuration.features.cmm) { return dependencies.cmm.deleteIndex(...args); }
    }

    function checkRemovalWorktree(paths, issue, worktree) {
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        // An approved removal may already have removed .git. Its checkpoint
        // and remaining directory evidence govern resumption.
        if (!environment?.removal && existsSync(worktree)) {
            try { validateExistingWorktree(paths.main, worktree, issue, environment); }
            catch (error) { error.code = "DESTROY_SAFETY_REFUSAL"; throw error; }
        }
        return environment;
    }

    async function destroyLocked(paths, issue, options, log) {
        const worktree = worktreePath(paths, issue), config = runtimeConfig(paths);
        const environment = checkRemovalWorktree(paths, issue, worktree);
        const offline = removalIsOffline(environment);
        const installationId = await registry.installationId(paths);
        const errors = [], owned = [];
        const attempt = async action => { try { await action(); return true; } catch (error) { errors.push(error.message); return false; } };
        const resources = offline ? [] : await phase("resources-inspect", () => issueResources(issue));
        for (const item of resources) {
            await attempt(async () => { await assertCurrentResource(item, issue, installationId, environment); owned.push(item); });
        }
        const previous = environment?.removal;
        let removal;
        try { removal = await phase("safety-assessment", () => assessRemovalDirectory(paths, issue, options, worktree, previous, errors), {resource: worktree}); }
        catch (error) { if (!previous) { error.code = "DESTROY_SAFETY_REFUSAL"; } throw error; }
        const {recoveredPlans, approval, assessment, removeDirectory} = removal;
        const permitted = permittedRemovalResources(owned, previous, worktree, options, errors);
        if (errors.length) {
            const error = new Error(`Refusing to destroy environment ${issue}: ${errors.join("; ")}.`);
            error.code = "DESTROY_SAFETY_REFUSAL";
            throw error;
        }
        if (options.confirmClosed) {
            try {
                if (await issueState(paths, issue, {fresh: true}) !== "CLOSED") {
                    throw new Error(`Issue ${issue} is open; environment preserved.`);
                }
            } catch (error) {
                if (!isAborted()) { error.code = "DESTROY_SAFETY_REFUSAL"; }
                throw error;
            }
        }
        const state = {id: previous?.id ?? randomUUID(), stage: "removing", installationId, offline,
            resources: permitted.map(resourceGeneration), directory: approval, assessment, plans: recoveredPlans, errors: []};
        state.cleanup = {name: `${naming.projectName(issue, "dev")}-cleanup-${state.id}`, token: `${installationId}:${state.id}`,
            labels: {...resourceLabels({installationId, attemptId: state.id, issue, kind: "dev", role: "environment"}), "com.docker.compose.project": naming.projectName(issue, "dev")}};
        await registry.checkpointIntent(paths, issue, "removal", state);
        const tasksStopped = offline || await attempt(() => phase("tasks-stop", () => stopIssueTasks(paths, issue, installationId, environment)));
        const toolsStopped = await attempt(() => phase("tools-stop", () => stopPrivateTools(paths, issue, worktree), {resource: worktree}));
        await removeApprovedResources(permitted, tasksStopped, {issue, installationId, environment, log}, attempt);
        if (!offline) {
            await attempt(() => phase("resources-verify", async () => {
                const remaining = await issueResources(issue);
                if (remaining.length) { throw new Error(`Remaining Docker resources: ${remaining.map(value => `${value.type}:${value.id}`).join(", ")}`); }
            }));
        }
        if (removeDirectory && toolsStopped && tasksStopped && !errors.length) {
            await removeApprovedDirectory(paths, issue, worktree, {recoveredPlans, assessment, approval, offline, state, options, log}, attempt);
        }
        if (!existsSync(worktree) && git.worktreeList(paths.main).some(entry => samePath(entry.path, worktree))) { await attempt(() => removeWorktree(paths, worktree)); }
        if (existsSync(worktree)) { errors.push(`Worktree remains: ${worktree}`); }
        await attempt(() => phase("serve-refresh", () => refreshServe(paths, config.tailscaleEnabled)));
        if (errors.length) {
            await registry.checkpointIntent(paths, issue, "removal", {errors, stage: "incomplete"});
            throw new Error(`Environment ${issue} removal incomplete: ${errors.join("; ")}`);
        }
        await registry.removeEnvironment(paths, issue);
        return {issue, status: "destroyed"};
    }

    async function destroy(paths, issueValue, options = {}) {
        const issue = naming.assertIssue(issueValue);
        // Reject a wrong branch before stopping tools. Recheck under the issue lock.
        if (capabilities.indexing) { checkRemovalWorktree(paths, issue, worktreePath(paths, issue)); }
        const remove = () => withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            const log = ensureBuildLog(paths, issue);
            return destroyLocked(paths, issue, options, log);
        });
        return withLifecycleProgress(paths, issue, "destroy", () => capabilities.indexing
            ? withIndexPriority(worktreePath(paths, issue), "destroy", remove, {resumeIndex: (generation, state) => phase("index-queue", () => queueIndexBuild(paths, worktreePath(paths, issue), issue, generation, state))})
            : remove());
    }

    // The checkpoint selects candidates, but never authorizes deletion. The same
    // generation/marker guard is used by automatic startup and this explicit command.
    async function recoverIncompleteDatabases(paths, issue) {
        return withLock(registry.issueLock(paths, issue), "exclusive", async lease => {
            const worktree = worktreePath(paths, issue);
            if (!existsSync(worktree)) {
                throw new Error(`Environment ${issue} does not exist.`);
            }
            const kinds = ["dev", "test"].filter(kind => databaseState(paths, issue, kind)?.stage === "copying");
            if (kinds.length === 0) {
                throw new Error(`Environment ${issue} has no database with an incomplete copy; nothing to recover.`);
            }
            const log = ensureBuildLog(paths, issue);
            const recovered = [], preserved = [];
            for (const kind of kinds) {
                await withInitialization(paths, issue, kind, log, async step => {
                    await step(`database-${kind}-recovery`, async () => {
                        const state = databaseState(paths, issue, kind);
                        const current = await reconcileDatabaseLocked(paths, worktree, issue, kind, {
                            lease, image: state?.databaseImage, templateKey: state?.templateKey,
                        });
                        if (current.exists) { preserved.push(kind); }
                        else {
                            await registry.clearDatabaseCheckpoint(paths, issue, kind);
                            recovered.push(kind);
                        }
                    });
                    return {issue};
                }, {status: "pending", stage: kind === "dev" ? "awaiting-up" : "awaiting-test-start"});
            }
            return {issue, status: "recovered", databases: recovered, ...(preserved.length ? {preserved} : {})};
        });
    }

    async function resetDb(paths, issueValue, {incomplete = false} = {}) {
        await commands.validate(paths.main);
        const issue = naming.assertIssue(issueValue);
        if (!capabilities.templates) { throw new Error("Disabled multienv feature: templates."); }
        if (incomplete) {
            return recoverIncompleteDatabases(paths, issue);
        }
        if (!capabilities.dev || !capabilities.test) { throw new Error("Database reset requires both DEV and TEST capabilities."); }
        if (!commands.selected("migrateDatabase", "dev").length) { throw new Error("Missing project command: migrateDatabase (required for database reset)."); }
        return withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            const worktree = worktreePath(paths, issue);
            const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
            if (environment?.runtimeMode !== "full") {
                throw new Error(`Run ${launch(`up ${issue}`)} explicitly before resetting both databases.`);
            }
            if (!existsSync(worktree)) {
                throw new Error(`Environment ${issue} does not exist.`);
            }
            validateExistingWorktree(paths.main, worktree, issue, environment);
            const config = runtimeConfig(paths, {activation: true});
            const log = ensureBuildLog(paths, issue);
            const images = Object.fromEntries(["dev", "test"].filter(kind => capabilities[kind]).map(kind => [kind, docker.imageTag(worktree, kind)]));
            await ensureProjectImage(stackContext(paths, worktree, issue, "dev", config.tailscaleEnabled, {image: images.dev, log}));
            const baseCommit = git.mergeBase(worktree, "HEAD", baseRef);
            const changes = coldDatabaseReason(worktree, baseCommit);
            for (const item of await issueResources(issue)) { await assertOwnedResource(item, issue, registry.readRegistry(paths).installationId, registry.findEnvironment(registry.readRegistry(paths), issue)); }
            const currentEnvironment = registry.findEnvironment(registry.readRegistry(paths), issue);
            const templates = {dev: currentEnvironment?.templates?.dev ?? null, test: currentEnvironment?.templates?.test ?? null};
            for (const kind of ["dev", "test"]) {
                await withInitialization(paths, issue, kind, log, async step => {
                    await step(`identity-${kind}`, () => docker.prepareEnvironmentIdentity(paths, worktree, issue, kind, config.tailscaleEnabled));
                    await step(`image-${kind}`, () => ensureProjectImage(stackContext(paths, worktree, issue, kind, config.tailscaleEnabled, {image: images[kind], log}), step));
                    const template = await withDatabasePreparation(paths, async preparationLease => {
                        const selected = await step(`database-${kind}-template`, () => buildTemplate(paths, baseCommit, kind, () => null, {preparationLease}));
                        templates[kind] = selected.key;
                        // Persist the source reference before releasing the catalog
                        // and slot for deletion, which is outside the new limit.
                        await registry.upsertEnvironment(paths, {issue, templates});
                        return selected;
                    });
                    await step(`database-${kind}-reset`, async () => {
                        const {name} = await docker.assertDatabaseMount(worktree, issue, kind, config.tailscaleEnabled);
                        const inspected = await docker.inspectVolume(name);
                        if (inspected.status === "error") { throw new Error(`Cannot inspect reset volume ${name}.`); }
                        const generation = inspected.status === "present" ? inspected.volume : null;
                        if (generation) {
                            await assertOwnedResource({type: "volume", id: name, created: generation.createdAt, labels: generation.labels, value: {Name: name}}, issue, registry.readRegistry(paths).installationId, registry.findEnvironment(registry.readRegistry(paths), issue));
                        }
                        await docker.compose(worktree, issue, kind, config.tailscaleEnabled, ["rm", "-f", "-s", configuration.stack.services[kind].database], {cleanup: true, log});
                        if (generation) { await docker.removeVolume(name, {generation}); }
                    });
                    await step(`database-${kind}-volumes`, () => withDatabasePreparation(paths, () => prepareVolumes(paths, issue, kind, template, {cold: changes.changed, log})));
                    await step(`database-${kind}-start`, () => startDatabase(paths, worktree, issue, kind, config.tailscaleEnabled, images[kind], log));
                    await step(`database-${kind}-credentials`, () => ensureDatabaseCredentials(paths, worktree, issue, kind, config.tailscaleEnabled, images[kind]));
                    if (kind === "dev") {
                        await commands.run("migrateDatabase", stackContext(paths, worktree, issue, "dev", config.tailscaleEnabled, {image: images.dev, log}), step);
                    } else {
                        await step("stop-test", () => docker.compose(worktree, issue, "test", config.tailscaleEnabled, ["stop"], {cleanup: true, log}));
                    }
                    return {issue};
                }, {status: "pending", stage: kind === "dev" ? "awaiting-up" : "awaiting-test-start"});
            }
            return {issue, status: "reset", cold_database: changes.changed, reasons: changes.files};
        });
    }

    async function prepareTestDatabase(paths, worktree, issue, environment, config, image, log, step) {
        if (!capabilities.templates) {
            await docker.assertDatabaseMount(worktree, issue, "test", config.tailscaleEnabled);
            const changes = await prepareProjectDatabase(paths, worktree, issue, "test", config.tailscaleEnabled, log, step, image);
            await step("database-test-start", () => startDatabase(paths, worktree, issue, "test", config.tailscaleEnabled, image, log));
            await step("database-test-credentials", () => ensureDatabaseCredentials(paths, worktree, issue, "test", config.tailscaleEnabled, image));
            return changes;
        }
        const baseCommit = git.mergeBase(worktree, "HEAD", baseRef);
        const changes = coldDatabaseReason(worktree, baseCommit);
        await step("database-test-recovery", async () => stopIssueTasks(
            paths, issue, await registry.installationId(paths), registry.findEnvironment(registry.readRegistry(paths), issue), {kinds: ["test"]},
        ));
        await withDatabasePreparation(paths, async preparationLease => {
            const template = await step("database-test-template", () => buildTemplate(paths, baseCommit, "test", () => null, {preparationLease}));
            await registry.upsertEnvironment(paths, {issue, templates: {dev: environment.templates?.dev ?? null, test: template.key}});
            await step("database-test-volumes", () => prepareVolumes(paths, issue, "test", template, {cold: changes.changed, log}));
        });
        await step("database-test-start", () => startDatabase(paths, worktree, issue, "test", config.tailscaleEnabled, image, log));
        await step("database-test-credentials", () => ensureDatabaseCredentials(paths, worktree, issue, "test", config.tailscaleEnabled, image));
        return changes;
    }

    async function testReadiness(paths, issueValue) {
        const issue = naming.assertIssue(issueValue), state = registry.readRegistry(paths);
        const environment = registry.findEnvironment(state, issue);
        if (!environment || !["test", "full"].includes(environment.runtimeMode ?? "full")) { return {current: false, reason: "activation-required"}; }
        const saved = environment.initialization?.test;
        if (saved?.status !== "ready" || !saved.composeFingerprint) { return {current: false, reason: "unconfirmed-configuration"}; }
        try {
            validateExistingWorktree(paths.main, worktreePath(paths, issue), issue, environment);
            const fingerprint = await docker.environmentFingerprint(environment.worktree, issue, "test", runtimeConfig(paths).tailscaleEnabled, environment.runtimeResources?.test);
            if (!sameFingerprint(saved.composeFingerprint, fingerprint)) { return {current: false, reason: "configuration-changed"}; }
            await assertTestProjectOwned(issue, state.installationId, environment);
            const project = naming.projectName(issue, "test");
            if (!await docker.containerRunning(project, configuration.stack.services.test.application) || !await docker.containerRunning(project, configuration.stack.services.test.database)) { return {current: false, reason: "services-stopped"}; }
            return {current: true};
        } catch { return {current: false, reason: "configuration-or-ownership-unconfirmed"}; }
    }

    function sameFingerprint(left, right) {
        return left?.version === 1 && right?.version === 1 && /^[a-f0-9]{64}$/.test(left.sha256) && left.sha256 === right.sha256;
    }

    async function testCompletion(paths, worktree, issue, config, expected) {
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        await assertTestProjectOwned(issue, registry.readRegistry(paths).installationId, environment);
        const current = await docker.environmentFingerprint(worktree, issue, "test", config.tailscaleEnabled, environment.runtimeResources?.test);
        if (!sameFingerprint(expected, current)) { throw new Error("TEST Compose configuration changed during initialization; retry test-start."); }
        return {status: "ready", stage: "complete", composeFingerprint: current};
    }

    async function initializeTest(paths, worktree, issue, config, image, log, step, {previousReady = false} = {}) {
        await step("ports-test", () => checkPorts(paths, issue, "test"));
        await step("test-ownership", () => assertTestProjectOwned(issue, registry.readRegistry(paths).installationId, registry.findEnvironment(registry.readRegistry(paths), issue)));
        await step("identity-test", () => docker.prepareEnvironmentIdentity(paths, worktree, issue, "test", config.tailscaleEnabled));
        const project = naming.projectName(issue, "test");
        // Snapshot database reuse before dependency repair. Evidence still validates every installer output.
        const composer = commands.selected("testDependencies", "test").some(command => command.evidence?.installer === "composer");
        const initialized = composer ? composerAutoloadPresent(worktree) : commands.readyFiles(worktree, "testDependencies", "test");
        const running = initialized && await docker.containerRunning(project, configuration.stack.services.test.application)
            && await docker.containerRunning(project, configuration.stack.services.test.database);
        await step("image-test", () => ensureProjectImage(stackContext(paths, worktree, issue, "test", config.tailscaleEnabled, {image, log}), step));
        await step("dependency-caches", () => withLock(registry.cacheLock(paths), "shared", async () => {
            await commands.run("initializeCaches", stackContext(paths, worktree, issue, "test", config.tailscaleEnabled, {image, log}), step);
        }));
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        let changes;
        let present = false;
        if (running && capabilities.templates) {
            present = await step("database-test-volumes", () => withDatabasePreparation(paths, async () => {
                const databaseImage = databaseState(paths, issue, "test")?.databaseImage ?? await docker.databaseImage(worktree, "test", issue, config.tailscaleEnabled);
                const templateKey = environment.templates?.test ?? null;
                const current = await reconcileDatabaseLocked(paths, worktree, issue, "test", {
                    lease: heldLock(registry.issueLock(paths, issue)), image: databaseImage, templateKey,
                });
                if (!current.exists) { return false; }
                // Compose would otherwise create newly declared volumes without a generation record.
                await prepareVolumes(paths, issue, "test", {key: templateKey, image: databaseImage}, {supportOnly: true});
                return true;
            }));
            if (present) { changes = coldDatabaseReason(worktree, git.mergeBase(worktree, "HEAD", baseRef)); }
        }
        if (present) {
            await step("database-test-credentials", () => ensureDatabaseCredentials(paths, worktree, issue, "test", config.tailscaleEnabled, image));
        } else {
            changes = await prepareTestDatabase(paths, worktree, issue, environment, config, image, log, step);
        }
        await docker.validateEnvironmentIdentity(worktree, issue, "test", config.tailscaleEnabled, registry.findEnvironment(registry.readRegistry(paths), issue).runtimeResources?.test);
        await assertTestProjectOwned(issue, registry.readRegistry(paths).installationId, registry.findEnvironment(registry.readRegistry(paths), issue));
        const fingerprint = await docker.environmentFingerprint(worktree, issue, "test", config.tailscaleEnabled, registry.findEnvironment(registry.readRegistry(paths), issue).runtimeResources?.test);
        const cold = changes.changed && (!capabilities.templates || !running || !previousReady);
        await commands.run("testDependencies", databaseInitialization(stackContext(paths, worktree, issue, "test", config.tailscaleEnabled, {image, log, cold})), step);
        return {...changes, fingerprint};
    }

    function callerIssue(paths) {
        const worktree = dependencies.callerRoot;
        const issue = configuration.issueFromAlias(path.basename(worktree));
        if (issue === null || worktree !== worktreePath(paths, issue)) {
            throw new Error(`Run this command from an issue worktree under ${paths.worktrees}.`);
        }
        return issue;
    }

    function runtimeRecord(paths, issue) {
        const worktree = dependencies.callerRoot;
        const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
        const mode = environment?.runtimeMode ?? "full";
        const identity = readEnvJson(worktree);
        const projectBase = naming.projectBase(issue);
        if (!environment || environment.worktree !== worktree || !["prepared", "test", "full"].includes(mode)
            || identity?.version !== 1 || identity.issue !== issue || identity.worktree !== worktree
            || identity.projectBase !== projectBase || (identity.runtimeMode ?? "full") !== mode
            || (environment.projectBase !== undefined && environment.projectBase !== projectBase)) {
            throw new Error(`Worktree identity for environment ${issue} does not match the registry. Run ${launch(`prepare ${issue}`)} from the managing checkout to prepare a missing worktree.`);
        }
        const branch = validateExistingWorktree(paths.main, worktree, issue, environment);
        if (identity.branch !== branch) { throw new Error("Worktree branch does not match its saved identity."); }
        if (environment.removal) { throw new Error(`Environment ${issue} has an unfinished removal.`); }
        return environment;
    }

    function pendingTest(environment) {
        return environment.infrastructureAttempted === true && environment.activation?.mode === "test" && environment.activation.stage === "intent";
    }

    function guardRuntime(paths, kind, {resumePendingTest = false} = {}) {
        if (!["dev", "test"].includes(kind) || resumePendingTest && kind !== "test") {
            throw new Error("Use guard-runtime dev or guard-runtime test [--resume-pending-test].");
        }
        if (dependencies.callerRoot === paths.main) { return; }
        const issue = callerIssue(paths);
        const environment = runtimeRecord(paths, issue);
        const mode = environment.runtimeMode ?? "full";
        const enabled = kind === "dev" ? mode === "full"
            : mode !== "prepared" && environment.initialization?.test?.status === "ready" || resumePendingTest && pendingTest(environment);
        if (!capabilities[kind] || !enabled) {
            const command = kind === "dev" ? "up" : "test-start";
            throw new Error(`Environment ${issue}: ${kind.toUpperCase()} is not enabled. Run ${launch(`${command} ${issue}`)} explicitly.`);
        }
    }

    async function compose(paths, kind, args, {dryRun = false, dependencyWrite, noWait, ...options} = {}) {
        if (Object.keys(options).some(name => !["mode", "variant", "envFile"].includes(name))) { throw new Error("Unknown public Compose selection option."); }
        if (!["dev", "test"].includes(kind) || !capabilities[kind]) { throw new Error(`Disabled or invalid Compose kind: ${kind}.`); }
        // Only presentation flags may precede the command. Model-changing flags
        // must use the launcher options so inspection and execution agree.
        if (noWait !== undefined && dependencyWrite === undefined) { throw new Error("--no-wait requires --dependency-write."); }
        const operation = dependencyWrite === undefined
            ? composeOperation(args, {fixedModel: Boolean(configuration.composeBase)})
            : dependencyOperation(configuration, dependencyWrite, args, noWait);
        const {mutating, observing, onDemand, help} = operation;
        const main = dependencies.callerRoot === paths.main;
        const worktree = dependencies.callerRoot;
        const issue = main ? null : callerIssue(paths);
        const edgeEnabled = !main && runtimeConfig(paths).tailscaleEnabled;
        if (operation.write) {
            if (main) { throw new Error("Dependency writes require a managed issue worktree."); }
            runtimeRecord(paths, issue);
        }
        if (main && !configuration.composeBase) {
            const hooks = await configurationHooks.load(paths.main);
            options.projectName = hooks?.mainProjects?.[kind];
        }
        // Preview the current selection before taking any lease or starting TEST.
        if (dryRun) {
            const invocation = docker.composeInvocation(worktree, issue, kind, edgeEnabled, options);
            return {code: 0, preview: composePreview(invocation, operation)};
        }
        if (main) {
            return docker.compose(worktree, issue, kind, edgeEnabled, args, {...options, stdio: "inherit", allowFailure: true});
        }
        // Validate selection/overlay paths before any on-demand activation.
        docker.composeInvocation(worktree, issue, kind, edgeEnabled, options);
        if (help) {
            return withLock(registry.issueLock(paths, issue), "shared", () => {
                runtimeRecord(paths, issue);
                return docker.compose(worktree, issue, kind, edgeEnabled, args, {...options, stdio: "inherit", allowFailure: true});
            });
        }
        if (observing) { throw new Error("Long-running Compose observers cannot hold an issue lock. Use ps or logs without --follow."); }
        const selected = run => docker.withVariantOverlay(worktree, issue, kind, edgeEnabled, options, run);
        async function inspect(selection, resumePendingTest = false, base = null) {
            if (resumePendingTest) { admitOnDemandTest(paths, issue); }
            else { guardRuntime(paths, kind); }
            const environment = runtimeRecord(paths, issue);
            // A pending first activation can still lack its overlay. Check
            // existing resources before starting any services.
            if (!resumePendingTest || docker.readEnvironmentIdentity(worktree, issue, kind)) {
                await docker.validateEnvironmentIdentity(worktree, issue, kind, edgeEnabled, environment.runtimeResources?.[kind], null, selection);
            }
            const pending = resumePendingTest && base ? await docker.pendingTestImport(environment, worktree, issue, base) : null;
            const starting = operation.starting && !resumePendingTest;
            await dependencies.teardown.assertComposeProjectOwned(worktree, issue, kind, edgeEnabled, configuration, {
                ...selection, action: operation.action, starting, requirePrepared: starting, preparingTest: resumePendingTest,
            }, pending);
            // Pin exactly the generations checked under the exclusive issue lock.
            if (pending) { await registry.upsertEnvironment(paths, {issue, ...pending}); }
        }
        if (kind === "test" && onDemand) {
            // Inspect newly declared services with the recorded identity before activation
            // publishes the updated base overlay. Existing resources still require proof.
            const inspectTest = () => docker.withVariantOverlay(worktree, issue, kind, edgeEnabled, options,
                (selection, base) => inspect(selection, true, base), {refresh: configuration.version === 2});
            await testStart(paths, issue, {ifNeeded: true, onDemand: true, inspectTest});
        }
        return withLock(registry.issueLock(paths, issue), mutating ? "exclusive" : "shared", () => selected(async selection => {
            await inspect(selection);
            const write = operation.write && {...operation.write, check: () => guardRuntime(paths, kind)};
            return docker.compose(worktree, issue, kind, edgeEnabled, operation.write ? operation.args : args,
                {...selection, ...(write ? {write} : {}), stdio: "inherit", allowFailure: true});
        }));
    }

    async function testStart(paths, issueValue, {ifNeeded = false, onDemand = false, inspectTest} = {}) {
        const issue = naming.assertIssue(issueValue);
        if (onDemand && (!ifNeeded || callerIssue(paths) !== issue)) {
            throw new Error("TEST on demand requires --if-needed and the matching issue worktree.");
        }
        await commands.validate(paths.main);
        runtimeConfig(paths, {activation: true});
        return withLifecycleProgress(paths, issue, "test-start", () => testStartWithPriority(paths, issue, {ifNeeded, onDemand, inspectTest}));
    }

    function admitOnDemandTest(paths, issue) {
        const environment = runtimeRecord(paths, issue);
        // File-only checks can run before a first TEST activation has generated
        // the env_file inputs required to render the selected Compose model.
        const identity = docker.readEnvironmentIdentity(environment.worktree, issue, "test");
        const recorded = environment.runtimeResources?.test;
        if (identity && (!recorded || !labelsMatch(resourceLabels(identity), resourceLabels(recorded)))) {
            throw new Error("TEST Compose ownership labels mismatch.");
        }
        const database = docker.readDatabaseGeneration(environment.worktree, issue, "test");
        if (database && database.installationId !== registry.readRegistry(paths).installationId) {
            throw new Error("Compose database installation mismatch.");
        }
        if (environment.runtimeMode === "prepared" && !pendingTest(environment)) {
            throw new Error(`Environment ${issue}: run ${launch(`up ${issue}`)} or ${launch(`test-start ${issue}`)} explicitly before using TEST on demand.`);
        }
    }

    async function testStartWithPriority(paths, issue, {ifNeeded, onDemand, inspectTest}) {
        if (ifNeeded) {
            const current = await withLock(registry.issueLock(paths, issue), "shared", () => {
                if (onDemand) {
                    admitOnDemandTest(paths, issue);
                    return testReadiness(paths, issue);
                }
                const worktree = worktreePath(paths, issue);
                if (existsSync(worktree)) {
                    if (lstatSync(worktree).isSymbolicLink()) { throw new Error("Worktree path is a symlink; files preserved."); }
                    validateExistingWorktree(paths.main, worktree, issue, registry.findEnvironment(registry.readRegistry(paths), issue));
                }
                return testReadiness(paths, issue);
            });
            if (current.current) { return {issue, status: "running", reused: true}; }
        }
        return priorityActivation(paths, issue, "test-start", () => withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            if (onDemand) {
                admitOnDemandTest(paths, issue);
                if ((await testReadiness(paths, issue)).current) { return {issue, status: "running", reused: true}; }
            }
            const config = runtimeConfig(paths, {activation: true});
            const worktree = worktreePath(paths, issue);
            if (!existsSync(worktree)) {
                throw new Error(`Environment ${issue} does not exist.`);
            }
            await existingWorktree(paths, worktree, issue, {});
            const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
            if (!environment) {
                throw new Error(`Environment ${issue} is not registered; run ${launch(`prepare ${issue}`)} first.`);
            }
            if (ifNeeded && !onDemand && (await testReadiness(paths, issue)).current) { return {issue, status: "running", reused: true}; }
            const log = ensureBuildLog(paths, issue);
            let confirmed;
            return withActivationAttempt(paths, issue, () => withInitialization(paths, issue, "test", log, async step => {
                await step("configuration", () => commands.prepareFiles({paths, worktree, issue, kind: "test", log}, step));
                if (inspectTest) { await step("test-ownership", inspectTest); }
                await registry.checkpointIntent(paths, issue, "activation", {mode: "test", stage: "intent"});
                await registry.upsertEnvironment(paths, {issue, infrastructureAttempted: true});
                const images = Object.fromEntries(["dev", "test"].filter(kind => capabilities[kind]).map(kind => [kind, docker.imageTag(worktree, kind)]));
                await step("edge", () => ensureEdgeStarted(paths, config, log));
                const nodeName = config.tailscaleEnabled ? await edge.tailnetNodeName(paths) : null;
                const mode = environment.runtimeMode === "prepared" ? "test" : (environment.runtimeMode ?? (environment.creation ? "test" : "full"));
                const warnings = [];
                const title = await optionalGitHub(() => issueTitle(paths, issue), warnings) ?? "";
                await commands.environmentFiles({paths, worktree, issue, kind: "test", log, edgeEnabled: config.tailscaleEnabled, nodeName, images, title, runtimeMode: environment.runtimeMode ?? "full"}, step);
                const activate = async () => {
                    await commands.environmentFiles({paths, worktree, issue, kind: "test", log, edgeEnabled: config.tailscaleEnabled, nodeName, images, title, runtimeMode: mode}, step);
                    await registry.upsertEnvironment(paths, {issue, runtimeMode: mode});
                    const details = readEnvJson(worktree);
                    writeEnvironmentJson(worktree, issue, {...details, runtimeMode: mode});
                };
                const changes = await initializeTest(paths, worktree, issue, config, images.test, log, step, {
                    previousReady: environment.initialization?.test?.status === "ready",
                });
                confirmed = changes.fingerprint;
                await step("finalize", activate);
                await registry.checkpointIntent(paths, issue, "activation", {stage: "complete"});
                return {issue, status: "running", cold_database: changes.changed, ...(warnings.length ? {warnings} : {})};
            }, () => testCompletion(paths, worktree, issue, config, confirmed)));
        }));
    }

    async function testStop(paths, issueValue) {
        const issue = naming.assertIssue(issueValue);
        return withLock(registry.issueLock(paths, issue), "exclusive", async () => {
            const worktree = worktreePath(paths, issue);
            if (!existsSync(worktree)) {
                return {issue, status: "missing"};
            }
            const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
            if (environment?.runtimeMode === "prepared" && !environment.infrastructureAttempted) {
                return {issue, status: "prepared"};
            }
            const config = runtimeConfig(paths);
            await docker.compose(worktree, issue, "test", config.tailscaleEnabled, ["stop"], {cleanup: true});
            return {issue, status: "stopped"};
        });
    }

    function candidatePlan(worktree, mainRoot, issue) {
        const root = existsSync(worktree) ? worktree : mainRoot;
        const local = planEntriesForIssue(root, issue);
        const entries = local.length || root === mainRoot ? local : planEntriesForIssue(mainRoot, issue);
        const pointer = plans.readPlanPointer(local.length ? root : mainRoot);
        const plan = entries.find(entry => entry.relative === pointer)
            ?? entries.find(entry => plans.nextUnfinishedWp(entry.content)) ?? entries[0] ?? null;
        return {
            plan,
            plans: entries.map(entry => entry.relative),
            next_wp: plan ? plans.nextUnfinishedWp(plan.content) : null,
            planTimestamp: plan ? statSync(plan.filename).mtimeMs : 0,
        };
    }

    function visibleIndexStatus(paths, issue) {
        const state = registry.readIndexState(paths, issue);
        if (state.status !== "queued" || !state.ticket || !state.generation?.id) { return state.status ?? "missing"; }
        // A manual index-build takes over the ticket as builder after its background process has ended.
        const owners = [...(state.supervisors ?? []), state.builder].filter(item => item?.ticket === state.ticket && item.generation === state.generation.id);
        const identified = owner => Number.isSafeInteger(owner.pid) && owner.pid > 0 && owner.started && Number.isInteger(owner.uid);
        if (!owners.length || !owners.every(identified)) { return "queued"; }
        try {
            if (owners.some(owner => dependencies.index_control.sameProcess(owner))) { return "queued"; }
        } catch { return "queued"; }
        // The worker might have finished after the first snapshot.
        const latest = registry.readIndexState(paths, issue);
        return latest.status === "queued" && latest.ticket === state.ticket && latest.generation?.id === state.generation.id
            ? "failed" : latest.status ?? "missing";
    }

    async function candidateStatus(paths, environment, worktree) {
        const issue = Number(environment.issue);
        const prepared = purePrepared(environment), present = existsSync(worktree);
        const status = prepared || !present ? null : await issueContainerStatus(issue, registry.readRegistry(paths).installationId, environment);
        return {
            environment: present ? (prepared ? "prepared" : status.environment) : "missing",
            runtime_mode: environment.runtimeMode ?? "full",
            test_stack: status?.testStack ?? "stopped",
            residuals: status?.residuals ?? [],
            inspection_errors: status?.inspectionErrors ?? [],
            index: visibleIndexStatus(paths, issue),
            initialization: environment.initialization ?? {},
        };
    }

    async function candidateFor(paths, environment, config, nodeName, warnings) {
        const issue = Number(environment.issue);
        const worktree = environment.worktree ?? worktreePath(paths, issue);
        const plan = capabilities.plans ? candidatePlan(worktree, paths.main, issue) : {plan: null, plans: [], next_wp: null, planTimestamp: 0};
        const status = await candidateStatus(paths, environment, worktree);
        const commitTimestamp = existsSync(worktree) ? git.lastCommitTime(worktree, "HEAD") : 0;
        const branch = existsSync(path.join(worktree, ".git")) ? worktreeBranch(worktree) : environment.branch ?? null;
        return {
            issue,
            title: await optionalGitHub(() => issueTitle(paths, issue), warnings),
            branch,
            worktree,
            plan: plan.plan?.relative ?? null,
            plans: plan.plans,
            next_wp: plan.next_wp,
            last_activity: new Date(Math.max(plan.planTimestamp, commitTimestamp)).toISOString(),
            ...status,
            addresses: {
                local: naming.localAddress(issue),
                tailnet: config.tailscaleEnabled && nodeName ? naming.tailnetAddress(nodeName, issue) : null,
            },
            active_plan: capabilities.plans ? (existsSync(worktree) ? plans.readPlanPointer(worktree) : plans.readPlanPointer(paths.main)) : null,
        };
    }

    async function allCandidates(paths, config, nodeName, warnings) {
        const environments = registry.readRegistry(paths).environments;
        const candidates = [];
        for (const environment of environments) {
            candidates.push(await candidateFor(paths, environment, config, nodeName, warnings));
        }
        return candidates.sort((a, b) => b.last_activity.localeCompare(a.last_activity));
    }

    async function resolveContext(paths, issue = null) {
        const config = runtimeConfig(paths);
        const environments = registry.readRegistry(paths).environments;
        const selected = issue === null ? null : registry.findEnvironment({environments}, issue);
        const preparedOnly = selected?.runtimeMode === "prepared" || (environments.length > 0 && environments.every(item => item.runtimeMode === "prepared"));
        const nodeName = config.tailscaleEnabled && !preparedOnly ? await edge.tailnetNodeName(paths) : null;
        const warnings = config.warnings ?? [];
        const candidates = selected
            ? [await candidateFor(paths, selected, config, nodeName, warnings)]
            : await allCandidates(paths, config, nodeName, warnings);
        const dirty = git.statusEntries(paths.main).map(line => line.slice(3));
        const cleanup = await cleanupCandidates(paths, !preparedOnly, warnings);
        return {config, nodeName, candidates, dirty, cleanup, warnings};
    }

    function withCleanup(payload, cleanup, warnings = []) {
        return {...payload, ...(warnings.length ? {warnings} : {}), cleanup_candidates: cleanup, cleanup_hint: cleanup.length ? launch("gc --apply") : null};
    }

    function isInside(root, cwd) {
        const relative = path.relative(root, cwd);
        return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    }

    function selectResolution({candidates, environments, cwd, withPlan = false}) {
        const local = environments.find(environment => isInside(environment.worktree, cwd));
        if (local) {
            return {ambiguous: false, candidates: candidates.filter(candidate => candidate.issue === Number(local.issue))};
        }
        const filtered = withPlan ? candidates.filter(candidate => candidate.next_wp !== null) : candidates;
        return {ambiguous: filtered.length !== 1, candidates: filtered};
    }

    async function resolve(paths, issueValue = null, options = {}) {
        const context = await resolveContext(paths, issueValue);
        let candidate;
        if (issueValue !== null) {
            const issue = naming.assertIssue(issueValue);
            candidate = context.candidates.find(entry => entry.issue === issue);
            if (!candidate) {
                return {exitCode: 1, payload: {issue, environment: "missing", ...withCleanup({main_dirty: context.dirty}, context.cleanup, context.warnings)}};
            }
        } else {
            const selection = selectResolution({candidates: context.candidates, environments: context.candidates,
                cwd: dependencies.callerRoot, withPlan: options.withPlan});
            if (selection.ambiguous) {
                return {exitCode: 1, payload: withCleanup({ambiguous: true, candidates: selection.candidates, main_dirty: context.dirty}, context.cleanup, context.warnings)};
            }
            candidate = selection.candidates[0];
        }
        // Only a selected worktree must be usable. Keep diagnostic listings available.
        if (candidate.environment !== "missing") {
            const environment = registry.findEnvironment(registry.readRegistry(paths), candidate.issue);
            candidate.branch = validateExistingWorktree(paths.main, worktreePath(paths, candidate.issue), candidate.issue, environment);
        }
        return {exitCode: 0, payload: withCleanup({...candidate, main_dirty: context.dirty}, context.cleanup, context.warnings)};
    }

    async function list(paths) {
        const context = await resolveContext(paths);
        return withCleanup({environments: context.candidates, main_dirty: context.dirty}, context.cleanup, context.warnings);
    }

    async function destroyCandidate(paths, candidate, options) {
        try {
            await destroy(paths, candidate.issue, {force: options.force,
                confirmClosed: candidate.reasons.length === 1 && candidate.reasons[0] === "closed issue"});
            return {removed: candidate.issue};
        } catch (error) {
            return {skipped: {issue: candidate.issue, reasons: [error.message]}};
        }
    }

    function recordCandidate(result, removed, skipped) {
        if (result.removed) {
            removed.push(result.removed);
            return;
        }
        skipped.push(result.skipped);
    }

    async function gc(paths, options = {}) {
        const candidates = await cleanupCandidates(paths);
        if (!options.apply) {
            return {apply: false, candidates, hint: candidates.length ? launch("gc --apply") : null};
        }
        const removed = [];
        const skipped = [];
        for (const candidate of candidates) {
            if (candidate.type === "environment") {
                recordCandidate(await destroyCandidate(paths, candidate, options), removed, skipped);
            } else if (candidate.type === "orphan") {
                recordCandidate(await destroyCandidate(paths, candidate, options), removed, skipped);
            }
        }
        const {collectTemplates} = dependencies.templates;
        let removedTemplates = [];
        try { removedTemplates = capabilities.templates ? await collectTemplates(paths) : []; }
        catch (error) { skipped.push({type: "templates", reasons: [error.message]}); }
        return {apply: true, removed, removed_templates: removedTemplates, skipped, candidates};
    }


    async function edgeControl(paths, action) {
        return withLock(path.join(paths.locks, "edge.lock"), "exclusive", async () => {
            const config = runtimeConfig(paths);
            if (action === "enable") {
                const ready = await edge.edgeReady(paths);
                if (!ready.ready) {
                    throw new Error("Tailscale requires an auth key or saved node state. Check the multienv edge configuration.");
                }
                await edge.startEdge(paths);
                registry.writeConfig(paths, {...config, tailscaleEnabled: true});
            } else {
                await edge.stopEdge(paths);
                registry.writeConfig(paths, {...config, tailscaleEnabled: false});
            }
            const results = [];
            for (const environment of registry.readRegistry(paths).environments) {
                if (environment.runtimeMode && environment.runtimeMode !== "full") {
                    results.push({issue: environment.issue, status: "skipped", reason: "Explicit infrastructure activation required."});
                    continue;
                }
                try {
                    results.push(await priorityActivation(paths, environment.issue, "up", () => upLocked(paths, environment.issue)));
                } catch (error) {
                    results.push({issue: environment.issue, error: error.message});
                }
            }
            if (action === "enable") {
                await refreshServe(paths, true);
            }
            return {action, environments: results};
        });
    }

    const {queueIndexBuild, buildIndex} = dependencies.cmm;

    async function recoverWorktreePermissions(paths, worktree, {approval, excluded, log, cleanup}, error) {
        if (!["EACCES", "EPERM"].includes(error.code)) { throw error; }
        const current = await removalDirectoryEvidence(paths, worktree, excluded, approval);
        if (!approval || !withinApprovedDirectory(approval, current)) { throw new Error("Cannot confirm permission-recovery scope; directory preserved."); }
        if (!cleanup) { throw new Error("Cannot remove prepared worktree without host permission; Docker was not used."); }
        await exec("docker", ["run", "--rm", "--network", "none", "--user", "0", "--name", cleanup.name,
            ...Object.entries(cleanup.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
            "--mount", `type=bind,source=${worktree},target=/target`,
            "--entrypoint", "sh", "node:22-alpine", "-ec", "find /target -mindepth 1 -delete"], {log, env: {...process.env, [configuration.attemptEnvironment]: cleanup.token}});
        assertLocksHeld(); await rm(worktree, {recursive: true, force: true});
    }

    async function reuseIssueVolume(paths, worktree, issue, kind, name, volume, template, lease, state, binding) {
        if (name === binding.volumeKey) {
            const current = await reconcileDatabaseLocked(paths, worktree, issue, kind, {lease, image: template.image, templateKey: template.key});
            if (current.exists) { Object.assign(state, {db: current.state}); return true; }
        } else {
            const existing = await docker.inspectResource("volume", volume);
            if (existing) {
                const state = registry.readRegistry(paths);
                await assertCurrentResource(existing, issue, state.installationId, registry.findEnvironment(state, issue));
                return true;
            }
        }
        return false;
    }

    async function recoverMoveStash(paths, issue, intent) {
        let matches = stashesByToken(paths.main, intent.token);
        if (!matches.length && intent.source === moveSnapshot(paths.main)) {
            await git.stashPush(paths.main, `${stashMessage(issue)} ${intent.token}`);
            matches = stashesByToken(paths.main, intent.token);
        }
        if (matches.length !== 1) { throw new Error("Cannot identify interrupted stash; both checkouts preserved."); }
        return registry.checkpointIntent(paths, issue, "move", {stash: matches[0], stage: "stashed"});
    }

    async function restoreEnvironmentDescription(paths, worktree, issue) {
        const description = readEnvJson(worktree);
        if (Object.keys(description).length) {
            if (description.issue !== issue || description.worktree !== worktree || description.branch && description.branch !== worktreeBranch(worktree)
                || !["prepared", "test", "full"].includes(description.runtimeMode)) { throw new Error("Environment description does not match its worktree; files preserved."); }
            await registry.upsertEnvironment(paths, {issue, branch: worktreeBranch(worktree), worktree, runtimeMode: description.runtimeMode, projectBase: naming.projectBase(issue)});
        }
    }

    async function assessRemovalDirectory(paths, issue, options, worktree, previous, errors) {
        const prior = {recoveredPlans: previous?.plans ?? [], approval: previous?.directory ?? null, assessment: previous?.assessment ?? null, removeDirectory: false};
        if (!existsSync(worktree)) { return prior; }
        const registered = git.worktreeList(paths.main).find(entry => samePath(entry.path, worktree));
        if (!previous && (!registered?.branch || lstatSync(worktree).isSymbolicLink())) {
            errors.push(`Unconfirmed surviving directory ${worktree}; preserved.`);
            return prior;
        }
        if (capabilities.plans) { plans.assertPlansRestorable(paths.main, worktree, relative => git.isTracked(worktree, relative)); }
        const recoveredPlans = [...new Set([...prior.recoveredPlans, ...(capabilities.plans ? plans.planEntries(worktree, relative => git.isTracked(worktree, relative)).filter(item => !item.tracked).map(item => item.relative) : [])])];
        if (previous && !options.force && recoveredPlans.some(relative => !previous.plans.includes(relative))) { throw new Error("New plan files require fresh removal approval."); }
        const current = await removalDirectoryEvidence(paths, worktree, recoveredPlans, prior.assessment);
        if (previous && withinApprovedDirectory(prior.approval, current)) { return {...prior, recoveredPlans, removeDirectory: true}; }
        return approveRemovalDirectory(paths, issue, options, worktree, previous, errors, registered, current, {...prior, recoveredPlans});
    }
    async function approveRemovalDirectory(paths, issue, options, worktree, previous, errors, registered, current, prior) {
        if (!registered?.branch) {
            errors.push(`Unconfirmed remaining directory ${worktree}; preserved.`);
            return prior;
        }
        const branch = registered.branch.replace("refs/heads/", "");
        const reasons = await safetyReasons(paths, issue, worktree, branch);
        if ((reasons.length || previous) && !options.force) { throw new Error(`Refusing to destroy environment ${issue}: ${reasons.join("; ") || "directory changed since previous approval"}.`); }
        const assessment = {branch: registered.branch, head: current.head, reasons, approvedWithForce: Boolean(options.force), checkedAt: new Date().toISOString()};
        return {...prior, assessment, approval: current, removeDirectory: true};
    }
    async function removalDirectoryEvidence(paths, worktree, recoveredPlans, assessment, scan = "directory-scan-assessment") {
        const current = await directoryEvidence(worktree, recoveredPlans, scan);
        if (current) {
            current.branch = git.worktreeList(paths.main).find(entry => samePath(entry.path, worktree))?.branch ?? assessment?.branch;
            current.head = current.branch ? git.branchHead(paths.main, current.branch.replace("refs/heads/", "")) : null;
            current.index = removalIndex(paths, worktree);
        }
        return current;
    }

    function removalIndex(paths, worktree) {
    // The administration directory survives partial worktree deletion, including
    // removal of its .git pointer. Never read the main checkout's index instead.
        const directory = path.join(paths.main, ".git/worktrees");
        const matches = (existsSync(directory) ? readdirSync(directory) : []).filter(name => {
            try { return readFileSync(path.join(directory, name, "gitdir"), "utf8").trim() === path.join(worktree, ".git"); }
            catch (error) { if (error.code === "ENOENT") { return false; } throw error; }
        });
        if (matches.length > 1 || !matches.length && existsSync(path.join(worktree, ".git"))) {
            throw new Error("Cannot confirm the worktree index; directory preserved.");
        }
        if (!matches.length) { return null; } // Git administration was already removed.
        // Stat-cache refreshes do not change staged work; modes, blobs and stages do.
        return git.digest(git.gitRaw(paths.main, `--git-dir=${path.join(directory, matches[0])}`, `--work-tree=${worktree}`, "ls-files", "--stage", "-z"));
    }

    function permittedRemovalResources(owned, previous, worktree, options, errors) {
        const previousResources = new Map((previous?.resources ?? []).map(item => [`${item.type}:${item.id}`, item]));
        const permitted = owned.filter(item => {
            const prior = previousResources.get(`${item.type}:${item.id}`);
            const plannedCleanup = item.type === "container" && previous?.cleanup
                && item.value.Name?.replace(/^\//, "") === previous.cleanup.name && labelsMatch(item.labels, previous.cleanup.labels)
                && item.value.Mounts.some(mount => mount.Type === "bind" && mount.Source === worktree && mount.Destination === "/target");
            if (previous && !plannedCleanup && (!prior || !sameGeneration(prior, item)) && !options.force) {
                errors.push(`Resource scope changed: ${item.type}:${item.id}; fresh approval required.`); return false;
            }
            return true;
        });
        return permitted;
    }

    async function removeApprovedDirectory(paths, issue, worktree, {recoveredPlans, assessment, approval, offline, state, options, log}, attempt) {
        let recovered = true;
        if (existsSync(worktree) && capabilities.plans) {
            recovered = await attempt(() => phase("plans-recover", () => plans.restorePlansFromWorktree(paths.main, worktree, relative => git.isTracked(worktree, relative), options.observe)));
        }
        if (recovered && await attempt(() => phase("index-remove", () => deleteIndex(paths, issue, log)))) {
            await attempt(async () => {
                if (capabilities.indexing) { await stopIndexProcesses(worktree, {destroy: true}); }
                await stopPrivateTools(paths, issue, worktree, {destroy: true});
                if (configuration.features.cmm) { removeExternalCmmRuntime(worktree); }
                const current = await removalDirectoryEvidence(paths, worktree, recoveredPlans, assessment, "directory-scan-recheck");
                if (!withinApprovedDirectory(approval, current)) { throw new Error("Worktree changed during removal; directory preserved."); }
                if (current) { await phase("worktree-remove", () => removeWorktree(paths, worktree, {approval, excluded: recoveredPlans, log, cleanup: offline ? null : state.cleanup}), {resource: worktree}); }
            });
        }
    }

    async function removeApprovedResources(permitted, tasksStopped, context, attempt) {
        for (const item of permitted.filter(value => value.type === "container")) {
            const stopped = await attempt(() => phase("container-stop", () => actOnResource(item, "stop", context), {resource: item.id}));
            if (stopped && tasksStopped) { await attempt(() => phase("container-remove", () => actOnResource(item, "remove", context), {resource: item.id})); }
        }
        if (tasksStopped) {
            for (const item of permitted.filter(value => value.type !== "container")) { await attempt(() => phase("resource-remove", () => actOnResource(item, "remove", context), {resource: `${item.type}:${item.id}`})); }
        }
    }

    function removalIsOffline(environment) {
        return purePrepared(environment) || environment?.removal?.offline === true
            && environment.runtimeMode === "prepared" && !environment.infrastructureAttempted && !environment.activation;
    }

    return {callerIssue, runtimeRecord, runtimeConfig, worktreePath, moveChangesToWorktree, createEnvironment, mainDirtyHint, prepare, up, down, destroy, resetDb, compose, guardRuntime, testReadiness, testStart, testStop, selectResolution, resolve, list, gc, edgeControl, buildIndex};
}
