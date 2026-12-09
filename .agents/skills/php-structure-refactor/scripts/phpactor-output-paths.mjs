import path from "node:path";

export function normalizePhpactorPaths(value, repoRoot) {
    if (Array.isArray(value)) {
        return value.map(item => normalizePhpactorPaths(item, repoRoot));
    }

    if (value && typeof value === "object") {
        const output = {};
        for (const [key, item] of Object.entries(value)) {
            output[key] = typeof item === "string" && isPathKey(key)
                ? relativePath(item, repoRoot)
                : normalizePhpactorPaths(item, repoRoot);
        }
        return output;
    }

    return value;
}

function isPathKey(key) {
    return key === "path" || key.endsWith("_path") || key.endsWith("Path") || key === "file";
}

function relativePath(filePath, repoRoot) {
    if (!repoRoot || !path.isAbsolute(filePath)) {
        return filePath;
    }
    const relative = path.relative(repoRoot, filePath);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return filePath;
    }
    return relative || ".";
}
