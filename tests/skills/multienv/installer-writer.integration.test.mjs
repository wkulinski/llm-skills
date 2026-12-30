import {installMultienv, SKILL} from "../../fixtures/multienv/selective-install.mjs";
import {withLock} from "../../../.agents/skills/_shared/scripts/multienv/lock.mjs";
import {spawn, spawnSync, execFileSync} from "node:child_process";
import {symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {fileURLToPath, pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import path from "node:path";
import {afterEach, beforeAll, describe, expect, it} from "vitest";
import {available, reason, required, git, v2Fixture} from "../../fixtures/multienv/docker-integration.mjs";

const writer = readFileSync(new URL("../../../.agents/skills/multienv/assets/dependency-writer.sh", import.meta.url), "utf8");
const cli = fileURLToPath(new URL("../../../.agents/skills/multienv/scripts/cli.mjs", import.meta.url));
const template = new URL("../../../.agents/skills/multienv/templates/multienv.dist.json", import.meta.url);
const engineModule = new URL("../../../.agents/skills/_shared/scripts/multienv/engine.mjs", import.meta.url);
const evidenceModule = new URL("../../../.agents/skills/_shared/scripts/multienv/evidence.mjs", import.meta.url);
const configModule = new URL("../../../.agents/skills/_shared/scripts/multienv/config.mjs", import.meta.url);
const signalsModule = new URL("../../../.agents/skills/_shared/scripts/multienv/signals.mjs", import.meta.url);
const metadata = "var/agent/dependency-evidence";
const roots = [];
const stages = ["base", "deps", "build"];
const boot = `set -eu
root=$1
shift
metadata="$root/var/agent/dependency-evidence"
mkdir -p "$metadata"
exec flock -n "$metadata/dependencies.lock" flock -n "$metadata/assets.lock" sh -c "$@"`;
const launcher = (root, stage, ...args) => ["sh", "-c", boot, "sh", root, writer, "sh", root, stage, ...args];

afterEach(() => {
    for (const root of roots.splice(0)) { rmSync(root, {recursive: true, force: true}); }
});

function checkout(standard = false) {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-installer-"));
    roots.push(root);
    git(root, "init", "-q");
    mkdirSync(path.join(root, ".agents/config"), {recursive: true});
    const configuration = JSON.parse(readFileSync(template, "utf8"));
    configuration.commands = stages.map(id => ({
        id, operation: "devDependencies", mode: "host", args: ["true"], completion: "Complete.", resume: "Retry.",
        evidence: {inputs: [], readyFiles: [], sharedDirectories: [], allowedSymlinkTargets: [],
            environmentPrefixes: [], ownershipDirectories: [], wrappers: []},
    }));
    configuration.commands.push({...configuration.commands[1], operation: "testDependencies"});
    const declaration = standard ? {version: 2, namespace: "example", git: {baseRef: "origin/main"},
        installers: {composer: {service: "app", args: ["composer", "install", "--no-scripts"]},
            yarn: {service: "node", args: ["yarn", "install", "--immutable"]}}, writers: ["installer-entry"],
        commands: [{...configuration.commands[2], id: "assets"}]} : configuration;
    writeFileSync(path.join(root, ".agents/config/multienv.json"), JSON.stringify(declaration));
    const invalidate = stage => spawnSync(process.execPath, [cli, "dependency-invalidate", stage], {
        cwd: root, encoding: "utf8", timeout: 10_000,
    });
    const generation = id => readFileSync(path.join(root, metadata, `${id}.generation`), "utf8");
    return {root, invalidate, generation};
}

function hostWriter(root, ...args) {
    const [executable, ...argv] = launcher(root, ...args);
    return spawnSync(executable, argv, {encoding: "utf8", cwd: root, timeout: 5000});
}

function archiveController(root) {
    const bin = path.join(root, "fixture-bin");
    const directory = path.join(root, "shared");
    mkdirSync(bin);
    mkdirSync(directory);
    writeFileSync(path.join(bin, "tar"), `#!/bin/sh
if [ "$1" = -c ]; then
    printf '%s' "$$" > "$MULTIENV_TEST_ARCHIVE_PID.tmp"
    mv "$MULTIENV_TEST_ARCHIVE_PID.tmp" "$MULTIENV_TEST_ARCHIVE_PID"
    exec sleep 30
fi
PATH="$MULTIENV_TEST_ARCHIVE_REAL_PATH" exec tar "$@"`, {mode: 0o755});
    const harness = path.join(root, "controller.mjs");
    writeFileSync(harness, `
import {mkdirSync, writeFileSync} from "node:fs";
import path from "node:path";
import {createEngine} from ${JSON.stringify(engineModule.href)};
import {createEvidence} from ${JSON.stringify(evidenceModule.href)};
import {loadConfiguration} from ${JSON.stringify(configModule.href)};
import {installSignalHandlers} from ${JSON.stringify(signalsModule.href)};
const root = process.cwd();
const configuration = loadConfiguration(path.join(root, ".agents/config/multienv.json"));
const engine = createEngine(configuration, {managementRoot: root, callerRoot: root});
const implementation = createEvidence(engine.modules, configuration);
const stage = configuration.commands[1];
const command = {...stage, mode: "service", evidence: {...stage.evidence, sharedDirectories: ["output"], readyFiles: ["output/ready"]}};
const context = {worktree: root, paths: {directory: path.join(root, "shared")}};
installSignalHandlers();
await implementation.execute(command, context, {
    runtime: () => ({image: "fixture", workingDirectory: "/project", user: "0:0"}),
    contract: runtime => runtime, hook: () => null,
    run: () => {
        mkdirSync("output", {recursive: true});
        writeFileSync("output/ready", "complete");
    },
}, implementation.start([command], context));
`);
    const pidFile = path.join(root, "native.pid");
    const child = spawn(process.execPath, [harness], {cwd: root, detached: true, stdio: "ignore", env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, MULTIENV_TEST_ARCHIVE_REAL_PATH: process.env.PATH, MULTIENV_TEST_ARCHIVE_PID: pidFile,
    }});
    const closed = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({code, signal}));
    });
    return {child, closed, pidFile, directory: path.join(directory, "dependency-artifacts/deps")};
}

function processStopped(pid) {
    try { return /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); }
    catch (error) { if (error.code === "ENOENT") { return true; } throw error; }
}

describe("external dependency writer", () => {
    it("invalidates exactly the declared suffix and refuses a stale writer before prepare", () => {
        const f = checkout();
        const initial = f.invalidate("base");
        expect(initial.status, initial.stderr).toBe(0);
        expect(initial.stdout).toBe("base deps build\n");
        const old = f.generation("deps");
        const changed = f.invalidate("deps");
        expect(changed.status, changed.stderr).toBe(0);
        expect(changed.stdout).toBe("deps build\n");
        const before = stages.map(f.generation);
        const unknown = f.invalidate("missing");
        expect(unknown.status).toBe(1);
        expect(stages.map(f.generation)).toEqual(before);
        const stale = hostWriter(f.root, "deps", old, "sh", "-c", 'touch "$1"', "sh", path.join(f.root, "unexpected"));
        expect(stale.status, stale.stderr).toBe(75);
        expect(existsSync(path.join(f.root, "unexpected"))).toBe(false);
        const result = hostWriter(f.root, "deps", "invalidate", changed.stdout.trim(), "printf", "%s", "argv with spaces");
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe("argv with spaces");
        expect(f.generation("base")).toBe(before[0]);
        expect(f.generation("deps")).not.toBe(before[1]);
        expect(f.generation("build")).not.toBe(before[2]);
    });

    it.each([false, true])("holds the writer lock across interruption (standard=%s)", async standard => {
        const f = checkout(standard), stage = standard ? "yarn" : "deps", downstream = standard ? "assets" : "build";
        const first = f.invalidate(stage);
        expect(first.status, first.stderr).toBe(0);
        const old = f.generation(stage), marker = path.join(f.root, metadata, `${stage}.json`);
        writeFileSync(marker, JSON.stringify({version: 5, stage, generation: old}));
        const previousBuild = f.generation(downstream);
        const invalidated = f.invalidate(stage);
        expect(invalidated.status, invalidated.stderr).toBe(0);
        const [binary, ...args] = launcher(f.root, stage, "invalidate", invalidated.stdout.trim(), "sh", "-c",
            'printf partial > "$1"; exec sleep 30', "sh", path.join(f.root, "partial"));
        const child = spawn(binary, args, {cwd: f.root, detached: true, stdio: "ignore"});
        const closed = new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, signal) => resolve({code, signal}));
        });
        try {
            for (let count = 0; count < 100 && !existsSync(path.join(f.root, "partial")); count++) { await delay(20); }
            expect(readFileSync(path.join(f.root, "partial"), "utf8")).toBe("partial");
            const blocked = spawnSync("flock", ["-n", path.join(f.root, metadata, "assets.lock"), "sh", "-c", writer, "sh",
                f.root, stage, f.generation(stage), "touch", path.join(f.root, "second")], {encoding: "utf8", timeout: 3000});
            expect(blocked.status).toBe(1);
            expect(existsSync(path.join(f.root, "second"))).toBe(false);
        } finally {
            if (child.exitCode === null && child.signalCode === null && child.pid) { process.kill(-child.pid, "SIGKILL"); }
            await closed;
        }
        expect(f.generation(stage)).not.toBe(JSON.parse(readFileSync(marker, "utf8")).generation);
        expect(f.generation(downstream)).not.toBe(previousBuild);
        expect(hostWriter(f.root, stage, old, "false").status).toBe(75);
        expect(hostWriter(f.root, stage, f.generation(stage), "true").status).toBe(0);
    });
});

describe("native dependency archive", () => {
    it.each(["SIGTERM", "SIGKILL"])("drops incomplete publication and releases the producer lease after %s", async signal => {
        const f = checkout(), {child, closed, pidFile, directory} = archiveController(f.root);
        let nativePid;
        try {
            for (let count = 0; count < 150 && !existsSync(pidFile); count++) { await delay(20); }
            nativePid = Number(readFileSync(pidFile, "utf8"));
            expect(nativePid).toBeGreaterThan(0);
            const [lock] = readdirSync(directory).filter(name => name.endsWith(".lock"));
            const acquire = () => spawnSync("flock", ["-n", path.join(directory, lock), "true"], {timeout: 3000}).status;
            expect(acquire()).toBe(1);
            child.kill(signal);
            const result = await closed;
            expect(result.signal || result.code).toBeTruthy();
            for (let count = 0; count < 100 && !processStopped(nativePid); count++) { await delay(20); }
            expect(processStopped(nativePid)).toBe(true);
            for (let count = 0; count < 100 && acquire() !== 0; count++) { await delay(20); }
            expect(acquire()).toBe(0);
            expect(readdirSync(directory).filter(name => !name.endsWith(".lock"))).toEqual([]);
            expect(existsSync(path.join(f.root, metadata, "deps.json"))).toBe(false);
        } finally {
            if (child.exitCode === null && child.signalCode === null && child.pid) { process.kill(-child.pid, "SIGKILL"); }
            await closed;
        }
    }, 15_000);
});

describe.skipIf(!available && !required)("dependency writer inside a Docker image", () => {
    beforeAll(() => { if (!available) { throw new Error(`MULTIENV_REQUIRE_DOCKER=1${reason}`); } });
    it("passes the POSIX script inline and enforces generations without mounting any host checkout", () => {
        const f = checkout(), instructions = f.invalidate("deps");
        expect(instructions.status, instructions.stderr).toBe(0);
        const program = `set -eu
writer=$1
steps=$2
root=/isolated/project
mkdir -p "$root"
boot=$3
sh -c "$boot" sh "$root" "$writer" sh "$root" deps invalidate "$steps" sh -c 'printf "%s" "$2" > "$1/result"' sh "$root" 'image argv with spaces'
test "$(cat "$root/result")" = 'image argv with spaces'
test ! -e "$root/var/agent/dependency-evidence/base.generation"
test -s "$root/var/agent/dependency-evidence/build.generation"
status=0
sh -c "$boot" sh "$root" "$writer" sh "$root" deps stale touch "$root/unexpected" || status=$?
test "$status" = 75
test ! -e "$root/unexpected"
token=$(cat "$root/var/agent/dependency-evidence/deps.generation")
sh -c "$boot" sh "$root" "$writer" sh "$root" deps "$token" printf '%s' image-writer-passed
`;
        const result = spawnSync("docker", ["run", "--rm", "--network", "none", "alpine:3.22",
            "sh", "-c", program, "sh", writer, instructions.stdout.trim(), boot], {encoding: "utf8", timeout: 90_000});
        expect(result.status, result.stderr || result.error?.message).toBe(0);
        expect(result.stdout).toBe("image-writer-passed");
    }, 100_000);
});

it.skipIf(!available && !required)("guards manual exec and run with a custom entrypoint and a real terminal", {timeout: 180_000}, async () => {
    const f = await v2Fixture();
    const {worktree} = f;
    const service = {image: "busybox:1.37.0-musl", working_dir: "/workspace", volumes: [".:/workspace"],
        entrypoint: ["sleep"], command: ["600"], init: true};
    writeFileSync(path.join(worktree, "worker.yaml"), JSON.stringify({services: {worker: service}}));
    f.v2Data.stack.kinds.dev.composeFiles.local.push("worker.yaml");
    const {normalizeConfiguration} = await import(configModule);
    const {createEngine} = await import(engineModule);
    const engine = createEngine(normalizeConfiguration(f.v2Data), {managementRoot: f.root, callerRoot: worktree});
    await engine.run("up", 7);
    f.v2Data.commands.push({id: "deps", operation: "devDependencies", mode: "service", service: "worker", args: ["true"],
        completion: "Installed.", resume: "Retry.", evidence: {inputs: [], readyFiles: [], sharedDirectories: [],
            allowedSymlinkTargets: [], environmentPrefixes: [], ownershipDirectories: [], wrappers: []}});
    writeFileSync(path.join(f.root, ".agents/config/multienv.json"), JSON.stringify(f.v2Data));
    const generation = path.join(worktree, metadata, "deps.generation");
    const previous = () => existsSync(generation) ? readFileSync(generation, "utf8") : null;
    const user = process.getuid() + ":" + process.getgid();
    const data = ["one two", "", "--", "--help", "$(exit 8)"];
    const program = ["sh", "-c", 'printf "%s\\n" "$@" > result; exit 37', "sh", ...data];
    const invoke = args => spawnSync(process.execPath, args, {cwd: worktree, encoding: "utf8", timeout: 30000});
    const installed = installMultienv(() => mkdtempSync(path.join(f.root, ".git", "selective-")));
    const base = [path.join(installed, SKILL, "scripts/cli.mjs"), "compose", "--env", "dev"];
    for (const flags of [["--no-wait"], ["--dependency-write", "deps", "--no-wait", "--no-wait"],
        ["--dependency-write", "deps", "--dependency-write", "deps"]]) {
        const denied = invoke([...base, ...flags, "--", "exec", "-T", "worker", "--", "true"]);
        expect(denied.status).toBe(1);
        expect(previous()).toBeNull();
    }
    for (const operation of [["exec"], ["run", "--rm"]]) {
        const action = [...operation, "-T", "--user", user];
        const control = [...base, "--", ...action, ...(operation[0] === "run" ? ["--entrypoint", "sh"] : []),
            "worker", ...program.slice(operation[0] === "run" ? 1 : 0)];
        const before = previous();
        const raw = invoke(control);
        expect(raw.status, raw.stderr).toBe(37);
        expect(previous()).toBe(before);
        const file = path.join(worktree, "result");
        const expected = readFileSync(file, "utf8");
        expect(expected).toBe(data.join("\n") + "\n");
        rmSync(file);
        const guarded = invoke([...base, "--dependency-write", "deps", "--", ...action, "worker", "--", ...program]);
        expect(guarded.status, guarded.stderr).toBe(37);
        expect(readFileSync(file, "utf8")).toBe(expected);
        expect(previous()).not.toBe(before);
    }
    for (const invocation of [
        ["--", "exec", "-T", "worker"],
        ["--no-wait", "--", "run", "--rm", "--user", user, "worker"],
    ]) {
        const result = invoke([...base, "--dependency-write", "deps", ...invocation, "--", "sh", "-c", "echo ready"]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("ready");
    }
    for (const lock of ["dependencies", "assets"]) {
        const old = previous();
        const marker = path.join(worktree, metadata, "deps.json");
        writeFileSync(marker, JSON.stringify({generation: old}));
        await withLock(path.join(worktree, metadata, lock + ".lock"), "exclusive", () => {
            const refused = invoke([...base, "--dependency-write", "deps", "--no-wait", "--",
                "exec", "-T", "--user", user, "worker", "--", "touch", "unexpected"]);
            expect(refused.error).toBeUndefined();
            expect(refused.status).not.toBe(0);
        });
        expect(existsSync(path.join(worktree, "unexpected"))).toBe(false);
        expect(previous()).not.toBe(JSON.parse(readFileSync(marker, "utf8")).generation);
        expect(hostWriter(worktree, "deps", old, "true").status).toBe(75);
    }
    const terminal = [...base, "--dependency-write", "deps", "--", "exec", "--user", user, "worker", "--",
        "sh", "-c", "test -t 0 && test -t 1 && test -t 2 && echo terminal-ok"];
    const command = [process.execPath, ...terminal].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(" ");
    expect(execFileSync("script", ["-qefc", command, "/dev/null"], {cwd: worktree, encoding: "utf8"})).toContain("terminal-ok");
});

it("checks writer origin before either generation changes and pins the admitted bytes", async () => {
    const temp = () => {
        const root = mkdtempSync(path.join(tmpdir(), "writer-delivery-"));
        roots.push(root);
        return root;
    };
    const f = checkout(), installed = installMultienv(temp);
    const file = path.join(installed, SKILL, "assets/dependency-writer.sh");
    const outside = path.join(temp(), "dependency-writer.sh");
    writeFileSync(outside, "exit 86");
    const load = name => import(pathToFileURL(path.join(installed, ".agents/skills/_shared/scripts/multienv", name + ".mjs")));
    const {createEvidence} = await load("evidence");
    const {createEngine} = await load("engine");
    const {loadConfiguration} = await load("config");
    const config = loadConfiguration(path.join(f.root, ".agents/config/multienv.json"));
    const {modules, paths} = createEngine(config, {managementRoot: f.root, callerRoot: f.root});
    const impl = createEvidence(modules, config);
    const command = {...config.commands[1], mode: "service"};
    const manual = () => impl.manualWriter(f.root, f.root, {stage: "deps", program: ["true"]});
    let captured;
    const automatic = () => impl.execute(command, {paths, worktree: f.root}, {
        runtime: () => { writeFileSync(file, "exit 77"); return {image: "fixture", workingDirectory: f.root, user: "0:0"}; },
        contract: runtime => runtime, hook: () => null, run: args => { captured = args[4]; },
    });
    impl.invalidate(f.root, "deps");
    const generation = f.generation("deps");
    rmSync(file);
    for (const mode of ["missing", "empty", "file", "directory"]) {
        if (mode === "empty") { writeFileSync(file, " "); }
        if (mode === "file") { symlinkSync(outside, file); }
        if (mode === "directory") {
            rmSync(path.dirname(file), {recursive: true});
            symlinkSync(path.dirname(outside), path.dirname(file));
        }
        expect(manual).toThrow(/dependency-writer/);
        await expect(automatic()).rejects.toThrow(/dependency-writer/);
        expect(f.generation("deps")).toBe(generation);
        if (mode === "directory") { rmSync(path.dirname(file)); }
        else { rmSync(file, {force: true}); }
    }
    mkdirSync(path.dirname(file));
    writeFileSync(file, writer);
    const argv = manual();
    await automatic();
    expect(captured).toBe(writer);
    expect(argv).toContain(writer);
});
