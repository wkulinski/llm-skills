// The consumer checks this entry before import. Keep its static dependencies built-in.
import {lstatSync, readdirSync, realpathSync} from "node:fs";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

export const adapterVersion = 1;
const root = fileURLToPath(new URL("../../", import.meta.url));

function installationFile(relative) {
    const file = path.resolve(root, relative);
    if (!file.startsWith(root) || !lstatSync(file).isFile() || realpathSync(file) !== file) {
        throw new Error(`Expected a regular file inside the Multienv installation: ${relative}`);
    }
    return file;
}

// Check the whole engine directory before Node links its transitive imports.
// Shared dependencies outside this directory are part of the selective delivery.
export function checkModules() {
    installationFile("multienv/scripts/adapter.mjs");
    const directory = "_shared/scripts/multienv";
    for (const name of readdirSync(path.join(root, directory))) {
        if (name.endsWith(".mjs")) { installationFile(`${directory}/${name}`); }
    }
    for (const name of ["repo-root", "artifact-path", "task-plan/document", "consumer-config", "shared-settings", "is-main-module"]) {
        installationFile(`_shared/scripts/${name}.mjs`);
    }
}

async function entry(file, names) {
    const module = await import(pathToFileURL(installationFile(file)).href);
    for (const name of names) {
        if (typeof module[name] !== "function") { throw new Error(`Missing Multienv export ${name} in ${file}.`); }
    }
    return module;
}

export async function ready({dependencyWrite = false} = {}) {
    checkModules();
    if (dependencyWrite) { (await entry("_shared/scripts/multienv/evidence.mjs", ["readWriter"])).readWriter(); }
    const envLoader = installationFile("_shared/scripts/env-load.sh");
    const cli = installationFile("multienv/scripts/cli.mjs");
    const phpactor = installationFile("multienv/scripts/phpactor.mjs");
    const {main} = await entry("_shared/scripts/multienv/cli.mjs", ["main"]);
    const runtime = await entry("multienv/scripts/project-runtime.mjs", ["withProjectRuntime"]);
    if (runtime.capabilities?.projectRuntime !== 1 || runtime.capabilities.composeBase !== 1 ||
        (dependencyWrite && runtime.capabilities.dependencyWrite !== 1)) {
        throw new Error("Incompatible Multienv runtime capabilities.");
    }
    const installers = await entry("multienv/scripts/installers.mjs", ["qualifyComposer", "composerReady", "qualifyYarn", "yarnInputs"]);
    return {envLoader, cli, phpactor, installers, runCli: main, withProjectRuntime: runtime.withProjectRuntime};
}
