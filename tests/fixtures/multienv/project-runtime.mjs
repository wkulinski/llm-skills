import {cpSync, mkdtempSync, rmSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import path from "node:path";
import {createServer} from "node:http";
import {afterAll, afterEach, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {syntheticConfiguration} from "./config.mjs";
import {dockerProcess} from "./docker.mjs";
import {unusedIssuePortBase} from "./ports.mjs";

const roots = [], servers = [];
afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
    roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true}));
});
export const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
// A file shares only the pristine initial commit. Even refs and the Git
// object store are private to each checkout (including its local remote).
let seed;
afterAll(() => {
    if (seed) { rmSync(seed, {recursive: true, force: true}); seed = null; }
});
export function repository() {
    if (!seed) {
        seed = mkdtempSync(path.join(tmpdir(), "multienv-seed-"));
        git(seed, "init", "-q", "--initial-branch=main");
        git(seed, "config", "user.name", "Test");
        git(seed, "config", "user.email", "test@example.invalid");
        git(seed, "commit", "-qm", "fixture", "--allow-empty");
    }
    const root = mkdtempSync(path.join(tmpdir(), "multienv-project-"));
    roots.push(root);
    cpSync(seed, root, {recursive: true});
    return root;
}

export function command(id, operation, args, extra = {}) {
    return {id, operation, mode: "host", args, completion: "Command exits successfully.", resume: "Repeat command.", ...extra};
}
export function evidence(readyFiles) {
    return {inputs: [], readyFiles, sharedDirectories: [], allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []};
}
export async function projectRuntime(overrides = {}, issues = [7]) {
    const root = repository(), remote = repository();
    git(root, "remote", "add", "origin", remote);
    const server = createServer((_request, response) => response.end("ready")); servers.push(server);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = syntheticConfiguration();
    const portBase = await unusedIssuePortBase(base.portFormula, issues);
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
