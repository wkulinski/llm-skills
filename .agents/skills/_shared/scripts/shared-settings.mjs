#!/usr/bin/env node
import path from "node:path";
import {realpathSync} from "node:fs";
import {discoverConsumerConfig, readConsumerLayers} from "./consumer-config.mjs";
import {isMainModule} from "./is-main-module.mjs";
import {resolveRepositoryRoot} from "./repo-root.mjs";

const profile = "project.stackProfile";
const cqrs = "project.standards.cqrsMonolith";
const php = "php-symfony-postgres";
const validPath = value => typeof value === "string" && !/[\0\r\n]/u.test(value);
const cache = value => value || "var/agent/cache";
const configuredPath = value => validPath(value) && value.trim().length > 0;
export const documentationKeys = [
    "MAIN_DOC", "AGENT_RULES_DOC", "MODULE_INDEX_DOC", "MODULE_DOCS_GLOB",
    "SKILLS_INDEX_DOC", "HANDOFF_DOC", "TESTS_README", "QUALITY_PROCEDURES_DOC",
].map(name => `documentation.${name}`);

export function settings() {
    return {
        fields: {
            [profile]: {
                default: "generic",
                accept: value => value === "generic" || value === php,
                matchesLegacy: (old, value) => (old || "generic") === value,
            },
            [cqrs]: {
                default: false,
                accept: value => typeof value === "boolean",
                matchesLegacy: (old, value) => (old === "1") === value,
            },
            "tools.binPath": {default: "", accept: validPath},
            "paths.commitMessageDir": {accept: configuredPath},
            ...Object.fromEntries(documentationKeys.map(key => [key, {accept: configuredPath}])),
            "paths.cache": {
                default: cache(""), accept: validPath,
                matchesLegacy: (old, value) => cache(old) === cache(value),
            },
        },
        validate(values) {
            if (values[cqrs] && values[profile] !== php) { return cqrs; }
        },
    };
}

// Synchronous consumers include the storage boundary and manifest verification.
// Use the same layer reader and owner model as the async consumer API.
export function resolveSharedSettings(cwd = process.cwd(), keys = null) {
    return readSharedSettingsAtRoot(resolveRepositoryRoot(cwd), keys);
}

// Catalog inspection accepts an explicit root, including a tree without its own .git.
export function readSharedSettingsAtRoot(root, keys) {
    const directory = realpathSync(root);
    const [spec] = discoverConsumerConfig("_shared").files;
    const model = settings();
    try {
        const input = readConsumerLayers({model, spec, operation: "runtime"}, directory);
        const selected = keys ?? Object.keys(model.fields);
        if (selected.some(key => !Object.hasOwn(model.fields, key))) { throw new Error("Unknown shared setting"); }
        const result = input.resolve(selected);
        if (Object.hasOwn(result.values, "paths.cache")) {
            result.values["paths.cache"] = cache(result.values["paths.cache"]);
        }
        return result;
    } catch (error) {
        const issue = error.diagnostic;
        if (!issue) { throw error; }
        let code = issue.code;
        if (issue.field === profile) { code = "INVALID_STACK_PROFILE"; }
        if (issue.field === cqrs && issue.code === "INVALID_COMBINATION") { code = "CQRS_OVERRIDE_REQUIRES_PHP_PROFILE"; }
        throw new Error(`${code}: ${issue.file} (${issue.field}). ${issue.fix}`);
    }
}

if (isMainModule(import.meta.url)) {
    try {
        const [key, directory] = process.argv.slice(2);
        const cwd = directory || process.cwd();
        const field = key === "--tool-prefix" ? "tools.binPath" : key;
        const result = resolveSharedSettings(cwd, field ? [field] : undefined);
        if (!key) { console.log(JSON.stringify(result)); }
        else if (key === "--tool-prefix") {
            // Preserve the usual relative command at the root, but never let a
            // subdirectory shadow a wrapper configured for the whole checkout.
            const prefix = result.values["tools.binPath"];
            const root = resolveRepositoryRoot(cwd);
            console.log(prefix && root !== path.resolve(cwd) ? path.resolve(root, prefix) : prefix);
        } else if (Object.hasOwn(result.values, key)) { console.log(result.values[key]); }
        else {
            console.error(`MISSING_FIELD: ${key} is unset in both shared settings files.`);
            process.exitCode = 1;
        }
    } catch (error) {
        console.error(error.message);
        process.exitCode = 2;
    }
}
