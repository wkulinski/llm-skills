// Public read/qualification facade. The implementation and writer stay owned by the library.
import {lstatSync, realpathSync} from "node:fs";
import {fileURLToPath} from "node:url";

const adapter = new URL("./adapter.mjs", import.meta.url);
if (realpathSync(adapter) !== fileURLToPath(adapter) || !lstatSync(adapter).isFile()) {
    throw new Error("Invalid Multienv adapter location.");
}
const {checkModules} = await import(adapter.href);
checkModules();
export const {yarnInputs, qualifyComposer, qualifyYarn, composerReady} = await import("../../_shared/scripts/multienv/installers.mjs");
