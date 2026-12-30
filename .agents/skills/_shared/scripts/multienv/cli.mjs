import path from "node:path";
import {lstatSync, realpathSync} from "node:fs";
import {resolveRepositoryRoot} from "../repo-root.mjs";
import {createEngine} from "./engine.mjs";
import {loadProjectConfiguration, initConfiguration} from "./config.mjs";
import {managingCheckout} from "./git.mjs";
import {abortExitCode, installSignalHandlers, isAborted} from "./signals.mjs";

const HELP = `Usage:
  multienv [--management-root <main-checkout>] [--caller-root <worktree>] [--config <file.json> | --adapter-root <checkout>] [--launcher-name <name>] <command>

Commands:
  init-config [--config <file.json>] [--namespace <name>]
  check-config
  compose --env <dev|test> [--dry-run] [--ci] [--variant <name>] [--env-file <file>] [--dependency-write <step> [--no-wait]] -- <Compose arguments>
  prepare <issue> [--move-changes] [--branch <name>]
  up <issue> [--move-changes] [--branch <name>]
  down <issue>
  destroy <issue> [--force]
  test-start <issue> [--if-needed [--on-demand]]
  test-stop <issue>
  resolve [<issue>] [--with-plan]
  ls
  gc [--apply] [--force]
  initialization-state <issue> <dev|test>
  test-readiness <issue>
  guard-runtime dev
  guard-runtime test [--resume-pending-test]
  reset-db <issue> [--incomplete]
  template build <issue> [--branch <name>]
  template ls
  template gc
  edge <enable|disable>
  index-build <issue>
  agent-tool <cmm|serena|phpactor> [-- <tool arguments>]
  dependency-invalidate <step>

The caller defaults to the nearest Git root. The managing checkout is inferred
from Git's common directory and reads .agents/config/multienv.json and optional multienv.local.json.
Explicit --config replaces both files. --adapter-root reads both files from the selected checkout.
Relative paths in either option use the calling directory. --help works outside Git.
`;

const COMMANDS = {
    "init-config": {flags: ["namespace"]},
    compose: {method: "compose", flags: ["env", "ci", "variant", "envFile", "dryRun", "dependencyWrite", "noWait"]},
    "check-config": {method: "checkConfig", flags: []},
    prepare: {method: "prepare", flags: ["moveChanges", "branch"]},
    up: {method: "up", flags: ["moveChanges", "branch"]},
    down: {method: "down", flags: []},
    destroy: {method: "destroy", flags: ["force"]},
    "test-start": {method: "testStart", flags: ["ifNeeded", "onDemand"]},
    "test-stop": {method: "testStop", flags: []},
    "test-readiness": {method: "testReadiness", flags: []},
    "guard-runtime": {method: "guardRuntime", flags: ["resumePendingTest"]},
    "reset-db": {method: "resetDb", flags: ["incomplete"]},
    template: {flags: ["branch"]},
    "index-build": {method: "buildIndex", flags: []},
    "agent-tool": {flags: []},
    "dependency-invalidate": {method: "dependencyInvalidate", flags: []},
    resolve: {method: "resolve", flags: ["withPlan"]},
    ls: {method: "list", flags: []},
    gc: {method: "gc", flags: ["apply", "force"]},
    edge: {method: "edgeControl", flags: []},
    "initialization-state": {flags: []},
};
const FLAGS = {"--no-wait": "noWait", "--dry-run": "dryRun", "--ci": "ci", "--move-changes": "moveChanges", "--force": "force", "--if-needed": "ifNeeded",
    "--on-demand": "onDemand", "--resume-pending-test": "resumePendingTest", "--incomplete": "incomplete", "--with-plan": "withPlan", "--apply": "apply"};
const VALUES = {"--dependency-write": "dependencyWrite", "--env": "env", "--variant": "variant", "--env-file": "envFile", "--config": "config", "--adapter-root": "adapterRoot", "--management-root": "managementRoot", "--caller-root": "callerRoot", "--branch": "branch", "--namespace": "namespace", "--launcher-name": "launcherName"};
const TEMPLATE_METHODS = {build: "templateBuildForIssue", ls: "templateList", gc: "templateGc"};

function parseIssue(value) {
    if (!/^[1-9]\d*$/.test(value ?? "") || !Number.isSafeInteger(Number(value))) { throw new Error("Issue must be a positive safe integer."); }
    return Number(value);
}

function parse(args) {
    const options = {}, flags = {}, positional = [];
    let toolArgs = [], repeatedFlag = false;
    for (let index = 0; index < args.length; index++) {
        const argument = args[index];
        if (argument === "--" && ["agent-tool", "compose"].includes(positional[0])) {
            toolArgs = args.slice(index + 1);
            break;
        }
        if (Object.hasOwn(VALUES, argument)) {
            const value = args[++index];
            if (!value || value.startsWith("--")) { throw new Error(`Missing value for ${argument}.`); }
            const target = ["--branch", "--namespace", "--env", "--variant", "--env-file", "--dependency-write"].includes(argument) ? flags : options;
            const name = VALUES[argument];
            if (Object.hasOwn(target, name)) { throw new Error(`Repeated option: ${argument}.`); }
            target[name] = value;
        } else if (Object.hasOwn(FLAGS, argument)) {
            if (flags[FLAGS[argument]]) { repeatedFlag = true; }
            flags[FLAGS[argument]] = true;
        } else if (argument.startsWith("-")) {
            throw new Error(`Unknown option: ${argument}. Use --help.`);
        } else { positional.push(argument); }
    }
    const [command, ...rest] = positional;
    if (!Object.hasOwn(COMMANDS, command ?? "")) { throw new Error("Invalid multienv command. Use --help."); }
    const definition = COMMANDS[command];
    for (const flag of Object.keys(flags)) {
        if (!definition.flags.includes(flag)) { throw new Error(`Option ${flag} is not valid for ${command}.`); }
    }
    if (command === "template") {
        const [action, issue] = rest;
        if (!Object.hasOwn(TEMPLATE_METHODS, action) || rest.length !== (action === "build" ? 2 : 1) || flags.branch && action !== "build") {
            throw new Error("Invalid template command. Use --help.");
        }
        return {options, flags, command, rest, issue: action === "build" ? parseIssue(issue) : undefined, method: TEMPLATE_METHODS[action]};
    }
    if (command === "compose") {
        if (flags.dependencyWrite && repeatedFlag) { throw new Error("Repeated dependency write option."); }
        if (rest.length || !["dev", "test"].includes(flags.env) || !toolArgs.length) { throw new Error("Use compose --env <dev|test> [--dry-run] [--ci] [--variant <name>] [--env-file <file>] [--dependency-write <step> [--no-wait]] -- <Compose arguments>."); }
        return {options, flags, command, toolArgs, rest, method: definition.method};
    }
    const counts = command === "initialization-state" ? [2] : command === "resolve" ? [0, 1] : ["ls", "gc", "init-config", "check-config"].includes(command) ? [0] : [1];
    if (!counts.includes(rest.length)) { throw new Error(`Invalid arguments for ${command}. Use --help.`); }
    let issue;
    if (!["ls", "gc", "edge", "init-config", "dependency-invalidate", "agent-tool", "guard-runtime"].includes(command) && rest.length) {
        issue = parseIssue(rest[0]);
    }
    if (command === "initialization-state" && !["dev", "test"].includes(rest[1])) { throw new Error("Initialization kind must be dev or test."); }
    if (command === "edge" && !["enable", "disable"].includes(rest[0])) { throw new Error("Edge action must be enable or disable."); }
    if (flags.onDemand && !flags.ifNeeded) { throw new Error("--on-demand requires --if-needed."); }
    if (command === "guard-runtime" && (!["dev", "test"].includes(rest[0]) || flags.resumePendingTest && rest[0] !== "test")) {
        throw new Error("Use guard-runtime dev or guard-runtime test [--resume-pending-test].");
    }
    return {options, flags, command, rest, issue, toolArgs, method: definition.method};
}

const output = (value, indentation = 2) => process.stdout.write(`${JSON.stringify(value, null, indentation)}\n`);

async function loadCliConfiguration(file, managementRoot, launcherName, adapterRoot) {
    // The CLI reserves stdout for its result, including when a project module logs during loading.
    const writeStdout = process.stdout.write;
    process.stdout.write = process.stderr.write.bind(process.stderr);
    try {
        return await loadProjectConfiguration(file, {managementRoot, launcherName, adapterRoot});
    } finally {
        process.stdout.write = writeStdout;
    }
}

export function requirements({command, rest = [], flags = {}}) {
    const compose = command === "compose", preview = Boolean(flags.dryRun);
    const tool = command === "agent-tool" && rest[0];
    const template = command === "template" && rest[0] === "build" || ["up", "test-start", "reset-db"].includes(command);
    const cmm = tool === "cmm" || ["prepare", "up", "test-start", "index-build", "destroy", "gc", "edge"].includes(command)
        || compose && !preview;
    const tools = command === "check-config" ? ["codebase-memory-mcp", "serena"]
        : tool === "serena" ? ["serena"] : cmm ? ["codebase-memory-mcp"] : [];
    return {compose, preview, template, tools, useCaller: compose || Boolean(tool)};
}

function resolveCheckouts(options) {
    const callerRoot = realpathSync(resolveRepositoryRoot(options.callerRoot ?? process.cwd()));
    const managementRoot = managingCheckout(callerRoot);
    if (options.managementRoot && realpathSync(path.resolve(options.managementRoot)) !== managementRoot) {
        throw new Error("Caller worktree does not belong to the supplied managing checkout.");
    }
    return {callerRoot, managementRoot};
}

// Explicit paths use the invocation directory. The launcher's default uses the caller checkout.
function selectSource({options, command, project, callerRoot, useCaller}) {
    if (options.adapterRoot && (options.config || command === "init-config")) {
        throw new Error("--adapter-root cannot be combined with --config or init-config.");
    }
    if (project.adapterRoot && command === "init-config" && !options.config) {
        throw new Error("Project initialization requires an explicit --config target.");
    }
    if (options.config) { return {configFile: path.resolve(options.config)}; }
    if (options.adapterRoot) { return {adapterRoot: path.resolve(options.adapterRoot)}; }
    if (!project.adapterRoot) { return {}; }
    return {adapterRoot: useCaller ? callerRoot : path.resolve(callerRoot, project.adapterRoot)};
}

// Activation from two checkouts can otherwise change ports or other private settings without notice.
function warnAboutUnusedLayer(managementRoot, adapterRoot) {
    const layer = root => path.join(root, ".agents/config/multienv.local.json");
    const present = root => lstatSync(layer(root), {throwIfNoEntry: false});
    if (adapterRoot && present(managementRoot) && !present(adapterRoot)) {
        process.stderr.write(`Warning: ${layer(managementRoot)} is not used. The selected checkout ${adapterRoot} has no multienv.local.json.\n`);
    }
}

export async function main(args = process.argv.slice(2), project = {}) {
    if (!args.length || args[0] === "--help" || args[0] === "-h") { process.stdout.write(HELP); return 0; }
    let failureCode = 1;
    try {
        const {options, flags, command, rest, issue, toolArgs, method} = parse(args);
        if (command === "guard-runtime") { failureCode = 2; }
        const {callerRoot, managementRoot} = resolveCheckouts(options);
        const needs = requirements({command, rest, flags});
        const {adapterRoot, configFile} = selectSource({options, command, project, callerRoot, useCaller: needs.useCaller});
        await project.prepare?.({...needs, callerRoot, managementRoot, adapterRoot});
        if (command === "init-config") {
            output(initConfiguration(configFile ?? path.join(managementRoot, ".agents/config/multienv.json"), new URL("../../../multienv/templates/multienv.dist.json", import.meta.url), flags));
            return 0;
        }
        const configuration = await loadCliConfiguration(configFile, managementRoot, options.launcherName ?? project.launcherName, adapterRoot);
        warnAboutUnusedLayer(managementRoot, adapterRoot);
        const engine = createEngine(configuration, {managementRoot, callerRoot, configFile: configFile ?? null});
        installSignalHandlers();
        if (command === "compose") {
            const {env, ci, ...selection} = flags;
            const result = await engine.run("compose", env, toolArgs, {...selection, mode: ci ? "ci" : "local"});
            if (selection.dryRun) { process.stdout.write(result.preview + "\n"); }
            return isAborted() ? abortExitCode() : result.code;
        }
        if (command === "agent-tool") {
            const [tool] = rest;
            if (!["cmm", "serena", "phpactor"].includes(tool) || !configuration.features[tool]) {
                throw new Error(`Agent tool is unavailable: ${tool}.`);
            }
            if (tool === "serena" && toolArgs.length) { throw new Error("Serena uses the current worktree and a fixed stdio context."); }
            const issue = configuration.issueFromAlias(path.basename(callerRoot));
            const entry = engine.modules.registry.findEnvironment(engine.modules.registry.readRegistry(engine.paths), issue);
            if (entry?.worktree !== callerRoot || path.dirname(callerRoot) !== engine.paths.worktrees) {
                throw new Error("Launch the tool from a prepared issue worktree.");
            }
            const result = await engine.modules[tool].launch(engine.paths, callerRoot, toolArgs);
            return isAborted() ? abortExitCode() : (result.code ?? 1);
        }
        if (command === "initialization-state") {
            process.stdout.write(`${engine.modules.registry.initializationStatus(engine.paths, issue, rest[1])}\n`);
            return 0;
        }
        if (command === "guard-runtime") { await engine.run(method, rest[0], flags); return 0; }
        if (command === "template") {
            const parameters = method === "templateBuildForIssue" ? [issue, event => output(event, 0), flags] : [];
            output(await engine.run(method, ...parameters));
            return 0;
        }
        const parameters = ["edge", "dependency-invalidate"].includes(command) ? [rest[0]] : ["ls", "check-config"].includes(command) ? []
            : command === "gc" ? [flags] : [issue ?? null, flags];
        const value = await engine.run(method, ...parameters);
        if (command === "dependency-invalidate") { process.stdout.write(`${value.join(" ")}\n`); return 0; }
        if (command === "test-readiness") { process.stdout.write(value.current ? "ready\n" : "stale\n"); return 0; }
        if (value && Object.hasOwn(value, "payload")) { output(value.payload); return value.exitCode; }
        output(value);
        return 0;
    } catch (error) {
        if (error.code === "MULTIENV_ADAPTER_MISSING") {
            process.stderr.write("Missing .agents/config/multienv.json or multienv.local.json in the selected adapter checkout.\n");
            return failureCode;
        }
        const separator = args.indexOf("--");
        if ((separator < 0 ? args : args.slice(0, separator)).includes("--dry-run")) {
            process.stderr.write("Cannot preview Compose command. Check the selection and arguments.\n");
            return 1;
        }
        if (error.gitUpdatePayload) { output(error.gitUpdatePayload); }
        const message = error.gitUpdatePayload?.git_update?.message ?? error.message;
        process.stderr.write(`${error.code === "ERR_MODULE_NOT_FOUND" ? "Multienv dependency or hook module is missing: " : ""}${message}\n`);
        return isAborted() ? abortExitCode() : failureCode;
    }
}
