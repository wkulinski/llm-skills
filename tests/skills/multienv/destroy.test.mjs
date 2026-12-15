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

const pointer = "var/agent/plan-execute/last-plan.txt";
const completed = "- [x] WP1 — 2026-01-01 — passed";

function writeLocal(root, relative, content) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, content);
}

function planFiles(name, issue = 7, entry = completed) {
    return {
        [`docs/plans/${name}.md`]: `---\nplan_id: id-${name}\nsource_identity: owner/example#${issue}\n---\n## Execution\n${entry}\n`,
        [`var/agent/task-plan/id-${name}/nested/report`]: `report for ${name}\n`,
    };
}

function checkFiles(root, files) {
    for (const [file, content] of Object.entries(files)) {
        expect(readFileSync(path.join(root, file), "utf8"), file).toBe(content);
    }
}

async function preparedPlans() {
    const f = await projectRuntime({features: {dev: false, test: false, plans: true}});
    await f.prepare();
    return f;
}

it.each(["root", "worktree"])("checks even unselected plans in %s before ordinary removal", async location => {
    const f = await preparedPlans();
    const selected = {...planFiles("selected"), [pointer]: "docs/plans/selected.md\n"};
    for (const [file, content] of Object.entries(selected)) { writeLocal(f.worktree, file, content); }
    for (const [entry, reason] of [
        ["- [ ] WP3", "plan has unfinished work package WP3"],
        ["broken", "cannot verify the Execution section of docs/plans/hidden.md"],
    ]) {
        const hidden = planFiles("hidden", 7, entry);
        for (const [file, content] of Object.entries(hidden)) { writeLocal(f[location], file, content); }
        await expect(f.engine.run("destroy", 7)).rejects.toThrow(reason);
        checkFiles(f.worktree, selected);
        checkFiles(f[location], hidden);
    }
    writeLocal(f[location], "docs/plans/hidden.md", planFiles("hidden")["docs/plans/hidden.md"]);
    // The fixture still has uncommitted changes. A completed plan adds no independent refusal.
    const refusal = await f.engine.run("destroy", 7).catch(error => error);
    expect(refusal.message).toContain("uncommitted change");
    expect(refusal.message).not.toMatch(/unfinished work package|cannot verify the Execution/);
    checkFiles(f.worktree, selected);
});

it.each(["docs/plans/local.md", "var/agent/task-plan/id-local/nested/report"])(
    "preserves both checkouts on conflicting recovery bytes at %s", async file => {
        const f = await preparedPlans();
        const local = {...planFiles("local"), [pointer]: "docs/plans/local.md\n"};
        for (const [name, content] of Object.entries(local)) { writeLocal(f.worktree, name, content); }
        writeLocal(f.root, file, "other data");
        await expect(f.engine.run("destroy", 7, {force: true})).rejects.toThrow("target already exists with different bytes");
        checkFiles(f.worktree, local);
        checkFiles(f.root, {[file]: "other data"});
        expect(existsSync(path.join(f.root, pointer))).toBe(false);
    });

it("resumes after copying a plan and artifacts and recovers other issues without replacing the main pointer", async () => {
    const f = await preparedPlans();
    const first = planFiles("a"), other = planFiles("b", 8);
    const local = {...first, ...other, [pointer]: "docs/plans/a.md\n"};
    const main = {[pointer]: "docs/plans/main.md\n"};
    writeLocal(f.root, pointer, main[pointer]);
    for (const [file, content] of Object.entries(local)) { writeLocal(f.worktree, file, content); }
    await expect(f.engine.run("destroy", 7, {force: true, observe: event => {
        if (event === "plans:after-copy") { throw new Error("interrupted plan recovery"); }
    }})).rejects.toThrow("interrupted plan recovery");
    checkFiles(f.worktree, local);
    checkFiles(f.root, {...main, ...first});
    for (const file of Object.keys(other)) { expect(existsSync(path.join(f.root, file))).toBe(false); }

    expect(await f.engine.run("destroy", 7)).toMatchObject({status: "destroyed"});
    expect(existsSync(f.worktree)).toBe(false);
    checkFiles(f.root, {...main, ...first, ...other});
});
