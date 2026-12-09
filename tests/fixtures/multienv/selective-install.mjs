import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {expect} from "vitest";
import {copy, inventory, verify} from "../../../distribution/reference-copy.mjs";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const SKILL = ".agents/skills/multienv";

export function installMultienv(temp) {
    const source = temp(), installed = temp();
    const definition = fs.readFileSync(path.join(ROOT, SKILL, "SKILL.md"), "utf8");
    const block = definition.match(/^shared_files:\s*\n((?:[ \t]+.*\n)*)/m)?.[1];
    expect(block).toBeTruthy();
    const shared = [...block.matchAll(/^\s*-\s*(\S+)\s*$/gm)].map(match => `.agents/skills/${match[1]}`);
    fs.cpSync(path.join(ROOT, SKILL), path.join(source, SKILL), {recursive: true});
    for (const relative of shared) {
        fs.mkdirSync(path.dirname(path.join(source, relative)), {recursive: true});
        fs.copyFileSync(path.join(ROOT, relative), path.join(source, relative));
        fs.chmodSync(path.join(source, relative), fs.statSync(path.join(ROOT, relative)).mode & 0o777);
    }
    const manifest = path.join(source, "distribution/linux-opencode/manifest.json");
    fs.mkdirSync(path.dirname(manifest), {recursive: true});
    fs.writeFileSync(manifest, JSON.stringify({
        version: 1, id: "multienv-selective-test-v1", trees: [SKILL],
        files: shared.filter(relative => !relative.startsWith(`${SKILL}/`)).map(relative => ({source: relative, target: relative})), consumerOwned: [],
    }));
    const files = inventory(source).entries;
    const delivery = copy(source, installed, {apply: true});
    expect(verify(source, installed).status).toBe("PASS");
    expect(fs.readdirSync(path.join(installed, ".agents/skills")).sort()).toEqual(["_shared", "multienv"]);
    for (const [relative, entry] of files) {
        expect(fs.readFileSync(path.join(installed, relative))).toEqual(entry.data);
        expect(Boolean(fs.statSync(path.join(installed, relative)).mode & 0o111)).toBe(entry.executable);
    }
    expect(delivery.files.find(entry => entry.path === `${SKILL}/scripts/cli.mjs`).executable).toBe(true);
    // Nothing in the source stage remains available when the installed CLI runs.
    fs.rmSync(source, {recursive: true});
    return installed;
}

