import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "../../.agents/skills/_shared/scripts/file-process.mjs";

/** Materialize trusted evaluation inputs without copying the decision oracle. */
export function writeEvaluationFiles(root, files) {
    for (const [name, content] of Object.entries(files)) {
        const target = path.join(root, name);
        fs.mkdirSync(path.dirname(target), {recursive: true});
        fs.writeFileSync(target, content);
    }
}

export function createEvaluationFixture({root, skillsRoot, files}) {
    fs.mkdirSync(root);
    execFileSync("git", ["init", "--quiet", root]);
    fs.cpSync(skillsRoot, path.join(root, ".agents/skills"), {recursive: true});
    writeEvaluationFiles(root, files);
}
