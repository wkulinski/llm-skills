import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createPhpactor} from "../../../.agents/skills/_shared/scripts/multienv/phpactor.mjs";

const temporary = [];
function project() {
    const root = mkdtempSync(path.join(tmpdir(), "phpactor-"));
    temporary.push(root);
    writeFileSync(path.join(root, ".phpactor.json"), "{}");
    return root;
}
afterEach(() => temporary.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));

describe("Phpactor command preparation", () => {
    it("keeps explicit trust and diagnostics available without admitting an untrusted refactor", async () => {
        const root = project();
        const runIndexProcess = vi.fn(async () => ({code: 0}));
        const exec = vi.fn(async command => ({stdout: command === "bash" ? "phpactor" : '{"core.trusted":false}'}));
        const phpactor = createPhpactor({exec: {exec}, lock: {}, index_control: {runIndexProcess},
            git: {gitOptional: () => root, worktreeList: () => [{path: root}]}});
        const launch = args => phpactor.launch({main: path.dirname(root)}, root, args);
        const diagnostics = [
            [], ["--version"], ["config:dump", "--config-only"], ["config:trust", "--trust", "--no-interaction"],
            ["class:move", "--help"], ["class:move", "-h"], ["class:move", "--version"], ["--quiet", "status"],
            ["--verbose", "config:trust", "--trust", "--no-interaction"],
        ];
        for (const args of diagnostics) {
            await launch(args);
            expect(runIndexProcess).toHaveBeenLastCalledWith(root, "phpactor", "phpactor", ["--working-dir", root, ...args],
                expect.objectContaining({environment: expect.objectContaining({MULTIENV_AGENT_PROJECT_ROOT: root})}));
        }
        await expect(launch(["class:move", "src/A.php", "src/B.php"])).rejects.toThrow("trusted configuration");
        await expect(launch(["--verbose", "class:move", "src/A.php", "src/B.php"])).rejects.toThrow("trusted configuration");
        await expect(launch(["class:move", "--", "--help"])).rejects.toThrow("trusted configuration");
        await expect(launch(["--", "class:move", "--version"])).rejects.toThrow("trusted configuration");
        await expect(launch(["--config-extra=other", "status"])).rejects.toThrow("Configuration overrides");
        expect(runIndexProcess).toHaveBeenCalledTimes(diagnostics.length);
    });

    it("uses the caller's Git root and rejects a foreign Composer map before a standalone write", () => {
        const root = project();
        execFileSync("git", ["init", "-q", root]);
        const cwd = path.join(root, "src");
        mkdirSync(cwd);
        mkdirSync(path.join(root, "vendor/composer"), {recursive: true});
        writeSharedSettings(root, {tools: {binPath: root}});
        const command = path.join(root, "phpactor");
        writeFileSync(command, `#!/usr/bin/env node
const root = process.cwd();
if (process.argv[2] === "config:dump") {
    console.log(JSON.stringify({"core.trusted":true, "file_path_resolver.project_root":root,
        "core.project_config_candidates":[root+"/.phpactor.json"], "composer.class_maps_only":true, "core.min_memory_limit":1}));
} else {
    console.log(JSON.stringify([process.env.XDG_CONFIG_HOME, ...process.argv.slice(2)]));
    process.exitCode = 23;
}
`, {mode: 0o755});
        writeFileSync(path.join(root, "php"), `#!/bin/sh
case "$2" in
    *memory_limit*) echo -1 ;;
    *) printf '{"autoload_classmap.php":["%s"]}' "$MAPPING" ;;
esac
`, {mode: 0o755});
        const script = fileURLToPath(new URL("../../../.agents/skills/multienv/scripts/phpactor.mjs", import.meta.url));
        const run = mapping => spawnSync(process.execPath, [script, command, "class:move", "src/A.php", "src/B.php"], {
            cwd, encoding: "utf8", env: {PATH: process.env.PATH, BIN_PATH: root, MAPPING: mapping, XDG_CONFIG_HOME: "/foreign"},
        });
        const refused = run("/foreign/src/A.php");
        expect(refused.stderr).toContain("Foreign Composer autoload_classmap.php project mapping");
        expect(refused.status).toBe(1);
        expect(refused.stdout).toBe("");
        const local = run(path.join(cwd, "A.php"));
        expect(local.status, local.stderr).toBe(23);
        expect(JSON.parse(local.stdout)).toEqual([path.join(root, "var/agent/persistent/mcp/xdg/config"),
            "--working-dir", root, "class:move", path.join(cwd, "A.php"), path.join(cwd, "B.php")]);
    });
});
