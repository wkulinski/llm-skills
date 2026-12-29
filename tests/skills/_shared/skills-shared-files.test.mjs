import {spawnSync} from "node:child_process";
import os from "node:os";
import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../");
const SKILLS_ROOT = path.join(ROOT, ".agents/skills");

describe("skill shared_files contract", () => {
    it("discovers every owner using only its own directory and declared dependencies", async () => {
        for (const file of skillFiles()) {
            const owner = path.basename(path.dirname(file));
            const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-"));
            try {
                fs.cpSync(path.dirname(file), path.join(root, owner), {recursive: true});
                for (const name of parseSharedFiles(fs.readFileSync(file, "utf8"), file)) {
                    const target = path.join(root, name);
                    fs.mkdirSync(path.dirname(target), {recursive: true});
                    fs.copyFileSync(path.join(SKILLS_ROOT, name), target);
                }
                const reader = await import(path.join(root, "_shared/scripts/consumer-config.mjs"));
                const declaration = reader.discoverConsumerConfig(owner);
                expect(declaration.owner).toBe(owner);
                if (declaration.sharedConfig) {
                    const shared = await import(path.join(root, "_shared/scripts/shared-settings.mjs"));
                    for (const key of Object.values(declaration.shared).flat()) {
                        expect(Object.hasOwn(shared.settings().fields, key), owner + "." + key).toBe(true);
                    }
                }
                for (const spec of declaration.files) {
                    for (const operation of Object.keys(spec.operations)) {
                        await reader.prepareConsumerFile(root, declaration, spec, operation);
                    }
                }
                if (owner === "agent-cache-clear") {
                    expect(declaration.ownConfig).toBe("none");
                    const {readSharedSettingsAtRoot} = await import(path.join(root, "_shared/scripts/shared-settings.mjs"));
                    const result = readSharedSettingsAtRoot(root, ["paths.cache"]);
                    expect(result.sources["paths.cache"]).toBe("default");
                }
            } finally { fs.rmSync(root, {recursive: true, force: true}); }
        }
    }, 30000);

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

    it("ships shell dependencies when needed and the shared startup reader with every skill", () => {
        for (const skillFile of skillFiles()) {
            const declared = parseSharedFiles(fs.readFileSync(skillFile, "utf8"), skillFile);
            if (declared.some(name => name.endsWith(".sh") && name !== "_shared/scripts/env-load.sh"
                && fs.readFileSync(path.join(SKILLS_ROOT, name), "utf8").includes("env-load.sh"))) {
                expect(declared, skillFile).toContain("_shared/scripts/env-load.sh");
            }
            for (const name of ["consumer.json", "templates/_shared.dist.json", "scripts/shared-settings.mjs",
                "scripts/consumer-config.mjs", "scripts/is-main-module.mjs", "scripts/repo-root.mjs"]) {
                expect(declared, skillFile).toContain(`_shared/${name}`);
            }
        }
    });

    it("resolves wrappers, caller candidates and native tools from a selective installation", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "shell delivery-"));
        try {
            const skill = path.join(SKILLS_ROOT, "context-refresh/SKILL.md");
            for (const name of parseSharedFiles(fs.readFileSync(skill, "utf8"), skill)) {
                const target = path.join(root, "A", name);
                fs.mkdirSync(path.dirname(target), {recursive: true});
                fs.copyFileSync(path.join(SKILLS_ROOT, name), target);
            }
            const cwd = path.join(root, "B");
            fs.mkdirSync(path.join(cwd, "proxy"), {recursive: true});
            const wrapper = path.join(cwd, "proxy/node");
            fs.writeFileSync(wrapper, "#!/bin/sh\nexit 99\n", {mode: 0o755});
            const run = (args, env = process.env, directory = cwd) => spawnSync("/bin/bash",
                ["-c", 'source "$1"; shift; resolve_tool_cmd node "$@"', "test",
                    path.join(root, "A/_shared/scripts/env-load.sh"), ...args], {cwd: directory, env, encoding: "utf8"});
            writeSharedSettings(cwd, {tools: {binPath: "proxy/"}});
            expect(run(["bash"]).stdout).toBe("./proxy/node\n");
            expect(run([], {PATH: "/nonexistent"})).toMatchObject({status: 2, stdout: ""});
            const nested = path.join(cwd, "nested");
            fs.mkdirSync(path.join(nested, "proxy"), {recursive: true});
            fs.copyFileSync(wrapper, path.join(nested, "proxy/node"));
            expect(spawnSync("git", ["init", "-q"], {cwd}).status).toBe(0);
            fs.writeFileSync(path.join(cwd, ".gitignore"), "*.local.json\n");
            expect(run(["bash"], process.env, nested).stdout.trim()).toBe(wrapper);
            fs.chmodSync(wrapper, 0o644);
            expect(run(["bash"]).stdout).toBe("bash\n");
            writeSharedSettings(cwd, {tools: {binPath: ""}}, true);
            expect(run([], {...process.env, BIN_PATH: "proxy"}).stdout).toBe("node\n");
        } finally { fs.rmSync(root, {recursive: true, force: true}); }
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
