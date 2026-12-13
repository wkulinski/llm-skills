import {fork} from "node:child_process";
import {existsSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {available, required, reason, slowDockerTest, fixture, rawDocker} from "../../fixtures/multienv/docker-integration.mjs";

const children = [];
afterEach(async () => {
    for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
        await child.closed;
    }
});
function start(f, action, boundary) {
    const configFile = path.join(f.root, ".git", "recovery-config.json");
    writeFileSync(configFile, JSON.stringify(f.configurationData));
    const child = fork(fileURLToPath(new URL("../../fixtures/multienv/lifecycle-worker.mjs", import.meta.url)),
        [f.root, configFile, action, boundary], {stdio: ["ignore", "ignore", "pipe", "ipc"]});
    children.push(child);
    let diagnostics = "";
    child.stderr.on("data", data => { diagnostics += data; });
    child.closed = new Promise(resolve => child.once("close", (code, signal) => resolve({code, signal})));
    child.boundary = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Boundary ${boundary} not reached: ${diagnostics}`)), 120_000);
        child.on("message", message => {
            if (message.event === boundary) { clearTimeout(timer); resolve(); }
        });
        child.once("close", () => { clearTimeout(timer); reject(new Error(`Worker exited before ${boundary}: ${diagnostics}`)); });
    });
    return child;
}
async function killAtBoundary(child) {
    await child.boundary;
    child.kill("SIGKILL");
    expect(await child.closed).toEqual({code: null, signal: "SIGKILL"});
}
const database = f => `${f.project}_pg_store`;
const record = f => f.modules.registry.findEnvironment(f.modules.registry.readRegistry(f.paths), 7);

describe.skipIf(!available && !required)(`lifecycle crash recovery${reason}`, {timeout: 300_000}, () => {
    slowDockerTest.each(["container", "volume", "network", "registry"])(
        "resumes destroy after %s removal and keeps the published source template", async resource => {
            const f = await fixture({templates: true});
            const template = await f.engine.run("templateBuild", "HEAD", "dev");
            await f.engine.run("up", 7);
            const source = (await f.modules.docker.inspectVolume(template.volume)).volume;
            const boundary = resource === "registry" ? "registry:before-remove" : `remove:${resource}`;
            await killAtBoundary(start(f, "destroy", boundary));
            expect(record(f).removal).toBeTruthy();
            // The retry must rely on registry ownership and generation evidence.
            rmSync(path.join(f.worktree, "compose.yaml"), {force: true});
            expect(await f.newEngine().run("destroy", 7, {force: true})).toMatchObject({status: "destroyed"});
            expect(await f.newEngine().run("destroy", 7)).toMatchObject({status: "destroyed"});
            expect(existsSync(f.worktree)).toBe(false);
            expect(record(f)).toBeFalsy();
            expect((await f.modules.docker.inspectVolume(database(f))).status).toBe("absent");
            expect((await f.modules.docker.inspectVolume(template.volume)).volume).toEqual(source);
        });

    slowDockerTest.each(["copy:before", "copy:after", "marker:after"])(
        "resumes up after SIGKILL at %s and preserves completed database data", async boundary => {
            const f = await fixture({templates: true});
            await f.engine.run("templateBuild", "HEAD", "dev");
            await killAtBoundary(start(f, "up", boundary));
            const before = (await f.modules.docker.inspectVolume(database(f))).volume;
            if (boundary === "marker:after") {
                rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${database(f)},target=/target`,
                    "--entrypoint", "sh", "postgres:18.6", "-ec", "printf preserved > /target/user-record");
            }
            await f.newEngine().run("up", 7);
            const after = (await f.modules.docker.inspectVolume(database(f))).volume;
            expect(record(f)).toMatchObject({runtimeMode: "full", databases: {dev: {stage: "ready"}}});
            if (boundary === "marker:after") {
                expect(after).toEqual(before);
                expect(rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${database(f)},target=/target,readonly`,
                    "--entrypoint", "sh", "postgres:18.6", "-ec", "cat /target/user-record")).toBe("preserved");
            } else {
                expect(f.modules.resource_attempts.generationOf(after).attemptId)
                    .not.toBe(f.modules.resource_attempts.generationOf(before).attemptId);
            }
        });


    it.each(["template-create:after-effect", "seed:before"])(
        "rebuilds an unfinished template after SIGKILL at %s without publishing partial data", async boundary => {
            const f = await fixture({templates: true});
            await killAtBoundary(start(f, "templateBuild", boundary));
            expect(f.modules.templates.readTemplates(f.paths)).toEqual([]);
            const identity = f.modules.templates.templateIdentity(f.root, "HEAD", "dev");
            const before = (await f.modules.docker.inspectVolume(identity.volume)).volume;
            const published = await f.newEngine().run("templateBuild", "HEAD", "dev");
            expect(published.key).toBe(identity.key);
            // Docker creation times have second precision; attempts distinguish replacements within one second.
            expect(published.generation.attemptId).not.toBe(f.modules.resource_attempts.generationOf(before).attemptId);
            expect(f.modules.templates.readTemplates(f.paths)).toEqual([published]);
        });

    it("reuses a template published before its completion checkpoint after SIGKILL", async () => {
        const f = await fixture({templates: true});
        await killAtBoundary(start(f, "templateBuild", "template-publication:after-effect"));
        const [published] = f.modules.templates.readTemplates(f.paths);
        const before = (await f.modules.docker.inspectVolume(published.volume)).volume;
        expect(await f.newEngine().run("templateBuild", "HEAD", "dev")).toEqual(published);
        expect((await f.modules.docker.inspectVolume(published.volume)).volume).toEqual(before);
        expect(JSON.parse(readFileSync(path.join(f.paths.templates, `dev-${published.key}.json`), "utf8"))).toEqual(published);
    });
});
