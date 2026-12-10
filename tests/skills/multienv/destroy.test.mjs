import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {expect, it, vi} from "vitest";
import {projectRuntime, git} from "../../fixtures/multienv/project-runtime.mjs";

async function interruptedRemoval() {
    const f = await projectRuntime({features: {dev: false, test: false}});
    await f.prepare();
    writeFileSync(path.join(f.worktree, "user.txt"), "preserve user work\n");
    git(f.worktree, "add", "user.txt");
    git(f.worktree, "commit", "-qm", "user work");
    const checkpoint = f.engine.modules.registry.checkpointIntent;
    const spy = vi.spyOn(f.engine.modules.registry, "checkpointIntent").mockImplementation(async (...args) => {
        await checkpoint(...args);
        if (args[2] === "removal") { throw new Error("interrupted after approval"); }
    });
    try {
        await expect(f.engine.run("destroy", 7, {force: true})).rejects.toThrow("interrupted after approval");
    } finally { spy.mockRestore(); }
    expect(f.record().removal.stage).toBe("removing");
    return f;
}

it.each(["index", "commit", "branch", "untracked"])(
    "requires fresh removal approval after changed %s evidence, including unchanged file content", async change => {
        const f = await interruptedRemoval();
        if (change === "index") {
            const blob = git(f.worktree, "hash-object", "user.txt");
            git(f.worktree, "update-index", "--cacheinfo", `100755,${blob},user.txt`);
        }
        if (change === "commit") { git(f.worktree, "commit", "--allow-empty", "-qm", "new user commit"); }
        if (change === "branch") { git(f.worktree, "checkout", "-qb", "user/recovery"); }
        if (change === "untracked") { writeFileSync(path.join(f.worktree, "new.txt"), "new user work"); }
        const status = git(f.worktree, "status", "--porcelain");
        await expect(f.engine.run("destroy", 7)).rejects.toThrow(/Refusing to destroy/);
        expect(existsSync(f.worktree)).toBe(true);
        expect(readFileSync(path.join(f.worktree, "user.txt"), "utf8")).toBe("preserve user work\n");
        expect(git(f.worktree, "status", "--porcelain")).toBe(status);
        expect(f.record().removal).toBeTruthy();
    });

it("retains removal approval after a Git index refresh with identical staged content", async () => {
    const f = await interruptedRemoval();
    const approvedIndex = f.record().removal.directory.index;
    git(f.worktree, "update-index", "--refresh");
    expect(await f.engine.run("destroy", 7)).toMatchObject({status: "destroyed"});
    expect(approvedIndex).toBeTruthy();
    expect(existsSync(f.worktree)).toBe(false);
    expect(f.record()).toBeFalsy();
    expect(f.execute.mock.calls.some(([binary]) => binary === "docker")).toBe(false);
});


it("rechecks staged work after recovering local plans before removing the worktree", async () => {
    const f = await projectRuntime({features: {dev: false, test: false, plans: true}});
    await f.prepare();
    writeFileSync(path.join(f.worktree, "user.txt"), "preserve user work\n");
    git(f.worktree, "add", "user.txt"); git(f.worktree, "commit", "-qm", "user work");
    mkdirSync(path.join(f.worktree, "docs/plans"), {recursive: true});
    writeFileSync(path.join(f.worktree, "docs/plans/local.md"), "# Local plan\n");
    const blob = git(f.worktree, "hash-object", "user.txt");
    await expect(f.engine.run("destroy", 7, {force: true, observe: event => {
        if (event === "plans:after-copy") {
            git(f.worktree, "update-index", "--cacheinfo", `100755,${blob},user.txt`);
        }
    }})).rejects.toThrow("Worktree changed during removal");
    expect(readFileSync(path.join(f.root, "docs/plans/local.md"), "utf8")).toBe("# Local plan\n");
    expect(existsSync(f.worktree)).toBe(true);
    expect(git(f.worktree, "ls-files", "--stage", "user.txt")).toContain("100755");
    expect(readFileSync(path.join(f.worktree, "user.txt"), "utf8")).toBe("preserve user work\n");
});
