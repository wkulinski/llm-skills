import {describe, expect, it} from "vitest";
import {projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";

async function generation({kind = "dev", role = "database-copy", stage, exposed = false} = {}) {
    const f = await projectRuntime(); await f.prepare();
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
