import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {spawnSync} from "../../helpers/bounded-spawn-sync.mjs";
import {assertStorageLayout, resolveArtifactCacheRoot} from "../../../.agents/skills/_shared/scripts/artifact-path.mjs";
import {resolveCacheRoot} from "../../../.agents/skills/agent-cache-clear/scripts/clear.mjs";
import {getCacheRoot} from "../../../.agents/skills/qa-run/scripts/run-matrix/shared/paths.mjs";
import {defaultAnalysisDir} from "../../../.agents/skills/opencode-workflow-economics/scripts/owe.mjs";

const CLI = fileURLToPath(new URL("../../../.agents/skills/_shared/scripts/artifact-path.mjs", import.meta.url));
const roots = [];
function project(configuration) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact cache project-"));
    roots.push(root);
    spawnSync("git", ["init", "-q"], {cwd: root});
    fs.writeFileSync(path.join(root, ".gitignore"), "*.local.json\n");
    fs.mkdirSync(path.join(root, "src"));
    if (configuration !== undefined) { writeSharedSettings(root, {paths: {cache: configuration}}); }
    return root;
}
afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) { fs.rmSync(root, {recursive: true, force: true}); }
});

describe("project cache resolver", () => {

    it("resolves without running Bash, reading env or using temporary files", () => {
        const root = project("local");
        fs.writeFileSync(path.join(root, ".env"), "exit 3\n");
        vi.stubEnv("TMPDIR", path.join(root, "missing-tmp"));
        vi.stubEnv("PATH", "");
        expect(resolveArtifactCacheRoot(root)).toBe(path.join(root, "local"));
    });

    it.each([
        ["local cache", "local cache"],
        [undefined, "var/agent/cache"],
        ["", "var/agent/cache"],
    ])("uses project configuration or its default, ignoring inherited cache: %s", (configuration, expected) => {
        const root = project(configuration);
        vi.stubEnv("CACHE_PATH", "/another-environment/cache");
        vi.stubEnv("OWC_PATH", "");
        const originalCwd = process.cwd();
        const expectedRoot = path.join(root, expected);
        expect(resolveArtifactCacheRoot(path.join(root, "src"))).toBe(expectedRoot);
        expect(assertStorageLayout({cwd: root}).cacheRoot).toBe(expectedRoot);
        expect(resolveCacheRoot(undefined, root).absolute).toBe(expectedRoot);
        expect(getCacheRoot(root)).toBe(expectedRoot);
        expect(defaultAnalysisDir(root)).toBe(path.join(expectedRoot, "owc"));
        const result = spawnSync(process.execPath, [CLI, "cache-root"], {cwd: path.join(root, "src"), encoding: "utf8"});
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe(`${expectedRoot}\n`);
        expect(result.stderr).toBe("");
        expect(process.cwd()).toBe(originalCwd);
        expect(process.env.CACHE_PATH).toBe("/another-environment/cache");
        expect(process.env.UNRELATED_VALUE).toBeUndefined();
    });

    it("isolates two checkouts and restores the team value after a private override", () => {
        const first = project("team");
        const second = project("other");
        vi.stubEnv("CACHE_PATH", "parent-cache");
        fs.writeFileSync(path.join(first, ".env.test"), "CACHE_PATH=wrong\n");
        const file = writeSharedSettings(first, {paths: {cache: "private"}}, true);
        for (const env of ["test", "dev"]) {
            vi.stubEnv("APP_ENV", env);
            expect(resolveArtifactCacheRoot(first)).toBe(path.join(first, "private"));
            expect(resolveArtifactCacheRoot(second)).toBe(path.join(second, "other"));
        }
        fs.unlinkSync(file);
        expect(resolveArtifactCacheRoot(first)).toBe(path.join(first, "team"));
        expect(process.env.CACHE_PATH).toBe("parent-cache");
        expect(assertStorageLayout({cwd: first, cachePath: "explicit"}).cacheRoot).toBe(path.join(first, "explicit"));
        expect(() => assertStorageLayout({cwd: first, cachePath: "../outside"})).toThrow();
    });

    it("rejects malformed configuration instead of silently clearing the default", () => {
        const root = project("cache");
        fs.writeFileSync(path.join(root, ".agents/config/_shared.json"), "{");
        expect(() => resolveArtifactCacheRoot(root)).toThrow(/INVALID_JSON/);
    });

    it.each(["../outside", "/outside/cache", ".", "var/agent", "var/agent/task-plan", "docs/plans/nested"])(
        "rejects unsafe project cache %s in the API, qa-run and CLI", (cachePath) => {
            const root = project(cachePath);
            expect(() => resolveArtifactCacheRoot(root)).toThrow(expect.objectContaining({code: "INVALID_CACHE_DIRECTORY"}));
            expect(() => getCacheRoot(root)).toThrow(expect.objectContaining({code: "INVALID_CACHE_DIRECTORY"}));
            const result = spawnSync(process.execPath, [CLI, "cache-root"], {cwd: root, encoding: "utf8"});
            expect(result.status).toBe(1);
            expect(result.stdout).toBe("");
            expect(result.stderr).toContain("INVALID_CACHE_DIRECTORY");
        },
    );

    it("rechecks physical boundaries on each read", () => {
        const root = project("cache");
        expect(resolveArtifactCacheRoot(root)).toBe(path.join(root, "cache"));
        fs.mkdirSync(path.join(root, "target"));
        fs.symlinkSync(path.join(root, "target"), path.join(root, "cache"));
        expect(() => resolveArtifactCacheRoot(root)).toThrow(/symlinks/);
    });
});
