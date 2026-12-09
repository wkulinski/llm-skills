import {realpathSync} from "node:fs";
import * as exec from "./exec.mjs";
import * as lock from "./lock.mjs";
import * as signals from "./signals.mjs";
import * as progress from "./progress.mjs";
import * as port_admission from "./ports.mjs";
import * as checkpoints from "./checkpoints.mjs";
import {createRegistry} from "./registry.mjs";
import {createResources} from "./resources.mjs";
import {createGit, samePath} from "./git.mjs";
import {createNaming} from "./naming.mjs";
import {createTeardown} from "./teardown.mjs";
import {createActivation} from "./activation.mjs";
import {createInitialization} from "./initialization.mjs";
import {createResourceAttempts} from "./resource-attempts.mjs";
import {createLifecycle} from "./lifecycle.mjs";
import {requiredBindings} from "./bindings.mjs";
import {createCommands} from "./commands.mjs";
import {createDatabase} from "./database.mjs";
import {createTemplates} from "./templates.mjs";
import {createDocker} from "./docker.mjs";
import {assertConfiguration} from "./config.mjs";
import {assertAdapter, portsForKind} from "./adapter.mjs";

export const apiVersion = 1;

// A factory keeps simultaneous consumers isolated without a global active adapter.
// Integration groups remain project-owned during the configuration transition.
export function createEngine(projectAdapter, {managementRoot, callerRoot, configuration, execute = exec.exec}) {
    if (typeof execute !== "function") { throw new Error("Engine executor must be a function."); }
    assertConfiguration(configuration);
    assertAdapter(projectAdapter, configuration.capabilities);
    const adapter = {...projectAdapter, configuration, capabilities: configuration.capabilities};
    const managingCheckout = realpathSync(managementRoot);
    for (const [group, members] of Object.entries(requiredBindings)) {
        const enabled = ({edge: adapter.capabilities.edge,
            plans: adapter.capabilities.plans, phpactor: adapter.capabilities.indexing, agent_runtime: adapter.capabilities.indexing,
            index_control: adapter.capabilities.indexing, teardown_runtime: adapter.capabilities.indexing})[group];
        if (!enabled) { continue; }
        for (const member of members) {
            if (typeof adapter.integrations?.[group]?.[member] !== "function") { throw new Error(`Missing adapter binding: ${group}.${member}.`); }
        }
    }
    const dependencies = {exec: {...exec, exec: execute}, lock, signals, progress, checkpoints, port_admission};
    dependencies.git = createGit(dependencies, configuration);
    const paths = dependencies.git.managementPaths(callerRoot, {create: false});
    if (!samePath(managingCheckout, paths.main)) { throw new Error("Caller worktree does not belong to the supplied managing checkout."); }
    const caller = realpathSync(callerRoot);
    if (!dependencies.git.worktreeList(paths.main).some(entry => samePath(entry.path, caller))) {
        throw new Error("Caller is not a registered worktree of the managing checkout.");
    }
    dependencies.naming = createNaming(dependencies, configuration);
    dependencies.registry = createRegistry(dependencies, configuration);
    dependencies.resources = createResources(dependencies, configuration);
    for (const name of ["edge", "plans", "phpactor", "agent_runtime", "index_control", "teardown_runtime"]) {
        dependencies[name] = adapter.integrations?.[name] ?? {};
    }
    dependencies.callerRoot = caller;
    dependencies.resource_attempts = createResourceAttempts(dependencies, configuration);
    dependencies.docker = createDocker(dependencies, configuration);
    dependencies.database = createDatabase(dependencies, configuration);
    dependencies.templates = createTemplates(dependencies, configuration);
    dependencies.teardown = createTeardown(dependencies, configuration);
    dependencies.adapter = {adapter, assertAdapter, portsForKind};
    dependencies.activation = createActivation(dependencies, configuration);
    dependencies.initialization = createInitialization(dependencies, configuration);
    dependencies.commands = createCommands(dependencies, configuration);
    const lifecycle = createLifecycle(dependencies, configuration);
    dependencies.lifecycle = lifecycle;
    const activate = command => dependencies.git.managementPaths(callerRoot, {create: !["resolve", "list", "testReadiness", "resetDb"].includes(command)});
    return Object.freeze({apiVersion, configuration, paths, callerRoot: caller, modules: Object.freeze(dependencies),
        async run(command, ...args) {
            assertAdapter(projectAdapter, configuration.capabilities);
            const capability = ({up: "dev", testStart: "test", testStop: "test", testReadiness: "test", edgeControl: "edge", buildIndex: "indexing", resetDb: "templates", templateBuild: "templates"})[command];
            if (capability && !adapter.capabilities[capability]) { throw new Error(`Unsupported adapter capability: ${capability}.`); }
            if (!["prepare", "up", "down", "destroy", "resolve", "list", "gc", "testStart", "testStop", "testReadiness", "resetDb", "edgeControl", "buildIndex", "templateBuild"].includes(command)) {
                throw new Error(`Unsupported multienv command: ${command}.`);
            }
            if (args.length && ["prepare", "up", "testStart", "testStop"].includes(command)) {
                const issue = configuration.assertIssue(args[0]);
                configuration.ports(issue);
                for (const kind of ["dev", "test"].filter(kind => adapter.capabilities[kind])) { portsForKind(adapter, issue, kind); }
            }
            // Validate roots again before effects, including after an adapter update.
            if (managingCheckout !== dependencies.git.managementPaths(callerRoot, {create: false}).main) { throw new Error("Managing checkout changed."); }
            await dependencies.commands.validate(managingCheckout);
            if (command === "templateBuild") { return dependencies.templates.buildTemplate(activate(command), ...args); }
            return lifecycle[command](activate(command), ...args);
        },
    });
}
