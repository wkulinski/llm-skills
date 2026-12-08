#!/usr/bin/env node

// Installation-relative code, caller-relative project and state.
try {
    const {main} = await import("../../_shared/scripts/multienv/cli.mjs");
    process.exitCode = await main();
} catch (error) {
    process.stderr.write(`Multienv installation could not load its dependencies: ${error.message}\n`);
    process.exitCode = 1;
}
