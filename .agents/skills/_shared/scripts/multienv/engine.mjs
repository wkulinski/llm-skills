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
import {createGitHub} from "./github.mjs";
import * as plans from "./plans.mjs";
import {createEdge} from "./edge.mjs";
import {createIndexControl} from "./index-control.mjs";
import {createCmm} from "./cmm.mjs";
import {createSerena} from "./serena.mjs";
import {createPhpactor} from "./phpactor.mjs";
import {createRuntimeTeardown} from "./teardown-runtime.mjs";
import {createCommands} from "./commands.mjs";
import {createDatabase} from "./database.mjs";
import {createTemplates} from "./templates.mjs";
import {createDocker} from "./docker.mjs";
import {assertConfiguration} from "./config.mjs";
import {assertAdapter, portsForKind} from "./adapter.mjs";

export const apiVersion = 1;

// A factory keeps simultaneous consumers isolated without a global active adapter.
export function createEngine(projectAdapter, {managementRoot, callerRoot, configuration, invocation, execute = exec.exec}) {
    if (typeof execute !== "function") { throw new Error("Engine executor must be a function."); }
    assertConfiguration(configuration);
    assertAdapter(projectAdapter);
    const adapter = {...projectAdapter, configuration, capabilities: configuration.capabilities};
    const managingCheckout = realpathSync(managementRoot);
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
    dependencies.plans = plans;
    dependencies.github = createGitHub(dependencies);
    dependencies.callerRoot = caller;
    dependencies.resource_attempts = createResourceAttempts(dependencies, configuration);
    dependencies.docker = createDocker(dependencies, configuration);
    dependencies.edge = createEdge(dependencies, configuration);
    dependencies.index_control = createIndexControl({...dependencies, paths}, configuration);
    dependencies.cmm = createCmm(dependencies, configuration, invocation);
    dependencies.serena = createSerena(dependencies);
    dependencies.phpactor = createPhpactor(dependencies);
    dependencies.teardown_runtime = createRuntimeTeardown(dependencies);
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
            assertAdapter(projectAdapter);
            const capability = ({up: "dev", testStart: "test", testStop: "test", testReadiness: "test", edgeControl: "edge", buildIndex: "cmm", resetDb: "templates", templateBuild: "templates"})[command];
            if (capability && !adapter.capabilities[capability]) { throw new Error(`Unsupported adapter capability: ${capability}.`); }
            if (!["prepare", "up", "down", "destroy", "resolve", "list", "gc", "testStart", "testStop", "testReadiness", "resetDb", "edgeControl", "buildIndex", "templateBuild", "dependencyInvalidate"].includes(command)) {
                throw new Error(`Unsupported multienv command: ${command}.`);
            }
            if (args.length && ["prepare", "up", "testStart", "testStop"].includes(command)) {
                const issue = configuration.assertIssue(args[0]);
                configuration.ports(issue);
                for (const kind of ["dev", "test"].filter(kind => adapter.capabilities[kind])) { portsForKind(adapter, issue, kind); }
            }
            // Validate roots again before effects, including after an adapter update.
            if (managingCheckout !== dependencies.git.managementPaths(callerRoot, {create: false}).main) { throw new Error("Managing checkout changed."); }
            if (command === "dependencyInvalidate") { return dependencies.commands.invalidateDependencies(caller, args[0]); }
            await dependencies.commands.validate(managingCheckout);
            if (command === "templateBuild") { return dependencies.templates.buildTemplate(activate(command), ...args); }
            return lifecycle[command](activate(command), ...args);
        },
    });
}
