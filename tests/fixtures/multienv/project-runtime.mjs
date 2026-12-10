import {mkdtempSync, rmSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import path from "node:path";
import {createServer} from "node:http";
import {afterEach, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {syntheticConfiguration} from "./config.mjs";
import {dockerProcess} from "./docker.mjs";
import {unusedPortBase} from "./ports.mjs";

const roots = [], servers = [];
afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
    roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true}));
});
export const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
function repository() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-project-")); roots.push(root);
    git(root, "init", "-q", "--initial-branch=main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "commit", "-qm", "fixture", "--allow-empty");
    return root;
}
export function command(id, operation, args, extra = {}) {
    return {id, operation, mode: "host", args, completion: "Command exits successfully.", resume: "Repeat command.", ...extra};
}
export function evidence(readyFiles) {
    return {inputs: [], readyFiles, sharedDirectories: [], allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []};
}
export async function projectRuntime(overrides = {}) {
    const root = repository(), remote = repository();
    git(root, "remote", "add", "origin", remote);
    const server = createServer((_request, response) => response.end("ready")); servers.push(server);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = syntheticConfiguration();
    const portBase = await unusedPortBase([14, 15]);
    const configuration = syntheticConfiguration({maxIssue: 100, ...overrides,
        ports: {...base.portFormula, base: portBase},
        features: {dev: true, test: true, ...overrides.features},
        stack: {...base.stack, ...overrides.stack, readiness: {dev: `http://127.0.0.1:${server.address().port}`, test: `http://127.0.0.1:${server.address().port}`}}});
    const fake = dockerProcess(configuration);
    const execute = vi.fn((binary, args, options) => binary === "docker" ? fake.exec(binary, args, options) : exec(binary, args, options));
    const engine = createEngine(configuration, {managementRoot: root, callerRoot: root, execute});
    const prepare = () => engine.run("prepare", 7, {branch: "issue/7-test"});
    const worktree = path.join(engine.paths.worktrees, configuration.naming.envAlias(7));
    const record = () => engine.modules.registry.findEnvironment(engine.modules.registry.readRegistry(engine.paths), 7);
    return {root, remote, engine, configuration, fake, execute, prepare, worktree, record};
}
