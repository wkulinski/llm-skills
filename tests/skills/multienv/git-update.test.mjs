import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import * as signals from "../../../.agents/skills/_shared/scripts/multienv/signals.mjs";
import {createGit} from "../../../.agents/skills/_shared/scripts/multienv/git.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
const commands = {exec};
const {fetchSnapshot, gitUpdateResult, headOid, operationState, updateIssueBranch, isAncestor} = createGit({
    signals,
    exec: {exec: (...args) => commands.exec(...args)},
}, syntheticConfiguration());

const roots = [];
const git = (cwd, ...args) => execFileSync("git", args, {cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
function fixture() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-git-update-"));
    roots.push(root);
    const origin = path.join(root, "origin.git"), main = path.join(root, "main"), issue = path.join(root, "issue");
    execFileSync("git", ["init", "--bare", origin], {stdio: "ignore"});
    execFileSync("git", ["init", "-b", "main", main], {stdio: "ignore"});
    git(main, "config", "user.name", "Fixture"); git(main, "config", "user.email", "fixture@example.com");
    const commit = (cwd, file, text) => {
        writeFileSync(path.join(cwd, file), text); git(cwd, "add", file); git(cwd, "commit", "-m", text);
        return headOid(cwd);
    };
    commit(main, "shared", "1\n");
    git(main, "remote", "add", "origin", origin); git(main, "push", "-u", "origin", "main");
    const branch = "issue/800-fixture";
    git(main, "worktree", "add", "-b", branch, issue, "HEAD");
    const publish = () => git(issue, "push", "-u", "origin", branch);
    const advance = () => { const sha = commit(main, "base", "main advanced\n"); git(main, "push", "origin", "main"); return sha; };
    const update = async () => {
        const snapshot = await fetchSnapshot(main), result = gitUpdateResult(); result.fetch = "ok";
        await updateIssueBranch(issue, snapshot, branch, result);
        return result;
    };
    return {root, main, issue, branch, commit, publish, advance, update};
}
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) { rmSync(root, {recursive: true, force: true}); } });

describe("safe issue branch update", () => {
    it("rebases onto the fresh pinned base and leaves other refs and user configuration unchanged", async () => {
        const f = fixture();
        const before = f.commit(f.issue, "feature", "issue change\n");
        f.publish(); git(f.main, "branch", "other-issue", before);
        git(f.main, "config", "rebase.updateRefs", "true");
        const base = f.advance(), result = await f.update();
        expect(result).toMatchObject({sync: "not_needed", rebase: "rebased", "head_before": before, "base_sha": base, continued: true, "force_with_lease_may_be_needed": true});
        expect(isAncestor(f.issue, base, headOid(f.issue))).toBe(true);
        expect(git(f.main, "rev-parse", "other-issue")).toBe(before);
        expect(git(f.main, "config", "rebase.updateRefs")).toBe("true");
        expect(readFileSync(path.join(f.issue, "feature"), "utf8")).toBe("issue change\n");
        const repeated = await f.update();
        expect(repeated).toMatchObject({rebase: "up_to_date", reason: "remote_patches_present", "head_after": result.head_after});
    });
    it("fast-forwards before rebasing even when the local branch has no issue commits", async () => {
        const f = fixture();
        f.commit(f.main, "remote-feature", "remote issue\n");
        git(f.main, "push", "origin", `HEAD:refs/heads/${f.branch}`);
        git(f.main, "reset", "--hard", "HEAD~1");
        const base = f.advance();
        const result = await f.update();
        expect(result).toMatchObject({sync: "fast_forward", rebase: "rebased", "base_sha": base});
        expect(readFileSync(path.join(f.issue, "remote-feature"), "utf8")).toBe("remote issue\n");
    });
    it.each(["staged", "unstaged", "untracked"])("skips every update for a %s file", async kind => {
        const f = fixture(), before = headOid(f.issue);
        f.advance();
        writeFileSync(path.join(f.issue, kind === "untracked" ? "new-file" : "shared"), "uncommitted\n");
        if (kind === "staged") { git(f.issue, "add", "shared"); }
        const result = await f.update();
        expect(result).toMatchObject({sync: "skipped", rebase: "skipped", reason: "dirty_worktree", "head_after": before, continued: true});
        expect(result.files).toHaveLength(1);
    });
    it("does not suggest a forced push when a dirty branch is only behind its remote", async () => {
        const f = fixture(); f.publish();
        f.commit(f.main, "remote-feature", "remote issue\n");
        git(f.main, "push", "origin", `HEAD:refs/heads/${f.branch}`); git(f.main, "reset", "--hard", "HEAD~1");
        writeFileSync(path.join(f.issue, "untracked"), "preserve\n");
        const before = headOid(f.issue), result = await f.update();
        expect(result).toMatchObject({sync: "skipped", reason: "dirty_worktree", "head_after": before, "force_with_lease_may_be_needed": false});
        expect(result.message).toContain("remote issue branch has newer commits");
        expect(result.message).not.toContain("force-with-lease");
    });
    it("reports divergence and preserves uncommitted files", async () => {
        const f = fixture();
        f.commit(f.issue, "local", "local\n");
        f.commit(f.main, "remote", "remote\n");
        git(f.main, "push", "origin", `HEAD:refs/heads/${f.branch}`);
        writeFileSync(path.join(f.issue, "untracked"), "preserve\n");
        const before = headOid(f.issue), status = git(f.issue, "status", "--porcelain");
        const result = await f.update();
        expect(result).toMatchObject({sync: "skipped", rebase: "skipped", reason: "remote_diverged", continued: true,
            files: ["untracked"], "head_after": before, "force_with_lease_may_be_needed": true});
        expect(result.message).toContain("diverged");
        expect(headOid(f.issue)).toBe(before); expect(git(f.issue, "status", "--porcelain")).toBe(status);
    });
    it("keeps a clean branch unchanged with a new unmatched remote commit after a previous local rebase", async () => {
        const f = fixture(); f.commit(f.issue, "feature", "feature\n"); f.publish();
        f.advance(); await f.update();
        git(f.main, "checkout", "-b", "remote-writer", `origin/${f.branch}`);
        f.commit(f.main, "remote-extra", "new remote work\n"); git(f.main, "push", "origin", `HEAD:${f.branch}`);
        const before = headOid(f.issue);
        expect(await f.update()).toMatchObject({sync: "skipped", rebase: "skipped", reason: "remote_diverged", continued: true});
        expect(headOid(f.issue)).toBe(before);
        expect(git(f.issue, "status", "--porcelain")).toBe("");
    });
    it("skips cumulative squash integration of two overlapping commits", async () => {
        const f = fixture();
        f.commit(f.issue, "shared", "2\n"); const before = f.commit(f.issue, "shared", "3\n");
        f.commit(f.main, "shared", "3\n"); git(f.main, "push", "origin", "main");
        const result = await f.update();
        expect(result).toMatchObject({rebase: "skipped", reason: "changes_already_in_base", "head_after": before, continued: true});
    });
    it("skips a branch containing a patch already in main", async () => {
        const f = fixture(); const patch = f.commit(f.issue, "feature", "patch\n");
        f.commit(f.issue, "extra", "extra\n");
        f.commit(f.main, "base-only", "unrelated base change\n");
        git(f.main, "cherry-pick", patch); git(f.main, "push", "origin", "main");
        const before = headOid(f.issue), result = await f.update();
        expect(result).toMatchObject({rebase: "skipped", reason: "patch_already_in_base", "head_after": before});
    });
    it("restores the clean pre-rebase head on conflict", async () => {
        const f = fixture(); const before = f.commit(f.issue, "shared", "issue\n");
        f.commit(f.main, "shared", "main\n"); git(f.main, "push", "origin", "main");
        const result = gitUpdateResult(), snapshot = await fetchSnapshot(f.main);
        await expect(updateIssueBranch(f.issue, snapshot, f.branch, result)).rejects.toThrow();
        expect(result).toMatchObject({rebase: "conflict", restored: true, continued: false, "head_after": before});
        expect(operationState(f.issue)).toEqual([]); expect(git(f.issue, "status", "--porcelain")).toBe("");
    });
    it.each(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge"])("leaves a foreign %s operation intact", async name => {
        const f = fixture(), directory = git(f.issue, "rev-parse", "--absolute-git-dir");
        writeFileSync(path.join(directory, name), headOid(f.issue));
        const before = headOid(f.issue);
        await expect(f.update()).rejects.toThrow("Existing Git operation");
        expect(headOid(f.issue)).toBe(before); expect(operationState(f.issue)).toContain(name);
    });
    it("prunes deleted issue refs and removes the force-with-lease warning", async () => {
        const f = fixture(); f.commit(f.issue, "feature", "feature\n"); f.publish(); f.advance();
        expect((await f.update()).force_with_lease_may_be_needed).toBe(true);
        git(f.main, "push", "origin", "--delete", f.branch);
        expect((await f.update()).force_with_lease_may_be_needed).toBe(false);
    });
    it("stops on unresolved index entries even without an operation marker", async () => {
        const f = fixture();
        writeFileSync(path.join(f.issue, "shared"), "stashed\n");
        git(f.issue, "stash", "push");
        const before = f.commit(f.issue, "shared", "conflict\n");
        expect(() => git(f.issue, "stash", "apply")).toThrow();
        expect(operationState(f.issue)).toEqual([]);
        await expect(f.update()).rejects.toThrow("unmerged files");
        expect(headOid(f.issue)).toBe(before);
        expect(git(f.issue, "status", "--porcelain")).toBe("UU shared");
    });
    it("does not use stale tracking refs after fetch fails", async () => {
        const f = fixture(), before = headOid(f.issue);
        git(f.main, "remote", "set-url", "origin", path.join(f.root, "missing.git"));
        await expect(f.update()).rejects.toThrow(); expect(headOid(f.issue)).toBe(before);
    });
    it("rejects an issue merge commit with its SHA", async () => {
        const f = fixture(), base = headOid(f.issue);
        f.commit(f.issue, "feature", "feature\n");
        git(f.main, "checkout", "-b", "side", base); f.commit(f.main, "side", "side\n");
        git(f.issue, "merge", "--no-ff", "side", "-m", "merge");
        const before = headOid(f.issue);
        await expect(f.update()).rejects.toThrow(before); expect(headOid(f.issue)).toBe(before);
    });
    it("retains an earlier successful remote fast-forward after a rebase conflict", async () => {
        const f = fixture();
        const remote = f.commit(f.main, "shared", "remote\n");
        git(f.main, "push", "origin", `HEAD:${f.branch}`);
        git(f.main, "reset", "--hard", "HEAD~1");
        f.commit(f.main, "shared", "base\n"); git(f.main, "push", "origin", "main");
        const result = gitUpdateResult(), snapshot = await fetchSnapshot(f.main);
        await expect(updateIssueBranch(f.issue, snapshot, f.branch, result)).rejects.toThrow();
        expect(result).toMatchObject({sync: "fast_forward", rebase: "conflict", restored: true, "rebase_head_before": remote, "head_after": remote});
        expect(readFileSync(path.join(f.issue, "shared"), "utf8")).toBe("remote\n");
    });
    it("aborts and skips when a commit becomes empty during replay", async () => {
        const f = fixture();
        f.commit(f.issue, "shared", "2\n");
        const before = f.commit(f.issue, "feature", "still unique\n");
        writeFileSync(path.join(f.main, "shared"), "2\n");
        writeFileSync(path.join(f.main, "base-extra"), "broader base commit\n");
        git(f.main, "add", "shared", "base-extra"); git(f.main, "commit", "-m", "broader integration"); git(f.main, "push", "origin", "main");
        const result = await f.update();
        expect(result).toMatchObject({rebase: "skipped", reason: "commit_became_empty", restored: true, "head_after": before, continued: true});
        expect(operationState(f.issue)).toEqual([]);
    });
    it("uses pinned SHAs even if shared tracking refs change after fetch", async () => {
        const f = fixture(); f.commit(f.issue, "feature", "feature\n");
        const base = f.advance(), snapshot = await fetchSnapshot(f.main);
        git(f.main, "update-ref", "refs/remotes/origin/main", "HEAD~1");
        const result = gitUpdateResult();
        await updateIssueBranch(f.issue, snapshot, f.branch, result);
        expect(result.base_sha).toBe(base); expect(isAncestor(f.issue, base, headOid(f.issue))).toBe(true);
    });
    it("reports an unsuccessful abort with the actual HEAD and retained operation", async () => {
        const f = fixture(); f.commit(f.issue, "shared", "issue\n");
        f.commit(f.main, "shared", "base\n"); git(f.main, "push", "origin", "main");
        const snapshot = await fetchSnapshot(f.main), result = gitUpdateResult();
        const original = commands.exec;
        vi.spyOn(commands, "exec").mockImplementation((command, args, options) => {
            if (command === "git" && args.includes("--abort")) { throw new Error("fixture abort denied"); }
            return original(command, args, options);
        });
        await expect(updateIssueBranch(f.issue, snapshot, f.branch, result)).rejects.toThrow("Restore failed");
        expect(result.restored).toBe(false); expect(result.head_after).toBe(headOid(f.issue));
        expect(operationState(f.issue)).toContain("rebase-merge");
    });
    it("distinguishes an invalid ancestry query from a negative answer", () => {
        const f = fixture();
        expect(() => isAncestor(f.issue, "missing-commit", "HEAD")).toThrow();
    });
});
