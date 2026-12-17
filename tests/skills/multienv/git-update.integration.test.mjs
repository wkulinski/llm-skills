import {readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {expect} from "vitest";
import {fixture, git, slowDockerTest} from "../../fixtures/multienv/docker-integration.mjs";

slowDockerTest("starts DEV on the local branch after divergence and again offline", async () => {
    const {root, worktree, engine} = await fixture();
    const commit = (cwd, message) => git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--allow-empty", "-qm", message);
    const branch = git(worktree, "branch", "--show-current");
    commit(worktree, "local");
    writeFileSync(path.join(root, "remote-file"), "remote");
    git(root, "add", "remote-file");
    commit(root, "remote");
    git(root, "push", "origin", `HEAD:refs/heads/${branch}`);
    const local = git(worktree, "rev-parse", "HEAD");
    const file = path.join(worktree, "local-file");
    writeFileSync(file, "preserve");
    for (const reason of ["remote_diverged", "fetch_failed"]) {
        if (reason === "fetch_failed") { git(root, "remote", "set-url", "origin", path.join(root, "missing.git")); }
        const result = await engine.run("up", 7);
        expect(result.branch).toBe(branch);
        expect(result.git_update).toMatchObject({reason, continued: true, sync: "skipped", rebase: "skipped", "head_after": local});
        expect(result.warnings).toContain(result.git_update.message);
        const log = readFileSync(path.join(root, result.log), "utf8");
        const fetch = log.split("\n").find(line => line.includes('"phase":"git-fetch"') && line.includes('"event":"end"'));
        expect(fetch).toContain(reason === "fetch_failed" ? '"result":"failed"' : '"result":"ok"');
        expect(git(worktree, "rev-parse", "HEAD")).toBe(local);
        expect(readFileSync(file, "utf8")).toBe("preserve");
    }
}, 300_000);
