import {randomUUID} from "node:crypto";
import path from "node:path";
import {assertNotAborted} from "./signals.mjs";
import {exec} from "./exec.mjs";
import {composeOperation} from "./compose-invocation.mjs";

export function socketExecutor(socket, run = exec) {
    if (socket === undefined) { return run; }
    if (typeof socket !== "string" || !path.isAbsolute(socket) || /[\0\r\n]/.test(socket)) {
        throw new Error("Expected an absolute local Docker socket path.");
    }
    return (command, args, options = {}) => {
        if (command !== "docker") { return run(command, args, options); }
        const env = {...(options.env ?? process.env), DOCKER_HOST: `unix://${socket}`};
        delete env.DOCKER_CONTEXT;
        delete env.DOCKER_TLS_VERIFY;
        delete env.DOCKER_CERT_PATH;
        return run(command, args, {...options, env});
    };
}

function projection(model, healthCommand) {
    const {services, volumes, networks} = model;
    const project = entries => Object.fromEntries(Object.entries(entries ?? {}).map(([key, {name, labels}]) => [key, {name, labels}]));
    return structuredClone({volumes: project(volumes), networks: project(networks),
        services: Object.fromEntries(Object.entries(services).map(([name, service]) => {
            const {image, hostname, profiles, ports, depends_on, networks, volumes, labels, healthcheck} = service;
            return [name, {image, hostname, profiles, ports, depends_on, networks, volumes, labels,
                healthcheck: healthcheck && !healthcheck.disable ? {
                    matches: typeof healthCommand === "string" && Array.isArray(healthcheck.test) && healthcheck.test.includes(healthCommand),
                } : undefined}];
        }))});
}

async function definitions(docker, root, issue, edge, profiles, {service, field, healthCommand}) {
    const options = {includeDatabase: false, includeEnvironment: false};
    const read = kind => docker.composeModel(root, issue, kind, edge, {...options, profiles: ["*"]});
    const dev = await read("dev"), test = await read("test");
    const defaults = await docker.composeModel(root, issue, "dev", edge, {...options, profiles});
    const value = model => model.services[service]?.environment?.[field];
    const left = value(dev), right = value(test);
    return {dev: projection(dev, healthCommand), test: projection(test, healthCommand), defaultServices: Object.keys(defaults.services),
        distinct: typeof left === "string" && typeof right === "string" && left !== "" && right !== "" && left !== right};
}

// A callback can start a task without awaiting it. Drain these tasks before
// releasing the issue lock or deleting a temporary variant overlay.
async function scoped(callback, info, operations) {
    const pending = new Set();
    let open = true;
    Object.entries(operations).forEach(([name, operation]) => {
        info[name] = (...args) => {
            if (!open) { throw new Error("Project operation has ended."); }
            const task = operation(...args);
            pending.add(task);
            task.then(() => pending.delete(task), () => pending.delete(task));
            return task;
        };
    });
    try { return await callback(Object.freeze(info)); }
    finally { open = false; await Promise.allSettled(pending); }
}

export async function projectOperation(engine, {operation, kind, variant, ...other}, callback) {
    const {paths, modules, configuration, callerRoot: root} = engine;
    const {registry, lifecycle, docker, teardown, resources, lock} = modules;
    const identityOnly = operation === "identity", write = operation === "write";
    if (variant !== undefined && (typeof variant !== "string" || !variant)) { throw new Error("Invalid variant."); }
    if (Object.keys(other).length || typeof callback !== "function" ||
        (identityOnly ? kind !== undefined || variant !== undefined :
            !["preview", "read", "write"].includes(operation) || !["dev", "test"].includes(kind) || !configuration.capabilities[kind])) {
        throw new Error("Invalid project runtime request.");
    }
    const issue = lifecycle.callerIssue(paths);
    return lock.withLock(registry.issueLock(paths, issue), write ? "exclusive" : "shared", async () => {
        const environment = lifecycle.runtimeRecord(paths, issue);
        const installationId = registry.readInstallationId(paths, registry.readRegistry(paths));
        const edge = lifecycle.runtimeConfig(paths).tailscaleEnabled;
        const info = {issue, installationId, edge};
        if (identityOnly) { return callback(Object.freeze(info)); }
        lifecycle.guardRuntime(paths, kind);
        const identity = environment.runtimeResources?.[kind];
        if (identity?.installationId !== installationId || identity.role !== "environment") { throw new Error("Stack installation mismatch."); }
        const stack = [root, issue, kind, edge];
        const options = {variant};
        docker.composeInvocation(...stack, options);
        teardown.databaseGeneration(environment, issue, kind, "project operation");
        if (operation === "preview") {
            const overlay = docker.readEnvironmentIdentity(root, issue, kind);
            if (!overlay || !resources.labelsMatch(resources.resourceLabels(overlay), resources.resourceLabels(identity))) {
                throw new Error("Environment overlay identity mismatch.");
            }
            return callback(Object.freeze({...info, project: configuration.projectName(issue, kind)}));
        }
        return docker.withVariantOverlay(...stack, options, async selection => {
            const model = await docker.validateEnvironmentIdentity(...stack, identity, null, selection);
            const owned = () => teardown.assertComposeProjectOwned(...stack, configuration, {...selection, action: "config"});
            const snapshots = await owned();
            const project = configuration.projectName(issue, kind);
            const owner = {issue, installationId, environment};
            const labels = resources.resourceLabels(identity);
            function describe(item) {
                const {Name, State} = item.value;
                return {id: item.id, name: Name?.replace(/^\//, ""), labels: {...item.labels}, pid: State.Pid, status: State.Status, running: State.Running};
            }
            const containers = items => items.filter(item => item.type === "container" && teardown.containerProjectKind(item, issue) === kind).map(describe);
            async function checked(id, expected) {
                if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) { throw new Error("Expected a full container ID."); }
                const item = await docker.inspectResource("container", id);
                if (!item || item.id !== id || teardown.containerProjectKind(item, issue) !== kind || !resources.labelsMatch(item.labels, expected)) {
                    throw new Error("Container ownership mismatch.");
                }
                await teardown.assertCurrentResource(item, issue, installationId, environment, model);
                return item;
            }
            const operations = {
                async list() { return containers(await owned()); },
                async inspect(id, expected = {}) { return describe(await checked(id, expected)); },
                async processInfo(id, expected, action) {
                    const item = await checked(id, expected);
                    if (!["logs", "top"].includes(action)) { throw new Error("Unknown container query."); }
                    const args = action === "logs" ? ["logs", "--tail", "100", item.id] : ["top", item.id, "-eo", "pid,comm"];
                    return modules.exec.exec("docker", args);
                },
            };
            if (kind === "test") { operations.compare = query => definitions(docker, root, issue, edge, configuration.stack.profiles.dev, query); }
            if (write && kind === "test") {
                // The project owns the peer. Keep both immutable IDs through cleanup.
                operations.withNetwork = async (id, expected, run) => {
                    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || !Object.keys(expected).length || typeof run !== "function") {
                        throw new Error("Expected a peer ID, ownership labels and a callback.");
                    }
                    const name = model.networks.default.name;
                    const network = await docker.inspectResource("network", name);
                    if (!network || !resources.labelsMatch(network.labels, labels)) { throw new Error("TEST network ownership mismatch."); }
                    await teardown.assertCurrentResource(network, issue, installationId, environment, model);
                    const peer = await docker.inspectResource("container", id);
                    if (peer?.id !== id || teardown.containerProjectKind(peer, issue) || !resources.labelsMatch(peer.labels, expected) || peer.value.NetworkSettings?.Networks?.[name]) {
                        throw new Error("Unconfirmed peer ownership or existing TEST attachment.");
                    }
                    // Finish the handoff even on SIGTERM. A lost reply is ambiguous:
                    // only our unique endpoint alias proves that we attached this peer.
                    const alias = `multienv-${randomUUID()}`;
                    const disconnect = () => modules.exec.exec("docker", ["network", "disconnect", network.id, id], {cleanup: true});
                    assertNotAborted();
                    try {
                        await modules.exec.exec("docker", ["network", "connect", "--alias", alias, network.id, id], {cleanup: true});
                    } catch (error) {
                        const current = await docker.inspectResource("container", id);
                        const endpoint = current?.value.NetworkSettings?.Networks?.[name];
                        if (current?.id === id && endpoint?.NetworkID === network.id && endpoint.Aliases?.includes(alias)) {
                            await disconnect();
                        }
                        throw error;
                    }
                    try {
                        assertNotAborted();
                        return await run();
                    } finally { await disconnect(); }
                };
            }
            if (write) {
                operations.compose = async args => {
                    if (!Array.isArray(args) || args.some(arg => typeof arg !== "string")) { throw new Error("Expected Compose arguments."); }
                    const argv = [...args];
                    const {action, help, starting} = composeOperation(argv, {fixedModel: true});
                    if (help || !["up", "run", "exec"].includes(action) || argv[0] !== action) { throw new Error("Unsupported project Compose operation."); }
                    await teardown.assertComposeProjectOwned(...stack, configuration, {...selection, action, starting, requirePrepared: starting});
                    return docker.compose(...stack, argv, {...selection, allowFailure: true});
                };
                operations.control = async (id, expected, action) => {
                    if (!["stop", "remove"].includes(action)) { throw new Error("Unknown container action."); }
                    const item = await checked(id, expected);
                    await teardown.actOnResource(item, action, {...owner, stopTimeout: "-1"});
                };
                operations.exec = async (id, expected, args, input) => {
                    const item = await checked(id, expected);
                    return modules.exec.exec("docker", ["exec", "-i", item.id, ...args], {input});
                };
            }
            return scoped(callback, {...info, project, labels, model: projection(model), containers: containers(snapshots)}, operations);
        });
    });
}
