import path from "node:path";

// Compose stops parsing run/exec options at the service. In particular,
// a program's own --help must retain the usual activation and ownership checks.
function requestsHelp(action, args) {
    const takesValue = new Set(["--env", "-e", "--user", "-u", "--workdir", "-w", "--index", "--entrypoint",
        "--cap-add", "--cap-drop", "--env-from-file", "--label", "-l", "--name", "--publish", "-p", "--pull",
        "--volume", "-v", "--attach", "--no-attach", "--exit-code-from", "--scale", "--timeout", "-t", "--wait-timeout"]);
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--") { return false; }
        if (arg === "--help" || arg === "-h") { return true; }
        if (!arg.startsWith("-") && ["exec", "run"].includes(action)) { return false; }
        if (takesValue.has(arg)) { index++; }
    }
    return false;
}

export function composeOperation(args, {allowProfiles = false} = {}) {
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
    if (requestsHelp(action, args.slice(index + 1))) {
        return {...operation, args: [...prefix, action, "--help"], help: true, starting: false, mutating: false, observing: false, onDemand: false};
    }
    const starting = ["up", "run", "create", "watch", "start", "restart", "scale", "unpause"].includes(action);
    const mutating = starting || ["stop", "rm", "down", "kill", "pause"].includes(action);
    const observing = ["wait", "events"].includes(action) || action === "logs"
        && args.slice(index + 1).some(value => /^--follow(?:=|$)|^-[a-zA-Z]*f/.test(value));
    return {...operation, starting, mutating, observing, onDemand: action === "exec" || starting && !["create", "unpause"].includes(action)};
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
    const extra = variant === undefined ? null : section?.variants?.[variant];
    if (variant !== undefined && !extra) { throw new Error(`Unknown ${kind} Compose variant: ${variant}.`); }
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

export function composeInvocation(configuration, selection, {environment = {}, values = {},
    environmentOverlay, databaseOverlay, extraEnvironment = {}, attempt, uid = 1000, gid = 1000} = {}) {
    const {files, environmentFiles, profiles, project, main, kind} = selection;
    const env = {...environment};
    delete env.COMPOSE_PROJECT_NAME;
    if (!main || kind === "test") {
        for (const name of configuration.stack.unsetEnvironment) { delete env[name]; }
    }
    const imageKey = configuration.stack.imageEnvironment[kind];
    const image = kind === "test" ? values[`${imageKey}_TEST`] ?? values[imageKey] : values[imageKey];
    if (image && (!main || kind === "test" || !env[imageKey])) { env[imageKey] = image; }
    if (attempt) { env[configuration.attemptEnvironment] = attempt; }
    Object.assign(env, {UID: String(uid), GID: String(gid)}, extraEnvironment, {COMPOSE_PROFILES: profiles.join(",")});
    return {args: [...[...files, environmentOverlay, databaseOverlay].filter(Boolean).flatMap(file => ["-f", file]),
        ...environmentFiles.flatMap(file => ["--env-file", file]), "--project-name", project,
        ...profiles.flatMap(profile => ["--profile", profile])], env};
}
