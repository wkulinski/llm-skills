import path from "node:path";
import {isDeepStrictEqual} from "node:util";

const takesValue = new Set(["--env", "-e", "--user", "-u", "--workdir", "-w", "--index", "--entrypoint",
    "--cap-add", "--cap-drop", "--env-from-file", "--label", "-l", "--name", "--publish", "-p", "--pull",
    "--volume", "-v", "--attach", "--no-attach", "--exit-code-from", "--scale", "--timeout", "-t", "--wait-timeout"]);

// Compose stops parsing run/exec options at the service. In particular,
// a program's own --help must retain the usual activation and ownership checks.
function requestsHelp(action, args, fixedModel) {
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--") { return false; }
        if (arg === "--help" || arg === "-h") { return true; }
        if (!arg.startsWith("-") && ["exec", "run"].includes(action)) { return false; }
        if (fixedModel && (/^--(?:project-name|project-directory|profile|env-file|file)(?:=|$)/.test(arg)
            || (action !== "run" && /^-p/.test(arg)) || (!["logs", "rm"].includes(action) && /^-f/.test(arg)))) {
            throw new Error("Use launcher options to select the Compose model.");
        }
        if (action === "run" && (/^--(?:volume|mount|volumes-from)(?:=|$)/.test(arg) || /^-[diTtPq]*v/.test(arg))) {
            throw new Error("Additional Compose run mounts cannot be verified.");
        }
        if (takesValue.has(arg)) { index++; }
    }
    return false;
}

export function composeOperation(args, {allowProfiles = false, fixedModel = false} = {}) {
    const prefix = [], profiles = [];
    let index = 0;
    while (index < args.length) {
        const flag = args[index];
        if (["--ansi", "--progress", "--parallel"].includes(flag)) {
            prefix.push(flag, args[index + 1]);
            index += 2;
        } else if (allowProfiles && (flag === "--profile" || flag.startsWith("--profile="))) {
            const profile = flag === "--profile" ? args[++index] : flag.slice("--profile=".length);
            if (!profile || profile.startsWith("-")) { throw new Error("Missing Compose profile name."); }
            profiles.push(profile);
            index++;
        } else { break; }
    }
    const action = args[index];
    if (!action || action.startsWith("-")) { throw new Error("Use launcher options to select the Compose model, followed by a Compose command."); }
    const operation = {action, profiles, args: [...prefix, ...args.slice(index)]};
    if (requestsHelp(action, args.slice(index + 1), fixedModel)) {
        return {...operation, args: [...prefix, action, "--help"], help: true, starting: false, mutating: false, observing: false, onDemand: false};
    }
    const starting = ["up", "run", "create", "watch", "start", "restart", "scale", "unpause"].includes(action);
    const mutating = starting || ["stop", "rm", "down", "kill", "pause"].includes(action);
    const observing = ["wait", "events"].includes(action) || action === "logs"
        && args.slice(index + 1).some(value => /^--follow(?:=|$)|^-[a-zA-Z]*f/.test(value));
    return {...operation, starting, mutating, observing, onDemand: action === "exec" || starting && !["create", "unpause"].includes(action)};
}

// Keep program data out of Compose parsing, previews and activation probes.
export function dependencyOperation(configuration, stage, args, noWait = false) {
    const refuse = () => { throw new Error("Invalid dependency write. Use exec or run --rm, a declared service and -- <program>."); };
    if (configuration.version !== 2 || typeof noWait !== "boolean") { refuse(); }
    const steps = configuration.commands.filter(command => command.id === stage && command.evidence);
    const services = new Set(steps.map(step => step.service));
    if (services.size !== 1 || steps.some(step => step.mode !== "service")) { refuse(); }
    const [service] = services;
    let index = 0;
    const seen = new Set();
    function take() {
        const flag = args[index++];
        if (seen.has(flag)) { refuse(); }
        seen.add(flag);
        return flag;
    }
    while (["--progress", "--ansi", "--parallel"].includes(args[index])) {
        const flag = take();
        const value = args[index++];
        if (flag === "--progress" && !["auto", "tty", "plain", "json", "quiet"].includes(value)) { refuse(); }
        if (flag === "--ansi" && !["auto", "always", "never"].includes(value)) { refuse(); }
        if (flag === "--parallel" && (!/^(?:-1|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))) { refuse(); }
    }
    const action = args[index++];
    if (!["exec", "run"].includes(action)) { refuse(); }
    while (args[index]?.startsWith("-")) {
        const flag = take();
        if (flag === "--user") {
            if (!/^\d+:\d+$/.test(args[index++])) { refuse(); }
        } else if (flag !== "-T" && flag !== "--rm") { refuse(); }
    }
    if (seen.has("--rm") !== (action === "run") || args[index++] !== service || args[index++] !== "--" || !args[index]?.trim()) { refuse(); }
    const operation = composeOperation(args.slice(0, index - 1));
    return {...operation, write: {stage, service, noWait, program: args.slice(index)}};
}

function shellWord(value) {
    return /^[a-zA-Z0-9_./:@+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

const switches = new Set(["--", "-T", "-d", "-i", "-t", "--rm", "--no-deps", "--no-TTY", "--detach", "--interactive", "--privileged", "--tty"]);

// Only exec guarantees an executable after the service. With run, an
// image entrypoint can consume every subsequent word as application data.
export function composePreview(invocation, {action, args}) {
    if (!/^[a-z][a-z0-9-]*$/.test(action)) { throw new Error("Invalid Compose command."); }
    const words = ["docker", "compose", ...invocation.args];
    let index = 0;
    while (args[index] !== action) {
        words.push(args[index], "***");
        index += 2;
    }
    words.push(action);
    let structural = action === "exec" ? 2 : action === "run" ? 1 : 0;
    for (index++; index < args.length; index++) {
        const arg = args[index];
        const flag = arg.split("=", 1)[0];
        if (action === "run" && !structural) { words.push("***"); continue; }
        if (takesValue.has(arg) || /^--[\w-]*(?:password|secret|token|key|credential)s?$/i.test(arg)) {
            words.push(arg);
            if (++index < args.length) { words.push("***"); }
        } else if (arg === "--" || /^--[a-z][a-z0-9-]*$/i.test(flag) || /^-[a-z]$/i.test(arg)) {
            words.push(arg === flag ? flag : flag + "=***");
            if (arg === flag && !switches.has(arg)) { structural = 0; }
        } else if (structural && /^[a-zA-Z0-9_./][a-zA-Z0-9_./:-]*$/.test(arg)) {
            words.push(arg);
            structural--;
        } else {
            words.push("***");
            structural = 0;
        }
    }
    return words.map(shellWord).join(" ");
}

const baseFields = new Set(["files", "environmentFiles", "profiles", "project", "main", "kind",
    "imageKey", "unsetEnvironment", "passwordEnvironment", "filesToCheck"]);

function orderedSubset(files, allowed) {
    if (!Array.isArray(files)) { return false; }
    let previous = -1;
    for (const file of files) {
        previous = allowed.indexOf(file, previous + 1);
        if (previous < 0) { return false; }
    }
    return true;
}

function projectSelection(configuration, request, selected, extra) {
    const {worktree, issue, kind, envFile} = request;
    const main = issue === null, stack = configuration.stack;
    const resolve = file => path.resolve(worktree, file);
    const invalid = () => { throw new Error("Invalid composeBase selection."); };
    let base;
    try {
        const result = configuration.composeBase(configuration.composeDeclaration, Object.freeze(request));
        if (result instanceof Promise) { result.catch(() => { /* Async selectors are rejected below. */ }); invalid(); }
        base = structuredClone(result);
    } catch { invalid(); }
    if (!base || Object.getPrototypeOf(base) !== Object.prototype || Object.keys(base).some(key => !baseFields.has(key))
        || base.kind !== kind || base.main !== main || !Array.isArray(base.files)
        || base.imageKey !== stack.imageEnvironment[kind]
        || !isDeepStrictEqual(base.unsetEnvironment, main && kind === "dev" ? [] : stack.unsetEnvironment)
        || base.passwordEnvironment !== configuration.database?.kinds[kind]?.template?.passwordEnvironment) { invalid(); }
    if (main) {
        if (typeof base.project !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(base.project)
            || base.project.startsWith(configuration.namespace + "-") || configuration.naming.isManagedProject(base.project)) { invalid(); }
    } else if (Object.hasOwn(base, "project")) { invalid(); }

    // Only the requested mode and variant may contribute project files.
    const variantFiles = (extra?.composeFiles ?? []).map(resolve);
    const count = base.files.length - variantFiles.length;
    const files = base.files.slice(0, count);
    if (count < 1 || files[0] !== resolve(selected[0]) || !orderedSubset(files, selected.map(resolve))
        || !isDeepStrictEqual(base.files.slice(count), variantFiles)
        || !isDeepStrictEqual(base.profiles, [...new Set([...stack.profiles[kind], ...(extra?.profiles ?? [])])])) { invalid(); }

    const original = stack.environmentFiles[kind].map(resolve);
    const expected = envFile === undefined ? original : [resolve(envFile), ...original.slice(1)];
    if (!orderedSubset(base.environmentFiles, expected) || (!main && base.environmentFiles.length !== expected.length)
        || (envFile !== undefined && base.environmentFiles[0] !== expected[0])
        || (base.filesToCheck !== undefined && !isDeepStrictEqual(base.filesToCheck, [...new Set([...original, ...base.environmentFiles])]))) { invalid(); }
    return {files, variantFiles, environmentFiles: base.environmentFiles, profiles: base.profiles,
        project: main ? base.project : configuration.projectName(issue, kind), main, kind,
        imageKey: base.imageKey, unsetEnvironment: base.unsetEnvironment};
}

// Pure selection shared by model inspection, protected operations and the public
// launcher. Reading files and proving resource ownership remain with Docker.
export function composeSelection(configuration, {worktree, kind, issue, edgeEnabled = false,
    mode = "local", variant, envFile, projectName, environmentFiles, profiles} = {}) {
    if (!["dev", "test"].includes(kind) || !["local", "ci"].includes(mode)) { throw new Error("Invalid Compose kind or mode."); }
    const main = issue === null;
    const section = configuration.stack.kinds?.[kind];
    const definition = configuration.stack.composeFiles[kind];
    const selected = definition[mode].length ? definition[mode] : definition.local;
    const extra = variant !== undefined && Object.hasOwn(section?.variants ?? {}, variant) ? section.variants[variant] : null;
    if (variant !== undefined && !extra) { throw new Error(`Unknown ${kind} Compose variant: ${variant}.`); }
    if (configuration.composeBase) {
        if (envFile !== undefined && (typeof envFile !== "string" || !envFile)) { throw new Error("Invalid Compose env-file."); }
        if (projectName !== undefined || (main && edgeEnabled) || variant === "_comment" || !configuration.features[kind]) { throw new Error("Invalid Compose role."); }
        const {variantFiles, ...base} = projectSelection(configuration, {worktree, issue, kind, mode, variant, envFile}, selected, extra);
        const overlays = [...(main ? [] : definition.worktree ?? []), ...(edgeEnabled ? definition.edge : [])];
        return {...base, files: [...base.files, ...overlays.map(file => path.resolve(worktree, file)), ...variantFiles],
            environmentFiles: environmentFiles ?? base.environmentFiles, profiles: profiles ?? base.profiles};
    }
    const files = [...selected, ...(!main && mode === "local" ? section?.composeFiles?.worktree ?? [] : []),
        ...(edgeEnabled ? definition.edge : []), ...(extra?.composeFiles ?? [])];
    let envFiles = environmentFiles ?? configuration.stack.environmentFiles[kind].map(file => path.resolve(worktree, file));
    // Worktree-local inputs are overlays, never inputs of the main checkout.
    if (main) { envFiles = envFiles.filter(file => ![".env.worktree.local", ".env.multienv-test.local"].includes(path.basename(file))); }
    if (envFile !== undefined) {
        if (!envFile) { throw new Error("Compose env-file must not be empty."); }
        envFiles = [path.resolve(worktree, envFile), ...envFiles.slice(1)];
    }
    const project = projectName ?? (!main ? configuration.projectName(issue, kind) : null);
    if (typeof project !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(project)) { throw new Error("Main Compose requires a valid adapter mainProjects name."); }
    return {files: files.map(file => path.resolve(worktree, file)), environmentFiles: envFiles,
        profiles: profiles ?? [...new Set([...configuration.stack.profiles[kind], ...(extra?.profiles ?? [])])],
        project, main, kind};
}

export function templatePasswordKeys(configuration, kind) {
    const kinds = configuration.database?.kinds ?? {};
    return new Set((kind ? [kinds[kind]] : Object.values(kinds)).map(binding => binding?.template?.passwordEnvironment).filter(Boolean));
}

export function protectComposeEnvironment(configuration, env, kind) {
    const keys = templatePasswordKeys(configuration, kind);
    if (!keys.size) { return; }
    for (const key of keys) { delete env[key]; }
    delete env.COMPOSE_ENV_FILES;
    env.COMPOSE_DISABLE_ENV_FILE = "true";
}

export function composeInvocation(configuration, selection, {environment = {}, values = {}, projectValues = {},
    environmentOverlay, databaseOverlay, extraEnvironment = {}, attempt, uid = 1000, gid = 1000} = {}) {
    const {files, environmentFiles, profiles, project, main, kind} = selection;
    const env = {...environment};
    // Let Compose decode its own env files without competing shell values.
    if (!main) {
        for (const key of Object.keys(projectValues)) { delete env[key]; }
    }
    delete env.COMPOSE_PROJECT_NAME;
    if (!main || kind === "test") {
        for (const name of selection.unsetEnvironment ?? configuration.stack.unsetEnvironment) { delete env[name]; }
    }
    const imageKey = selection.imageKey ?? configuration.stack.imageEnvironment[kind];
    const imageValue = key => (main ? env[key]?.trim() : projectValues[key]?.trim()) || values[key]?.trim();
    const testKey = `${imageKey}_TEST`;
    const image = kind === "test" ? imageValue(testKey) || imageValue(imageKey) : imageValue(imageKey);
    if (image) { env[imageKey] = image; }
    else if (!env[imageKey]?.trim()) { delete env[imageKey]; }
    if (attempt) { env[configuration.attemptEnvironment] = attempt; }
    Object.assign(env, {UID: String(uid), GID: String(gid)}, extraEnvironment, {COMPOSE_PROFILES: profiles.join(",")});
    protectComposeEnvironment(configuration, env, kind);
    return {args: [...[...files, environmentOverlay, databaseOverlay].filter(Boolean).flatMap(file => ["-f", file]),
        ...environmentFiles.flatMap(file => ["--env-file", file]), "--project-name", project,
        ...profiles.flatMap(profile => ["--profile", profile])], env};
}
