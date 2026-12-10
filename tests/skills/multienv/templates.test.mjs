import {execFileSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {expect, it} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {dockerProcess} from "../../fixtures/multienv/docker.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {projectRuntime, git as projectGit} from "../../fixtures/multienv/project-runtime.mjs";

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
