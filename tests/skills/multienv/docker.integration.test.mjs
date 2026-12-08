import {execFileSync, spawnSync} from "node:child_process";
import {cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createHash, randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, beforeAll, describe, expect, it} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {exec as executeProcess} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";

const probe = spawnSync("docker", ["compose", "version"], {encoding: "utf8"});
const available = probe.status === 0, required = process.env.MULTIENV_REQUIRE_DOCKER === "1";
const reason = available ? "" : ` — Docker Compose unavailable: ${probe.error?.message ?? probe.stderr?.trim() ?? probe.status}`;
const fixtures = [];
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
const rawDocker = (...args) => execFileSync("docker", args, {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();

// Only these fixture-owned names/IDs are cleaned, including the deliberately
// foreign-labelled container. Never discover cleanup targets from a broad label.
afterEach(async () => {
    for (const f of fixtures.splice(0)) {
        f.server.closeAllConnections(); await new Promise(resolve => f.server.close(resolve));
        const containers = rawDocker("ps", "-aq", "--filter", `label=com.docker.compose.project=${f.project}`).split("\n").filter(Boolean);
        // The project is unique per fixture; verify the exact project and names
        // before adding Compose-created resources to this fixture's cleanup set.
        for (const id of containers) {
            const [item] = JSON.parse(rawDocker("inspect", id));
            if (item.Config.Labels["com.docker.compose.project"] !== f.project || !item.Name.startsWith(`/${f.project}-`)) { throw new Error("Unexpected cleanup container."); }
            f.containers.add(item.Id);
        }
        for (const id of f.containers) { const result = spawnSync("docker", ["rm", "-f", id], {encoding: "utf8"}); if (result.status !== 0 && !/No such container/i.test(result.stderr)) { throw new Error(result.stderr); } }
        const network = `${f.project}_default`;
        const inspected = spawnSync("docker", ["network", "inspect", network], {encoding: "utf8"});
        if (inspected.status === 0) { const [item] = JSON.parse(inspected.stdout); if (item.Labels["com.docker.compose.project"] !== f.project) { throw new Error("Unexpected cleanup network."); } rawDocker("network", "rm", item.Id); }
        for (const name of f.volumes) {
            const result = spawnSync("docker", ["volume", "rm", name], {encoding: "utf8"});
            if (result.status !== 0 && !/no such volume/i.test(result.stderr)) { throw new Error(result.stderr); }
            expect(spawnSync("docker", ["volume", "inspect", name]).status).not.toBe(0);
        }
        expect(rawDocker("ps", "-aq", "--filter", `label=com.docker.compose.project=${f.project}`)).toBe("");
        rmSync(f.root, {recursive: true, force: true});
    }
}, 120_000);

async function fixture({templates = false} = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "llm-skills-wp3-docker-"));
    const token = randomUUID().slice(0, 8), projectBase = `llm-skills-wp3-${token}-{alias}`;
    cpSync(new URL("../../../.agents/skills/multienv/examples/project/", import.meta.url), root, {recursive: true});
    git(root, "init", "-q", "--initial-branch=main");
    writeFileSync(path.join(root, ".gitignore"), ".worktree/\nvar/\n");
    git(root, "add", "."); git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
    const remote = path.join(root, "remote.git"); git(root, "clone", "--bare", root, remote);
    // Keep the nested fixture remote out of main_dirty.
    writeFileSync(path.join(root, ".git/info/exclude"), "remote.git/\n"); git(root, "remote", "add", "origin", remote);
    const server = createServer((_request, response) => response.end("ready"));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const data = JSON.parse(readFileSync(path.join(root, ".agents/multienv.json"), "utf8"));
    data.names.envAlias = "issue-{issue}"; data.names.projectBase = projectBase;
    data.features.dev = true; data.features.templates = templates;
    // Exercise the driver's default target, while still declaring the role/key.
    delete data.database.kinds.dev.mountPath;
    data.stack.readiness.dev = `http://127.0.0.1:${server.address().port}`;
    if (templates) { data.templates = {projectName: "llm-skills-wp3-template-{key}", imageTag: "postgres:{commit}-{kind}", kinds: {
        dev: {composeFile: "compose.yaml", migrationPaths: [], seedPaths: []}, test: {composeFile: "compose.yaml", migrationPaths: [], seedPaths: []}}}; }
    const configuration = normalizeConfiguration(data), adapter = {apiVersion: 1, operations: {
        environmentFiles() { return; }, prepareWorkspace() { return; }, prepareFiles() { return; },
        ensureImage() { throw new Error("Fixture image must already exist or be pulled by Compose."); }, initializeCaches() { return; }, devDependencies() { return; },
    }, steps: {configuration: {completion: "Fixture prepared.", resume: "Retry."}}, integrations: {}};
    const f = {root, server, configuration, project: configuration.projectName(7, "dev"), worktree: path.join(root, ".worktree/issue-7"), containers: new Set(), volumes: new Set(), calls: [], credentialCalls: 0}; fixtures.push(f);
    const databaseState = (paths, issue, kind) => engine.modules.registry.findEnvironment(engine.modules.registry.readRegistry(paths), issue)?.databases?.[kind] ?? null;
    const reconcileDatabaseLocked = async (paths, worktree, issue, kind) => {
        const name = `${configuration.projectName(issue, kind)}_${configuration.database.kinds[kind].volumeKey}`;
        const inspected = await engine.modules.docker.inspectVolume(name);
        if (inspected.status === "error") { throw new Error(inspected.reason); }
        if (inspected.status === "present") {
            const state = databaseState(paths, issue, kind);
            if (!state?.generation || JSON.stringify(state.generation) !== JSON.stringify(inspected.volume)) { throw new Error("Fixture database generation mismatch."); }
            return {exists: true, state};
        }
        return {exists: false};
    };
    adapter.integrations.database = {databaseState, reconcileDatabaseLocked, recoverFailedEmptyLocked: async () => null,
        ensureDatabaseCredentials: async (_paths, worktree, issue, kind) => {
            f.credentialCalls++;
            const result = await engine.modules.docker.compose(worktree, issue, kind, false,
                ["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", "select 1"]);
            expect(result.stdout).toBe("1");
        }};
    adapter.operations.prepareDatabase = async context => {
        const {docker, registry, resources} = engine.modules;
        const owner = await registry.installationId(context.paths), name = `${f.project}_pg_store`;
        const identity = {installationId: owner, issue: 7, kind: "dev", role: "database-empty", attemptId: randomUUID()};
        f.volumes.add(name); await docker.ensureVolume(name, resources.resourceLabels(identity));
        const {volume} = await docker.inspectVolume(name);
        await registry.checkpointDatabase(context.paths, 7, "dev", {generation: volume, stage: "credentials-pending", identity}, null);
        docker.setDatabaseGeneration(context.worktree, 7, "dev", volume);
        return {changed: false, files: []};
    };
    if (templates) { adapter.integrations.templates = {
        buildTemplate: async () => f.template, collectTemplates: async () => [], environmentReferences: () => [], readTemplates: () => [],
        withDatabasePreparation: async (_paths, action) => action({}), withTemplateCopy: async (_paths, _key, action) => action(),
    }; }
    const engine = createEngine(adapter, {configuration, managementRoot: root, callerRoot: root,
        execute: async (command, args, options) => { f.calls.push({command, args}); return executeProcess(command, args, options); }});
    f.engine = engine; f.modules = engine.modules; f.paths = engine.paths;
    await engine.run("prepare", 7, {branch: "issue/7-docker"});
    for (const name of configuration.volumeNames.dev) { f.volumes.add(`${f.project}_${name}`); }
    return f;
}

function volumeProbe(name) { return rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${name},target=/target,readonly`, "--entrypoint", "sh", "postgres:18.6", "-ec", "cat /target/proof.txt"); }
async function seedTemplate(f) {
    const {docker, registry, resources} = f.modules, owner = await registry.installationId(f.paths);
    const key = createHash("sha256").update(f.project).digest("hex"), volume = f.configuration.templateVolumeName("dev", key);
    const identity = {installationId: owner, kind: "dev", role: "template", attemptId: randomUUID(), templateKey: key};
    f.volumes.add(volume); await docker.ensureVolume(volume, resources.resourceLabels(identity));
    const name = `${f.project}-template`;
    const id = rawDocker("run", "-d", "--name", name, "--network", "none", "-e", "POSTGRES_USER=example", "-e", "POSTGRES_DB=example", "-e", "POSTGRES_PASSWORD=fixture-password",
        "--mount", `type=volume,source=${volume},target=/var/lib/postgresql`, "postgres:18.6"); f.containers.add(id);
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
        const result = spawnSync("docker", ["exec", id, "psql", "-U", "example", "-d", "example", "-Atc", "select 1"], {encoding: "utf8"});
        if (result.status === 0) { ready = true; break; }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    expect(ready).toBe(true);
    rawDocker("exec", id, "psql", "-U", "example", "-d", "example", "-c", "create table proof (value text); insert into proof values ('copied-row')");
    rawDocker("exec", id, "sh", "-ec", "printf 'source-proof' > /var/lib/postgresql/proof.txt");
    rawDocker("stop", "--time", "10", id); rawDocker("rm", id); f.containers.delete(id);
    const inspected = await docker.inspectVolume(volume); await docker.publishCompletion(inspected.volume, "postgres:18.6");
    Object.assign(f, {template: {key, volume, kind: "dev", image: "postgres:18.6", createdAt: inspected.volume.createdAt, generation: resources.completionMarker(inspected.volume).generation}});
}

describe.skipIf(!available && !required)(`engine Docker integration${reason}`, {timeout: 180_000}, () => {
    beforeAll(() => { if (!available) { throw new Error(`MULTIENV_REQUIRE_DOCKER=1${reason}`); } });
    it("A1/A4/A5 starts the declared database, copies the published template on first up and preserves both volumes on a wrong existing mount", async () => {
        const f = await fixture({templates: true}); await seedTemplate(f);
        f.modules.registry.writeConfig(f.paths, {tailscaleEnabled: false, memoryWarnMb: Number.MAX_SAFE_INTEGER});
        const result = await f.engine.run("up", 7);
        expect(await f.modules.docker.containerRunning(f.project, "database")).toBe(true);
        expect(result.warnings).toContainEqual(expect.stringContaining("Running environments: issue-7."));
        const row = await f.modules.docker.compose(f.worktree, 7, "dev", false, ["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", "select value from proof"]);
        expect(row.stdout).toBe("copied-row");
        const data = `${f.project}_pg_store`, archive = `${f.project}_archive_store`;
        const dataLabels = await f.modules.docker.volumeLabels(data), archiveLabels = await f.modules.docker.volumeLabels(archive);
        expect(dataLabels["com.example.role"]).toBe("database-copy"); expect(archiveLabels["com.example.role"]).toBe("environment");
        const copying = f.calls.find(call => call.args.includes("copy-volume"));
        expect(copying.args).toContain(`type=volume,source=${f.template.volume},target=/source,readonly`);
        expect(copying.args).toContain(`type=volume,source=${data},target=/target`);
        await f.engine.run("down", 7);
        const selected = await f.modules.docker.compose(f.worktree, 7, "dev", false, ["ps", "-aq", "database"]);
        const container = await f.modules.docker.inspectResource("container", selected.stdout);
        const environment = f.modules.registry.findEnvironment(f.modules.registry.readRegistry(f.paths), 7);
        await f.modules.teardown.actOnResource(container, "remove", {issue: 7, installationId: environment.runtimeResources.dev.installationId, environment});
        rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${archive},target=/target`, "--entrypoint", "sh", "postgres:18.6", "-ec", "printf 'archive-proof' > /target/proof.txt");
        const labels = {...container.labels};
        const wrong = rawDocker("create", "--name", `${f.project}-database-wrong`, ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
            "--mount", `type=volume,source=${archive},target=/var/lib/postgresql`, "postgres:18.6"); f.containers.add(wrong);
        const before = [volumeProbe(data), volumeProbe(archive)], credentialCalls = f.credentialCalls;
        f.calls.length = 0;
        await expect(f.engine.run("up", 7)).rejects.toThrow(/volume binding mismatch/);
        expect(f.credentialCalls).toBe(credentialCalls);
        expect(f.calls.some(call => call.args.includes("copy-volume"))).toBe(false);
        expect([volumeProbe(data), volumeProbe(archive)]).toEqual(before);
    });
    it("A3 refuses a foreign installation before Compose and preserves its container", async () => {
        const f = await fixture();
        await f.modules.docker.prepareEnvironmentIdentity(f.paths, f.worktree, 7, "dev");
        const labels = {...f.modules.resources.resourceLabels({installationId: "another-installation", issue: 7, kind: "dev", role: "environment", attemptId: "foreign-a"}),
            "com.docker.compose.project": f.project, "com.docker.compose.service": "database"};
        const id = rawDocker("create", "--name", `${f.project}-foreign`, ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]), "postgres:18.6"); f.containers.add(id);
        f.calls.length = 0;
        await expect(f.modules.docker.compose(f.worktree, 7, "dev", false, ["up", "-d"])).rejects.toThrow(/identity|ownership/);
        expect(f.calls.some(call => call.args[0] === "compose" && call.args.includes("up"))).toBe(false);
        const [preserved] = JSON.parse(rawDocker("inspect", id));
        expect(preserved.Id).toBe(id); expect(preserved.Config.Labels).toMatchObject(labels); expect(preserved.State.Running).toBe(false);
    });
});
