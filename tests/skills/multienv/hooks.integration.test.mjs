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

    it("rejects an external symlink before module side effects", async () => {
        const f = await projectRuntime(), marker = path.join(f.root, "imported");
        const external = path.join(f.remote, "external.mjs");
        writeFileSync(external, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'wrong'); export const commandPresets = {};`);
        symlinkSync(external, path.join(f.root, "escape.mjs"));
        const file = save(f.root, declaration("escape.mjs"));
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
            expect(captured.keys).toEqual(["assertActive", "compose", "issue", "kind", "log", "managementRoot", "run", "step", "variables", "worktree"]);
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
