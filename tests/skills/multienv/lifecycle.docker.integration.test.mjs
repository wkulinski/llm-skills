import {execFile} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {promisify} from "node:util";
import {afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {available, required, reason, slowDockerTest, rawDocker} from "../../fixtures/multienv/docker-integration.mjs";
import {installMultienv, SKILL} from "../../fixtures/multienv/selective-install.mjs";
import {unusedPortBase} from "../../fixtures/multienv/ports.mjs";

const execute = promisify(execFile);
const configFile = ".agents/config/multienv.json";
const postgres = "postgres:18.6";
const psql = ["psql", "-U", "example", "-d", "example", "-v", "ON_ERROR_STOP=1", "-Atc"];
const owner = labelPrefix => `${labelPrefix}installation`;
const readJson = filename => JSON.parse(readFileSync(filename, "utf8"));
let currentFixture = null;

function write(filename, data, mode = 0o600) {
    mkdirSync(path.dirname(filename), {recursive: true});
    writeFileSync(filename, typeof data === "string" ? data : JSON.stringify(data), {mode});
}

async function fixture({cliOverlay = false, configure} = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "multienv-wp9-"));
    const token = randomUUID().slice(0, 12);
    const root = path.join(directory, "consumer");
    const state = path.join(root, ".worktree/state");
    const installationId = randomUUID();
    const labelPrefix = `com.example.wp9.${token}.`;
    const f = {directory, root, state, installationId, labelPrefix};
    currentFixture = f;
    const installed = installMultienv(() => mkdtempSync(path.join(directory, "install-")));
    const example = path.join(installed, SKILL, "examples/project");
    cpSync(example, root, {recursive: true});
    const config = readJson(path.join(root, configFile));
    config.names.projectBase = `wp9-${token}-{alias}`;
    config.names.templateVolumeName = `wp9-${token}-tpl-{kind}-{key}`;
    config.templates.projectName = `wp9-${token}-{key}`;
    config.labelPrefix = labelPrefix;
    config.ports.base = await unusedPortBase([14, 15, 16, 17]);
    config.maxIssue = 8;
    if (cliOverlay) {
        config.stack.composeFiles.dev.local.push("compose.cli.json");
        write(path.join(root, "compose.cli.json"), {services: {installed_cli: {
            image: "node:22-alpine", init: true, command: ["sleep", "infinity"],
            volumes: [{type: "bind", source: installed, target: "/installed", read_only: true}],
        }}});
    }
    configure?.(root, config);
    write(path.join(root, configFile), config);

    const ghLog = path.join(directory, "gh.jsonl");
    const ghConfig = path.join(directory, "gh-config");
    mkdirSync(ghConfig, {mode: 0o700});
    const env = {...process.env, PATH: `${path.join(directory, "bin")}:${process.env.PATH}`, GH_CONFIG_DIR: ghConfig,
        GIT_CONFIG_GLOBAL: path.join(directory, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
        EXAMPLE_TEMPLATE_PASSWORD: "fixture-template-password", MULTIENV_FIXTURE_GH_LOG: ghLog};
    const tokenVariables = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"];
    for (const name of tokenVariables) { delete env[name]; }
    const git = async (...args) => (await execute("git", args, {cwd: root, env})).stdout.trim();
    await git("init", "-q", "--initial-branch=main");
    await git("add", ".");
    await git("-c", "user.name=Multienv fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Example project");
    await git("clone", "--bare", ".", path.join(directory, "origin.git"));
    await git("remote", "add", "origin", path.join(directory, "origin.git"));
    await git("fetch", "origin");
    const commit = await git("rev-parse", "origin/main");

    // Every invocation must match a full argv array, with no inherited GitHub credentials.
    const responses = [[["auth", "status"], "fixture authenticated"], [["api", "user", "--jq", ".login"], "fixture-user"]];
    for (const issue of ["7", "8"]) {
        for (const [field, value] of [["title", `Issue ${issue}`], ["state", "CLOSED"], ["assignees", []]]) {
            responses.push([["issue", "view", issue, "--json", field], JSON.stringify({[field]: value})]);
        }
        responses.push([["issue", "edit", issue, "--add-assignee", "@me"], "assigned"]);
        for (const prState of ["all", "merged"]) {
            responses.push([["pr", "list", "--head", `issue/${issue}-issue-${issue}`, "--state", prState, "--json", "number,state,headRefOid"],
                JSON.stringify([{number: Number(issue) + 10, state: "MERGED", headRefOid: commit}])]);
        }
    }
    write(path.join(directory, "bin/gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const responses = new Map(${JSON.stringify(responses.map(([args, response]) => [JSON.stringify(args), response]))});
const response = responses.get(JSON.stringify(args));
const unexpected = response === undefined || process.env.GH_CONFIG_DIR !== ${JSON.stringify(ghConfig)}
    || ${JSON.stringify(tokenVariables)}.some(name => process.env[name] !== undefined);
fs.appendFileSync(process.env.MULTIENV_FIXTURE_GH_LOG, JSON.stringify({args, unexpected}) + "\\n");
if (unexpected) {
    process.stderr.write("Unexpected fixture gh invocation: " + JSON.stringify(args) + "\\n");
    process.exitCode = 64;
} else {
    process.stdout.write(response + "\\n");
}
`, 0o700);

    const cliAt = (cwd, ...args) => execute(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"), ...args],
        {cwd, env, timeout: 150_000, killSignal: "SIGTERM"});
    const cli = (...args) => cliAt(root, ...args);
    const ok = async (...args) => {
        try { return (await cli(...args)).stdout.trim(); }
        catch (error) { throw new Error(`multienv ${args.join(" ")} failed:\n${error.stderr}\n${error.stdout}`, {cause: error}); }
    };
    return Object.assign(f, {token, config, installed, commit, ghLog, git, cli, cliAt, ok,
        json: async (...args) => JSON.parse(await ok(...args)),
        ghCalls: () => existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
        worktree: issue => path.join(root, ".worktree", `issue-${issue}`),
        registry: () => readJson(path.join(state, "environments.json")),
    });
}

function seedModel(origin, extra = {}) {
    return {services: {helper: {profiles: ["tools"], image: "busybox:1.37.0-musl",
        environment: {ORIGIN: origin}, volumes: ["./seeds:/data:ro"], ...extra}}};
}

async function seedFixture() {
    const f = await fixture({configure(root) {
        for (const kind of ["dev", "test"]) { write(path.join(root, "adapter", kind + ".json"), seedModel("git")); }
    }});
    write(path.join(f.state, "installation-id"), f.installationId);
    await f.git("branch", "issue/7-seed");
    const config = readJson(path.join(f.root, ".agents/config/multienv-v2.json"));
    config.namespace = `seed-${f.token}`;
    config.labelPrefix = f.labelPrefix;
    config.hooks.module = "observe.mjs";
    write(path.join(f.root, "observe.mjs"), `
import {writeFileSync} from "node:fs";
import path from "node:path";
import {seed, lifecycle as base} from "./project-hooks.mjs";
export * from "./project-hooks.mjs";
export async function observe(ctx) {
    const {worktree, managementRoot, kind, compose} = ctx;
    // A replacement after startup must not change later Compose calls.
    writeFileSync(path.join(managementRoot, "adapter", kind + ".json"), "invalid");
    const model = await compose(["--profile", "*", "config", "--format", "json"], {log: undefined});
    const {helper} = JSON.parse(model.stdout).services;
    await seed(ctx);
    const {stdout: value} = await compose(["exec", "-T", "database", "psql", "-U", "example", "-Atc", "select message from example_message"]);
    writeFileSync(path.join(managementRoot, ".worktree/state", kind + ".json"), JSON.stringify({worktree, helper, value}));
}
export const lifecycle = {...base, templateSeed: [observe]};
`);
    for (const file of ["compose.yaml", "database.env", "seeds/example-message.sql"]) {
        write(path.join(f.root, file), "invalid");
    }
    const filename = path.join(f.root, ".git/adapter-config.json");
    return {f, config, publications: () => f.json("--config", filename, "template", "ls"), build() {
        write(filename, config);
        return f.cli("--config", filename, "template", "build", "7");
    }};
}

function ownedResources(f, type, issue) {
    const filters = ["--filter", `label=${owner(f.labelPrefix)}=${f.installationId}`];
    if (issue) { filters.push("--filter", `label=${f.labelPrefix}issue=${issue}`); }
    const list = type === "container" ? ["ps", "-aq"] : [type, "ls", "-q"];
    return rawDocker(...list, ...filters).split("\n").filter(Boolean);
}

function inspect(type, id) {
    return JSON.parse(rawDocker(type, "inspect", id))[0];
}

afterEach(() => {
    if (!currentFixture) { return; }
    const f = currentFixture;
    currentFixture = null;
    try {
        for (const type of ["container", "network", "volume"]) {
            for (const id of ownedResources(f, type)) {
                const item = inspect(type, id);
                expect((type === "container" ? item.Config.Labels : item.Labels)[owner(f.labelPrefix)]).toBe(f.installationId);
                rawDocker(type, "rm", ...(type === "container" ? ["-f"] : []), id);
            }
            expect(ownedResources(f, type)).toEqual([]);
        }
        if (f.ghCalls) { expect(f.ghCalls().filter(call => call.unexpected)).toEqual([]); }
    } finally {
        rmSync(f.directory, {recursive: true, force: true});
    }
}, 60_000);

function labels(f, {protocol, attemptId, role, kind, issue, templateKey}) {
    const subject = issue ? {issue} : {template: templateKey};
    return Object.entries({installation: f.installationId, protocol, attempt: attemptId, role, kind, ...subject})
        .flatMap(([key, value]) => ["--label", `${f.labelPrefix}${key}=${value}`]);
}

function volume(f, name, identity, extra = []) {
    const generation = {protocol: "1", installationId: f.installationId, attemptId: randomUUID(), ...identity};
    rawDocker("volume", "create", ...labels(f, generation), ...extra, name);
    return {name, createdAt: inspect("volume", name).CreatedAt, ...generation};
}

function publish(f, identity, createdAt) {
    const generation = volume(f, identity.volume, {role: "template", kind: identity.kind, templateKey: identity.key});
    const publication = {...identity, generation, createdAt};
    write(path.join(f.state, "templates", `${identity.kind}-${identity.key}.json`), publication);
    return publication;
}

async function seedExistingVolume(f, generation, password, message) {
    const id = rawDocker("run", "-d", "--network", "none",
        ...labels(f, {...generation, role: generation.issue ? "database-task" : "template-task"}),
        "-e", "POSTGRES_USER=example", "-e", "POSTGRES_DB=example", "-e", `POSTGRES_PASSWORD=${password}`,
        "--mount", `type=volume,source=${generation.name},target=/var/lib/postgresql`, postgres);
    try {
        await vi.waitFor(() => {
            expect(rawDocker("exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "example", "-d", "example")).toContain("accepting connections");
        }, {timeout: 30_000, interval: 250});
        rawDocker("exec", id, ...psql, `CREATE TABLE example_message (message text PRIMARY KEY); INSERT INTO example_message VALUES ('${message}')`);
        if (generation.issue) {
            const marker = JSON.stringify({version: 1, generation});
            rawDocker("exec", id, "sh", "-ec", 'mkdir -p "$1"; printf "%s" "$2" > "$1/complete.json"',
                "write-marker", `/var/lib/postgresql/${f.config.marker}`, marker);
        }
    } finally {
        rawDocker("stop", id);
        rawDocker("rm", id);
    }
}

function issueContainer(f, issue, kind, service) {
    const ids = ownedResources(f, "container", issue).filter(id => {
        const {Config: {Labels: metadata}, State} = inspect("container", id);
        return State.Running && metadata[`${f.labelPrefix}kind`] === kind && metadata["com.docker.compose.service"] === service;
    });
    expect(ids).toHaveLength(1);
    return ids[0];
}

function query(f, issue, kind, sql = "SELECT message FROM example_message ORDER BY message") {
    return rawDocker("exec", issueContainer(f, issue, kind, "database"), ...psql, sql);
}

function registeredGeneration(f, issue, kind) {
    const {generation, identity} = f.registry().environments.find(item => item.issue === issue).databases[kind];
    return {name: generation.name, createdAt: generation.createdAt, protocol: generation.labels[`${f.labelPrefix}protocol`],
        ...identity, issue: String(identity.issue)};
}

describe.skipIf(!available && !required)(`installed multienv lifecycle${reason}`, {timeout: 300_000}, () => {
    beforeAll(() => { if (!available) { throw new Error(`MULTIENV_REQUIRE_DOCKER=1${reason}`); } });

    slowDockerTest("starts TEST alone with its declared profile and returns process output to the template hook", async () => {
        const f = await fixture({configure(root, config) {
            config.features = {test: true, templates: true};
            delete config.database.kinds.dev;
            delete config.templates.kinds.dev;
            for (const field of Object.values(config.stack)) { delete field.dev; }
            config.workspace.environmentFiles = config.workspace.environmentFiles.filter(file => file.path.includes("test"));
            config.stack.profiles.test = ["tools"];
            const overlay = "compose.tools.json";
            for (const mode of ["local", "ci"]) { config.stack.composeFiles.test[mode].push(overlay); }
            write(path.join(root, overlay), {services: {helper: {profiles: ["tools"], image: "busybox:1.37.0-musl",
                init: true, entrypoint: ["sleep", "infinity"]}}});
            write(path.join(root, "profile-hooks.mjs"), `
import {seed as seedDatabase} from "./project-hooks.mjs";
export async function seed(ctx) {
    await seedDatabase(ctx);
    const result = await ctx.compose(["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", "select 42"]);
    if (result.code !== 0 || result.stdout !== "42" || typeof result.stderr !== "string") { throw new Error("Missing Compose output"); }
}
export async function start({compose}) { await compose(["up", "-d", "--wait"]); }
`);
            config.hooks.module = "profile-hooks.mjs";
            config.commands = [config.commands.find(command => command.operation === "ensureImage"),
                {id: "seed", operation: "templateSeed", hook: "seed", mode: "hook"},
                {id: "start", operation: "testDependencies", hook: "start", mode: "hook"},
                {id: "helper", operations: ["devDependencies", "testDependencies"], mode: "service", service: "helper", args: ["true"]}];
        }});
        const invalid = path.join(f.root, ".git/no-profile.json");
        const disabled = structuredClone(f.config);
        disabled.stack.profiles.test = [];
        write(invalid, disabled);
        await expect(f.cli("--config", invalid, "check-config")).rejects.toMatchObject({stderr: expect.stringContaining('missing service "helper"')});
        expect(await f.json("check-config")).toMatchObject({stacks: ["test local", "test ci"]});
        write(path.join(f.state, "installation-id"), f.installationId);
        await f.ok("prepare", "7");
        await f.ok("test-start", "7");
        expect(await f.ok("test-readiness", "7")).toBe("ready");
        expect((await f.json("template", "ls")).map(publication => publication.kind)).toEqual(["test"]);
        expect(await f.ok("--config", invalid, "test-readiness", "7")).toBe("stale");
        const overlay = path.join(f.worktree(7), "compose.tools.json");
        const model = readJson(overlay);
        model.services.helper.image = "postgres:changed-for-readiness-check";
        write(overlay, model);
        expect(await f.ok("test-readiness", "7")).toBe("ready");
        await f.ok("down", "7");
        expect(await f.ok("test-readiness", "7")).toBe("stale");
        write(overlay, readJson(path.join(f.root, "compose.tools.json")));
        await f.ok("destroy", "7");
    });

    slowDockerTest("runs DEV and TEST from both configuration layers of a selected checkout", async () => {
        const f = await fixture();
        const adapter = path.join(f.root, "adapter-checkout"), local = ".agents/config/multienv.local.json";
        write(path.join(f.root, ".git/info/exclude"), "/adapter-checkout/\n.agents/config/*.local.json\n");
        await f.git("worktree", "add", "-q", "--detach", adapter);
        const {base} = f.config.ports;
        write(path.join(adapter, configFile), {...f.config, ports: {...f.config.ports, base: base + 100}});
        write(path.join(adapter, local), {ports: {base}});
        // Any fallback to the manager's private layer must fail.
        write(path.join(f.root, local), "{broken");
        write(path.join(f.state, "installation-id"), f.installationId);
        const run = (...args) => f.ok("--adapter-root", adapter, ...args);
        await run("up", "7");
        await run("test-start", "7");
        expect(await run("test-readiness", "7")).toBe("ready");
        for (const kind of ["dev", "test"]) { expect(query(f, 7, kind)).not.toBe(""); }
        const published = ownedResources(f, "container", 7).flatMap(id => Object.values(inspect("container", id).HostConfig.PortBindings ?? {}))
            .flat().map(binding => Number(binding.HostPort));
        expect(published).toContain(base + 14);
        expect(published.every(port => port >= base && port < base + 100)).toBe(true);
        await run("destroy", "7", "--force");
        expect(ownedResources(f, "container", 7)).toEqual([]);
    });

    slowDockerTest("validates checkout-relative Compose and runs two isolated issues through the installed CLI", {timeout: 480_000}, async () => {
        const f = await fixture({cliOverlay: true});
        const expected = {status: "ok", stacks: ["dev local", "dev ci", "test local", "test ci"]};
        expect(await f.json("check-config")).toMatchObject(expected);
        const missing = structuredClone(f.config);
        missing.stack.services.dev.database = "absent-database";
        const invalid = path.join(f.root, ".git/invalid.json");
        write(invalid, missing);
        await expect(f.cli("--config", invalid, "check-config")).rejects.toMatchObject({stderr: expect.stringContaining('database service "absent-database"')});
        missing.stack.services.dev.database = "database";
        missing.database.kinds.dev.mountPath = "/different-postgresql";
        write(invalid, missing);
        await expect(f.cli("--config", invalid, "check-config")).rejects.toMatchObject({stderr: expect.stringContaining("Invalid dev PostgreSQL volume binding")});
        expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
        expect(existsSync(path.join(f.root, "var"))).toBe(false);

        write(path.join(f.state, "installation-id"), `${f.installationId}\n`);
        expect(await f.json("prepare", "7")).toMatchObject({issue: 7, environment: "prepared", worktree: f.worktree(7)});
        expect(ownedResources(f, "container", 7)).toEqual([]);
        const fromIssue = (...args) => f.cliAt(f.worktree(7), ...args);
        const testOnDemand = () => fromIssue("test-start", "7", "--if-needed", "--on-demand");
        const registry = path.join(f.state, "environments.json");
        const prepared = readFileSync(registry, "utf8");
        await expect(testOnDemand()).rejects.toMatchObject({stderr: expect.stringContaining("explicitly before using TEST on demand")});
        expect(readFileSync(registry, "utf8")).toBe(prepared);

        const {stdout: build} = await fromIssue("template", "build", "7");
        const reportStart = build.indexOf("\n{\n");
        expect(reportStart).toBeGreaterThan(0);
        for (const event of build.slice(0, reportStart).trim().split("\n")) {
            expect(JSON.parse(event)).toHaveProperty("kind");
        }
        const built = JSON.parse(build.slice(reportStart));
        expect(built.commit).toBe(f.commit);
        const publications = await f.json("template", "ls");
        expect(publications.map(item => item.key).sort()).toEqual(built.templates.map(item => item.key).sort());
        expect(publications.map(item => item.kind).sort()).toEqual(["dev", "test"]);
        expect(publications.every(item => item.commit === f.commit)).toBe(true);
        expect(await f.json("template", "gc")).toEqual({removed: []});

        await f.ok("up", "7");
        expect((await fromIssue("guard-runtime", "dev")).stdout).toBe("");
        const url = `http://127.0.0.1:${f.config.ports.base + 14}`;
        expect(await (await fetch(url)).text()).toContain("Multienv example is running.");
        expect(existsSync(path.join(f.worktree(7), "var/example/dev-ready.html"))).toBe(true);
        const dev = registeredGeneration(f, 7, "dev");
        expect(query(f, 7, "dev")).toBe("seed");
        query(f, 7, "dev", "INSERT INTO example_message VALUES ('only issue seven')");
        expect(await f.ok("test-readiness", "7")).toBe("stale");
        await expect(fromIssue("guard-runtime", "test")).rejects.toMatchObject({code: 2});
        expect(JSON.parse((await testOnDemand()).stdout)).toMatchObject({status: "running", initialization: {test: {status: "ready"}}});
        expect((await fromIssue("guard-runtime", "test")).stdout).toBe("");
        expect(await f.ok("test-readiness", "7")).toBe("ready");
        expect(query(f, 7, "test")).toBe("seed");
        const test = registeredGeneration(f, 7, "test");
        expect(test.name).not.toBe(dev.name);
        const ready = readFileSync(registry, "utf8");
        const testContainer = issueContainer(f, 7, "test", "database");
        expect(JSON.parse((await testOnDemand()).stdout)).toEqual({issue: 7, status: "running", reused: true});
        expect(issueContainer(f, 7, "test", "database")).toBe(testContainer);
        expect(readFileSync(registry, "utf8")).toBe(ready);
        const removing = JSON.parse(ready);
        removing.environments.find(item => item.issue === 7).removal = {stage: "intent"};
        write(registry, removing);
        const removal = readFileSync(registry, "utf8");
        await expect(testOnDemand()).rejects.toMatchObject({stderr: expect.stringContaining("unfinished removal")});
        expect(readFileSync(registry, "utf8")).toBe(removal);
        write(registry, ready);

        await f.ok("down", "7");
        expect(ownedResources(f, "container", 7).every(id => !inspect("container", id).State.Running)).toBe(true);
        await f.ok("up", "7");
        expect(registeredGeneration(f, 7, "dev")).toEqual(dev);
        expect(query(f, 7, "dev")).toBe("only issue seven\nseed");

        // A fresh issue takes the direct up path. Its local-only overlay mounts
        // just the selective installation, and the same CLI loads inside Docker.
        await f.ok("up", "8");
        const second = registeredGeneration(f, 8, "dev");
        expect(second.name).not.toBe(dev.name);
        expect(second.attemptId).not.toBe(dev.attemptId);
        expect(query(f, 8, "dev")).toBe("seed");
        expect(f.registry().environments.map(item => item.templates.dev)).toEqual(Array(2).fill(publications.find(item => item.kind === "dev").key));
        const container = issueContainer(f, 8, "dev", "installed_cli");
        expect(rawDocker("exec", container, "node", `/installed/${SKILL}/scripts/cli.mjs`, "--help")).toContain("check-config");
        expect(inspect("container", container).Mounts.map(mount => mount.Destination)).toEqual(["/installed"]);

        for (const issue of [7, 8]) {
            expect(await f.json("destroy", String(issue))).toEqual({issue, status: "destroyed"});
            expect(existsSync(f.worktree(issue))).toBe(false);
            expect(f.ghCalls().map(call => call.args)).toEqual(expect.arrayContaining([
                ["issue", "view", String(issue), "--json", "title"],
                ["issue", "view", String(issue), "--json", "assignees"],
                ["issue", "edit", String(issue), "--add-assignee", "@me"],
                ["pr", "list", "--head", `issue/${issue}-issue-${issue}`, "--state", "all", "--json", "number,state,headRefOid"],
            ]));
        }
        expect(f.ghCalls().map(call => call.args)).toEqual(expect.arrayContaining([["auth", "status"], ["api", "user", "--jq", ".login"]]));
        expect(await f.json("gc", "--apply")).toMatchObject({apply: true, skipped: [], removed_templates: []});
        for (const type of ["container", "network", "volume"]) {
            for (const issue of [7, 8]) { expect(ownedResources(f, type, issue)).toEqual([]); }
        }
        expect(await f.json("template", "ls")).toEqual(publications);
        for (const item of publications) { expect(inspect("volume", item.volume).CreatedAt).toBe(item.generation.createdAt); }
    });

    slowDockerTest("validates optional branch volumes and rejects incomplete Compose inputs", async () => {
        const f = await fixture({configure(root, config) {
            config.features.templates = false;
            config.stack.composeFiles.test.ci = [];
            config.stack.optionalVolumes = {test: ["branch_data"]};
            const overlay = "compose.branch.json";
            config.stack.composeFiles.test.local.push(overlay);
            write(path.join(root, overlay), {services: {database: {volumes: ["branch_data:/var/branch"]}}, volumes: {branch_data: {}}});
        }});
        expect(await f.json("check-config")).toMatchObject({stacks: ["dev local", "dev ci", "test local"]});
        const altered = structuredClone(f.config);
        const invalid = path.join(f.root, ".git/invalid.json");
        delete altered.stack.optionalVolumes;
        write(invalid, altered);
        await expect(f.cli("--config", invalid, "check-config")).rejects.toMatchObject({
            stderr: expect.stringContaining('volume "branch_data" must be declared'),
        });
        altered.stack.optionalVolumes = f.config.stack.optionalVolumes;
        altered.stack.environmentFiles.test.push("missing.env");
        write(invalid, altered);
        await expect(f.cli("--config", invalid, "check-config")).rejects.toMatchObject({
            stderr: expect.stringContaining("Missing test Compose environment input: missing.env"),
        });

        write(path.join(f.state, "installation-id"), f.installationId);
        await f.ok("prepare", "7");
        await f.ok("test-start", "7");
        const saved = f.registry();
        const environment = saved.environments.find(item => item.issue === 7);
        const attempt = Object.values(environment.attempts).find(value => value.volume?.endsWith("_branch_data"));
        const branchVolume = inspect("volume", attempt.volume);
        expect(attempt.generation).toEqual({name: branchVolume.Name, createdAt: branchVolume.CreatedAt});
        delete environment.attempts[attempt.id];
        const registry = path.join(f.state, "environments.json");
        write(registry, saved);
        await expect(f.cli("destroy", "7")).rejects.toMatchObject({stderr: expect.stringContaining("Current generation proof mismatch")});
        expect(existsSync(f.worktree(7))).toBe(true);
        expect(query(f, 7, "test", "SELECT 42")).toBe("42");

        environment.legacyResources = [{type: "volume", id: branchVolume.Name, created: branchVolume.CreatedAt,
            labels: branchVolume.Labels, installationId: f.installationId}];
        write(registry, saved);
        await f.ok("test-start", "7");
        expect(inspect("volume", branchVolume.Name).CreatedAt).toBe(branchVolume.CreatedAt);
        await f.ok("destroy", "7");
        expect(ownedResources(f, "volume", 7)).toEqual([]);
    });

    it("uses the chosen branch base and rejects missing or port-publishing seed models before starting services", async () => {
        const seedFile = "seed-with-port.json";
        const f = await fixture({configure(root, config) {
            config.templates.kinds.dev.seedComposeFile = "missing-seed.json";
            write(path.join(root, seedFile), {services: {helper: {image: "busybox:1.37.0-musl", profiles: ["tools"], ports: ["80"]}}});
        }});
        write(path.join(f.state, "installation-id"), f.installationId);
        await f.git("branch", "issue/7-first");
        await f.git("branch", "issue/7-second");
        await expect(f.cli("template", "build", "7")).rejects.toMatchObject({stderr: expect.stringContaining("--branch")});
        await expect(f.cli("template", "build", "7", "--branch", "issue/7-first")).rejects.toMatchObject({
            stderr: expect.stringContaining(`Missing DEV seed Compose file "missing-seed.json" at template commit ${f.commit}`),
        });

        const alternate = structuredClone(f.config);
        alternate.templates.kinds.dev.seedComposeFile = seedFile;
        const alternatePath = path.join(f.root, ".git/seed-with-port.json");
        write(alternatePath, alternate);
        await expect(f.cli("--config", alternatePath, "template", "build", "7", "--branch", "issue/7-second")).rejects.toMatchObject({
            stderr: expect.stringContaining("Template Compose stack does not match the confirmed attempt"),
        });
        expect(ownedResources(f, "container")).toEqual([]);
        expect(ownedResources(f, "volume")).toEqual([]);
    });

    it("uses v2 adapter seed snapshots for both kinds with historical mounts and data", async () => {
        const {f, config, build, publications} = await seedFixture();
        for (const kind of ["dev", "test"]) {
            const file = `adapter/${kind}.json`;
            config.templates.kinds[kind].seedComposeFile = {source: "adapter", path: file};
            write(path.join(f.root, file), seedModel(kind));
        }
        await build();
        const templates = await publications();
        expect(templates.map(item => item.kind).sort()).toEqual(["dev", "test"]);
        for (const {kind, commit, image, databaseRole} of templates) {
            expect({commit, image, databaseRole}).toEqual({commit: f.commit, image: postgres, databaseRole: "example"});
            const {worktree, helper, value} = readJson(path.join(f.state, kind + ".json"));
            expect(helper.environment.ORIGIN).toBe(kind);
            expect(helper.volumes).toContainEqual(expect.objectContaining({type: "bind", source: path.join(worktree, "seeds"), target: "/data"}));
            expect(value).toBe("seed");
            expect(existsSync(worktree)).toBe(false);
        }
        // A published template must not mask a missing adapter file.
        write(path.join(f.root, "adapter/dev.json"), seedModel("dev"));
        rmSync(path.join(f.root, "adapter/test.json"));
        await expect(build()).rejects.toMatchObject({stderr: expect.stringContaining('TEST adapter seed Compose file "adapter/test.json"')});
    });

    it("checks v2 adapter seed files and ports and keeps text and omitted sources historical", async () => {
        const {f, config, build} = await seedFixture();
        const dev = config.templates.kinds.dev;
        symlinkSync("dev.json", path.join(f.root, "adapter/link"));
        symlinkSync("adapter", path.join(f.root, "alias"));
        for (const file of ["adapter", "adapter/link", "alias/dev.json"]) {
            dev.seedComposeFile = {source: "adapter", path: file};
            await expect(build()).rejects.toMatchObject({stderr: expect.stringContaining(`DEV adapter seed Compose file "${file}"`)});
        }
        dev.seedComposeFile = {source: "adapter", path: "adapter/dev.json"};
        write(path.join(f.root, "adapter/dev.json"), seedModel("invalid", {ports: ["80"]}));
        await expect(build()).rejects.toMatchObject({stderr: expect.stringContaining("Template Compose stack does not match the confirmed attempt")});
        for (const type of ["container", "network", "volume"]) { expect(ownedResources(f, type)).toEqual([]); }
        expect(readdirSync(path.join(f.state, "template-builds"))).toEqual([]);
        expect(readdirSync(path.join(f.state, "template-logs")).filter(file => file.endsWith(".attempt.json"))).toEqual([]);
        expect(existsSync(path.join(f.state, "dev.json"))).toBe(false);
        dev.seedComposeFile = "adapter/dev.json";
        await build();
        expect(readJson(path.join(f.state, "dev.json")).helper.environment.ORIGIN).toBe("git");
        expect(readJson(path.join(f.state, "test.json")).helper).toBeUndefined();
    });

    slowDockerTest("starts an existing TEST database without an optional journal or rebuilding its data", async () => {
        const f = await fixture({configure(_root, config) {
            config.features.templates = false;
            config.commands.push({id: "seed-test", operation: "testDependencies", when: "cold", mode: "service", service: "database",
                args: [...psql, "CREATE TABLE seeded (value text); INSERT INTO seeded VALUES ('preserve me')"]});
        }});
        write(path.join(f.state, "installation-id"), f.installationId);
        await f.ok("prepare", "7");
        await f.ok("test-start", "7");
        const generation = registeredGeneration(f, 7, "test");
        query(f, 7, "test", "INSERT INTO seeded VALUES ('existing data')");
        const registry = f.registry();
        delete registry.environments.find(item => item.issue === 7).databases.test.initializationSteps;
        write(path.join(f.state, "environments.json"), registry);
        await f.ok("test-start", "7");
        expect(await f.ok("test-readiness", "7")).toBe("ready");
        expect(f.registry().environments.find(item => item.issue === 7).databases.test.initializationSteps).toBeUndefined();
        expect(registeredGeneration(f, 7, "test")).toEqual(generation);
        expect(query(f, 7, "test", "SELECT value FROM seeded ORDER BY value")).toBe("existing data\npreserve me");
    });

    it("preserves live TEST tenant data while repairing missing installer outputs without a journal", async () => {
        const f = await fixture({configure(_root, config) {
            config.features.templates = false;
            config.commands.push({id: "tenant", operation: "testDependencies", when: "cold", mode: "service", service: "database",
                args: [...psql, "CREATE TABLE tenant_marker (id int); INSERT INTO tenant_marker VALUES (885)"]});
        }});
        write(path.join(f.state, "installation-id"), f.installationId);
        await f.ok("prepare", "7");
        await f.ok("test-start", "7");
        const generation = registeredGeneration(f, 7, "test");
        const root = f.worktree(7), migration = "migrations/001-example-message.sql";
        const git = (...args) => execute("git", ["-C", root, ...args]);
        write(path.join(root, migration), readFileSync(path.join(root, migration), "utf8") + "\n-- changed\n");
        await git("add", migration);
        await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "changed migration");
        const registry = f.registry();
        delete registry.environments.find(item => item.issue === 7).databases.test.initializationSteps;
        write(path.join(f.state, "environments.json"), registry);
        f.config.features.templates = true;
        const outputs = ["vendor/autoload.php", "vendor/composer/installed.json", ".yarn/install-state.gz"];
        for (const file of outputs) { write(path.join(root, file), ""); }
        write(path.join(root, "composer.lock"), {packages: [], "packages-dev": []});
        for (const [installer, readyFiles] of [["composer", outputs.slice(0, 2)], ["yarn", outputs.slice(2)]]) {
            f.config.commands.unshift({id: installer, operation: "testDependencies", mode: "host",
                args: ["node", "-e", "for(const file of process.argv.slice(1))require('node:fs').writeFileSync(file,'done')", ...readyFiles],
                evidence: {installer, readyFiles, inputs: [], sharedDirectories: [], allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []}});
        }
        write(path.join(f.root, configFile), f.config);
        for (const missing of outputs.slice(1).reverse()) {
            rmSync(path.join(root, missing));
            await f.ok("test-start", "7");
            expect(readFileSync(path.join(root, missing), "utf8")).toBe("done");
            expect(registeredGeneration(f, 7, "test")).toEqual(generation);
            expect(query(f, 7, "test", "SELECT id FROM tenant_marker")).toBe("885");
            expect(f.registry().environments.find(item => item.issue === 7).databases.test.initializationSteps).toBeUndefined();
        }
    });

    slowDockerTest("checkpoints cold TEST steps on an empty generation before a later step fails", async () => {
        const f = await fixture({configure(root, config) {
            config.features.templates = false;
            write(path.join(root, "interrupt.mjs"), `import {existsSync} from "node:fs";
if (!existsSync("var/allow-test")) { throw new Error("fixture interruption"); }`);
            config.commands.push(
                {id: "seed-test", operation: "testDependencies", when: "cold", mode: "service", service: "database",
                    args: [...psql, "CREATE TABLE seeded (value text); INSERT INTO seeded VALUES ('preserve me')"]},
                {id: "interrupt-test", operation: "testDependencies", mode: "host", args: ["node", "interrupt.mjs"]},
            );
        }});
        write(path.join(f.state, "installation-id"), f.installationId);
        await f.ok("prepare", "7");
        await expect(f.cli("test-start", "7")).rejects.toMatchObject({stderr: expect.stringContaining("interrupt-test")});
        const generation = registeredGeneration(f, 7, "test");
        expect(query(f, 7, "test", "SELECT value FROM seeded")).toBe("preserve me");
        query(f, 7, "test", "INSERT INTO seeded VALUES ('after failure')");
        write(path.join(f.worktree(7), "var/allow-test"), "");
        await f.ok("test-start", "7");
        expect(await f.ok("test-readiness", "7")).toBe("ready");
        expect(registeredGeneration(f, 7, "test")).toEqual(generation);
        expect(query(f, 7, "test", "SELECT value FROM seeded ORDER BY value")).toBe("after failure\npreserve me");
    });

    slowDockerTest("reuses a manually authored registry, template publication and protocol 1 volume", async () => {
        const f = await fixture();
        const installedModule = name => import(pathToFileURL(path.join(f.installed, ".agents/skills/_shared/scripts/multienv", `${name}.mjs`)).href);
        const {normalizeConfiguration} = await installedModule("config");
        const {templateIdentityFromGit} = await installedModule("template-key");
        const {createEngine} = await installedModule("engine");
        const configuration = normalizeConfiguration(f.config);
        const {modules: {git}} = createEngine(configuration, {managementRoot: f.root, callerRoot: f.root});
        const identity = templateIdentityFromGit(git, configuration, f.root, f.commit, "dev");
        const old = "2001-01-02T00:00:00.000Z";
        const publication = publish(f, identity, old);
        await seedExistingVolume(f, publication.generation, "fixture-template-password", "legacy template");

        const issue = 7, branch = "issue/7-issue-7", worktree = f.worktree(issue);
        await f.git("worktree", "add", "-qb", branch, worktree);
        const projectBase = `wp9-${f.token}-issue-7`;
        const generation = volume(f, `${projectBase}-dev_pg_store`, {role: "database-copy", kind: "dev", issue: "7"}, [
            "--label", `com.docker.compose.project=${projectBase}-dev`, "--label", "com.docker.compose.volume=pg_store",
        ]);
        await seedExistingVolume(f, generation, "local-example-password", "legacy issue row");
        const checkpoint = {
            stage: "ready", origin: "template", copied: true, databaseImage: postgres, templateKey: identity.key,
            identity: {installationId: f.installationId, attemptId: generation.attemptId, role: generation.role, kind: "dev", issue},
            generation: {name: generation.name, createdAt: generation.createdAt, labels: inspect("volume", generation.name).Labels},
        };
        const description = {issue, branch, projectBase, worktree, runtimeMode: "full", templates: {dev: identity.key, test: null},
            databases: {dev: checkpoint}};
        const saved = {version: 1, installationId: f.installationId, environments: [description]};
        write(path.join(f.state, "installation-id"), `${f.installationId}\n`);
        write(path.join(f.state, "environments.json"), saved);
        write(path.join(worktree, "var/agent/env.json"), {version: 1, ...description});

        expect(await f.json("resolve", "7")).toMatchObject({issue, branch, worktree, runtime_mode: "full"});
        expect(f.registry()).toEqual(saved);
        expect(f.ghCalls().map(call => call.args)).toContainEqual(["issue", "view", "7", "--json", "state"]);
        await f.ok("up", "7");
        expect(f.registry().installationId).toBe(f.installationId);
        expect(registeredGeneration(f, issue, "dev")).toEqual(generation);
        expect(query(f, issue, "dev")).toBe("legacy issue row");
        expect(await f.json("template", "ls")).toEqual([publication]);

        await f.ok("up", "8");
        const copied = f.registry().environments.find(item => item.issue === 8).databases.dev;
        expect(copied).toMatchObject({stage: "ready", origin: "template", templateKey: publication.key});
        const client = issueContainer(f, 8, "dev", "database");
        expect(rawDocker("exec", "-e", "PGHOST=database", "-e", "PGPASSWORD=local-example-password",
            "-e", "PGREQUIREAUTH=scram-sha-256", client, ...psql, "SELECT message FROM example_message")).toBe("legacy template");

        const keep = [publication], discard = [];
        for (const kind of ["dev", "test"]) {
            for (const day of [1, 3, 4, 5]) {
                const key = createHash("sha256").update(`${f.token}:${kind}:${day}`).digest("hex");
                const item = publish(f, {...identity, kind, key, volume: configuration.templateVolumeName(kind, key)}, `2001-01-0${day}T00:00:00.000Z`);
                (day === 1 ? discard : keep).push(item);
            }
        }
        const missingKey = createHash("sha256").update(`${f.token}:missing-volume`).digest("hex");
        write(path.join(f.state, "templates", `dev-${missingKey}.json`), {
            ...publication, key: missingKey, volume: configuration.templateVolumeName("dev", missingKey),
            createdAt: "2000-01-01T00:00:00.000Z",
        });
        const registry = path.join(f.state, "environments.json");
        const beforeGc = readFileSync(registry, "utf8");
        const issueVolume = inspect("volume", generation.name);
        const {removed} = await f.json("template", "gc");
        expect(removed.sort()).toEqual([...discard.map(item => item.key), missingKey].sort());
        expect(inspect("volume", generation.name)).toEqual(issueVolume);
        expect(readFileSync(registry, "utf8")).toBe(beforeGc);
        const retained = await f.json("template", "ls");
        expect(retained).toHaveLength(keep.length);
        expect(retained).toEqual(expect.arrayContaining(keep));
        for (const item of keep) { expect(inspect("volume", item.volume).CreatedAt).toBe(item.generation.createdAt); }
        for (const item of discard) { expect(ownedResources(f, "volume")).not.toContain(item.volume); }
    });

    it("checks an enabled edge Compose model without creating its configuration directory", async () => {
        const f = await fixture();
        const config = structuredClone(f.config);
        config.features.edge = true;
        config.edge = {composeFile: "edge.compose.json", projectName: "example-edge", service: "proxy", stateVolume: "example-edge-state",
            network: "example-edge-net", configDirectory: ".worktree/edge", configEnvironment: "FIXTURE_EDGE_CONFIG", webAlias: "web-{issue}", webPort: 8080};
        config.stack.composeFiles.dev.edge = ["edge.dev.json"];
        write(path.join(f.root, "edge.dev.json"), {services: {web: {environment: {EXAMPLE_EDGE: "enabled"}}}});
        write(path.join(f.root, "edge.compose.json"), {
            name: config.edge.projectName,
            services: {proxy: {image: "busybox:1.37.0-musl",
                volumes: ["state:/state", `\${FIXTURE_EDGE_CONFIG:?missing edge configuration}:/config`]}},
            networks: {default: {name: config.edge.network}}, volumes: {state: {name: config.edge.stateVolume}},
        });
        const alternative = path.join(f.root, ".git/edge-config.json");
        write(alternative, config);
        expect(await f.json("--config", alternative, "check-config")).toMatchObject({status: "ok", edge: true,
            stacks: ["dev local", "dev ci", "test local", "test ci", "dev local with edge", "dev ci with edge", "test local with edge", "test ci with edge"]});
        config.edge.network = "another-network";
        write(alternative, config);
        await expect(f.cli("--config", alternative, "check-config")).rejects.toMatchObject({stderr: expect.stringContaining("Edge Compose model does not match")});
        expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
    });
});
