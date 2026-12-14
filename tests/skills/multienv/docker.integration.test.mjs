import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {execFileSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {beforeAll, describe, expect, it, vi} from "vitest";
import {available, required, reason, slowDockerTest, fixture, rawDocker, v2Fixture, git} from "../../fixtures/multienv/docker-integration.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {createCommands} from "../../../.agents/skills/_shared/scripts/multienv/commands.mjs";

function volumeProbe(name) {
    return rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${name},target=/target,readonly`,
        "--entrypoint", "sh", "postgres:18.6", "-ec", "cat /target/proof.txt");
}

describe.skipIf(!available && !required)(`engine Docker integration${reason}`, {timeout: 180_000}, () => {
    beforeAll(() => { if (!available) { throw new Error(`MULTIENV_REQUIRE_DOCKER=1${reason}`); } });

    it("WP4 serializes adapter env values for the Compose consumer without interpolation", () => {
        const root = mkdtempSync(path.join(tmpdir(), "multienv-v2-env-"));
        try {
            const config = normalizeConfiguration({version: 2, namespace: "sample", git: {baseRef: "origin/main"}},
                {projectHooks: {environmentFiles: values => ({"generated.env": {TITLE: values.title}})}});
            const commands = createCommands({git: {}, lock: {}, registry: {}, signals: {}}, config);
            const file = path.join(root, "compose.json"), env = path.join(root, "generated.env");
            writeFileSync(file, JSON.stringify({services: {app: {image: "busybox:1.37.0-musl", network_mode: "none", environment: {TITLE: `\${TITLE}`}}}}));
            const project = `wp4-env-${path.basename(root).split("-").at(-1).toLowerCase()}`;
            for (const title of ["O'Neill", "literal$VALUE", 'single\'"double', "C:\\cache", "directory\\", 'Both \'" $VALUE # comment']) {
                const [rendered] = [...commands.renderEnvironmentFiles({worktree: root, paths: {main: root}, issue: 7, images: {}, title})];
                writeFileSync(env, rendered.content);
                // config output escapes dollar signs for reuse as Compose input;
                // the application must receive the original literal value.
                const actual = rawDocker("compose", "-f", file, "--env-file", env, "-p", project, "run", "--rm", "--no-deps", "-T", "app", "printenv", "TITLE");
                expect(actual).toBe(title);
            }
        } finally { rmSync(root, {recursive: true, force: true}); }
    });

    it("checks service env files introduced only by a named variant", async () => {
        const f = await v2Fixture(), dev = f.v2Data.stack.kinds.dev;
        f.v2Data.database.templatePasswordEnvironment = "BUILD_ONLY";
        dev.variants = {extra: {composeFiles: ["extra.yaml"]}};
        writeFileSync(path.join(f.worktree, "extra.yaml"), "services:\n  database:\n    env_file: [extra.env]\n");
        writeFileSync(path.join(f.worktree, "extra.env"), "EXTRA=valid\n");
        const check = () => createEngine(normalizeConfiguration(f.v2Data), {
            managementRoot: f.root, callerRoot: f.worktree,
            execute: (command, args, options) => command === "gh" ? Promise.resolve({code: 0}) : f.modules.exec.exec(command, args, options),
        }).run("checkConfig");
        await expect(check()).rejects.toThrow("env_file must be declared");
        dev.environmentFiles = ["extra.env"];
        await expect(check()).resolves.toMatchObject({status: "ok"});
    });

    it("lets Compose decode generated issue values even with a shell collision", async () => {
        const f = await v2Fixture(), title = "C:\\cache";
        f.v2Data.stack.kinds.dev.environmentFiles = ["generated.env"];
        const config = normalizeConfiguration(f.v2Data, {projectHooks: {environmentFiles: () => ({"generated.env": {ISSUE_TITLE: title}})}});
        const {commands, docker} = createEngine(config, {managementRoot: f.root, callerRoot: f.worktree}).modules;
        const [file] = commands.renderEnvironmentFiles({worktree: f.worktree, issue: 7, images: {}});
        writeFileSync(file.filename, file.content);
        writeFileSync(path.join(f.worktree, "compose.yaml"), f.v2Compose.replace("      DB_PASS:", `      ISSUE_TITLE: \${ISSUE_TITLE}\n      DB_PASS:`));
        try {
            for (const value of [void 0, "shell"]) {
                vi.stubEnv("ISSUE_TITLE", value);
                const model = await docker.composeModel(f.worktree, 7, "dev", false);
                expect(model.services.database.environment.ISSUE_TITLE).toBe(title);
            }
        } finally { vi.unstubAllEnvs(); }
    });

    it("labels extra issue services without changing the base and blocks a different database on scale", async () => {
        const f = await v2Fixture();
        f.v2Data.stack.kinds.dev.variants = {extra: {composeFiles: ["extra.yaml"]}};
        const engine = createEngine(normalizeConfiguration(f.v2Data), {managementRoot: f.root, callerRoot: f.worktree, execute: f.modules.exec.exec});
        await engine.run("up", 7);
        const file = path.join(f.worktree, "extra.yaml");
        writeFileSync(file, "services:\n  extra:\n    image: busybox:1.37.0-musl\n");
        await expect(engine.run("compose", "dev", ["ps"], {variant: "extra"})).resolves.toMatchObject({code: 0});
        await expect(engine.run("compose", "dev", ["ps"])).resolves.toMatchObject({code: 0});
        for (const [type, mount] of [["volume", "log_store:/logs"], ["network", "log_net"]]) {
            const key = mount.split(":")[0];
            writeFileSync(file, JSON.stringify({
                services: {extra: {image: "busybox:1.37.0-musl", [`${type}s`]: [mount]}},
                [`${type}s`]: {[key]: {}},
            }));
            await expect(engine.run("compose", "dev", ["up", "-d"], {variant: "extra"})).rejects.toThrow(`cannot add private ${type}`);
            expect(await engine.modules.docker.inspectResource(type, `${f.project}_${key}`)).toBeNull();
            await expect(engine.run("compose", "dev", ["ps"])).resolves.toMatchObject({code: 0});
        }
        writeFileSync(file, "services:\n  database:\n    environment:\n      DB_HOST: foreign\n");
        await expect(engine.run("compose", "dev", ["scale", "database=1"], {variant: "extra"})).rejects.toThrow("committed expectations");
    });

    it("executes app and node from CI with local caches and a local-only logging service", async () => {
        const f = await v2Fixture();
        const services = {};
        const volumes = {};
        for (const name of ["app", "node"]) {
            const cache = f.project + "-" + name;
            f.volumes.add(cache);
            rawDocker("volume", "create", cache);
            volumes[name] = {external: true, name: cache};
            services[name] = {image: "busybox:1.37.0-musl", command: ["sleep", "600"], init: true};
        }
        const ci = f.v2Compose.replace("      - archive_store:/archive", "").replace("  archive_store: {}", "");
        writeFileSync(path.join(f.worktree, "compose.yaml"), ci);
        writeFileSync(path.join(f.worktree, "ci.yaml"), JSON.stringify({services: {...services, web: {image: "busybox:1.37.0-musl"}}}));
        services.app.volumes = ["app:/cache"];
        services.node.volumes = ["node:/cache"];
        services.logging = {...services.app, volumes: ["archive_store:/logs"]};
        writeFileSync(path.join(f.worktree, "local.yaml"), JSON.stringify({services, volumes: {...volumes, archive_store: {}}}));
        f.v2Data.stack.kinds.dev.composeFiles = {local: ["compose.yaml", "local.yaml"], ci: ["compose.yaml", "ci.yaml"]};
        const engine = createEngine(normalizeConfiguration(f.v2Data), {managementRoot: f.root, callerRoot: f.worktree,
            execute(command, args, options) {
                return f.modules.exec.exec(command, args, args.includes("--services") ? {...options, stdio: "capture"} : options);
            }});
        await engine.run("up", 7);
        const config = await engine.run("compose", "dev", ["config", "--services"], {mode: "ci"});
        expect(config.code).toBe(0);
        const selected = config.stdout.trim().split("\n");
        expect(selected).toContain("web");
        expect(selected).not.toContain("logging");
        for (const service of ["app", "node"]) {
            const result = await engine.run("compose", "dev", ["exec", "-T", service, "test", "-d", "/cache"], {mode: "ci"});
            expect(result.code).toBe(0);
        }
    });

    it("confirms local storage and CI-only services for exec without authorizing changed mounts", async () => {
        const f = await v2Fixture();
        const cache = f.project + "-cache", local = path.join(f.worktree, "compose.yaml"), ci = path.join(f.worktree, "ci.yaml");
        f.volumes.add(cache);
        rawDocker("volume", "create", cache);
        const base = f.v2Compose.replace("      - archive_store:/archive", "      - archive_store:/archive\n      - cache:/cache")
            + "\n  cache: {external: true, name: " + cache + "}\n";
        writeFileSync(local, base);
        const selected = f.v2Compose.replace("      - archive_store:/archive", "").replace("  archive_store: {}", "")
            .replace("services:", "services:\n  web: {image: busybox:1.37.0-musl}");
        writeFileSync(ci, selected);
        f.v2Data.stack.kinds.dev.composeFiles.ci = ["ci.yaml"];
        const effects = [];
        const engine = createEngine(normalizeConfiguration(f.v2Data), {managementRoot: f.root, callerRoot: f.worktree,
            execute(command, args, options) {
                if (options?.stdio === "inherit") { effects.push(args); }
                return f.modules.exec.exec(command, args, options);
            }});
        await engine.run("up", 7);
        const invoke = (...args) => engine.run("compose", "dev", args, {mode: "ci"});
        const exec = () => invoke("exec", "-T", "database", "true");
        await expect(exec()).resolves.toMatchObject({code: 0});
        const overlay = effects[0].find(arg => arg.includes("multienv-variant-"));
        expect(overlay).toBeTruthy();
        expect(existsSync(overlay)).toBe(false);
        for (const change of [base.replace("cache:/cache", "cache:/other"), base.replace(cache, "unknown-cache")]) {
            writeFileSync(local, change);
            await expect(exec()).rejects.toThrow("volume mismatch");
        }
        writeFileSync(local, base);
        writeFileSync(ci, selected.replace("web: {", "web: {labels: {'" + f.configuration.labelPrefix + "installation': 'foreign'}, "));
        await expect(exec()).rejects.toThrow("ownership labels");
        writeFileSync(ci, base.replace(cache, f.project + "_pg_store"));
        await expect(exec()).rejects.toThrow("volume purpose");
        await expect(invoke("up", "-d")).rejects.toThrow("volume purpose");
        await expect(invoke("run", "--rm", "database", "true")).rejects.toThrow("volume purpose");
        expect(effects).toHaveLength(1);
    });

    slowDockerTest("WP4 discovers private storage, refuses conflicting generations and preserves external data on destroy", async () => {
        const f = await v2Fixture(), engine = f.v2Engine;
        const shared = `${f.project}-external-cache`; f.volumes.add(shared);
        rawDocker("volume", "create", shared);
        rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${shared},target=/target`, "--entrypoint", "sh", "postgres:18.6", "-ec", "printf external-proof > /target/proof.txt");
        writeFileSync(path.join(f.worktree, "compose.yaml"), f.v2Compose.replace("      - archive_store:/archive", "      - archive_store:/archive\n      - shared_cache:/var/cache/example")
        + `\n  shared_cache:\n    external: true\n    name: ${shared}\n`);
        git(f.worktree, "add", "compose.yaml");
        git(f.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "external cache model");
        await engine.run("up", 7);
        const archive = `${f.project}_archive_store`;
        rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${archive},target=/target`, "--entrypoint", "sh", "postgres:18.6", "-ec", "printf archive-proof > /target/proof.txt");
        const {registry} = engine.modules;
        const environment = () => registry.findEnvironment(registry.readRegistry(f.paths), 7);
        const attempt = Object.values(environment().attempts).find(record => record.volume === archive);
        await registry.checkpointAttempt(f.paths, 7, {...attempt, generation: {...attempt.generation, createdAt: "2000-01-01T00:00:00.000Z"}});
        await expect(engine.run("compose", "dev", ["up", "-d"])).rejects.toThrow(/generation/i);
        expect(volumeProbe(archive)).toBe("archive-proof");
        expect(volumeProbe(shared)).toBe("external-proof");
        await registry.checkpointAttempt(f.paths, 7, attempt);
        // The fixture owns its local bare origin; provide real matching remote
        // history so normal destroy can assess it without GitHub or force.
        git(f.worktree, "push", "-q", "origin", "HEAD:refs/heads/issue/7-docker");
        const interrupted = createEngine(f.v2Configuration, {managementRoot: f.root, callerRoot: f.worktree,
            execute: (command, args, options) => {
                if (command === "docker" && args.join(" ") === `volume rm ${archive}`) { throw new Error("simulated failure"); }
                return f.modules.exec.exec(command, args, options);
            }});
        await expect(interrupted.run("destroy", 7)).rejects.toThrow("simulated failure");
        expect(existsSync(path.join(f.worktree, "compose.yaml"))).toBe(true);
        expect(volumeProbe(archive)).toBe("archive-proof");
        await engine.run("destroy", 7);
        expect(volumeProbe(shared)).toBe("external-proof");
        expect(engine.modules.registry.findEnvironment(registry.readRegistry(f.paths), 7)).toBeNull();
    });
    it("renders main DEV and TEST through the public CLI without creating issue metadata", () => {
        const root = mkdtempSync(path.join(tmpdir(), "multienv-compose-main-"));
        const cli = fileURLToPath(new URL("../../../.agents/skills/multienv/scripts/cli.mjs", import.meta.url));
        try {
            execFileSync("git", ["init", "-q", "--initial-branch=main", root]);
            mkdirSync(path.join(root, ".agents/config"), {recursive: true});
            writeFileSync(path.join(root, "hooks.mjs"), "export const mainProjects = {dev: 'example-main-dev', test: 'example-main-test'};");
            const kinds = Object.fromEntries(["dev", "test"].map(kind => [kind, {composeFiles: {local: ["compose.yaml"]}, environmentFiles: [`.env.${kind}`]}]));
            writeFileSync(path.join(root, ".agents/config/multienv.json"), JSON.stringify({version: 2, namespace: "example", git: {baseRef: "origin/main"}, hooks: {module: "hooks.mjs"},
                ports: {base: 20000, issueStep: 10, bindings: {http: {offset: 0, kinds: ["dev", "test"]}}},
                stack: {image: {tag: "example:{kind}"}, services: {database: "app", application: "app", web: "app"}, kinds}}));
            writeFileSync(path.join(root, "compose.yaml"), `services:\n  app:\n    image: \${APP_IMAGE}\n`);
            for (const kind of ["dev", "test"]) {
                writeFileSync(path.join(root, `.env.${kind}`), `APP_IMAGE=example:${kind}\n`);
                const model = JSON.parse(execFileSync(process.execPath, [cli, "compose", "--env", kind, "--", "config", "--format", "json"], {cwd: root, encoding: "utf8"}));
                expect(model.name).toBe(`example-main-${kind}`); expect(model.services.app.image).toBe(`example:${kind}`);
            }
            expect(existsSync(path.join(root, ".worktree"))).toBe(false);
        } finally { rmSync(root, {recursive: true, force: true}); }
    });
    slowDockerTest("A1/A4/A5 starts the declared database, copies the published template on first up and preserves both volumes on a wrong existing mount", async () => {
        const f = await fixture({templates: true}); const template = await f.engine.run("templateBuild", "HEAD", "dev");
        f.modules.registry.writeConfig(f.paths, {tailscaleEnabled: false, memoryWarnMb: Number.MAX_SAFE_INTEGER});
        const result = await f.engine.run("up", 7);
        expect(await f.modules.docker.containerRunning(f.project, "database")).toBe(true);
        expect(result.warnings).toContainEqual(expect.stringContaining("Running environments: issue-7."));
        const row = await f.modules.docker.compose(f.worktree, 7, "dev", false, ["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-Atc", "select value from proof"]);
        expect(row.stdout).toBe("copied-row");
        const data = `${f.project}_pg_store`, archive = `${f.project}_archive_store`;
        const dataLabels = await f.modules.docker.volumeLabels(data), archiveLabels = await f.modules.docker.volumeLabels(archive);
        expect(dataLabels[`${f.configuration.labelPrefix}role`]).toBe("database-copy"); expect(archiveLabels[`${f.configuration.labelPrefix}role`]).toBe("environment");
        const copying = f.calls.find(call => call.args.includes("copy-volume"));
        expect(copying.args).toContain(`type=volume,source=${template.volume},target=/source,readonly`);
        expect(copying.args).toContain(`type=volume,source=${data},target=/target`);
        await f.engine.run("down", 7);
        const selected = await f.modules.docker.compose(f.worktree, 7, "dev", false, ["ps", "-aq", "database"]);
        const container = await f.modules.docker.inspectResource("container", selected.stdout);
        const environment = f.modules.registry.findEnvironment(f.modules.registry.readRegistry(f.paths), 7);
        await f.modules.teardown.actOnResource(container, "remove", {issue: 7, installationId: environment.runtimeResources.dev.installationId, environment});
        rawDocker("run", "--rm", "--network", "none", "--mount", `type=volume,source=${archive},target=/target`, "--entrypoint", "sh", "postgres:18.6", "-ec", "printf 'archive-proof' > /target/proof.txt");
        const labels = {...container.labels};
        const wrong = rawDocker("create", "--name", `${f.project}-database-wrong`, ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
            "--mount", `type=volume,source=${archive},target=/var/lib/postgresql`, "postgres:18.6"); f.containers.add(wrong);
        const before = [volumeProbe(data), volumeProbe(archive)];
        f.calls.length = 0;
        await expect(f.engine.run("up", 7)).rejects.toThrow(/volume binding mismatch/);
        expect(f.calls.some(call => call.args.includes("postgresql-client"))).toBe(false);
        expect(f.calls.some(call => call.args.includes("copy-volume"))).toBe(false);
        expect([volumeProbe(data), volumeProbe(archive)]).toEqual(before);
    });
    it("A3 refuses a foreign installation before Compose and preserves its container", async () => {
        const f = await fixture();
        await f.engine.run("up", 7);
        const publicEngine = createEngine(f.configuration, {managementRoot: f.root, callerRoot: f.worktree, execute: f.modules.exec.exec});
        await expect(publicEngine.run("compose", "dev", ["exec", "-T", "database", "true"])).resolves.toMatchObject({code: 0});
        await f.engine.run("down", 7);
        const labels = {...f.modules.resources.resourceLabels({installationId: "another-installation", issue: 7, kind: "dev", role: "environment", attemptId: "foreign-a"}),
            "com.docker.compose.project": f.project, "com.docker.compose.service": "database"};
        const id = rawDocker("create", "--name", `${f.project}-foreign`, ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]), "postgres:18.6"); f.containers.add(id);
        f.calls.length = 0;
        await expect(publicEngine.run("compose", "dev", ["up", "-d"])).rejects.toThrow(/identity|ownership/);
        expect(f.calls.some(call => call.args[0] === "compose" && call.args.includes("up"))).toBe(false);
        const [preserved] = JSON.parse(rawDocker("inspect", id));
        expect(preserved.Id).toBe(id); expect(preserved.Config.Labels).toMatchObject(labels); expect(preserved.State.Running).toBe(false);
    });
});
