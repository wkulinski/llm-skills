import {beforeAll, describe, expect, it} from "vitest";
import {available, required, reason, fixture, rawDocker} from "../../fixtures/multienv/docker-integration.mjs";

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
});
