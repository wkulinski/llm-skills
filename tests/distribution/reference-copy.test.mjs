import {afterEach, describe, expect, it} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {copy, inventory, main, verify} from "../../distribution/reference-copy.mjs";
import {checkDocumentationLinks} from "../helpers/documentation-links.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const temporary = [];
const temp = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skills-delivery-"));
    temporary.push(directory);
    return directory;
};
const write = (root, relative, data) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), {recursive: true});
    fs.writeFileSync(path.join(root, relative), data);
};
const read = (root, relative) => fs.readFileSync(path.join(root, relative), "utf8");
const consumer = () => {
    const root = temp();
    execFileSync("git", ["init", "--quiet", root]);
    fs.cpSync(path.join(ROOT, "tests/fixtures/delivery/consumer"), root, {recursive: true});
    write(root, "opencode.jsonc", "{\"consumer\": true}\n");
    write(root, ".env.local", "CONSUMER_PRIVATE_VALUE=preserve-this-fixture\n");
    write(root, ".agents/config/consumer-settings.json", "{\"consumer\": true}\n");
    write(root, ".agents/config/qa-run.matrix.json", "{\"consumer\": true}\n");
    return root;
};
const syntheticSource = (content = "first\n") => {
    const root = temp();
    write(root, "distribution/linux-opencode/manifest.json", JSON.stringify({
        version: 1, id: "fixture-v1", trees: [".agents/skills/example"], files: [], consumerOwned: [],
    }));
    write(root, ".agents/skills/example/SKILL.md", "---\nname: example\ndescription: fixture\n---\n# Example\n");
    write(root, ".agents/skills/example/consumer.json", JSON.stringify({version: 1, ownConfig: "none"}));
    write(root, ".agents/skills/example/data.txt", content);
    return root;
};
afterEach(() => { for (const root of temporary.splice(0)) { fs.rmSync(root, {recursive: true, force: true}); } });

describe("Linux/OpenCode reference delivery", () => {
    it("keeps the installation contract's local documentation links resolvable", () => {
        expect(checkDocumentationLinks(ROOT, [
            "docs/INSTALLATION.md", "docs/CONFIGURATION.md", "docs/FIRST-USE.md", "docs/TROUBLESHOOTING.md",
        ])).toEqual([]);
    });

    it("materializes the real 15-skill closure, shared dependencies, roles and templates as regular files", () => {
        const target = consumer();
        const before = ["AGENTS.md", "opencode.jsonc", ".env.local", ".agents/config/consumer-settings.json", ".agents/config/qa-run.matrix.json"]
            .map(relative => [relative, read(target, relative)]);
        const plan = copy(ROOT, target);
        expect(plan.files.map(entry => entry.path)).toEqual(plan.files.map(entry => entry.path).sort());
        expect(plan.applied).toBe(false);
        expect(fs.existsSync(path.join(target, ".agents/skills"))).toBe(false);
        const applied = copy(ROOT, target, {apply: true});
        expect(applied.files).toEqual(plan.files);
        expect(verify(ROOT, target).status).toBe("PASS");
        expect(copy(ROOT, target).operations).toEqual([]);
        const skills = fs.readdirSync(path.join(target, ".agents/skills")).filter(name => name !== "_shared");
        expect(skills).toHaveLength(15);
        for (const entry of applied.files) { expect(fs.lstatSync(path.join(target, entry.path)).isFile()).toBe(true); }
        for (const [relative, data] of before) { expect(read(target, relative)).toBe(data); }
        expect(fs.readdirSync(path.join(target, ".opencode/agents"))).toEqual(["context-scout.md"]);
        expect(read(target, ".opencode/agents/context-scout.md")).toContain("mode: subagent");
        expect(read(target, ".opencode/plugins/session-model-env.js")).toContain("shell.env");
        expect(read(target, ".agents/skills-templates/opencode.json.dist")).toContain("YOUR_PROVIDER");
        // Relative JS module imports must resolve within the delivered regular-file set.
        const paths = new Set(applied.files.map(entry => entry.path));
        for (const entry of applied.files.filter(file => /\.(?:mjs|js)$/u.test(file.path))) {
            const text = read(target, entry.path);
            for (const match of text.matchAll(/(?:from\s*|import\s*\()(["'])(\.[^"']+)\1/gu)) {
                expect(paths.has(path.posix.normalize(path.posix.join(path.posix.dirname(entry.path), match[2]))), `${entry.path}: ${match[2]}`).toBe(true);
            }
        }
    });

    it("refreshes a minimal consumer with the delivered tools and keeps commit settings independent", () => {
        const root = consumer();
        const scripts = ".agents/skills/_shared/scripts/";
        write(root, ".gitignore", ".agents/config/*.local.json\nvar/\n");
        write(root, "README.md", "# Consumer\n");
        write(root, ".agents/config/_shared.json", JSON.stringify({documentation: {MAIN_DOC: "README.md"}}));
        const git = (...args) => execFileSync("git", ["-C", root, ...args]);
        git("add", "README.md");
        git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
            "commit", "--quiet", "-m", "initial");
        const delivery = copy(ROOT, root, {apply: true});
        expect(delivery.files.map(item => item.path)).not.toContain(".agents/config/_shared.json");
        const cli = (script, args, input) => execFileSync(process.execPath, [scripts + script, ...args],
            {cwd: root, encoding: "utf8", input}).trim();
        const get = key => cli("shared-settings.mjs", [key]);
        const missing = key => spawnSync(process.execPath, [scripts + "shared-settings.mjs", key], {cwd: root, encoding: "utf8"});
        const mainDoc = get("documentation.MAIN_DOC");
        expect(read(root, mainDoc)).toBe("# Consumer\n");
        expect(missing("paths.commitMessageDir")).toMatchObject({status: 1, stderr: expect.stringContaining("MISSING_FIELD")});
        const cache = cli("artifact-path.mjs", ["cache-root"]);
        fs.mkdirSync(cache, {recursive: true});
        const manifest = path.join(cache, "context.json");
        cli("context-manifest.mjs", ["write", "--output", manifest], JSON.stringify({
            version: 2, role: "primary", constraints: [], sources: [
                {origin: "project", path: "AGENTS.md", kind: "rules", status: "full"},
                {origin: "project", path: mainDoc, kind: "documentation", status: "full"},
            ],
        }));
        cli("context-manifest.mjs", ["validate", manifest]);
        expect(cli("context-manifest.mjs", ["verify", manifest])).toContain("sources=available");
        const destination = path.join(root, "private messages");
        write(root, ".agents/config/_shared.local.json", JSON.stringify({paths: {commitMessageDir: destination}}));
        expect(get("paths.commitMessageDir")).toBe(destination);
        expect(get("documentation.MAIN_DOC")).toBe(mainDoc);
        write(root, "AGENTS.md", "docs_map:\n    MAIN_DOC: README.md\n");
        fs.unlinkSync(path.join(root, ".agents/config/_shared.json"));
        expect(missing("documentation.MAIN_DOC")).toMatchObject({status: 1, stdout: ""});
    });

    it("preserves both layers when a selective owner is added, updated and retired", () => {
        const base = syntheticSource(), next = syntheticSource(), target = consumer();
        const manifest = "distribution/linux-opencode/manifest.json";
        const selection = JSON.parse(read(next, manifest));
        const owner = ".agents/skills/qa-run";
        selection.trees.push(owner);
        fs.cpSync(path.join(ROOT, owner), path.join(next, owner), {recursive: true});
        const list = read(next, owner + "/SKILL.md").split("---")[1];
        for (const [, file] of list.matchAll(/^ +- (_shared\/\S+)$/gm)) {
            const name = ".agents/skills/" + file;
            selection.files.push({source: name, target: name});
            write(next, name, read(ROOT, name));
        }
        write(next, manifest, JSON.stringify(selection));
        const team = ".agents/config/qa-run.matrix.json", local = ".agents/config/qa-run.matrix.local.json";
        write(target, ".gitignore", ".agents/config/*.local.json\n");
        write(target, team, '{"sectionOrder":[]}');
        write(target, local, '{"sections":{}}');
        const before = [read(target, team), read(target, local)];
        copy(next, target, {apply: true});
        write(next, owner + "/templates/qa-run.matrix.dist.json", "{}");
        copy(next, target, {apply: true});
        expect(verify(next, target).status).toBe("PASS");
        execFileSync(process.execPath, [owner + "/scripts/run-matrix.mjs", "--dry-run"], {cwd: target});
        copy(base, target, {apply: true});
        expect(fs.existsSync(path.join(target, owner, "consumer.json"))).toBe(false);
        expect([read(target, team), read(target, local)]).toEqual(before);
    });

    it("updates and rolls back only receipt-owned files; preserves unrelated consumer files", () => {
        const first = syntheticSource();
        const second = syntheticSource("second\n");
        write(second, ".agents/skills/example/new.txt", "new\n");
        const target = consumer();
        copy(first, target, {apply: true});
        write(target, ".agents/skills/example/consumer.txt", "mine\n");
        expect(copy(second, target).operations.map(e => e.action).sort()).toEqual(["add", "update"]);
        copy(second, target, {apply: true});
        expect(read(target, ".agents/skills/example/data.txt")).toBe("second\n");
        copy(first, target, {apply: true});
        expect(read(target, ".agents/skills/example/data.txt")).toBe("first\n");
        expect(fs.existsSync(path.join(target, ".agents/skills/example/new.txt"))).toBe(false);
        expect(read(target, ".agents/skills/example/consumer.txt")).toBe("mine\n");
        expect(verify(first, target).status).toBe("PASS");
    });

    it("retires the old refresher only when unchanged and restores it on rollback", () => {
        const old = syntheticSource();
        const current = syntheticSource("updated\n");
        const adapter = ".opencode/agents/context-refresher.md";
        const manifestPath = "distribution/linux-opencode/manifest.json";
        const manifest = JSON.parse(read(old, manifestPath));
        manifest.files.push({source: adapter, target: adapter});
        write(old, manifestPath, JSON.stringify(manifest));
        write(old, adapter, "old role\n");
        const target = consumer();
        copy(old, target, {apply: true});
        expect(copy(current, target).operations).toContainEqual({action: "remove", path: adapter});
        copy(current, target, {apply: true});
        expect(fs.existsSync(path.join(target, adapter))).toBe(false);
        expect(verify(current, target).status).toBe("PASS");
        copy(old, target, {apply: true});
        expect(verify(old, target).status).toBe("PASS");

        write(target, adapter, "local role\n");
        const receipt = read(target, ".agents/skills-delivery.json");
        for (const apply of [false, true]) {
            expect(() => copy(current, target, {apply})).toThrow(`Locally modified managed file: ${adapter}`);
        }
        expect(read(target, adapter)).toBe("local role\n");
        expect(read(target, ".agents/skills/example/data.txt")).toBe("first\n");
        expect(read(target, ".agents/skills-delivery.json")).toBe(receipt);
    });

    it("refuses an existing unmanaged role or configuration template before writing anything", () => {
        const target = consumer();
        write(target, ".opencode/agents/context-scout.md", "consumer role\n");
        expect(() => copy(ROOT, target, {apply: true})).toThrow("Unmanaged file conflict: .opencode/agents/context-scout.md");
        expect(fs.existsSync(path.join(target, ".agents/skills"))).toBe(false);
        expect(read(target, ".opencode/agents/context-scout.md")).toBe("consumer role\n");
    });

    it("refuses locally modified managed files without partially updating other files", () => {
        const first = syntheticSource();
        const second = syntheticSource("second\n");
        const target = consumer();
        copy(first, target, {apply: true});
        write(target, ".agents/skills/example/SKILL.md", "local edit\n");
        expect(() => copy(second, target, {apply: true})).toThrow("Locally modified managed file");
        expect(read(target, ".agents/skills/example/data.txt")).toBe("first\n");
    });

    it("refuses executable-bit modifications", () => {
        const source = syntheticSource();
        const target = consumer();
        copy(source, target, {apply: true});
        fs.chmodSync(path.join(target, ".agents/skills/example/data.txt"), 0o755);
        expect(() => copy(source, target, {apply: true})).toThrow("Locally modified managed file");
    });

    it("reports the precise missing dependency in the source and consumer", () => {
        const source = syntheticSource();
        const target = consumer();
        copy(source, target, {apply: true});
        fs.unlinkSync(path.join(target, ".agents/skills/example/data.txt"));
        expect(() => verify(source, target)).toThrow("Missing dependency: .agents/skills/example/data.txt");
        fs.unlinkSync(path.join(source, ".agents/skills/example/SKILL.md"));
        expect(() => inventory(source)).toThrow("Missing dependency: .agents/skills/example/SKILL.md");
    });

    it("rejects a missing declared shared file instead of silently copying an incomplete tree", () => {
        const source = syntheticSource();
        write(source, ".agents/skills/example/SKILL.md", "---\nname: example\nshared_files:\n  - _shared/missing.mjs\n---\n");
        expect(() => inventory(source)).toThrow("Missing dependency: .agents/skills/_shared/missing.mjs");
    });

    it("rejects missing local script and module dependencies", () => {
        const source = syntheticSource();
        write(source, ".agents/skills/example/SKILL.md", "---\nname: example\n---\nRun <skill_dir>/scripts/missing.mjs\n");
        expect(() => inventory(source)).toThrow("Missing dependency: .agents/skills/example/scripts/missing.mjs");
        write(source, ".agents/skills/example/SKILL.md", "---\nname: example\n---\n");
        write(source, ".agents/skills/example/entry.mjs", "import {missing} from './missing.mjs';\n");
        expect(() => inventory(source)).toThrow("Missing dependency: .agents/skills/example/missing.mjs");
    });

    it("allows QA to initialize the consumer matrix after installation", () => {
        const target = consumer();
        const matrix = path.join(target, ".agents/config/qa-run.matrix.json");
        fs.unlinkSync(matrix);
        copy(ROOT, target, {apply: true});
        expect(verify(ROOT, target).status).toBe("PASS");
        expect(fs.existsSync(matrix)).toBe(false);
    });

    it("reports missing consumer-owned configuration without creating it", () => {
        const target = temp();
        copy(ROOT, target, {apply: true});
        expect(() => verify(ROOT, target)).toThrow("Missing dependency: opencode.jsonc");
        expect(fs.existsSync(path.join(target, "opencode.jsonc"))).toBe(false);
    });

    it("rejects source symlinks, destination symlink parents and dangling links", () => {
        const source = syntheticSource();
        const target = consumer();
        fs.symlinkSync("data.txt", path.join(source, ".agents/skills/example/link"));
        expect(() => inventory(source)).toThrow("Symlink forbidden");
        fs.unlinkSync(path.join(source, ".agents/skills/example/link"));
        const external = temp();
        fs.symlinkSync(external, path.join(target, ".agents/skills"));
        expect(() => copy(source, target, {apply: true})).toThrow("Symlink forbidden");
        expect(fs.readdirSync(external)).toEqual([]);
        fs.unlinkSync(path.join(target, ".agents/skills"));
        fs.symlinkSync("nonexistent", path.join(target, ".agents/skills"));
        expect(() => copy(source, target, {apply: true})).toThrow("Symlink forbidden");
    });

    it("rejects receipt traversal and consumer-owned paths", () => {
        const source = syntheticSource();
        const target = consumer();
        for (const relative of ["../outside", "opencode.jsonc", ".env.local"]) {
            const files = [{path: relative, sha256: "a".repeat(64), executable: false}];
            const contentSha256 = createHash("sha256").update(JSON.stringify(files)).digest("hex");
            write(target, ".agents/skills-delivery.json", JSON.stringify({version: 1, manifest: "fixture-v1", contentSha256, files}));
            expect(() => copy(source, target, {apply: true})).toThrow();
        }
        expect(read(target, "opencode.jsonc")).toBe("{\"consumer\": true}\n");
    });

    it("does not delete a locally edited file during rollback", () => {
        const first = syntheticSource();
        const second = syntheticSource("second\n");
        write(second, ".agents/skills/example/new.txt", "new\n");
        const target = consumer();
        copy(second, target, {apply: true});
        write(target, ".agents/skills/example/new.txt", "consumer change\n");
        expect(() => copy(first, target, {apply: true})).toThrow("Locally modified managed file");
        expect(read(target, ".agents/skills/example/new.txt")).toBe("consumer change\n");
    });

    it("exposes the documented CLI help/list/dry-run/apply/verify contract", () => {
        expect(main(["--help"]).usage).toContain("--apply");
        const source = syntheticSource();
        const target = consumer();
        const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(ROOT, "distribution/reference-copy.mjs"), ...args], {encoding: "utf8"}));
        expect(cli("list", source).map(entry => entry.path)).toEqual([
            ".agents/skills/example/SKILL.md", ".agents/skills/example/consumer.json", ".agents/skills/example/data.txt",
        ]);
        expect(cli("copy", source, target).applied).toBe(false);
        expect(cli("copy", source, target, "--apply").applied).toBe(true);
        expect(cli("verify", source, target).status).toBe("PASS");
        expect(() => main(["copy", source, target, "--force"])).toThrow("Invalid arguments");
        expect(() => main(["copy", source, target, "--apply", "--force"])).toThrow("Invalid arguments");
    });

    it("installs from a Git archive using the CLI included in it", () => {
        const repository = syntheticSource("archived content\n");
        const script = "distribution/reference-copy.mjs";
        fs.copyFileSync(path.join(ROOT, script), path.join(repository, script));
        const git = (...args) => execFileSync("git", ["-C", repository, ...args]);
        git("init", "--quiet");
        git("add", ".");
        git("-c", "user.name=Delivery Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Delivery fixture");
        const source = temp();
        execFileSync("tar", ["-x", "-C", source], {input: git("archive", "HEAD")});
        const target = temp();
        execFileSync(process.execPath, [path.join(source, script), "copy", source, target, "--apply"]);
        expect(read(target, ".agents/skills/example/data.txt")).toBe("archived content\n");
    });
});
