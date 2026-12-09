import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {execFileSync, spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {loadConfiguration, normalizeConfiguration, validateConfiguration, branchSlug, INDEX_STORAGE_VERSION} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {collecta} from "../../fixtures/multienv/collecta-config.mjs";
import {syntheticAdapter} from "../../fixtures/multienv/adapter.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TEMPLATE = new URL("../../../.agents/skills/multienv/templates/multienv.dist.json", import.meta.url);
const CLI = path.join(ROOT, ".agents/skills/multienv/scripts/cli.mjs");
const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));
const raw = () => JSON.parse(readFileSync(TEMPLATE, "utf8"));
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
function repo(origin) {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-config-")); roots.push(root);
    if (origin) {
        git(root, "clone", "-q", origin, ".");
        return root;
    }
    git(root, "init", "-q", "--initial-branch=main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture", "--allow-empty");
    return root;
}
function cli(root, args) { return spawnSync(process.execPath, [CLI, ...args], {cwd: root, encoding: "utf8"}); }
function save(root, config) {
    mkdirSync(path.join(root, ".agents"), {recursive: true});
    writeFileSync(path.join(root, ".agents/multienv.json"), JSON.stringify(config));
}

describe("multienv configuration v1", () => {
    it.each([
        [data => { data.unexpected = true; }, "$.unexpected"],
        [data => { delete data.git.baseRef; }, "$.git.baseRef"],
        [data => { data.indexStorageVersion = 9; }, "$.indexStorageVersion"],
        [data => { data.ports.offsets.testDb = 0; }, "$.ports.offsets.testDb"],
        [data => { data.ports.offsets.testDb = data.ports.issueStep; }, "$.ports.offsets.testDb"],
        [data => { data.worktreesDirectory = "../external"; }, "$.worktreesDirectory"],
        [data => { data.names.projectName = "example-{kind}"; }, "$.names.projectName"],
        [data => { data.names.tailnetAddress = "https://{unknown}:{port.http}"; }, "$.names.tailnetAddress"],
        [data => { data.names.tailnetAddress = "https://localhost:{port.http}"; }, "$.names.tailnetAddress"],
        [data => { data.ports.offsets._comment = "Named ports"; data.names.tailnetAddress = "https://{nodeName}:{port._comment}"; }, "$.names.tailnetAddress"],
        [data => { data.git.branchName = "issue/{issue}{slug}"; }, "$.git.branchName"],
        [data => { data.git.branchPrefix = "task/"; }, "$.git.branchPrefix"],
        [data => { data.names.envAlias = "../i{issue}"; }, "$.names.envAlias"],
    ])("returns field errors before CLI can create state", (mutate, field) => {
        const root = repo(), data = raw(); mutate(data); save(root, data);
        const result = validateConfiguration(data);
        expect(result).toMatchObject({valid: false, configuration: null});
        expect(result.errors.some(error => error.path === field)).toBe(true);
        const run = cli(root, ["--management-root", root, "--adapter", "does-not-exist.mjs", "prepare", "7"]);
        expect(run.status).toBe(1); expect(run.stderr).toContain(field);
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it("represents Collecta database, template identity inputs, edge and installer evidence without dropping declarations", () => {
        const data = collecta(), config = normalizeConfiguration(data);
        expect(config.database.kinds.dev).toEqual(data.database.kinds.dev);
        expect(config.templates.kinds).toEqual(data.templates.kinds);
        expect(config.templates.kinds.dev.seedPaths.at(-1)).toEqual({path: "src/Core/UI/Command/UserMegaRoleCliCommand.php", optional: true});
        expect(config.commands.map(command => command.id)).toEqual(["composer", "yarn", "assets"]);
        expect(config.commands[2].evidence.inputs[0].include).toContain("*.ts");
        expect(config.stack.composeFiles.dev.local).toContain(".worktree/config/skills-installation.yaml");
        expect(config.edge).toEqual(data.edge);
        expect(config.indexStorageVersion).toBe(2); expect(INDEX_STORAGE_VERSION).toBe(2);
    });

    it.each([
        [data => { delete data.database; }, "$.database"],
        [data => { data.database.kinds.test.mountPath = "../data"; }, "$.database.kinds.test.mountPath"],
        [data => { data.database.kinds.dev.volumeKey = "other"; }, "$.database.kinds.dev.volumeKey"],
        [data => { delete data.edge; }, "$.edge"],
        [data => { delete data.edge.webPort; }, "$.edge.webPort"],
        [data => { delete data.templates.projectName; }, "$.templates.projectName"],
        [data => { delete data.templates.imageTag; }, "$.templates.imageTag"],
        [data => { data.commands[0].evidence.unknown = true; }, "$.commands[0].evidence.unknown"],
        [data => { delete data.hooks; }, "$.commands[0].evidence.qualificationHook"],
    ])("rejects incomplete enabled-stack and evidence declarations", (mutate, field) => {
        const root = repo(), data = collecta(); mutate(data); save(root, data);
        const result = cli(root, ["--management-root", root, "--adapter", "missing.mjs", "prepare", "7"]);
        expect(result.status).toBe(1); expect(result.stderr).toContain(field);
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
    });

    it.each([1, 7, 4552])("renders reference Collecta names, branches and every port for issue %i", issue => {
        const config = normalizeConfiguration(collecta()), naming = config.naming;
        expect(naming.envAlias(issue)).toBe(`i${issue}`);
        expect(naming.projectBase(issue)).toBe(`collecta-i${issue}`);
        for (const kind of ["dev", "test"]) { expect(config.projectName(issue, kind)).toBe(`collecta-i${issue}-${kind}`); }
        expect(config.templateVolumeName("test", "key123")).toBe("collecta-tpl-test-key123");
        expect(config.branchName(issue, "Zażółć gęślą jaźń!")).toBe(`issue/${issue}-zazolc-gesla-jazn`);
        expect(naming.ports(issue)).toEqual(Object.fromEntries(["http", "db", "testDb", "sftp", "redis", "s3", "filer"].map((name, offset) => [name, 20000 + issue * 10 + offset])));
        expect(naming.localAddress(issue)).toBe(`http://localhost:${20000 + issue * 10}`);
        expect(naming.tailnetAddress("example-node", issue)).toBe(`https://example-node:${20000 + issue * 10}`);
        expect(() => naming.tailnetAddress("", issue)).toThrow("node name");
        expect(branchSlug("___")).toBe("issue");
    });

    it("retains the issue boundary while rejecting the first overflowing full port map before effects", async () => {
        const data = collecta(); data.features = raw().features;
        const config = normalizeConfiguration(data), root = repo();
        expect(config.ports(4552).filer).toBe(65526);
        expect(config.naming.envAlias(4553)).toBe("i4553");
        expect(config.branchName(4553, "Example")).toBe("issue/4553-example");
        expect(() => config.ports(4553)).toThrow("65536");
        expect(() => config.assertIssue(4554)).toThrow("4553");
        const adapter = syntheticAdapter(), effect = vi.fn();
        const engine = createEngine(adapter, {managementRoot: root, callerRoot: root, configuration: config, execute: effect});
        await expect(engine.run("prepare", 4553)).rejects.toThrow("65536");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false); expect(effect).not.toHaveBeenCalled();
    });

    it("init-config writes exactly the neutral template and refuses an existing file without effects", () => {
        const root = repo();
        let result = cli(root, ["init-config"]);
        expect(result.status, result.stderr).toBe(0);
        const file = path.join(root, ".agents/multienv.json"), bytes = readFileSync(file, "utf8");
        expect(bytes).toBe(readFileSync(TEMPLATE, "utf8"));
        expect(loadConfiguration(file).namespace).toBe("example");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
        result = cli(root, ["init-config"]);
        expect(result.status).toBe(1); expect(readFileSync(file, "utf8")).toBe(bytes);
        result = cli(root, ["init-config", "--config", "config/custom.json"]);
        expect(result.status, result.stderr).toBe(0); expect(readFileSync(path.join(root, "config/custom.json"), "utf8")).toBe(bytes);
    });

    it("rejects missing or unnormalized configuration and never consults adapter naming or capabilities", () => {
        const root = repo(), adapter = syntheticAdapter();
        expect(Object.hasOwn(adapter, "configuration")).toBe(false); expect(Object.hasOwn(adapter, "capabilities")).toBe(false);
        expect(() => createEngine(adapter, {managementRoot: root, callerRoot: root})).toThrow("normalized configuration");
        expect(() => createEngine(adapter, {managementRoot: root, callerRoot: root, configuration: raw()})).toThrow("normalized configuration");
        expect(existsSync(path.join(root, ".worktree"))).toBe(false);
        const config = normalizeConfiguration(raw());
        const engine = createEngine({...adapter, configuration: {}, capabilities: {test: true}}, {managementRoot: root, callerRoot: root, configuration: config});
        expect(engine.configuration).toBe(config);
        expect(engine.modules.adapter.adapter.capabilities.test).toBe(false);
        expect(() => { config.namespace = "other"; }).toThrow();
    });

    it("uses the configured alias for first prepare, index lease, and inverse directory discovery", async () => {
        const root = repo(), remote = repo(), data = raw(); data.names.envAlias = "issue-{issue}";
        git(root, "remote", "add", "origin", remote);
        const config = normalizeConfiguration(data), engine = createEngine(syntheticAdapter(), {managementRoot: root, callerRoot: root, configuration: config});
        await engine.run("prepare", 7, {branch: "issue/7-original"});
        const directory = path.join(root, ".worktree/issue-7");
        expect(engine.modules.lifecycle.worktreePath(engine.paths, 7)).toBe(directory);
        expect(existsSync(path.join(directory, ".git"))).toBe(true);
        expect(engine.modules.registry.indexLock(engine.paths, 7)).toBe(path.join(directory, "var/agent/locks/codebase-memory.lock"));
        mkdirSync(path.join(root, ".worktree/i70")); mkdirSync(path.join(root, ".worktree/issue-0"));
        expect(engine.modules.registry.worktreeIssueNames(engine.paths)).toEqual([7]);
        const existing = createEngine(syntheticAdapter(), {managementRoot: root, callerRoot: directory, configuration: config});
        expect((await existing.run("resolve", 7)).payload.worktree).toBe(directory);
    });

    it.each(["local", "origin"])("reuses %s branch for task/{issue}/{slug} after its title changed and excludes issue 70", async location => {
        const remote = repo(), root = repo(remote), data = raw();
        data.git.branchPrefix = "task/"; data.git.branchName = "task/{issue}/{slug}";
        const tip = git(root, "rev-parse", "HEAD");
        if (location === "local") { git(root, "branch", "task/7/original"); }
        else { git(remote, "update-ref", "refs/heads/task/7/original", git(remote, "rev-parse", "HEAD")); }
        git(root, "branch", "task/70/original");
        const config = normalizeConfiguration(data), adapter = syntheticAdapter();
        const engine = createEngine(adapter, {managementRoot: root, callerRoot: root, configuration: config});
        await engine.modules.git.fetchSnapshot(root);
        expect(config.branchName(7, "Changed title")).toBe("task/7/changed-title");
        expect(engine.modules.git.issueBranches(root, 7)).toEqual([{name: "task/7/original", local: location === "local", remote: location === "origin"}]);
        expect(engine.modules.git.issueCommit(root, 7)).toMatch(/^[a-f0-9]{40}$/);
        const prepared = await engine.run("prepare", 7);
        expect(prepared.git_update.continued).toBe(true);
        const branch = git(path.join(root, ".worktree/i7"), "branch", "--show-current");
        expect(branch).toBe("task/7/original");
        expect(git(root, "rev-parse", "task/70/original")).toBe(tip);
    });

    it("treats literal pattern punctuation exactly when recognizing branches", () => {
        const data = raw(); data.git.branchPrefix = "task+v1/"; data.git.branchName = "task+v1/{issue}/{slug}";
        const config = normalizeConfiguration(data);
        expect(config.matchesBranch("task+v1/7/original", 7)).toBe(true);
        expect(config.matchesBranch("taskv1/7/original", 7)).toBe(false);
        expect(config.matchesBranch("task+v1/70/original", 7)).toBe(false);
    });

    it("recognizes only the configured template project, its attempt suffix or exact image tag", () => {
        const config = normalizeConfiguration(collecta()), identity = {key: "abc123", commit: "f".repeat(40), kind: "dev"};
        const values = [`collecta-tpl-${identity.key}`, `collecta-tpl-${identity.key}-attempt`, `collecta-tpl-app:${identity.commit}-dev`, "collecta-tpl-other", `collecta-tpl-dev-${identity.key}`, `collecta-tpl-${identity.key}suffix`, `collecta-tpl-app:${identity.commit}-test`];
        expect(values.map(value => config.targetsTemplateProcess(value, identity))).toEqual([true, true, true, false, false, false, false]);
    });

    it("renders the declared environment file and migration-change policy without Collecta code in the engine", () => {
        const naming = normalizeConfiguration(collecta()).naming;
        const [file] = naming.environmentFile({issue: 7, edgeEnabled: true, appImage: "app:dev", appImageTest: "app:test", defaultUri: "https://node:20070", title: "A'B\nC", runtimeMode: "test"});
        expect(file.path).toBe(".env.worktree.local");
        expect(file.content).toContain("ENV_ISSUE_TITLE='A\\'B C'\nENV_ALIAS=i7\n");
        expect(file.content).toContain("FILER_PORT=20076\nAPP_IMAGE=app:dev\nAPP_IMAGE_TEST=app:test\n");
        expect(naming.migrationChanges("A\tmigrations/new.php\nM\tsrc/Core/Infrastructure/Doctrine/Migration/old.php")).toEqual({changed: true, files: ["src/Core/Infrastructure/Doctrine/Migration/old.php"]});
    });
});
