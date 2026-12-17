import {writeFileSync} from "node:fs";
import path from "node:path";
import {describe, expect} from "vitest";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {available, required, rawDocker, slowDockerTest, v2Fixture} from "../../fixtures/multienv/docker-integration.mjs";
import {evidence} from "../../fixtures/multienv/project-runtime.mjs";

describe.skipIf(!available && !required)("private storage added to a running project", {timeout: 300_000}, () => {
    slowDockerTest.each(["test", "dev"])("prepares new %s storage before Compose and retains PostgreSQL data", async kind => {
        const f = await v2Fixture(), data = f.v2Data;
        const project = f.configuration.projectName(7, kind);
        if (kind === "test") {
            f.projects.push(project);
            data.stack.kinds = {test: data.stack.kinds.dev};
            data.database.expectedEnvironmentFiles = {test: "expected.env"};
            data.database.kinds = {test: data.database.kinds.dev};
            data.hooks = {module: "services.mjs"};
            writeFileSync(path.join(f.root, "services.mjs"), `
export async function start({compose}) { await compose(["up", "-d", "--wait"]); }
`);
            data.commands.push({id: "start", mode: "hook", hook: "start", operation: "testDependencies"},
                {id: "installed", mode: "host", operation: "testDependencies",
                    args: ["true"], evidence: evidence(["expected.env"])});
        }
        for (const key of ["pg_store", "archive_store", "queue_store", "events_store"]) { f.volumes.add(`${project}_${key}`); }
        const engine = configuration => createEngine(normalizeConfiguration(configuration), {managementRoot: f.root, callerRoot: f.worktree, execute: f.modules.exec.exec});
        // A running, initialized stack must never need to build a template for an extra volume.
        const updatedData = kind === "test" ? {...data, database: {...data.database, templatePasswordEnvironment: "UNUSED_TEMPLATE_PASSWORD"},
            templates: {kinds: {test: {imageComposeFile: "compose.yaml"}}}} : data;
        const action = kind === "test" ? "testStart" : "up";
        await engine(data).run(action, 7);
        const query = sql => rawDocker("exec", `${project}-database-1`, "psql", "-U", "example", "-Atc", sql);
        query("create table retained as select 42 as value");
        const database = () => f.modules.database.databaseState(f.paths, 7, kind).generation;
        const before = database();
        const updated = engine(updatedData);
        const compose = path.join(f.worktree, "compose.yaml");
        const withQueue = f.v2Compose.replace("services:", `services:
  queue:
    image: busybox:1.37.0-musl
    init: true
    command: ["sleep", "600"]
    volumes: ["queue_store:/queue"]`) + "\n  queue_store: {}\n";
        writeFileSync(compose, withQueue);
        if (kind === "test") {
            expect(await updated.run("compose", "test", ["exec", "-T", "database", "true"])).toMatchObject({code: 0});
        } else {
            await updated.run(action, 7);
        }
        const name = `${project}_queue_store`;
        const [queue] = JSON.parse(rawDocker("inspect", `${project}-queue-1`));
        expect(queue.Mounts.filter(mount => mount.Type === "volume").map(mount => mount.Name)).toEqual([name]);
        const inspect = () => JSON.parse(rawDocker("volume", "inspect", name))[0];
        const created = inspect();
        const {registry} = updated.modules;
        const record = () => registry.findEnvironment(registry.readRegistry(f.paths), 7);
        const attempt = created.Labels[data.labelPrefix + "attempt"];
        expect(record().attempts[attempt]).toMatchObject({creationConfirmed: true, volume: name,
            identity: {role: "environment", kind, issue: 7}, generation: {name, createdAt: created.CreatedAt}});
        if (kind === "test") {
            const execCi = () => updated.run("compose", "test", ["exec", "-T", "database", "true"], {mode: "ci"});
            const withEvents = withQueue.replace('["queue_store:/queue"]', '["queue_store:/queue", "events_store:/events"]') + "  events_store: {}\n";
            writeFileSync(compose, withEvents);
            expect(await execCi()).toMatchObject({code: 0});
            const events = JSON.parse(rawDocker("volume", "inspect", `${project}_events_store`))[0];
            expect(record().attempts[events.Labels[data.labelPrefix + "attempt"]]).toMatchObject({
                creationConfirmed: true, generation: {name: events.Name, createdAt: events.CreatedAt},
            });
            expect(await updated.run("testStart", 7, {ifNeeded: true})).toMatchObject({reused: true});

            const occupied = `${project}_occupied`;
            f.volumes.add(occupied);
            rawDocker("volume", "create", occupied);
            writeFileSync(compose, withEvents.replace('"events_store:/events"', '"events_store:/events", "occupied:/occupied"') + "  occupied: {}\n");
            await expect(execCi()).rejects.toThrow("Unrecorded private Compose volume");
            expect(Object.values(record().attempts).some(entry => entry.volume === occupied)).toBe(false);
        }
        expect(inspect()).toEqual(created);
        expect(database()).toEqual(before);
        expect(query("select value from retained")).toBe("42");
    });
});
