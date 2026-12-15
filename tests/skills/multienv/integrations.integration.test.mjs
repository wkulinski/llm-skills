import {execFileSync, spawnSync} from "node:child_process";
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {afterEach, expect, it} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";

const skills = fileURLToPath(new URL("../../../.agents/skills/", import.meta.url));
const template = new URL("../../fixtures/multienv/config.json", import.meta.url);
const fixtures = [];

afterEach(() => {
    for (const root of fixtures.splice(0)) { rmSync(root, {force: true, recursive: true}); }
});

function put(root, relative, contents, mode) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, contents, {mode});
    return file;
}

function git(cwd, ...args) {
    return execFileSync("git", args, {cwd, encoding: "utf8"}).trim();
}

function fixture(features = {}, changes = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "multienv-integrations-"));
    fixtures.push(directory);
    const root = path.join(directory, "consumer"), remote = path.join(directory, "remote");
    mkdirSync(root);
    git(root, "init", "-q", "--initial-branch=main");
    const config = JSON.parse(readFileSync(template, "utf8"));
    Object.assign(config, changes);
    Object.assign(config.features, features);
    const configFile = put(root, ".agents/config/multienv.json", JSON.stringify(config));
    put(root, ".gitignore", ".worktree/\nvar/\ndocs/plans/\n");
    git(root, "add", ".gitignore", ".agents/config/multienv.json");
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
    git(root, "clone", "-q", "--bare", ".", remote);
    git(root, "remote", "add", "origin", remote);

    const ghLog = path.join(directory, "gh.log");
    const ghState = path.join(directory, "gh-behavior");
    put(directory, "gh-behavior", "ok");
    put(directory, "bin/gh", `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_GH_LOG, JSON.stringify(args) + '\\n');
switch (fs.readFileSync(process.env.TEST_GH_STATE, 'utf8')) {
    case 'auth': process.stderr.write('run gh auth login\\n'); process.exit(1); break;
    case 'json': process.stdout.write('broken json\\n'); break;
    default: {
        const response = args[0] === 'api' ? 'fixture-user'
            : args[0] === 'pr' ? '[]' : args.includes('assignees') ? '{"assignees":[]}'
            : args.includes('title') ? '{"title":"Fixture"}' : '{"state":"OPEN"}';
        process.stdout.write(response);
    }
}
`, 0o700);
    // Keep tool and GitHub state local to the fixture, including detached CLI calls.
    const environment = {...process.env, PATH: `${directory}/bin${path.delimiter}${process.env.PATH}`, TEST_GH_LOG: ghLog, TEST_GH_STATE: ghState};
    const run = (binary, args, options) => exec(binary, args, {...options, env: {...environment, ...options?.env, PATH: environment.PATH}});
    const parameters = ["--config", configFile];
    const cli = (args, {installation = skills, cwd = root, detachedProgram = null} = {}) => {
        const program = detachedProgram ? ["--input-type=module", "-e",
            `import {main} from ${JSON.stringify(pathToFileURL(path.join(installation, "_shared/scripts/multienv/cli.mjs")).href)}; process.execPath = ${JSON.stringify(detachedProgram)}; process.exitCode = await main(process.argv.slice(1));`, "--"]
            : [path.join(installation, "multienv/scripts/cli.mjs")];
        return spawnSync(process.execPath, [...program, ...parameters, ...args],
            {cwd, env: environment, encoding: "utf8", timeout: 15000});
    };
    return {directory, root, ghLog, ghState, cli, run, worktree: issue => path.join(root, ".worktree", `i${issue}`), config};
}

function payload(result) {
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
}

function install(directory) {
    const root = path.join(directory, "selected-skills");
    cpSync(path.join(skills, "multienv"), path.join(root, "multienv"), {recursive: true});
    const definition = readFileSync(path.join(skills, "multienv/SKILL.md"), "utf8");
    const shared = definition.match(/^shared_files:\n((?:  - [^\n]+\n)+)/m)[1];
    for (const [, relative] of shared.matchAll(/^  - (.+)$/gm)) {
        const file = path.join(root, relative);
        mkdirSync(path.dirname(file), {recursive: true});
        cpSync(path.join(skills, relative), file);
    }
    return root;
}

function fakeCmm(directory) {
    put(directory, "bin/codebase-memory-mcp", `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
if (process.argv.includes('index_repository')) {
    const root = process.argv.at(-3);
    if (process.env.CBM_ALLOWED_ROOT !== root || !root.includes('/.worktree/')) process.exit(2);
    fs.writeFileSync(path.join(process.env.CBM_CACHE_DIR, 'indexed'), root);
    fs.writeFileSync(path.join(process.env.CBM_CACHE_DIR, 'runtime-directory'), process.env.CBM_RUNTIME_DIR);
    process.stdout.write(JSON.stringify({structuredContent: {status: 'indexed', project: path.basename(root)}}));
}
`, 0o700);
}

it.each(["auth", "json"])("reports a GitHub %s read error and preserves the worktree", async behavior => {
    const f = fixture();
    payload(f.cli(["prepare", "7", "--branch", "issue/7-fixture"]));
    // Exercise uncached title, PR and issue-state reads.
    rmSync(path.join(f.root, ".worktree/state/gh-cache"), {force: true, recursive: true});
    writeFileSync(f.ghState, behavior);
    const resolved = payload(f.cli(["resolve", "7"]));
    expect(resolved).toMatchObject({issue: 7, environment: "prepared", title: null});
    expect(resolved.warnings.some(warning => warning.includes("Cannot read GitHub"))).toBe(true);
    expect(payload(f.cli(["ls"])).warnings.join(" ")).toContain("Cannot read GitHub");
    const refused = f.cli(["destroy", "7"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("No GitHub evidence");
    expect(existsSync(f.worktree(7))).toBe(true);
    const calls = readFileSync(f.ghLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls).toContainEqual(["issue", "view", "7", "--json", "title"]);
    expect(calls).toContainEqual(["pr", "list", "--head", "issue/7-fixture", "--state", "all", "--json", "number,state,headRefOid"]);
    expect(calls.some(args => args[1] === "edit")).toBe(false);
});

it("recognizes verified absence of a PR and reports the real open package", () => {
    const f = fixture({plans: true});
    payload(f.cli(["prepare", "7", "--branch", "issue/7-fixture"]));
    put(f.worktree(7), "docs/plans/fixture.md", `---
plan_id: fixture
source_identity: owner/example#7
---

\`\`\`md
## Execution
- [ ] WP99
\`\`\`

## Execution

- [x] WP1 — 2026-01-01 — fixture
- [ ] WP2
`);
    put(f.worktree(7), "var/agent/plan-execute/last-plan.txt", "docs/plans/fixture.md\n");
    expect(payload(f.cli(["resolve", "--with-plan"]))).toMatchObject({
        plan: "docs/plans/fixture.md", next_wp: "WP2", active_plan: "docs/plans/fixture.md",
    });
    const refused = f.cli(["destroy", "7"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("plan has unfinished work package WP2");
    expect(refused.stderr).toContain("not the head of a merged pull request");
    expect(refused.stderr).not.toContain("No GitHub evidence");
});

it("refuses DEV activation before Git or Compose when saved edge is enabled but the feature is off", () => {
    const f = fixture({dev: true});
    put(f.root, ".worktree/state/config.env", "TAILSCALE_ENABLED=1\n");
    const result = f.cli(["up", "7", "--branch", "issue/7-fixture"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("project configuration disables edge");
    expect(existsSync(f.worktree(7))).toBe(false);
    expect(existsSync(f.ghLog)).toBe(false);
    expect(payload(f.cli(["ls"])).warnings[0]).toContain("project configuration disables edge");
});

it.each([
    {projectName: "custom-edge", service: "gateway", network: "custom-lan", stateVolume: "tenant-identity", configDirectory: "state/tunnel",
        composeFile: "custom-tunnel.yaml", configEnvironment: "FIXTURE_TUNNEL_STATE", webAlias: "{alias}-frontend", webPort: 8090},
    {projectName: "collecta-edge", service: "tailscale", network: "collecta-edge", stateVolume: "collecta-edge_tailscale-state",
        configDirectory: ".worktree/config/edge", composeFile: ".docker/edge/docker-compose.edge.yaml",
        configEnvironment: "COLLECTA_EDGE_CONFIG_DIR", webAlias: "{alias}-web", webPort: 80},
])("uses the declared edge identity ($projectName) and preserves its saved state", async edge => {
    const f = fixture({edge: true}, {edge});
    put(f.root, edge.composeFile, "fixture\n");
    const calls = [];
    let network = edge.network;
    const execute = async (binary, args, options) => {
        if (binary !== "docker") { return f.run(binary, args, options); }
        calls.push(args);
        if (args[0] === "volume") {
            expect(args).toEqual(["volume", "inspect", edge.stateVolume]);
            return {code: 0, stdout: JSON.stringify([{Name: edge.stateVolume, CreatedAt: "2026-01-01", Labels: {}}])};
        }
        expect(args.slice(0, 3)).toEqual(["compose", "-f", path.join(f.root, edge.composeFile)]);
        expect(options.env[edge.configEnvironment]).toBe(path.join(f.root, edge.configDirectory));
        if (args[3] === "config") {
            return {code: 0, stdout: JSON.stringify({name: edge.projectName, services: {[edge.service]: {networks: {lan: {}},
                volumes: [{type: "volume", source: "state"}, {type: "bind", source: path.join(f.root, edge.configDirectory)}]}},
            networks: {lan: {name: network}}, volumes: {state: {name: edge.stateVolume}}})};
        }
        expect(args.slice(3, 5)).toEqual(["--project-name", edge.projectName]);
        if (args[5] === "exec") {
            expect(args.slice(6)).toEqual(["-T", edge.service, "tailscale", "status", "--json"]);
            return {code: 0, stdout: '{"Self":{"DNSName":"fixture.tailnet.ts.net."}}'};
        }
        return {code: 0, stdout: ""};
    };
    const engine = createEngine(syntheticConfiguration({features: {edge: true}, edge}), {
        managementRoot: f.root, callerRoot: f.root, execute,
    });
    await engine.run("edgeControl", "enable");
    expect(calls.some(args => args.slice(5).join(" ") === `up -d ${edge.service}`)).toBe(true);
    const key = path.join(f.root, edge.configDirectory, "authkey");
    expect(statSync(key).mode & 0o777).toBe(0o600);
    expect(readFileSync(key, "utf8")).toBe("");
    const serve = await engine.modules.edge.writeServeConfiguration(engine.paths, () => [7]);
    expect(serve.Web["fixture.tailnet.ts.net:20014"].Handlers["/"].Proxy).toBe(`http://${edge.webAlias.replace("{alias}", "i7")}:${edge.webPort}`);
    await engine.run("edgeControl", "disable");
    expect(calls.at(-1).slice(5)).toEqual(["stop", edge.service]);
    expect(calls.filter(args => args[0] === "volume").length).toBe(1);
    network = "different-network";
    const count = calls.filter(args => args[5] === "up").length;
    await expect(engine.run("edgeControl", "enable")).rejects.toThrow("Edge Compose model does not match");
    expect(calls.filter(args => args[5] === "up").length).toBe(count);
});

it("queues through a selectively installed skill and keeps the CMM and Serena stores private", async () => {
    const f = fixture({cmm: true, serena: true});
    const installation = install(f.directory);
    fakeCmm(f.directory);
    const stores = [], runtimeDirectories = [];
    for (const issue of [7, 8]) {
        const result = payload(f.cli(["prepare", String(issue), "--branch", `issue/${issue}-fixture`], {installation}));
        expect(result.warnings).toEqual([]);
        expect(existsSync(path.join(result.worktree, "bin/env"))).toBe(false);
        const state = path.join(f.root, ".worktree/state/codebase-memory", `${issue}.json`);
        await expect.poll(() => JSON.parse(readFileSync(state, "utf8")).status, {timeout: 10000}).toBe("ready");
        const {cache, project} = JSON.parse(readFileSync(state, "utf8"));
        const serena = path.join(result.worktree, "var/agent/persistent/mcp/serena");
        expect(readFileSync(path.join(cache, "indexed"), "utf8")).toBe(result.worktree);
        expect(statSync(serena).isDirectory()).toBe(true);
        expect(project).toBe(`i${issue}`);
        stores.push(cache, serena);
        runtimeDirectories.push(readFileSync(path.join(cache, "runtime-directory"), "utf8"));
    }
    expect(new Set(stores).size).toBe(4);
    expect(new Set(runtimeDirectories).size).toBe(2);
    for (const [index, issue] of [7, 8].entries()) {
        expect(statSync(runtimeDirectories[index]).mode & 0o777).toBe(0o700);
        expect(payload(f.cli(["destroy", String(issue), "--force"], {installation})).status).toBe("destroyed");
        expect(existsSync(runtimeDirectories[index])).toBe(false);
    }
}, 30000);

it("does not leave an index queued when spawning the detached CLI fails", () => {
    const f = fixture({cmm: true});
    const installation = install(f.directory);
    const detachedProgram = path.join(f.directory, "missing-command");
    const result = payload(f.cli(["prepare", "7", "--branch", "issue/7-fixture"], {installation, detachedProgram}));
    expect(result.warnings.join(" ")).toContain("Codebase Memory index was not queued");
    expect(JSON.parse(readFileSync(path.join(f.root, ".worktree/state/codebase-memory/7.json"), "utf8"))).toMatchObject({status: "missing", ticket: null});
    expect(result.warnings.join(" ")).toContain("ENOENT");
});

const pointer = "var/agent/plan-execute/last-plan.txt";
const planPath = name => `docs/plans/${name}.md`;
const artifact = name => `var/agent/task-plan/id-${name}/source.json`;
const prepareIssue = ["prepare", "7", "--branch", "issue/7-fixture"];
const emptySelection = {plans: [], plan: null, active_plan: null, next_wp: null};

function localPlan(root, name, issue = 7, entry = "- [ ] WP1") {
    const content = `---\nplan_id: id-${name}\nsource_identity: owner/example#${issue}\n---\n## Execution\n${entry}\n`;
    put(root, planPath(name), content);
    put(root, artifact(name), JSON.stringify({name}));
    return content;
}

function checkPlan(root, name, content) {
    expect(readFileSync(path.join(root, planPath(name)), "utf8")).toBe(content);
    expect(readFileSync(path.join(root, artifact(name)), "utf8")).toBe(JSON.stringify({name}));
}

function absent(root, ...files) {
    for (const file of files) { expect(existsSync(path.join(root, file)), file).toBe(false); }
}

it.each([1, 2])("leaves plan data unmanaged throughout the v%s lifecycle when disabled", version => {
    const f = fixture({plans: false});
    if (version === 2) {
        put(f.root, ".agents/config/multienv.json", JSON.stringify({version, namespace: "synthetic", git: f.config.git, integrations: []}));
    }
    const worktree = f.worktree(7);
    payload(f.cli(["prepare", "8", "--branch", "issue/8-empty"]));
    expect(payload(f.cli(["resolve", "8"]))).toMatchObject(emptySelection);
    const original = localPlan(f.root, "main");
    put(f.root, pointer, planPath("main") + "\n");
    payload(f.cli(prepareIssue));
    checkPlan(f.root, "main", original);
    absent(worktree, planPath("main"), artifact("main"), pointer);
    localPlan(worktree, "private");
    put(worktree, pointer, planPath("private") + "\n");
    expect(payload(f.cli(["resolve", "7"]))).toMatchObject(emptySelection);
    expect(readFileSync(path.join(f.root, pointer), "utf8")).toBe(planPath("main") + "\n");
    payload(f.cli(["destroy", "7", "--force"]));
    expect(existsSync(worktree)).toBe(false);
    absent(f.root, planPath("private"), artifact("private"));
    checkPlan(f.root, "main", original);
    expect(readFileSync(path.join(f.root, pointer), "utf8")).toBe(planPath("main") + "\n");
});

it("moves only untracked issue documents, their plan_id artifacts and matching pointer", () => {
    const f = fixture({plans: true});
    const tracked = localPlan(f.root, "tracked"), other = localPlan(f.root, "other", 8);
    git(f.root, "add", "-f", planPath("tracked"));
    const first = localPlan(f.root, "first"), second = localPlan(f.root, "second");
    put(f.root, pointer, planPath("second") + "\n");
    payload(f.cli(prepareIssue));
    const worktree = f.worktree(7);
    checkPlan(f.root, "tracked", tracked);
    checkPlan(f.root, "other", other);
    absent(worktree, planPath("tracked"), artifact("tracked"), planPath("other"), artifact("other"));
    checkPlan(worktree, "first", first);
    checkPlan(worktree, "second", second);
    expect(readFileSync(path.join(worktree, pointer), "utf8")).toBe(planPath("second") + "\n");
    absent(f.root, planPath("first"), artifact("first"), planPath("second"), artifact("second"), pointer);
});

it.each([
    [planPath("second"), "Cannot move plan;"],
    [artifact("second"), "Cannot move plan artifact;"],
    [pointer, "Cannot move last-plan pointer"],
])("preflights the entire transfer before a collision at %s", (file, reason) => {
    const f = fixture({plans: true});
    const existing = planPath("existing") + "\n";
    put(f.root, file, existing);
    git(f.root, "add", "-f", file);
    git(f.root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed conflict");
    git(f.root, "push", "-q", "origin", "main");
    git(f.root, "rm", "-q", "-f", file);
    const first = localPlan(f.root, "first"), second = localPlan(f.root, "second");
    put(f.root, pointer, planPath("second") + "\n");
    const refused = f.cli(prepareIssue);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(reason);
    checkPlan(f.root, "first", first);
    checkPlan(f.root, "second", second);
    expect(readFileSync(path.join(f.root, pointer), "utf8")).toBe(planPath("second") + "\n");
    expect(readFileSync(path.join(f.worktree(7), file), "utf8")).toBe(existing);
    absent(f.worktree(7), planPath("first"), artifact("first"));
});

it("selects within the local checkout by pointer, open work, then first plan", () => {
    const f = fixture({plans: true}), worktree = f.worktree(7);
    payload(f.cli(prepareIssue));
    const resolve = () => payload(f.cli(["resolve", "7"]));
    expect(resolve()).toMatchObject(emptySelection);
    localPlan(f.root, "main");
    put(f.root, pointer, planPath("main") + "\n");
    expect(resolve()).toMatchObject({plan: planPath("main"), active_plan: null, next_wp: "WP1"});
    const done = "- [x] WP1 — 2026-01-01 — passed";
    localPlan(worktree, "a", 7, done);
    localPlan(worktree, "b", 7, "- [ ] WP2");
    localPlan(worktree, "c", 7, "- [ ] WP3");
    put(worktree, pointer, planPath("a") + "\n");
    expect(resolve()).toMatchObject({plans: ["a", "b", "c"].map(planPath), plan: planPath("a"), active_plan: planPath("a"), next_wp: null});
    put(worktree, pointer, planPath("missing") + "\n");
    expect(resolve()).toMatchObject({plan: planPath("b"), active_plan: planPath("missing"), next_wp: "WP2"});
    localPlan(worktree, "b", 7, done);
    localPlan(worktree, "c", 7, done);
    expect(resolve()).toMatchObject({plan: planPath("a"), next_wp: null});
});
