import {mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import os from "node:os";
import path from "node:path";
import {afterEach, describe, expect, it} from "vitest";

import {
    collectWorkingTreeState,
    fingerprintDirtyFile,
} from "../../../.agents/skills/qa-run/scripts/run-matrix/change-detection/working-tree.mjs";
import {detectChangedFilesFromSnapshot} from "../../../.agents/skills/qa-run/scripts/run-matrix/change-detection/snapshot.mjs";

const tempRoots = [];

function createTempRoot() {
    const root = mkdtempSync(path.join(os.tmpdir(), "qa-run-working-tree-"));
    tempRoots.push(root);
    return root;
}

function runGit(root, args) {
    const result = spawnSync("git", args, {cwd: root, encoding: "utf-8"});
    if (result.status !== 0) {
        throw new Error(result.stderr || `git ${args.join(" ")} failed`);
    }
    return result.stdout.trim();
}

function initRepository(root) {
    runGit(root, ["init", "-q"]);
}

function commitAll(root) {
    runGit(root, ["add", "."]);
    runGit(root, ["-c", "user.name=QA", "-c", "user.email=qa@example.test", "commit", "-q", "-m", "fixture"]);
}

function replaceSymlink(linkPath, target) {
    unlinkSync(linkPath);
    symlinkSync(target, linkPath);
}

afterEach(() => {
    while (tempRoots.length > 0) {
        const tempRoot = tempRoots.pop();
        rmSync(tempRoot, {force: true, recursive: true});
    }
});

describe("working tree change detection", () => {
    it("keeps an untracked symlink to a directory in the snapshot", () => {
        const root = createTempRoot();
        initRepository(root);
        mkdirSync(path.join(root, "plugins"));
        symlinkSync("plugins", path.join(root, "link"));

        const state = collectWorkingTreeState(root);

        expect(state.files.link).toEqual({exists: true, hash: expect.any(String)});
    });

    it("fingerprints symlinks without following targets and detects replacement", () => {
        const root = createTempRoot();
        writeFileSync(path.join(root, "first.txt"), "same\n", "utf-8");
        writeFileSync(path.join(root, "second.txt"), "same\n", "utf-8");
        symlinkSync("first.txt", path.join(root, "file-link"));
        symlinkSync("missing.txt", path.join(root, "broken-link"));

        const firstTarget = fingerprintDirtyFile(root, "file-link");
        expect(firstTarget).toEqual({exists: true, hash: expect.any(String)});
        expect(fingerprintDirtyFile(root, "broken-link")).toEqual({exists: true, hash: expect.any(String)});

        writeFileSync(path.join(root, "first.txt"), "changed\n", "utf-8");
        expect(fingerprintDirtyFile(root, "file-link")).toEqual(firstTarget);

        replaceSymlink(path.join(root, "file-link"), "second.txt");
        const secondTarget = fingerprintDirtyFile(root, "file-link");
        expect(secondTarget.exists).toBe(true);
        expect(secondTarget.hash).not.toBe(firstTarget.hash);

        unlinkSync(path.join(root, "file-link"));
        writeFileSync(path.join(root, "file-link"), "second.txt", "utf-8");
        const replaced = fingerprintDirtyFile(root, "file-link");
        expect(replaced).toEqual({exists: true, hash: expect.any(String)});
        expect(replaced.hash).not.toBe(secondTarget.hash);

        unlinkSync(path.join(root, "broken-link"));
        expect(fingerprintDirtyFile(root, "broken-link")).toEqual({exists: false, hash: null});
    });

    it("preserves regular file hashing and missing file detection", () => {
        const root = createTempRoot();
        writeFileSync(path.join(root, "regular.txt"), "one\n", "utf-8");
        const initial = fingerprintDirtyFile(root, "regular.txt");
        expect(initial).toEqual({exists: true, hash: expect.any(String)});

        writeFileSync(path.join(root, "regular.txt"), "two\n", "utf-8");
        const modified = fingerprintDirtyFile(root, "regular.txt");
        expect(modified.exists).toBe(true);
        expect(modified.hash).not.toBe(initial.hash);

        unlinkSync(path.join(root, "regular.txt"));
        expect(fingerprintDirtyFile(root, "regular.txt")).toEqual({exists: false, hash: null});
        expect(fingerprintDirtyFile(root, "absent.txt")).toEqual({exists: false, hash: null});
    });

    it("detects tracked symlink retargeting and deletion", () => {
        const root = createTempRoot();
        initRepository(root);
        writeFileSync(path.join(root, "first.txt"), "same\n", "utf-8");
        writeFileSync(path.join(root, "second.txt"), "same\n", "utf-8");
        writeFileSync(path.join(root, "third.txt"), "same\n", "utf-8");
        symlinkSync("first.txt", path.join(root, "tracked-link"));
        commitAll(root);

        replaceSymlink(path.join(root, "tracked-link"), "second.txt");
        const retargeted = collectWorkingTreeState(root);
        expect(retargeted.files["tracked-link"]).toEqual({exists: true, hash: expect.any(String)});

        replaceSymlink(path.join(root, "tracked-link"), "third.txt");
        const retargetedAgain = collectWorkingTreeState(root);
        expect(retargetedAgain.files["tracked-link"].hash).not.toBe(retargeted.files["tracked-link"].hash);
        expect(detectChangedFilesFromSnapshot(retargetedAgain, retargeted)).toEqual(["tracked-link"]);

        unlinkSync(path.join(root, "tracked-link"));
        const deleted = collectWorkingTreeState(root);
        expect(deleted.files["tracked-link"]).toEqual({exists: false, hash: null});
        expect(detectChangedFilesFromSnapshot(deleted, retargetedAgain)).toEqual(["tracked-link"]);
    });
});
