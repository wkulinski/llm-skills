import {mkdirSync, writeFileSync} from "node:fs";
import path from "node:path";

export function writeSharedSettings(root, settings, local = false) {
    const directory = path.join(root, ".agents/config");
    mkdirSync(directory, {recursive: true});
    const file = path.join(directory, local ? "_shared.local.json" : "_shared.json");
    writeFileSync(file, JSON.stringify(settings));
    return file;
}
