import { fchmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";

import path from "node:path";

import process from "node:process";

import { randomUUID } from "node:crypto";


export function createRegistry(dependencies, configuration) {
    const { METADATA_LOCK_TIMEOUT_MS, withLock } = dependencies.lock;
    const {assertLocksHeld, heldLock} = dependencies.signals;
    const INDEX_STORAGE_VERSION = configuration.indexStorageVersion;


    const REGISTRY_FILE = "environments.json";
    const CONFIG_FILE = "config.env";
    const GH_CACHE_TTL_MS = 15 * 60 * 1000;

    function registryPath(paths) {
        return path.join(paths.directory, REGISTRY_FILE);
    }

    function configPath(paths) {
        return path.join(paths.directory, CONFIG_FILE);
    }

    function issueLock(paths, issue) {
        return path.join(paths.locks, `issue-${issue}.lock`);
    }

    function indexLock(paths, issue) {
        return path.join(paths.worktrees, configuration.naming.envAlias(issue), "var/agent/locks/codebase-memory.lock");
    }

    function indexBuildLock(paths) {
        return path.join(paths.locks, "codebase-memory-index.lock");
    }

    function cacheLock(paths) {
        return path.join(paths.locks, "dependency-cache.lock");
    }

    function atomicWrite(filename, content, mode = 0o600) {
        assertLocksHeld();
        mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
        const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
        const descriptor = openSync(temporary, "wx", mode);
        try {
            fchmodSync(descriptor, mode);
            writeFileSync(descriptor, content);
            fsyncSync(descriptor);
        } finally {
            closeSync(descriptor);
        }
        renameSync(temporary, filename);
        const directory = openSync(path.dirname(filename), "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
    }

    function readJson(filename, label) {
        if (!existsSync(filename)) {
            return null;
        }
        const stat = lstatSync(filename);
        if (!stat.isFile() || stat.isSymbolicLink()) {
            throw new Error(`${label} must be a regular file.`);
        }
        return JSON.parse(readFileSync(filename, "utf8"));
    }

    function readRegistry(paths) {
        const filename = registryPath(paths);
        try { lstatSync(filename); } catch (error) {
            if (error.code === "ENOENT") { return {version: 1, environments: []}; }
            throw error;
        }
        const value = readJson(filename, "Environment registry");
        if (!value || value.version !== 1 || !Array.isArray(value.environments)) {
            throw new Error("Invalid environment registry.");
        }
        return value;
    }

    function updateRegistry(paths, update, {cleanupIssue = null} = {}) {
        if (cleanupIssue !== null) { heldLock(issueLock(paths, cleanupIssue)); }
        return withLock(path.join(paths.locks, "environments.lock"), "exclusive", async () => {
            const registry = readRegistry(paths);
            const result = await update(registry);
            atomicWrite(registryPath(paths), `${JSON.stringify(registry, null, 2)}\n`);
            return result;
        }, {timeoutMs: METADATA_LOCK_TIMEOUT_MS, cleanup: cleanupIssue !== null});
    }

    function identitySources(paths, registry) {
        const filename = path.join(paths.directory, "installation-id");
        const stat = lstatSync(filename, {throwIfNoEntry: false});
        if (stat && !stat.isFile()) { throw new Error("Installation identity must be a regular file."); }
        const durable = stat && readFileSync(filename, "utf8").trim();
        const recorded = registry.installationId;
        for (const id of [durable, recorded]) {
            if (id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))) {
                throw new Error("Invalid installation identity in environment registry.");
            }
        }
        if (durable && recorded && durable !== recorded) { throw new Error("Conflicting installation identity in environment registry."); }
        const owner = durable ?? recorded;
        if (owner && registry.environments.some(record => [
            ...Object.values(record.runtimeResources ?? {}), ...Object.values(record.attempts ?? {}),
            ...Object.values(record.databases ?? {}).map(state => state.identity),
            ...Object.values(record.privateResources ?? {}).map(state => state.identity),
            ...Object.values(record.legacyResources ?? {}),
        ].some(identity => identity?.installationId !== undefined && identity.installationId !== owner))) {
            throw new Error("Conflicting installation identity in resource metadata.");
        }
        return {filename, durable, recorded};
    }

    function preparedOnly(record) {
        return (record.runtimeMode === "prepared" || (record.runtimeMode === undefined && record.creation?.stage === "complete" && !record.projectBase))
            && !record.infrastructureAttempted && !record.activation && !record.removal
            && !record.privateResources && !record.legacyResources && !record.runtimeResources && !record.attempts && !record.databases && !record.initialization
            && !Object.values(record.templates ?? {}).some(Boolean);
    }

    function readInstallationId(paths, registry) {
        const {durable, recorded} = identitySources(paths, registry);
        if (durable && recorded) { return durable; }
        if (registry.environments.every(preparedOnly)) { throw new Error("Incomplete installation identity. Repeat prepare from the managing checkout."); }
        throw new Error("Missing installation identity after activation. Verify resource provenance before recovery.");
    }

    function installationId(paths, {preparing = false} = {}) {
        return updateRegistry(paths, registry => {
            const {filename, durable, recorded} = identitySources(paths, registry);
            if (preparing && !durable && !recorded && !registry.environments.every(preparedOnly)) {
                throw new Error("Missing installation identity after activation. Verify resource provenance before recovery.");
            }
            const id = durable ?? recorded ?? randomUUID();
            if (!durable) { atomicWrite(filename, `${id}\n`); }
            registry.installationId = id;
            return id;
        });
    }

    // The intent is part of the existing environment, not a second resource registry.
    function checkpointAttempt(paths, issue, attempt) {
        if (!attempt?.id || !attempt.operation || !attempt.installationId) {
            throw new Error("An attempt requires id, installation identity and operation.");
        }
        return updateRegistry(paths, registry => {
            const environment = findEnvironment(registry, issue);
            if (!environment) { throw new Error(`Environment ${issue} is not registered.`); }
            if (attempt.installationId !== registry.installationId) { throw new Error("Attempt belongs to another installation."); }
            const previous = environment.attempts?.[attempt.id];
            if (Object.hasOwn(attempt, "applicationExposed") && typeof attempt.applicationExposed !== "boolean") {
                throw new Error("Application exposure evidence must be a boolean.");
            }
            if (previous?.applicationExposed === true && Object.hasOwn(attempt, "applicationExposed") && attempt.applicationExposed !== true) {
                throw new Error("Application exposure evidence cannot be revoked for the same attempt.");
            }
            environment.attempts = {...environment.attempts, [attempt.id]: {...previous, ...attempt}};
        });
    }

    function findEnvironment(registry, issue) {
        return registry.environments.find(item => Number(item.issue) === Number(issue)) ?? null;
    }

    function upsertEnvironment(paths, environment) {
        return updateRegistry(paths, registry => {
            const index = registry.environments.findIndex(item => Number(item.issue) === Number(environment.issue));
            if (index === -1) {
                registry.environments.push(environment);
            } else {
                registry.environments[index] = {...registry.environments[index], ...environment};
            }
            registry.environments.sort((a, b) => Number(a.issue) - Number(b.issue));
        });
    }

    function removeEnvironment(paths, issue) {
        return updateRegistry(paths, registry => {
            registry.environments = registry.environments.filter(item => Number(item.issue) !== Number(issue));
        });
    }

    function checkpointDatabase(paths, issue, kind, state, templateKey = null) {
        return updateRegistry(paths, registry => {
            const environment = findEnvironment(registry, issue);
            if (!environment) {
                throw new Error(`Environment ${issue} is not registered.`);
            }
            environment.databases = {...environment.databases, [kind]: state};
            if (templateKey !== null) {
                environment.templates = {...environment.templates, [kind]: templateKey};
            }
        });
    }

    function clearDatabaseCheckpoint(paths, issue, kind) {
        return updateRegistry(paths, registry => {
            const environment = findEnvironment(registry, issue);
            if (environment?.databases) {
                const {[kind]: _removed, ...rest} = environment.databases;
                environment.databases = rest;
            }
        });
    }

    function checkpointInitialization(paths, issue, kind, state, {cleanup = false} = {}) {
        return updateRegistry(paths, async registry => {
            const environment = findEnvironment(registry, issue);
            if (!environment) {
                throw new Error(`Environment ${issue} is not registered.`);
            }
            environment.initialization = {...environment.initialization, [kind]: typeof state === "function" ? await state() : state};
        }, {cleanupIssue: cleanup ? issue : null});
    }

    function initializationStatus(paths, issue, kind) {
        if (!["dev", "test"].includes(kind)) { throw new Error("Invalid initialization kind."); }
        const status = findEnvironment(readRegistry(paths), issue)?.initialization?.[kind]?.status;
        return ["ready", "pending", "in-progress", "failed"].includes(status) ? status : "unknown";
    }

    function checkpointIntent(paths, issue, field, patch, {cleanup = false} = {}) {
        if (!["creation", "move", "activation", "removal"].includes(field)) { throw new Error("Invalid environment intent."); }
        return updateRegistry(paths, registry => {
            let environment = findEnvironment(registry, issue);
            if (!environment) { environment = {issue: Number(issue)}; registry.environments.push(environment); }
            environment[field] = {...environment[field], ...patch};
            return environment[field];
        }, {cleanupIssue: cleanup ? issue : null});
    }

    function parseConfig(text) {
        const values = {};
        for (const line of String(text).split("\n")) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) {
                continue;
            }
            const index = trimmed.indexOf("=");
            if (index > 0) {
                values[trimmed.slice(0, index)] = trimmed.slice(index + 1);
            }
        }
        return values;
    }

    function readConfig(paths) {
        const filename = configPath(paths);
        const values = existsSync(filename) ? parseConfig(readFileSync(filename, "utf8")) : {};
        return {
            tailscaleEnabled: values.TAILSCALE_ENABLED === "1",
            memoryWarnMb: Number.parseInt(values.ENV_MEMORY_WARN_MB ?? "2048", 10),
        };
    }

    function writeConfig(paths, config) {
        atomicWrite(configPath(paths), [
            "# Generated by multienv. Do not edit while an environment command is running.",
            `TAILSCALE_ENABLED=${config.tailscaleEnabled ? 1 : 0}`,
            `ENV_MEMORY_WARN_MB=${config.memoryWarnMb}`,
            "",
        ].join("\n"));
    }

    function indexStatePath(paths, issue) {
        return path.join(paths.directory, "codebase-memory", `${issue}.json`);
    }

    function readIndexState(paths, issue) {
        const value = readJson(indexStatePath(paths, issue), "Codebase-memory state");
        // A central-store ready marker does not describe the worktree-local store.
        return value?.storageVersion === INDEX_STORAGE_VERSION ? value : {issue: Number(issue), status: "missing"};
    }

    function writeIndexState(paths, issue, state) {
        atomicWrite(indexStatePath(paths, issue), `${JSON.stringify({issue: Number(issue), ...state, storageVersion: INDEX_STORAGE_VERSION, updatedAt: new Date().toISOString()}, null, 2)}\n`);
    }

    function ghCachePath(paths, key) {
        return path.join(paths.directory, "gh-cache", `${key.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
    }

    function readGhCache(paths, key, now = Date.now()) {
        const value = readJson(ghCachePath(paths, key), "GitHub cache");
        if (!value || typeof value.fetchedAt !== "number" || now - value.fetchedAt > GH_CACHE_TTL_MS) {
            return null;
        }
        return value.value;
    }

    function writeGhCache(paths, key, value, now = Date.now()) {
        atomicWrite(ghCachePath(paths, key), `${JSON.stringify({fetchedAt: now, value}, null, 2)}\n`);
    }

    function environmentIssuesFromLabels(dockerOutput) {
        const issues = new Set();
        for (const line of String(dockerOutput).split("\n")) {
            const value = line.trim();
            if (/^[1-9]\d*$/.test(value)) {
                issues.add(Number(value));
            }
        }
        return [...issues].sort((a, b) => a - b);
    }

    function worktreeIssueNames(paths) {
        if (!existsSync(paths.worktrees)) {
            return [];
        }
        return readdirSync(paths.worktrees).map(configuration.issueFromAlias).filter(issue => issue !== null).sort((a, b) => a - b);
    }

    return {registryPath, configPath, issueLock, indexLock, indexBuildLock, cacheLock, atomicWrite, readRegistry, readInstallationId, installationId, checkpointAttempt, findEnvironment, upsertEnvironment, removeEnvironment, checkpointDatabase, clearDatabaseCheckpoint, checkpointInitialization, initializationStatus, checkpointIntent, readConfig, writeConfig, indexStatePath, readIndexState, writeIndexState, ghCachePath, readGhCache, writeGhCache, environmentIssuesFromLabels, worktreeIssueNames};
}
