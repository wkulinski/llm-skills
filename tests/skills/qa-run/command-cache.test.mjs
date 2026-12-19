import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, describe, expect, it} from "vitest";

import {
    buildCachedCommandResult,
    buildCommandCacheFingerprint,
    prepareCommandCache,
    readCommandCache,
    writeCachedCommandLogs,
} from "../../../.agents/skills/qa-run/scripts/run-matrix/cache/command-cache.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const tempRoots = [];

afterEach(() => {
    while (tempRoots.length > 0) {
        const tempRoot = tempRoots.pop();
        rmSync(tempRoot, {force: true, recursive: true});
    }
    delete process.env.QA_RUN_CACHE_TEST_ENV;
});

describe("run-matrix command cache", () => {
    it("keeps cache disabled for point and partial scopes and enabled for full delta reruns", () => {
        const section = {
            cache: {enabled: true, envKeys: []},
            name: "CACHE_CHANGED",
            resolvedPatterns: {includeGitVisible: false, patternSets: [], patterns: ["qa-run-no-such-dir/**"]},
        };
        const command = {cmd: "node -e \"console.log('ok')\""};
        const config = {raw: {sectionOrder: ["CACHE_CHANGED"]}};

        for (const scope of ["point", "partial"]) {
            expect(prepareCommandCache(repoRoot, section, command, config, {rerunReason: "post-fix-delta", scope})).toEqual({enabled: false});
        }
        expect(prepareCommandCache(repoRoot, section, command, config, {rerunReason: "post-fix-delta", scope: "full"}).enabled).toBe(true);
        expect(prepareCommandCache(repoRoot, section, command, config, {rerunReason: "post-fix-delta"}).enabled).toBe(true);
    });

    it("fingerprints command, env, patterns, matrix, and input files", () => {
        const repoTempRoot = mkdtempSync(path.join(repoRoot, "qa-run-cache-unit-"));
        tempRoots.push(repoTempRoot);
        const repoTempName = path.basename(repoTempRoot);
        const inputPath = path.join(repoTempRoot, "input.txt");
        writeFileSync(inputPath, "first\n", "utf-8");
        process.env.QA_RUN_CACHE_TEST_ENV = "first-env";

        const section = {
            cache: {
                envKeys: ["QA_RUN_CACHE_TEST_ENV"],
            },
            name: "CACHE_CHANGED",
            resolvedPatterns: {
                includeGitVisible: false,
                patternSets: ["unit-set"],
                patterns: [`${repoTempName}/**/*.txt`],
            },
        };
        const command = {
            cmd: "node -e \"console.log('ok')\"",
        };
        const config = {
            raw: {
                sectionOrder: ["CACHE_CHANGED"],
            },
        };

        const first = buildCommandCacheFingerprint(repoRoot, section, command, config);
        writeFileSync(inputPath, "second\n", "utf-8");
        const second = buildCommandCacheFingerprint(repoRoot, section, command, config);

        expect(first.patterns).toEqual([`${repoTempName}/**/*.txt`]);
        expect(first.patternSets).toEqual(["unit-set"]);
        expect(first.cacheKey).not.toBe(second.cacheKey);
        expect(first.inputFilesHash).not.toBe(second.inputFilesHash);
        expect(first.envHash).toBe(second.envHash);
    });

    it("fingerprints symlinked inputs by target path and target file content", () => {
        const repoTempRoot = mkdtempSync(path.join(repoRoot, "qa-run-cache-unit-"));
        tempRoots.push(repoTempRoot);
        const outsideRoot = mkdtempSync(path.join(os.tmpdir(), "qa-run-cache-target-"));
        tempRoots.push(outsideRoot);
        const repoTempName = path.basename(repoTempRoot);
        const firstTarget = path.join(outsideRoot, "first.txt");
        const secondTarget = path.join(outsideRoot, "second.txt");
        const targetDir = path.join(outsideRoot, "dir");
        const linkPath = path.join(repoTempRoot, "input.txt");
        writeFileSync(firstTarget, "same\n", "utf-8");
        writeFileSync(secondTarget, "same\n", "utf-8");
        mkdirSync(targetDir);
        symlinkSync(firstTarget, linkPath);

        const section = {
            cache: {envKeys: []},
            name: "CACHE_CHANGED",
            resolvedPatterns: {includeGitVisible: false, patternSets: [], patterns: [`${repoTempName}/**/*.txt`]},
        };
        const command = {cmd: "node -e \"console.log('ok')\""};
        const config = {raw: {sectionOrder: ["CACHE_CHANGED"]}};
        const fingerprint = () => buildCommandCacheFingerprint(repoRoot, section, command, config).cacheKey;

        const initial = fingerprint();
        expect(fingerprint()).toBe(initial);

        writeFileSync(firstTarget, "changed\n", "utf-8");
        const contentChanged = fingerprint();
        expect(contentChanged).not.toBe(initial);

        writeFileSync(firstTarget, "same\n", "utf-8");
        unlinkSync(linkPath);
        symlinkSync(secondTarget, linkPath);
        const retargeted = fingerprint();
        expect(retargeted).not.toBe(initial);

        unlinkSync(linkPath);
        symlinkSync(targetDir, linkPath);
        const directoryLink = fingerprint();
        expect(directoryLink).not.toBe(retargeted);

        unlinkSync(linkPath);
        symlinkSync(path.join(outsideRoot, "missing.txt"), linkPath);
        const missingLink = fingerprint();
        expect(missingLink).not.toBe(directoryLink);

        unlinkSync(linkPath);
        symlinkSync("loop-b", path.join(repoTempRoot, "loop-a"));
        symlinkSync("loop-a", path.join(repoTempRoot, "loop-b"));
        symlinkSync("loop-a", linkPath);
        const cyclicLink = fingerprint();
        expect(cyclicLink).not.toBe(missingLink);
        expect(fingerprint()).toBe(cyclicLink);
    });

    it("ignores invalid cache files and builds cache-hit results", () => {
        const tempRoot = mkdtempSync(path.join(os.tmpdir(), "qa-run-cache-unit-"));
        tempRoots.push(tempRoot);
        const cachePath = path.join(tempRoot, "cache.json");
        const commandCache = {
            fingerprint: {
                cacheKey: "expected-cache-key",
            },
            path: cachePath,
        };
        writeFileSync(cachePath, JSON.stringify({
            fingerprint: {
                cacheKey: "different-cache-key",
            },
            status: "PASS",
            version: 1,
        }), "utf-8");

        expect(readCommandCache(commandCache)).toBeNull();

        const cacheHit = {
            artifactsDir: "previous/artifacts",
            completedAt: "2026-01-01T00:00:00.000Z",
            fingerprint: {
                cacheKey: "expected-cache-key",
            },
            mutatedInputs: true,
            stderrLog: "previous.stderr.log",
            stdoutLog: "previous.stdout.log",
        };
        const result = buildCachedCommandResult("CACHE_CHANGED", {
            cmd: "node -e ok",
            output: {
                parser: "generic-tail",
            },
        }, cacheHit, {
            stderrLog: "current.stderr.log",
            stdoutLog: "current.stdout.log",
        });

        expect(result.status).toBe("SKIP-CACHED");
        expect(result.cache).toEqual(expect.objectContaining({
            cacheKey: "expected-cache-key",
            hit: true,
            mutatedInputs: true,
            previousStdoutLog: "previous.stdout.log",
        }));
    });

    it("writes stable cache-hit log contents", () => {
        const tempRoot = mkdtempSync(path.join(os.tmpdir(), "qa-run-cache-unit-"));
        tempRoots.push(tempRoot);
        const stdoutPath = path.join(tempRoot, "stdout.log");
        const stderrPath = path.join(tempRoot, "stderr.log");

        writeCachedCommandLogs({
            stderrAbsPath: stderrPath,
            stdoutAbsPath: stdoutPath,
        }, {
            artifactsDir: "previous/artifacts",
            completedAt: "2026-01-01T00:00:00.000Z",
            fingerprint: {
                cacheKey: "cache-key",
            },
            mutatedInputs: false,
            stderrLog: "previous.stderr.log",
            stdoutLog: "previous.stdout.log",
        });

        expect(readFileSync(stdoutPath, "utf-8")).toBe([
            "SKIP-CACHED",
            "previous_pass=2026-01-01T00:00:00.000Z",
            "previous_artifacts=previous/artifacts",
            "previous_stdout=previous.stdout.log",
            "previous_stderr=previous.stderr.log",
            "cache_key=cache-key",
            "mutated_inputs=0",
            "",
        ].join("\n"));
        expect(readFileSync(stderrPath, "utf-8")).toBe("");
    });
});
