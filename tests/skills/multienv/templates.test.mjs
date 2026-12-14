import {execFileSync} from "node:child_process";
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {expect, it, vi} from "vitest";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {dockerProcess} from "../../fixtures/multienv/docker.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {projectRuntime, git as projectGit} from "../../fixtures/multienv/project-runtime.mjs";

it("keeps the expanded template password out of the build log when a seed hook reads volumeAt", async () => {
    const secret = "template-password-log-regression";
    const base = syntheticConfiguration(), definition = {composeFile: "compose.json", migrationPaths: [], seedPaths: []};
    const f = await projectRuntime({features: {templates: true}, hooks: {module: "seed.mjs"},
        templates: {projectName: "test-{key}", imageTag: "test:{commit}-{kind}", kinds: {dev: definition, test: definition}},
        commands: [{id: "seed", operation: "templateSeed", mode: "hook", hook: "seed"}]});
    writeFileSync(path.join(f.root, "compose.json"), JSON.stringify({services: {[base.stack.services.dev.database]: {image: "fixture:database"}}}));
    writeFileSync(path.join(f.root, "seed.mjs"), `export async function seed({volumeAt}) {
        const volume = await volumeAt(${JSON.stringify(base.stack.services.dev.database)}, ${JSON.stringify(base.database.kinds.dev.mountPath)});
        if (!volume) { throw new Error('Missing seed volume'); }
    }`);
    projectGit(f.root, "add", "."); projectGit(f.root, "commit", "-qm", "template fixture");
    const original = f.execute.getMockImplementation();
    let reads = 0;
    f.execute.mockImplementation(async (command, args, options) => {
        if (command !== "docker" || args[0] !== "compose" || !args.includes("-p")) { return original(command, args, options); }
        let stdout = "";
        if (args.includes("config")) {
            reads++;
            const file = args[args.lastIndexOf("-f") + 1];
            stdout = readFileSync(file, "utf8").replaceAll("$" + "{MULTIENV_TEMPLATE_PASSWORD:?missing template password}", secret);
        }
        // Model the production exec logger at the process boundary.
        if (options.log) { appendFileSync(options.log, stdout); }
        return {code: 0, stdout, stderr: ""};
    });
    vi.stubEnv(base.database.kinds.dev.template.passwordEnvironment, secret);
    try {
        await f.engine.run("templateBuild", "HEAD", "dev");
        expect(reads).toBe(2);
        const directory = path.join(f.engine.paths.directory, "template-logs");
        const logs = readdirSync(directory).filter(name => name.endsWith(".log"));
        expect(logs).toHaveLength(1);
        expect(readFileSync(path.join(directory, logs[0]), "utf8")).not.toContain(secret);
    } finally { vi.unstubAllEnvs(); }
}, 30_000);

it.each([false, true])("retains references by the configured worktree alias (unregistered=%s)", async unregistered => {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-template-gc-"));
    const git = (...args) => execFileSync("git", args, {cwd: root, stdio: "pipe"});
    try {
        git("init", "-q");
        git("-c", "user.email=example@example.invalid", "-c", "user.name=Example", "commit", "-qm", "fixture", "--allow-empty");
        const base = syntheticConfiguration();
        const kind = {composeFile: "compose.yaml", migrationPaths: [], seedPaths: []};
        const configuration = syntheticConfiguration({features: {templates: true}, worktreesDirectory: "checkouts",
            names: {...base.names, envAlias: "issue-{issue}"},
            templates: {projectName: "test-{key}", imageTag: "test:{commit}-{kind}", kinds: {dev: kind, test: kind}},
        });
        const fake = dockerProcess(configuration);
        const engine = createEngine(configuration, {managementRoot: root, callerRoot: root, execute: fake.exec});
        const {git: commands, registry, templates, resources, docker} = engine.modules;
        const paths = commands.managementPaths(root);
        mkdirSync(path.join(paths.worktrees, "issue-7"));
        if (unregistered) { mkdirSync(path.join(paths.worktrees, "issue-8")); }
        const owner = await registry.installationId(paths);
        const keys = [0, 1, 2, 3, 4].map(number => String(number).repeat(64));
        await registry.upsertEnvironment(paths, {issue: 7, runtimeMode: "prepared", templates: {dev: keys[0], test: null}});
        for (const [index, key] of keys.entries()) {
            const volume = configuration.templateVolumeName("dev", key);
            const identity = {installationId: owner, kind: "dev", role: "template", templateKey: key, attemptId: `template-${index}`};
            await docker.ensureVolume(volume, resources.resourceLabels(identity));
            const {volume: inspected} = await docker.inspectVolume(volume);
            writeFileSync(path.join(paths.templates, `dev-${key}.json`), JSON.stringify({
                version: 1, key, kind: "dev", volume, commit: "a".repeat(40),
                createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(), generation: resources.completionMarker(inspected).generation,
            }));
        }
        if (unregistered) {
            await expect(templates.collectTemplates(paths)).rejects.toThrow("Unregistered issue worktree");
        } else {
            expect(await templates.collectTemplates(paths)).toEqual([keys[1]]);
        }
        for (const [index, key] of keys.entries()) {
            const retain = unregistered || index !== 1;
            expect(existsSync(path.join(paths.templates, `dev-${key}.json`))).toBe(retain);
            expect((await docker.inspectVolume(configuration.templateVolumeName("dev", key))).status).toBe(retain ? "present" : "absent");
        }
    } finally { rmSync(root, {recursive: true, force: true}); }
});

it("chooses the newest compatible ancestor and excludes sibling, kind, seed and image mismatches", async () => {
    const f = await projectRuntime();
    await f.prepare();
    const base = projectGit(f.root, "rev-parse", "HEAD");
    writeFileSync(path.join(f.root, "next"), "next");
    projectGit(f.root, "add", "next"); projectGit(f.root, "commit", "-qm", "next base");
    const ancestor = projectGit(f.root, "rev-parse", "HEAD");
    writeFileSync(path.join(f.root, "target"), "target");
    projectGit(f.root, "add", "target"); projectGit(f.root, "commit", "-qm", "target");
    const target = {key: "target", commit: projectGit(f.root, "rev-parse", "HEAD"), kind: "dev", image: "database:fixture", seedHash: "seed"};
    writeFileSync(path.join(f.worktree, "sibling"), "sibling");
    projectGit(f.worktree, "add", "sibling"); projectGit(f.worktree, "commit", "-qm", "sibling");
    const matching = {...target, key: "compatible", commit: ancestor, createdAt: "2026-01-02T00:00:00Z"};
    const newer = "2026-01-03T00:00:00Z";
    const candidates = [
        {...matching, key: "older", commit: base, createdAt: "2026-01-01T00:00:00Z"},
        {...matching, key: "sibling", commit: projectGit(f.worktree, "rev-parse", "HEAD"), createdAt: newer},
        {...matching, key: "other-kind", kind: "test", createdAt: newer},
        {...matching, key: "other-image", image: "different:fixture", createdAt: newer},
        {...matching, key: "other-seed", seedHash: "different", createdAt: newer},
        matching,
    ];
    const ancestorOf = (left, right) => f.engine.modules.git.isAncestor(f.root, left, right);
    expect(f.engine.modules.git.chooseBase(target, candidates, ancestorOf)).toEqual(matching);
    expect(f.engine.modules.git.chooseBase(target, candidates.slice(1, -1), ancestorOf)).toBeNull();
});

it("binds the key, attempt and Compose bytes to one read and reuses only a compatible ancestor", async () => {
    const f = await projectRuntime();
    const input = JSON.parse(readFileSync(new URL("../../../.agents/skills/multienv/examples/project/.agents/config/multienv-v2.json", import.meta.url)));
    delete input.hooks;
    input.templates.kinds.dev.seedComposeFile = {source: "adapter", path: "seed.yaml"};
    const config = normalizeConfiguration(input);
    const seed = path.join(f.root, "seed.yaml");
    const a = "services: {}\n", b = "# changed\n" + a;
    writeFileSync(seed, a);
    writeFileSync(path.join(f.root, "compose.yaml"), "services:\n  database:\n    image: postgres:18.6\n");
    writeFileSync(path.join(f.root, "database.env"), "DB_HOST=db\nDB_PORT=5432\nDB_USER=user\nDB_NAME=example\n");
    projectGit(f.root, "add", "compose.yaml", "database.env");
    projectGit(f.root, "commit", "-qm", "base");
    const docker = dockerProcess(config);
    const observed = [];
    const execute = (command, args, options) => {
        if (command !== "docker") { return f.execute(command, args, options); }
        if (args[0] !== "compose") { return docker.exec(command, args, options); }
        observed.push(readFileSync(args[args.indexOf("-f") + 1], "utf8"));
        const stdout = args.includes("--services") ? "database" : readFileSync(args[args.lastIndexOf("-f") + 1], "utf8");
        return {code: 0, stdout, stderr: ""};
    };
    const engine = createEngine(config, {managementRoot: f.root, callerRoot: f.root, execute});
    const {templates} = engine.modules;
    const identity = () => templates.templateIdentity(f.root, "HEAD", "dev");
    vi.stubEnv(input.database.templatePasswordEnvironment, "test-password");
    try {
        const initial = identity();
        const first = await engine.run("templateBuild", "HEAD", "dev", event => {
            if (event.status === "cold") { writeFileSync(seed, b); }
        });
        expect(first).toMatchObject({...initial, version: 1, baseKey: null});
        expect(observed.length).toBeGreaterThanOrEqual(4);
        expect(new Set(observed)).toEqual(new Set([a]));
        expect(templates.readTemplates(engine.paths)).toEqual([first]);
        expect(Object.keys(first).sort()).toEqual([...Object.keys(initial), "generation", "createdAt", "baseKey", "durationMs"].sort());
        observed.length = 0;
        const next = identity();
        expect(next.key).not.toBe(initial.key);
        const second = await engine.run("templateBuild", "HEAD", "dev");
        expect(second).toMatchObject({...next, baseKey: null});
        expect(new Set(observed)).toEqual(new Set([b]));
        mkdirSync(path.join(f.root, "migrations"));
        writeFileSync(path.join(f.root, "migrations/next.sql"), "select 1;");
        projectGit(f.root, "add", "migrations");
        projectGit(f.root, "commit", "-qm", "add migration");
        const third = await engine.run("templateBuild", "HEAD", "dev");
        expect(third.baseKey).toBe(second.key);
        expect(third.seedHash).toBe(second.seedHash);
    } finally { vi.unstubAllEnvs(); }
}, 30_000);
