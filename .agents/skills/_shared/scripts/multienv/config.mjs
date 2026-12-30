import {execFileSync} from "node:child_process";
import {lstatSync, realpathSync, readFileSync, mkdirSync, writeFileSync} from "node:fs";
import path from "node:path";
import {readDomainConfig} from "../consumer-config.mjs";
import {createHooks, loadProjectHooks} from "./hooks.mjs";
import {projectVersion2} from "./config-v2.mjs";
import {dependencyWriterProtocol, installerCommands} from "./installers.mjs";

// Only objects produced here may enter the engine. JSON data is immutable after validation.
const normalized = new WeakSet();
const selectedAdapter = Symbol("validated adapter checkout");
export const INDEX_STORAGE_VERSION = 2;
const optional = schema => ({optional: schema});
const array = item => ({array: item});
const record = item => ({record: item});
const choice = (...values) => ({choice: values});
const kinds = item => ({dev: item, test: item});
const credentials = {role: "string", database: "string", passwordEnvironment: "environment"};
const evidence = {
    inputs: array({path: "path", include: optional(array("string")), discover: optional(choice("yarn"))}),
    readyFiles: array("path"), sharedDirectories: array("path"), allowedSymlinkTargets: array("path"),
    environmentPrefixes: array("environment"), ownershipDirectories: array("path"),
    wrappers: array({path: "path", marker: "string", protocol: optional(choice(dependencyWriterProtocol))}),
    installer: optional(choice("composer", "yarn")),
    qualificationHook: optional("identifier"), readinessHook: optional("identifier"),
};
const operation = choice("prepareWorkspace", "prepareFiles", "environmentFiles", "ensureImage", "initializeCaches", "devDependencies", "testDependencies", "migrateDatabase", "prepareDatabase", "templateSeed");
const schema = {
    version: choice(1),
    git: {baseRef: "string", branchPrefix: "string", branchName: "string"},
    worktreesDirectory: "path", namespace: "name", marker: "path", labelPrefix: "string",
    attemptEnvironment: "environment", maxIssue: "positive",
    names: {envAlias: "string", projectBase: "string", projectName: "string", templateVolumeName: "string", localAddress: optional("string"), tailnetAddress: optional("string")},
    ports: {base: "nonnegative", issueStep: "positive", offsets: record("nonnegative"), dev: array("identifier"), test: array("identifier")},
    features: {dev: "boolean", test: "boolean", templates: "boolean", edge: "boolean", cmm: "boolean", serena: "boolean", phpactor: "boolean", github: optional("boolean"), plans: "boolean"},
    stack: {
        composeFiles: kinds({local: array("path"), ci: array("path"), edge: array("path")}),
        environmentFiles: kinds(array("path")), unsetEnvironment: array("environment"), profiles: kinds(array("name")),
        imageTag: kinds(optional("string")), imageInputs: kinds(array("path")), readiness: kinds(optional("string")),
        services: kinds(optional({database: "name", application: "name", web: "name"})),
        volumes: kinds(array("name")), optionalVolumes: kinds(array("name")), sharedVolumes: array("name"), sharedNetworks: array("name"),
        imageEnvironment: kinds("environment"),
    },
    workspace: {
        copy: array("path"), copyIfMissing: array("path"), links: array({source: "path", target: "path"}),
        environmentFiles: array({path: "path", template: "string"}), generatedDirectories: array("path"),
    },
    evidenceDefaults: optional(Object.fromEntries(Object.entries(evidence).map(([name, rule]) => [name, optional(rule)]))),
    commands: array({id: "identifier", operation: optional(operation), operations: optional(array(operation)),
        mode: choice("service", "host", "hook"), kind: optional(choice("dev", "test")), when: optional(choice("cold")),
        service: optional("name"), action: optional(choice("exec", "run")), user: optional("string"), env: optional(record("text")),
        args: optional(array("text")), hook: optional("identifier"), completion: optional("string"), resume: optional("string"), evidence: optional(evidence)}),
    database: optional({driver: choice("postgresql"), kinds: kinds(optional({volumeKey: "name", mountPath: optional("absolute"), application: {...credentials, host: "string", port: "port"}, template: optional({...credentials, role: optional("string"), database: optional("string")})}))}),
    templates: optional({projectName: "string", imageTag: "string", kinds: kinds(optional({composeFile: "path", seedComposeFile: optional("path"), migrationPaths: array("pattern"), seedPaths: array({path: "path", optional: optional("boolean")})}))}),
    edge: optional({composeFile: "path", projectName: "name", service: "name", stateVolume: "name", network: "name", configDirectory: "path", configEnvironment: "environment", webAlias: "string", webPort: "port"}),
    hooks: optional({module: "path"}), launcherName: optional("string"), migrationPaths: array("pattern"),
};

const partial = definition => Object.fromEntries(Object.entries(definition).map(([name, rule]) => [name, optional(rule)]));
const image = {tag: optional("string"), inputs: optional(array("path")), environment: optional("environment")};
const services = {database: optional("name"), application: optional("name"), web: optional("name")};
const stackKind = {
    enabled: optional("boolean"), composeFiles: optional({local: array("path"), worktree: optional(array("path")), ci: optional(array("path")), edge: optional(array("path"))}),
    environmentFiles: optional(array("path")), profiles: optional(array("name")), services: optional(services),
    image: optional(image), readiness: optional("string"),
    variants: optional(record({composeFiles: array("path"), profiles: optional(array("name"))})),
};
const schemaV2 = {
    ...schema, version: choice(2),
    installers: optional(partial(Object.fromEntries(["composer", "yarn"].map(name => [name,
        {service: "name", user: optional("string"), args: array("text"), extraInputs: optional(array("path"))}])))),
    writers: optional(array("path")),
    integrations: optional(array(choice("cmm", "serena", "phpactor", "plans"))),
    names: optional(partial(schema.names)),
    ports: optional({base: "nonnegative", issueStep: "positive", bindings: record({offset: "nonnegative", kinds: array(choice("dev", "test"))})}),
    stack: optional({services: optional(services), image: optional(image), unsetEnvironment: optional(array("environment")),
        kinds: optional(kinds(optional(stackKind)))}),
    workspace: optional({...partial(schema.workspace), links: optional(array({oneOf: ["path", {source: "path", target: "path"}]}))}),
    database: optional({expectedEnvironmentFiles: kinds(optional("path")), fields: {host: "environment", port: "environment", role: "environment", database: "environment"},
        passwordEnvironment: "environment", templatePasswordEnvironment: optional("environment"),
        kinds: optional(kinds(optional({volumeKey: optional("name"), mountPath: optional("absolute")})))}),
    migrationDirectories: optional(array("path")),
    templates: optional({projectName: optional("string"), imageTag: optional("string"), enabled: optional("boolean"),
        seedInputs: optional({common: optional(array({oneOf: ["path", {path: "path", optional: optional("boolean")}]})),
            ...kinds(optional(array({oneOf: ["path", {path: "path", optional: optional("boolean")}]})))}),
        kinds: optional(kinds(optional({imageComposeFile: optional("path"),
            seedComposeFile: optional({oneOf: ["path", {source: choice("adapter"), path: "path"}],
                message: 'Expected a relative path or {source: "adapter", path: relative path}.'})})))}),
    edge: optional({...partial(schema.edge.optional), enabled: optional("boolean")}),
};
// Derived v1 fields are not legal choices in the v2 public declaration.
delete schemaV2.features;
delete schemaV2.launcherName;
for (const name of ["git", "worktreesDirectory", "marker", "labelPrefix", "attemptEnvironment", "maxIssue", "commands", "migrationPaths"]) {
    schemaV2[name] = name === "git" ? {baseRef: "string", branchPrefix: optional("string"), branchName: optional("string")} : optional(schemaV2[name]);
}
delete schemaV2.migrationPaths;

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
// Merge only declared defaults. Explicit invalid values and unknown fields still reach the schema.
function withDefaults(value, defaults) {
    if (value === undefined) { return defaults; }
    if (!object(value) || !object(defaults)) { return value; }
    return {...defaults, ...Object.fromEntries(Object.entries(value).map(([key, entry]) =>
        [key, Object.hasOwn(defaults, key) ? withDefaults(entry, defaults[key]) : entry]))};
}

function projectDefaults(input) {
    const namespace = typeof input?.namespace === "string" ? input.namespace : "";
    const stacks = {local: [], ci: [], edge: []};
    return withDefaults(input, {
        git: {branchPrefix: "issue/", branchName: "issue/{issue}-{slug}"},
        worktreesDirectory: ".worktree", maxIssue: Number.MAX_SAFE_INTEGER,
        labelPrefix: `com.${namespace}.`, marker: `.${namespace}-env`,
        attemptEnvironment: `MULTIENV_${namespace.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}_ATTEMPT`,
        names: {envAlias: "i{issue}", projectBase: `${namespace}-{alias}`, projectName: "{projectBase}-{kind}",
            templateVolumeName: `${namespace}-tpl-{kind}-{key}`},
        features: {dev: false, test: false, templates: false, edge: false, cmm: false, serena: false, phpactor: false, plans: false},
        ports: input?.ports === undefined ? {base: 0, issueStep: 1, offsets: {}, dev: [], test: []} : {dev: [], test: []},
        stack: {composeFiles: kinds(stacks), services: {}, volumes: kinds([]), optionalVolumes: kinds([]), environmentFiles: kinds([]),
            profiles: kinds([]), imageTag: {}, imageInputs: kinds([]), readiness: {}, imageEnvironment: {dev: "APP_IMAGE", test: "APP_IMAGE_TEST"},
            sharedVolumes: [], sharedNetworks: [], unsetEnvironment: []},
        workspace: {copy: [], copyIfMissing: [], links: [], environmentFiles: [], generatedDirectories: []},
        commands: [], migrationPaths: [],
    });
}
function commandDefaults(command, evidenceDefaults) {
    return object(evidenceDefaults) && object(command?.evidence)
        ? {...command, evidence: withDefaults(command.evidence, evidenceDefaults)}
        : command;
}
const safePath = value => !path.posix.isAbsolute(value) && !value.includes("\\") && !/[\x00-\x1f]/.test(value)
    && value.split("/").every(part => part && part !== "." && part !== "..");
const predicates = {
    string: value => typeof value === "string" && value.length > 0 && !value.includes("\0"),
    text: value => typeof value === "string" && !value.includes("\0"),
    boolean: value => typeof value === "boolean",
    positive: value => Number.isSafeInteger(value) && value > 0,
    nonnegative: value => Number.isSafeInteger(value) && value >= 0,
    port: value => Number.isInteger(value) && value >= 1 && value <= 65535,
    identifier: value => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(value),
    environment: value => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value),
    name: value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value),
    path: value => typeof value === "string" && safePath(value),
    absolute: value => typeof value === "string" && value.startsWith("/") && value !== "/" && safePath(value.slice(1)),
    pattern: value => { try { return typeof value === "string" && value.length > 0 && Boolean(new RegExp(value)); } catch { return false; } },
};
function inspect(value, definition, field, errors, layer = false) {
    if (layer && value === undefined) { return; }
    const fail = message => errors.push({path: field, message});
    if (definition.optional && Object.keys(definition).length === 1) { if (value !== undefined) { inspect(value, definition.optional, field, errors, layer); } return; }
    if (typeof definition === "string") { if (!predicates[definition](value)) { fail(`Expected ${definition}.`); } return; }
    if (definition.oneOf) {
        if (!definition.oneOf.some(rule => { const alternative = []; inspect(value, rule, field, alternative); return !alternative.length; })) { fail(definition.message ?? "Expected a path or a source/target link object."); }
        return;
    }
    if (definition.choice) { if (!definition.choice.includes(value)) { fail(`Expected ${definition.choice.join(" or ")}.`); } return; }
    if (definition.array) {
        if (!Array.isArray(value)) { fail("Expected array."); return; }
        if (layer && field === "$.commands") { // Resolve presets after inheritance.
            value.forEach((entry, index) => { if (!object(entry)) { errors.push({path: `${field}[${index}]`, message: "Expected object."}); } });
            return;
        }
        value.forEach((entry, index) => inspect(entry, definition.array, `${field}[${index}]`, errors)); return;
    }
    if (!object(value)) { fail("Expected object."); return; }
    for (const [key, entry] of Object.entries(value)) {
        if (key === "_comment") { if (typeof entry !== "string") { errors.push({path: `${field}._comment`, message: "Expected string."}); } continue; }
        if (definition.record) {
            if (!predicates.identifier(key) || ["__proto__", "constructor", "prototype"].includes(key)) { errors.push({path: `${field}.${key}`, message: "Invalid key."}); }
            inspect(entry, definition.record, `${field}.${key}`, errors);
        } else if (!Object.hasOwn(definition, key)) { errors.push({path: `${field}.${key}`, message: "Unknown field."}); }
    }
    if (!definition.record) { for (const [key, entry] of Object.entries(definition)) { inspect(value[key], entry, `${field}.${key}`, errors, layer); } }
}
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function variables(template) { return [...template.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]); }
function checkTemplate(value, field, allowed, required, errors) {
    const tokens = variables(value);
    if (/[{}]/.test(value.replace(/\{[^{}]+\}/g, "")) || tokens.some(token => !allowed.includes(token))) {
        errors.push({path: field, message: `Allowed template variables: ${allowed.join(", ")}.`});
    }
    for (const token of required) {
        if (tokens.filter(item => item === token).length !== 1) { errors.push({path: field, message: `Expected exactly one {${token}}.`}); }
    }
}
// Numeric identifiers must be bounded by literals that cannot absorb another digit.
function issuePattern(template, field, errors, slug = false) {
    const parts = template.split("{issue}");
    if (parts.length !== 2 || /[0-9}]$/.test(parts[0]) || /^[0-9{]/.test(parts[1])) {
        errors.push({path: field, message: "The issue variable must have unambiguous literal boundaries."});
    }
    if (!slug && /[{}\/\\]/.test(parts.join(""))) { errors.push({path: field, message: "Alias must be one directory name containing only {issue}."}); }
    return new RegExp(`^${template.split(/(\{issue\}|\{slug\})/).map(part => part === "{issue}" ? "([1-9]\\d*)" : part === "{slug}" ? "[a-z0-9]+(?:-[a-z0-9]+)*" : escapeRegExp(part)).join("")}$`);
}
function semanticErrors(data, errors, maxIssueDeclared) {
    const add = (field, message) => errors.push({path: field, message});
    checkTemplate(data.git.branchName, "$.git.branchName", ["issue", "slug"], ["issue", "slug"], errors);
    if (!data.git.branchName.startsWith(`${data.git.branchPrefix}{issue}`) || /[{}]/.test(data.git.branchPrefix)) { add("$.git.branchPrefix", "Must be the literal prefix immediately before {issue} in branchName."); }
    if (!data.git.baseRef.startsWith("origin/")) { add("$.git.baseRef", "Expected an origin tracking ref."); }
    if (/[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\/\/|(?:^|\/)\.|\.lock(?:\/|$)/.test(data.git.branchName) || data.git.branchName.endsWith("/") || data.git.branchName.endsWith(".")) { add("$.git.branchName", "Invalid Git branch template."); }
    issuePattern(data.git.branchName, "$.git.branchName", errors, true);
    const allowed = {
        envAlias: [["issue"], ["issue"]], projectBase: [["issue", "alias"], []], projectName: [["issue", "alias", "projectBase", "kind"], ["kind"]],
        templateVolumeName: [["kind", "key"], ["kind", "key"]], localAddress: [["issue", "alias", ...Object.keys(data.ports.offsets).filter(name => name !== "_comment").map(name => `port.${name}`)], []],
        tailnetAddress: [["nodeName", "issue", "alias", ...Object.keys(data.ports.offsets).filter(name => name !== "_comment").map(name => `port.${name}`)], ["nodeName"]],
    };
    for (const [name, [tokens, required]] of Object.entries(allowed)) {
        if (data.names[name] !== undefined) { checkTemplate(data.names[name], `$.names.${name}`, tokens, required, errors); }
    }
    if ((data.features.dev || data.features.test) && !data.names.localAddress) { add("$.names.localAddress", "Enabled stack requires a local address."); }
    if (data.features.edge && !data.names.tailnetAddress) { add("$.names.tailnetAddress", "Enabled edge requires a tailnet address."); }
    issuePattern(data.names.envAlias, "$.names.envAlias", errors);
    if (!safePath(data.names.envAlias.replace("{issue}", "7"))) { add("$.names.envAlias", "Expected a safe directory alias."); }
    if (!variables(data.names.projectBase).some(name => ["issue", "alias"].includes(name))) { add("$.names.projectBase", "Project base must identify the issue."); }
    if (!variables(data.names.projectName).some(name => ["issue", "alias", "projectBase"].includes(name))) { add("$.names.projectName", "Project name must identify the issue."); }
    data.workspace.environmentFiles.forEach((file, index) => checkTemplate(file.template, `$.workspace.environmentFiles[${index}].template`,
        ["issue", "title", "alias", "projectBase", "edgeEnabled", "appImage", "appImageTest", "defaultUri", "runtimeMode", ...Object.keys(data.ports.offsets).filter(name => name !== "_comment").map(name => `port.${name}`)], [], errors));
    const samples = {issue: 7, alias: "i7", kind: "test", key: "a".repeat(64), commit: "b".repeat(40)};
    // Skip rendering after a template error; diagnostics must remain field-addressable.
    if (!errors.length) {
        samples.alias = renderTemplate(data.names.envAlias, {issue: 7});
        samples.projectBase = renderTemplate(data.names.projectBase, samples);
        for (const name of ["projectBase", "projectName", "templateVolumeName"]) {
            if (!/^[a-z0-9][a-z0-9_.-]*$/.test(renderTemplate(data.names[name], samples))) { add(`$.names.${name}`, "Expected a valid resource name."); }
        }
    }
    validateStacks(data, add, errors, maxIssueDeclared);
    data.workspace.environmentFiles.forEach((file, index) => {
        const keys = new Set();
        for (const line of file.template.split("\n")) {
            if (!line.trim() || line.trimStart().startsWith("#")) { continue; }
            const key = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
            if (!key || keys.has(key)) { add(`$.workspace.environmentFiles[${index}].template`, "Expected unique KEY=value declarations, comments or empty lines."); }
            keys.add(key);
        }
    });
    validateCommands(data, add);
}

function validateStacks(data, add, errors, maxIssueDeclared) {
    const offsets = Object.entries(data.ports.offsets).filter(([name]) => name !== "_comment");
    if (!offsets.length && (data.features.dev || data.features.test)) { add("$.ports.offsets", "At least one named port is required."); }

    for (const [name, offset] of offsets) {
        const field = `$.ports.offsets.${name}`, first = data.ports.base + data.ports.issueStep + offset;
        if (!Number.isSafeInteger(first) || first < 1 || first > 65535) { add(field, "Port for issue 1 is outside 1..65535."); }
        const last = data.ports.base + data.maxIssue * data.ports.issueStep + offset;
        if (maxIssueDeclared && (!Number.isSafeInteger(last) || last > 65535)) {
            add(field, `Port for maxIssue ${data.maxIssue} is outside 1..65535.`);
        }
        if (offsets.some(([other, value]) => other !== name && (offset - value) % data.ports.issueStep === 0
            && Math.abs(offset - value) / data.ports.issueStep < data.maxIssue)) { add(field, "Port collides with another named port or issue."); }
    }
    for (const kind of ["dev", "test"]) {
        const tag = data.stack.imageTag[kind], readiness = data.stack.readiness[kind];
        if (tag) {
            checkTemplate(tag, `$.stack.imageTag.${kind}`, ["kind", "hash"], [], errors);
            if (variables(tag).includes("hash") && !data.stack.imageInputs[kind].length) { add(`$.stack.imageInputs.${kind}`, "Image hash requires declared input paths."); }
        } else if (data.features[kind]) { add(`$.stack.imageTag.${kind}`, "Enabled stack requires an image tag."); }
        if (readiness) { checkTemplate(readiness, `$.stack.readiness.${kind}`, ["issue", "alias", ...offsets.map(([name]) => `port.${name}`)], [], errors); }
        else if (kind === "dev" && data.features.dev) { add("$.stack.readiness.dev", "DEV requires an HTTP readiness address."); }
        if (data.version === 1 && (data.features[kind] || data.templates?.kinds[kind]) && !data.stack.services[kind]) { add(`$.stack.services.${kind}`, "Missing service roles."); }
        if (data.version === 2 && data.features[kind]) {
            for (const role of kind === "dev" ? ["database", "application", "web"] : ["database", "application"]) {
                if (!data.stack.services[kind]?.[role]) { add(`$.stack.kinds.${kind}.services.${role}`, "Missing service role (declare it here or in stack.services)."); }
            }
        }
        const names = data.ports[kind];
        if (new Set(names).size !== names.length || names.some(name => !offsets.some(([key]) => key === name))) { add(`$.ports.${kind}`, "Duplicate or unknown named port."); }
        if (data.features[kind] && !names.length) { add(`$.ports.${kind}`, "Enabled environment requires ports."); }
        if (data.features[kind] && !data.stack.composeFiles[kind].local.length) { add(`$.stack.composeFiles.${kind}`, "Enabled environment requires local Compose files."); }
        const volumes = [...data.stack.volumes[kind], ...data.stack.optionalVolumes[kind]];
        if (new Set(volumes).size !== volumes.length) { add(`$.stack.volumes.${kind}`, "Private volume keys must be distinct across required and optional declarations."); }
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.$/.test(data.labelPrefix)) { add("$.labelPrefix", "Expected a label prefix ending with a dot."); }
    if (data.version === 1) { validateDatabaseBindings(data, add, errors); }
    else if (data.templates) {
        checkTemplate(data.templates.projectName, "$.templates.projectName", ["key", "kind", "commit"], ["key"], errors);
        checkTemplate(data.templates.imageTag, "$.templates.imageTag", ["commit", "kind"], ["commit", "kind"], errors);
        if (data.features.templates) { validateVersion2Templates(data, add); }
    }
    if (data.features.edge && !data.edge) { add("$.edge", "Enabled edge requires its separate stack configuration."); }
    if (data.edge?.webAlias) { checkTemplate(data.edge.webAlias, "$.edge.webAlias", ["issue", "alias"], [], errors); }
}

function validateVersion2Templates(data, add) {
    const kinds = ["dev", "test"].filter(kind => data.features[kind] || data.templates.kinds[kind]);
    if (!kinds.length) { add("$.templates.kinds", "At least one template kind is required."); }
    if (!data.database) { add("$.database", "Enabled templates require committed PostgreSQL expectations."); }
    else if (!data.database.templatePasswordEnvironment) { add("$.database.templatePasswordEnvironment", "Enabled templates require a template password environment name."); }
    for (const kind of kinds) {
        const declaration = data.templates.kinds[kind];
        if (!declaration) { add(`$.templates.kinds.${kind}`, "Enabled stack requires its template configuration."); }
        else if (!declaration.composeFile) { add(`$.templates.kinds.${kind}.imageComposeFile`, "Declare the template image source here or in stack.kinds CI Compose files."); }
        if (!data.database?.expectedEnvironmentFiles[kind]) { add(`$.database.expectedEnvironmentFiles.${kind}`, "Missing committed PostgreSQL expectations file."); }
        if (!data.stack.services[kind]?.database) { add(`$.stack.kinds.${kind}.services.database`, "Template requires a database service role (declare it here or in stack.services)."); }
    }
}

function validateDatabaseBindings(data, add, errors) {
    const runtime = data.features.dev || data.features.test || data.features.templates;
    if (runtime && !data.database) { add("$.database", "Database binding is required for enabled stacks or templates."); }
    if (data.database) {
        for (const kind of ["dev", "test"]) {
            const binding = data.database.kinds[kind];
            if (!binding) {
                if (data.features[kind] || data.templates?.kinds[kind]) { add(`$.database.kinds.${kind}`, "Missing PostgreSQL binding."); }
                continue;
            }
            if (data.templates?.kinds[kind] && !binding.template) { add(`$.database.kinds.${kind}.template`, "Missing template credentials."); }
            if (!data.stack.volumes[kind].includes(binding.volumeKey)) { add(`$.database.kinds.${kind}.volumeKey`, "Database volume must be declared in stack.volumes."); }
        }
    }
    if (data.features.templates && !data.templates) { add("$.templates", "Template build configuration is required."); }
    if (data.features.templates && data.templates) {
        const kinds = ["dev", "test"];
        for (const kind of kinds.filter(kind => data.features[kind])) {
            if (!data.templates.kinds[kind]) { add(`$.templates.kinds.${kind}`, "Enabled stack requires its template configuration."); }
        }
        if (!kinds.some(kind => data.templates.kinds[kind])) { add("$.templates.kinds", "At least one template kind is required."); }
    }
    if (data.templates) {
        checkTemplate(data.templates.projectName, "$.templates.projectName", ["key", "kind", "commit"], ["key"], errors);
        checkTemplate(data.templates.imageTag, "$.templates.imageTag", ["commit", "kind"], ["commit", "kind"], errors);
    }
}

function validateCommands(data, add) {
    const ids = new Map();
    data.commands.forEach((command, index) => {
        if (usesPreset(command)) { return; }
        const field = `$.commands[${index}]`;
        const operations = command.operations ?? [command.operation];
        if ((command.operation === undefined) === (command.operations === undefined) || !operations.length || new Set(operations).size !== operations.length) {
            add(`${field}.operations`, "Provide operation or a nonempty list of distinct operations.");
        }
        const previous = ids.get(command.id) ?? [];
        const dependencies = ["devDependencies", "testDependencies"];
        if (previous.length && !(command.evidence && operations.every(op => dependencies.includes(op))
            && previous.every(other => other.evidence && dependencies.includes(other.operation) && !operations.includes(other.operation)))) {
            add(`${field}.id`, "Duplicate step identifier.");
        }
        ids.set(command.id, [...previous, ...operations.map(operation => ({operation, evidence: command.evidence}))]);
        if (command.mode === "hook") {
            if (!command.hook) { add(`${field}.hook`, "Hook command requires an export name."); }
            if (!data.hooks?.module) { add(`${field}.hook`, "Hook command requires hooks.module."); }
            for (const key of ["args", "service", "action", "user"]) { if (command[key] !== undefined) { add(`${field}.${key}`, "Field is not valid for hook commands."); } }
        } else {
            if (!command.args?.length || !command.args[0]) { add(`${field}.args`, "Command requires a nonempty executable and arguments."); }
            if (command.hook) { add(`${field}.hook`, "Only hook commands may name a hook."); }
            if (command.mode === "service" && !command.service) { add(`${field}.service`, "Service command requires a service."); }
            if (command.mode === "host") {
                for (const key of ["service", "action", "user"]) { if (command[key] !== undefined) { add(`${field}.${key}`, "Field is not valid for host commands."); } }
            }
        }
        if (operations.includes("devDependencies") && command.kind === "test" || operations.includes("testDependencies") && command.kind === "dev") { add(`${field}.kind`, "Dependency operation conflicts with environment kind."); }
        if (command.when && operations.some(op => !["devDependencies", "testDependencies", "prepareDatabase", "templateSeed"].includes(op))) { add(`${field}.when`, "Cold condition requires a database or dependency operation."); }
        const outputs = command.evidence?.sharedDirectories ?? [];
        if (outputs.some((output, position) => outputs.some((other, otherPosition) =>
            position !== otherPosition && (output === other || output.startsWith(`${other}/`))))) {
            add(`${field}.evidence.sharedDirectories`, "Shared outputs must be distinct and cannot contain one another.");
        }
        if (command.evidence && !data.hooks?.module) {
            for (const name of ["qualificationHook", "readinessHook"]) {
                if (command.evidence[name]) { add(`${field}.evidence.${name}`, "Step hook requires hooks.module."); }
            }
        }
    });
}
function freeze(value) {
    if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
}
export function renderTemplate(template, values) {
    return template.replace(/\{([^{}]+)\}/g, (_, key) => {
        if (values[key] === undefined || values[key] === null) { throw new Error(`Missing template value: ${key}.`); }
        return String(values[key]);
    });
}
export function branchSlug(title) {
    const letters = {ą: "a", ć: "c", ę: "e", ł: "l", ń: "n", ó: "o", ś: "s", ź: "z", ż: "z"};
    const mapped = [...String(title ?? "").toLowerCase()].map(char => letters[char] ?? char).join("");
    return mapped.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 -]/g, "").replace(/[ -]+/g, "-").replace(/^-+|-+$/g, "") || "issue";
}
function namingPolicy(data) {
    const assertIssue = issue => {
        if (!/^[1-9]\d*$/.test(String(issue)) || !Number.isSafeInteger(Number(issue)) || Number(issue) > data.maxIssue) { throw new Error(`Issue must be an integer between 1 and ${data.maxIssue}.`); }
        return Number(issue);
    };
    const assertKind = kind => { if (!["dev", "test"].includes(kind)) { throw new Error("Environment kind must be dev or test."); } return kind; };
    const envAlias = issue => renderTemplate(data.names.envAlias, {issue: assertIssue(issue)});
    const projectBase = issue => renderTemplate(data.names.projectBase, {issue: assertIssue(issue), alias: envAlias(issue)});
    const projectName = (issue, kind) => renderTemplate(data.names.projectName, {issue: assertIssue(issue), alias: envAlias(issue), projectBase: projectBase(issue), kind: assertKind(kind)});
    // Expand aliases before matching. Repeated placeholders must refer to the same issue.
    const projectPatterns = ["dev", "test"].map(kind => {
        const alias = data.names.envAlias;
        const projectBase = renderTemplate(data.names.projectBase, {alias, issue: "{issue}"});
        const template = renderTemplate(data.names.projectName, {alias, projectBase, kind, issue: "{issue}"});
        const [prefix, ...suffix] = template.split("{issue}").map(escapeRegExp);
        return new RegExp(`^${prefix}(?<issue>[1-9]\\d{0,15})${suffix.join("\\k<issue>")}$`);
    });
    const isManagedProject = name => projectPatterns.some(pattern => {
        const match = pattern.exec(name);
        return match && Number(match.groups.issue) <= data.maxIssue;
    });
    const portFor = (issue, offset) => {
        const value = data.ports.base + assertIssue(issue) * data.ports.issueStep + offset;
        if (!Number.isSafeInteger(value) || value < 1 || value > 65535) { throw new Error(`Port ${value} for issue ${issue} is outside 1..65535.`); }
        return value;
    };
    const ports = issue => Object.fromEntries(Object.entries(data.ports.offsets).filter(([name]) => name !== "_comment").map(([name, offset]) => [name, portFor(issue, offset)]));
    const address = (template, issue, nodeName) => renderTemplate(template, {issue: assertIssue(issue), alias: envAlias(issue), nodeName,
        ...Object.fromEntries(Object.entries(ports(issue)).map(([name, value]) => [`port.${name}`, value]))});
    const branchPattern = issuePattern(data.git.branchName, "", [], true), aliasPattern = issuePattern(data.names.envAlias, "", []);
    const issueFromAlias = value => {
        const match = aliasPattern.exec(value); if (!match) { return null; }
        try { return assertIssue(match[1]); } catch { return null; }
    };
    const issueFromBranch = branch => branchPattern.exec(branch)?.[1] ?? null;
    const matchesBranch = (branch, issue) => issueFromBranch(branch) === String(assertIssue(issue));
    const migrations = data.migrationPaths.map(pattern => new RegExp(pattern));
    const isMigrationPath = file => migrations.some(pattern => pattern.test(file));
    const migrationChanges = diff => {
        const files = String(diff ?? "").split("\n").flatMap(line => { const [status, ...paths] = line.split("\t"); return status === "A" ? [] : paths.filter(isMigrationPath); });
        return {changed: files.length > 0, files: [...new Set(files)].sort()};
    };
    const templateVolumeName = (kind, key) => renderTemplate(data.names.templateVolumeName, {kind: assertKind(kind), key});
    const targetsTemplateProcess = (value, identity) => {
        if (!data.templates) { return false; }
        const base = renderTemplate(data.templates.projectName, identity), image = renderTemplate(data.templates.imageTag, identity);
        return value === base || value.startsWith(`${base}-`) || value === image;
    };
    const environmentFile = ({issue, edgeEnabled, appImage, appImageTest, defaultUri, title = "", runtimeMode = "full"}) => {
        const port = ports(issue);
        const values = {issue: assertIssue(issue), title: title.replace(/[\r\n]+/g, " ").replaceAll("'", "\\'"), alias: envAlias(issue), projectBase: projectBase(issue),
            edgeEnabled: edgeEnabled ? 1 : 0, appImage, appImageTest, defaultUri, runtimeMode,
            ...Object.fromEntries(Object.entries(port).map(([name, value]) => [`port.${name}`, value]))};
        return data.workspace.environmentFiles.map(file => ({path: file.path, content: renderTemplate(file.template, values)}));
    };
    return {assertIssue, envAlias, projectBase, projectName, isManagedProject, portFor, ports, branchSlug, branchName: (issue, title) => renderTemplate(data.git.branchName, {issue: assertIssue(issue), slug: branchSlug(title)}),
        matchesBranch, issueFromBranch, issueFromAlias, localAddress: issue => data.names.localAddress ? address(data.names.localAddress, issue) : null, tailnetAddress: (nodeName, issue) => {
            if (!nodeName) { throw new Error("Tailnet node name is required."); } return address(data.names.tailnetAddress, issue, nodeName);
        }, templateVolumeName, targetsTemplateProcess, isMigrationPath, migrationChanges, environmentFile};
}
export class ConfigurationError extends Error {
    constructor(errors) { super(errors.map(error => `${error.path}: ${error.message}`).join("\n")); this.name = "ConfigurationError"; this.errors = errors; }
}
const usesPreset = command => object(command) && Object.hasOwn(command, "use");
function presetErrors(input) {
    const errors = [];
    for (const [index, command] of (Array.isArray(input?.commands) ? input.commands : []).entries()) {
        if (!usesPreset(command)) { continue; }
        const field = `$.commands[${index}]`;
        inspect(command, {id: "identifier", operation, use: "identifier"}, field, errors);
        // Unlike ordinary declarations, the shorthand has exactly three fields.
        if (Object.hasOwn(command, "_comment")) { errors.push({path: `${field}._comment`, message: "Named command accepts only id, operation and use."}); }
    }
    inspect(input.hooks, {module: "path"}, "$.hooks", errors);
    return errors;
}
function expandPresets(input, commandPresets, errors) {
    if (!Array.isArray(input?.commands) || !input.commands.some(usesPreset)) { return input; }
    errors.push(...presetErrors(input));
    if (errors.length) { return input; }
    const declaration = freeze(JSON.parse(JSON.stringify(input)));
    const commands = input.commands.map((command, index) => {
        if (!usesPreset(command)) { return command; }
        const field = `$.commands[${index}].use`;
        try {
            if (!object(commandPresets) || !Object.hasOwn(commandPresets, command.use) || typeof commandPresets[command.use] !== "function") {
                throw new Error(`Missing project commandPresets export for "${command.use}".`);
            }
            const definition = commandPresets[command.use](declaration);
            if (typeof definition?.then === "function") {
                Promise.resolve(definition).catch(() => { return; });
                throw new Error("Command preset must return a synchronous command object.");
            }
            if (!object(definition)) { throw new Error("Command preset must return a synchronous command object."); }
            if (["id", "operation", "operations", "use"].some(key => Object.hasOwn(definition, key))) {
                throw new Error("Command preset cannot define id, operation, operations or another use.");
            }
            const expanded = {id: command.id, operation: command.operation, ...definition};
            const invalid = [];
            inspect(commandDefaults(expanded, input.evidenceDefaults), schema.commands.array, `$.commands[${index}]`, invalid);
            if (invalid.length) { errors.push(...invalid); return command; }
            // Validate the JSON representation too: JavaScript values can change during serialization.
            return JSON.parse(JSON.stringify(expanded));
        } catch (error) {
            errors.push({path: field, message: error instanceof Error ? error.message : String(error)});
            return command;
        }
    });
    return {...input, commands};
}
function staticProject(input, errors) {
    let declaration = input;
    if (input?.version === 2) {
        // Check the public shape before projection so no unknown choice is lost.
        const commands = Array.isArray(input.commands) ? input.commands : [];
        inspect({...input, commands: []}, schemaV2, "$", errors);
        if (input.commands !== undefined && !Array.isArray(input.commands)) { errors.push({path: "$.commands", message: "Expected array."}); }
        if (commands.some(usesPreset)) { errors.push(...presetErrors(input)); }
        if (errors.length) { return null; }
        declaration = projectVersion2(input, errors);
        const {installers, writers, ...project} = declaration;
        declaration = {...project, commands: [...installerCommands(installers), ...(project.commands ?? [])]};
        if (installers !== undefined) {
            declaration.evidenceDefaults = {wrappers: [], ...project.evidenceDefaults};
        }
        if (writers !== undefined) {
            if (project.evidenceDefaults?.wrappers !== undefined) { errors.push({path: "$.writers", message: "Declare writers once; evidenceDefaults.wrappers is already present."}); }
            declaration.evidenceDefaults = {...declaration.evidenceDefaults,
                wrappers: writers.map(path => ({path, marker: "dependency-invalidate", protocol: dependencyWriterProtocol}))};
        }
    }
    const project = projectDefaults(declaration);
    if (!object(project)) { inspect(project, schema, "$", errors); return null; }
    if (Array.isArray(project.commands)) { project.commands = project.commands.map(command => commandDefaults(command, project.evidenceDefaults)); }
    const hasPresets = Array.isArray(project.commands) && project.commands.some(usesPreset);
    if (hasPresets && input?.version !== 2) { errors.push(...presetErrors(input)); }
    // v2 was checked against its public schema; projected runtime fields are
    // incomplete until their Compose/data owners resolve them for an operation.
    if (input?.version !== 2) {
        inspect({...project, commands: hasPresets ? [] : project.commands}, schema, "$", errors);
    }
    if (Array.isArray(project.commands)) {
        if (hasPresets || input?.version === 2) {
            project.commands.forEach((command, index) => {
                if (!usesPreset(command)) { inspect(command, schema.commands.array, `$.commands[${index}]`, errors); }
            });
        }
    }
    if (!errors.length) { semanticErrors(project, errors, project.version === 2 || input?.maxIssue !== undefined); }
    return project;
}
function lifecycleCommands(commands, exports) {
    const lifecycle = exports.lifecycle;
    if (!object(lifecycle) || typeof lifecycle.then === "function") {
        Promise.resolve(lifecycle).catch(() => { return; });
        throw new Error("lifecycle must synchronously map operations to ordered arrays.");
    }
    const operations = operation.choice;
    const result = commands.filter(command => !Object.hasOwn(lifecycle, command.operation));
    for (const [operation, steps] of Object.entries(lifecycle)) {
        if (!operations.includes(operation) || !Array.isArray(steps)) { throw new Error(`Invalid lifecycle operation: ${operation}.`); }
        for (const step of steps) {
            if (typeof step === "string") {
                const candidates = commands.filter(command => command.id === step && command.operation === operation);
                if (candidates.length !== 1) { throw new Error(`Expected one command ${step} for ${operation}.`); }
                result.push(candidates[0]);
                continue;
            }
            const entry = typeof step === "function" ? {run: step} : step;
            if (!object(entry) || Object.keys(entry).some(key => !["id", "run", "when", "requiresJournal"].includes(key)) || typeof entry.run !== "function") {
                throw new Error(`Invalid lifecycle step in ${operation}.`);
            }
            if (entry.requiresJournal !== undefined && (entry.when !== "cold" || operation === "templateSeed" || typeof entry.requiresJournal !== "boolean")) {
                throw new Error("requiresJournal requires a cold hook and a boolean value.");
            }
            const hook = entry.run.name;
            if (!predicates.identifier(hook) || exports[hook] !== entry.run) { throw new Error("Lifecycle functions must have named adapter exports."); }
            result.push({id: entry.id ?? hook, operation, mode: "hook", hook, ...(entry.requiresJournal ? {requiresJournal: true} : {}), ...(entry.when !== undefined ? {when: entry.when} : {})});
        }
    }
    return result;
}
export function validateConfiguration(input, {commandPresets, launcherName, projectHooks, [selectedAdapter]: adapterRoot} = {}) {
    const errors = [];
    const project = staticProject(input, errors);
    if (errors.length) { return {valid: false, configuration: null, errors}; }
    if (input.version === 2 && projectHooks?.environmentFiles && input.workspace?.environmentFiles?.length) {
        return {valid: false, configuration: null, errors: [{path: "$.workspace.environmentFiles", message: "Declare environment file values once, in the adapter mapping or in explicit templates."}]};
    }
    const composeBase = input.version === 2 ? projectHooks?.composeBase : undefined;
    if (composeBase !== undefined && typeof composeBase !== "function") {
        return {valid: false, configuration: null, errors: [{path: "$.hooks.composeBase", message: "Expected a synchronous Compose selection function."}]};
    }
    const expanded = expandPresets(input.version === 2 ? project : input, commandPresets, errors);
    if (errors.length) { return {valid: false, configuration: null, errors}; }
    const resolved = projectDefaults(expanded);
    if (object(resolved?.evidenceDefaults) && Array.isArray(resolved.commands)) {
        resolved.commands = resolved.commands.map(command => commandDefaults(command, resolved.evidenceDefaults));
    }
    if (resolved.version === 2) {
        // Preset results pass the same command schema as explicit commands.
        resolved.commands.forEach((command, index) => inspect(command, schema.commands.array, `$.commands[${index}]`, errors));
    } else { inspect(resolved, schema, "$", errors); }
    const launch = launcherName !== undefined ? launcherName : (input.version === 2 ? "multienv" : undefined);
    if (launch !== undefined) { inspect(launch, "string", "$.launcherName", errors); resolved.launcherName = launch; }
    if (!errors.length) { semanticErrors(resolved, errors, resolved.version === 2 || input?.maxIssue !== undefined); }
    if (errors.length) { return {valid: false, configuration: null, errors}; }
    resolved.commands = resolved.commands.flatMap(command => {
        if (!command.operations) { return [command]; }
        const {operations, ...shared} = command;
        return operations.map(operation => ({...shared, operation}));
    });
    if (input.version === 2 && projectHooks?.lifecycle !== undefined) {
        try { resolved.commands = lifecycleCommands(resolved.commands, projectHooks); }
        catch (error) { return {valid: false, configuration: null, errors: [{path: "$.hooks.lifecycle", message: error.message}]}; }
        const invalid = [];
        resolved.commands.forEach((command, index) => inspect(command, {...schema.commands.array, requiresJournal: optional("boolean")}, `$.commands[${index}]`, invalid));
        validateCommands(resolved, (path, message) => invalid.push({path, message}));
        if (invalid.length) { return {valid: false, configuration: null, errors: invalid}; }
    }
    const data = freeze(JSON.parse(JSON.stringify(resolved))), naming = namingPolicy(data);
    // Older declarations can still be read. GitHub is always built in.
    const {github: _legacyGitHub, ...features} = data.features;
    const capabilities = freeze({...features, indexing: features.cmm || features.serena || features.phpactor});
    // Keep the selected declaration, before the v2 projection flattens stack defaults.
    const declaration = composeBase && structuredClone(input);
    const configuration = freeze({...data, features, ...(adapterRoot ? {adapterRoot} : {}), baseRef: data.git.baseRef, branchPrefix: data.git.branchPrefix, naming, capabilities,
        ...(composeBase ? {composeBase, composeDeclaration: declaration} : {}),
        ...(input.version === 2 && projectHooks?.lifecycle !== undefined ? {adapterLifecycle: true} : {}),
        ...(input.version === 2 && projectHooks?.environmentFiles ? {projectEnvironmentFiles: projectHooks.environmentFiles} : {}),
        assertIssue: naming.assertIssue, ports: naming.ports, projectName: naming.projectName, branchName: naming.branchName,
        matchesBranch: naming.matchesBranch, issueFromAlias: naming.issueFromAlias, templateVolumeName: naming.templateVolumeName, targetsTemplateProcess: naming.targetsTemplateProcess,
        portNames: {dev: data.ports.dev, test: data.ports.test}, portFormula: data.ports,
        sharedVolumes: data.stack.sharedVolumes, sharedNetworks: data.stack.sharedNetworks, volumeNames: data.stack.volumes, indexStorageVersion: INDEX_STORAGE_VERSION});
    normalized.add(configuration);
    return {valid: true, configuration, errors: []};
}
export function normalizeConfiguration(input, options) {
    const result = validateConfiguration(input, options);
    if (!result.valid) { throw new ConfigurationError(result.errors); } return result.configuration;
}
export function assertConfiguration(configuration) {
    if (!normalized.has(configuration)) { throw new ConfigurationError([{path: "$", message: "Engine requires normalized configuration from config.mjs."}]); }
    return configuration;
}
// Traverse only schema sections. Records, lists and alternative definitions are atomic.
function overlaySection(base, local, rule) {
    if (!object(local) || !object(base) || !rule) { return local; }
    const group = rule.optional ?? rule;
    if (group.record || group.array || group.oneOf || group.choice) { return local; }
    return {...base, ...Object.fromEntries(Object.entries(local).map(([key, value]) =>
        [key, overlaySection(base[key], value, group[key])]))};
}

// Inspect supplied leaves with the existing schema. Required siblings and command
// presets are checked after inheritance by staticProject.
function checkLayer(data, layers) {
    const version = data?.version ?? layers.find(layer => layer.values?.version !== undefined)?.values.version;
    const errors = [];
    inspect(data, version === 2 ? schemaV2 : schema, "$", errors, true);
    if (errors.length) { throw new ConfigurationError(errors); }
}

export function settings() {
    const fields = {};
    for (const [key, rule] of Object.entries({...schema, ...schemaV2})) {
        const type = rule.optional ?? rule;
        const accept = key === "version" ? value => value === 1 || value === 2
            : typeof type === "string" ? predicates[type] : type.array ? Array.isArray : object;
        fields[key] = {accept};
    }
    return {
        fields,
        parseLayer(data, layers) {
            checkLayer(data, layers);
            const {_comment, ...settings} = data;
            return settings;
        },
        overlay: (team, local) => overlaySection(team, local, (local.version ?? team.version) === 2 ? schemaV2 : schema),
    };
}

function readConfiguration(file) {
    let input;
    try { input = JSON.parse(readFileSync(file, "utf8")); }
    catch (error) { throw new ConfigurationError([{path: "$", message: `Cannot read JSON configuration ${file}: ${error.message}`}]); }
    return input;
}
export function loadConfiguration(file, options) {
    return normalizeConfiguration(readConfiguration(file), options);
}
function validatePresetManifest(input) {
    const errors = [];
    staticProject(input, errors);
    if (errors.length) { throw new ConfigurationError(errors); }
}
function adapterCheckout(managementRoot, directory) {
    if (typeof directory !== "string" || !directory) { throw new Error("Missing adapter root."); }
    const root = realpathSync(directory), main = realpathSync(managementRoot);
    const relative = path.relative(main, root);
    if (relative && !safePath(relative)) { throw new Error("Adapter must be inside the managing checkout."); }
    // Query the chosen checkout itself. Git lists its manager first, followed by registered worktrees.
    const git = (...args) => execFileSync("git", args, {cwd: root, encoding: "utf8"});
    const entries = git("worktree", "list", "--porcelain", "-z").split("\0");
    // A moved worktree stays on the list, so a plain directory in its old place must fail the root check.
    if (entries[0] !== `worktree ${main}` || !entries.includes(`worktree ${root}`) || git("rev-parse", "--show-toplevel") !== `${root}\n`) {
        throw new Error("Adapter must be a registered checkout root of the managing checkout.");
    }
    // Either layer can hold the declaration. The shared reader checks file types and private settings.
    const layers = ["multienv.json", "multienv.local.json"].map(name => path.join(root, ".agents/config", name));
    if (!layers.some(file => lstatSync(file, {throwIfNoEntry: false}))) {
        throw Object.assign(new Error(`Missing adapter declaration: ${layers.join(" or ")}`), {code: "MULTIENV_ADAPTER_MISSING"});
    }
    return root;
}

// File loading for CLI presets is asynchronous; existing pure APIs stay synchronous.
export async function loadProjectConfiguration(file, {managementRoot, launcherName, configJson, adapterRoot}) {
    if (adapterRoot !== undefined && (configJson !== undefined || file !== undefined)) { throw new Error("Select only one configuration source."); }
    const adapter = adapterRoot === undefined ? null : adapterCheckout(managementRoot, adapterRoot);
    const sourceRoot = adapter ?? managementRoot;
    const input = configJson === undefined ? readDomainConfig("multienv", settings(), sourceRoot, file) : JSON.parse(configJson);
    if (!(input?.version === 2 && input.hooks?.module) && (!Array.isArray(input?.commands) || !input.commands.some(usesPreset))) { return normalizeConfiguration(input, {launcherName, [selectedAdapter]: adapter}); }
    validatePresetManifest(input);
    let exports;
    try { exports = await loadProjectHooks(sourceRoot, input.hooks.module); }
    catch (error) { throw new ConfigurationError([{path: "$.hooks.module", message: error instanceof Error ? error.message : String(error)}]); }
    if (exports.environmentFiles !== undefined && typeof exports.environmentFiles !== "function") { throw new ConfigurationError([{path: "$.hooks.environmentFiles", message: "Expected a synchronous file mapping function."}]); }
    const configuration = normalizeConfiguration(input, {commandPresets: exports.commandPresets, launcherName, [selectedAdapter]: adapter, projectHooks: exports});
    await createHooks(configuration).load(managementRoot);
    return configuration;
}
export function initConfiguration(file, templateFile, {namespace} = {}) {
    const contents = readFileSync(templateFile, "utf8");
    const manifest = JSON.parse(contents);
    if (namespace !== undefined) { manifest.namespace = namespace; }
    normalizeConfiguration(manifest);
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, namespace === undefined ? contents : `${JSON.stringify(manifest, null, 2)}\n`, {flag: "wx", mode: 0o600});
    return {configuration: file};
}
