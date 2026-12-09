import path from "node:path";
import {realpathSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {resolveRepositoryRoot} from "../repo-root.mjs";
import {createEngine} from "./engine.mjs";
import {loadConfiguration, initConfiguration} from "./config.mjs";
import {abortExitCode, installSignalHandlers, isAborted} from "./signals.mjs";

const HELP = `Usage:
  multienv --adapter <module.mjs> --management-root <main-checkout> [--caller-root <worktree>] [--config <file.json>] <command>

Commands:
  init-config [--config <file.json>]
  prepare <issue> [--move-changes] [--branch <name>]
  up <issue> [--move-changes] [--branch <name>]
  down <issue>
  destroy <issue> [--force]
  test-start <issue> [--if-needed]
  test-stop <issue>
  resolve [<issue>] [--with-plan]
  ls
  gc [--apply] [--force]
  initialization-state <issue> <dev|test>
  test-readiness <issue>
  reset-db <issue> [--incomplete]
  edge <enable|disable>
  index-build <issue>
  agent-tool <cmm|serena|phpactor> [-- <tool arguments>]
  dependency-invalidate <step>

The caller defaults to the nearest Git root of the current directory.
Relative adapter paths are resolved in that caller. Project-specific extensions
remain in the consumer launcher. --help works outside a Git checkout.
`;

const COMMANDS = {
    "init-config": {flags: []},
    prepare: {method: "prepare", flags: ["moveChanges", "branch"]},
    up: {method: "up", flags: ["moveChanges", "branch"]},
    down: {method: "down", flags: []},
    destroy: {method: "destroy", flags: ["force"]},
    "test-start": {method: "testStart", flags: ["ifNeeded"]},
    "test-stop": {method: "testStop", flags: []},
    "test-readiness": {method: "testReadiness", flags: []},
    "reset-db": {method: "resetDb", flags: ["incomplete"]},
    "index-build": {method: "buildIndex", flags: []},
    "agent-tool": {flags: []},
    "dependency-invalidate": {method: "dependencyInvalidate", flags: []},
    resolve: {method: "resolve", flags: ["withPlan"]},
    ls: {method: "list", flags: []},
    gc: {method: "gc", flags: ["apply", "force"]},
    edge: {method: "edgeControl", flags: []},
    "initialization-state": {flags: []},
};
const FLAGS = {"--move-changes": "moveChanges", "--force": "force", "--if-needed": "ifNeeded",
    "--incomplete": "incomplete", "--with-plan": "withPlan", "--apply": "apply"};
const VALUES = {"--config": "config", "--adapter": "adapter", "--management-root": "managementRoot", "--caller-root": "callerRoot", "--branch": "branch"};

function parse(args) {
    const options = {}, flags = {}, positional = [];
    let toolArgs = [];
    for (let index = 0; index < args.length; index++) {
        const argument = args[index];
        if (argument === "--" && positional[0] === "agent-tool") {
            toolArgs = args.slice(index + 1);
            break;
        }
        if (Object.hasOwn(VALUES, argument)) {
            const value = args[++index];
            if (!value || value.startsWith("--")) { throw new Error(`Missing value for ${argument}.`); }
            const target = argument === "--branch" ? flags : options;
            const name = VALUES[argument];
            if (Object.hasOwn(target, name)) { throw new Error(`Repeated option: ${argument}.`); }
            target[name] = value;
        } else if (Object.hasOwn(FLAGS, argument)) {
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
    const counts = command === "initialization-state" ? [2] : command === "resolve" ? [0, 1] : ["ls", "gc", "init-config"].includes(command) ? [0] : [1];
    if (!counts.includes(rest.length)) { throw new Error(`Invalid arguments for ${command}. Use --help.`); }
    let issue;
    if (!["ls", "gc", "edge", "init-config", "dependency-invalidate", "agent-tool"].includes(command) && rest.length) {
        if (!/^[1-9]\d*$/.test(rest[0]) || !Number.isSafeInteger(Number(rest[0]))) { throw new Error("Issue must be a positive safe integer."); }
        issue = Number(rest[0]);
    }
    if (command === "initialization-state" && !["dev", "test"].includes(rest[1])) { throw new Error("Initialization kind must be dev or test."); }
    if (command === "edge" && !["enable", "disable"].includes(rest[0])) { throw new Error("Edge action must be enable or disable."); }
    if (command !== "init-config" && (!options.adapter || !options.managementRoot)) { throw new Error("Supply --adapter and --management-root from the consumer configuration."); }
    return {options, flags, command, rest, issue, toolArgs, method: definition.method};
}

const output = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

export async function main(args = process.argv.slice(2)) {
    if (!args.length || args[0] === "--help" || args[0] === "-h") { process.stdout.write(HELP); return 0; }
    try {
        const {options, flags, command, rest, issue, toolArgs, method} = parse(args);
        const callerRoot = realpathSync(resolveRepositoryRoot(options.callerRoot ?? process.cwd()));
        const managementRoot = options.managementRoot ? realpathSync(path.resolve(options.managementRoot)) : callerRoot;
        const configFile = options.config ? path.resolve(callerRoot, options.config) : path.join(managementRoot, ".agents/multienv.json");
        if (command === "init-config") {
            output(initConfiguration(configFile, new URL("../../../multienv/templates/multienv.dist.json", import.meta.url)));
            return 0;
        }
        const configuration = loadConfiguration(configFile);
        const adapterFile = path.resolve(callerRoot, options.adapter);
        const {adapter} = await import(pathToFileURL(adapterFile).href);
        const engine = createEngine(adapter, {managementRoot, callerRoot, configuration, invocation: {adapterFile, configFile}});
        installSignalHandlers();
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
        const parameters = ["edge", "dependency-invalidate"].includes(command) ? [rest[0]] : ["ls"].includes(command) ? []
            : command === "gc" ? [flags] : [issue ?? null, flags];
        const value = await engine.run(method, ...parameters);
        if (command === "dependency-invalidate") { process.stdout.write(`${value.join(" ")}\n`); return 0; }
        if (command === "test-readiness") { process.stdout.write(value.current ? "ready\n" : "stale\n"); return 0; }
        if (value && Object.hasOwn(value, "payload")) { output(value.payload); return value.exitCode; }
        output(value);
        return 0;
    } catch (error) {
        if (error.gitUpdatePayload) { output(error.gitUpdatePayload); }
        const message = error.gitUpdatePayload?.git_update?.message ?? error.message;
        process.stderr.write(`${error.code === "ERR_MODULE_NOT_FOUND" ? "Multienv dependency or adapter module is missing: " : ""}${message}\n`);
        return isAborted() ? abortExitCode() : 1;
    }
}
