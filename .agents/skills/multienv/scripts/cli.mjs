#!/usr/bin/env node

import {lstatSync, realpathSync} from "node:fs";
import {fileURLToPath} from "node:url";

// Process entry only. Modules obtain main through ready() in adapter.mjs.
try {
    const adapter = new URL("./adapter.mjs", import.meta.url);
    if (realpathSync(adapter) !== fileURLToPath(adapter) || !lstatSync(adapter).isFile()) {
        throw new Error("Invalid Multienv adapter location.");
    }
    const {checkModules} = await import(adapter.href);
    checkModules();
    const {main} = await import("../../_shared/scripts/multienv/cli.mjs");
    process.exitCode = await main();
} catch (error) {
    process.stderr.write(`Multienv installation could not load its dependencies: ${error.message}\n`);
    process.exitCode = 1;
}
