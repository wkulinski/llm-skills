import {lstatSync} from "node:fs";
import {isAbsolute, relative, resolve, sep} from "node:path";
import {resolveSharedSettings} from "./shared-settings.mjs";
import {isMainModule} from "./is-main-module.mjs";
import {resolveRepositoryRoot} from "./repo-root.mjs";

export {resolveRepositoryRoot};

const persistentDirectories = {
    "task-plan": "var/agent/task-plan",
    "plan-execute": "var/agent/plan-execute",
    "code-implement": "var/agent/code-implement",
    "gh-review-learn": "review-learning",
};

function contains(root, candidate) {
    const suffix = relative(root, candidate);
    return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function storageError(message) {
    const error = new Error(message);
    error.code = "INVALID_STORAGE_PATH";
    return error;
}

// Symlinks above the repository root (e.g. a logical `$PWD`) are outside the
// storage boundary; only directories from the root downwards are checked.
function assertDirectoryAncestors(directory, repositoryRoot) {
    let current = repositoryRoot;
    for (const part of relative(repositoryRoot, directory).split(sep).filter(Boolean)) {
        current = resolve(current, part);
        let stat;
        try {
            stat = lstatSync(current);
        } catch (error) {
            if (error.code === "ENOENT") { break; }
            throw error;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw storageError(`Storage path must use real directories without symlinks: ${current}`);
        }
    }
}

// Build the path for an explicitly selected checkout, including a partially removed worktree.
export function persistentAgentDirectory(name, repositoryRoot) {
    if (!Object.hasOwn(persistentDirectories, name)) {
        throw storageError(`Unknown persistent storage: ${name}`);
    }
    return resolve(repositoryRoot, persistentDirectories[name]);
}

// Validate the entire layout before either deletion or a durable write.
export function assertStorageLayout({cwd = process.cwd(), cachePath} = {}) {
    const repositoryRoot = resolveRepositoryRoot(cwd);
    const cacheRoot = resolve(repositoryRoot, cachePath ?? resolveSharedSettings(repositoryRoot).values["paths.cache"]);
    const persistentRoots = Object.fromEntries(Object.keys(persistentDirectories)
        .map(name => [name, persistentAgentDirectory(name, repositoryRoot)]));
    const plansRoot = resolve(repositoryRoot, "docs/plans");
    if (cacheRoot === repositoryRoot || !contains(repositoryRoot, cacheRoot)) {
        throw storageError("paths.cache must be strictly inside the consumer repository");
    }
    for (const protectedRoot of [...Object.values(persistentRoots), plansRoot]) {
        if (contains(cacheRoot, protectedRoot) || contains(protectedRoot, cacheRoot)) {
            throw storageError(`paths.cache overlaps protected storage: ${protectedRoot}`);
        }
    }
    for (const directory of [cacheRoot, ...Object.values(persistentRoots), plansRoot]) {
        assertDirectoryAncestors(directory, repositoryRoot);
    }
    return {repositoryRoot, cacheRoot, persistentRoots, plansRoot};
}

export function resolvePersistentAgentRoot(name, cwd = process.cwd()) {
    if (!Object.hasOwn(persistentDirectories, name)) {
        throw storageError(`Unknown persistent storage: ${name}`);
    }
    return assertStorageLayout({cwd}).persistentRoots[name];
}

export function assertRepositoryDirectoryPath(directory, cwd = process.cwd()) {
    const repositoryRoot = resolve(cwd);
    const target = resolve(repositoryRoot, directory);
    if (!contains(repositoryRoot, target)) { throw storageError("Directory must remain inside the consumer repository"); }
    assertDirectoryAncestors(target, repositoryRoot);
    return target;
}

export function assertRepositoryFilePath(filePath, cwd = process.cwd()) {
    const repositoryRoot = resolve(cwd);
    const target = resolve(repositoryRoot, filePath);
    if (!contains(repositoryRoot, target)) { throw storageError("File must remain inside the consumer repository"); }
    assertDirectoryAncestors(resolve(target, ".."), repositoryRoot);
    try {
        const stat = lstatSync(target);
        if (stat.isSymbolicLink() || !stat.isFile()) {
            throw storageError(`Storage file must be regular, without symlinks: ${target}`);
        }
    } catch (error) {
        if (error.code !== "ENOENT") { throw error; }
    }
    return target;
}

export function assertPersistentAgentPath(name, filePath, cwd = process.cwd()) {
    const root = resolvePersistentAgentRoot(name, cwd);
    const target = assertRepositoryFilePath(filePath, cwd);
    if (!contains(root, target)) { throw storageError(`File must remain inside ${root}`); }
    return target;
}

export function resolveArtifactCacheRoot(cwd = process.cwd()) {
    try {
        return assertStorageLayout({cwd}).cacheRoot;
    } catch (error) {
        error.code = "INVALID_CACHE_DIRECTORY";
        throw error;
    }
}

export function allowedArtifactRoots(cwd = process.cwd()) {
    return [resolveArtifactCacheRoot(cwd)];
}

export function assertArtifactPath(filePath, label, cwd = process.cwd()) {
    if (typeof filePath !== "string" || filePath.trim() === "") {
        const error = new Error(`${label} path is required`);
        error.code = "INVALID_ARTIFACT_PATH";
        throw error;
    }
    const resolved = resolve(cwd, filePath);
    const allowed = allowedArtifactRoots(cwd).some((root) => {
        const candidate = relative(root, resolved);
        return candidate === "" || (!candidate.startsWith("..") && !isAbsolute(candidate));
    });
    if (!allowed) {
        const error = new Error(`${label} must be inside the project cache directory`);
        error.code = "INVALID_ARTIFACT_PATH";
        throw error;
    }
    return resolved;
}

if (isMainModule(import.meta.url)) {
    try {
        if (process.argv[2] === "--help" || process.argv[2] === "-h") {
            process.stdout.write("Usage: artifact-path.mjs cache-root\nResolve repository-local cache from consumer _shared.json and _shared.local.json.\n");
        } else if (process.argv.length === 3 && process.argv[2] === "cache-root") {
            process.stdout.write(`${resolveArtifactCacheRoot()}\n`);
        } else {
            throw new Error("Usage: artifact-path.mjs cache-root");
        }
    } catch (error) {
        process.stderr.write(`${error.code ?? "INVALID_CACHE_DIRECTORY"}: ${error.message}\n`);
        process.exitCode = 1;
    }
}
