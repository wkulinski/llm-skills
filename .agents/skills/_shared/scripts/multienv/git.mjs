import { createHash } from "node:crypto";

import { execFileSync } from "node:child_process";

import { realpathSync, lstatSync, mkdirSync, existsSync } from "node:fs";

import path from "node:path";

import process from "node:process";


// Missing paths still need lexical comparison during worktree removal.
export function samePath(left, right) {
    return existsSync(left) && existsSync(right)
        ? realpathSync(left) === realpathSync(right)
        : path.resolve(left) === path.resolve(right);
}

export function managingCheckout(cwd, git = (root, ...args) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim()) {
    const common = realpathSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const main = path.dirname(common);
    if (path.basename(common) !== ".git" || realpathSync(git(main, "rev-parse", "--show-toplevel")) !== main) {
        throw new Error("Main checkout unavailable or unsupported Git layout.");
    }
    return main;
}

export function createGit(dependencies, configuration) {
    const {assertLocksHeld, isAborted} = dependencies.signals;
    const {exec} = dependencies.exec;


    // Repository tree listings and diffs can exceed Node's default 1 MiB buffer.
    const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

    const git = (cwd, ...args) => {
        assertLocksHeld();
        return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_GIT_OUTPUT_BYTES }).trim();
    };
    const gitRaw = (cwd, ...args) => {
        assertLocksHeld();
        return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_GIT_OUTPUT_BYTES });
    };
    const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

    function gitOptional(cwd, ...args) {
        try {
            return git(cwd, ...args);
        } catch {
            return null;
        }
    }

    function managementPaths(cwd, {create = true} = {}) {
        const main = managingCheckout(cwd, git);
        const state = path.join(main, `${configuration.worktreesDirectory}/state`);
        if (!create) {
            return {
                main,
                directory: state,
                templates: path.join(state, "templates"),
                locks: path.join(state, "locks"),
                worktrees: path.join(main, configuration.worktreesDirectory),
            };
        }
        const directory = safeDirectory(main, `${configuration.worktreesDirectory}/state`);
        return {
            main,
            directory,
            templates: safeDirectory(main, `${configuration.worktreesDirectory}/state/templates`),
            locks: safeDirectory(main, `${configuration.worktreesDirectory}/state/locks`),
            worktrees: path.join(main, configuration.worktreesDirectory),
        };
    }

    function ensureDirectory(directory) {
        try {
            mkdirSync(directory, { mode: 0o700 });
        } catch (error) {
            if (error.code !== "EEXIST") {
                throw error;
            }
        }
    }

    function safeDirectory(root, relative, {create = true} = {}) {
        let current = realpathSync(root);
        for (const part of relative.split("/")) {
            if (!part || part === "." || part === "..") {
                throw new Error("Unsafe management directory.");
            }
            current = path.join(current, part);
            if (create) { ensureDirectory(current); }
            const info = lstatSync(current, {throwIfNoEntry: false});
            if ((create && !info) || (info && !info.isDirectory())) {
                throw new Error("Management directories must be real directories, not symlinks.");
            }
        }
        return current;
    }

    function issueCommit(root, issue, branch = null) {
        if (!/^[1-9]\d*$/.test(String(issue))) {
            throw new Error("Issue must be a positive integer.");
        }
        const refs = git(root, "for-each-ref", "--format=%(refname)", "refs/heads/", "refs/remotes/origin/").split("\n");
        const matches = ref => configuration.matchesBranch(ref.replace(/^refs\/(?:heads|remotes\/origin)\//, ""), issue);
        const branches = [...new Set(refs.filter(matches).map(ref => ref.replace(/^refs\/(?:heads|remotes\/origin)\//, "")))];
        if (!branch && branches.length !== 1) {
            throw new Error("Expected exactly one issue branch. Select an existing matching branch with --branch.");
        }
        const selected = branch ?? branches[0];
        if (!branches.includes(selected)) { throw new Error("Selected branch does not exist or match the configured issue branch template."); }
        const ref = refs.includes(`refs/heads/${selected}`) ? `refs/heads/${selected}` : `refs/remotes/origin/${selected}`;
        return git(root, "merge-base", ref, `refs/remotes/${configuration.baseRef}`);
    }

    function issueBranches(root, issue) {
        const refs = git(root, "for-each-ref", "--format=%(refname)", "refs/heads/", "refs/remotes/origin/").split("\n");
        const matches = ref => configuration.matchesBranch(ref.replace(/^refs\/(?:heads|remotes\/origin)\//, ""), issue);
        const found = new Map();
        for (const ref of refs.filter(matches)) {
            const name = ref.replace(/^refs\/(?:heads|remotes\/origin)\//, "");
            const entry = found.get(name) ?? {name, local: false, remote: false};
            entry[ref.startsWith("refs/heads/") ? "local" : "remote"] = true;
            found.set(name, entry);
        }
        return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    function currentBranch(root) {
        return gitOptional(root, "symbolic-ref", "--quiet", "HEAD")?.replace(/^refs\/heads\//, "") ?? null;
    }

    function branchExists(root, branch) {
        try {
            git(root, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`);
            return true;
        } catch (error) {
            if (error.status === 1) { return false; }
            throw error;
        }
    }

    function remoteBranchTip(root, branch) {
        const ref = `refs/heads/${branch}`;
        const rows = git(root, "ls-remote", "--heads", "origin", ref).split("\n").filter(Boolean);
        if (!rows.length) { return null; }
        const [sha, name] = rows[0].split(/\s+/);
        if (rows.length !== 1 || name !== ref || !/^[0-9a-f]{40,64}$/.test(sha)) { throw new Error("Invalid remote branch response."); }
        return sha;
    }

    function remoteBranchExists(root, branch) {
        return remoteBranchTip(root, branch) !== null;
    }

    async function confirmedRemoteTip(root, branch) {
        const sha = remoteBranchTip(root, branch);
        if (sha && !gitOptional(root, "cat-file", "-t", sha)) {
            // Fetch the confirmed object without moving tracking refs or FETCH_HEAD.
            await exec("git", ["fetch", "--no-tags", "--no-write-fetch-head", "origin", sha], {cwd: root});
        }
        return sha;
    }

    /** True when the branch tracks a same-named origin branch, i.e. it was pushed
 * or checked out from origin. A never-pushed branch has no such upstream. */
    function tracksOwnRemoteBranch(root, branch) {
        return gitOptional(root, "config", "--get", `branch.${branch}.remote`) === "origin"
            && gitOptional(root, "config", "--get", `branch.${branch}.merge`) === `refs/heads/${branch}`;
    }

    function appendWorktree(entries, entry) {
        if (entry.path) {
            entries.push(entry);
        }
    }

    function worktreeList(root) {
        const output = git(root, "worktree", "list", "--porcelain");
        const entries = [];
        let current = {};
        for (const line of output.split("\n")) {
            if (!line) {
                appendWorktree(entries, current);
                current = {};
                continue;
            }
            const [key, ...rest] = line.split(" ");
            current[key === "worktree" ? "path" : key] = rest.join(" ");
        }
        appendWorktree(entries, current);
        return entries;
    }

    function branchWorktree(root, branch) {
        return worktreeList(root).find(entry => entry.branch === `refs/heads/${branch}`)?.path ?? null;
    }

    function fetch(root) {
        git(root, "fetch", "origin");
    }

    function fastForward(root, branch, target = configuration.baseRef) {
        git(root, "update-ref", `refs/heads/${branch}`, git(root, "rev-parse", target));
    }

    function isAncestor(root, ancestor, descendant) {
        try {
            git(root, "merge-base", "--is-ancestor", ancestor, descendant);
            return true;
        } catch (error) {
            if (error.status === 1) { return false; }
            throw error;
        }
    }

    // Read all tracking refs in one successful query: absence is distinct from a Git error.
    async function fetchSnapshot(root, {allowOffline = false} = {}) {
        const {code} = await exec("git", ["fetch", "--prune", "origin"], {cwd: root, allowFailure: allowOffline});
        if (code !== 0) {
            // Preserve the failed phase in the progress log. Signal exits must stop setup.
            if (allowOffline && code > 0 && code <= 128) { return {code}; }
            throw new Error(`git fetch failed (${code}).`);
        }
        const refs = new Map(git(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin/")
            .split("\n").filter(Boolean).map(line => line.split(" ")));
        const base = refs.get(`refs/remotes/${configuration.baseRef}`);
        if (!base) { throw new Error(`Missing ${configuration.baseRef} after fetch.`); }
        return {base, refs};
    }

    function gitUpdateResult() {
        return {fetch: "not_attempted", sync: "not_needed", rebase: "not_applicable", reason: null,
            "base_sha": null, "head_before": null, "head_after": null, "rebase_head_before": null,
            restored: null, files: [], continued: false, "force_with_lease_may_be_needed": false,
            message: "Branch update has not started."};
    }

    function operationState(root) {
        const directory = git(root, "rev-parse", "--absolute-git-dir");
        return ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"].filter(name => {
            try { lstatSync(path.join(directory, name)); return true; }
            catch (error) { if (error.code === "ENOENT") { return false; } throw error; }
        });
    }

    /** Caller owns the issue lease throughout checkout, update and subsequent setup. */
    async function updateIssueBranch(root, snapshot, branch, result, kind = "local") {
        const remote = snapshot?.refs.get(`refs/remotes/origin/${branch}`) ?? null;
        const base = snapshot?.base ?? null;
        Object.assign(result, {"head_before": headOid(root)});
        Object.assign(result, {"head_after": result.head_before});
        Object.assign(result, {"base_sha": base});
        const fail = (reason, message) => { result.reason = reason; throw new Error(message); };
        try {
            const operations = operationState(root);
            if (operations.length) { fail("git_operation_in_progress", `Existing Git operation: ${operations.join(", ")}. Nothing was aborted.`); }
            const entries = statusEntries(root);
            result.files = entries.map(line => line.slice(3));
            if (entries.some(line => /^(DD|AU|UD|UA|DU|AA|UU) /.test(line))) {
                fail("unmerged_files", "Resolve unmerged files before continuing setup.");
            }
            const forward = snapshot && inspectIssueHistory(root, base, result.head_before, remote, result, fail);
            if (!snapshot) { result.reason = "fetch_failed"; }
            else if (result.files.length && result.reason !== "remote_diverged") { result.reason = "dirty_worktree"; }
            if (!snapshot || result.files.length || result.reason === "remote_diverged") {
                Object.assign(result, {sync: "skipped", rebase: "skipped"});
            } else {
                await syncAndRebase(root, base, remote, forward, kind, result, fail);
            }
            completeGitUpdate(root, remote, forward, result);
        } catch (error) {
            try { Object.assign(result, {"head_after": headOid(root)}); }
            catch { Object.assign(result, {"head_after": null}); }
            if (result.rebase_head_before && result.rebase !== "conflict") { result.rebase = "error"; }
            else if (!result.rebase_head_before) { result.sync = "error"; }
            result.reason ??= "git_update_failed";
            result.message = `Branch update stopped: ${error.message}`;
            throw error;
        }
    }

    function inspectIssueHistory(root, base, local, remote, result, fail) {
        for (const tip of new Set([local, remote].filter(Boolean))) {
            const merges = git(root, "rev-list", "--merges", tip, `^${base}`);
            if (merges) { fail("merge_commit", `Issue history contains merge commit ${merges.split("\n")[0]}.`); }
        }
        if (!remote || remote === local) { return false; }
        if (isAncestor(root, local, remote)) { return true; }
        if (isAncestor(root, remote, local)) { return false; }
        const patches = git(root, "cherry", local, remote);
        if (patches.split("\n").some(line => line.startsWith("+"))) {
            result.reason = "remote_diverged";
            return false;
        }
        result.reason = "remote_patches_present";
        return false;
    }

    async function syncAndRebase(root, base, remote, forward, kind, result, fail) {
        let sync = ["new_branch", "remote_only"].includes(kind) ? kind : "not_needed";
        if (forward) {
            await exec("git", ["-c", "merge.autoStash=false", "merge", "--ff-only", remote], {cwd: root});
            sync = "fast_forward";
        }
        const head = headOid(root);
        Object.assign(result, {sync, "rebase_head_before": head});
        if (kind === "new_branch") { return; }
        if (isAncestor(root, base, head)) {
            Object.assign(result, {rebase: "up_to_date"});
            return;
        }
        const patches = git(root, "cherry", base, head);
        const merged = await exec("git", ["merge-tree", "--write-tree", base, head], {cwd: root, allowFailure: true});
        if (![0, 1].includes(merged.code)) { fail("git_query_failed", `Cannot inspect cumulative changes: ${merged.stderr}`); }
        const integrated = merged.code === 0 && merged.stdout === git(root, "rev-parse", `${base}^{tree}`);
        if (integrated || patches.split("\n").some(line => line.startsWith("-"))) {
            Object.assign(result, {rebase: "skipped", reason: integrated ? "changes_already_in_base" : "patch_already_in_base"});
            return;
        }
        await rebaseIssue(root, base, result);
    }

    function completeGitUpdate(root, remote, forward, result) {
        const head = headOid(root);
        // A branch merely behind its remote can still be pulled before pushing.
        const leaseMayBeNeeded = Boolean(remote && !isAncestor(root, remote, head) && !isAncestor(root, head, remote));
        Object.assign(result, {"head_after": head});
        Object.assign(result, {"force_with_lease_may_be_needed": leaseMayBeNeeded});
        result.continued = true;
        if (result.reason === "fetch_failed") {
            result.message = "Git fetch failed. Setup continues with the local branch without using stale remote refs.";
        } else if (result.reason === "remote_diverged") {
            result.message = "Local and remote issue histories diverged. Setup continues with the local branch. Review remote commits before pushing.";
        } else if (result.reason === "dirty_worktree") {
            result.message = `Branch update skipped: uncommitted files${forward ? "; the remote issue branch has newer commits" : ""}. Setup continues.`;
        } else {
            result.message = `Branch sync: ${result.sync}; rebase: ${result.rebase}${result.rebase === "skipped" ? ` (${result.reason})` : ""}. Setup continues.`;
        }
        if (leaseMayBeNeeded) { result.message += " A later push may require explicit --force-with-lease."; }
    }

    async function abortIssueRebase(root, state) {
        if (state.some(name => name.startsWith("rebase-"))) {
            await exec("git", ["-c", "rebase.autoStash=false", "rebase", "--abort"], {cwd: root, cleanup: true});
        }
    }

    async function rebaseIssue(root, base, result) {
    // No prompts, implicit stash, dropped cherry-picks or movement of other issue refs.
        const args = ["-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false", "rebase",
            "--no-autostash", "--no-update-refs", "--reapply-cherry-picks", "--empty=ask", base];
        try {
            const outcome = await exec("git", args, {cwd: root, allowFailure: true,
                env: {...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "false", GIT_SEQUENCE_EDITOR: "false"}});
            if (outcome.code !== 0) { throw new Error(`Rebase failed (${outcome.code}): ${outcome.stderr}\n${outcome.stdout}`); }
            result.rebase = "rebased";
        } catch (error) {
        // Only this invocation passed the preflight and started a rebase. Never reset.
            const conflicts = git(root, "diff", "--name-only", "--diff-filter=U");
            const state = operationState(root);
            const empty = /cherry-pick is now empty|No changes - did you forget/.test(error.message)
                && state.includes("rebase-merge") && !conflicts
                && git(root, "diff", "--cached", "--name-only") === "";
            result.rebase = conflicts ? "conflict" : "error";
            result.reason = conflicts ? "rebase_conflict" : "rebase_failed";
            try {
                await abortIssueRebase(root, state);
                Object.assign(result, {"head_after": headOid(root)});
                result.restored = result.head_after === result.rebase_head_before && statusEntries(root).length === 0 && operationState(root).length === 0;
            } catch (restoreError) {
                result.restored = false;
                throw new Error(`${error.message} Restore failed: ${restoreError.message}`, {cause: error});
            }
            if (!result.restored) { throw new Error(`${error.message} Restore could not be verified.`, {cause: error}); }
            if (empty && !isAborted()) { result.rebase = "skipped"; result.reason = "commit_became_empty"; return; }
            throw error;
        }
    }

    function headOid(root) {
        return git(root, "rev-parse", "HEAD");
    }

    function mergeBase(root, a, b) {
        return git(root, "merge-base", a, b);
    }

    function branchHead(root, branch) {
        return gitOptional(root, "rev-parse", "--verify", `refs/heads/${branch}`);
    }

    function remoteHead(root, branch) {
        return gitOptional(root, "rev-parse", "--verify", `refs/remotes/origin/${branch}`);
    }

    function statusEntries(root) {
        return gitRaw(root, "status", "--porcelain").split("\n").filter(line => line.length > 0);
    }

    function isTracked(root, relative) {
        try {
            git(root, "ls-files", "--error-unmatch", "--", relative);
            return true;
        } catch {
            return false;
        }
    }

    function diffNameStatus(root, from, to) {
        return git(root, "diff", "--name-status", `${from}..${to}`);
    }

    function lastCommitTime(root, ref) {
        const value = gitOptional(root, "log", "-1", "--format=%ct", ref);
        return value ? Number(value) * 1000 : 0;
    }

    function commitsOutsideDevelop(root, branch) {
        const value = gitOptional(root, "rev-list", "--count", `${branch}`, `^${configuration.baseRef}`);
        return value ? Number(value) : 0;
    }

    async function stashPush(root, message) {
        await exec("git", ["stash", "push", "--include-untracked", "--message", message], {cwd: root});
    }

    async function stashApply(root, reference) {
        await exec("git", ["stash", "apply", reference], {cwd: root});
    }

    async function stashPop(root, reference) {
        await exec("git", ["stash", "pop", reference], {cwd: root});
    }

    async function stashDrop(root, reference) {
        await exec("git", ["stash", "drop", reference], {cwd: root});
    }

    function stashReferences(root) {
        const value = gitOptional(root, "stash", "list", "--format=%gd");
        return value ? value.split("\n").filter(Boolean) : [];
    }


    function chooseBase(target, templates, isAncestorFn) {
        return templates.filter(item => item.kind === target.kind && item.image === target.image && item.seedHash === target.seedHash
            && item.database === target.database && item.databaseRole === target.databaseRole && item.key !== target.key && isAncestorFn(item.commit, target.commit))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.key.localeCompare(b.key))[0] ?? null;
    }

    function gcCandidates(templates, usedKeys) {
        const retained = new Set(usedKeys);
        for (const kind of ["dev", "test"]) {
            const latest = templates.filter(item => item.kind === kind).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.key.localeCompare(b.key)).slice(0, 3);
            latest.forEach(item => retained.add(item.key));
        }
        return templates.filter(item => !retained.has(item.key));
    }

    return {chooseBase, gcCandidates, git, gitRaw, digest, gitOptional, managementPaths, safeDirectory, issueCommit, issueBranches, currentBranch, branchExists, remoteBranchExists, remoteBranchTip, confirmedRemoteTip, tracksOwnRemoteBranch, worktreeList, branchWorktree, fetch, fastForward, isAncestor, fetchSnapshot, gitUpdateResult, operationState, updateIssueBranch, headOid, mergeBase, branchHead, remoteHead, statusEntries, isTracked, diffNameStatus, lastCommitTime, commitsOutsideDevelop, stashPush, stashApply, stashPop, stashDrop, stashReferences};
}
