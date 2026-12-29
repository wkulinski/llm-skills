import {realpathSync} from "node:fs";
import {managingCheckout} from "../../_shared/scripts/multienv/git.mjs";
import {loadProjectConfiguration} from "../../_shared/scripts/multienv/config.mjs";
import {createEngine} from "../../_shared/scripts/multienv/engine.mjs";
import {installSignalHandlers} from "../../_shared/scripts/multienv/signals.mjs";
import {projectOperation, socketExecutor} from "../../_shared/scripts/multienv/project-runtime.mjs";

export const capabilities = Object.freeze({composeBase: 1, projectRuntime: 1, dependencyWrite: 1});

export async function withProjectRuntime({callerRoot, dockerSocket, configJson, launcherName, ...request}, callback) {
    const caller = realpathSync(callerRoot);
    const managementRoot = managingCheckout(caller);
    const execute = socketExecutor(dockerSocket);
    const configuration = await loadProjectConfiguration(void 0, {managementRoot, configJson, launcherName});
    const engine = createEngine(configuration, {managementRoot, callerRoot: caller, configFile: null, execute});
    installSignalHandlers();
    return projectOperation(engine, request, callback);
}
