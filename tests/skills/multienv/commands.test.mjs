import {existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync} from "node:fs";
import path from "node:path";
import process from "node:process";
import {describe, expect, it, vi} from "vitest";
import {command, evidence, projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {normalizeConfiguration, validateConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";

const observe = (id, fail = false) => command(id, "devDependencies", [process.execPath, "-e", `
    const fs = require('node:fs'), path = require('node:path');
    const root = process.argv[1];
    const record = JSON.parse(fs.readFileSync(path.join(root, '.worktree/state/environments.json'))).environments.find(item => item.issue === 7);
    fs.appendFileSync(path.join(root, 'observed.jsonl'), JSON.stringify(record.initialization.dev) + '\\n');
    ${fail ? "process.exit(8);" : ""}
`, "{managementRoot}"]);

describe("configured project commands", {timeout: 30_000}, () => {
    it.each([false, true])("protects the external cache binding in seed mode=%s", async seed => {
        const f = await projectRuntime({hooks: {module: "hook.mjs"},
            commands: [{id: "cache", operation: "initializeCaches", mode: "hook", hook: "cache"}]});
        writeFileSync(path.join(f.root, "hook.mjs"), "export async function cache({volumeAt, variables}) { await volumeAt(variables.service, variables.target, {externalCache: true}); }");
        const binding = f.configuration.database.kinds.dev;
        const key = seed ? "template-data" : binding.volumeKey;
        const name = seed ? f.configuration.templateVolumeName("dev", "a".repeat(64)) : f.configuration.projectName(7, "dev") + "_" + key;
        const model = {services: {app: {volumes: [{type: "volume", source: "cache", target: "/cache"}]},
            db: {volumes: [{type: "volume", source: key, target: binding.mountPath}]}},
        volumes: {[key]: {name, external: seed}, cache: {name: "shared-cache", external: true}}};
        const run = (service = "app", target = "/cache") => f.engine.modules.commands.run("initializeCaches", {variables: {service, target}, paths: f.engine.paths, worktree: f.root, kind: "dev",
            ...(seed ? {issue: null, templateVolume: name} : {issue: 7}), composeModel: async () => model});
        await run();
        if (seed) { await expect(run("db", binding.mountPath)).rejects.toThrow("external cache"); }
        model.volumes.cache.external = false;
        await expect(run()).rejects.toThrow("external cache");
        model.volumes.cache = {name, external: true};
        await expect(run()).rejects.toThrow("volume purpose");
    });

    it("runs standard Composer before Yarn with the project argv/user and ordinary readiness paths", async () => {
        const {commands} = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"}, installers: {
            yarn: {service: "app", user: "123:456", args: ["yarn", "install", "--immutable"]},
            composer: {service: "app", args: ["composer", "install", "--no-scripts"]},
        }});
        const f = await projectRuntime({commands}); await f.prepare();
        await f.engine.run("up", 7);
        const calls = f.execute.mock.calls.filter(([binary, args]) => binary === "docker" && args[0] === "compose"
            && args.includes("install") && (args.includes("composer") || args.includes("yarn")));
        expect(calls.map(([, args]) => args.includes("composer") ? "composer" : "yarn")).toEqual(["composer", "yarn"]);
        expect(calls[1][1]).toEqual(expect.arrayContaining(["--user", "123:456", "yarn", "install", "--immutable"]));
        expect(f.engine.modules.commands.readyFiles(f.worktree, "devDependencies", "dev")).toBe(false);
    });
    it("checkpoints the actual registry before each of three ordered DEV commands and completes initialization", async () => {
        const f = await projectRuntime({commands: [observe("first"), observe("second"), observe("third")]});
        await f.prepare();
        await f.engine.run("up", 7);
        const observations = readFileSync(path.join(f.root, "observed.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(observations.map(value => value.stage)).toEqual(["first", "second", "third"]);
        expect(observations.every(value => value.status === "in-progress")).toBe(true);
        expect(f.record().initialization.dev).toMatchObject({status: "ready", stage: "complete"});
    });

    it("checkpoints kind-specific environment commands during DEV initialization", async () => {
        const f = await projectRuntime({commands: [{...observe("write-environment"), operation: "environmentFiles", kind: "dev"}]});
        await f.prepare();
        expect(existsSync(path.join(f.root, "observed.jsonl"))).toBe(false);
        await f.engine.run("up", 7);
        const state = JSON.parse(readFileSync(path.join(f.root, "observed.jsonl"), "utf8"));
        expect(state).toMatchObject({stage: "write-environment", status: "in-progress"});
        expect(f.record().initialization.dev).toMatchObject({status: "ready", stage: "complete"});
    });

    it("records the failed second command and skips the third command", async () => {
        const f = await projectRuntime({commands: [observe("first"), observe("second", true), observe("third")]});
        await f.prepare();
        await expect(f.engine.run("up", 7)).rejects.toThrow("failed at second");
        expect(readFileSync(path.join(f.root, "observed.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).stage)).toEqual(["first", "second"]);
        expect(f.record().initialization.dev).toMatchObject({status: "failed", stage: "second", lastFailedStage: "second"});
    });

    it("uses guarded service exec/run with configured user, environment and complete argument rendering", async () => {
        const f = await projectRuntime({commands: [
            command("exec-one", "devDependencies", ["echo", "{alias}"], {mode: "service", service: "app", user: "123:456", env: {PROJECT_VALUE: "{projectName}"}}),
            command("run-one", "devDependencies", ["echo", "done"], {mode: "service", service: "app", action: "run"}),
        ]});
        await f.prepare(); await f.engine.run("up", 7);
        const calls = f.execute.mock.calls.filter(([binary, args]) => binary === "docker" && args[0] === "compose" && args.includes("echo"));
        expect(calls).toHaveLength(2);
        expect(calls[0][1].slice(calls[0][1].indexOf("exec"))).toEqual(["exec", "-T", "--user", "123:456", "--env", "APP_IMAGE=example:dev", "--env", "PROJECT_VALUE=synthetic-i7-dev", "app", "echo", "i7"]);
        expect(calls[1][1]).toEqual(expect.arrayContaining(["run", "--rm", "--no-deps", "-T", "app", "echo", "done"]));
        expect(f.record().initialization.dev.status).toBe("ready");
    });

    it("executes cold-only commands only for a cold database and checkpoints only executed steps", async () => {
        const f = await projectRuntime({commands: [command("cold-only", "testDependencies", [process.execPath, "-e", "require('node:fs').writeFileSync('cold-result', process.env.PROJECT_VALUE)"] , {when: "cold", env: {PROJECT_VALUE: "{alias}"}})]});
        await f.prepare();
        const step = vi.fn((_id, action) => action()), context = {paths: f.engine.paths, issue: 7, kind: "test", worktree: f.worktree};
        await f.engine.modules.commands.run("testDependencies", {...context, cold: false}, step);
        expect(step).not.toHaveBeenCalled(); expect(existsSync(path.join(f.worktree, "cold-result"))).toBe(false);
        await f.engine.modules.commands.run("testDependencies", {...context, cold: true}, step);
        expect(step.mock.calls.map(([id]) => id)).toEqual(["cold-only"]);
        expect(readFileSync(path.join(f.worktree, "cold-result"), "utf8")).toBe("i7");
    });

    it("runs cold DEV commands once per empty database even without changed migrations", async () => {
        const f = await projectRuntime({commands: [command("cold-dev", "devDependencies",
            [process.execPath, "-e", "require('node:fs').appendFileSync('dev-cold-result', 'done')"], {when: "cold"})]});
        await f.prepare();
        await f.engine.run("up", 7);
        await f.engine.run("up", 7);
        expect(readFileSync(path.join(f.worktree, "dev-cold-result"), "utf8")).toBe("done");
    });

    it("copies declared workspace files, preserves copy-if-missing content and maintains declared links", async () => {
        const workspace = {...syntheticConfiguration().workspace, copy: ["assets"], copyIfMissing: ["user.env"], links: [{source: "notes", target: "linked-notes"}],
            environmentFiles: [{path: "user.env", template: "GENERATED={alias}\nPORT={port.http}\n"},
                {path: "user.env", template: "ISSUE={issue}\n"}]};
        const f = await projectRuntime({features: {dev: false, test: false}, workspace});
        mkdirSync(path.join(f.root, "assets")); mkdirSync(path.join(f.root, "notes"));
        writeFileSync(path.join(f.root, "assets/source.txt"), "asset");
        writeFileSync(path.join(f.root, "user.env"), "# user\nUSER_VALUE=keep\nGENERATED=old\n");
        await f.prepare();
        const destination = path.join(f.worktree, "user.env");
        expect(readFileSync(destination, "utf8")).toContain("USER_VALUE=keep\nGENERATED=i7");
        expect(readFileSync(destination, "utf8")).toContain("ISSUE=7\n");
        expect(readFileSync(path.join(f.worktree, "assets/source.txt"), "utf8")).toBe("asset");
        expect(readlinkSync(path.join(f.worktree, "linked-notes"))).toBe(path.join(f.root, "notes"));
        const first = readFileSync(destination, "utf8");
        writeFileSync(path.join(f.root, "user.env"), "USER_VALUE=replace\n");
        await f.prepare();
        expect(readFileSync(destination, "utf8")).toBe(first);
    });

    it("runs prepareFiles before first model inspection on direct up and shares file order with subsequent Compose access", async () => {
        const f = await projectRuntime({commands: [command("local-overlay", "prepareFiles", [process.execPath, "-e", "const fs = require('node:fs'); fs.writeFileSync('local-overlay.tmp', JSON.stringify({services:{app:{environment:{INSTALLATION:'ready'}}}})); fs.renameSync('local-overlay.tmp', 'local-overlay.json')"])],
            stack: {...syntheticConfiguration().stack, composeFiles: {dev: {local: ["compose.dev.yaml", "local-overlay.json"], ci: ["compose.dev.yaml"], edge: []}, test: {local: ["compose.test.yaml", "local-overlay.json"], ci: ["compose.test.yaml"], edge: []}}}});
        f.fake.modelTransform = model => {
            expect(existsSync(path.join(f.worktree, "local-overlay.json"))).toBe(true);
            expect(model.services.app.environment.INSTALLATION).toBe("ready");
            return model;
        };
        await f.engine.run("up", 7, {branch: "issue/7-test"});
        const calls = f.execute.mock.calls.filter(([binary, args]) => binary === "docker" && args[0] === "compose");
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every(([, args]) => args.indexOf(path.join(f.worktree, "compose.dev.yaml")) < args.indexOf(path.join(f.worktree, "local-overlay.json")))).toBe(true);
    });

    it("validates hook exports and realpath containment before creating any workflow state", async () => {
        const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [{id: "missing", operation: "prepareWorkspace", mode: "hook", hook: "missing", completion: "done", resume: "repeat"}]});
        writeFileSync(path.join(f.root, "project-hooks.mjs"), "export function other() {}\n");
        await expect(f.prepare()).rejects.toThrow("Missing project hook export: missing");
        expect(existsSync(f.engine.paths.worktrees)).toBe(false);
        const outside = await projectRuntime({hooks: {module: "project-hooks.mjs"}});
        writeFileSync(path.join(outside.remote, "outside.mjs"), "export const value = true;");
        symlinkSync(path.join(outside.remote, "outside.mjs"), path.join(outside.root, "project-hooks.mjs"));
        await expect(outside.prepare()).rejects.toThrow("inside the managing checkout");
        expect(existsSync(outside.engine.paths.worktrees)).toBe(false);
    });

    it("imports only the configured hook module, once, and ignores consumer modules without that declaration", async () => {
        const f = await projectRuntime({features: {dev: false, test: false}});
        writeFileSync(path.join(f.root, "project-hooks.mjs"), "throw new Error('must not import');");
        await f.prepare(); await f.engine.run("list");
        const declared = await projectRuntime({hooks: {module: "project-hooks.mjs"}, features: {dev: false, test: false}});
        writeFileSync(path.join(declared.root, "project-hooks.mjs"), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(declared.root, "imports"))}, 'loaded\\n');`);
        await declared.prepare(); await declared.prepare(); await declared.engine.run("list");
        expect(readFileSync(path.join(declared.root, "imports"), "utf8")).toBe("loaded\n");
    });

    it("requires all declared dependency ready files and disables the shortcut with no declaration", async () => {
        const f = await projectRuntime({commands: [command("install", "testDependencies", ["true"], {evidence: evidence(["first", "second"])})]});
        await f.prepare();
        const ready = () => f.engine.modules.commands.readyFiles(f.worktree, "testDependencies", "test");
        expect(ready()).toBe(false); writeFileSync(path.join(f.worktree, "first"), "one"); expect(ready()).toBe(false);
        writeFileSync(path.join(f.worktree, "second"), "two"); expect(ready()).toBe(true);
        const noFiles = await projectRuntime(); await noFiles.prepare();
        expect(noFiles.engine.modules.commands.readyFiles(noFiles.worktree, "testDependencies", "test")).toBe(false);
    });

    it("rejects malformed command modes, service fields, conditions and hook declarations with field diagnostics", () => {
        // Use the source JSON, without normalized policy aliases.
        const raw = JSON.parse(readFileSync(new URL("../../fixtures/multienv/config.json", import.meta.url), "utf8"));
        for (const invalid of [command("bad", "prepareFiles", []), command("bad", "prepareFiles", ["true"], {mode: "service"}),
            command("bad", "prepareFiles", ["true"], {when: "cold"}), {id: "bad", operation: "prepareFiles", mode: "hook", completion: "done", resume: "repeat"}]) {
            const result = validateConfiguration({...raw, commands: [invalid]});
            expect(result.valid).toBe(false); expect(result.errors.some(error => error.path.startsWith("$.commands[0]"))).toBe(true);
        }
    });
});
