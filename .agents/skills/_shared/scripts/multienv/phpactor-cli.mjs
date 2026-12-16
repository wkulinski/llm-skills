import {existsSync, lstatSync, realpathSync} from "node:fs";
import path from "node:path";

// Resolve existing ancestors as well as the leaf, including new destinations.
export function projectPath(root, value) {
    let candidate = path.resolve(root, value);
    const suffix = [];
    while (!lstatSync(candidate, {throwIfNoEntry: false})) {
        suffix.unshift(path.basename(candidate));
        const parent = path.dirname(candidate);
        if (parent === candidate) { throw new Error(`Cannot resolve path: ${value}`); }
        candidate = parent;
    }
    candidate = path.join(realpathSync(candidate), ...suffix);
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
        throw new Error(`Path escapes project ${root}: ${value}`);
    }
    return candidate;
}

function workingDirectoryArgument(arg) {
    return arg === "-d" || arg === "--working-dir" || arg.startsWith("--working-dir=") || (arg.startsWith("-d") && arg.length > 2);
}

function assertWorkingDirectory(root, value) {
    if (!value || realpathSync(path.resolve(root, value)) !== root) {
        throw new Error("working-dir must match the project selected from cwd.");
    }
}

function isProjectPath(root, arg) {
    return !arg.includes("\\") && (arg.includes("/") || arg.endsWith(".php")
        || arg === ".." || lstatSync(path.resolve(root, arg), {throwIfNoEntry: false}));
}

export function normalizeArguments(root, args) {
    const result = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--config-extra" || arg.startsWith("--config-extra=")) {
            throw new Error("Configuration overrides are not allowed by the managed Phpactor launcher.");
        }
        if (workingDirectoryArgument(arg)) {
            const value = arg.startsWith("--working-dir=") ? arg.slice(14)
                : arg.startsWith("-d") && arg.length > 2 ? arg.slice(2) : args[++i];
            assertWorkingDirectory(root, value);
            continue;
        }
        // Paths accepted by Phpactor are relative to its working directory.
        // A bare name is a path when it exists in the project (e.g. a symlinked
        // directory), so it gets the same boundary check. The command name and
        // FQNs (with backslashes) remain untouched.
        const positional = !arg.startsWith("-");
        const command = positional && !result.some(value => !value.startsWith("-"));
        if (positional && !command && isProjectPath(root, arg)) {
            result.push(projectPath(root, arg));
        } else {
            result.push(arg);
        }
    }
    return result;
}

const MEMORY_UNITS = {"": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3};

// PHP ini shorthand: a plain number is bytes; K, M and G are binary multiples.
export function memoryLimitBytes(limit) {
    const match = String(limit).trim().match(/^(\d+)\s*([KMG]?)$/i);
    return match ? Number(match[1]) * MEMORY_UNITS[match[2].toUpperCase()] : NaN;
}

export async function validateComposerMaps(root, php, effective) {
    const autoloaders = [].concat(effective["composer.autoloader_path"] ?? "%project_root%/vendor/autoload.php");
    for (let autoloader of autoloaders) {
        autoloader = autoloader.replaceAll("%project_root%", root);
        const directory = path.join(path.dirname(projectPath(root, autoloader)), "composer");
        if (!existsSync(directory) || realpathSync(directory) !== directory) {
            throw new Error(`Composer maps must be local to the project: ${directory}`);
        }
        // Only generated data maps are included. Never include vendor/autoload.php,
        // autoload_real.php or autoload_files.php (application PHP may require 8.5).
        // Validate paths only: PHP class-name keys may contain non-UTF-8 bytes.
        const maps = JSON.parse(await php(["-r",
            "$out=[];foreach([\"autoload_psr4.php\",\"autoload_namespaces.php\",\"autoload_classmap.php\"] as $f){$p=$argv[1].\"/\".$f;if(is_file($p)){$out[$f]=array_values(require $p);}}echo json_encode($out,JSON_THROW_ON_ERROR);", directory]));
        validateMapEntries(root, maps);
    }
}

function validateMapEntries(root, maps) {
    for (const [kind, entries] of Object.entries(maps)) {
        const values = Object.values(entries).flatMap(value => [].concat(value));
        for (const value of values) {
            assertComposerMapping(root, kind, value);
        }
    }
}

function assertComposerMapping(root, kind, value) {
    const normalized = path.resolve(value);
    // External dependency code is permitted, project code is not.
    if (normalized.includes(`${path.sep}vendor${path.sep}`)) { return; }
    try { projectPath(root, normalized); } catch {
        throw new Error(`Foreign Composer ${kind} project mapping: ${value}`);
    }
}

export function isDiagnostic(args) {
    // Global options can follow the command, but after "--" they are operands.
    for (const arg of args) {
        if (arg === "--") { break; }
        if (["--version", "-V", "--help", "-h"].includes(arg)) { return true; }
    }
    const commandIndex = args.findIndex(arg => !arg.startsWith("-"));
    const command = commandIndex === -1 ? null : args[commandIndex];
    const prefix = commandIndex === -1 ? args : args.slice(0, commandIndex);
    const plainPrefix = prefix.every(arg => /^(--no-interaction|--ansi|--no-ansi|--verbose|--quiet|-[nvq]+)$/.test(arg));
    return plainPrefix && [null, "config:trust", "config:dump", "status", "list", "help"].includes(command);
}

