import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {resolveAgentTool} from "./agent-runtime.mjs";
import {applicationNetwork, assertApplicationConnection, databaseBinding} from "./postgresql.mjs";
import {privateComposeNetworks, privateVolumesForActivation} from "./teardown.mjs";

const operationKind = {devDependencies: "dev", testDependencies: "test", migrateDatabase: "dev"};

async function checkServiceFiles(docker, configuration, root, issue, kind, edgeEnabled, mode, environmentFiles) {
    const checked = new Set(configuration.stack.environmentFiles[kind].map(file => path.resolve(root, file)));
    const variants = Object.keys(configuration.stack.kinds?.[kind]?.variants ?? {}).filter(name => name !== "_comment");
    for (const variant of [undefined, ...variants]) {
        const raw = await docker.composeModel(root, issue, kind, edgeEnabled,
            {mode, variant, includeEnvironment: false, includeDatabase: false, environmentFiles, serviceFiles: true});
        for (const service of Object.values(raw.services)) {
            for (const file of service.env_file ?? []) {
                if (!checked.has(path.resolve(root, file.path ?? file))) {
                    throw new Error(`${kind} ${mode}${variant ? " variant " + variant : ""} Compose service env_file must be declared in environmentFiles.`);
                }
            }
        }
    }
}

function checkStack(configuration, model, issue, kind, description) {
    for (const [role, service] of Object.entries(configuration.stack.services[kind])) {
        if (configuration.version === 2 && kind === "test" && role === "web" && !configuration.stack.kinds.test?.services?.web) { continue; }
        if (!Object.hasOwn(model.services, service)) {
            throw new Error(`${description} Compose model is missing the ${role} service "${service}".`);
        }
    }
    for (const {id, operation, mode, kind: commandKind, service} of configuration.commands) {
        const effectiveKind = commandKind ?? operationKind[operation];
        if (mode === "service" && operation !== "templateSeed" && (!effectiveKind || effectiveKind === kind)
            && !Object.hasOwn(model.services, service)) {
            throw new Error(`${description} Compose model is missing service "${service}" for command "${id}".`);
        }
    }
    const binding = databaseBinding(configuration, model, issue, kind);
    const application = model.services[configuration.stack.services[kind].application];
    if (!application.environment?.[binding.application.passwordEnvironment]) {
        throw new Error(`${description} application service requires environment variable "${binding.application.passwordEnvironment}".`);
    }
    applicationNetwork(application, model.services[binding.service]);
    privateVolumesForActivation(configuration, model, issue, kind, description);
    privateComposeNetworks(configuration, model, issue, kind, description);
}

export async function checkConfiguration({docker, commands, edge, git, callerRoot, exec: {exec}}, configuration, paths) {
    const tools = [], stacks = [];
    async function probe(label, command, args) {
        try {
            await exec(command, args, {cwd: paths.main});
        } catch (error) {
            throw new Error(`Configuration check failed: ${label}.`, {cause: error});
        }
        tools.push(label);
    }

    await probe("git --version", "git", ["--version"]);
    await probe("flock --version", "flock", ["--version"]);
    if (["dev", "test", "templates", "edge"].some(feature => configuration.features[feature])) {
        await probe("docker compose version", "docker", ["compose", "version"]);
        await probe("docker info", "docker", ["info", "--format", "{{.ServerVersion}}"]);
    }
    await probe("gh auth status", "gh", ["auth", "status"]);
    for (const [feature, tool] of [["cmm", "codebase-memory-mcp"], ["serena", "serena"], ["phpactor", "phpactor"]]) {
        if (configuration.features[feature]) {
            const executable = await resolveAgentTool(exec, paths.main, tool).catch(error => {
                throw new Error(`Configuration check could not resolve ${tool}.`, {cause: error});
            });
            await probe(tool, executable, ["--version"]);
        }
    }

    const scratch = mkdtempSync(path.join(tmpdir(), "multienv-check-"));
    try {
        const issue = (callerRoot === paths.main ? null : configuration.issueFromAlias(path.basename(callerRoot))) ?? 1;
        const kinds = ["dev", "test"].filter(kind => configuration.features[kind]);
        const images = Object.fromEntries(kinds.map(kind => [kind, docker.imageTag(callerRoot, kind)]));
        const topology = configuration.version === 2 && configuration.features.edge ? await edge.validateModel(paths, {create: false}) : null;
        for (const edgeEnabled of configuration.features.edge ? [false, true] : [false]) {
            const rendered = new Map();
            for (const {path: relative, content} of commands.renderEnvironmentFiles({worktree: callerRoot, issue, images, edgeEnabled})) {
                const filename = rendered.get(relative) ?? path.join(scratch, `${rendered.size}.env`);
                writeFileSync(filename, content, {mode: 0o600});
                rendered.set(relative, filename);
            }
            for (const kind of kinds) {
                const environmentFiles = configuration.stack.environmentFiles[kind]
                    .map(file => {
                        const filename = rendered.get(file) ?? path.join(callerRoot, file);
                        if (!existsSync(filename)) { throw new Error(`Missing ${kind} Compose environment input: ${file}.`); }
                        return filename;
                    });
                if (!environmentFiles.length && rendered.has(".env")) { environmentFiles.push(rendered.get(".env")); }
                const modes = configuration.stack.composeFiles[kind].ci.length ? ["local", "ci"] : ["local"];
                for (const mode of modes) {
                    const description = `${kind} ${mode}${edgeEnabled ? " with edge" : ""}`;
                    if (configuration.database?.kinds[kind]?.template) {
                        await checkServiceFiles(docker, configuration, callerRoot, issue, kind, edgeEnabled, mode, environmentFiles);
                    }
                    const model = await docker.composeModel(callerRoot, issue, kind, edgeEnabled,
                        {mode, profiles: configuration.stack.profiles[kind], includeEnvironment: false, includeDatabase: false, environmentFiles});
                    checkStack(configuration, model, issue, kind, description);
                    assertApplicationConnection(git, configuration, callerRoot, model, kind);
                    if (topology && edgeEnabled && kind === "dev") { edge.webTarget(model, issue, topology); }
                    stacks.push(description);
                }
            }
        }
        if (configuration.features.edge) { await edge.validateModel(paths, {create: false}); }
    } finally {
        rmSync(scratch, {recursive: true, force: true});
    }
    return {status: "ok", tools, stacks, edge: configuration.features.edge};
}
