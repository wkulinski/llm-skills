import {constants, copyFileSync, existsSync, mkdirSync, readFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

import {parseConfig} from "./normalizer.mjs";

const CONFIG_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_REL_PATH = ".agents/config/qa-run.matrix.json";
const DEFAULT_CONFIG_TEMPLATE_REL_PATH = "../../../templates/qa-run.matrix.dist.json";

function ensureConfig(configAbsPath, repoRoot) {
    if (existsSync(configAbsPath)) {
        return false;
    }

    const oldPath = path.join(repoRoot, ".agents/qa-run.matrix.json");
    if (configAbsPath === path.join(repoRoot, DEFAULT_CONFIG_REL_PATH) && existsSync(oldPath)) {
        throw new Error(`Move the existing QA matrix from ${oldPath} to ${configAbsPath} before running QA.`);
    }

    const templateAbsPath = path.resolve(CONFIG_DIR, DEFAULT_CONFIG_TEMPLATE_REL_PATH);
    if (!existsSync(templateAbsPath)) {
        throw new Error(`Default QA matrix template not found: ${templateAbsPath}`);
    }

    mkdirSync(path.dirname(configAbsPath), {recursive: true});
    copyFileSync(templateAbsPath, configAbsPath, constants.COPYFILE_EXCL);
    return true;
}

function loadConfig(configAbsPath) {
    const raw = readConfigRaw(configAbsPath);
    return parseConfig(raw, configAbsPath);
}

function readConfigRaw(configAbsPath) {
    try {
        return readFileSync(configAbsPath, "utf-8");
    } catch {
        throw new Error(`Cannot read config file: ${configAbsPath}`);
    }
}

export {
    ensureConfig,
    loadConfig,
    readConfigRaw,
};
