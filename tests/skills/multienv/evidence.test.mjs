import {execFileSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {createHash} from "node:crypto";
import * as zlib from "node:zlib";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {describe, expect, it} from "vitest";
import {command, evidence, git, projectRuntime, repository} from "../../fixtures/multienv/project-runtime.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEvidence} from "../../../.agents/skills/_shared/scripts/multienv/evidence.mjs";
import {yarnInputs} from "../../../.agents/skills/multienv/scripts/installers.mjs";

const metadata = "var/agent/dependency-evidence";
const ownership = "var/agent/dependency-ownership";
const fixtureImage = `sha256:${"f".repeat(64)}`;
const okay = (stdout = "") => ({code: 0, stdout, stderr: ""});
const write = (root, relative, content, options) => {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, content, options);
};
const read = (root, relative) => readFileSync(path.join(root, relative), "utf8");
const step = (id, output, extra = {}) => command(id, "devDependencies", ["install-fixture", output, "two words"], {
    mode: "service", service: "app", user: "{uid}:{gid}", evidence: {
        ...evidence([`${output}/ready`]), inputs: [{path: "input"}, {path: "sources", include: ["*.js"]}],
        sharedDirectories: [output], allowedSymlinkTargets: [output], environmentPrefixes: ["BUILD_"],
        wrappers: [{path: "wrapper", marker: "WRITER_PROTOCOL=5"}], ...extra,
    },
});

function invalidator(configuration, atomicWrite = (file, content) => writeFileSync(file, content)) {
    return createEvidence({git: {safeDirectory: (root, relative) => {
        const directory = path.join(root, relative); mkdirSync(directory, {recursive: true}); return directory;
    }}, registry: {atomicWrite}, lock: {}}, configuration);
}

it("retires C before B even when DEV skips B and the writer is interrupted", () => {
    const commands = ["A", "C"].map(id => step(id, id));
    for (const id of ["A", "B", "C"]) { commands.push({...step(id, id), operation: "testDependencies"}); }
    const root = mkdtempSync(path.join(tmpdir(), "multienv-order-"));
    try {
        expect(invalidator({commands}).invalidate(root, "A")).toEqual(["A", "B", "C"]);
        const previous = ["A", "B", "C"].map(id => read(root, `${metadata}/${id}.generation`));
        const interrupted = invalidator({commands}, (file, content) => {
            writeFileSync(file, content);
            if (path.basename(file) === "B.generation") { throw new Error("interrupted"); }
        });
        expect(() => interrupted.invalidate(root, "A")).toThrow("interrupted");
        expect(read(root, `${metadata}/A.generation`)).toBe(previous[0]);
        expect(read(root, `${metadata}/B.generation`)).not.toBe(previous[1]);
        expect(read(root, `${metadata}/C.generation`)).not.toBe(previous[2]);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

it("refuses conflicting installation order before writing metadata", () => {
    const commands = [step("A", "a"), step("B", "b"), ...["B", "A"].map(id => ({...step(id, id), operation: "testDependencies"}))];
    const root = mkdtempSync(path.join(tmpdir(), "multienv-cycle-"));
    try {
        expect(() => invalidator({commands}).invalidate(root, "A")).toThrow("Cyclic dependency order");
        expect(readdirSync(root)).toEqual([]);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

it.each([false, true])("invalidates downstream installers across operations regardless of lifecycle key order (test first=%s)", testFirst => {
    const lifecycle = testFirst ? {testDependencies: ["yarn", "assets"], devDependencies: ["composer", "yarn"]}
        : {devDependencies: ["composer", "yarn"], testDependencies: ["yarn", "assets"]};
    const configuration = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"},
        installers: {composer: {service: "app", args: ["composer", "install"]}, yarn: {service: "app", args: ["yarn", "install"]}},
        commands: [{...step("assets", "assets"), operation: "testDependencies"}]}, {projectHooks: {lifecycle}});
    // Use the same evidence owner as public dependency-invalidate without starting a stack.
    const f = invalidator(configuration);
    const root = mkdtempSync(path.join(tmpdir(), "multienv-invalidation-"));
    try {
        expect(f.invalidate(root, "composer")).toEqual(["composer", "yarn", "assets"]);
        for (const name of ["composer", "yarn", "assets"]) { expect(read(root, `${metadata}/${name}.generation`)).toBeTruthy(); }
        expect(f.invalidate(root, "assets")).toEqual(["assets"]);
    } finally { rmSync(root, {recursive: true, force: true}); }
});

async function fixture({commands = [step("deps", "output")], hooks} = {}) {
    const f = await projectRuntime({commands, ...(hooks ? {hooks: {module: "hooks.mjs"}} : {})}, [7, 8, 9, 10, 11]);
    if (hooks) { write(f.root, "hooks.mjs", hooks); }
    const state = {runs: [], inspections: [], sources: new Map(), env: ["BUILD_MODE=one", "UNRELATED=one"], workdir: "/project",
        image: fixtureImage, mount: "valid", user: "1000:1000", install: null, owner: null, ambiguous: false, oneShot: false};
    const original = f.execute.getMockImplementation();
    f.execute.mockImplementation(async (binary, args, options) => {
        if (binary !== "docker") { return original(binary, args, options); }
        if (state.oneShot && args[0] === "image" && args[1] === "inspect") {
            return okay(JSON.stringify([{Id: state.image, Config: {WorkingDir: state.workdir, User: state.user, Env: state.env}}]));
        }
        if (state.oneShot && args[0] === "compose" && args.includes("config")) {
            const model = JSON.parse((await original(binary, args, options)).stdout);
            model.services.app.volumes = [{type: "bind", source: options.cwd, target: state.workdir}];
            return okay(JSON.stringify(model));
        }
        if (args[0] === "inspect" && args[1] === "--format") {
            state.inspections.push(args);
            const [item] = JSON.parse((await original(binary, ["inspect", args.at(-1)], options)).stdout);
            const root = state.sources.get(item.Id);
            return okay(JSON.stringify({...item, Image: state.image,
                Config: {...item.Config, Env: state.env, User: state.user, WorkingDir: state.workdir},
                Mounts: [{Type: "bind", Source: state.mount === "foreign" ? f.root : root, Destination: state.workdir, RW: state.mount !== "read-only"},
                    ...(state.mount === "nested" ? [{Type: "volume", Destination: `${state.workdir}/output`}] : [])]}));
        }
        if (args[0] === "compose" && args.includes("ps") && args.at(-1) === "app") {
            const result = await original(binary, args, options);
            for (const id of result.stdout.split("\n")) { state.sources.set(id, options.cwd); }
            return state.ambiguous ? okay(`${result.stdout}\n${result.stdout}`) : result;
        }
        if (args[0] === "compose" && args.includes("install-fixture")) {
            const output = args.at(-2);
            state.runs.push({root: options.cwd, output, args});
            write(options.cwd, `${output}/ready`, "complete", {mode: 0o751});
            return state.install ? state.install(options.cwd, output) : okay();
        }
        if (args[0] === "compose" && args.includes("install") && (args.includes("composer") || args.includes("yarn"))) {
            const composer = args.includes("composer"), output = composer ? "vendor" : "node_modules";
            state.runs.push({root: options.cwd, output, args});
            if (composer) {
                write(options.cwd, "vendor/autoload.php", "autoload"); write(options.cwd, "vendor/composer/installed.json", "installed");
            } else {
                write(options.cwd, "node_modules/.yarn-state.yml", "state"); write(options.cwd, ".yarn/install-state.gz", "state");
            }
            return state.install ? state.install(options.cwd, output) : okay();
        }
        if (args[0] === "compose" && args.includes("0:0") && args.some(arg => arg.includes("chown -hR") || arg.includes("printf owned"))) {
            return state.owner(args);
        }
        return original(binary, args, options);
    });
    async function prepare(issue = 7, input = "one") {
        await f.engine.run("prepare", issue, {branch: `issue/${issue}-fixture`});
        const root = path.join(f.engine.paths.worktrees, f.configuration.naming.envAlias(issue));
        write(root, "input", input);
        write(root, "sources/index.js", "js");
        write(root, "wrapper", "WRITER_PROTOCOL=5");
        return root;
    }
    const up = (issue = 7) => f.engine.run("up", issue);
    const rerun = (issue = 7) => {
        const {engine, configuration} = f;
        const worktree = path.join(engine.paths.worktrees, configuration.naming.envAlias(issue));
        const image = engine.modules.docker.imageTag(worktree, "dev");
        return engine.modules.commands.run("devDependencies", {paths: engine.paths, worktree, issue, kind: "dev", image});
    };
    const startApp = async (issue = 7) => {
        const {engine, configuration} = f;
        const worktree = path.join(engine.paths.worktrees, configuration.naming.envAlias(issue));
        const {docker} = engine.modules;
        await docker.prepareEnvironmentIdentity(engine.paths, worktree, issue, "dev");
        await docker.compose(worktree, issue, "dev", false, ["up", "-d", configuration.stack.services.dev.application]);
    };
    const entries = (name = "deps") => {
        const directory = path.join(f.engine.paths.directory, "dependency-artifacts", name);
        return existsSync(directory) ? readdirSync(directory).filter(key => /^[a-f0-9]{64}$/.test(key))
            .map(key => path.join(directory, key)) : [];
    };
    return {...f, state, prepare, up, rerun, startApp, entries};
}

describe("installer evidence through normal DEV activation", {timeout: 45_000}, () => {
    it.each(["bin/env dependency-invalidate; multienv/assets/dependency-writer.sh", "bin/env compose --dependency-write yarn"])("restores installers and invalidates branch inputs via %s", async writerEntry => {
        const {commands} = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"},
            installers: {composer: {service: "app", args: ["composer", "install", "--no-scripts"]},
                yarn: {service: "app", args: ["yarn", "install", "--immutable"]}}, writers: ["installer-entry"]});
        const f = await fixture({commands});
        f.state.owner = () => okay("owned");
        const inputs = root => {
            write(root, "composer.json", "{}"); write(root, "composer.lock", JSON.stringify({packages: []}));
            write(root, "package.json", JSON.stringify({dependencies: {branchOnly: "patch:local@file%3Avendor/acme/branch%23locator#~/.yarn/patches/local.patch"}}));
            write(root, "yarn.lock", "lock"); write(root, ".yarnrc.yml", "nodeLinker: node-modules\n");
            write(root, ".yarn/patches/local.patch", "patch");
            write(root, "installer-entry", writerEntry);
        };
        f.state.install = (root, output) => {
            if (output === "vendor") { write(root, "vendor/acme/branch/package.json", JSON.stringify({name: "branch-only", version: "1.0.0"})); }
            return okay();
        };
        const first = await f.prepare(), second = await f.prepare(8); inputs(first); inputs(second);
        // The manager has no local package; all discovery must use the selected issue root.
        for (const issue of [7, 8]) { await f.startApp(issue); await f.rerun(issue); }
        expect(f.state.runs.map(run => [run.root, run.output])).toEqual([[first, "vendor"], [first, "node_modules"]]);
        const yarn = commands.find(entry => entry.id === "yarn");
        expect(yarnInputs({root: second, evidence: yarn.evidence}).paths.has("vendor/acme/branch/package.json")).toBe(true);
        const marker = `${metadata}/yarn.json`, previous = read(second, marker);
        write(second, "vendor/acme/branch/package.json", JSON.stringify({name: "branch-only", version: "2.0.0"}));
        await f.rerun(8);
        expect(f.state.runs.at(-1)).toMatchObject({root: second, output: "node_modules"});
        expect(read(second, marker)).not.toBe(previous);
        for (const relative of [".npmrc", ".yarn/patches/local.patch", "yarn.lock"]) {
            const before = f.state.runs.length; write(second, relative, "changed"); await f.rerun(8);
            expect(f.state.runs.length).toBe(before + 1);
        }
        rmSync(path.join(second, "node_modules/.yarn-state.yml")); await f.rerun(8);
        expect(existsSync(path.join(second, "node_modules/.yarn-state.yml"))).toBe(true);
        write(second, "installer-entry", "COLLECTA_DEPENDENCY_WRITER_PROTOCOL=3 dependency-invalidate multienv/assets/dependency-writer.sh");
        const before = f.state.runs.length; await f.rerun(8); await f.rerun(8);
        expect(f.state.runs.length).toBe(before + 4);
        expect(JSON.parse(read(second, marker)).generation).not.toBe(read(second, `${metadata}/yarn.generation`));
    });
    it("reruns a failed installer with ready files and rejects old-format success", async () => {
        const f = await fixture(), root = await f.prepare();
        f.state.install = () => ({code: 8, stdout: "", stderr: "interrupted install"});
        await expect(f.up()).rejects.toThrow();
        expect(read(root, "output/ready")).toBe("complete");
        expect(existsSync(path.join(root, metadata, "deps.json"))).toBe(false);
        expect(f.entries()).toEqual([]);
        f.state.install = null;
        await f.up();
        const marker = `${metadata}/deps.json`;
        const success = JSON.parse(read(root, marker));
        expect(success).toMatchObject({version: 5, stage: "deps", generation: read(root, `${metadata}/deps.generation`)});
        write(root, marker, JSON.stringify({...success, version: 4}));
        await f.up();
        await f.up();
        expect(f.state.runs).toHaveLength(3);
        expect(f.state.runs[1].args).toEqual(expect.arrayContaining(["flock", "/project/var/agent/dependency-evidence/assets.lock", "install-fixture", "two words"]));
    });

    it("copies finished private results with modes and links and never replaces an existing result", async () => {
        const f = await fixture(), producer = await f.prepare(), receiver = await f.prepare(8), dirty = await f.prepare(9);
        f.state.install = (root, output) => {
            if (root === producer) { symlinkSync("ready", path.join(root, output, "relative")); symlinkSync("/project/output/ready", path.join(root, output, "absolute")); }
            return okay();
        };
        write(dirty, "output/local", "keep");
        await f.up(); await f.up(8); await f.up(9);
        expect(f.state.runs.map(run => run.root)).toEqual([producer, dirty]);
        expect(readlinkSync(path.join(receiver, "output/relative"))).toBe("ready");
        expect(readlinkSync(path.join(receiver, "output/absolute"))).toBe("/project/output/ready");
        expect(statSync(path.join(receiver, "output/ready")).mode & 0o777).toBe(0o751);
        write(receiver, "output/ready", "changed");
        expect(read(producer, "output/ready")).toBe("complete");
        expect(read(dirty, "output/local")).toBe("keep");
    });

    it.for(["tar", "tar.zst"])("restores a padded %s stream without rerunning the installer", async (encoding, context) => {
        const f = await fixture(), producer = await f.prepare(), receiver = await f.prepare(8);
        await f.up();
        const [entry] = f.entries();
        expect(entry).toBeDefined();
        const record = JSON.parse(read(entry, "entry.json"));
        if (record.encoding === "tree") { context.skip("Native archive tools are optional."); }
        if (encoding === "tar.zst" && typeof zlib.zstdCompressSync !== "function") { context.skip("Zstandard is not available in this Node runtime."); }
        const original = readFileSync(path.join(entry, `payload.${record.encoding}`));
        const archive = record.encoding === "tar.zst" ? zlib.zstdDecompressSync(original) : original;
        // Valid tar padding exceeds the pipe buffer, exposing readers that exit before producer EOF.
        const padded = Buffer.concat([archive, Buffer.alloc(2 * 1024 * 1024)]);
        const payload = encoding === "tar.zst" ? zlib.zstdCompressSync(padded) : padded;
        writeFileSync(path.join(entry, `payload.${encoding}`), payload);
        write(entry, "entry.json", JSON.stringify({...record, encoding, bytes: payload.length,
            sha256: createHash("sha256").update(payload).digest("hex")}));
        await f.up(8);
        expect(f.state.runs.map(run => run.root)).toEqual([producer]);
        expect(read(receiver, "output/ready")).toBe("complete");
    });

    it("keys sharing on inputs and effective service settings and retains three results per step", async () => {
        const f = await fixture();
        const results = [];
        for (const [issue, input, env] of [[7, "one", "one"], [8, "one", "two"], [9, "two", "two"], [10, "three", "two"], [11, "three", "two"]]) {
            const root = await f.prepare(issue, input);
            f.state.env = [`BUILD_MODE=${env}`, `IGNORED=${issue}`];
            await f.startApp(issue);
            await f.rerun(issue);
            results.push(root);
        }
        expect(f.state.runs.map(run => run.root)).toEqual(results.slice(0, -1));
        expect(f.entries()).toHaveLength(3);
        expect(new Set(f.entries().map(entry => JSON.parse(read(entry, "entry.json")).version))).toEqual(new Set([3]));
    });

    it("publishes once for concurrent fresh worktrees and removes only abandoned dependency staging", async () => {
        const f = await fixture(), first = await f.prepare(), second = await f.prepare(8);
        write(first, "var/agent/run/dependency-artifact-aB3dE6/payload", "partial");
        write(first, "var/agent/run/keep/payload", "unrelated");
        f.state.install = async () => { await delay(200); return okay(); };
        await f.startApp();
        await f.startApp(8);
        await Promise.all([f.rerun(), f.rerun(8)]);
        expect(f.state.runs).toHaveLength(1);
        expect(f.entries()).toHaveLength(1);
        expect(read(first, "output/ready")).toBe(read(second, "output/ready"));
        expect(existsSync(path.join(first, "var/agent/run/dependency-artifact-aB3dE6"))).toBe(false);
        expect(read(first, "var/agent/run/keep/payload")).toBe("unrelated");
    });

    it("rejects escaping links and reinstalls after archive corruption", async () => {
        const f = await fixture(), first = await f.prepare(), second = await f.prepare(8), third = await f.prepare(9);
        f.state.install = (root, output) => {
            if (root === first) { symlinkSync("/outside/output", path.join(root, output, "escape")); }
            return okay();
        };
        await f.startApp();
        await f.rerun();
        expect(f.entries()).toHaveLength(0);
        await f.startApp(8);
        await f.rerun(8);
        const [entry] = f.entries();
        const record = JSON.parse(read(entry, "entry.json"));
        if (record.encoding === "tree") { rmSync(path.join(entry, "results/output/ready")); }
        else { writeFileSync(path.join(entry, `payload.${record.encoding}`), Buffer.alloc(record.bytes)); }
        await f.startApp(9);
        await f.rerun(9);
        expect(f.state.runs.map(run => run.root)).toEqual([first, second, third]);
    });

    it("qualifies before hashing, filters names and treats hook refusal and exceptions distinctly", async () => {
        const f = await fixture({commands: [step("deps", "output", {qualificationHook: "qualify", readinessHook: "ready"})], hooks: `
            import {existsSync,readFileSync} from "node:fs";
            import path from "node:path";
            export const qualify = ({root,runtime}) => {
                if (runtime.environment.BUILD_MODE !== "one") throw Error("wrong hook runtime");
                return !existsSync(path.join(root,"skip-evidence"));
            };
            export const ready = ({root}) => {
                if (existsSync(path.join(root,"throw"))) throw Error("hook failed");
                return readFileSync(path.join(root,"output/ready"),"utf8") === "complete" && !existsSync(path.join(root,"reject"));
            };
        `});
        const root = await f.prepare();
        await f.up();
        const marker = `${metadata}/deps.json`, before = JSON.parse(read(root, marker));
        write(root, "sources/notes.txt", "ignored");
        await f.rerun();
        expect(f.state.runs).toHaveLength(1);
        write(root, "sources/index.js", "changed");
        await f.rerun();
        expect(JSON.parse(read(root, marker)).inputs).not.toBe(before.inputs);
        write(root, "skip-evidence", "");
        await f.rerun();
        expect(f.state.runs.at(-1).args).not.toContain("flock");
        const last = JSON.parse(read(root, marker));
        expect(read(root, `${metadata}/deps.generation`)).not.toBe(last.generation);
        const second = await f.prepare(8);
        write(second, "input", "different");
        write(second, "reject", "");
        await expect(f.up(8)).rejects.toThrow("Incomplete results for dependency step deps");
        expect(existsSync(path.join(second, marker))).toBe(false);
        rmSync(path.join(second, "reject"));
        write(second, "throw", "");
        await expect(f.rerun(8)).rejects.toThrow("hook failed");
    });

    it("runs the readiness hook for the restored root and refuses publication with a missing wrapper marker", async () => {
        const f = await fixture({commands: [step("build", "output", {readinessHook: "ready",
            wrappers: [{path: "wrapper", marker: "WRITER_PROTOCOL=5"}, {path: "other", marker: "active"}]})], hooks: `
            import {appendFileSync,existsSync} from "node:fs";
            import path from "node:path";
            export const ready = ({root,worktree,step}) => {
                appendFileSync(path.join(worktree,"hook.log"), root + "\\n");
                return step === "build" && existsSync(path.join(root,"output/ready"));
            };
        `});
        const first = await f.prepare(), second = await f.prepare(8), third = await f.prepare(9);
        write(first, "other", "active"); write(second, "other", "active"); write(third, "other", "old");
        for (const issue of [7, 8, 9]) {
            await f.startApp(issue);
            await f.rerun(issue);
            if (issue === 7) { expect(f.entries("build"), "The producer must publish the build artifact before restore is tested.").toHaveLength(1); }
        }
        expect(read(second, "hook.log")).toContain("dependency-artifact-");
        expect(f.state.runs.map(run => run.root)).toEqual([first, third]);
        expect(existsSync(path.join(third, metadata, "build.json"))).toBe(false);
    });

    it("disables evidence for ambiguous containers, invalid mounts and uses the effective image, user and directory", async () => {
        const definition = step("deps", "output");
        delete definition.user;
        const f = await fixture({commands: [definition]}), root = await f.prepare();
        for (const [index, mount] of ["foreign", "nested", "read-only"].entries()) {
            f.state.mount = mount;
            await (index ? f.rerun() : f.up());
            expect(existsSync(path.join(root, metadata, "deps.json"))).toBe(false);
        }
        f.state.mount = "valid"; f.state.ambiguous = true;
        await expect(f.rerun()).rejects.toThrow("Cannot confirm Compose exec target");
        f.state.ambiguous = false; await f.rerun(); await f.rerun();
        expect(f.state.runs).toHaveLength(4);
        f.state.image = `sha256:${"e".repeat(64)}`; await f.rerun();
        f.state.user = "900:900"; await f.rerun();
        f.state.workdir = "/other"; await f.rerun();
        expect(f.state.runs).toHaveLength(7);
    });

    it("uses the rendered service and immutable image for a one-shot service command", async () => {
        const f = await fixture({commands: [{...step("deps", "output"), action: "run",
            env: {BUILD_MODE: "override", EXPLICIT_VALUE: "{issue}"}}]});
        f.state.oneShot = true;
        const root = await f.prepare();
        await f.up(); await f.rerun();
        expect(f.state.runs).toHaveLength(1);
        expect(f.state.runs[0].args).toEqual(expect.arrayContaining(["run", "--rm", "--no-deps", "BUILD_MODE=override", "flock"]));
        expect(existsSync(path.join(root, metadata, "deps.json"))).toBe(true);
        f.state.env = ["BUILD_MODE=changed-service-default"];
        await f.rerun();
        expect(f.state.runs).toHaveLength(1);
        const second = await f.prepare(8);
        await f.up(8);
        expect(f.state.runs.map(run => run.root)).toEqual([root, second]);
    });

    it("invalidates later consumers on nested input and command changes, and retains no success from changed generations", async () => {
        const f = await fixture({commands: [step("deps", "output"), step("build", "built")]}), root = await f.prepare();
        f.state.install = (checkout, output) => {
            if (output === "output") { f.engine.modules.commands.invalidateDependencies(checkout, "deps"); }
            return okay();
        };
        await f.up();
        expect(existsSync(path.join(root, metadata, "deps.json"))).toBe(false);
        Object.assign(f.state, {install: null});
        await f.rerun();
        const generations = () => ["deps", "build"].map(id => read(root, `${metadata}/${id}.generation`));
        const old = generations();
        write(root, "sources/nested/index.js", "new");
        await f.rerun();
        expect(generations().every((value, i) => value !== old[i])).toBe(true);
        expect(f.state.runs.map(run => run.output)).toEqual(["output", "built", "output", "built", "output", "built"]);
    });

    it("probes ownership before repair, refuses symlink roots and checks the writer result", async () => {
        const f = await fixture({commands: [step("deps", "output", {ownershipDirectories: ["output"]})]}), root = await f.prepare();
        let mismatched = true;
        const calls = [];
        f.state.owner = args => {
            const repair = args.some(value => value.includes("chown -hR"));
            calls.push(repair ? "repair" : "check");
            expect(args.at(-1)).toBe("./output");
            if (repair) { mismatched = false; }
            return okay(repair ? "" : mismatched ? "mismatch" : "owned");
        };
        await f.up();
        expect(calls).toEqual(["check", "repair", "check", "check"]);
        await f.rerun();
        expect(calls.at(-1)).toBe("check");
        const second = await f.prepare(8, "different");
        symlinkSync(path.join(root, "output"), path.join(second, "output"));
        await expect(f.up(8)).rejects.toThrow("must be real directories");
        rmSync(path.join(second, "output"));
        f.state.owner = () => okay("");
        await expect(f.rerun(8)).rejects.toThrow("Unconfirmed dependency ownership");
        expect(f.state.runs).toHaveLength(1);
        expect(existsSync(path.join(second, ownership, "success.json"))).toBe(false);
        f.state.owner = () => okay("owned");
        f.state.install = () => { f.state.owner = () => okay("mismatch"); return okay(); };
        await expect(f.rerun(8)).rejects.toThrow("incorrect ownership");
    });

    it("leaves an interrupted step and later consumers stale after external invalidation", async () => {
        const f = await fixture({commands: [step("deps", "output"), step("build", "built")]}), root = await f.prepare();
        await f.up();
        const before = ["deps", "build"].map(id => JSON.parse(read(root, `${metadata}/${id}.json`)).generation);
        expect(f.engine.modules.commands.invalidateDependencies(root, "deps")).toEqual(["deps", "build"]);
        write(root, "output/ready", "partial external result");
        await f.up();
        expect(f.state.runs.map(run => run.output)).toEqual(["output", "built", "output", "built"]);
        expect(["deps", "build"].every((id, i) => before[i] !== JSON.parse(read(root, `${metadata}/${id}.json`)).generation)).toBe(true);
    });
});

it("fingerprints the selected hook across fresh processes", () => {
    const root = repository(), adapter = path.join(root, "adapter");
    git(root, "worktree", "add", "--detach", "-q", adapter);
    const input = JSON.parse(readFileSync(new URL("../../fixtures/multienv/config.json", import.meta.url)));
    input.hooks = {module: "hook.mjs"};
    input.commands = [command("build", "devDependencies", ["touch", "ready"], {
        evidence: {...evidence(["ready"]), readinessHook: "valid"},
    })];
    write(adapter, ".agents/config/multienv.json", JSON.stringify(input));
    const module = "export function valid() { return true; }";
    write(root, "hook.mjs", "throw Error('wrong hook')");
    write(adapter, "hook.mjs", module);
    const directory = new URL("../../../.agents/skills/_shared/scripts/multienv/", import.meta.url).href;
    const run = () => {
        execFileSync(process.execPath, ["--input-type=module", "-e", `
            import {loadProjectConfiguration} from "${directory}config.mjs";
            import {createEngine} from "${directory}engine.mjs";
            const managementRoot = process.cwd();
            const config = await loadProjectConfiguration(undefined, {managementRoot, adapterRoot: "adapter"});
            const {paths, modules} = createEngine(config, {managementRoot, callerRoot: managementRoot});
            await modules.commands.run("devDependencies", {paths, worktree: managementRoot, kind: "dev"});
        `], {cwd: root});
        return JSON.parse(read(root, metadata + "/build.json"));
    };
    const first = run();
    write(root, "hook.mjs", module);
    expect(run()).toEqual(first);
    write(adapter, "hook.mjs", module + "\n");
    const changed = run();
    expect(changed.inputs).not.toBe(first.inputs);
    expect(changed.generation).not.toBe(first.generation);
});
