import {installMultienv, SKILL} from "../../fixtures/multienv/selective-install.mjs";
import {privateRuntime} from "../../fixtures/multienv/private-runtime.mjs";
import {withProjectRuntime} from "../../../.agents/skills/multienv/scripts/project-runtime.mjs";
import {projectOperation, socketExecutor} from "../../../.agents/skills/_shared/scripts/multienv/project-runtime.mjs";
import {execFileSync, spawn, spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, expect, it, vi} from "vitest";
import {normalizeConfiguration, loadProjectConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {syntheticConfiguration} from "../../fixtures/multienv/config.mjs";
import {git, projectRuntime, evidence} from "../../fixtures/multienv/project-runtime.mjs";

const cli = fileURLToPath(new URL("../../../.agents/skills/multienv/scripts/cli.mjs", import.meta.url));
const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));

function mainFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "compose-main-")); roots.push(root);
    git(root, "init", "-q", "--initial-branch=main");
    mkdirSync(path.join(root, "bin")); mkdirSync(path.join(root, ".agents/config"), {recursive: true});
    writeFileSync(path.join(root, "hooks.mjs"), "export const mainProjects = {dev: 'example-main-dev', test: 'example-main-test'};");
    const kinds = Object.fromEntries(["dev", "test"].map(kind => [kind, {composeFiles: {local: [`${kind}.yaml`]}, environmentFiles: [`.env.${kind}`], variants: {logging: {composeFiles: ["logging.yaml"], profiles: ["logging"]}}}]));
    const data = {version: 2, namespace: "example", git: {baseRef: "origin/main"}, hooks: {module: "hooks.mjs"},
        ports: {base: 20000, issueStep: 10, bindings: {http: {offset: 0, kinds: ["dev", "test"]}}},
        stack: {image: {tag: "example:{kind}"}, services: {database: "db", application: "app", web: "web"}, unsetEnvironment: ["DB_HOST", "EMAIL_CORE_SMTP_HOST"], kinds}};
    const config = path.join(root, ".agents/config/multienv.json"); writeFileSync(config, JSON.stringify(data));
    for (const kind of ["dev", "test"]) {
        writeFileSync(path.join(root, `.env.${kind}`), `APP_IMAGE=image:${kind}\n`);
        writeFileSync(path.join(root, `${kind}.yaml`), `services:\n  app:\n    image: alpine:3.23\n`);
    }
    writeFileSync(path.join(root, "bin/docker"), `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.writeFileSync(process.env.TRACE, JSON.stringify({args, image: process.env.APP_IMAGE, dbHost: process.env.DB_HOST, mailHost: process.env.EMAIL_CORE_SMTP_HOST}));
if (process.env.PROBE === 'signal') {
    process.on('SIGINT', () => { fs.writeFileSync(process.env.SIGNAL_TRACE, 'SIGINT'); process.exit(130); });
    process.on('SIGTERM', () => { fs.writeFileSync(process.env.SIGNAL_TRACE, 'SIGTERM'); process.exit(143); });
    process.stdout.write('ready\\n'); setInterval(() => {}, 1000);
} else if (process.env.PROBE === 'stream') {
    process.stdout.write('early\\n');
    let input = ''; process.stdin.on('data', chunk => input += chunk);
    process.stdin.on('end', () => { process.stdout.write(input); process.stderr.write('stderr-proof\\n'); process.exit(23); });
} else if (process.env.PROBE === 'tty') {
    process.stdout.write(JSON.stringify([!!process.stdin.isTTY, !!process.stdout.isTTY, !!process.stderr.isTTY]));
}
`, {mode: 0o755});
    return {root, config, env: {...process.env, PATH: `${root}/bin:${process.env.PATH}`, TRACE: path.join(root, "trace.json"), SIGNAL_TRACE: path.join(root, "signal.txt"), DB_HOST: "host-collision", EMAIL_CORE_SMTP_HOST: "host-collision"}};
}
const parameters = f => [cli, "--config", f.config, "compose", "--env", "test", "--", "config"];

it.each(["dev", "test"])("renders main %s without issue state and applies its environment policy", kind => {
    const f = mainFixture(), args = parameters(f); args[args.indexOf("test")] = kind;
    const child = spawnSync(process.execPath, args, {cwd: f.root, env: f.env, encoding: "utf8"});
    expect(child.stderr).toBe(""); expect(child.status).toBe(0);
    const trace = JSON.parse(readFileSync(f.env.TRACE));
    expect(trace.args).toContain(`example-main-${kind}`); expect(trace.image).toBe(`image:${kind}`);
    expect(trace.dbHost).toBe(kind === "dev" ? "host-collision" : void 0);
    expect(trace.mailHost).toBe(kind === "dev" ? "host-collision" : void 0);
    expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
});

it("selects named variants and explicit env input through the public CLI", () => {
    const f = mainFixture(); writeFileSync(path.join(f.root, "custom.env"), "APP_IMAGE=image:custom\n");
    const args = parameters(f); args.splice(args.indexOf("--"), 0, "--variant", "logging", "--env-file", "custom.env");
    const result = spawnSync(process.execPath, args, {cwd: f.root, env: f.env, encoding: "utf8"});
    expect(result.status, result.stderr).toBe(0);
    const trace = JSON.parse(readFileSync(f.env.TRACE));
    expect(trace.args).toContain(path.join(f.root, "logging.yaml"));
    expect(trace.args).toContain("logging"); expect(trace.args).toContain(path.join(f.root, "custom.env"));
    expect(trace.image).toBe("image:custom");
});

it("previews only structural arguments without exposing values, including on failure", () => {
    const f = mainFixture(), marker = "secret-marker";
    const file = "operator's file.env";
    writeFileSync(path.join(f.root, file), `SECRET=${marker}\n`);
    const args = ["exec", "-e", `NAME=${marker}`, "app", "bin/console", "--password", marker, `--password=${marker}`, "two words"];
    const run = (options, command = args) => spawnSync(process.execPath, [cli, "compose", "--env", "test", ...options, "--", ...command],
        {cwd: f.root, env: f.env, encoding: "utf8"});
    const preview = run(["--dry-run", "--env-file", file]);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain("docker compose -f ");
    expect(preview.stdout).toContain("--project-name example-main-test exec -e '***' app bin/console --password '***' '--password=***'");
    expect(preview.stdout).toContain("operator'\\''s file.env");
    const command = ["run", "--rm", "app", marker];
    const implicit = run(["--dry-run"], command);
    expect(implicit.status, implicit.stderr).toBe(0);
    expect(implicit.stdout).toContain("run --rm app '***'");
    expect(implicit.stdout + implicit.stderr).not.toContain(marker);
    const error = run(["--dry-run", "--variant", marker]);
    expect(error.status).toBe(1);
    expect(preview.stdout + preview.stderr + error.stdout + error.stderr).not.toContain(marker);
    expect(existsSync(f.env.TRACE)).toBe(false);
    expect(existsSync(path.join(f.root, ".worktree"))).toBe(false);
    expect(run([], command).status).toBe(0);
    expect(JSON.parse(readFileSync(f.env.TRACE)).args.slice(-command.length)).toEqual(command);
    const actual = run(["--env-file", file]);
    expect(actual.status, actual.stderr).toBe(0);
    expect(JSON.parse(readFileSync(f.env.TRACE)).args.slice(-args.length)).toEqual(args);
});

it("uses the adapter's own keys and the selected files for issue interpolation", async () => {
    const f = mainFixture();
    const data = JSON.parse(readFileSync(f.config));
    data.stack.kinds.dev.environmentFiles.push(".env.worktree.local");
    writeFileSync(f.config, JSON.stringify(data));
    writeFileSync(path.join(f.root, "hooks.mjs"), `export const environmentFiles = v => ({
        ".env.worktree.local": {WEB_PORT: v["port.http"], ADDRESS: v.defaultUri, HOST_BIND_IP: "127.0.0.1"}
    });`);
    const configuration = await loadProjectConfiguration(f.config, {managementRoot: f.root});
    const engine = createEngine(configuration, {managementRoot: f.root, callerRoot: f.root});
    writeFileSync(path.join(f.root, ".env.worktree.local"), "WEB_PORT=20070\nADDRESS=https://edge\nHOST_BIND_IP=127.0.0.1\nOTHER=file\nAPP_IMAGE=image:issue\n");
    try {
        for (const key of ["WEB_PORT", "ADDRESS", "HOST_BIND_IP", "OTHER", "APP_IMAGE"]) { vi.stubEnv(key, "shell"); }
        const {env} = engine.modules.docker.composeInvocation(f.root, 7, "dev", true);
        for (const key of ["WEB_PORT", "ADDRESS", "HOST_BIND_IP"]) { expect(env).not.toHaveProperty(key); }
        expect(env).toMatchObject({OTHER: "shell", APP_IMAGE: "image:issue"});
    } finally { vi.unstubAllEnvs(); }
});

it("streams before exit, passes stdin and stderr, and returns the child's code", async () => {
    const f = mainFixture();
    const child = spawn(process.execPath, parameters(f), {cwd: f.root, env: {...f.env, PROBE: "stream"}, stdio: "pipe"});
    let out = "", err = "", closed = false;
    child.stdout.on("data", chunk => { out += chunk; }); child.stderr.on("data", chunk => { err += chunk; });
    const exit = new Promise(resolve => child.on("close", code => { closed = true; resolve(code); }));
    try { await vi.waitFor(() => expect(out).toContain("early\n")); expect(closed).toBe(false); }
    finally { child.stdin.end("stdin-proof\n"); }
    expect(await exit).toBe(23); expect(out).toBe("early\nstdin-proof\n"); expect(err).toBe("stderr-proof\n");
});

it.each(["SIGINT", "SIGTERM"])("forwards %s to public Compose and joins its exit", async signal => {
    const f = mainFixture(), child = spawn(process.execPath, parameters(f), {cwd: f.root, env: {...f.env, PROBE: "signal"}, stdio: "pipe"});
    let out = ""; child.stdout.on("data", chunk => { out += chunk; });
    const exit = new Promise(resolve => child.on("close", resolve));
    try { await vi.waitFor(() => expect(out).toContain("ready\n")); }
    finally { child.kill(signal); }
    expect(await exit).toBe(signal === "SIGINT" ? 130 : 143);
    expect(readFileSync(f.env.SIGNAL_TRACE, "utf8")).toBe(signal);
});

it("preserves all three terminal descriptors", () => {
    const f = mainFixture();
    // script allocates a real PTY; no additional package is needed.
    const command = [process.execPath, ...parameters(f)].map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
    const result = execFileSync("script", ["-qefc", command, "/dev/null"], {cwd: f.root, env: {...f.env, PROBE: "tty"}, encoding: "utf8"});
    expect(result).toContain("[true,true,true]");
});

it("rejects Compose model overrides before launching Docker", () => {
    const f = mainFixture(), args = parameters(f); args.splice(-1, 1, "-p", "foreign", "up");
    const child = spawnSync(process.execPath, args, {cwd: f.root, env: f.env, encoding: "utf8"});
    expect(child.status).toBe(1); expect(child.stderr).toContain("launcher options");
    expect(existsSync(f.env.TRACE)).toBe(false);
});

it.each(["dev", "test"])("guards the %s service file even with explicit interpolation", async kind => {
    const base = syntheticConfiguration();
    const files = [".env." + kind, ".env.local"];
    const f = await projectRuntime({stack: {environmentFiles: {...base.stack.environmentFiles, [kind]: files}}});
    const key = f.configuration.database.kinds[kind].template.passwordEnvironment;
    const invocation = options => f.engine.modules.docker.composeInvocation(f.root, null, kind, false, {projectName: "main", ...options});
    for (const input of [...files, "explicit.env"]) {
        for (const name of [...files, "explicit.env"]) {
            writeFileSync(path.join(f.root, name), name === input ? "export " + key + "=sentinel\n" : "OTHER=value\n");
        }
        expect(() => invocation({envFile: "explicit.env"})).toThrow("Reserved template password");
        if (input !== "explicit.env") { expect(() => invocation({})).toThrow("Reserved template password"); }
        expect(f.execute).not.toHaveBeenCalled();
    }
    writeFileSync(path.join(f.root, "explicit.env"), "OTHER=valid");
    expect(invocation({envFile: "explicit.env"}).args).toContain(path.join(f.root, "explicit.env"));
});

it("protects public issue execution and refuses overlay/ownership/generation changes before effects", async () => {
    const f = await projectRuntime(); await f.prepare(); await f.engine.run("up", 7);
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    f.execute.mockClear();
    for (const args of [["wait", "app"], ["logs", "-f"], ["logs", "--follow"], ["events"]]) {
        await expect(engine.run("compose", "dev", args)).rejects.toThrow("observers");
    }
    await expect(engine.run("compose", "dev", ["exec", "-T", "app", "true"])).resolves.toMatchObject({code: 0});
    const effect = () => f.execute.mock.calls.filter(([cmd, args, options]) => cmd === "docker" && args[0] === "compose" && options.stdio === "inherit");
    expect(effect()).toHaveLength(1);
    const overlay = path.join(f.worktree, "var/agent/environment-dev.compose.json"), saved = readFileSync(overlay, "utf8");
    const originalLabels = new Map([...f.fake.containers].map(([id, container]) => [id, {...container.Config.Labels}]));
    const databaseOverlay = path.join(f.worktree, "var/agent/database-dev.compose.json"), savedDatabase = readFileSync(databaseOverlay, "utf8");
    for (const mutation of ["symlink", "database-symlink", "foreign", "generation"]) {
        f.execute.mockClear();
        if (mutation === "symlink") { rmSync(overlay); symlinkSync("/missing-overlay", overlay); }
        else if (mutation === "database-symlink") { rmSync(databaseOverlay); symlinkSync("/missing-database", databaseOverlay); }
        else {
            writeFileSync(overlay, saved);
            const container = [...f.fake.containers.values()].find(item => item.Config.Labels["com.docker.compose.service"] === "app");
            container.Config.Labels[`${f.configuration.labelPrefix}${mutation === "foreign" ? "installation" : "attempt"}`] = "foreign";
        }
        await expect(engine.run("compose", "dev", ["exec", "-T", "app", "true"])).rejects.toThrow();
        expect(effect()).toHaveLength(0);
        if (mutation === "symlink") { rmSync(overlay); writeFileSync(overlay, saved); }
        else if (mutation === "database-symlink") { rmSync(databaseOverlay); writeFileSync(databaseOverlay, savedDatabase); }
        else {
            for (const [id, container] of f.fake.containers) { container.Config.Labels = {...originalLabels.get(id)}; }
        }
    }
});

it("previews stopped TEST without acquiring a runtime lease or preparing dependencies", async () => {
    const f = await projectRuntime();
    await f.prepare();
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const before = f.record();
    f.execute.mockClear();
    const result = await engine.run("compose", "test", ["exec", "-T", "app", "tool", "private"], {dryRun: true});
    expect(result.preview).toContain("exec -T app tool '***'");
    expect(result.preview).not.toContain("private");
    expect(f.execute.mock.calls.filter(([cmd]) => cmd === "docker")).toHaveLength(0);
    expect(f.record()).toEqual(before);
    expect(existsSync(path.join(f.worktree, "var/agent/environment-test.compose.json"))).toBe(false);
});

it("shows Compose help without preparing TEST and activates it for program help", async () => {
    const f = await projectRuntime();
    await f.prepare();
    await f.engine.run("up", 7);
    const before = f.record();
    const execute = vi.fn((binary, args, options) => args.includes("--help") && args.includes("up")
        ? {code: 0, stdout: "usage", stderr: ""} : f.execute(binary, args, options));
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute});
    await expect(engine.run("compose", "test", ["up", "--help"])).resolves.toMatchObject({stdout: "usage"});
    expect(f.record()).toEqual(before);
    expect(execute.mock.calls.filter(([binary]) => binary === "docker")).toHaveLength(1);
    expect(existsSync(path.join(f.worktree, "var/agent/environment-test.compose.json"))).toBe(false);
    await engine.run("compose", "test", ["run", "--rm", "app", "tool", "--help"]);
    expect(f.record().initialization.test.status).toBe("ready");
    expect(execute.mock.calls.at(-1)[1].slice(-5)).toEqual(["run", "--rm", "app", "tool", "--help"]);
});

it.each(["explicit", "on-demand"])("prepares TEST-only env_file before the first %s model inspection", async activation => {
    const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [
        {id: "test-files", operation: "prepareFiles", kind: "test", mode: "hook", hook: "files", completion: "File written.", resume: "Repeat."},
    ]});
    writeFileSync(path.join(f.root, "project-hooks.mjs"), `import fs from 'node:fs';
        export function files({worktree}) { fs.appendFileSync(worktree + '/test-only.env', 'READY=yes\\n'); }`);
    await f.prepare();
    await f.engine.run("up", 7);
    const file = path.join(f.worktree, "test-only.env");
    expect(existsSync(file)).toBe(false);
    const execute = f.execute.getMockImplementation();
    let renders = 0;
    f.execute.mockImplementation((binary, args, options) => {
        if (binary === "docker" && args.includes(f.configuration.projectName(7, "test")) && args.includes("config")) {
            renders++;
            if (!existsSync(file)) { throw new Error("Missing required env_file"); }
        }
        return execute(binary, args, options);
    });
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    if (activation === "explicit") { await engine.run("testStart", 7); }
    else { await engine.run("compose", "test", ["up", "-d"]); }
    expect(renders).toBeGreaterThan(0);
    expect(readFileSync(file, "utf8")).toBe("READY=yes\n");
    expect(f.record().initialization.test.status).toBe("ready");
});

it.each(["exec", "run", "up"])("starts TEST on first %s after DEV up, while prepared environments remain disabled", async action => {
    const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [{id: "start-services", operation: "testDependencies", mode: "hook", hook: "startServices", completion: "Services start.", resume: "Repeat start."}]});
    writeFileSync(path.join(f.root, "project-hooks.mjs"), 'export async function startServices({compose}) { await compose(["up", "-d"]); }');
    await f.prepare();
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const args = action === "up" ? ["up", "-d"] : action === "run" ? ["run", "--rm", "app", "true"] : ["exec", "-T", "app", "true"];
    await expect(engine.run("compose", "test", args)).rejects.toThrow(/explicitly before using TEST on demand/);
    await f.engine.run("up", 7);
    expect(f.record().initialization?.test?.status).not.toBe("ready");
    await expect(engine.run("compose", "test", args)).resolves.toMatchObject({code: 0});
    expect(f.record().initialization.test.status).toBe("ready");
    expect(f.record().runtimeMode).toBe("full");
});

it("refuses DEV and TEST on a different branch of the same issue before changing shared state", async () => {
    const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [{id: "start-services", operation: "testDependencies", mode: "hook", hook: "startServices", completion: "Services start.", resume: "Repeat start."}]});
    writeFileSync(path.join(f.root, "project-hooks.mjs"), 'export async function startServices({compose}) { await compose(["up", "-d"]); }');
    await f.prepare();
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    await f.engine.run("up", 7);
    const run = () => engine.run("compose", "test", ["exec", "-T", "app", "true"]);
    await run();
    expect((await f.engine.run("testReadiness", 7)).current).toBe(true);
    git(f.worktree, "switch", "-c", "issue/7-second");
    await expect(engine.run("guardRuntime", "dev")).rejects.toThrow("issue/7-test");
    await expect(engine.run("up", 7)).rejects.toThrow("issue/7-test");
    await expect(run()).rejects.toThrow("issue/7-test");
    expect((await engine.run("testReadiness", 7)).current).toBe(false);
    expect(f.record().branch).toBe("issue/7-test");
    git(f.worktree, "switch", "issue/7-test");
    expect(await engine.run("testStart", 7, {ifNeeded: true})).toMatchObject({reused: true});
});

it("keeps prepared DEV/TEST disabled, leaves stopped TEST alone on inspection, and starts it on demand for exec", async () => {
    const f = await projectRuntime({hooks: {module: "project-hooks.mjs"}, commands: [{id: "start-services", operation: "testDependencies", mode: "hook", hook: "startServices", completion: "Services start.", resume: "Repeat start."}]});
    writeFileSync(path.join(f.root, "project-hooks.mjs"), 'export async function startServices({compose}) { await compose(["up", "-d"]); }');
    await f.prepare();
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    for (const kind of ["dev", "test"]) { await expect(engine.run("compose", kind, ["ps"])).rejects.toThrow(/not enabled/); }
    await f.engine.run("testStart", 7);
    await f.engine.run("testStop", 7);
    const testOverlay = path.join(f.worktree, "var/agent/environment-test.compose.json"), saved = readFileSync(testOverlay, "utf8");
    const foreign = JSON.parse(saved), identity = foreign["x-multienv-environment"];
    identity.installationId = "foreign";
    const labels = f.engine.modules.resources.resourceLabels(identity);
    for (const service of Object.values(foreign.services)) { service.labels = labels; }
    foreign.networks.default.labels = labels;
    writeFileSync(testOverlay, JSON.stringify(foreign)); f.execute.mockClear();
    await expect(engine.run("compose", "test", ["exec", "-T", "app", "true"])).rejects.toThrow(/ownership labels/);
    expect(f.execute.mock.calls.some(([command, args]) => command === "docker" && args[0] === "compose" && args.includes("up"))).toBe(false);
    expect(readFileSync(testOverlay, "utf8")).toBe(JSON.stringify(foreign));
    writeFileSync(testOverlay, saved);
    await expect(engine.run("compose", "test", ["ps"])).resolves.toMatchObject({code: 0});
    await expect(engine.run("compose", "test", ["stop"])).resolves.toMatchObject({code: 0});
    const application = () => [...f.fake.containers.values()].find(item => item.Config.Labels["com.docker.compose.project"] === f.configuration.projectName(7, "test") && item.Config.Labels["com.docker.compose.service"] === "app");
    expect(application().State.Running).toBe(false);
    await expect(engine.run("compose", "test", ["exec", "-T", "app", "true"])).resolves.toMatchObject({code: 0});
    expect(application().State.Running).toBe(true);
    expect(f.record().runtimeMode).toBe("test");
    await expect(engine.run("compose", "dev", ["ps"])).rejects.toThrow(/not enabled/);
});

it.each(["exec", "scale"])("keeps the public %s lease until the inherited process closes", async action => {
    const f = await projectRuntime(); await f.prepare(); await f.engine.run("up", 7);
    const started = path.join(f.root, "process-started"), release = path.join(f.root, "process-release");
    const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, 'ready'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); } }, 10);`;
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree,
        execute: (command, args, options) => options.stdio === "inherit" ? exec(process.execPath, ["-e", script], options) : f.execute(command, args, options)});
    const task = engine.run("compose", "dev", action === "exec" ? ["exec", "-T", "app", "true"] : ["scale", "app=1"]);
    try {
        await vi.waitFor(() => expect(existsSync(started)).toBe(true), {timeout: 10_000});
        const lock = f.engine.modules.registry.issueLock(f.engine.paths, 7);
        expect(spawnSync("flock", ["-n", lock, "true"]).status).toBe(1);
        expect(spawnSync("flock", ["-n", "-s", lock, "true"]).status).toBe(action === "scale" ? 1 : 0);
    } finally { writeFileSync(release, "release"); }
    await expect(task).resolves.toMatchObject({code: 0});
    expect(spawnSync("flock", ["-n", f.engine.modules.registry.issueLock(f.engine.paths, 7), "true"]).status).toBe(0);
});

it("launches the exact constructor selection for eight issue contexts", async () => {
    const base = syntheticConfiguration();
    const f = await projectRuntime({features: {edge: true},
        edge: {composeFile: "edge.yaml", projectName: "example-edge", service: "edge", stateVolume: "edge", network: "edge", configDirectory: "edge", configEnvironment: "EDGE_DIR", webAlias: "app-{issue}", webPort: 80},
        stack: {...base.stack, composeFiles: Object.fromEntries(["dev", "test"].map(kind => [kind, {local: [`${kind}.yaml`], ci: [`${kind}.ci.yaml`], edge: [`${kind}.edge.yaml`]}]))}});
    await f.prepare(); f.engine.modules.registry.writeConfig(f.engine.paths, {tailscaleEnabled: false});
    await f.engine.run("up", 7); await f.engine.run("testStart", 7);
    await f.engine.modules.docker.compose(f.worktree, 7, "test", false, ["up", "-d"]);
    await expect(f.engine.run("testReadiness", 7)).resolves.toEqual({current: true});
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    for (const kind of ["dev", "test"]) {
        for (const mode of ["local", "ci"]) {
            for (const edge of [false, true]) {
                f.engine.modules.registry.writeConfig(f.engine.paths, {tailscaleEnabled: edge});
                f.execute.mockClear();
                const expected = engine.modules.docker.composeInvocation(f.worktree, 7, kind, edge, {mode});
                const preview = await engine.run("compose", kind, ["ps"], {mode, dryRun: true});
                expect(preview.preview).toBe(["docker", "compose", ...expected.args, "ps"].join(" "));
                expect(f.execute.mock.calls.some(([cmd]) => cmd === "docker")).toBe(false);
                await engine.run("compose", kind, ["ps"], {mode});
                const calls = f.execute.mock.calls.filter(([command, , options]) => command === "docker" && options.stdio === "inherit");
                expect(calls).toHaveLength(1);
                expect(calls[0][1]).toEqual(["compose", ...expected.args, "ps"]);
                expect(calls[0][2].env).toEqual(expected.env);
            }
        }
    }
});

const selector = `
import path from "node:path";
export function composeBase({stack}, {worktree, kind, issue, mode}) {
    const section = stack.kinds[kind], main = issue === null;
    return {main, kind, ...(main ? {project: "standalone"} : {}),
        files: section.composeFiles[mode].map(name => path.resolve(worktree, name)),
        environmentFiles: section.environmentFiles.map(name => path.resolve(worktree, name)),
        profiles: section.profiles ?? [], imageKey: "APP_IMAGE", unsetEnvironment: stack.unsetEnvironment};
}`;

it("uses the adapter in preview and execution, rejects an invalid result before Docker", () => {
    const f = mainFixture(), module = path.join(f.root, "hooks.mjs");
    const run = args => spawnSync(process.execPath, args, {cwd: f.root, env: f.env, encoding: "utf8"});
    writeFileSync(module, selector);
    const preview = run([...parameters(f).slice(0, -2), "--dry-run", "--", "run", "app", "private"]);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain("--project-name standalone run app '***'");
    expect(preview.stdout).not.toContain("private");
    expect(existsSync(f.env.TRACE)).toBe(false);
    expect(run(parameters(f)).status).toBe(0);
    const trace = JSON.parse(readFileSync(f.env.TRACE));
    expect(trace.args).toContain("standalone");
    expect(trace.dbHost).toBeUndefined();
    expect(trace.image).toBe("image:test");
    writeFileSync(module, selector.replace("standalone", "example-i7-test"));
    writeFileSync(f.env.TRACE, "unused");
    const failed = run(parameters(f));
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("composeBase");
    expect(readFileSync(f.env.TRACE, "utf8")).toBe("unused");
});

function configureMainDatabase(f, data) {
    data.database = {expectedEnvironmentFiles: {test: ".env.test"}, passwordEnvironment: "DB_PASS",
        fields: {host: "HOST", port: "PORT", role: "ROLE", database: "DATABASE"}};
    writeFileSync(f.config, JSON.stringify(data));
    writeFileSync(path.join(f.root, "hooks.mjs"), selector);
    writeFileSync(path.join(f.root, ".env.test"), "HOST=db\nPORT=5432\nROLE=app\nDATABASE=demo\n");
    git(f.root, "add", ".env.test");
    git(f.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "database expectations");
    return loadProjectConfiguration(f.config, {managementRoot: f.root});
}

it.skipIf(spawnSync("docker", ["compose", "version"]).status !== 0)("checks TEST local and CI with the database mount only in the worktree overlay", async () => {
    const f = mainFixture(), data = JSON.parse(readFileSync(f.config));
    delete data.stack.kinds.dev;
    const test = data.stack.kinds.test;
    test.composeFiles = {local: ["local.yaml"], ci: ["ci.yaml"], worktree: ["issue.yaml"]};
    test.profiles = ["tools"];
    delete test.variants;
    const config = await configureMainDatabase(f, data);
    for (const name of ["local.yaml", "ci.yaml"]) {
        writeFileSync(path.join(f.root, name), JSON.stringify({services: {
            app: {image: "example:app", env_file: [".env.test"], environment: {DB_PASS: "fixture"}},
            db: {image: "postgres:18"},
        }}));
    }
    writeFileSync(path.join(f.root, "issue.yaml"), "services:\n  db:\n    volumes: [data:/var/lib/postgresql]\nvolumes:\n  data: {}\n");
    const calls = [];
    const engine = createEngine(config, {managementRoot: f.root, callerRoot: f.root, execute: (command, args, options) => {
        if (command === "gh" || command === "docker" && args[0] === "info") { return Promise.resolve({code: 0}); }
        if (command === "docker" && args.includes("config")) { calls.push(args); }
        return exec(command, args, options);
    }});
    expect(await engine.run("checkConfig")).toMatchObject({status: "ok", stacks: ["test local", "test ci"]});
    expect(calls.map(args => args.filter(arg => arg.endsWith(".yaml")).map(file => path.basename(file))))
        .toEqual([["local.yaml", "issue.yaml"], ["ci.yaml", "issue.yaml"]]);
    for (const args of calls) { expect(args).toContain("tools"); }
});

it.skipIf(spawnSync("docker", ["compose", "version"]).status !== 0)("checks all mounts before a named main run without enabling other profiles", async () => {
    const f = mainFixture(), data = JSON.parse(readFileSync(f.config));
    delete data.stack.kinds.dev;
    const config = await configureMainDatabase(f, data);
    const effects = [];
    const engine = createEngine(config, {managementRoot: f.root, callerRoot: f.root, execute: (command, args, options) => {
        if (command !== "docker" || args.includes("config")) { return exec(command, args, options); }
        effects.push(args);
        return Promise.resolve({code: 0});
    }});
    const worker = {image: "example:worker", profiles: ["jobs"], volumes: ["data:/example"]};
    const run = () => {
        writeFileSync(path.join(f.root, "test.yaml"), JSON.stringify({services: {
            app: {image: "example:app", env_file: [".env.test"], environment: {DB_PASS: "fixture"}},
            db: {image: "postgres:18", volumes: ["data:/var/lib/postgresql"]}, worker,
        }, volumes: {data: {}}}));
        return engine.run("compose", "test", ["run", "worker"]);
    };
    await expect(run()).rejects.toThrow("Conflicting PostgreSQL data mount");
    expect(effects).toEqual([]);
    worker.volumes = [];
    await expect(run()).resolves.toMatchObject({code: 0});
    expect(effects).toHaveLength(1);
    expect(effects[0].slice(-2)).toEqual(["run", "worker"]);
    expect(effects[0]).not.toContain("*");
});

it("pins the issue selection across preview, model inspection and process construction", async () => {
    const f = mainFixture(), data = JSON.parse(readFileSync(f.config));
    data.stack.kinds.test.profiles = ["tools"];
    writeFileSync(f.config, JSON.stringify(data));
    writeFileSync(path.join(f.root, "hooks.mjs"), "let calls = 0;\n" + selector.replace("const section", `
        if (++calls > 1) throw new Error("selection changed");
        const section`));
    git(f.root, "add", ".env.test");
    git(f.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test inputs");
    const worktree = path.join(f.root, ".worktree/i7");
    git(f.root, "worktree", "add", "-qb", "issue/7-test", worktree);
    const config = await loadProjectConfiguration(f.config, {managementRoot: f.root});
    const execute = vi.fn(async () => ({code: 0, stdout: '{"services":{"app":{}}}'}));
    const engine = createEngine(config, {managementRoot: f.root, callerRoot: worktree, execute});
    const preview = await engine.run("compose", "test", ["run", "app", "private"], {dryRun: true});
    expect(preview.preview).not.toContain("private");
    expect(execute).not.toHaveBeenCalled();
    await expect(engine.run("compose", "test", ["up", "--project-name=other"])).rejects.toThrow("launcher options");
    expect(execute).not.toHaveBeenCalled();
    const {docker} = engine.modules;
    await docker.composeModel(worktree, 7, "test", false);
    await docker.compose(worktree, 7, "test", false, ["ps"]);
    const [[, inspection, model], [, operation, child]] = execute.mock.calls;
    expect(inspection.slice(0, -3)).toEqual(operation.slice(0, -1));
    expect(child.env).toEqual(model.env);
    expect(child.env).toMatchObject({COMPOSE_PROFILES: "tools", APP_IMAGE: "image:test"});
    expect(preview.preview).toContain(operation.slice(1, -1).join(" "));
});

it("previews the caller's variant without Docker or access to live operations", async () => {
    const f = await privateRuntime({extra: {composeFiles: [], profiles: ["jobs"]}});
    const request = {callerRoot: f.worktree, operation: "preview", kind: "dev", variant: "extra",
        configJson: JSON.stringify(f.declaration)};
    const preview = options => withProjectRuntime(options, info => info);
    await expect(preview(request)).rejects.toThrow(/not enabled/);
    await f.engine.run("up", 7);
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    f.execute.mockClear();
    const result = await projectOperation(engine, {operation: "preview", kind: "dev", variant: "extra"}, info => info);
    expect(f.execute.mock.calls.some(([binary]) => binary === "docker")).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["edge", "installationId", "issue", "project"]);
    await expect(preview(request)).resolves.toEqual(result);
    delete f.declaration.stack.kinds.dev.variants.extra;
    await expect(preview({...request, configJson: JSON.stringify(f.declaration)})).rejects.toThrow(/variant/);
    await expect(preview({...request, configJson: "{}"})).rejects.toThrow();
});

it("keeps the v2 variant and explicit socket for every inspection and effect", async () => {
    const f = await privateRuntime({extra: {composeFiles: ["extra.yaml"], profiles: ["jobs"]}});
    await f.engine.run("up", 7);
    const before = process.env.DOCKER_CONTEXT;
    vi.stubEnv("DOCKER_CONTEXT", "other");
    try {
        const caller = run => createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree,
            execute: socketExecutor("/tmp/explicit.sock", run)});
        const engine = caller(f.execute);
        const request = {operation: "write", kind: "dev", variant: "extra"};
        f.execute.mockClear();
        await expect(projectOperation(engine, {...request, variant: "unknown"}, vi.fn())).rejects.toThrow(/variant/);
        expect(f.execute.mock.calls.some(([binary]) => binary === "docker")).toBe(false);
        let expired;
        await projectOperation(engine, request, async runtime => {
            expired = runtime.list;
            await expect(runtime.compose(["--profile", "other", "up"])).rejects.toThrow(/launcher options/);
            await runtime.compose(["up", "-d"]);
            await runtime.compose(["run", "--rm", "app", "true"]);
            const app = (await runtime.list()).find(item => item.labels["com.docker.compose.service"] === "app");
            await expect(runtime.inspect(app.id, {foreign: "1"})).rejects.toThrow(/ownership/);
            expect((await runtime.inspect(app.id, runtime.labels)).running).toBe(true);
        });
        expect(expired).toThrow(/ended/);
        const calls = f.execute.mock.calls.filter(([cmd]) => cmd === "docker");
        expect(calls.some(([, args]) => args[0] === "inspect")).toBe(true);
        for (const [, , options] of calls) {
            expect(options.env.DOCKER_HOST).toBe("unix:///tmp/explicit.sock");
            expect(options.env.DOCKER_CONTEXT).toBeUndefined();
        }
        expect(calls.some(([, args]) => args.includes("config") && args.includes(path.join(f.worktree, "extra.yaml"))
            && args[args.indexOf("--profile") + 1] === "jobs")).toBe(true);
        for (const action of ["up", "run"]) {
            const [, args] = calls.find(([, argv]) => argv[0] === "compose" && argv.includes(action));
            expect(args).toContain(path.join(f.worktree, "extra.yaml"));
            expect(args[args.indexOf("--profile") + 1]).toBe("jobs");
        }
        const unavailable = vi.fn(async () => { throw new Error("unavailable"); });
        await expect(projectOperation(caller(unavailable), request, vi.fn())).rejects.toThrow(/Compose model/);
        expect(unavailable).toHaveBeenCalledTimes(1);
        expect(unavailable.mock.calls[0][2].env.DOCKER_HOST).toBe("unix:///tmp/explicit.sock");
        expect(process.env.DOCKER_CONTEXT).toBe("other");
    } finally { vi.unstubAllEnvs(); }
    expect(process.env.DOCKER_CONTEXT).toBe(before);
}, 30000);

it("compares only files of inactive DEV from TEST and denies DEV access", async () => {
    const f = await projectRuntime();
    await f.prepare();
    await f.engine.run("testStart", 7);
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const request = {operation: "read", kind: "test"};
    await expect(projectOperation(engine, {...request, kind: "dev"}, vi.fn())).rejects.toThrow(/not enabled/);
    await expect(projectOperation(engine, {operation: "preview", kind: "dev"}, vi.fn())).rejects.toThrow(/not enabled/);
    await projectOperation(engine, request, async runtime => {
        expect(runtime.compose).toBeUndefined();
        expect(runtime.control).toBeUndefined();
        f.execute.mockClear();
        const result = await runtime.compare({service: "app", field: "MISSING"});
        expect(result.distinct).toBe(false);
        expect(result.dev.services.app.environment).toBeUndefined();
        expect(result.defaultServices).toContain("app");
        expect(f.execute.mock.calls.every(([, args]) => args.includes("config"))).toBe(true);
    });
    const record = f.record();
    const file = path.join(f.worktree, "var/agent/database-test.compose.json");
    const saved = readFileSync(file, "utf8"), changed = JSON.parse(saved);
    changed["x-multienv-generation"].createdAt = "2020-01-01T00:00:00Z";
    writeFileSync(file, JSON.stringify(changed));
    await expect(projectOperation(engine, request, vi.fn())).rejects.toThrow(/Conflicting database generation/);
    writeFileSync(file, saved);
    record.runtimeResources.test.attemptId = "foreign";
    await f.engine.modules.registry.upsertEnvironment(f.engine.paths, record);
    await expect(projectOperation(engine, request, vi.fn())).rejects.toThrow(/ownership/);
    await f.engine.modules.registry.upsertEnvironment(f.engine.paths, {issue: 7, removal: {stage: "intent"}});
    await expect(projectOperation(engine, request, vi.fn())).rejects.toThrow(/removal/);
}, 30000);

it("disconnects the approved peer by ID on the selected daemon after a failed TEST probe", async () => {
    const f = await projectRuntime();
    await f.prepare();
    await f.engine.run("testStart", 7);
    await f.engine.modules.docker.compose(f.worktree, 7, "test", false, ["up", "-d"]);
    const id = "e".repeat(64), labels = {"example.owner": "peer"};
    f.fake.containers.set(id, {Id: id, Name: "/peer", Created: new Date().toISOString(), Config: {Labels: labels},
        Mounts: [], State: {Running: true}, NetworkSettings: {Networks: {}}});
    const run = vi.fn(async (command, args, options) => {
        if (command === "docker" && (args[0] === "exec" || ["connect", "disconnect"].includes(args[1]))) {
            return {code: 0, stdout: "ready"};
        }
        return f.execute(command, args, options);
    });
    const engine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree,
        execute: socketExecutor("/tmp/peer.sock", run)});
    await expect(projectOperation(engine, {operation: "write", kind: "test"}, async runtime => {
        const app = runtime.containers.find(item => item.labels["com.docker.compose.service"] === "app");
        await runtime.withNetwork(id, labels, async () => {
            await runtime.exec(app.id, runtime.labels, ["true"]);
            throw new Error("failed probe");
        });
    })).rejects.toThrow("failed probe");
    const calls = run.mock.calls.filter(([cmd]) => cmd === "docker");
    expect(calls.every(([, , options]) => options.env.DOCKER_HOST === "unix:///tmp/peer.sock")).toBe(true);
    expect(calls.filter(([, args]) => ["connect", "disconnect"].includes(args[1])).map(([, args]) => [args[1], args.at(-1)]))
        .toEqual([["connect", id], ["disconnect", id]]);
    expect(calls.some(([, args]) => args[0] === "exec")).toBe(true);

    const networks = f.fake.containers.get(id).NetworkSettings.Networks;
    const enter = vi.fn();
    for (const own of [true, false]) {
        const effects = [];
        run.mockImplementation(async (command, args, options) => {
            if (command === "docker" && args[0] === "network" && ["connect", "disconnect"].includes(args[1])) {
                expect(options.cleanup).toBe(true);
                effects.push(args[1]);
                const network = [...f.fake.networks.values()].find(item => item.Id === args.at(-2));
                if (args[1] === "connect") {
                    expect(args[2]).toBe("--alias");
                    networks[network.Name] = {NetworkID: network.Id, Aliases: [own ? args[3] : "other"]};
                    throw new Error("lost connect reply");
                }
                delete networks[network.Name];
                return {code: 0};
            }
            return f.execute(command, args, options);
        });
        await expect(projectOperation(engine, {operation: "write", kind: "test"}, runtime =>
            runtime.withNetwork(id, labels, enter))).rejects.toThrow("lost connect reply");
        expect(enter).not.toHaveBeenCalled();
        expect(effects).toEqual(own ? ["connect", "disconnect"] : ["connect"]);
        expect(Object.keys(networks)).toHaveLength(own ? 0 : 1);
    }
}, 30000);

it("keeps generations and ownership on refusal, then invalidates immediately before exec", async () => {
    const f = await privateRuntime();
    const configuration = normalizeConfiguration({...f.declaration, commands: [
        {id: "deps", operation: "devDependencies", mode: "service", service: "app", args: ["true"],
            evidence: evidence([]), completion: "Installed.", resume: "Retry."},
    ]});
    const engine = createEngine(configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const args = ["exec", "-T", "app", "--", "private", "--help", "--", "one two"];
    const write = (options = {}) => engine.run("compose", "dev", args, {dependencyWrite: "deps", ...options});
    const generation = path.join(f.worktree, "var/agent/dependency-evidence/deps.generation");
    const ownership = path.join(f.worktree, "var/agent/dependency-ownership/success.json");
    f.execute.mockClear();
    expect((await write({dryRun: true})).preview).not.toMatch(/private|help|flock|one two/);
    await expect(write()).rejects.toThrow(/DEV/);
    await expect(write({dependencyWrite: "unknown"})).rejects.toThrow(/dependency write/);
    await expect(engine.run("compose", "dev", args, {noWait: true})).rejects.toThrow(/requires/);
    expect(f.execute.mock.calls.some(([binary]) => binary === "docker")).toBe(false);
    expect(existsSync(generation)).toBe(false);
    await f.engine.run("up", 7);
    engine.modules.commands.invalidateDependencies(f.worktree, "deps");
    const old = readFileSync(generation, "utf8");
    writeFileSync(ownership, "previous");
    const app = [...f.fake.containers.values()].find(item => item.Config.Labels["com.docker.compose.service"] === "app");
    app.Config.WorkingDir = "/project";
    const mount = {Type: "bind", Source: f.worktree, Destination: "/project", RW: false};
    app.Mounts.push(mount);
    for (const change of [{RW: false}, {RW: true, Source: "/other"}, {Source: f.worktree, Destination: "/other"}]) {
        Object.assign(mount, change);
        await expect(write()).rejects.toThrow(/writable worktree/);
        expect(readFileSync(generation, "utf8")).toBe(old);
        expect(readFileSync(ownership, "utf8")).toBe("previous");
    }
    mount.Destination = "/project";
    const execute = f.execute.getMockImplementation();
    const calls = [];
    f.execute.mockImplementation((binary, argv, options) => {
        if (argv.includes("private")) {
            calls.push(argv);
            expect(readFileSync(generation, "utf8")).not.toBe(old);
            expect(existsSync(ownership)).toBe(false);
            throw new Error("lost exec response");
        }
        return execute(binary, argv, options);
    });
    await expect(write()).rejects.toThrow("lost exec response");
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(-4)).toEqual(args.slice(-4));
    expect(readFileSync(generation, "utf8")).not.toBe(old);
});

it("resumes TEST only after admission and never forwards the manual request to activation", async () => {
    const f = await privateRuntime();
    const data = f.declaration;
    data.ports.bindings.testDb = {offset: 1, kinds: ["test"]};
    data.stack.kinds.test = {...data.stack.kinds.dev, composeFiles: {local: ["compose.test.yaml"]}};
    data.database.expectedEnvironmentFiles.test = "expected.env";
    data.database.kinds.test = data.database.kinds.dev;
    data.commands = [{id: "assets", operation: "devDependencies", mode: "service", service: "app",
        args: ["true"], completion: "Built.", resume: "Retry.", evidence: evidence([])}];
    const engine = createEngine(normalizeConfiguration(data), {managementRoot: f.root, callerRoot: f.worktree, execute: f.execute});
    const write = kind => engine.run("compose", kind, ["run", "--rm", "app", "--", "manual-probe"], {dependencyWrite: "assets"});
    const marker = path.join(f.worktree, "var/agent/dependency-evidence/assets.generation");
    const calls = () => f.execute.mock.calls.filter(([, args]) => args.includes("manual-probe"));
    f.execute.mockClear();
    await expect(engine.run("compose", "test", ["--progress", "bogus", "exec", "app", "--", "private"],
        {dependencyWrite: "assets"})).rejects.toThrow(/Invalid dependency write/);
    expect(f.execute).not.toHaveBeenCalled();
    await expect(write("test")).rejects.toThrow(/explicitly/);
    expect(existsSync(marker)).toBe(false);
    const original = f.fake.modelTransform;
    f.fake.modelTransform = (model, args) => {
        const rendered = original(model, args);
        Object.assign(rendered.services.app, {working_dir: "/src", volumes: [{type: "bind", source: f.worktree, target: "/src"}]});
        return rendered;
    };
    await engine.modules.registry.upsertEnvironment(engine.paths, {issue: 7, infrastructureAttempted: true,
        activation: {mode: "test", stage: "intent"}});
    await expect(write("test")).resolves.toMatchObject({code: 0});
    expect(f.record().runtimeMode).toBe("test");
    expect(calls()).toHaveLength(1);
    const previous = readFileSync(marker, "utf8");
    await expect(write("dev")).rejects.toThrow(/DEV/);
    expect(readFileSync(marker, "utf8")).toBe(previous);
    await engine.run("testStop", 7);
    await expect(write("test")).resolves.toMatchObject({code: 0});
    expect(calls()).toHaveLength(2);
    expect(readFileSync(marker, "utf8")).not.toBe(previous);
});

it("rejects a missing writer before requesting TEST, changing edge or starting Docker via the public CLI", () => {
    const f = mainFixture();
    const installed = installMultienv(() => {
        const directory = mkdtempSync(path.join(tmpdir(), "compose-install-"));
        roots.push(directory);
        return directory;
    });
    const data = JSON.parse(readFileSync(f.config));
    data.commands = [{id: "deps", operation: "testDependencies", mode: "service", service: "app",
        args: ["true"], evidence: evidence([]), completion: "Installed.", resume: "Retry."}];
    data.edge = {composeFile: "edge.yaml", configEnvironment: "EXAMPLE_EDGE_CONFIG"};
    writeFileSync(f.config, JSON.stringify(data));
    rmSync(path.join(installed, SKILL, "assets/dependency-writer.sh"));
    for (const args of [["compose", "--env", "test", "--dependency-write", "deps", "--", "exec", "app", "--", "true"],
        ["test-start", "7"], ["up", "7"], ["edge", "enable"], ["edge", "disable"]]) {
        const result = spawnSync(process.execPath, [path.join(installed, SKILL, "scripts/cli.mjs"), ...args],
            {cwd: f.root, env: f.env, encoding: "utf8"});
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("dependency-writer.sh");
        expect(existsSync(f.env.TRACE)).toBe(false);
    }
});
