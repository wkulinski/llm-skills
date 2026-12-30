import path from "node:path";
import {lstatSync, realpathSync} from "node:fs";
import {fileURLToPath} from "node:url";

const adapter = new URL("./adapter.mjs", import.meta.url);
if (realpathSync(adapter) !== fileURLToPath(adapter) || !lstatSync(adapter).isFile()) {
    throw new Error("Invalid Multienv adapter location.");
}
const {checkModules} = await import(adapter.href);
checkModules();
const {managingCheckout} = await import("../../_shared/scripts/multienv/git.mjs");
const {loadProjectConfiguration} = await import("../../_shared/scripts/multienv/config.mjs");
const {createEngine} = await import("../../_shared/scripts/multienv/engine.mjs");
const {installSignalHandlers} = await import("../../_shared/scripts/multienv/signals.mjs");
const {projectOperation, socketExecutor} = await import("../../_shared/scripts/multienv/project-runtime.mjs");

export const capabilities = Object.freeze({composeBase: 1, projectRuntime: 1, dependencyWrite: 1});

export async function withProjectRuntime({callerRoot, dockerSocket, configJson, adapterRoot, launcherName, ...request}, callback) {
    const caller = realpathSync(callerRoot);
    const managementRoot = managingCheckout(caller);
    const execute = socketExecutor(dockerSocket);
    const configuration = await loadProjectConfiguration(void 0, {managementRoot, configJson, launcherName,
        adapterRoot: adapterRoot ? path.resolve(caller, adapterRoot) : adapterRoot});
    const engine = createEngine(configuration, {managementRoot, callerRoot: caller, configFile: null, execute});
    installSignalHandlers();
    return projectOperation(engine, request, callback);
}
