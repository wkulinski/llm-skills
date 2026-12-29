import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, mkdirSync, symlinkSync, unlinkSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";

import {
    createContextManifest,
    enrichContextManifest,
    getWorktreeFingerprint,
    renderContextManifestSummary,
    validateContextManifest,
    verifyContextManifest,
} from "../../../.agents/skills/_shared/scripts/context-manifest.mjs";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ZERO_SHA256 = "0".repeat(64);
const MANIFEST_TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.agents/skills/_shared/scripts/context-manifest.mjs");

const validManifest = {
    version: 2,
    generated_at: "2026-07-14T12:00:00.000Z",
    role: "primary",
    repository: "acme/project",
    branch: "feature/context-routing",
    head: "abc123",
    stack_profile: "generic",
    sources: [],
    active_overrides: [],
    constraints: ["no secrets in manifest"],
    worktree: {
        staged_sha256: ZERO_SHA256,
        unstaged_sha256: ZERO_SHA256,
        untracked_sha256: ZERO_SHA256,
        combined_sha256: ZERO_SHA256,
    },
};

function git(cwd, ...args) {
    return execFileSync("git", args, {cwd, encoding: "utf8"}).trim();
}

function makeGitRepo() {
    const repo = mkdtempSync(path.join(os.tmpdir(), "context-manifest-git-"));
    mkdirSync(repo, {recursive: true});
    git(repo, "init", "--quiet");
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "user.name", "Context Test");
    writeFileSync(path.join(repo, "tracked.txt"), "initial\n");
    git(repo, "add", "tracked.txt");
    git(repo, "commit", "--quiet", "-m", "initial");
    return repo;
}

describe("context manifest", () => {
    it("validates and summarizes a compact manifest", () => {
        expect(validateContextManifest(validManifest)).toEqual({valid: true, errors: []});
        expect(renderContextManifestSummary(validManifest)).toContain("context-manifest v2 (primary)");
    });

    it("rejects issue contents and invalid delegated roles", () => {
        const result = validateContextManifest({
            ...validManifest,
            role: "context-scout",
            issue_comments: ["full comment"],
        });

        expect(result.valid).toBe(false);
        expect(result.errors).toContain("v2 role must be primary");
        expect(result.errors).toContain("manifest must not contain issue/comments/document contents");
    });

    it("requires a resolved stack profile", () => {
        const {stack_profile: _omitted, ...withoutProfile} = validManifest;
        expect(validateContextManifest(withoutProfile).errors).toContain("missing key: stack_profile");
        expect(validateContextManifest({...validManifest, stack_profile: "symfony"}).valid).toBe(false);
        expect(validateContextManifest({...validManifest, stack_profile: "php-symfony-postgres"}).valid).toBe(true);
    });

    it("derives a local repository identity when origin is missing and verifies against it", () => {
        const repo = makeGitRepo();
        try {
            const manifest = enrichContextManifest({...validManifest, repository: "", branch: "", head: ""}, {cwd: repo});
            expect(manifest.repository).toBe(`local/${path.basename(repo)}`);
            expect(verifyContextManifest(manifest, repo)).toMatchObject({valid: true, errors: [], checks: {git: "matched", profile: "matched", sources: "no-reads"}});
        } finally {
            rmSync(repo, {recursive: true, force: true});
        }
    });

    it("requires all collection fields to be string arrays", () => {
        const result = validateContextManifest({...validManifest, constraints: ["read only", 42]});

        expect(result.valid).toBe(false);
        expect(result.errors).toContain("constraints must be an array of strings");
    });

    it("requires a complete worktree fingerprint block", () => {
        const missing = validateContextManifest({...validManifest, worktree: undefined});
        expect(missing.valid).toBe(false);
        expect(missing.errors).toContain("MANIFEST_REGENERATION_REQUIRED: regenerate the manifest with context-manifest.mjs write before prepare");
        expect(missing.errors).toContain("worktree must be an object");

        const malformed = validateContextManifest({
            ...validManifest,
            worktree: {...validManifest.worktree, staged_sha256: "not-a-sha256"},
        });
        expect(malformed.valid).toBe(false);
        expect(malformed.errors).toContain("worktree.staged_sha256 must be a lowercase sha256 hash");
    });

    it("rejects machine-specific paths and secret-like values", () => {
        const result = validateContextManifest({
            ...validManifest,
            sources: [{origin: "project", kind: "rules", status: "full", path: "/home/user/project/AGENTS.md"}],
            constraints: ["GH_TOKEN=ghp_example_secret_value"],
        });

        expect(result.valid).toBe(false);
        expect(result.errors).toContain("sources[0]: expected a relative file path");
        expect(result.errors).toContain("manifest appears to contain a secret");
        expect(result.errors.some((error) => error.includes("category=github-token") && error.includes("field=$.constraints[0]"))).toBe(true);
        expect(result.errors.join("\n")).not.toContain("ghp_example_secret_value");
    });

    it("accepts task-plan, risk and path or branch slugs", () => {
        const result = validateContextManifest({
            ...validManifest,
            branch: "feature/task-plan-wp6-risk-review-sk-aaaaaaaaaaaaaaaaaaaa",
            sources: ["docs/plan/task-plan-wp6.md", "docs/sk-aaaaaaaaaaaaaaaaaaaa.md", "docs/task-plan/risk-review.md"]
                .map(path => ({origin: "project", kind: "documentation", status: "omitted", path})),
            constraints: ["Documentation format: token: sk-<token>"],
        });

        expect(result.valid).toBe(true);
    });

    it("rejects an embedded private key while reporting only its category and field", () => {
        const key = [
            "-----BEGIN PRIVATE KEY-----",
            "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
            "-----END PRIVATE KEY-----",
        ].join("\\n");
        const result = validateContextManifest({
            ...validManifest,
            constraints: [`embedded JSON: {\"private_key\":\"${key}\"}`],
        });

        expect(result.valid).toBe(false);
        expect(result.errors.some((error) => error.includes("category=private-key") && error.includes("field=$.constraints[0]"))).toBe(true);
        expect(result.errors.join("\n")).not.toContain(key);
    });

    it("enriches missing repository metadata from git", () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "context-manifest-enrich-"));
        try {
            mkdirSync(path.join(root, ".git"));
            const calls = [];
            const manifest = enrichContextManifest({
                ...validManifest,
                repository: "",
                branch: "",
                head: "",
            }, {
                cwd: root,
                execFile: (_command, args, options) => {
                    calls.push({args: args.join(" "), cwd: options.cwd});
                    if (args[0] === "remote") { return "git@github.com:acme/project.git\n"; }
                    if (args[0] === "branch") { return "feature/context-routing\n"; }
                    if (args[0] === "rev-parse" && args[1] === "HEAD") { return "abc123\n"; }
                    return "";
                },
                now: new Date("2026-07-14T12:00:00.000Z"),
            });

            expect(manifest).toMatchObject({
                repository: "acme/project",
                branch: "feature/context-routing",
                head: "abc123",
                generated_at: "2026-07-14T12:00:00.000Z",
            });
            expect(calls).toHaveLength(6);
            expect(calls.every((call) => call.cwd === root)).toBe(true);
            expect(manifest.worktree).toEqual({
                staged_sha256: EMPTY_SHA256,
                unstaged_sha256: EMPTY_SHA256,
                untracked_sha256: EMPTY_SHA256,
                combined_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
            });
        } finally {
            rmSync(root, {force: true, recursive: true});
        }
    });

    it("hashes empty, unstaged, staged and non-ignored untracked worktrees deterministically", () => {
        const repo = makeGitRepo();
        try {
            const empty = getWorktreeFingerprint({cwd: repo});
            expect(empty.staged_sha256).toBe(EMPTY_SHA256);
            expect(empty.unstaged_sha256).toBe(EMPTY_SHA256);
            expect(empty.untracked_sha256).toBe(EMPTY_SHA256);

            writeFileSync(path.join(repo, "tracked.txt"), "unstaged\n");
            const unstaged = getWorktreeFingerprint({cwd: repo});
            expect(unstaged.unstaged_sha256).not.toBe(empty.unstaged_sha256);
            expect(unstaged.staged_sha256).toBe(empty.staged_sha256);

            git(repo, "add", "tracked.txt");
            const staged = getWorktreeFingerprint({cwd: repo});
            expect(staged.staged_sha256).not.toBe(empty.staged_sha256);
            expect(staged.unstaged_sha256).toBe(empty.unstaged_sha256);

            writeFileSync(path.join(repo, "untracked.txt"), "untracked secret-shaped text\n");
            const untracked = getWorktreeFingerprint({cwd: repo});
            expect(untracked.untracked_sha256).not.toBe(empty.untracked_sha256);
            expect(untracked.combined_sha256).not.toBe(staged.combined_sha256);
            expect(JSON.stringify(untracked)).not.toContain("untracked secret-shaped text");
        } finally {
            rmSync(repo, {recursive: true, force: true});
        }
    });

    it("hashes untracked files relative to the repository root from any cwd", () => {
        const repo = makeGitRepo();
        try {
            const sub = path.join(repo, "sub");
            mkdirSync(sub);
            writeFileSync(path.join(sub, "sub.txt"), "sub\n");
            git(repo, "add", "sub/sub.txt");
            git(repo, "commit", "--quiet", "-m", "add sub");
            writeFileSync(path.join(repo, "root-new.txt"), "root untracked\n");
            writeFileSync(path.join(sub, "sub-new.txt"), "sub untracked\n");

            const fromRoot = getWorktreeFingerprint({cwd: repo});
            const fromSub = getWorktreeFingerprint({cwd: sub});

            expect(fromSub).toEqual(fromRoot);
            expect(fromSub.untracked_sha256).not.toBe(EMPTY_SHA256);
        } finally {
            rmSync(repo, {recursive: true, force: true});
        }
    });

    it("verify checks git metadata and worktree fingerprint", () => {
        const repo = makeGitRepo();
        try {
            const manifest = enrichContextManifest({
                ...validManifest,
                repository: "",
                branch: "",
                head: "",
            }, {cwd: repo});
            expect(verifyContextManifest(manifest, repo)).toMatchObject({valid: true, errors: [], checks: {git: "matched", profile: "matched", sources: "no-reads"}});

            const metadataStale = verifyContextManifest({...manifest, branch: "other-branch", head: "0".repeat(64)}, repo);
            expect(metadataStale.valid).toBe(false);
            expect(metadataStale.errors.some((error) => error.startsWith("branch:"))).toBe(true);
            expect(metadataStale.errors.some((error) => error.startsWith("head:"))).toBe(true);

            writeFileSync(path.join(repo, "untracked.txt"), "changed\n");
            const stale = verifyContextManifest(manifest, repo);
            expect(stale.valid).toBe(false);
            expect(stale.errors.some((error) => error.startsWith("worktree.untracked_sha256:"))).toBe(true);
            expect(stale.errors.some((error) => error.startsWith("worktree.combined_sha256:"))).toBe(true);
            expect(readFileSync(path.join(repo, "untracked.txt"), "utf8")).toBe("changed\n");
        } finally {
            rmSync(repo, {recursive: true, force: true});
        }
    });

    it("verifies a manifest through the CLI and rejects a changed worktree", () => {
        const repo = makeGitRepo();
        const manifestPath = path.join(os.tmpdir(), `context-manifest-${process.pid}-${Date.now()}.json`);
        try {
            const manifest = enrichContextManifest({
                ...validManifest,
                repository: "",
                branch: "",
                head: "",
            }, {cwd: repo});
            writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);

            const current = spawnSync(process.execPath, [MANIFEST_TOOL, "verify", manifestPath], {
                cwd: repo,
                encoding: "utf8",
            });
            expect(current.status).toBe(0);
            expect(current.stdout).toContain("git=matched profile=matched sources=no-reads");

            writeFileSync(path.join(repo, "untracked.txt"), "drift\n");
            const stale = spawnSync(process.execPath, [MANIFEST_TOOL, "verify", manifestPath], {
                cwd: repo,
                encoding: "utf8",
            });
            expect(stale.status).not.toBe(0);
            expect(stale.stderr).toContain("worktree.untracked_sha256");
        } finally {
            rmSync(manifestPath, {force: true});
            rmSync(repo, {recursive: true, force: true});
        }
    });
});

describe("manifest v2", () => {
    const file = {origin: "project", path: "tracked.txt", kind: "rules", status: "full"};
    const section = (status, ...headings) => ({...file, status, section: headings});
    const v2 = sources => ({
        version: 2, role: "primary", stack_profile: "generic", active_overrides: [], constraints: [],
        repository: "local/test", branch: "main", head: "abc", worktree: validManifest.worktree,
        generated_at: "2026-12-18T00:00:00Z", sources,
    });

    it("separates file, contained headings, siblings and origins", () => {
        const five = section("full", "5");
        const nested = section("omitted", "5", "5.1");
        for (const sources of [[file, nested], [five, nested], [nested, five],
            [five, section("missing", "6")], [file, {...file, path: "./tracked.txt"}],
            [five, section("partial", " 5 ")]]) {
            expect(validateContextManifest(v2(sources)).valid).toBe(false);
        }
        for (const sources of [[], [five, section("omitted", "6")], [five, {...file, status: "partial"}],
            [file, {...file, origin: "skills"}]]) {
            expect(validateContextManifest(v2(sources)).valid).toBe(true);
        }
        expect(renderContextManifestSummary(v2([five]))).toContain("Completeness and personal reads are not verified");
    });

    it("rejects malformed entries, legacy fields, globs and paths outside either root", () => {
        for (const patch of [{section: []}, {section: [""]}, {section: "5"}, {status: "read"}, {origin: "other"},
            {kind: "code"}, {contents: "private"}, ...["../other", "/tmp/file", "D:/file", "x/../../file", "docs/*.md", "MAIN_DOC"].map(path => ({path}))]) {
            expect(validateContextManifest(v2([{...file, ...patch}])).valid).toBe(false);
        }
        for (const patch of [{role: "context-refresher"}, {rules: []}, {omitted: []}, {already_read: []}, {documentation: []}]) {
            expect(validateContextManifest({...v2([]), ...patch}).valid).toBe(false);
        }
        const secret = "ghp_example_secret_value";
        const result = validateContextManifest(v2([section("full", "GH_TOKEN=" + secret)]));
        expect(result.valid).toBe(false);
        expect(result.errors.join()).not.toContain(secret);
    });

    it("rejects older manifests before Git verification and leaves the output untouched", () => {
        const repo = makeGitRepo();
        try {
            const file = path.join(repo, "old.json");
            const old = JSON.stringify({...validManifest, version: 1});
            writeFileSync(file, old);
            const result = verifyContextManifest(JSON.parse(old), repo);
            expect(result.valid).toBe(false);
            expect(result.checks).toBeUndefined();
            for (const command of ["validate", "summary", "verify", "write"]) {
                const args = command === "write" ? ["write", "--output", file] : [command, file];
                const run = spawnSync(process.execPath, [MANIFEST_TOOL, ...args], {cwd: repo, input: old, encoding: "utf8"});
                expect(run.status).toBe(1);
                expect(run.stderr).toContain("MANIFEST_REGENERATION_REQUIRED");
                expect(run.stdout).toBe("");
            }
            expect(readFileSync(file, "utf8")).toBe(old);
        } finally { rmSync(repo, {recursive: true, force: true}); }
    });

    it("requires the current override identifier and the PHP profile", () => {
        const php = {...validManifest, stack_profile: "php-symfony-postgres"};
        expect(validateContextManifest({...php, active_overrides: ["cqrsMonolith"]}).valid).toBe(true);
        expect(validateContextManifest({...validManifest, active_overrides: ["cqrsMonolith"]}).valid).toBe(false);
        expect(validateContextManifest({...php, active_overrides: ["CQRS_MONOLITH_STANDARD_OVERRIDES=1"]}).valid).toBe(false);
    });

    it("does not infer completeness from an empty list or accept an unreadable Git state", () => {
        const repo = makeGitRepo();
        try {
            const manifest = createContextManifest({sources: [], constraints: []}, repo);
            expect(verifyContextManifest(manifest, repo).checks.sources).toBe("no-reads");
            unlinkSync(path.join(repo, ".git/HEAD"));
            expect(verifyContextManifest(manifest, repo)).toMatchObject({valid: false, checks: {git: "failed"}});
        } finally { rmSync(repo, {recursive: true, force: true}); }
    });

    it("uses the external installation with B's local document override and invalidates the previous read", () => {
        const repo = makeGitRepo();
        try {
            writeFileSync(path.join(repo, ".gitignore"), "*.local.json\n");
            writeFileSync(path.join(repo, "local.md"), "# Local\n");
            writeSharedSettings(repo, {documentation: {MAIN_DOC: "tracked.txt", MODULE_DOCS_GLOB: "docs/*/README.md"}});
            const read = key => execFileSync(process.execPath, [path.join(path.dirname(MANIFEST_TOOL), "shared-settings.mjs"), key],
                {cwd: path.join(repo, ".agents"), encoding: "utf8"}).trim();
            const refresh = () => createContextManifest({constraints: [], sources: [
                {...file, kind: "documentation", path: read("documentation.MAIN_DOC")},
            ]}, repo);
            const first = refresh();
            expect(first.sources[0].path).toBe("tracked.txt");
            const local = writeSharedSettings(repo, {documentation: {MAIN_DOC: "local.md"}}, true);
            expect(verifyContextManifest(first, repo).checks).toEqual({git: "matched", profile: "matched", sources: "failed"});
            expect(read("documentation.MODULE_DOCS_GLOB")).toBe("docs/*/README.md");
            const second = refresh();
            expect(second.sources[0].path).toBe("local.md");
            expect(verifyContextManifest(second, repo).valid).toBe(true);
            unlinkSync(local);
            expect(verifyContextManifest(first, repo).valid).toBe(true);
        } finally { rmSync(repo, {recursive: true, force: true}); }
    });

    it("checks external installation and ignored project files independently of Git", () => {
        const repo = makeGitRepo();
        try {
            const skills = {...file, origin: "skills", path: "_shared/references/runtime-core.md"};
            symlinkSync(path.dirname(MANIFEST_TOOL), path.join(repo, "escape"));
            for (const name of ["escape/context-manifest.mjs", "escape/absent", "escape/../tracked.txt"]) {
                expect(validateContextManifest(v2([{...file, path: name}]), repo).valid).toBe(false);
            }
            writeFileSync(path.join(repo, ".gitignore"), "ignored.md\n*.local.json\n");
            writeFileSync(path.join(repo, "ignored.md"), "present");
            const manifest = createContextManifest({constraints: [], sources: [
                skills, {...file, path: "ignored.md", status: "partial"}, {...file, path: "absent", status: "missing"},
            ]}, repo);
            expect(verifyContextManifest(manifest, repo).valid).toBe(true);
            expect(manifest.sources[0].sha256).toMatch(/^[a-f0-9]{64}$/);
            unlinkSync(path.join(repo, "ignored.md"));
            expect(verifyContextManifest(manifest, repo).checks).toEqual({git: "matched", profile: "matched", sources: "failed"});
            const local = writeSharedSettings(repo, {project: {stackProfile: "php-symfony-postgres"}}, true);
            expect(verifyContextManifest(manifest, repo).checks).toEqual({git: "matched", profile: "changed", sources: "failed"});
            const php = createContextManifest({constraints: [], sources: [skills]}, repo);
            writeSharedSettings(repo, {project: {stackProfile: "php-symfony-postgres", standards: {cqrsMonolith: true}}}, true);
            expect(verifyContextManifest(php, repo).checks.profile).toBe("changed");
            expect(createContextManifest({constraints: [], sources: [skills]}, repo).active_overrides)
                .toEqual(["cqrsMonolith"]);
            unlinkSync(local);
            expect(verifyContextManifest(manifest, repo).checks.profile).toBe("matched");
        } finally { rmSync(repo, {recursive: true, force: true}); }
    });
});
