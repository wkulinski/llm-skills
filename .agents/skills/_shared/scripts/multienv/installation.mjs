import {lstatSync, realpathSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

// Check scripts right before use. adapter.mjs has its own copy because it runs before this module is checked.
// _shared can be delivered without the multienv skill, so locate its assets by path instead of importing the skill.
export function installationFile(relative) {
    const file = path.join(root, relative);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) {
        throw new Error(`Expected a regular file inside the Multienv installation: ${relative}`);
    }
    return file;
}
