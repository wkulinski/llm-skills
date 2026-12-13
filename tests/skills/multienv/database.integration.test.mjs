import {appendFileSync, readdirSync, writeFileSync} from "node:fs";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {beforeAll, describe, expect, it, vi} from "vitest";
import {available, required, reason, slowDockerTest, fixture, git, rawDocker, v2Fixture} from "../../fixtures/multienv/docker-integration.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";

const image = "postgres:18.6";
const applicationPassword = "local-example-password";
const templatePassword = "template-fixture-password";
const database = f => `${f.project}_pg_store`;
const state = f => f.modules.database.databaseState(f.paths, 7, "dev");
const ownedDatabase = f => f.modules.docker.compose(f.worktree, 7, "dev", false, ["ps", "-aq", "database"]);

function probe(f, host, password) {
    return spawnSync("docker", ["run", "--rm", "-i", "--network", `${f.project}_default`, "--entrypoint", "sh",
        image, "-ec", 'IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -w -h "$1" -U example -d example -Atc "select 1"', "probe", host],
    {input: `${password}\n`, encoding: "utf8"});
}

describe.skipIf(!available && !required)(`engine database integration${reason}`, {timeout: 300_000}, () => {
    beforeAll(() => { if (!available) { throw new Error(`MULTIENV_REQUIRE_DOCKER=1${reason}`); } });

    slowDockerTest("WP4 compares the application against committed v2 expectations and preserves data on mismatch", async () => {
        const f = await v2Fixture(), engine = f.v2Engine;
        const composeFile = path.join(f.worktree, "compose.yaml"), original = f.v2Compose;
        await engine.run("up", 7);
        const generation = engine.modules.database.databaseState(f.paths, 7, "dev").generation;
        const query = sql => engine.modules.docker.compose(f.worktree, 7, "dev", false,
            ["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", sql]);
        await query("CREATE TABLE retained (value text); INSERT INTO retained VALUES ('keep')");
        // A working file is not the independent expectation: only Git HEAD is approved.
        writeFileSync(path.join(f.worktree, "expected.env"), "DB_HOST=foreign\n");
        await engine.run("up", 7);
        writeFileSync(composeFile, original.replace("DB_HOST: database", "DB_HOST: foreign"));
        await expect(engine.run("up", 7)).rejects.toThrow("committed expectations");
        expect(engine.modules.database.databaseState(f.paths, 7, "dev").generation).toEqual(generation);
        expect((await query("SELECT value FROM retained")).stdout).toBe("keep");
    });

    slowDockerTest("A1 resumes an interrupted copy without discarding the completed generation", async () => {
        let interrupt = true;
        let imageMissing = true;
        const f = await fixture({templates: true, execute: async (command, args, options) => {
            if (imageMissing && command === "docker" && args[0] === "image" && args[1] === "inspect" && args[2] === image) {
                imageMissing = false;
                return {code: 1, stdout: "", stderr: "No such image"};
            }
            if (interrupt && args[0] === "run" && args.includes("copy-volume")) { throw new Error("interrupted copy"); }
            return exec(command, args, options);
        }});
        await expect(f.engine.run("up", 7)).rejects.toThrow("interrupted copy");
        expect(f.calls).toContainEqual(expect.objectContaining({command: "docker", args: ["pull", image]}));
        const partial = state(f);
        expect(partial.stage).toBe("copying");
        expect((await f.modules.docker.inspectVolume(database(f))).volume).toEqual(partial.generation);
        interrupt = false;
        const retry = f.newEngine();
        const checkpoint = retry.modules.registry.checkpointDatabase;
        retry.modules.registry.checkpointDatabase = (...args) => {
            if (args[3]?.stage === "credentials-pending") { throw new Error("lost copy checkpoint"); }
            return checkpoint(...args);
        };
        await expect(retry.run("up", 7)).rejects.toThrow("lost copy checkpoint");
        const marked = state(f);
        expect(marked.stage).toBe("copying");
        expect(marked.generation).toBeDefined();
        await f.newEngine().run("up", 7);
        expect(state(f)).toMatchObject({stage: "ready", generation: marked.generation});
        const query = await f.modules.docker.compose(f.worktree, 7, "dev", false,
            ["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", "select value from proof"]);
        expect(query.stdout).toBe("copied-row");
    });

    slowDockerTest("A2/A6 verifies TCP passwords even when the local socket trusts the role", async () => {
        const f = await fixture({templates: true});
        await f.engine.run("up", 7);
        const id = (await ownedDatabase(f)).stdout;
        expect(rawDocker("exec", id, "psql", "-U", "example", "-d", "example", "-Atc", "select 1")).toBe("1");
        expect(probe(f, "database", applicationPassword).stdout.trim()).toBe("1");
        expect(probe(f, "database", templatePassword).status).not.toBe(0);
        const before = state(f).generation;
        rawDocker("exec", id, "psql", "-U", "example", "-d", "example", "-c", "ALTER ROLE example PASSWORD 'unrelated-fixture-password'");
        const {lock, registry, database: credentials} = f.modules;
        const recheck = lock.withLock(registry.issueLock(f.paths, 7), "exclusive",
            () => credentials.ensureDatabaseCredentials(f.paths, f.worktree, 7, "dev", false, image));
        await expect(recheck).rejects.toThrow(/both application and template credentials/);
        expect((await f.modules.docker.inspectVolume(database(f))).volume).toEqual(before);
        expect(state(f).stage).toBe("credentials-pending");
    });

    slowDockerTest.each([applicationPassword, templatePassword])("A2 rejects a reachable foreign database before authenticating (%s)", async password => {
        let foreign;
        const f = await fixture({templates: true, host: "foreign-database", execute: async (command, args, options) => {
            if (args.includes("postgresql-client") && !foreign) {
                foreign = rawDocker("run", "-d", "--network", `${f.project}_default`, "--network-alias", "foreign-database",
                    "-e", "POSTGRES_USER=example", "-e", "POSTGRES_DB=example", "-e", `POSTGRES_PASSWORD=${password}`, image);
                f.containers.add(foreign);
                for (let count = 0; count < 30; count++) {
                    if (probe(f, "foreign-database", password).status === 0) { break; }
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
                expect(probe(f, "foreign-database", password).status).toBe(0);
            }
            return exec(command, args, options);
        }});
        await expect(f.engine.run("up", 7)).rejects.toThrow(/host does not resolve uniquely/);
        expect(probe(f, "foreign-database", password).stdout.trim()).toBe("1");
        expect(state(f)?.stage).toBe("credentials-pending");
    });

    it("A2 preserves the volume when the confirmed PostgreSQL endpoint has no TCP listener on the configured port", async () => {
        const f = await fixture({port: 55432});
        await expect(f.engine.run("up", 7)).rejects.toThrow(/did not accept TCP/);
        expect(state(f)).toMatchObject({stage: "credentials-pending", origin: "empty"});
        expect((await f.modules.docker.inspectVolume(database(f))).volume).toEqual(state(f).generation);
        expect(probe(f, "database", applicationPassword).stdout.trim()).toBe("1");
    });

    it("A6 refuses a volume without issue/project ownership before starting a client", async () => {
        const f = await fixture();
        await f.modules.docker.ensureVolume(database(f), {});
        const before = (await f.modules.docker.inspectVolume(database(f))).volume;
        await expect(f.engine.run("up", 7)).rejects.toThrow(/not owned by issue|Unconfirmed ownership|Cannot verify ownership/);
        expect(f.calls.some(call => call.args.includes("postgresql-client"))).toBe(false);
        expect((await f.modules.docker.inspectVolume(database(f))).volume).toEqual(before);
    });

    slowDockerTest("A6 recovers a legacy volume with a confirmed copy and refuses an empty volume", async () => {
        const f = await fixture({templates: true});
        const template = await f.engine.run("templateBuild", "HEAD", "dev");
        const labels = {[`${f.configuration.labelPrefix}issue`]: "7", "com.docker.compose.project": f.project, "com.docker.compose.volume": "pg_store"};
        await f.modules.docker.ensureVolume(database(f), labels);
        rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${template.volume},target=/source,readonly`,
            "--mount", `type=volume,source=${database(f)},target=/target`, "--entrypoint", "sh", image, "-ec",
            "cp -a /source/. /target/; chown --reference=/source /target; chmod --reference=/source /target");
        const {id, created} = await f.modules.docker.inspectResource("volume", database(f));
        const installationId = await f.modules.registry.installationId(f.paths);
        await f.modules.registry.upsertEnvironment(f.paths, {issue: 7, legacyResources: [{id, created, type: "volume", labels, installationId}]});
        await f.modules.registry.checkpointDatabase(f.paths, 7, "dev", {stage: "credentials-pending", copied: true, origin: "legacy", templateKey: template.key}, template.key);
        const migration = "migrations/001-example-message.sql";
        appendFileSync(path.join(f.worktree, migration), "-- changed migration\n");
        git(f.worktree, "add", migration);
        git(f.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "change migration");
        const configuration = normalizeConfiguration({...f.configurationData, commands: [...f.configurationData.commands,
            {id: "empty-only", operation: "devDependencies", when: "cold", mode: "host", args: ["false"]}]});
        const engine = createEngine(configuration, {managementRoot: f.root, callerRoot: f.root});
        expect((await engine.run("up", 7)).cold_database).toBe(true);
        expect(state(f)).toMatchObject({stage: "ready", origin: "legacy", copied: true});
        expect(state(f).initializationSteps).toBeUndefined();
        expect(rawDocker("exec", (await ownedDatabase(f)).stdout, "psql", "-U", "example", "-d", "example", "-Atc", "select value from proof")).toBe("copied-row");
        expect(probe(f, "database", applicationPassword).status).toBe(0);
        expect(probe(f, "database", templatePassword).status).not.toBe(0);

        const empty = await fixture({applicationPassword: "different-from-empty-password"});
        vi.stubEnv("POSTGRES_PASSWORD", applicationPassword);
        await expect(empty.engine.run("up", 7)).rejects.toThrow(/Recovery is unavailable/);
        expect(state(empty)).toMatchObject({stage: "credentials-pending", origin: "empty"});
        expect(probe(empty, "database", applicationPassword).status).toBe(0);
    });

    it("A3/A4 publishes one generation under concurrent explicit builds and reuses it", async () => {
        const f = await fixture({templates: true});
        const [first, second] = await Promise.all([
            f.buildTemplateInProcess(), f.buildTemplateInProcess(),
        ]);
        expect(first).toEqual(second);
        expect(f.modules.templates.readTemplates(f.paths)).toEqual([first]);
        expect(readdirSync(path.join(f.paths.directory, "template-logs")).filter(name => name.endsWith(".log"))).toHaveLength(1);
        expect(await f.newEngine().run("templateBuild", "HEAD", "dev")).toEqual(first);
    });
});
