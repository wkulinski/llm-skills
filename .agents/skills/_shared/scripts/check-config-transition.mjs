import {readFileSync, readdirSync, realpathSync} from "node:fs";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {discoverConsumerConfig, flatten, prepareConsumerFile, readConfigText, readConsumerLayers} from "./consumer-config.mjs";
import {isMainModule} from "./is-main-module.mjs";
import {findRepositoryRoot} from "./repo-root.mjs";

const skillsRoot = path.resolve(import.meta.dirname, "../..");
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

class TransitionError extends Error {
    constructor(code, location, fix) {
        super(code);
        this.problem = {code, location, fix};
    }
}

function stop(code, location, fix) {
    throw new TransitionError(code, location, fix);
}

function uncertain(location) {
    stop("MANUAL_REVIEW", location, "Review the active environments and replace ambiguous expressions with verified literals.");
}

// Only literals whose meaning is unambiguous in the old Bash loader.
function literal(raw, location) {
    const match = /^(?:'([^']*)'|"([^"$`\\]*)"|([A-Za-z0-9_./:@%+,=-]*))(?:[ \t]+#.*)?$/u.exec(raw);
    if (!match) { uncertain(location); }
    return match[1] ?? match[2] ?? match[3];
}

function envEntries(project, filename, keys) {
    const result = new Map();
    const text = readConfigText(path.join(project, filename));
    for (const [index, raw] of (text ?? "").split("\n").entries()) {
        const location = `${filename}:${index + 1}`;
        if (/^\s*(?:#|$)/u.test(raw)) { continue; }
        const assignment = /^\s*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(raw);
        if (!assignment) { uncertain(location); }
        const [, key, value] = assignment;
        if (!keys.has(key) && key !== "APP_ENV") {
            // Ignore unrelated variables, but never skip a second statement or a continued line.
            if (!/^(?:'[^']*'|"[^"`$\\]*"|[^\s'";|&`$\\<>]*)(?:\s+#.*)?$/u.test(value)) {
                uncertain(location);
            }
            continue;
        }
        result.set(key, {value: literal(value, location), location, layer: filename.endsWith(".local") ? "local" : "project"});
    }
    return result;
}

function environments(project, names, keys) {
    if (!keys.size) { return []; }
    if (!Array.isArray(names) || !names.length || !names.every(name => typeof name === "string"
        && /^[a-zA-Z0-9_-]+$/u.test(name) && !["dist", "local", "sample", "example", "template"].includes(name))) {
        uncertain("environments");
    }
    const files = new Map();
    const load = name => {
        if (!files.has(name)) { files.set(name, envEntries(project, name, keys)); }
        return files.get(name);
    };
    const base = load(".env");
    const selected = base.get("APP_ENV");
    if (selected && (names.length !== 1 || names[0] !== (selected.value || "dev"))) { uncertain(selected.location); }
    const variants = names.map(name => {
        const order = [".env", ...(name === "test" ? [] : [".env.local"]), `.env.${name}`, `.env.${name}.local`];
        const layers = order.map(load);
        for (const entries of layers.slice(1)) {
            if (entries.has("APP_ENV")) { uncertain(entries.get("APP_ENV").location); }
        }
        return {name, layers};
    });
    for (const file of readdirSync(project)) {
        if (/^\.env\./u.test(file) && !files.has(file) && !/\.(?:dist|sample|example|template)$/u.test(file)
            && !(file === ".env.local" && names.length === 1 && names[0] === "test")) {
            uncertain("environments (unlisted .env variant)");
        }
    }
    return variants;
}

function docsEntry(project, key) {
    const lines = (readConfigText(path.join(project, "AGENTS.md")) ?? "").split(/\r?\n/u);
    let active = false;
    let seen = false;
    let entry;
    for (const [index, line] of lines.entries()) {
        const location = `AGENTS.md:${index + 1}`;
        if (/^\s*docs_map:/u.test(line)) {
            if (seen || line.trim() !== "docs_map:") { uncertain(location); }
            active = true;
            seen = true;
        } else if (active && /^\S/u.test(line)) {
            active = false;
        } else if (active && !/^\s*(?:#|$)/u.test(line)) {
            const match = /^\s+([A-Za-z0-9_]+):\s+(.+)$/u.exec(line);
            if (!match) { uncertain(location); }
            if (match[1] !== key) { continue; }
            if (entry) { uncertain(location); }
            const value = match[2].trim();
            if (!/^(?:[\w./*-]+|"[^"\\$]+"|'[^']+')$/u.test(value)) { uncertain(location); }
            entry = {value: value.replace(/^['"]|['"]$/gu, ""), location};
        }
    }
    return entry;
}

function legacyEntry(project, source) {
    if (source.startsWith("docs:")) { return docsEntry(project, source.slice(5)); }
    const [filename, field] = source.slice(5).split("#");
    const text = readConfigText(path.join(project, filename));
    if (text === undefined) { return; }
    let value;
    try { value = JSON.parse(text); }
    catch { stop("INVALID_JSON", filename, "Correct the legacy JSON syntax."); }
    if (field) {
        for (const part of field.split(".")) {
            if (!record(value)) { uncertain(filename); }
            if (!Object.hasOwn(value, part)) { return; }
            value = value[part];
        }
    }
    return {value, location: source};
}

function validSource(source) {
    if (/^(?:env|docs):[A-Z][A-Z0-9_]*$/u.test(source)) { return true; }
    return /^file:[\w./-]+\.json(?:#[\w.-]+)?$/u.test(source)
        && !source.slice(5).split("/").some(part => ["", ".", ".."].includes(part));
}

function mappingsFor(root, owner, inventory) {
    const location = `${owner}/consumer-transition.json`;
    const text = readConfigText(path.join(root, location));
    let mappings = {};
    if (text !== undefined) {
        let data;
        try { data = JSON.parse(text); }
        catch { stop("INVALID_JSON", location, "Correct the mapping JSON syntax."); }
        if (data?.version !== 1 || !record(data.mappings) || !Object.keys(data.mappings).length) {
            stop("INVALID_MAPPING", location, "Provide version 1 and a nonempty mappings object.");
        }
        mappings = data.mappings;
    }
    for (const source of [...Object.keys(inventory), ...Object.keys(mappings)]) {
        if (!validSource(source)) { stop("INVALID_MAPPING", location, "Check the legacy source identifier."); }
        if (!Object.hasOwn(mappings, source)) {
            stop("MISSING_MAPPING", `${location} / ${source}`, "Obtain the owner's mapping for the inventoried setting.");
        }
    }
    return mappings;
}

function equivalent(entry, value, matches) {
    try { return matches(entry.value, value) === true; }
    catch { uncertain(entry.location); }
}

function compare(entry, target, key, values, matches) {
    const location = `${entry.location} -> ${target}#${key}`;
    if (!values || !Object.hasOwn(values, key)) {
        stop("MISSING_TARGET", location, "Supply the setting in its corresponding layer.");
    }
    if (!equivalent(entry, values[key], matches)) {
        stop("VALUE_CONFLICT", location, "Reconcile the two settings before switching.");
    }
}

function groupedCase(name, layers, group, inventory, convert) {
    const values = {project: {}, local: {}, effective: {}};
    const last = {};
    for (const layer of layers) {
        for (const id of group) {
            const key = id.slice(4);
            const entry = layer.get(key);
            if (!entry) { continue; }
            for (const scope of [entry.layer, "effective"]) {
                values[scope][key] = entry.value;
                last[scope] = entry;
            }
        }
    }
    for (const id of group) {
        if (Object.hasOwn(inventory, id) && !Object.hasOwn(values.effective, id.slice(4))) { uncertain(name); }
    }
    values.local = {...values.project, ...values.local};
    const result = layer => last[layer] && {...last[layer], value: convert(values[layer])};
    return {name, entries: [result("project"), result("local")].filter(Boolean), effective: result("effective")};
}

function compareFile(entry, prepared, input, project) {
    const {spec, model} = prepared;
    const destination = spec[entry.layer];
    const layer = input.layers.find(item => item.file === path.join(project, destination));
    if (!layer) { stop("MISSING_TARGET", destination, "Copy the legacy file to its assigned layer."); }
    const original = flatten(entry.value, model.fields, entry.location);
    const effective = input.resolve(Object.keys(model.fields)).values;
    const team = input.layers.find(item => item.file === path.join(project, spec.project));
    for (const [key, value] of Object.entries(original)) {
        const field = {...entry, value};
        if (entry.layer === "local" && team && isDeepStrictEqual(team.values[key], value)) {
            stop("PRIVATE_IN_PROJECT", spec.project + "#" + key, "Keep private settings in the local file.");
        }
        compare(field, destination, key, layer.values, isDeepStrictEqual);
        compare(field, spec.name, key, effective, isDeepStrictEqual);
    }
    for (const key of Object.keys(effective)) {
        if (!Object.hasOwn(original, key) && !model.fields[key].separateLegacySource) {
            stop("VALUE_CONFLICT", spec.name + "#" + key, "Review settings absent from the legacy file.");
        }
    }
}

async function checkOwner(root, project, owner, inventory, names) {
    const declaration = discoverConsumerConfig(owner, root);
    const mappings = mappingsFor(root, owner, inventory);
    const keys = new Set(Object.keys(mappings).filter(key => key.startsWith("env:")).map(key => key.slice(4)));
    const variants = environments(project, names, keys);
    const checkedGroups = new Set();
    for (const [source, target] of Object.entries(mappings)) {
        const spec = declaration.files.find(file => file.name === target?.file);
        const invalid = () => stop("INVALID_TARGET", `${owner}/consumer-transition.json / ${source}`,
            "Check the file, operation and field against consumer.json and its validator.");
        if (!spec || typeof target.operation !== "string" || !Object.hasOwn(spec.operations, target.operation)) { invalid(); }
        const prepared = await prepareConsumerFile(root, declaration, spec, target.operation);
        const {key} = target;
        const wholeFile = key === "*" && source.startsWith("file:") && !source.includes("#");
        if (!wholeFile && (typeof key !== "string" || !Object.hasOwn(prepared.model.fields, key))) { invalid(); }
        const {matchesLegacy: matches = isDeepStrictEqual, groupLegacyEnv, containsPrivate, omitEmptyLegacy} = prepared.model.fields[key] ?? {};
        let cases;
        if (source.startsWith("env:")) {
            // Several old variables can now form one atomic setting. Compare the
            // team, private (including inherited fields) and effective values.
            const group = Object.keys(mappings).filter(id => id.startsWith("env:")
                && isDeepStrictEqual(mappings[id], target));
            if (groupLegacyEnv) {
                if (checkedGroups.has(group[0])) { continue; }
                checkedGroups.add(group[0]);
            }
            cases = variants.map(({name, layers}) => {
                if (!groupLegacyEnv) {
                    const entries = layers.map(layer => layer.get(source.slice(4))).filter(Boolean);
                    const winners = new Map(entries.map(entry => [entry.layer, entry]));
                    return {name, entries: [...winners.values()], effective: entries.at(-1)};
                }
                return groupedCase(name, layers, group, inventory, groupLegacyEnv);
            });
        } else {
            const entry = legacyEntry(project, source);
            if (entry) {
                entry.layer = inventory[source];
                if (!["project", "local"].includes(entry.layer)) {
                    stop("OWNERSHIP_REQUIRED", source, "Assign project or local ownership before copying this setting.");
                }
            }
            cases = [{entries: entry ? [entry] : [], effective: entry}];
        }
        if (!cases.some(item => item.effective) && !Object.hasOwn(inventory, source)) { continue; }
        if (cases.some(item => item.entries.some(entry => entry.layer === "local")) && !findRepositoryRoot(project)) {
            stop("UNSAFE_LOCAL", spec.local, "Check the private destination in its Git worktree.");
        }
        const input = readConsumerLayers(prepared, project);
        for (const {name, entries, effective} of cases) {
            if (!effective) { uncertain(`${name ?? owner} / ${source}`); }
            if (wholeFile) {
                compareFile(effective, prepared, input, project);
                continue;
            }
            if (omitEmptyLegacy && effective.value === "") {
                if (Object.hasOwn(input.resolve([key]).values, key)) {
                    stop("VALUE_CONFLICT", spec.name + "#" + key, "Omit the setting for an empty legacy value.");
                }
                continue;
            }
            if (entries.length === 1 && effective.layer === "local") {
                const team = input.layers.find(item => item.file === path.join(project, spec.project));
                if (team && Object.hasOwn(team.values, key) && equivalent(effective, team.values[key], containsPrivate ?? matches)) {
                    stop("PRIVATE_IN_PROJECT", `${effective.location} -> ${spec.project}#${key}`,
                        "Keep private settings only in the ignored, untracked local file.");
                }
            }
            for (const entry of entries) {
                if (omitEmptyLegacy && entry.value === "") { continue; }
                const filename = path.join(project, spec[entry.layer]);
                const layer = input.layers.find(item => item.file === filename);
                compare(entry, spec[entry.layer], key, layer?.values, matches);
            }
            const result = input.resolve([key]);
            compare(effective, result.sources[key] ?? spec.project, key, result.values, matches);
        }
    }
}

export async function checkConfigTransition(request, project = process.cwd(), root = skillsRoot) {
    let owner = "inventory";
    try {
        if (!record(request?.owners) || !Object.keys(request.owners).length) {
            stop("INVALID_INVENTORY", owner, "List the owners and settings being migrated.");
        }
        for (const [name, inventory] of Object.entries(request.owners)) {
            if (!/^(?:_shared|[a-z0-9]+(?:-[a-z0-9]+)*)$/u.test(name) || !record(inventory)) {
                stop("INVALID_INVENTORY", "owners", "Check the owner name and its source list.");
            }
            owner = name;
            await checkOwner(root, realpathSync(project), owner, inventory, request.environments);
        }
        return {status: "READY"};
    } catch (error) {
        const diagnostic = error instanceof TransitionError ? error.problem : error.diagnostic;
        if (diagnostic) { return {status: "BLOCKED", owner, ...diagnostic}; }
        return {status: "BLOCKED", owner, code: "DELIVERY_ERROR", location: "consumer.json",
            fix: "Check the selected directory, declaration, owner validator and resources."};
    }
}

if (isMainModule(import.meta.url)) {
    let request;
    try { request = JSON.parse(readFileSync(0, "utf8")); }
    catch { /* Report a malformed inventory without printing its contents. */ }
    const result = await checkConfigTransition(request);
    console.log(JSON.stringify(result));
    if (result.status !== "READY") { process.exitCode = 2; }
}
