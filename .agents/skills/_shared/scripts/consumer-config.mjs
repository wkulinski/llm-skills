import {spawnSync} from "node:child_process";
import {lstatSync, readFileSync, realpathSync, statSync} from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {isMainModule} from "./is-main-module.mjs";
import {findRepositoryRoot, resolveRepositoryRoot} from "./repo-root.mjs";

const skillsRoot = path.resolve(import.meta.dirname, "../..");
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const identifier = /^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/u;

function check(condition, reason) {
    if (!condition) { throw new Error(reason); }
}

function fields(value, label, allowed) {
    check(value && typeof value === "object" && !Array.isArray(value), `Expected object for ${label}`);
    for (const key of Object.keys(value)) {
        check(allowed ? allowed.includes(key) : identifier.test(key), `Invalid field in ${label}: ${key}`);
    }
}

function names(values, pattern, label) {
    check(Array.isArray(values) && values.every(value => typeof value === "string" && pattern.test(value))
        && new Set(values).size === values.length, `Invalid list in ${label}`);
}

function byOperation(map, pattern, label) {
    fields(map, label);
    for (const [operation, values] of Object.entries(map)) {
        names(values, pattern, `${label}.${operation}`);
        check(values.length, `Empty list in ${label}.${operation}`);
    }
}

// Use the same no-symlink boundary as reference delivery, including parent directories.
function resource(root, owner, relative, declaration = false) {
    check(typeof relative === "string" && relative.split("/").every(part => /^[\w-][\w.-]*$/u.test(part)),
        "Expected an owner-relative resource path");
    const target = path.join(root, owner, relative);
    let current = root;
    for (const part of [owner, ...relative.split("/")]) {
        current = path.join(current, part);
        const stat = lstatSync(current, {throwIfNoEntry: false});
        if (!stat && declaration) {
            throw Object.assign(new Error("Missing consumer.json"), {code: "REQUIREMENTS_UNKNOWN"});
        }
        check(stat, `Missing resource: ${relative}`);
        check(!stat.isSymbolicLink(), `Symlink forbidden: ${relative}`);
        check(current === target ? stat.isFile() : stat.isDirectory(), `Invalid resource type: ${relative}`);
    }
    return current;
}

function resolveFiles(root, owner, files, ownConfig) {
    const seen = new Set();
    const resolved = files.map(file => {
        fields(file, "file", ["name", "template", "schema", "operations"]);
        const {name, template, schema, operations} = file;
        check(typeof name === "string" && name.endsWith(".json"), "Invalid JSON filename");
        const stem = name.slice(0, -5);
        const [prefix, domain, ...extra] = stem.split(".");
        check(prefix === owner && !extra.length && (domain === undefined || (domain !== "local" && skillName.test(domain)))
            && !seen.has(name), `Invalid or duplicate configuration name: ${name}`);
        seen.add(name);
        resource(root, owner, template);
        if (schema !== undefined) { resource(root, owner, schema); }
        fields(operations, "operations");
        const modes = Object.values(operations);
        check(modes.length && modes.every(mode => mode === "optional" || mode === "required"),
            `Invalid operations for ${name}`);
        return {...file, project: `.agents/config/${name}`, local: `.agents/config/${stem}.local.json`};
    });
    const hasRequired = resolved.some(file => Object.values(file.operations).includes("required"));
    check(hasRequired === (ownConfig === "required"), "Operations disagree with ownConfig");
    return resolved;
}

function readOwner(root, owner) {
    check(typeof owner === "string" && (owner === "_shared" || skillName.test(owner)), "Invalid owner");
    const filename = resource(root, owner, "consumer.json", true);
    let data;
    const source = readFileSync(filename, "utf8");
    try { data = JSON.parse(source); }
    catch { throw new Error("Invalid JSON in consumer.json"); }
    check(Number.isSafeInteger(data?.version) && data.version > 0, "Invalid version");
    if (data.version !== 1) {
        throw Object.assign(new Error(`Unsupported version: ${data.version}`), {code: "REQUIREMENTS_UNKNOWN"});
    }
    fields(data, "consumer.json", ["version", "ownConfig", "files", "validator", "shared", "dependencies"]);
    const {ownConfig, files = [], validator, shared = {}, dependencies = {}} = data;
    check(["none", "optional", "required"].includes(ownConfig), "Invalid ownConfig");
    check(Array.isArray(files) && (ownConfig === "none") === (files.length === 0), "Files disagree with ownConfig");
    byOperation(shared, identifier, "shared");
    fields(dependencies, "dependencies", ["required", "conditional"]);
    const {required = [], conditional = {}} = dependencies;
    names(required, skillName, "required");
    byOperation(conditional, skillName, "conditional");
    if (validator !== undefined || files.length || Object.keys(conditional).length) {
        check(validator !== undefined, "Missing validator");
        resource(root, owner, validator);
    }

    const resolved = resolveFiles(root, owner, files, ownConfig);
    if (owner === "_shared") {
        check(resolved.length === 1 && resolved[0].name === "_shared.json" && !Object.keys(shared).length,
            "Expected one _shared.json without shared references");
    }
    return {owner, version: 1, ownConfig, files: resolved, validator, shared, dependencies: {required, conditional}};
}

/** Inspect installation metadata only. A successful result does not certify runtime readiness. */
export function discoverConsumerConfig(skill, root = skillsRoot) {
    let owner = skill;
    try {
        const result = readOwner(root, owner);
        if (Object.keys(result.shared).length) {
            owner = "_shared";
            result.sharedConfig = readOwner(root, owner);
        }
        return result;
    } catch (error) {
        const code = error.code === "REQUIREMENTS_UNKNOWN" ? error.code : "DELIVERY_ERROR";
        throw Object.assign(new Error(`${owner}: ${error.message}`), {owner, code});
    }
}

class ConfigError extends Error {
    constructor(code, file, field, fix) {
        super(fix);
        this.diagnostic = {code, file, field, fix};
    }
}

function fail(code, file, field, fix) {
    throw new ConfigError(code, file, field, fix);
}

function checkPrivateFile(filename) {
    const directory = path.dirname(filename);
    if (!findRepositoryRoot(directory)) { return; }
    // A caller may itself be running in another worktree or with a temporary index.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (...args) => spawnSync("git", [...args, "--", path.basename(filename)], {
        cwd: directory, env, stdio: "ignore",
    }).status;
    if (git("--literal-pathspecs", "ls-files", "--error-unmatch") !== 1 || git("check-ignore", "-q") !== 0) {
        fail("UNSAFE_LOCAL", filename, "$", "Verify Git access, untrack the local file and add it to .gitignore.");
    }
}

export function readConfigText(filename, explicit = false, base = path.parse(filename).root) {
    try {
        let current = base;
        for (const part of filename.slice(current.length).split(path.sep)) {
            current = path.join(current, part);
            const stat = lstatSync(current, {throwIfNoEntry: false});
            if (!stat && !explicit) { return undefined; }
            if (!stat || (current === filename ? !stat.isFile() : !stat.isDirectory())) {
                fail("INVALID_PATH", filename, "$", "Use an existing regular file without symbolic links.");
            }
        }
        if (filename.endsWith(".local.json")) { checkPrivateFile(filename); }
        return readFileSync(filename, "utf8");
    } catch (error) {
        if (error instanceof ConfigError) { throw error; }
        fail("READ_ERROR", filename, "$", "Check the file path and read permissions.");
    }
}

function checkValue(rule, value, file, key) {
    let valid = false;
    try { valid = rule.accept(value) === true; }
    catch { /* Owner errors may contain private input. */ }
    if (!valid) { fail("INVALID_VALUE", file, key, "Use a value accepted by the owner validator."); }
}

// Only section names are traversed. Once a field is reached, its entire value is atomic.
export function flatten(data, rules, file, prefix = "", result = {}) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        fail("INVALID_SECTION", file, prefix || "$", "Use a JSON object for this section.");
    }
    for (const [part, value] of Object.entries(data)) {
        const key = prefix ? `${prefix}.${part}` : part;
        if (!part.includes(".") && Object.hasOwn(rules, key)) {
            checkValue(rules[key], value, file, key);
            result[key] = value;
        } else if (!part.includes(".") && Object.keys(rules).some(name => name.startsWith(`${key}.`))) {
            flatten(value, rules, file, key, result);
        } else {
            // Do not echo arbitrary JSON keys.
            fail("UNKNOWN_FIELD", file, prefix || "$", "Remove undeclared keys from this section.");
        }
    }
    return result;
}

// Rebuild the domain object from validated setting names, leaving atomic maps intact.
export function expandSettings(values) {
    const result = {};
    for (const [key, value] of Object.entries(values)) {
        const parts = key.split(".");
        const leaf = parts.pop();
        let section = result;
        for (const part of parts) {
            if (!Object.hasOwn(section, part)) { section[part] = {}; }
            section = section[part];
        }
        section[leaf] = value;
    }
    return result;
}

// Callers supply a discovered owner and one of its declared files.
export async function prepareConsumerFile(root, owner, spec, operation) {
    const validator = resource(root, owner.owner, owner.validator);
    const module = await import(pathToFileURL(validator).href);
    const model = module.settings(spec.name, operation);
    fields(model.fields, "settings");
    for (const rule of Object.values(model.fields)) {
        check(typeof rule.accept === "function", "Missing field validator");
    }
    return {model, spec, operation};
}

export function readConsumerLayers({model, spec, operation}, project, filePath) {
    const explicit = filePath !== undefined;
    const filename = path.resolve(project, explicit ? filePath : spec.project);
    const paths = explicit ? [filename] : [path.resolve(project, spec.local), filename];
    const layers = [];
    // Restricted runtimes may only inspect descendants of the resolved project.
    const base = !explicit && path.isAbsolute(project) && realpathSync(project) === project ? project : undefined;
    for (const source of paths) {
        const text = readConfigText(source, explicit, base);
        if (text === undefined) { continue; }
        let data;
        try { data = JSON.parse(text); }
        catch { fail("INVALID_JSON", source, "$", "Correct the JSON syntax."); }
        layers.push({file: source, values: data});
    }
    for (const layer of layers) {
        const data = model.parseLayer ? model.parseLayer(layer.values, layers) : layer.values;
        layer.values = flatten(data, model.fields, layer.file);
    }
    // Domain owners can group dynamic names (e.g. QA sections) inside a field.
    if (layers.length === 2 && model.overlay) {
        const [local, team] = layers;
        const combined = model.overlay(team.values, local.values);
        local.values = Object.fromEntries(Object.keys(local.values).map(key => [key, combined[key]]));
    }
    return {
        layers,
        resolve(keys, args = {}) {
            if (!layers.length && spec.operations[operation] === "required") {
                fail("MISSING_FILE", filename, "$", "Provide a project or private configuration for this operation.");
            }
            return resolveValues(model, layers, keys, args, filename);
        },
    };
}

// Synchronous entry point for domain loaders. Keep input order for matrix hashes.
export function readDomainConfig(skill, model, directory, filePath) {
    const [spec] = discoverConsumerConfig(skill).files;
    try {
        const input = readConsumerLayers({model, spec, operation: "run"}, directory, filePath);
        const keys = [...new Set(input.layers.toReversed().flatMap(layer => Object.keys(layer.values)))];
        return input.resolve(keys).values;
    } catch (error) {
        if (!error.diagnostic) { throw error; }
        const {code, file, field, fix} = error.diagnostic;
        throw new Error(`${skill}: ${code} (${file}, ${field}). ${fix}`);
    }
}

function resolveValues(model, layers, keys, args, file) {
    const scope = Object.keys(model.fields);
    const values = {};
    const sources = {};
    for (const key of Object.keys(args)) {
        if (!scope.includes(key) || model.fields[key].argument !== true) {
            fail("INVALID_ARGUMENT", file, "$", "Pass only requested, supported arguments.");
        }
        checkValue(model.fields[key], args[key], file, key);
    }
    for (const key of scope) {
        const rule = model.fields[key];
        const layer = layers.find(entry => Object.hasOwn(entry.values, key));
        if (Object.hasOwn(args, key)) {
            values[key] = args[key];
            sources[key] = "argument";
        } else if (layer) {
            values[key] = layer.values[key];
            sources[key] = layer.file;
        } else if (Object.hasOwn(rule, "default")) {
            checkValue(rule, rule.default, file, key);
            values[key] = rule.default;
            sources[key] = "default";
        } else if (rule.required) {
            fail("MISSING_FIELD", file, key, "Supply the required field in an input layer.");
        }
    }
    if (model.validate) {
        let issue;
        try { issue = model.validate(values, keys); }
        catch { issue = "$"; }
        if (issue !== undefined) {
            const field = scope.includes(issue) ? issue : "$";
            const source = sources[field];
            fail("INVALID_COMBINATION", source && path.isAbsolute(source) ? source : file, field,
                "Check the owner's field dependencies.");
        }
    }
    const select = data => Object.fromEntries(keys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
    return {values: select(values), sources: select(sources)};
}

function projectDirectory(directory, file) {
    try {
        const project = realpathSync(directory ?? resolveRepositoryRoot());
        if (statSync(project).isDirectory()) { return project; }
    } catch { /* Do not expose filesystem diagnostics. */ }
    fail("INVALID_DIRECTORY", file, "$", "Select an existing project directory.");
}

/** Read one of the skill's own files. Shared settings come from shared-settings.mjs. */
export async function readConsumerConfig(request, root = skillsRoot) {
    let procedure = "$";
    let filename = "consumer.json";
    try {
        const {skill, operation, keys, directory, file = `${skill}.json`, filePath, args = {}} = request;
        check(typeof skill === "string" && skillName.test(skill) && typeof operation === "string"
            && identifier.test(operation), "Invalid procedure");
        procedure = `${skill}.${operation}`;
        names(keys, identifier, "keys");
        check(keys.length && args && typeof args === "object" && !Array.isArray(args), "Invalid request");
        filename = `${skill}/consumer.json`;
        const declaration = readOwner(root, skill);
        const spec = declaration.files.find(item => item.name === file);
        if (!spec || !Object.hasOwn(spec.operations, operation)) {
            fail("UNDECLARED_FILE", filename, "$", "Select a file declared for this operation.");
        }
        const prepared = await prepareConsumerFile(root, declaration, spec, operation);
        if (keys.some(key => !Object.hasOwn(prepared.model.fields, key))) {
            fail("UNDECLARED_FIELD", file, "$", "Select fields from the owner model.");
        }
        const project = projectDirectory(directory, file);
        return readConsumerLayers(prepared, project, filePath).resolve(keys, args);
    } catch (error) {
        const diagnostic = error instanceof ConfigError ? error.diagnostic : {
            code: "INVALID_REQUEST", file: filename, field: "$", fix: "Check the request, directory and installed owner model.",
        };
        throw Object.assign(new Error(`${procedure}: ${diagnostic.code} (${diagnostic.file}, ${diagnostic.field}). ${diagnostic.fix}`),
            {procedure, ...diagnostic});
    }
}

if (isMainModule(import.meta.url)) {
    try {
        const request = JSON.parse(readFileSync(0, "utf8"));
        const result = await readConsumerConfig(request);
        console.log(JSON.stringify(result));
    } catch (error) {
        const diagnostic = error.procedure ? error : {
            code: "INVALID_REQUEST", procedure: "$", file: "stdin", field: "$", fix: "Pass one JSON request on stdin.",
        };
        console.error(JSON.stringify(diagnostic));
        process.exitCode = 2;
    }
}
