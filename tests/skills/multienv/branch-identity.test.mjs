import {existsSync, readFileSync, unlinkSync, writeFileSync} from "node:fs";
import path from "node:path";
import {expect, it, vi} from "vitest";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {git, repository} from "../../fixtures/multienv/project-runtime.mjs";

function fixture({configuration = syntheticConfiguration(), executeGit = exec} = {}) {
    const root = repository(), remote = repository();
    git(root, "remote", "add", "origin", remote);
    writeFileSync(path.join(root, ".git/info/exclude"), "var/\n.worktree/\n");
    const execute = (command, args, options) => command === "gh"
        ? {code: 0, stdout: args[0] === "pr" ? "[]" : '{"title":"Test","state":"OPEN"}', stderr: ""}
        : executeGit(command, args, options);
    const from = callerRoot => createEngine(configuration, {managementRoot: root, callerRoot, execute});
    const engine = from(root);
    const first = configuration.branchName(7, "first"), second = configuration.branchName(7, "second");
    const worktree = path.join(engine.paths.worktrees, configuration.naming.envAlias(7));
    const prepare = () => engine.run("prepare", 7, {branch: first});
    const record = () => engine.modules.registry.findEnvironment(engine.modules.registry.readRegistry(engine.paths), 7);
    const description = () => JSON.parse(readFileSync(path.join(worktree, "var/agent/env.json"), "utf8"));
    return {engine, from, root, remote, worktree, record, description, first, second, prepare};
}

it("registers a matching manual worktree and keeps that exact branch with other issue branches available", async () => {
    const configuration = syntheticConfiguration({git: {baseRef: "origin/main", branchPrefix: "task/", branchName: "task/{issue}/{slug}"}});
    const {engine, root, worktree, first, second, record, description} = fixture({configuration});
    git(root, "worktree", "add", "-b", first, worktree);
    git(root, "branch", second);
    git(root, "remote", "set-url", "origin", path.join(root, "missing.git"));
    const result = await engine.run("prepare", 7);
    expect(result.git_update.reason).toBe("fetch_failed");
    expect([record().branch, description().branch]).toEqual([first, first]);
    git(worktree, "switch", second);
    await expect(engine.run("prepare", 7, {branch: second})).rejects.toThrow(first);
    await expect(engine.run("resolve", 7)).rejects.toThrow(first);
    git(worktree, "switch", first);
    expect((await engine.run("resolve", 7)).payload.branch).toBe(first);
});

it.each(["issue/7-second", "issue/70-other", "feature/custom", null])(
    "rejects %s for explicit and implicit resolution, keeping list available for diagnosis", async branch => {
        const {engine, from, worktree, first, record, description, prepare} = fixture();
        await prepare();
        git(worktree, "switch", ...(branch ? ["-c", branch] : ["--detach"]));
        await expect(engine.run("resolve", 7)).rejects.toThrow(first);
        await expect(engine.run("resolve")).rejects.toThrow(first);
        await expect(from(worktree).run("resolve")).rejects.toThrow(first);
        await expect(engine.run("prepare", 7)).rejects.toThrow(first);
        expect((await engine.run("list")).environments[0].branch).toBe(branch);
        expect([record().branch, description().branch]).toEqual([first, first]);
        await engine.run("prepare", 8, {branch: "issue/8-valid"});
        expect((await engine.run("resolve", 8)).payload.branch).toBe("issue/8-valid");
    }, 20_000,
);

it("uses the saved description before Git synchronization if the registry is missing", async () => {
    const {engine, first, worktree, second, prepare} = fixture();
    await prepare();
    await engine.modules.registry.removeEnvironment(engine.paths, 7);
    git(worktree, "switch", "-c", second);
    await expect(engine.run("prepare", 7)).rejects.toThrow(first);
});

it("does not suggest renaming the calling checkout on an invalid --branch", async () => {
    const {engine, root} = fixture();
    await expect(engine.run("prepare", 7, {branch: "feature/custom"})).rejects.toThrow("--branch issue/7-");
    expect(git(root, "branch", "--show-current")).toBe("main");
});

it("rejects a switched destination before stashing changes from main", async () => {
    const {root, engine, worktree, first, second, prepare, record} = fixture();
    await prepare();
    git(worktree, "switch", "-c", second);
    writeFileSync(path.join(root, "draft.txt"), "preserve");
    await expect(engine.run("prepare", 7, {moveChanges: true})).rejects.toThrow(first);
    expect(readFileSync(path.join(root, "draft.txt"), "utf8")).toBe("preserve");
    expect(git(root, "stash", "list")).toBe("");
    expect(record().move).toBeUndefined();
});

it("keeps a manual worktree bound across an interruption after stash", async () => {
    const {root, engine, worktree, first, second, record} = fixture();
    git(root, "worktree", "add", "-b", first, worktree);
    writeFileSync(path.join(root, "draft.txt"), "preserve");
    await expect(engine.run("prepare", 7, {moveChanges: true, observe: event => {
        if (event === "move:after-stash") { throw new Error("interrupted transfer"); }
    }})).rejects.toThrow("interrupted transfer");
    git(worktree, "switch", "-c", second);
    await expect(engine.run("prepare", 7, {moveChanges: true})).rejects.toThrow(first);
    expect(existsSync(path.join(worktree, "draft.txt"))).toBe(false);
    git(worktree, "switch", first);
    await engine.run("prepare", 7, {moveChanges: true});
    expect(readFileSync(path.join(worktree, "draft.txt"), "utf8")).toBe("preserve");
    expect(record().move.stage).toBe("complete");
}, 20_000);

it("uses the assigned branch for template creation and rejects a different choice", async () => {
    const {engine, root, first, second, prepare} = fixture();
    await prepare();
    git(root, "branch", second);
    const select = vi.spyOn(engine.modules.git, "issueCommit").mockImplementation(() => { throw new Error("stop before build"); });
    const build = branch => engine.modules.templates.buildForIssue(engine.paths, 7, vi.fn(), {branch});
    await expect(build(second)).rejects.toThrow(first);
    expect(select).not.toHaveBeenCalled();
    await expect(build()).rejects.toThrow("stop before build");
    expect(select).toHaveBeenCalledWith(root, 7, first);
});

it("refuses to create a different binding when the registered directory has disappeared", async () => {
    const {root, engine, worktree, first, second, prepare, record} = fixture();
    await prepare();
    git(root, "worktree", "remove", worktree);
    await expect(engine.run("prepare", 7, {branch: second})).rejects.toThrow(first);
    expect(record().branch).toBe(first);
    expect(existsSync(worktree)).toBe(false);
});

it("resumes approved GC after a partial removal left a directory without .git", async () => {
    let interrupt = true;
    const {engine, root, worktree, first, prepare} = fixture({executeGit: async (command, args, options) => {
        if (interrupt && command === "git" && args[0] === "worktree" && args[1] === "remove") {
            interrupt = false;
            unlinkSync(path.join(worktree, ".git"));
            throw new Error("interrupted removal");
        }
        return exec(command, args, options);
    }});
    await prepare();
    git(root, "push", "-u", "origin", first);
    await expect(engine.run("destroy", 7)).rejects.toThrow("interrupted removal");
    expect(await engine.run("gc", {apply: true})).toMatchObject({removed: [7], skipped: []});
    expect(existsSync(worktree)).toBe(false);
}, 20_000);

it("preserves user tracking choices after remote branch setup, also when offline", async () => {
    const {root, remote, worktree, first, prepare} = fixture();
    git(remote, "branch", first);
    await prepare();
    const upstream = () => git(worktree, "branch", "--format=%(upstream:short)", "--list", first);
    expect(upstream()).toBe(`origin/${first}`);
    git(worktree, "branch", "--set-upstream-to=origin/main");
    await prepare();
    expect(upstream()).toBe("origin/main");
    git(worktree, "branch", "--unset-upstream");
    git(root, "remote", "set-url", "origin", path.join(root, "missing.git"));
    expect((await prepare()).git_update.reason).toBe("fetch_failed");
    expect(upstream()).toBe("");
}, 20_000);

it("refuses destroy on another branch without closing index admission", async () => {
    const {root, worktree, first, second, prepare, record} = fixture();
    await prepare();
    const engine = createEngine(syntheticConfiguration({features: {cmm: true}}), {managementRoot: root, callerRoot: root});
    const {indexAdmission, ensureIndexGeneration} = engine.modules.index_control;
    await indexAdmission(worktree, state => {
        ensureIndexGeneration(state, worktree);
        state.status = "ready";
    });
    git(worktree, "switch", "-c", second);
    await expect(engine.run("destroy", 7)).rejects.toThrow(first);
    git(worktree, "switch", first);
    expect(record().removal).toBeUndefined();
    await indexAdmission(worktree, state => {
        expect(state.intent).toBeFalsy();
        expect(state.status).toBe("ready");
    });
});

it.each(["switch", "detach", "new"])("rejects a branch change during prepareWorkspace (%s)", async action => {
    const {root, worktree, first, second, prepare, record} = fixture();
    if (action !== "new") { await prepare(); }
    git(root, "branch", second);
    writeFileSync(path.join(root, "draft.txt"), "preserve");
    const config = syntheticConfiguration({commands: [{id: "setup", operation: "prepareWorkspace", mode: "host",
        args: ["git", "switch", action === "detach" ? "--detach" : second], completion: "Ready.", resume: "Retry."}]});
    const engine = createEngine(config, {managementRoot: root, callerRoot: root});
    await expect(engine.run("prepare", 7, {branch: first, moveChanges: true})).rejects.toThrow(first);
    expect(readFileSync(path.join(root, "draft.txt"), "utf8")).toBe("preserve");
    expect(existsSync(path.join(worktree, "draft.txt"))).toBe(false);
    expect(git(root, "stash", "list")).toBe("");
    expect(record().creation.branch).toBe(first);
}, 20_000);

it("does not restore an upstream from stale refs when resuming creation offline", async () => {
    const {root, remote, engine, worktree, first, prepare} = fixture();
    git(remote, "branch", first);
    await expect(engine.run("prepare", 7, {branch: first, observe: event => {
        if (event === "creation:after-worktree") { throw new Error("interrupted creation"); }
    }})).rejects.toThrow("interrupted creation");
    git(root, "remote", "set-url", "origin", path.join(root, "missing.git"));
    expect((await prepare()).git_update.reason).toBe("fetch_failed");
    expect(git(worktree, "branch", "--format=%(upstream:short)", "--list", first)).toBe("");
});

it("retains the stash when the branch changes before apply", async () => {
    const {root, engine, worktree, first, second, prepare} = fixture();
    await prepare();
    writeFileSync(path.join(root, "draft.txt"), "preserve");
    await expect(engine.run("prepare", 7, {moveChanges: true, observe: event => {
        if (event === "move:after-stash") { git(worktree, "switch", "-c", second); }
    }})).rejects.toThrow(first);
    expect(existsSync(path.join(worktree, "draft.txt"))).toBe(false);
    git(worktree, "switch", first);
    await engine.run("prepare", 7, {moveChanges: true});
    expect(readFileSync(path.join(worktree, "draft.txt"), "utf8")).toBe("preserve");
}, 20_000);
