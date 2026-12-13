import {lstatSync, realpathSync, writeFileSync} from "node:fs";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {protectComposeEnvironment} from "./compose-invocation.mjs";
import {renderTemplate} from "./config.mjs";

export function createEdge({exec: {exec}, docker, git, naming, lock, registry}, configuration) {
    const declaration = configuration.edge;
    const enabled = configuration.features.edge;

    function configDirectory(paths, options) {
        return git.safeDirectory(paths.main, declaration.configDirectory, options);
    }

    function authKeyStatus(directory) {
        const filename = path.join(directory, "authkey");
        const stat = lstatSync(filename, {throwIfNoEntry: false});
        if (stat && (!stat.isFile() || (stat.mode & 0o777) !== 0o600)) {
            throw new Error("Tailscale auth key must be a regular file with mode 600.");
        }
        return {filename, present: Boolean(stat), populated: Boolean(stat?.size)};
    }

    async function edgeCompose(paths, args, options, {renderModel = false, directory} = {}) {
        const file = path.join(paths.main, declaration.composeFile);
        const info = lstatSync(file, {throwIfNoEntry: false});
        if (!info?.isFile() || realpathSync(file) !== file) {
            throw new Error(`Invalid edge Compose file: ${file}.`);
        }
        const env = {...process.env, [declaration.configEnvironment]: directory ?? configDirectory(paths), ...options.env};
        protectComposeEnvironment(configuration, env);
        delete env.COMPOSE_PROJECT_NAME;
        const topology = !renderModel && configuration.version === 2 ? await validateModel(paths) : declaration;
        const project = renderModel ? [] : ["--project-name", topology.projectName];
        return exec("docker", ["compose", "-f", file, ...project, ...args], {cwd: paths.main, ...options, env});
    }

    async function validateModel(paths, {create = true} = {}) {
        const directory = configDirectory(paths, {create});
        const {stdout} = await edgeCompose(paths, ["config", "--format", "json"], {}, {renderModel: true, directory});
        const model = JSON.parse(stdout);
        if (configuration.version === 2) {
            const candidates = Object.entries(model.services ?? {}).filter(([name, service]) => (!declaration.service || name === declaration.service)
                && service.volumes?.some(mount => mount.type === "bind" && mount.source === directory));
            if (candidates.length !== 1) { throw new Error("Expected one edge service with the configured directory; declare edge.service when ambiguous."); }
            const [serviceName, service] = candidates[0];
            const networks = Object.keys(service.networks ?? {}).map(key => model.networks?.[key]?.name).filter(name => name && (!declaration.network || name === declaration.network));
            const states = (service.volumes ?? []).filter(mount => mount.type === "volume" && !mount.read_only
                && (!service.environment?.TS_STATE_DIR || mount.target === service.environment.TS_STATE_DIR))
                .map(mount => model.volumes?.[mount.source]?.name).filter(name => name && (!declaration.stateVolume || name === declaration.stateVolume));
            if (!model.name || declaration.projectName && model.name !== declaration.projectName || networks.length !== 1 || states.length !== 1) {
                throw new Error("Ambiguous edge project, network or state volume; provide an explicit edge binding.");
            }
            return {...declaration, projectName: model.name, service: serviceName, network: networks[0], stateVolume: states[0]};
        }
        const service = model.services?.[declaration.service];
        const network = Object.keys(service?.networks ?? {}).some(key => model.networks?.[key]?.name === declaration.network);
        const state = service?.volumes?.some(mount => mount.type === "volume" && model.volumes?.[mount.source]?.name === declaration.stateVolume);
        const bind = service?.volumes?.some(mount => mount.type === "bind" && mount.source === directory);
        if (model.name !== declaration.projectName || !service || !network || !state || !bind) {
            throw new Error("Edge Compose model does not match the declared project, service, network, state volume or configuration directory.");
        }
        return declaration;
    }

    async function edgeReady(paths) {
        const topology = configuration.version === 2 ? await validateModel(paths) : declaration;
        const key = authKeyStatus(configDirectory(paths));
        if (key.populated) { return {ready: true, source: "authkey"}; }
        const state = await docker.inspectVolume(topology.stateVolume);
        if (state.status === "error") { throw new Error(state.reason); }
        return {ready: state.status === "present", source: state.status === "present" ? "state" : null};
    }

    async function startEdge(paths, log) {
        const topology = await validateModel(paths);
        const directory = configDirectory(paths);
        const key = authKeyStatus(directory);
        const serve = path.join(directory, "serve.json");
        // On first use, containerboot needs both files, even when node state supplies the identity.
        for (const [file, contents] of [[key.filename, ""], [serve, "{}\n"]]) {
            try { writeFileSync(file, contents, {mode: 0o600, flag: "wx"}); }
            catch (error) {
                if (error.code !== "EEXIST" || !lstatSync(file).isFile()) { throw error; }
            }
        }
        await edgeCompose(paths, ["up", "-d", topology.service], {log});
    }

    async function stopEdge(paths, log) {
        const topology = await validateModel(paths);
        await edgeCompose(paths, ["stop", topology.service], {cleanup: true, log});
    }

    async function tailnetNodeName(paths, attempts = 20) {
        if (!enabled) { return null; }
        const topology = configuration.version === 2 ? await validateModel(paths) : declaration;
        for (let attempt = 0; attempt < attempts; attempt++) {
            const result = await edgeCompose(paths, ["exec", "-T", topology.service, "tailscale", "status", "--json"], {allowFailure: true});
            if (result.code === 0 && result.stdout) {
                try {
                    const status = JSON.parse(result.stdout);
                    const name = status?.Self?.DNSName ?? status?.Self?.HostName;
                    if (typeof name === "string" && name) { return name.replace(/\.$/, ""); }
                } catch (error) { if (!(error instanceof SyntaxError)) { throw error; } }
            }
            if (attempt + 1 < attempts) { await sleep(500); }
        }
        return null;
    }

    function webTarget(model, issue, topology) {
        const service = model.services?.[configuration.stack.services.dev?.web];
        const networks = Object.keys(service?.networks ?? {}).filter(key => model.networks?.[key]?.name === topology.network);
        if (networks.length !== 1) { throw new Error("Expected one web connection to the edge network."); }
        const alias = declaration.webAlias ? renderTemplate(declaration.webAlias, {issue, alias: naming.envAlias(issue)}) : null;
        const aliases = [...new Set(service.networks[networks[0]]?.aliases ?? [])].filter(value => !alias || value === alias);
        const ports = [...new Set([...(service.ports ?? []).filter(port => !port.protocol || port.protocol === "tcp").map(port => Number(port.target)),
            ...(service.expose ?? []).filter(port => !String(port).includes("/udp")).map(port => Number(String(port).split("/")[0]))])]
            .filter(port => Number.isInteger(port) && port > 0 && port <= 65535 && (!declaration.webPort || port === declaration.webPort));
        if (aliases.length !== 1 || ports.length !== 1) { throw new Error("Ambiguous edge web alias or target port; declare edge.webAlias/webPort."); }
        return `http://${aliases[0]}:${ports[0]}`;
    }

    async function serveConfig(paths, nodeName, issues) {
        const tcp = {}, web = {};
        const topology = configuration.version === 2 ? await validateModel(paths) : declaration;
        for (const issue of [...issues].sort((a, b) => a - b)) {
            const url = new URL(naming.tailnetAddress(nodeName, issue));
            const port = url.port || "443";
            const alias = declaration.webAlias ? renderTemplate(declaration.webAlias, {issue, alias: naming.envAlias(issue)}) : null;
            let target = `http://${alias}:${declaration.webPort}`;
            if (configuration.version === 2) {
                const environment = registry.findEnvironment(registry.readRegistry(paths), issue);
                if (!environment?.worktree) { throw new Error(`Missing worktree for edge issue ${issue}.`); }
                target = webTarget(await docker.composeModel(environment.worktree, issue, "dev", true), issue, topology);
            }
            tcp[port] = {HTTPS: true};
            web[`${url.hostname}:${port}`] = {Handlers: {"/": {Proxy: target}}};
        }
        return issues.length ? {TCP: tcp, Web: web} : {};
    }

    async function writeServeConfiguration(paths, readIssues) {
        return lock.withLock(path.join(paths.locks, "edge-config.lock"), "exclusive", async () => {
            const issues = await readIssues();
            const nodeName = issues.length ? await tailnetNodeName(paths) : null;
            if (issues.length && !nodeName) { throw new Error("Cannot read the Tailscale node name from the edge service."); }
            const result = await serveConfig(paths, nodeName, issues);
            registry.atomicWrite(path.join(configDirectory(paths), "serve.json"), `${JSON.stringify(result, null, 2)}\n`);
            return result;
        }, {timeoutMs: lock.METADATA_LOCK_TIMEOUT_MS});
    }

    return {enabled, edgeReady, startEdge, stopEdge, tailnetNodeName, writeServeConfiguration, validateModel, webTarget};
}
