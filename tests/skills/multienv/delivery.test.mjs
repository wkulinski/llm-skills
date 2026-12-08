import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync, spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {copy, inventory, verify} from "../../../distribution/reference-copy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKILL = ".agents/skills/multienv";
const UUID = "12345678-1234-4234-8234-123456789abc";
const temporary = [];
function temp() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "multienv-delivery-"));
    temporary.push(root);
    return root;
}
function write(root, relative, data) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), {recursive: true});
    fs.writeFileSync(path.join(root, relative), data);
}
const read = (root, relative) => fs.readFileSync(path.join(root, relative), "utf8");
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8"}).trim();
function repository() {
    const root = temp();
    git(root, "init", "-q", "--initial-branch=main");
    write(root, ".gitignore", ".worktree\nvar\nadapter.mjs\nsynthetic.mjs\n");
    git(root, "add", ".gitignore");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
    return root;
}

function install() {
    const source = temp(), installed = temp();
    const definition = read(ROOT, `${SKILL}/SKILL.md`);
    const block = definition.match(/^shared_files:\s*\n((?:[ \t]+.*\n)*)/m)?.[1];
    expect(block).toBeTruthy();
    const shared = [...block.matchAll(/^\s*-\s*(\S+)\s*$/gm)].map(match => `.agents/skills/${match[1]}`);
    fs.cpSync(path.join(ROOT, SKILL), path.join(source, SKILL), {recursive: true});
    for (const relative of shared) {
        fs.mkdirSync(path.dirname(path.join(source, relative)), {recursive: true});
        fs.copyFileSync(path.join(ROOT, relative), path.join(source, relative));
        fs.chmodSync(path.join(source, relative), fs.statSync(path.join(ROOT, relative)).mode & 0o777);
    }
    write(source, "distribution/linux-opencode/manifest.json", JSON.stringify({
        version: 1, id: "multienv-selective-test-v1", trees: [SKILL],
        files: shared.filter(relative => !relative.startsWith(`${SKILL}/`)).map(relative => ({source: relative, target: relative})), consumerOwned: [],
    }));
    const files = inventory(source).entries;
    const delivery = copy(source, installed, {apply: true});
    expect(verify(source, installed).status).toBe("PASS");
    expect(fs.readdirSync(path.join(installed, ".agents/skills")).sort()).toEqual(["_shared", "multienv"]);
    for (const [relative, entry] of files) {
        expect(fs.readFileSync(path.join(installed, relative))).toEqual(entry.data);
        expect(Boolean(fs.statSync(path.join(installed, relative)).mode & 0o111)).toBe(entry.executable);
    }
    expect(delivery.files.find(entry => entry.path === `${SKILL}/scripts/cli.mjs`).executable).toBe(true);
    // Nothing in the source stage remains available when the installed CLI runs.
    fs.rmSync(source, {recursive: true});
    return installed;
}

function cli(installed, cwd, args, manager = cwd) {
    return spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"),
        "--adapter", path.join(manager, "adapter.mjs"), "--management-root", manager, "--config", path.join(manager, ".agents/multienv.json"), ...args], {
        cwd, encoding: "utf8", env: {...process.env, MULTIENV_DELIVERY_PROBE: path.join(cwd, "var/observation.json")},
    });
}

function adapter(root) {
    const configuration = JSON.parse(read(ROOT, "tests/fixtures/multienv/config.json"));
    configuration.hooks = {module: "project-hooks.mjs"};
    configuration.commands = [{id: "observe", operation: "environmentFiles", mode: "hook", hook: "observe", completion: "Recorded.", resume: "Repeat."}];
    write(root, ".agents/multienv.json", JSON.stringify(configuration));
    write(root, "synthetic.mjs", read(ROOT, "tests/fixtures/multienv/adapter.mjs"));
    write(root, "adapter.mjs", `import {syntheticAdapter} from "./synthetic.mjs";
export const adapter = syntheticAdapter();`);
    write(root, "project-hooks.mjs", `import fs from "node:fs";
import path from "node:path";
import {spawnSync} from "node:child_process";
export function observe({managementRoot}) {
    const directory = path.join(managementRoot, ".worktree/state");
    const paths = {main: managementRoot, directory, locks: path.join(directory, "locks"), configRoot: path.join(managementRoot, ".worktree/config")};
    const files = ${JSON.stringify(["templates/probe.json", "template-builds/probe.json", "dependency-cache/probe.json", "codebase-memory/probe.json"])};
    const observation = {
        id: fs.readFileSync(path.join(paths.directory, "installation-id"), "utf8").trim(),
        registry: JSON.parse(fs.readFileSync(path.join(paths.directory, "environments.json"), "utf8")),
        state: files.map(file => fs.readFileSync(path.join(paths.directory, file), "utf8")),
        config: fs.readFileSync(path.join(paths.configRoot, "edge/probe.json"), "utf8"),
        lock: fs.readFileSync(path.join(paths.locks, "issue-7.lock"), "utf8"),
        lockHeld: spawnSync("flock", ["-n", path.join(paths.locks, "issue-7.lock"), "true"]).status === 1,
        privateData: fs.readFileSync(path.join(process.cwd(), "var/private.txt"), "utf8"),
        paths,
    };
    fs.writeFileSync(process.env.MULTIENV_DELIVERY_PROBE, JSON.stringify(observation));
}
`);
}

function snapshot(root) {
    const entries = [];
    function walk(directory) {
        if (!fs.existsSync(directory)) { return; }
        for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
            if (entry.name === ".git") { continue; }
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) { entries.push([path.relative(root, full), "directory"]); walk(full); }
            else { entries.push([path.relative(root, full), fs.readFileSync(full).toString("base64")]); }
        }
    }
    walk(root);
    return entries;
}
afterEach(() => { for (const root of temporary.splice(0)) { fs.rmSync(root, {recursive: true, force: true}); } });

describe("selective multienv delivery", {timeout: 30_000}, () => {
    it("delivers only the declared closure, executable modes and help outside any consumer", () => {
        const installed = install();
        const result = spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"), "--help"], {cwd: temp(), encoding: "utf8"});
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("--management-root");
        expect(fs.existsSync(path.join(installed, ".worktree"))).toBe(false);
        const consumer = repository();
        const initialized = spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"), "init-config"], {cwd: consumer, encoding: "utf8"});
        expect(initialized.status, initialized.stderr).toBe(0);
        expect(read(consumer, ".agents/multienv.json")).toBe(read(installed, `${SKILL}/templates/multienv.dist.json`));
        expect(fs.existsSync(path.join(consumer, ".worktree"))).toBe(false);
    });

    it("uses seeded manager state, config and the same issue lease from main and a .git-file worktree", () => {
        const installed = install(), main = repository(), remote = repository();
        git(main, "remote", "add", "origin", remote);
        const caller = path.join(main, ".worktree/i91");
        git(main, "worktree", "add", "-qb", "issue/91-test", caller);
        expect(fs.statSync(path.join(caller, ".git")).isFile()).toBe(true);
        adapter(main);
        write(main, "var/private.txt", "main-private");
        write(caller, "var/private.txt", "worktree-private");
        const registry = {version: 1, installationId: UUID, environments: [
            {issue: 91, branch: "issue/91-test", worktree: caller, runtimeMode: "prepared", initialization: {test: {status: "pending"}}},
        ]};
        write(main, ".worktree/state/installation-id", `${UUID}\n`);
        write(main, ".worktree/state/environments.json", JSON.stringify(registry));
        for (const file of ["templates", "template-builds", "dependency-cache", "codebase-memory"]) {
            write(main, `.worktree/state/${file}/probe.json`, `state-${file}`);
        }
        write(main, ".worktree/state/locks/issue-7.lock", "existing-shared-lock");
        const lockInode = fs.statSync(path.join(main, ".worktree/state/locks/issue-7.lock")).ino;
        write(main, ".worktree/config/edge/probe.json", "shared-config");
        for (const [cwd, privateData] of [[main, "main-private"], [caller, "worktree-private"]]) {
            const result = cli(installed, cwd, ["prepare", "7", "--branch", "issue/7-test"], main);
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({environment: "prepared", runtimeMode: "prepared", git_update: {fetch: "ok"}});
            const seen = JSON.parse(read(cwd, "var/observation.json"));
            expect(seen).toMatchObject({id: UUID, config: "shared-config", lock: "existing-shared-lock", lockHeld: true, privateData});
            expect(seen.registry.environments).toContainEqual(registry.environments[0]);
            expect(seen.paths).toMatchObject({main, directory: path.join(main, ".worktree/state"), locks: path.join(main, ".worktree/state/locks"), configRoot: path.join(main, ".worktree/config")});
            expect(seen.state).toEqual(["state-templates", "state-template-builds", "state-dependency-cache", "state-codebase-memory"]);
            expect(cli(installed, cwd, ["initialization-state", "91", "test"], main).stdout).toBe("pending\n");
            expect(fs.statSync(path.join(main, ".worktree/state/locks/issue-7.lock")).ino).toBe(lockInode);
        }
        expect(read(main, "var/private.txt")).toBe("main-private");
        expect(read(caller, "var/private.txt")).toBe("worktree-private");
        expect(fs.existsSync(path.join(caller, ".worktree/state"))).toBe(false);
        expect(fs.existsSync(path.join(installed, ".worktree"))).toBe(false);
    });

    it("refuses incompatible adapters, missing dependencies and mismatched roots before filesystem effects", () => {
        const installed = install(), main = repository(), other = repository();
        adapter(main);
        write(main, "adapter.mjs", `${read(main, "adapter.mjs")}\nadapter.apiVersion = 2;\n`);
        let before = snapshot(main);
        const incompatible = cli(installed, main, ["prepare", "7"]);
        expect(incompatible.status).toBe(1);
        expect(incompatible.stderr).toContain("Unsupported multienv adapter API");
        expect(snapshot(main)).toEqual(before);
        adapter(main);
        before = snapshot(main);
        const otherBefore = snapshot(other);
        const mismatch = cli(installed, other, ["prepare", "7"], main);
        expect(mismatch.status).toBe(1);
        expect(mismatch.stderr).toContain("does not belong");
        expect(snapshot(main)).toEqual(before);
        expect(snapshot(other)).toEqual(otherBefore);
        fs.unlinkSync(path.join(installed, ".agents/skills/_shared/scripts/multienv/registry.mjs"));
        const missing = cli(installed, main, ["prepare", "7"]);
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain("Multienv installation could not load its dependencies");
        expect(missing.stderr).toContain("registry.mjs");
        expect(snapshot(main)).toEqual(before);
    });

    it("rejects malformed or inapplicable arguments before creating state", () => {
        const installed = install(), root = repository();
        adapter(root);
        const before = snapshot(root);
        for (const args of [["prepare", "7", "--force"], ["destroy", "7", "extra"], ["prepare", "7", "--branch"], ["unknown"], ["prepare", "9007199254740992"]]) {
            expect(cli(installed, root, args).status).toBe(1);
        }
        const unsupported = cli(installed, root, ["up", "7"]);
        expect(unsupported.status).toBe(1);
        expect(unsupported.stderr).toContain("Unsupported adapter capability: dev");
        expect(snapshot(root)).toEqual(before);
    });
});
