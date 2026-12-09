import {execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {expect, it} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {dockerProcess} from "../../fixtures/multienv/docker.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {syntheticAdapter} from "../../fixtures/multienv/adapter.mjs";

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
        const engine = createEngine(syntheticAdapter(), {configuration, managementRoot: root, callerRoot: root, execute: fake.exec});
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
