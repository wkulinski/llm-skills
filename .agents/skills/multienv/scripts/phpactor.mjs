#!/usr/bin/env node

// Host CLI for projects outside issue lifecycle management.
import {lstatSync, realpathSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const adapter = new URL("./adapter.mjs", import.meta.url);
if (realpathSync(adapter) !== fileURLToPath(adapter) || !lstatSync(adapter).isFile()) {
    throw new Error("Invalid Multienv adapter location.");
}
const {checkModules} = await import(adapter.href);
checkModules();
const {requireRepositoryRoot} = await import("../../_shared/scripts/repo-root.mjs");
const {exec} = await import("../../_shared/scripts/multienv/exec.mjs");
const {managingCheckout} = await import("../../_shared/scripts/multienv/git.mjs");
const {preparePhpactorCommand} = await import("../../_shared/scripts/multienv/phpactor.mjs");
const {abortExitCode, installSignalHandlers, isAborted} = await import("../../_shared/scripts/multienv/signals.mjs");

try {
    const [command, ...args] = process.argv.slice(2);
    if (!command || !path.isAbsolute(command) || !lstatSync(command).isFile()) {
        throw new Error("Expected an absolute path to the Phpactor executable.");
    }
    const root = realpathSync(requireRepositoryRoot());
    const main = managingCheckout(root);
    installSignalHandlers();
    const prepared = await preparePhpactorCommand(exec, main, root, command, args);
    const result = await exec(command, prepared.args, {cwd: root, env: prepared.env, stdio: "inherit", allowFailure: true});
    process.exitCode = result.code;
} catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = isAborted() ? abortExitCode() : 1;
}
