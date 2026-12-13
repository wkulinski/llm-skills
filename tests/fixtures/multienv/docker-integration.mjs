import {execFile, execFileSync, spawnSync} from "node:child_process";
import {cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {afterEach, expect, it, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {exec as executeProcess} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {unusedPortBase} from "./ports.mjs";

const probe = spawnSync("docker", ["compose", "version"], {encoding: "utf8"});
export const available = probe.status === 0, required = process.env.MULTIENV_REQUIRE_DOCKER === "1";
// The Docker CI job opts into the slow scenarios. Local runs can use the same flag.
export const slowDockerTest = required ? it : it.skip;
export const reason = available ? "" : ` — Docker Compose unavailable: ${probe.error?.message ?? probe.stderr?.trim() ?? probe.status}`;
const fixtures = [];
export const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
export const rawDocker = (...args) => execFileSync("docker", args, {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();

function projectContainers(project) {
    return rawDocker("ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`).split("\n").filter(Boolean).map(id => {
        const [item] = JSON.parse(rawDocker("inspect", id));
        if (item.Config.Labels["com.docker.compose.project"] !== project || !item.Name.startsWith(`/${project}-`)) {
            throw new Error("Unexpected cleanup container.");
        }
        return item.Id;
    });
}

function removeProjectNetwork(project) {
    const inspected = spawnSync("docker", ["network", "inspect", `${project}_default`], {encoding: "utf8"});
    if (inspected.status !== 0) { return; }
    const [item] = JSON.parse(inspected.stdout);
    if (item.Labels["com.docker.compose.project"] !== project) { throw new Error("Unexpected cleanup network."); }
    rawDocker("network", "rm", item.Id);
}

// Only these fixture-owned names/IDs are cleaned, including the deliberately
// foreign-labelled container. Never discover cleanup targets from a broad label.
afterEach(async () => {
    vi.unstubAllEnvs();
    for (const f of fixtures.splice(0)) {
        f.server.closeAllConnections(); await new Promise(resolve => f.server.close(resolve));
        for (const project of f.projects) {
            projectContainers(project).forEach(id => f.containers.add(id));
        }
        for (const id of f.containers) { const result = spawnSync("docker", ["rm", "-f", id], {encoding: "utf8"}); if (result.status !== 0 && !/No such container/i.test(result.stderr)) { throw new Error(result.stderr); } }
        for (const project of f.projects) {
            removeProjectNetwork(project);
            expect(rawDocker("ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`)).toBe("");
        }
        for (const name of f.volumes) {
            const result = spawnSync("docker", ["volume", "rm", name], {encoding: "utf8"});
            if (result.status !== 0 && !/no such volume/i.test(result.stderr)) { throw new Error(result.stderr); }
            expect(spawnSync("docker", ["volume", "inspect", name]).status).not.toBe(0);
        }
        rmSync(f.root, {recursive: true, force: true});
    }
}, 120_000);

export async function fixture({templates = false, host = "database", port = 5432, applicationPassword = "local-example-password", execute} = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "llm-skills-wp3-docker-"));
    const token = randomUUID().slice(0, 8), projectBase = `llm-skills-wp3-${token}-{alias}`;
    cpSync(new URL("../../../.agents/skills/multienv/examples/project/", import.meta.url), root, {recursive: true});
    writeFileSync(path.join(root, "template-seed-id"), token);
    const compose = path.join(root, "compose.yaml");
    writeFileSync(compose, readFileSync(compose, "utf8").replace("DB_PASS: local-example-password", `DB_PASS: ${JSON.stringify(applicationPassword)}`));
    git(root, "init", "-q", "--initial-branch=main");
    writeFileSync(path.join(root, ".gitignore"), ".worktree/\nvar/\n");
    git(root, "add", "."); git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
    const remote = path.join(root, "remote.git"); git(root, "clone", "--bare", root, remote);
    // Keep the nested fixture remote out of main_dirty.
    writeFileSync(path.join(root, ".git/info/exclude"), "remote.git/\n"); git(root, "remote", "add", "origin", remote);
    const server = createServer((_request, response) => response.end("ready"));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const data = JSON.parse(readFileSync(path.join(root, ".agents/config/multienv.json"), "utf8"));
    data.names.envAlias = "issue-{issue}"; data.names.projectBase = projectBase;
    data.labelPrefix = `com.example.wp5.${token}.`;
    data.features.dev = true; data.features.templates = templates; data.features.test = false;
    data.ports.base = await unusedPortBase([14]);
    // These lower-level tests exercise the base database stack. The installed-CLI
    // lifecycle tests exercise the full example, its overlays and commands.
    for (const kind of ["dev", "test"]) {
        data.stack.composeFiles[kind] = {local: ["compose.yaml"], ci: ["compose.yaml"], edge: []};
        data.stack.services[kind] = {database: "database", application: "database", web: "database"};
        data.stack.imageTag[kind] = "postgres:18.6";
        data.stack.environmentFiles[kind] = [];
    }
    data.workspace.environmentFiles = [];
    data.commands = data.commands.filter(command => command.operation === "ensureImage");
    delete data.hooks;
    data.database.kinds.dev.application.host = host;
    data.database.kinds.dev.application.port = port;
    // Exercise the driver's default target, while still declaring the role/key.
    delete data.database.kinds.dev.mountPath;
    data.stack.readiness.dev = `http://127.0.0.1:${server.address().port}`;
    data.stack.readiness.test = data.stack.readiness.dev;
    if (templates) {
        vi.stubEnv("MULTIENV_WP5_FIXTURE_PASSWORD", "template-fixture-password");
        const definition = {composeFile: "compose.yaml", migrationPaths: [], seedPaths: [{path: "template-seed-id"}]};
        data.templates = {projectName: `wp5-${token}-{key}`, imageTag: "synthetic:{commit}-{kind}", kinds: {dev: definition, test: definition}};
        data.commands.push({id: "seed", operation: "templateSeed", mode: "service", kind: "dev", service: "database",
            args: ["psql", "-U", "example", "-d", "example", "-v", "ON_ERROR_STOP=1",
                "-c", "create table proof (value text); insert into proof values ('copied-row')",
                "-c", "copy (select 'source-proof') to '/var/lib/postgresql/proof.txt'"],
            completion: "Seed completed.", resume: "Rebuild the template."});
        data.database.kinds.dev.template.passwordEnvironment = "MULTIENV_WP5_FIXTURE_PASSWORD";
        data.database.kinds.test.template.passwordEnvironment = "MULTIENV_WP5_FIXTURE_PASSWORD";
    }
    const configuration = normalizeConfiguration(data);
    const project = configuration.projectName(7, "dev");
    const f = {root, server, configuration, configurationData: data, project, worktree: path.join(root, ".worktree/issue-7"),
        projects: [project], containers: new Set(), volumes: new Set(), calls: []};
    fixtures.push(f);
    f.newEngine = () => createEngine(configuration, {managementRoot: root, callerRoot: root,
        execute: async (command, args, options) => {
            f.calls.push({command, args});
            return (execute ?? executeProcess)(command, args, options);
        }});
    const engine = f.newEngine();
    f.engine = engine; f.modules = engine.modules; f.paths = engine.paths;
    if (templates) {
        const worker = path.join(root, ".git", "build-template.mjs");
        const module = name => JSON.stringify(new URL(`../../../.agents/skills/_shared/scripts/multienv/${name}.mjs`, import.meta.url).href);
        writeFileSync(worker, `
import {createEngine} from ${module("engine")};
import {normalizeConfiguration} from ${module("config")};
const root = ${JSON.stringify(root)};
const configuration = normalizeConfiguration(${JSON.stringify(data)});
const engine = createEngine(configuration, {managementRoot: root, callerRoot: root});
console.log(JSON.stringify(await engine.run("templateBuild", "HEAD", "dev")));
`);
        f.buildTemplateInProcess = async () => {
            const {stdout} = await promisify(execFile)(process.execPath, [worker]);
            return JSON.parse(stdout);
        };
    }
    if (templates) {
        f.volumes.add(engine.modules.templates.templateIdentity(root, "HEAD", "dev").volume);
    }
    await engine.run("prepare", 7, {branch: "issue/7-docker"});
    for (const name of configuration.volumeNames.dev) { f.volumes.add(`${project}_${name}`); }
    f.modules.registry.writeConfig(f.paths, {tailscaleEnabled: false, memoryWarnMb: Number.MAX_SAFE_INTEGER});
    return f;
}

export async function v2Fixture() {
    const f = await fixture(), base = f.configurationData;
    const composeFile = path.join(f.worktree, "compose.yaml");
    f.v2Compose = readFileSync(composeFile, "utf8").replace("      DB_PASS:", '      DB_HOST: database\n      DB_PORT: "5432"\n      DB_PASS:');
    writeFileSync(composeFile, f.v2Compose);
    writeFileSync(path.join(f.worktree, "expected.env"), "DB_HOST=database\nDB_PORT=5432\nPOSTGRES_USER=example\nPOSTGRES_DB=example\n");
    git(f.worktree, "add", "compose.yaml", "expected.env");
    git(f.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "independent expectations");
    f.v2Data = {version: 2, namespace: base.namespace, git: base.git, marker: f.configuration.marker,
        labelPrefix: base.labelPrefix, maxIssue: base.maxIssue, names: base.names,
        ports: {base: base.ports.base, issueStep: base.ports.issueStep, bindings: Object.fromEntries(Object.entries(base.ports.offsets)
            .map(([name, offset]) => [name, {offset, kinds: [base.ports.dev.includes(name) ? "dev" : "test"]}]))},
        stack: {services: base.stack.services.dev, image: {tag: "postgres:18.6"},
            kinds: {dev: {composeFiles: base.stack.composeFiles.dev, readiness: base.stack.readiness.dev}}},
        commands: base.commands, workspace: base.workspace,
        database: {expectedEnvironmentFiles: {dev: "expected.env"},
            fields: {host: "DB_HOST", port: "DB_PORT", role: "POSTGRES_USER", database: "POSTGRES_DB"}, passwordEnvironment: "DB_PASS",
            kinds: {dev: {volumeKey: "pg_store"}}},
    };
    f.v2Configuration = normalizeConfiguration(f.v2Data);
    f.v2Engine = createEngine(f.v2Configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.modules.exec.exec});
    return f;
}
