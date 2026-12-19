import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../");
const SKILLS_ROOT = path.join(ROOT, ".agents/skills");

describe("skill shared_files contract", () => {
    it("resolves every declared shared file to an existing regular file", () => {
        const failures = [];

        for (const skillFile of skillFiles()) {
            const sharedFiles = parseSharedFiles(fs.readFileSync(skillFile, "utf8"), skillFile);
            for (const declaredPath of sharedFiles) {
                const resolvedPath = resolveSharedFile(declaredPath, skillFile);
                if (!resolvedPath.ok) {
                    failures.push(`${skillFile}: ${resolvedPath.error}`);
                    continue;
                }
                if (!fs.existsSync(resolvedPath.path)) {
                    failures.push(`${skillFile}: missing ${declaredPath} -> ${resolvedPath.path}`);
                    continue;
                }
                if (!fs.statSync(resolvedPath.path).isFile()) {
                    failures.push(`${skillFile}: not a regular file ${declaredPath} -> ${resolvedPath.path}`);
                }
            }
        }

        expect(failures, ["Invalid shared_files references:", ...failures].join("\n")).toEqual([]);
    });

    it("includes the startup rules in every standalone skill installation", () => {
        for (const skillFile of skillFiles()) {
            const declared = parseSharedFiles(fs.readFileSync(skillFile, "utf8"), skillFile);
            for (const name of ["runtime-core", "skill-structure-contract", "skill-routing-policy", "runtime-quality-procedures"]) {
                expect(declared, skillFile).toContain(`_shared/references/${name}.md`);
            }
        }
    });

    it("ships the cache, inventory and manifest helpers with context-refresh alone", () => {
        const file = path.join(SKILLS_ROOT, "context-refresh/SKILL.md");
        const declared = parseSharedFiles(fs.readFileSync(file, "utf8"), file);
        for (const name of ["artifact-path", "change-inventory", "context-manifest"]) {
            expect(declared).toContain(`_shared/scripts/${name}.mjs`);
        }
    });

    it("declares local dependencies of every shared file", () => {
        const failures = [];

        for (const skillFile of skillFiles()) {
            const declaredFiles = new Set(parseSharedFiles(fs.readFileSync(skillFile, "utf8"), skillFile));
            const pending = [...declaredFiles];
            const visited = new Set();

            while (pending.length > 0) {
                const declaredPath = pending.pop();
                if (visited.has(declaredPath)) { continue; }
                visited.add(declaredPath);

                const resolved = resolveSharedFile(declaredPath, skillFile);
                if (!resolved.ok || !fs.existsSync(resolved.path) || path.extname(resolved.path) !== ".mjs") { continue; }

                for (const importPath of localImportPaths(resolved.path)) {
                    const dependency = resolveImport(resolved.path, importPath);
                    if (!dependency || !isWithinSkillsRoot(dependency)) { continue; }

                    const dependencyRelativePath = path.relative(SKILLS_ROOT, dependency);
                    if (!declaredFiles.has(dependencyRelativePath)) {
                        failures.push(`${skillFile}: ${declaredPath} imports undeclared ${dependencyRelativePath}`);
                    }
                    pending.push(dependencyRelativePath);
                }
            }
        }

        expect(failures, ["Undeclared local shared file dependencies:", ...failures].join("\n")).toEqual([]);
    });

    it("declares the Bash env loader for every shared cache resolver consumer", () => {
        for (const skillFile of skillFiles()) {
            const declared = parseSharedFiles(fs.readFileSync(skillFile, "utf8"), skillFile);
            if (declared.includes("_shared/scripts/artifact-path.mjs")) {
                expect(declared, skillFile).toContain("_shared/scripts/env-load.sh");
            }
        }
    });

    it("declares every shared file imported by a skill script", () => {
        const failures = [];

        for (const skillFile of skillFiles()) {
            const skillDirectory = path.dirname(skillFile);
            const declared = new Set(parseSharedFiles(fs.readFileSync(skillFile, "utf8"), skillFile));
            for (const scriptPath of scriptFiles(skillDirectory)) {
                for (const importPath of localImportPaths(scriptPath)) {
                    const dependency = resolveImport(scriptPath, importPath);
                    if (!dependency || !isWithinSkillsRoot(dependency) || isWithin(skillDirectory, dependency)) { continue; }
                    const dependencyRelativePath = path.relative(SKILLS_ROOT, dependency);
                    if (!declared.has(dependencyRelativePath)) {
                        failures.push(`${skillFile}: ${path.relative(skillDirectory, scriptPath)} imports undeclared ${dependencyRelativePath}`);
                    }
                }
            }
        }

        expect(failures, ["Undeclared shared files imported by skill scripts:", ...failures].join("\n")).toEqual([]);
    });

    it("rejects shared file paths that escape the skills root", () => {
        const skillFile = path.join(SKILLS_ROOT, "example", "SKILL.md");

        expect(resolveSharedFile("../outside.md", skillFile)).toMatchObject({
            ok: false,
            error: expect.stringContaining("escapes skills root"),
        });
        expect(resolveSharedFile("/tmp/outside.md", skillFile)).toMatchObject({
            ok: false,
            error: expect.stringContaining("must be repository-relative"),
        });
    });

    it("parses the shared_files list from skill frontmatter", () => {
        expect(parseSharedFiles("---\nname: example\nshared_files:\n  - _shared/foo.mjs\n  - _shared/bar.md\n---\n", "example/SKILL.md")).toEqual([
            "_shared/foo.mjs",
            "_shared/bar.md",
        ]);
    });

    it("rejects inconsistent indentation in the flat shared_files list", () => {
        expect(() => parseSharedFiles("---\nname: example\nshared_files:\n    - _shared/foo.mjs\n  - _shared/bar.md\n---\n", "example/SKILL.md"))
            .toThrow("inconsistent shared_files indentation");
    });
});

function skillFiles() {
    return fs.readdirSync(SKILLS_ROOT, {withFileTypes: true})
        .filter((entry) => entry.isDirectory() && entry.name !== "_shared")
        .map((entry) => path.join(SKILLS_ROOT, entry.name, "SKILL.md"))
        .filter((filePath) => fs.existsSync(filePath));
}

function parseSharedFiles(source, skillFile) {
    const frontmatter = source.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
    if (!frontmatter) { throw new Error(`${skillFile}: missing YAML frontmatter`); }

    const lines = frontmatter[1].split("\n");
    const start = lines.findIndex((line) => /^\s*shared_files:\s*$/.test(line));
    if (start === -1) { return []; }

    const values = [];
    let itemIndent = null;
    for (const line of lines.slice(start + 1)) {
        const item = line.match(/^(\s+)-\s+(.+?)\s*$/);
        if (item) {
            itemIndent ??= item[1];
            if (item[1] !== itemIndent) {
                throw new Error(`${skillFile}: inconsistent shared_files indentation`);
            }
            values.push(item[2].replace(/^['"]|['"]$/g, ""));
            continue;
        }
        if (/^\s+/.test(line) || line.trim() === "") { continue; }
        break;
    }
    return values;
}

function scriptFiles(skillDirectory) {
    const scriptsDirectory = path.join(skillDirectory, "scripts");
    if (!fs.existsSync(scriptsDirectory)) { return []; }
    const files = [];
    const pending = [scriptsDirectory];
    while (pending.length > 0) {
        const current = pending.pop();
        for (const entry of fs.readdirSync(current, {withFileTypes: true})) {
            const entryPath = path.join(current, entry.name);
            if (entry.isDirectory()) { pending.push(entryPath); }
            if (entry.isFile() && entry.name.endsWith(".mjs")) { files.push(entryPath); }
        }
    }
    return files;
}

function resolveSharedFile(declaredPath, skillFile) {
    if (path.isAbsolute(declaredPath)) {
        return {ok: false, error: `${declaredPath} must be repository-relative`};
    }
    const resolvedPath = path.resolve(SKILLS_ROOT, declaredPath);
    const relativePath = path.relative(SKILLS_ROOT, resolvedPath);
    if (relativePath === "" || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
        return {ok: false, error: `${declaredPath} escapes skills root`};
    }
    return {ok: true, path: resolvedPath, skillFile};
}

function localImportPaths(filePath) {
    const source = fs.readFileSync(filePath, "utf8");
    const imports = new Set();
    const patterns = [
        /\bimport\s+(?:[^"']+?\s+from\s+)?["']([^"']+)["']/g,
        /\bexport\s+[^;]*?\s+from\s+["']([^"']+)["']/g,
        /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
        /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    ];

    for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
            if (match[1].startsWith("./") || match[1].startsWith("../")) {
                imports.add(match[1]);
            }
        }
    }
    return [...imports];
}

function resolveImport(sourceFile, importPath) {
    const basePath = path.resolve(path.dirname(sourceFile), importPath);
    const candidates = [basePath, `${basePath}.mjs`, `${basePath}.js`, `${basePath}.json`];
    return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
}

function isWithinSkillsRoot(filePath) {
    const relativePath = path.relative(SKILLS_ROOT, filePath);
    return relativePath !== "" && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

function isWithin(directory, filePath) {
    const relativePath = path.relative(directory, filePath);
    return relativePath !== "" && !relativePath.startsWith(`..${path.sep}`) && relativePath !== ".." && !path.isAbsolute(relativePath);
}
