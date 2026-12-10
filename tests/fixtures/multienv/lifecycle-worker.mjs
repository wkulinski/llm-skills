import {readFileSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {createEngine} from "../../../.agents/skills/_shared/scripts/multienv/engine.mjs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {exec} from "../../../.agents/skills/_shared/scripts/multienv/exec.mjs";
import {installSignalHandlers, assertNotAborted} from "../../../.agents/skills/_shared/scripts/multienv/signals.mjs";

const [root, configFile, action, boundary] = process.argv.slice(2);
const configuration = normalizeConfiguration(JSON.parse(readFileSync(configFile, "utf8")));
installSignalHandlers();
async function pause(event) {
    if (event !== boundary) { return; }
    process.send({event});
    for (;;) { await sleep(20); assertNotAborted(); }
}
const engine = createEngine(configuration, {managementRoot: root, callerRoot: root,
    execute: async (command, args, options) => {
        const removal = command === "docker" && (args[0] === "rm" || args[1] === "rm");
        const copy = command === "docker" && args[0] === "run" && args.includes("copy-volume");
        const marker = command === "docker" && args[0] === "run" && options?.input?.includes('"generation"');
        if (copy) { await pause("copy:before"); }
        if (args.some(arg => arg.includes("create table proof"))) { await pause("seed:before"); }
        const result = await exec(command, args, options);
        if (copy) { await pause("copy:after"); }
        if (marker) { await pause("marker:after"); }
        if (removal && result.code === 0) { await pause(`remove:${args[0] === "rm" ? "container" : args[0]}`); }
        return result;
    }});
const removeEnvironment = engine.modules.registry.removeEnvironment;
engine.modules.registry.removeEnvironment = async (...args) => {
    await pause("registry:before-remove");
    return removeEnvironment(...args);
};
try {
    const result = action === "templateBuild"
        ? await engine.run(action, "HEAD", "dev", () => null, {observe: pause})
        : await engine.run(action, 7, {force: action === "destroy"});
    process.send({result});
} catch (error) {
    process.stderr.write(error.stack);
    process.exitCode = 1;
}
process.disconnect();
