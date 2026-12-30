import {execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {expect, it} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {dockerProcess} from "../../fixtures/multienv/docker.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {loadProjectConfiguration, normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";

it("keys the selected database image, migration trees and ordered seed paths from the commit", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-template-key-"));
    const git = (...args) => execFileSync("git", args, {cwd: root, stdio: "pipe"});
    const commit = message => {
        git("add", "."); git("-c", "user.email=example@example.invalid", "-c", "user.name=Example", "commit", "-qm", message);
    };
    try {
        git("init", "-q");
        const config = syntheticConfiguration();
        const service = config.stack.services.dev.database;
        writeFileSync(path.join(root, "compose.yaml"), `services:\n  other:\n    image: postgres:17\n  ${service}:\n    image: 'postgres:18.6' # pinned\n`);
        mkdirSync(path.join(root, "migrations"));
        writeFileSync(path.join(root, "migrations", "schema.sql"), "schema");
        writeFileSync(path.join(root, "dev-seed.sql"), "development");
        commit("fixture");
        const definition = {composeFile: "compose.yaml", migrationPaths: ["^migrations$"], seedPaths: [{path: "absent.sql"}]};
        const configuration = syntheticConfiguration({features: {templates: true}, templates: {
            projectName: "test-{key}", imageTag: "test:{commit}-{kind}", kinds: {
                dev: {...definition, seedPaths: [...definition.seedPaths, {path: "dev-seed.sql"}, {path: "optional.sql", optional: true}]},
                test: definition,
            },
        }});
        const fake = dockerProcess(configuration);
        const engine = createEngine(configuration, {managementRoot: root, callerRoot: root, execute: fake.exec});
        const read = kind => engine.modules.templates.templateIdentity(root, "HEAD", kind);
        const dev = read("dev"), test = read("test");
        expect(dev).toMatchObject({image: "postgres:18.6", migrations: [["migrations", expect.stringMatching(/^[a-f0-9]{40}$/)]]});
        expect(dev.key).not.toBe(test.key);
        const {git: commands, registry, resources, docker} = engine.modules;
        const paths = commands.managementPaths(root);
        const installationId = await registry.installationId(paths);
        await docker.ensureVolume(dev.volume, resources.resourceLabels({installationId, attemptId: "published",
            kind: "dev", role: "template", templateKey: dev.key}));
        const {volume} = await docker.inspectVolume(dev.volume);
        const publication = {...dev, createdAt: volume.createdAt, generation: resources.completionMarker(volume).generation};
        writeFileSync(path.join(paths.templates, `dev-${dev.key}.json`), JSON.stringify(publication));
        writeFileSync(path.join(root, ".git/info/exclude"), ".worktree/\n");
        writeFileSync(path.join(root, "unrelated"), "noise"); commit("unrelated");
        expect(read("dev")).toMatchObject({key: dev.key, volume: dev.volume});
        expect(await engine.run("templateBuild", "HEAD", "dev")).toEqual(publication);
        writeFileSync(path.join(root, "dev-seed.sql"), "changed"); commit("new DEV data");
        expect(read("dev").key).not.toBe(dev.key);
        expect(read("test").key).toBe(test.key);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

it("uses one v2 migration directory declaration and ordered common seeds for historical trees", () => {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-v2-trees-"));
    const git = (...args) => execFileSync("git", args, {cwd: root, encoding: "utf8", stdio: "pipe"}).trim();
    const commit = () => { git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); };
    try {
        git("init", "-q");
        mkdirSync(path.join(root, "migrations"));
        mkdirSync(path.join(root, "src/Example/Infrastructure/Doctrine/Migration"), {recursive: true});
        writeFileSync(path.join(root, "migrations/schema.sql"), "first");
        writeFileSync(path.join(root, "src/Example/Infrastructure/Doctrine/Migration/second.sql"), "second");
        writeFileSync(path.join(root, "common.sql"), "common");
        writeFileSync(path.join(root, "database.env"), "HOST=db\nPORT=5432\nROLE=example\nDATABASE=example\n");
        writeFileSync(path.join(root, "compose.json"), JSON.stringify({services: {db: {image: "postgres:18.6"}}}));
        const first = commit();
        const config = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"},
            stack: {services: {database: "db", application: "app"}},
            database: {expectedEnvironmentFiles: {dev: "database.env", test: "database.env"},
                fields: {host: "HOST", port: "PORT", role: "ROLE", database: "DATABASE"}, passwordEnvironment: "PASSWORD", templatePasswordEnvironment: "TEMPLATE_PASSWORD"},
            migrationDirectories: ["migrations", "src/*/Infrastructure/Doctrine/Migration"],
            templates: {seedInputs: {common: ["common.sql"], dev: [{path: "dev.sql", optional: true}]},
                kinds: {dev: {imageComposeFile: "compose.json"}, test: {imageComposeFile: "compose.json"}}},
        });
        const {modules} = createEngine(config, {managementRoot: root, callerRoot: root});
        const read = (ref, kind) => modules.templates.templateIdentity(root, ref, kind);
        const before = {dev: read(first, "dev"), test: read(first, "test")};
        expect(before.dev.migrations.map(([directory]) => directory)).toEqual(["migrations", "src/Example/Infrastructure/Doctrine/Migration"]);
        expect(config.naming.migrationChanges("M\tsrc/Example/Infrastructure/Doctrine/Migration/second.sql").changed).toBe(true);
        expect(config.naming.migrationChanges("A\tmigrations/new.sql").changed).toBe(false);
        expect(config.naming.migrationChanges("M\tmigrations-other/schema.sql").changed).toBe(false);
        writeFileSync(path.join(root, "dev.sql"), "optional development seed");
        const second = commit();
        expect(read(second, "dev").key).not.toBe(before.dev.key);
        expect(read(second, "test").key).toBe(before.test.key);
        writeFileSync(path.join(root, "database.env"), "HOST=db\nPORT=5432\nROLE=example\nDATABASE=changed\n");
        const renamed = read(commit(), "test");
        expect(renamed.key).not.toBe(before.test.key);
        writeFileSync(path.join(root, "database.env"), "HOST=db\nPORT=5432\nROLE=other\nDATABASE=changed\n");
        const newRole = read(commit(), "test");
        expect(newRole.key).not.toBe(renamed.key);
        expect(modules.git.chooseBase(newRole, [renamed, before.test], () => true)).toBeNull();
        writeFileSync(path.join(root, "compose.json"), JSON.stringify({services: {db: {image: "postgres:19"}}}));
        expect(read(first, "dev")).toEqual(before.dev);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

it("shares exact adapter bytes across checkouts but excludes different and historical seeds from reuse", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "multienv-adapter-"));
    const root = path.join(directory, "first"), other = path.join(directory, "second");
    const git = (...args) => execFileSync("git", args, {cwd: directory, stdio: "pipe"});
    const declaration = JSON.parse(readFileSync(new URL("../../../.agents/skills/multienv/examples/project/.agents/config/multienv-v2.json", import.meta.url)));
    const modules = (checkout, file) => {
        const input = structuredClone(declaration);
        if (file) {
            input.templates.kinds.dev.seedComposeFile = {source: "adapter", path: file};
            input.templates.kinds.test.seedComposeFile = {source: "adapter", path: "test.yaml"};
        }
        return createEngine(normalizeConfiguration(input), {managementRoot: checkout, callerRoot: checkout}).modules;
    };
    try {
        git("init", "-q", root);
        writeFileSync(path.join(root, "compose.yaml"), "services:\n  database:\n    image: postgres:18.6\n");
        writeFileSync(path.join(root, "database.env"), "DB_HOST=db\nDB_PORT=5432\nDB_USER=user\nDB_NAME=example\n");
        git("-C", root, "add", ".");
        git("-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
        git("clone", "-q", root, other);
        const yaml = "services: {}\n";
        writeFileSync(path.join(root, "dev.yaml"), yaml);
        writeFileSync(path.join(other, "another.yaml"), yaml);
        for (const checkout of [root, other]) { writeFileSync(path.join(checkout, "test.yaml"), yaml); }
        const {templates, git: {chooseBase}} = modules(root, "dev.yaml");
        const read = kind => templates.templateIdentity(root, "HEAD", kind);
        const a = read("dev"), test = read("test");
        expect(modules(other, "another.yaml").templates.templateIdentity(other, "HEAD", "dev")).toEqual(a);
        const adapter = path.join(root, "adapter");
        git("-C", root, "worktree", "add", "--detach", "-q", adapter);
        mkdirSync(path.join(adapter, ".agents/config"), {recursive: true});
        delete declaration.hooks;
        for (const kind of ["test", "dev"]) {
            declaration.templates.kinds[kind].seedComposeFile = {source: "adapter", path: kind + ".yaml"};
        }
        writeFileSync(path.join(adapter, ".agents/config/multienv.json"), JSON.stringify(declaration));
        writeFileSync(path.join(adapter, "test.yaml"), yaml);
        const selected = await loadProjectConfiguration(void 0, {managementRoot: root, adapterRoot: adapter});
        const engine = createEngine(selected, {managementRoot: root, callerRoot: root});
        const key = kind => engine.modules.templates.templateIdentity(root, "HEAD", kind);
        expect(key("test")).toEqual(test);
        expect(() => key("dev")).toThrow(/adapter seed/);
        writeFileSync(path.join(adapter, "test.yaml"), yaml + "# selected");
        expect(key("test").key).not.toBe(test.key);
        const legacy = modules(root).templates.templateIdentity(root, "HEAD", "dev");
        writeFileSync(path.join(root, "dev.yaml"), "services: {}\r\n");
        const b = read("dev");
        expect(b.seedHash).not.toBe(a.seedHash);
        expect(b.key).not.toBe(a.key);
        expect(b.key).not.toBe(legacy.key);
        expect(read("test")).toEqual(test);
        expect(chooseBase(b, [a, legacy], () => true)).toBeNull();
    } finally { rmSync(directory, {recursive: true, force: true}); }
});
