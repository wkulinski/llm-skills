import {existsSync} from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {available, required, reason, fixture, rawDocker} from "../../fixtures/multienv/docker-integration.mjs";

describe.skipIf(!available && !required)(`template failure recovery${reason}`, {timeout: 300_000}, () => {
    it("keeps a failed declarative seed unpublished and rebuilds it on retry", async () => {
        let fail = true;
        let failureInjected = false;
        const f = await fixture({templates: true, execute: (command, args, options) => {
            if (fail && args.some(arg => arg.includes("create table proof"))) {
                failureInjected = true;
                throw new Error("declared seed failed");
            }
            return exec(command, args, options);
        }});
        const identity = f.modules.templates.templateIdentity(f.root, "HEAD", "dev");
        await expect(f.engine.run("templateBuild", "HEAD", "dev")).rejects.toThrow();
        expect(failureInjected).toBe(true);
        expect(f.modules.templates.readTemplates(f.paths)).toEqual([]);
        expect((await f.modules.docker.inspectVolume(identity.volume)).status).toBe("absent");
        fail = false;
        const publication = await f.newEngine().run("templateBuild", "HEAD", "dev");
        expect(publication.key).toBe(identity.key);
        expect((await f.modules.docker.inspectVolume(publication.volume)).status).toBe("present");
    });

    it("invalidates a publication with a missing volume before rebuilding the same key", async () => {
        const f = await fixture({templates: true});
        const previous = await f.engine.run("templateBuild", "HEAD", "dev");
        const filename = path.join(f.paths.templates, `dev-${previous.key}.json`);
        rawDocker("volume", "rm", previous.volume);
        const boundaries = [];
        const current = await f.newEngine().run("templateBuild", "HEAD", "dev", () => null, {observe: event => {
            boundaries.push(event);
            if (event === "publication:after-invalidate") { expect(existsSync(filename)).toBe(false); }
            if (event === "template-create:before-effect") {
                expect(boundaries).toContain("publication:after-invalidate");
                expect(existsSync(filename)).toBe(false);
            }
        }});
        expect(current.key).toBe(previous.key);
        expect(current.generation).not.toEqual(previous.generation);
        expect(f.modules.templates.readTemplates(f.paths)).toEqual([current]);
    });

    it("preserves a foreign installation winning volume creation and never runs its seed", async () => {
        let raced = false;
        const f = await fixture({templates: true, execute: (command, args, options) => {
            if (!raced && command === "docker" && args[0] === "volume" && args[1] === "create") {
                raced = true;
                const changed = args.map(arg => arg.startsWith(`${f.configuration.labelPrefix}installation=`)
                    ? `${f.configuration.labelPrefix}installation=11111111-1111-4111-8111-111111111111` : arg);
                return exec(command, changed, options);
            }
            return exec(command, args, options);
        }});
        const identity = f.modules.templates.templateIdentity(f.root, "HEAD", "dev");
        await expect(f.engine.run("templateBuild", "HEAD", "dev")).rejects.toThrow();
        expect(raced).toBe(true);
        expect(f.modules.templates.readTemplates(f.paths)).toEqual([]);
        const volume = await f.modules.docker.inspectVolume(identity.volume);
        expect(volume.status).toBe("present");
        expect(volume.volume.labels[`${f.configuration.labelPrefix}installation`]).toBe("11111111-1111-4111-8111-111111111111");
        expect(f.calls.some(({args}) => args.some(arg => arg.includes("create table proof")))).toBe(false);
        await expect(f.newEngine().run("templateBuild", "HEAD", "dev")).rejects.toThrow();
        expect((await f.modules.docker.inspectVolume(identity.volume)).volume).toEqual(volume.volume);
    });
});
