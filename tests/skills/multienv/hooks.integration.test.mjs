import {fileURLToPath} from "node:url";
import {existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import path from "node:path";
import process from "node:process";
import {describe, expect, it, vi} from "vitest";
import {git, projectRuntime} from "../../fixtures/multienv/project-runtime.mjs";
import {loadProjectConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";

const hook = {id: "project-hook", operation: "devDependencies", mode: "hook", hook: "install", completion: "Hook finishes.", resume: "Repeat hook."};

describe("named commands use the managing checkout hooks", () => {
    const declaration = module => ({version: 1, namespace: "example", git: {baseRef: "origin/main"}, hooks: {module},
        commands: [{id: "assets", operation: "devDependencies", use: "frontend"}]});
    function save(root, data) {
        const file = path.join(root, "preset.json"); writeFileSync(file, JSON.stringify(data)); return file;
    }

    it("uses the generated worktree module path and validates expanded hook exports", async () => {
        const f = await projectRuntime(), worktree = path.join(f.root, ".worktree/i8");
        mkdirSync(path.dirname(worktree), {recursive: true});
        git(f.root, "worktree", "add", "-qb", "issue/8-hooks", worktree);
        writeFileSync(path.join(f.root, "project-hooks.mjs"), "throw new Error('wrong managing-root module');");
        writeFileSync(path.join(worktree, "project-hooks.mjs"), `export const commandPresets = {frontend: () => ({mode: 'hook', hook: 'build'})}; export function build() {}`);
        const file = save(worktree, declaration(".worktree/i8/project-hooks.mjs"));
        const config = await loadProjectConfiguration(file, {managementRoot: f.root});
        expect(config.commands).toEqual([{id: "assets", operation: "devDependencies", mode: "hook", hook: "build"}]);
        const missing = save(worktree, declaration(".worktree/i8/missing-export.mjs"));
        writeFileSync(path.join(worktree, "missing-export.mjs"), `export const commandPresets = {frontend: () => ({mode: 'hook', hook: 'build'})};`);
        await expect(loadProjectConfiguration(missing, {managementRoot: f.root})).rejects.toThrow("Missing project hook export: build");
    });

    it("expands a v2 neutral adapter declaration once without invoking its operation", async () => {
        const f = await projectRuntime(), trace = path.join(f.root, "declaration-trace");
        const executed = path.join(f.root, "operation-executed");
        writeFileSync(path.join(f.root, "neutral.mjs"), `import fs from 'node:fs';
            fs.appendFileSync(${JSON.stringify(trace)}, 'import\\n');
            export const commandPresets = {frontend: project => {
                if (project.version !== 2 || !Object.isFrozen(project)) throw new Error('Invalid static context');
                fs.appendFileSync(${JSON.stringify(trace)}, 'preset\\n');
                return {mode: 'hook', hook: 'build'};
            }};
            export function build() { fs.writeFileSync(${JSON.stringify(executed)}, 'executed'); }
        `);
        const data = {...declaration("neutral.mjs"), version: 2};
        const config = await loadProjectConfiguration(save(f.root, data), {managementRoot: f.root, launcherName: "bin/fixture"});
        expect(config.launcherName).toBe("bin/fixture");
        expect(config.commands).toEqual([{id: "assets", operation: "devDependencies", mode: "hook", hook: "build"}]);
        expect(readFileSync(trace, "utf8")).toBe("import\npreset\n");
        expect(existsSync(executed)).toBe(false);
        expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
    });

    it.each([1, 2])("rejects a v%s external symlink before module side effects", async version => {
        const f = await projectRuntime(), marker = path.join(f.root, "imported");
        const external = path.join(f.remote, "external.mjs");
        writeFileSync(external, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'wrong'); export const commandPresets = {};`);
        symlinkSync(external, path.join(f.root, "escape.mjs"));
        const file = save(f.root, {...declaration("escape.mjs"), version});
        await expect(loadProjectConfiguration(file, {managementRoot: f.root})).rejects.toThrow("inside the managing checkout");
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
    });

    it.each([void 0, "missing.mjs", "../outside.mjs"])("rejects absent or unsafe module %s", async module => {
        const f = await projectRuntime(), data = declaration(module);
        if (module === void 0) { delete data.hooks; }
        await expect(loadProjectConfiguration(save(f.root, data), {managementRoot: f.root})).rejects.toThrow("$.hooks");
    });

    it.each(["export const other = {};", "export const commandPresets = {};",
        "export const commandPresets = {frontend: () => ({mode: 'service', args: ['build']})};"])("rejects incomplete module %s", async source => {
        const f = await projectRuntime(); writeFileSync(path.join(f.root, "project-hooks.mjs"), source);
        await expect(loadProjectConfiguration(save(f.root, declaration("project-hooks.mjs")), {managementRoot: f.root})).rejects.toThrow("$.commands[0]");
        expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
    });
});

describe("project hook process and initialization contract", {timeout: 30_000}, () => {
    it("uses v1 hook profiles for both model inspection and execution", async () => {
        const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [hook],
            stack: {profiles: {dev: ["base"], test: []}}});
        writeFileSync(path.join(f.root, "project-hooks.mjs"), `export async function install({compose}) {
            await compose(["--profile", "tools", "config", "--services"]);
            await compose(["--profile=tools", "up", "-d"]);
        }`);
        await f.prepare();
        await f.engine.run("up", 7);
        const calls = f.execute.mock.calls.filter(([binary, args]) => binary === "docker" && args.includes("tools"));
        for (const suffix of [["config", "--services"], ["config", "--format", "json"], ["up", "-d"]]) {
            const call = calls.find(([, args]) => args.slice(-suffix.length).join(" ") === suffix.join(" "));
            expect(call?.[1].slice(-suffix.length - 4)).toEqual(["--profile", "base", "--profile", "tools", ...suffix]);
            expect(call[2].env.COMPOSE_PROFILES).toBe("base,tools");
        }
    });

    it.each([false, true])("holds the actual issue lease until context.run exits, including hook failure=%s", async fail => {
        const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [hook,
            {id: "after-hook", operation: "devDependencies", mode: "host", args: [process.execPath, "-e", "require('node:fs').writeFileSync('after-hook', 'done')"], completion: "done", resume: "repeat"}]});
        const started = path.join(f.root, "child-started"), release = path.join(f.root, "child-release"), output = path.join(f.root, "hook-context.json");
        const childScript = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.stdout.write('child finished'); } }, 10);`;
        writeFileSync(path.join(f.root, "project-hooks.mjs"), `import fs from 'node:fs';
export async function install(context) {
    context.assertActive();
    const state = JSON.parse(fs.readFileSync(context.managementRoot + '/.worktree/state/environments.json')).environments.find(item => item.issue === 7);
    fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({keys: Object.keys(context).sort(), issue: context.issue, kind: context.kind, step: context.step, worktree: context.worktree, managementRoot: context.managementRoot, variables: context.variables, initialization: state.initialization.dev}));
    const task = context.run(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(childScript)}]);
    ${fail ? "throw new Error('hook failed while child is active');" : "const result = await task; if (result.code !== 0 || result.stdout !== 'child finished') { throw new Error('bad run result'); } await context.compose(['exec', '-T', 'app', 'true']); return 'ignored';"}
}
`);
        await f.prepare();
        let settled = false;
        const operation = f.engine.run("up", 7).then(value => { settled = true; return {value}; }, error => { settled = true; return {error}; });
        try {
            await vi.waitFor(() => expect(existsSync(started)).toBe(true), {timeout: 10_000});
            const captured = JSON.parse(readFileSync(output, "utf8"));
            expect(captured.keys).toEqual(["assertActive", "compose", "issue", "kind", "log", "managementRoot", "run", "step", "variables", "volumeAt", "worktree"]);
            expect(captured).toMatchObject({issue: 7, kind: "dev", step: "project-hook", worktree: f.worktree, managementRoot: f.root, variables: {alias: "i7", projectName: "synthetic-i7-dev"}, initialization: {status: "in-progress", stage: "project-hook"}});
            expect(spawnSync("flock", ["-n", f.engine.modules.registry.issueLock(f.engine.paths, 7), "true"]).status).toBe(1);
            expect(settled).toBe(false);
            expect(f.record().initialization.dev).toMatchObject({status: "in-progress", stage: "project-hook"});
        } finally { writeFileSync(release, "release"); }
        const result = await operation;
        expect(spawnSync("flock", ["-n", f.engine.modules.registry.issueLock(f.engine.paths, 7), "true"]).status).toBe(0);
        if (fail) {
            expect(result.error.message).toContain("hook failed while child is active");
            expect(f.record().initialization.dev).toMatchObject({status: "failed", lastFailedStage: "project-hook"});
            expect(existsSync(path.join(f.worktree, "after-hook"))).toBe(false);
        } else {
            expect(result.error).toBeUndefined();
            expect(f.record().initialization.dev).toMatchObject({status: "ready", stage: "complete"});
            expect(existsSync(path.join(f.worktree, "after-hook"))).toBe(true);
        }
    });

    it("waits for forgotten run promises and expires the context after the hook returns", async () => {
        const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [hook]});
        const delayed = path.join(f.root, "expired-context");
        writeFileSync(path.join(f.root, "project-hooks.mjs"), `import fs from 'node:fs';
export function install(context) {
    context.run(${JSON.stringify(process.execPath)}, ['-e', "process.exit(4)"]);
    setTimeout(() => { try { context.assertActive(); } catch (error) { fs.writeFileSync(${JSON.stringify(delayed)}, error.message); } }, 20);
}
`);
        await f.prepare();
        await expect(f.engine.run("up", 7)).rejects.toThrow("failed at project-hook");
        expect(f.record().initialization.dev).toMatchObject({status: "failed", lastFailedStage: "project-hook"});
        await vi.waitFor(() => expect(existsSync(delayed)).toBe(true));
        expect(readFileSync(delayed, "utf8")).toContain("no longer active");
    });
});

it("loads composeBase from the verified v2 module with the explicit declaration", async () => {
    const f = await projectRuntime();
    const file = path.join(f.root, "custom.json");
    const config = {version: 2, namespace: "selected", git: {baseRef: "origin/main"}, hooks: {module: "base.mjs"}};
    writeFileSync(file, JSON.stringify(config));
    writeFileSync(path.join(f.root, "base.mjs"), "export function composeBase(input) { return input.namespace; }");
    const selected = await loadProjectConfiguration(file, {managementRoot: f.root});
    expect(selected.composeBase(selected.composeDeclaration, {})).toBe("selected");
    config.hooks.module = "outside.mjs";
    symlinkSync(fileURLToPath(import.meta.url), path.join(f.root, config.hooks.module));
    writeFileSync(file, JSON.stringify(config));
    await expect(loadProjectConfiguration(file, {managementRoot: f.root})).rejects.toThrow("inside the managing checkout");
});
