import {execFile} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {promisify} from "node:util";
import {beforeAll, describe, expect, it} from "vitest";
import {available, required, reason, fixture, git, rawDocker} from "../../fixtures/multienv/docker-integration.mjs";
import {installMultienv, SKILL} from "../../fixtures/multienv/selective-install.mjs";

function volumeProbe(name) {
    return rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${name},target=/target,readonly`,
        "--entrypoint", "sh", "postgres:18.6", "-ec", "cat /target/proof.txt");
}

describe.skipIf(!available && !required)(`engine Docker integration${reason}`, {timeout: 180_000}, () => {
    beforeAll(() => { if (!available) { throw new Error(`MULTIENV_REQUIRE_DOCKER=1${reason}`); } });
    it("A1/A4/A5 starts the declared database, copies the published template on first up and preserves both volumes on a wrong existing mount", async () => {
        const f = await fixture({templates: true}); const template = await f.engine.run("templateBuild", "HEAD", "dev");
        f.modules.registry.writeConfig(f.paths, {tailscaleEnabled: false, memoryWarnMb: Number.MAX_SAFE_INTEGER});
        const result = await f.engine.run("up", 7);
        expect(await f.modules.docker.containerRunning(f.project, "database")).toBe(true);
        expect(result.warnings).toContainEqual(expect.stringContaining("Running environments: issue-7."));
        const row = await f.modules.docker.compose(f.worktree, 7, "dev", false, ["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", "select value from proof"]);
        expect(row.stdout).toBe("copied-row");
        const data = `${f.project}_pg_store`, archive = `${f.project}_archive_store`;
        const dataLabels = await f.modules.docker.volumeLabels(data), archiveLabels = await f.modules.docker.volumeLabels(archive);
        expect(dataLabels[`${f.configuration.labelPrefix}role`]).toBe("database-copy"); expect(archiveLabels[`${f.configuration.labelPrefix}role`]).toBe("environment");
        const copying = f.calls.find(call => call.args.includes("copy-volume"));
        expect(copying.args).toContain(`type=volume,source=${template.volume},target=/source,readonly`);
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
        const before = [volumeProbe(data), volumeProbe(archive)];
        f.calls.length = 0;
        await expect(f.engine.run("up", 7)).rejects.toThrow(/volume binding mismatch/);
        expect(f.calls.some(call => call.args.includes("postgresql-client"))).toBe(false);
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

    it("WP8 dispatches templates and admits TEST through the selectively installed wrapper", async () => {
        const f = await fixture({templates: true, test: true});
        const installed = installMultienv(() => mkdtempSync(path.join(f.root, ".git/install-")));
        const cli = path.join(installed, SKILL, "scripts/cli.mjs");
        const bin = path.join(f.root, ".git", "fixture-bin");
        mkdirSync(bin);
        writeFileSync(path.join(bin, "gh"), `#!/bin/sh
case "$1:$2:$5" in
    issue:view:title) echo '{"title":"Fixture"}';;
    issue:view:state) echo '{"state":"OPEN"}';;
    issue:view:assignees) echo '{"assignees":[{"login":"fixture-user"}]}';;
    pr:list:*) echo '[]';;
    api:user:*) echo 'fixture-user';;
    *) exit 1;;
esac
`, {mode: 0o755});
        const env = {...process.env, PATH: `${bin}:${process.env.PATH}`};
        const options = ["--config", path.join(f.root, ".git/multienv-fixture.json")];
        const invoke = async (cwd, ...args) => {
            try {
                const output = await promisify(execFile)(process.execPath, [cli, ...options, ...args], {cwd, env, timeout: 120_000});
                return {...output, status: 0};
            } catch (error) {
                if (!Number.isInteger(error.code)) { throw error; }
                return {status: error.code, stderr: error.stderr};
            }
        };
        const ok = async (cwd, ...args) => {
            const result = await invoke(cwd, ...args);
            expect(result.status, result.stderr).toBe(0);
            return result.stdout;
        };
        const trace = [];
        const proxyTest = async ({dryRun = false} = {}) => {
            trace.length = 0;
            let start;
            if (!dryRun) {
                trace.push("test-start");
                start = await invoke(f.worktree, "test-start", "7", "--if-needed", "--on-demand");
                if (start.status) { return start; }
            }
            trace.push("guard-runtime");
            const guard = await invoke(f.worktree, "guard-runtime", "test");
            if (guard.status) { return guard; }
            trace.push("enter");
            return start ?? guard;
        };
        const registry = f.modules.registry.registryPath(f.paths);
        const prepared = readFileSync(registry, "utf8");
        expect((await proxyTest()).stderr).toContain("explicitly before using TEST on demand");
        expect(trace).toEqual(["test-start"]);
        expect(readFileSync(registry, "utf8")).toBe(prepared);

        const build = await ok(f.worktree, "template", "build", "7");
        const events = build.slice(0, build.indexOf("\n{\n")).trim().split("\n").filter(Boolean);
        for (const event of events) { expect(JSON.parse(event)).toHaveProperty("kind"); }
        const publication = JSON.parse(build.slice(build.indexOf("\n{\n") + 1));
        expect(publication.commit).toBe(git(f.root, "rev-parse", "origin/main"));
        expect(publication.templates.map(item => item.kind)).toEqual(["dev", "test"]);
        const catalog = JSON.parse(await ok(f.worktree, "template", "ls"));
        expect(catalog.map(item => item.key).sort()).toEqual(publication.templates.map(item => item.key).sort());

        await ok(f.root, "up", "7");
        expect(await ok(f.worktree, "guard-runtime", "dev")).toBe("");
        expect((await proxyTest({dryRun: true})).status).toBe(2);
        expect(trace).toEqual(["guard-runtime"]);
        const project = f.configuration.projectName(7, "test");
        const containers = () => rawDocker("ps", "-aq", "--no-trunc", "--filter", `label=com.docker.compose.project=${project}`);
        expect(containers()).toBe("");
        const first = await proxyTest();
        expect(first.status, first.stderr).toBe(0);
        expect(JSON.parse(first.stdout)).toMatchObject({status: "running", initialization: {test: {status: "ready"}}});
        expect(trace).toEqual(["test-start", "guard-runtime", "enter"]);
        const started = containers();
        expect(started).not.toBe("");
        const ready = readFileSync(registry, "utf8");
        const second = await proxyTest();
        expect(second.status, second.stderr).toBe(0);
        expect(JSON.parse(second.stdout)).toEqual({issue: 7, status: "running", reused: true});
        expect(containers()).toBe(started);
        expect(readFileSync(registry, "utf8")).toBe(ready);
        expect(trace).toEqual(["test-start", "guard-runtime", "enter"]);

        await f.modules.registry.checkpointIntent(f.paths, 7, "removal", {stage: "intent"});
        const removal = readFileSync(registry, "utf8");
        expect((await proxyTest()).stderr).toContain("unfinished removal");
        expect(trace).toEqual(["test-start"]);
        expect(readFileSync(registry, "utf8")).toBe(removal);

        const dev = catalog.find(item => item.kind === "dev"), stale = [];
        for (const day of [1, 2, 3]) {
            const key = f.modules.git.digest([dev.key, day]);
            stale.push(key);
            writeFileSync(path.join(f.paths.templates, `dev-${key}.json`), JSON.stringify({...dev, key,
                volume: f.configuration.templateVolumeName("dev", key), createdAt: `2000-01-0${day}T00:00:00.000Z`}));
        }
        const issueVolume = `${project}_pg_store`;
        const prior = rawDocker("volume", "inspect", issueVolume);
        expect(JSON.parse(await ok(f.worktree, "template", "gc"))).toEqual({removed: [stale[0]]});
        expect(rawDocker("volume", "inspect", issueVolume)).toBe(prior);
        expect(readFileSync(registry, "utf8")).toBe(removal);
    });
});
