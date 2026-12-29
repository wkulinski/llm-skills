import {constants, copyFileSync, existsSync, mkdirSync, lstatSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

import {readDomainConfig, readConfigText} from "../../../../_shared/scripts/consumer-config.mjs";
import {normalizeConfig, normalizeOutputConfig} from "./normalizer.mjs";

const CONFIG_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_REL_PATH = ".agents/config/qa-run.matrix.json";
const DEFAULT_CONFIG_TEMPLATE_REL_PATH = "../../../templates/qa-run.matrix.dist.json";

function ensureConfig(configAbsPath, repoRoot, explicit = false) {
    if (existsSync(configAbsPath)) {
        return false;
    }

    const oldPath = path.join(repoRoot, ".agents/qa-run.matrix.json");
    if (configAbsPath === path.join(repoRoot, DEFAULT_CONFIG_REL_PATH) && existsSync(oldPath)) {
        throw new Error(`Move the existing QA matrix from ${oldPath} to ${configAbsPath} before running QA.`);
    }

    if (!explicit && lstatSync(configAbsPath.replace(/\.json$/u, ".local.json"), {throwIfNoEntry: false})) {
        return false;
    }

    // Check existing parent directories before creating anything through them.
    readConfigText(configAbsPath);
    const templateAbsPath = path.resolve(CONFIG_DIR, DEFAULT_CONFIG_TEMPLATE_REL_PATH);
    if (!existsSync(templateAbsPath)) {
        throw new Error(`Default QA matrix template not found: ${templateAbsPath}`);
    }

    mkdirSync(path.dirname(configAbsPath), {recursive: true});
    copyFileSync(templateAbsPath, configAbsPath, constants.COPYFILE_EXCL);
    return true;
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = value => Array.isArray(value) && value.every(entry => typeof entry === "string");

function sectionFields(section) {
    if (!object(section)) { return false; }
    if (Object.hasOwn(section, "output")) { normalizeOutputConfig("section output", section.output); }
    return Object.entries(section).every(([key, value]) => {
        if (key === "commands") { return Array.isArray(value) && value.every(entry => typeof entry === "string" || object(entry)); }
        if (["patterns", "runOn"].includes(key)) { return strings(value); }
        if (key === "requiresFinalFullPass") { return typeof value === "boolean"; }
        if (key === "cache") { return object(value); }
        return key === "output";
    });
}

export function settings() {
    return {
        fields: {
            sectionOrder: {accept: strings},
            sections: {accept: value => object(value) && Object.values(value).every(sectionFields)},
            outputDefaults: {accept: value => Boolean(normalizeOutputConfig("root outputDefaults", value))},
            patternSets: {accept: value => object(value) && Object.values(value).every(strings)},
            targetedTests: {accept: value => object(value) && Object.values(value).every(object)},
        },
        overlay(team, local) {
            const result = {...local};
            for (const key of ["patternSets", "targetedTests", "outputDefaults"]) {
                if (local[key]) { result[key] = {...team[key], ...local[key]}; }
            }
            if (local.sections) {
                result.sections = {...team.sections, ...local.sections};
                for (const [name, section] of Object.entries(local.sections)) {
                    const base = team.sections?.[name];
                    const fields = {...base, ...section};
                    for (const key of ["output", "cache"].filter(item => section[item])) {
                        fields[key] = {...base?.[key], ...section[key]};
                    }
                    result.sections[name] = fields;
                }
            }
            return result;
        },
    };
}

function loadConfig(configAbsPath, repoRoot, explicit) {
    const matrix = readDomainConfig("qa-run", settings(), repoRoot, explicit ? configAbsPath : void 0);
    return normalizeConfig(matrix);
}

export {ensureConfig, loadConfig};
