import {spawnSync} from "../../../../_shared/scripts/file-process.mjs";
import {lstatSync, readFileSync, readlinkSync, statSync} from "node:fs";
import path from "node:path";

import {requireRepositoryRoot} from "../../../../_shared/scripts/repo-root.mjs";
import {SNAPSHOT_VERSION} from "./snapshot.mjs";
import {hashBuffer, hashJson} from "../shared/hashing.mjs";

export function run(command, args, options = {}) {
    return spawnSync(command, args, {
        encoding: "utf-8",
        ...options,
    });
}

export function getRepoRoot() {
    return requireRepositoryRoot();
}

export function gitLines(repoRoot, args) {
    const result = run("git", args, {cwd: repoRoot});
    if (result.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed.`);
    }
    return result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}

export function detectChangedFiles(repoRoot) {
    const trackedUnstaged = gitLines(repoRoot, [
        "diff",
        "--name-only",
        "--diff-filter=ACDMRTUXB",
    ]);
    const trackedStaged = gitLines(repoRoot, [
        "diff",
        "--cached",
        "--name-only",
        "--diff-filter=ACDMRTUXB",
    ]);
    const untracked = gitLines(repoRoot, ["ls-files", "--others", "--exclude-standard"]);

    return [...new Set([...trackedUnstaged, ...trackedStaged, ...untracked])].sort();
}

function readStatsOrNull(readStats, absPath) {
    try {
        return readStats(absPath);
    } catch (error) {
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
            return null;
        }
        throw error;
    }
}

function readSymlinkTargetFileHash(absPath) {
    try {
        const targetStats = statSync(absPath);
        return targetStats.isFile() ? hashBuffer(readFileSync(absPath)) : null;
    } catch (error) {
        // A cyclic link chain cannot resolve to a regular file; treat it like a dangling link.
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")) {
            return null;
        }
        throw error;
    }
}

/**
 * Symlinks are fingerprinted by their stored target path. With
 * includeSymlinkTargetContent, a link to a regular file also includes the
 * target file content, so callers can react to edits behind the link.
 */
export function fingerprintDirtyFile(repoRoot, filePath, options = {}) {
    const absPath = path.join(repoRoot, filePath);
    const stats = readStatsOrNull(lstatSync, absPath);
    if (!stats) {
        return {
            exists: false,
            hash: null,
        };
    }

    if (stats.isSymbolicLink()) {
        const target = readlinkSync(absPath, {encoding: "utf-8"});
        const material = {target, type: "symlink"};
        if (options.includeSymlinkTargetContent) {
            material.targetContentHash = readSymlinkTargetFileHash(absPath);
        }
        return {
            exists: true,
            hash: hashJson(material),
        };
    }

    const content = readFileSync(absPath);
    return {
        exists: true,
        hash: hashBuffer(content),
    };
}

export function collectWorkingTreeState(repoRoot) {
    const files = detectChangedFiles(repoRoot);
    const snapshotFiles = {};

    for (const filePath of files) {
        snapshotFiles[filePath] = fingerprintDirtyFile(repoRoot, filePath);
    }

    return {
        version: SNAPSHOT_VERSION,
        createdAt: new Date().toISOString(),
        files: snapshotFiles,
        repoRoot,
    };
}
