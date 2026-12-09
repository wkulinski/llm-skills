import {lstatSync, realpathSync, writeFileSync} from "node:fs";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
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
        const env = {...process.env, [declaration.configEnvironment]: directory ?? configDirectory(paths)};
        delete env.COMPOSE_PROJECT_NAME;
        const project = renderModel ? [] : ["--project-name", declaration.projectName];
        return exec("docker", ["compose", "-f", file, ...project, ...args], {cwd: paths.main, env, ...options});
    }

    async function validateModel(paths, {create = true} = {}) {
        const directory = configDirectory(paths, {create});
        const {stdout} = await edgeCompose(paths, ["config", "--format", "json"], {}, {renderModel: true, directory});
        const model = JSON.parse(stdout);
        const service = model.services?.[declaration.service];
        const network = Object.keys(service?.networks ?? {}).some(key => model.networks?.[key]?.name === declaration.network);
        const state = service?.volumes?.some(mount => mount.type === "volume" && model.volumes?.[mount.source]?.name === declaration.stateVolume);
        const bind = service?.volumes?.some(mount => mount.type === "bind" && mount.source === directory);
        if (model.name !== declaration.projectName || !service || !network || !state || !bind) {
            throw new Error("Edge Compose model does not match the declared project, service, network, state volume or configuration directory.");
        }
    }

    async function edgeReady(paths) {
        const key = authKeyStatus(configDirectory(paths));
        if (key.populated) { return {ready: true, source: "authkey"}; }
        const state = await docker.inspectVolume(declaration.stateVolume);
        if (state.status === "error") { throw new Error(state.reason); }
        return {ready: state.status === "present", source: state.status === "present" ? "state" : null};
    }

    async function startEdge(paths, log) {
        await validateModel(paths);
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
        await edgeCompose(paths, ["up", "-d", declaration.service], {log});
    }

    async function stopEdge(paths, log) {
        await validateModel(paths);
        await edgeCompose(paths, ["stop", declaration.service], {cleanup: true, log});
    }

    async function tailnetNodeName(paths, attempts = 20) {
        if (!enabled) { return null; }
        for (let attempt = 0; attempt < attempts; attempt++) {
            const result = await edgeCompose(paths, ["exec", "-T", declaration.service, "tailscale", "status", "--json"], {allowFailure: true});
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

    function serveConfig(nodeName, issues) {
        const tcp = {}, web = {};
        for (const issue of [...issues].sort((a, b) => a - b)) {
            const url = new URL(naming.tailnetAddress(nodeName, issue));
            const port = url.port || "443";
            const alias = renderTemplate(declaration.webAlias, {issue, alias: naming.envAlias(issue)});
            tcp[port] = {HTTPS: true};
            web[`${url.hostname}:${port}`] = {Handlers: {"/": {Proxy: `http://${alias}:${declaration.webPort}`}}};
        }
        return issues.length ? {TCP: tcp, Web: web} : {};
    }

    async function writeServeConfiguration(paths, readIssues) {
        return lock.withLock(path.join(paths.locks, "edge-config.lock"), "exclusive", async () => {
            const issues = await readIssues();
            const nodeName = issues.length ? await tailnetNodeName(paths) : null;
            if (issues.length && !nodeName) { throw new Error("Cannot read the Tailscale node name from the edge service."); }
            const result = serveConfig(nodeName, issues);
            registry.atomicWrite(path.join(configDirectory(paths), "serve.json"), `${JSON.stringify(result, null, 2)}\n`);
            return result;
        }, {timeoutMs: lock.METADATA_LOCK_TIMEOUT_MS});
    }

    return {enabled, edgeReady, startEdge, stopEdge, tailnetNodeName, writeServeConfiguration, validateModel};
}
