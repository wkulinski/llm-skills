import {readdir, readFile, stat, rm, unlink} from "node:fs/promises";

import {existsSync, lstatSync, readFileSync, readdirSync} from "node:fs";

import path from "node:path";

import {setTimeout as sleep} from "node:timers/promises";


export function createResourceAttempts(dependencies, configuration) {
    const {atomicWrite} = dependencies.registry;
    const {assertLocksHeld} = dependencies.signals;
    const {resourceLabels, labelsMatch, markerMatches, completionMarker, hasResourceIdentity} = dependencies.resources;
    const {exec} = dependencies.exec;
    const {safeDirectory} = dependencies.git;


    const ATTEMPT_ENV = configuration.attemptEnvironment;

    function attemptToken(attempt) {
        return `${attempt.installationId}:${attempt.id}`;
    }

    function attemptPath(paths, attempt) {
        return path.join(paths.directory, "template-logs", `${attempt.identity.kind}-${attempt.identity.key}-${attempt.id}.attempt.json`);
    }

    function buildDirectory(paths, attempt) {
        return path.join(paths.directory, "template-builds", attempt.id);
    }

    function saveAttempt(paths, attempt) {
        safeDirectory(paths.main, `${configuration.worktreesDirectory}/state/template-logs`);
        atomicWrite(attemptPath(paths, attempt), `${JSON.stringify(attempt)}\n`);
    }

    function readAttempts(paths, key, installationId) {
        const directory = path.join(paths.directory, "template-logs");
        if (!existsSync(directory)) { return []; }
        safeDirectory(paths.main, `${configuration.worktreesDirectory}/state/template-logs`);
        return readdirSync(directory).filter(name => name.includes(`-${key}-`) && name.endsWith(".attempt.json")).map(name => {
            const filename = path.join(directory, name);
            if (lstatSync(filename).isSymbolicLink() || !lstatSync(filename).isFile()) { throw new Error("Invalid template attempt journal."); }
            const attempt = JSON.parse(readFileSync(filename, "utf8"));
            if (attempt.version !== 1 || !/^[a-f0-9-]{36}$/.test(attempt.id ?? "") || !["dev", "test"].includes(attempt.identity?.kind)
                || !/^[a-f0-9]{64}$/.test(attempt.identity?.key ?? "") || filename !== attemptPath(paths, attempt)
                || attempt.identity.volume !== configuration.templateVolumeName(attempt.identity.kind, attempt.identity.key)) {
                throw new Error("Invalid template attempt journal.");
            }
            return attempt;
        }).filter(attempt => attempt.identity.key === key && attempt.installationId === installationId);
    }

    // A publication of the old format may be read, but cannot attest a new generation.
    function publicationMatches(item, volume, installationId) {
        if (volume.name !== item.volume || volume.labels?.[`${configuration.labelPrefix}template`] !== item.key || volume.labels[`${configuration.labelPrefix}issue`]) { return false; }
        if (!hasResourceIdentity(volume.labels)) { return !item.generation && Date.parse(volume.createdAt) <= Date.parse(item.createdAt); }
        const labels = resourceLabels({installationId, attemptId: volume.labels[`${configuration.labelPrefix}attempt`], role: "template", kind: item.kind, templateKey: item.key});
        return labelsMatch(volume.labels, labels) && markerMatches({version: 1, generation: item.generation}, volume);
    }

    function assertAttemptVolume(attempt, volume) {
        if (volume.name !== attempt.identity.volume || !volume.createdAt || Number.isNaN(Date.parse(volume.createdAt))) {
            throw new Error("Cannot establish the template volume generation.");
        }
        if (volume.labels?.[`${configuration.labelPrefix}issue`]) { throw new Error("Template volume has conflicting issue ownership."); }
        if (hasResourceIdentity(volume.labels)) {
            const labels = resourceLabels({installationId: attempt.installationId, attemptId: attempt.id, role: "template", kind: attempt.identity.kind, templateKey: attempt.identity.key});
            if (!labelsMatch(volume.labels, labels) || volume.labels[`${configuration.labelPrefix}issue`]) { throw new Error("Template volume belongs to another installation or attempt."); }
        } else if (!(attempt.legacyCreation?.creationConfirmed === true && attempt.legacyCreation.name === volume.name
            && attempt.legacyCreation.createdAt === volume.createdAt && volume.labels?.[`${configuration.labelPrefix}template`] === attempt.identity.key)) {
            throw new Error("Legacy template generation lacks local creation evidence.");
        }
        if (attempt.generation && !markerMatches({version: 1, generation: attempt.generation}, volume)) {
            throw new Error("Template volume generation changed.");
        }
    }

    async function processState(pid) {
        const text = await readFile(`/proc/${pid}/stat`, "utf8");
        const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
        return {zombie: fields[0] === "Z", started: fields[19]};
    }

    async function processFact(pid, token, identity, attemptId, discoverOwner = null) {
        try {
            if ((await stat(`/proc/${pid}`)).uid !== process.getuid()) { return null; }
            const before = await processState(pid);
            if (before.zombie) { return null; }
            // Host request clients carry the concrete resource/project/attempt in
            // argv. Container descendants are classified through Docker labels.
            // Inspect only candidates' environments: an unrelated non-dumpable
            // service (for example a credential agent) is not a recovery request.
            const argv = (await readFile(`/proc/${pid}/cmdline`)).toString().split("\0");
            const targetsIdentity = targetsResource(argv, identity, attemptId);
            if (!targetsIdentity) { return null; }
            const environment = await readFile(`/proc/${pid}/environ`);
            const entries = environment.toString().split("\0");
            const tag = classifyProcessTag(entries, token, identity, discoverOwner, targetsIdentity);
            if (!tag) { return null; }
            const {ambiguous, discoveredId} = tag;
            const after = await processState(pid);
            if (after.zombie) { return null; }
            if (before.started !== after.started) { throw new Error("PID changed during resource task inspection."); }
            return {pid: Number(pid), started: after.started, ambiguous, resource: targetsIdentity.resource, ...(discoveredId ? {attemptId: discoveredId} : {})};
        } catch (error) {
            return processInspectionFailure(pid, error);
        }
    }

    async function attemptProcesses(attempt) {
        const result = [];
        for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name) && Number(name) !== process.pid)) {
            const fact = await processFact(pid, attemptToken(attempt), attempt.identity, attempt.id);
            if (fact) { result.push(fact); }
        }
        return result;
    }

    // The volume may already be absent while a previous name-based request is alive.
    // Recover the attempt ID from a verified local client, never from its PID alone.
    async function discoverAttemptProcesses(installationId, identity) {
        const result = [];
        for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name) && Number(name) !== process.pid)) {
            const fact = await processFact(pid, null, identity, null, installationId);
            if (fact) { result.push(fact); }
        }
        return result;
    }

    async function stopAttemptProcesses(attempt) {
        const processes = await attemptProcesses(attempt);
        const ambiguous = processes.filter(item => item.ambiguous);
        if (ambiguous.length) {
            throw new Error(`Cannot confirm resource task ownership. Stop these processes before retrying: ${ambiguous.map(item => `PID=${item.pid}, resource=${item.resource}, stop: kill -TERM ${item.pid}`).join("; ")}.`);
        }
        for (const signal of ["SIGTERM", "SIGKILL"]) {
            assertLocksHeld();
            for (const fact of processes) { await signalAttemptProcess(fact, attempt, signal); }
            const deadline = Date.now() + 2000;
            while ((await attemptProcesses(attempt)).length && Date.now() < deadline) { await sleep(20); }
            if (!(await attemptProcesses(attempt)).length) { return; }
        }
        throw new Error("Resource attempt processes did not terminate.");
    }

    async function stopAttemptContainers(attempt, {onlyRoles = null} = {}) {
        const template = Boolean(attempt.identity.key);
        const roles = template ? ["template-task", "copy-task"] : ["database-task", "copy-task"];
        const required = resourceLabels({installationId: attempt.installationId, attemptId: attempt.id, role: roles[0], kind: attempt.identity.kind,
            ...(template ? {templateKey: attempt.identity.key} : {issue: attempt.identity.issue})});
        const listed = await exec("docker", ["ps", "-aq", "--filter", `label=${configuration.labelPrefix}installation=${attempt.installationId}`, "--filter", `label=${configuration.labelPrefix}attempt=${attempt.id}`], {cleanup: true});
        for (const id of listed.stdout.split(/\s+/).filter(Boolean)) {
            await stopOneContainer(id, {roles, template, required, onlyRoles});
        }
        if (template) { await stopTemplateNetworks(attempt, required); }

    }

    function assertBuildDirectory(paths, attempt) {
        safeDirectory(paths.main, `${configuration.worktreesDirectory}/state/template-builds`);
        const directory = buildDirectory(paths, attempt);
        if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) {
            throw new Error("Template build directory must not be a symlink.");
        }
        return directory;
    }

    async function removeBuildDirectory(paths, attempt) {
        assertLocksHeld();
        const directory = assertBuildDirectory(paths, attempt);
        await rm(directory, {recursive: true, force: true});
    }

    async function removeAttemptJournal(paths, attempt) {
        assertLocksHeld();
        await unlink(attemptPath(paths, attempt));
    }

    function generationOf(volume) {
        return completionMarker(volume).generation;
    }

    function composeRequest(argv) {
        const start = argv.indexOf("compose");
        let project = null;
        if (start < 0) { return {project, command: null}; }
        const valued = new Set(["-p", "--project-name", "-f", "--file", "--profile", "--env-file", "--project-directory", "--progress", "--ansi"]);
        for (let index = start + 1; index < argv.length; index++) {
            const value = argv[index];
            if (!value) { continue; }
            if (!value.startsWith("-")) { return {project, command: value}; }
            const [option, ...parts] = value.split("=");
            if (valued.has(option)) {
                const argument = parts.length ? parts.join("=") : argv[++index];
                if (!argument || argument.startsWith("-")) { return {project, command: null}; }
                if (["-p", "--project-name"].includes(option)) { project = argument; }
            } else if (!["--all-resources", "--compatibility", "--dry-run"].includes(option)) {
                return {project, command: null};
            }
        }
        return {project, command: null};
    }

    function targetsResource(argv, identity, attemptId) {
        if (!identity) { return null; }
        const request = composeRequest(argv);
        // Strong matches take precedence over a project-only read exemption.
        for (const value of argv) {
            if (identity.volume && (value === identity.volume || value.includes(`source=${identity.volume},`))) { return {resource: identity.volume}; }
            if (attemptId && value.includes(attemptId)) { return {resource: attemptId}; }
            if (identity.key && configuration.targetsTemplateProcess(value, identity)) { return {resource: identity.key}; }
        }
        if (identity.project && (request.project === identity.project || argv.includes(identity.project))) {
            return {resource: identity.project, command: request.command, projectOnly: true};
        }
        return null;
    }

    function classifyProcessTag(entries, token, identity, discoverOwner, targetsIdentity) {
        let ambiguous = false;
        let discoveredId;
        if (!discoverOwner && entries.includes(`${ATTEMPT_ENV}=${token}`)) { return {ambiguous, discoveredId}; }
        const tagged = entries.find(value => value.startsWith(`${ATTEMPT_ENV}=`));
        if (!identity || !discoverOwner && tagged) { return null; }
        if (!tagged && targetsIdentity.projectOnly && ["logs", "ps", "config", "top", "events", "images", "ls", "port", "version"].includes(targetsIdentity.command)) { return null; }
        ambiguous = Boolean(targetsIdentity);
        if (!ambiguous) { return null; }
        const prefix = `${ATTEMPT_ENV}=${discoverOwner}:`;
        if (discoverOwner && tagged?.startsWith(prefix)) {
            discoveredId = tagged.slice(prefix.length);
            if (/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(discoveredId)) { ambiguous = false; }
        }
        return {ambiguous, discoveredId};
    }

    async function processInspectionFailure(pid, error) {
        if (["ENOENT", "ESRCH"].includes(error.code)) { return null; }
        if (error.code === "EACCES" && await processGone(pid)) { return null; }
        throw new Error(`Cannot verify resource attempt process ${pid}: ${error.code ?? error.message}`);
    }

    async function processGone(pid) {
        try { return (await processState(pid)).zombie; } catch (error) {
            return ["ENOENT", "ESRCH"].includes(error.code);
        }
    }
    function signalProcess(pid, signal) {
        try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") { throw error; } }
    }
    async function signalAttemptProcess(fact, attempt, signal) {
        const current = await processFact(fact.pid, attemptToken(attempt), attempt.identity, attempt.id);
        if (current?.started === fact.started && !current.ambiguous) { signalProcess(fact.pid, signal); }
    }

    async function stopOneContainer(id, {roles, template, required, onlyRoles}) {
        const inspect = async () => {
            const result = await exec("docker", ["inspect", id], {cleanup: true, allowFailure: true});
            if (result.code !== 0) {
                if ([`error: no such object: ${id}`, `error: no such container: ${id}`].includes(result.stderr.trim().toLowerCase())) { return null; }
                throw new Error("Cannot inspect abandoned resource container.");
            }
            const containers = JSON.parse(result.stdout);
            const [container] = containers;
            const role = container?.Config?.Labels?.[`${configuration.labelPrefix}role`];
            if (containers.length !== 1 || !roles.includes(role) || container?.Config?.Labels?.[template ? `${configuration.labelPrefix}issue` : `${configuration.labelPrefix}template`]
                || !labelsMatch(container?.Config?.Labels, {...required, [`${configuration.labelPrefix}role`]: role}) || !container.Id?.startsWith(id)) {
                throw new Error("Cannot confirm abandoned resource container identity.");
            }
            return container;
        };
        const container = await inspect();
        if (!container) { return; }
        if (onlyRoles && !onlyRoles.includes(container.Config.Labels[`${configuration.labelPrefix}role`])) { return; }
        if (!await confirmContainerStopped(container, inspect)) { return; }
        const stopped = await inspect();
        if (!stopped) { return; }
        if (stopped.State?.Running !== false) { throw new Error("Resource container has not stopped."); }
        const result = await exec("docker", ["rm", stopped.Id], {cleanup: true, allowFailure: true});
        if (result.code !== 0 && await inspect()) { throw new Error("Resource container removal was not confirmed."); }
    }

    async function confirmContainerStopped(container, inspect) {
        if (!container.State?.Running) { return true; }
        const result = await exec("docker", ["stop", "--time", "2", container.Id], {cleanup: true, allowFailure: true});
        if (result.code !== 0) {
            const current = await inspect();
            if (!current) { return false; }
            if (current.State?.Running !== false) { throw new Error("Resource container stop was not confirmed."); }
        }
        return true;
    }

    async function stopTemplateNetworks(attempt, required) {
        const listed = await exec("docker", ["network", "ls", "-q", "--filter", `label=${configuration.labelPrefix}installation=${attempt.installationId}`, "--filter", `label=${configuration.labelPrefix}attempt=${attempt.id}`], {cleanup: true});
        for (const id of listed.stdout.split(/\s+/).filter(Boolean)) { await removeTemplateNetwork(id, required); }
    }

    async function removeTemplateNetwork(id, required) {
        const inspect = async () => {
            const result = await exec("docker", ["network", "inspect", id], {cleanup: true, allowFailure: true});
            if (result.code !== 0) {
                if ([`error: no such network: ${id}`, `error response from daemon: network ${id} not found`].includes(result.stderr.trim().toLowerCase())) { return null; }
                throw new Error("Cannot inspect abandoned template network.");
            }
            const values = JSON.parse(result.stdout), value = values[0];
            if (values.length !== 1 || !value.Id?.startsWith(id) || !value.Created || value.Labels?.[`${configuration.labelPrefix}issue`]
                || !labelsMatch(value.Labels, {...required, [`${configuration.labelPrefix}role`]: "template-task"}) || Object.keys(value.Containers ?? {}).length) {
                throw new Error("Cannot confirm detached template network identity.");
            }
            return value;
        };
        const original = await inspect(); if (!original) { return; }
        const current = await inspect(); if (!current) { return; }
        if (original.Id !== current.Id || original.Created !== current.Created) { throw new Error("Template network generation changed."); }
        await exec("docker", ["network", "rm", current.Id], {cleanup: true, allowFailure: true});
        if (await inspect()) { throw new Error("Template network removal was not confirmed."); }
    }

    return {ATTEMPT_ENV, attemptToken, attemptPath, buildDirectory, saveAttempt, readAttempts, publicationMatches, assertAttemptVolume, attemptProcesses, discoverAttemptProcesses, stopAttemptProcesses, stopAttemptContainers, assertBuildDirectory, removeBuildDirectory, removeAttemptJournal, generationOf};
}
