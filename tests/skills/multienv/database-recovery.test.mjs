import {createCommands} from "../../../.agents/skills/_shared/scripts/multienv/commands.mjs";
import {loadProjectConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {mkdirSync, writeFileSync} from "node:fs";
import path from "node:path";
import {describe, expect, it, vi} from "vitest";
import {createLifecycle} from "../../../.agents/skills/_shared/scripts/multienv/lifecycle.mjs";
import {projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";

async function generation({kind = "dev", role = "database-copy", stage, exposed = false, commands} = {}) {
    const f = await projectRuntime(commands ? {commands} : {}); await f.prepare();
    const {paths, modules: {database, registry, docker, resources, lock}} = f.engine;
    const project = f.configuration.projectName(7, kind);
    const volumeKey = f.configuration.database.kinds[kind].volumeKey, name = `${project}_${volumeKey}`;
    const installationId = await registry.installationId(paths);
    const identity = {installationId, issue: 7, kind, role, attemptId: "local-attempt"};
    const image = "fixture:database", templateKey = "1".repeat(64);
    const labels = {...resources.resourceLabels(identity), "com.docker.compose.project": project, "com.docker.compose.volume": volumeKey};
    await docker.ensureVolume(name, labels);
    const {volume} = await docker.inspectVolume(name);
    if (stage) {
        await registry.checkpointDatabase(paths, 7, kind, {stage, identity, generation: volume, templateKey, databaseImage: image, applicationExposed: exposed}, templateKey);
    }
    const reconcile = lease => database.reconcileDatabaseLocked(paths, f.worktree, 7, kind, {lease, image});
    const recoverEmpty = lease => database.recoverFailedEmptyLocked(paths, 7, kind, {lease, image});
    const locked = action => lock.withLock(registry.issueLock(paths, 7), "exclusive", action);
    const marker = resources.completionMarker(volume);
    const journal = () => registry.checkpointAttempt(paths, 7, {id: identity.attemptId, identity, installationId, volume: name,
        operation: "create-volume", generation: marker.generation, templateKey, databaseImage: image, creationConfirmed: true, applicationExposed: exposed});
    return {...f, name, project, volume, identity, image, templateKey, docker, resources, locked, reconcile, recoverEmpty, journal, marker};
}

describe("engine database recovery", {timeout: 30_000}, () => {
    const coldCommands = [{id: "fixtures-test", operation: "testDependencies", when: "cold", mode: "host", args: ["true"]}];
    async function optionalSteps({kind = "test", steps, commands = coldCommands} = {}) {
        const f = await generation({kind, role: "database-empty", stage: "ready", exposed: true, commands});
        await f.journal();
        const {registry} = f.engine.modules;
        await registry.checkpointDatabase(f.engine.paths, 7, kind, {...f.record().databases[kind], origin: "empty",
            ...(typeof steps === "undefined" ? {} : {initializationSteps: steps})});
        await registry.checkpointInitialization(f.engine.paths, 7, kind, {status: "ready", stage: "complete", log: "previous.log"});
        return f;
    }

    it.each(["dev", "test"])("starts an existing %s generation without a steps map or invented completions", async kind => {
        const operation = `${kind}Dependencies`;
        const f = await optionalSteps({kind, commands: [
            {...coldCommands[0], operation}, {...coldCommands[0], id: "added-later", operation},
        ]});
        await f.engine.run(kind === "dev" ? "up" : "testStart", 7);
        expect(f.record().databases[kind].initializationSteps).toBeUndefined();
        expect(f.record().initialization[kind].status).toBe("ready");
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
    });

    it("does not create a steps map when merely describing an existing unexposed DEV database", async () => {
        const f = await generation({kind: "dev", role: "database-empty", stage: "credentials-pending", exposed: false,
            commands: [{...coldCommands[0], operation: "devDependencies"}]});
        await f.journal();
        await f.engine.run("up", 7);
        expect(f.record().databases.dev.initializationSteps).toBeUndefined();
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
    });

    it.each(["dev", "test"])("records a %s cold step only when actually executed and skips it on retry", async kind => {
        const operation = `${kind}Dependencies`, command = kind === "dev" ? "up" : "testStart";
        const f = await optionalSteps({kind, commands: [{...coldCommands[0], operation}]});
        vi.spyOn(f.engine.modules.git, "diffNameStatus").mockReturnValue("M\tmigrations/schema.sql");
        const execute = f.execute.getMockImplementation(), observed = [];
        f.execute.mockImplementation((binary, args, options) => {
            if (binary === "true") { observed.push(f.record().databases[kind].initializationSteps); }
            return execute(binary, args, options);
        });
        await f.engine.run(command, 7);
        expect(observed).toEqual([{[`${operation}:fixtures-test`]: "in-progress"}]);
        expect(f.record().databases[kind].initializationSteps).toEqual({[`${operation}:fixtures-test`]: true});
        await f.engine.run(command, 7);
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(1);
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
    });

    it.each(["dev", "test"])("never initializes a template copy as empty after %s migrations change", async kind => {
        const f = await generation({kind, role: "database-copy", stage: "ready", exposed: true,
            commands: [{...coldCommands[0], operation: `${kind}Dependencies`}, {...coldCommands[0], id: "prepare", operation: "prepareDatabase"}]});
        await f.journal();
        vi.spyOn(f.engine.modules.git, "diffNameStatus").mockReturnValue("M\tmigrations/schema.sql");
        await f.engine.run(kind === "dev" ? "up" : "testStart", 7);
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
        expect(f.record().databases[kind].initializationSteps).toBeUndefined();
    });

    it.each([".yarn/install-state.gz", "vendor/composer/installed.json"].flatMap(missing =>
        [true, false].map(running => ({missing, running}))))("keeps fixture policy without $missing, running=$running", async ({missing, running}) => {
        const f = await optionalSteps();
        if (running) { await f.engine.run("testStart", 7); }
        const {commands, git} = f.engine.modules;
        const outputs = ["vendor/autoload.php", "vendor/composer/installed.json", ".yarn/install-state.gz"];
        for (const file of outputs.filter(output => output !== missing)) {
            mkdirSync(path.dirname(path.join(f.worktree, file)), {recursive: true});
            writeFileSync(path.join(f.worktree, file), "");
        }
        vi.spyOn(commands, "selected").mockReturnValue([{evidence: {installer: "composer"}}]);
        const buildTemplate = vi.fn(async () => ({key: f.templateKey, image: f.image}));
        const lifecycle = createLifecycle({...f.engine.modules, templates: {...f.engine.modules.templates, buildTemplate}},
            {...f.configuration, capabilities: {...f.configuration.capabilities, templates: true}});
        vi.spyOn(f.docker, "containerRunning").mockResolvedValue(running);
        vi.spyOn(git, "diffNameStatus").mockReturnValue("M\tmigrations/schema.sql");
        f.engine.modules.lifecycle.testStart = lifecycle.testStart;
        await f.engine.run("testStart", 7);
        expect(buildTemplate).toHaveBeenCalledTimes(running ? 0 : 1);
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(running ? 0 : 1);
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
    });

    async function legacyDatabase(checkpoint) {
        const f = await generation({commands: [{...coldCommands[0], operation: "devDependencies"}]});
        const {registry, git} = f.engine.modules;
        const labels = Object.fromEntries(Object.entries(f.volume.labels).filter(([key]) =>
            key.startsWith("com.docker.compose.") || key === `${f.configuration.labelPrefix}issue`));
        f.fake.volumes.get(f.name).Labels = labels;
        await registry.upsertEnvironment(f.engine.paths, {issue: 7, legacyResources: [{type: "volume", id: f.name,
            created: f.volume.createdAt, labels, installationId: f.identity.installationId}]});
        await registry.checkpointDatabase(f.engine.paths, 7, "dev", {stage: "ready", ...checkpoint});
        vi.spyOn(git, "diffNameStatus").mockReturnValue("M\tmigrations/schema.sql");
        return f;
    }

    it("skips cold steps on an imported template copy after migrations change", async () => {
        const f = await legacyDatabase({origin: "legacy", copied: true, templateKey: "1".repeat(64)});
        await f.engine.run("up", 7);
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
        expect(f.record().databases.dev.initializationSteps).toBeUndefined();
        f.fake.volumes.get(f.name).CreatedAt = "2020-01-01T00:00:00Z";
        await expect(f.locked(f.reconcile)).rejects.toThrow("generation changed");
    });

    it.each([["empty", true], ["template", false]])("rejects contradictory legacy %s copy evidence", async (origin, copied) => {
        const f = await legacyDatabase({origin, copied});
        await expect(f.engine.run("up", 7)).rejects.toThrow("Conflicting legacy database copy evidence");
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
    });

    it("binds completed DEV steps to the imported legacy volume", async () => {
        const f = await legacyDatabase();
        await f.engine.run("up", 7);
        await f.engine.run("up", 7);
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(1);
        expect(f.record().databases.dev.initializationSteps).toEqual({"devDependencies:fixtures-test": true});
        f.fake.volumes.get(f.name).CreatedAt = "2020-01-01T00:00:00Z";
        await expect(f.locked(f.reconcile)).rejects.toThrow("generation changed");
    });

    it("preserves an unexposed TEST generation with a malformed journal", async () => {
        const f = await generation({kind: "test", role: "database-empty", stage: "credentials-pending", commands: coldCommands});
        await f.journal();
        await f.engine.modules.registry.checkpointDatabase(f.engine.paths, 7, "test", {...f.record().databases.test, initializationSteps: null});
        await expect(f.engine.run("testStart", 7)).rejects.toThrow("Invalid database initialization steps");
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
    });

    it("retries TEST after a failure before any database generation was created", async () => {
        const f = await projectRuntime({commands: coldCommands}); await f.prepare();
        await f.engine.modules.registry.checkpointInitialization(f.engine.paths, 7, "test", {status: "failed", stage: "ports-test", log: "previous.log"});
        expect(f.record().databases?.test).toBeUndefined();
        await f.engine.run("testStart", 7);
        expect(f.record().initialization.test.status).toBe("ready");
        expect(f.record().databases.test.initializationSteps).toEqual({"testDependencies:fixtures-test": true});
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(1);
    });

    it("preserves a known interrupted step and refuses to execute it again", async () => {
        const steps = {"testDependencies:fixtures-test": "in-progress"};
        const f = await optionalSteps({steps});
        for (let retry = 0; retry < 2; retry++) {
            await expect(f.engine.run("testStart", 7)).rejects.toThrow("initialization step or generation is unconfirmed");
            expect(f.record().databases.test.initializationSteps).toEqual(steps);
            expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
        }
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
    });

    it.each([null, [], "complete"])("refuses a malformed present map instead of treating it as absent (%j)", async steps => {
        const f = await optionalSteps({steps});
        await expect(f.engine.run("testStart", 7)).rejects.toThrow("Invalid database initialization steps");
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
        expect(f.record().databases.test.initializationSteps).toEqual(steps);
    });

    it("refuses to reuse recorded steps when the database generation no longer matches", async () => {
        const f = await optionalSteps({steps: {"testDependencies:fixtures-test": true}});
        const current = f.record().databases.test;
        await f.engine.modules.registry.checkpointDatabase(f.engine.paths, 7, "test", {...current, generation: {...current.generation, createdAt: "2000-01-01T00:00:00.000Z"}});
        await expect(f.engine.run("testStart", 7)).rejects.toThrow(/generation|identity/i);
        expect(f.execute.mock.calls.filter(([binary]) => binary === "true")).toHaveLength(0);
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
    });
    it("requires the current issue lease and reconciles an inactive local partial generation without a journal", async () => {
        const f = await generation();
        await expect(f.reconcile()).rejects.toThrow("already held issue lock");
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
        await expect(f.locked(f.reconcile)).resolves.toMatchObject({exists: false, removed: true});
        expect((await f.docker.inspectVolume(f.name)).status).toBe("absent");
    });

    it("reconstructs a completed generation when the database checkpoint is absent", async () => {
        const f = await generation({kind: "test"});
        f.fake.markers.set(f.name, f.marker);
        await expect(f.locked(f.reconcile)).resolves.toMatchObject({exists: true, protected: true, state: {generation: f.volume}});
        expect(f.record().databases.test.generation).toEqual(f.volume);
    });

    it("refuses a completion marker belonging to a different generation", async () => {
        const f = await generation({stage: "copying"});
        f.fake.markers.set(f.name, {...f.marker, generation: {...f.marker.generation, createdAt: "2000-01-01T00:00:00.000Z"}});
        await expect(f.locked(f.reconcile)).rejects.toThrow(/another database generation/);
        expect((await f.docker.inspectVolume(f.name)).volume).toEqual(f.volume);
        expect(f.record().databases.dev.stage).toBe("copying");
    });

    it.each([{exitCode: 0, exposed: false}, {exitCode: 17, exposed: true}, {exitCode: 17, exposed: false}])(
        "empty DEV recovery requires a failed container and no recorded exposure (%j)", async ({exitCode, exposed}) => {
            const f = await generation({role: "database-empty", stage: "credentials-pending", exposed});
            await f.journal();
            const id = "1".repeat(64), service = f.configuration.stack.services.dev.database;
            f.fake.containers.set(id, {Id: id, Name: `/${f.project}-${service}-1`, Created: f.volume.createdAt,
                Config: {Labels: {...f.resources.resourceLabels({...f.identity, role: "database-task"}),
                    "com.docker.compose.project": f.project, "com.docker.compose.service": service}},
                State: {Running: false, ExitCode: exitCode}, Mounts: [{Type: "volume", Name: f.name}]});
            const permit = exitCode > 0 && !exposed;
            expect(await f.locked(f.recoverEmpty)).toEqual(permit ? {key: f.templateKey, image: f.image} : null);
            expect((await f.docker.inspectVolume(f.name)).status).toBe(permit ? "absent" : "present");
        });
});

describe("v2 cold hook journal", {timeout: 30000}, () => {
    async function guarded(f, when = "cold") {
        const file = path.join(f.root, "config.json");
        writeFileSync(file, JSON.stringify({version: 2, namespace: "example", git: {baseRef: "origin/main"}, hooks: {module: "guard.mjs"}}));
        writeFileSync(path.join(f.root, "guard.mjs"), `
            export function seed({run}) { return run("true", []); }
            export const lifecycle = {testDependencies: [{run: seed, when: ${JSON.stringify(when)}, requiresJournal: true}]};
        `);
        const configuration = await loadProjectConfiguration(file, {managementRoot: f.root});
        const adapter = createCommands(f.engine.modules, configuration);
        f.engine.modules.commands.run = adapter.run;
        return f;
    }
    const calls = f => f.execute.mock.calls.filter(([binary]) => binary === "true");

    it("validates the condition", async () => {
        await expect(guarded(await projectRuntime(), "always")).rejects.toThrow(/requiresJournal/);
    });

    it("runs once on a new generation", async () => {
        const f = await guarded(await projectRuntime());
        await f.prepare();
        await f.engine.run("testStart", 7);
        await f.engine.run("testStart", 7);
        expect(calls(f)).toHaveLength(1);
        expect(f.record().databases.test.initializationSteps).toEqual({"testDependencies:seed": true});
    });

    it.each([void 0, {"testDependencies:seed": "in-progress"}])("refuses ambiguous history twice without writing steps %j", async steps => {
        const f = await guarded(await generation({kind: "test", role: "database-empty", stage: "ready", exposed: true}));
        await f.journal();
        await f.engine.modules.registry.checkpointDatabase(f.engine.paths, 7, "test", {...f.record().databases.test, origin: "empty", initializationSteps: steps});
        for (let retry = 0; retry < 2; retry++) {
            await expect(f.engine.run("testStart", 7)).rejects.toThrow(/journal|unconfirmed/);
            expect(f.record().databases.test.initializationSteps).toEqual(steps);
        }
        expect(calls(f)).toHaveLength(0);
    });

    it("skips a template generation without a journal", async () => {
        const f = await guarded(await generation({kind: "test", stage: "ready", exposed: true}));
        await f.journal();
        await f.engine.run("testStart", 7);
        expect(calls(f)).toHaveLength(0);
    });
});
