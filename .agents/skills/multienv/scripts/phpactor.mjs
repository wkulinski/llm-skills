#!/usr/bin/env node

// Host CLI for projects outside issue lifecycle management.
import {lstatSync, realpathSync} from "node:fs";
import path from "node:path";
import {requireRepositoryRoot} from "../../_shared/scripts/repo-root.mjs";
import {exec} from "../../_shared/scripts/multienv/exec.mjs";
import {managingCheckout} from "../../_shared/scripts/multienv/git.mjs";
import {preparePhpactorCommand} from "../../_shared/scripts/multienv/phpactor.mjs";
import {abortExitCode, installSignalHandlers, isAborted} from "../../_shared/scripts/multienv/signals.mjs";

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
