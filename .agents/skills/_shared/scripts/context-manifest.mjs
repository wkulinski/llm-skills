#!/usr/bin/env node
import crypto from "node:crypto";
import {accessSync, constants, realpathSync, statSync, lstatSync, readFileSync, readlinkSync, writeFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync, spawnSync} from "./file-process.mjs";

import {isMainModule} from "./is-main-module.mjs";
import {requireRepositoryRoot} from "./repo-root.mjs";
import {formatSecretValidationErrors} from "./secret-detector.mjs";

const REQUIRED_KEYS = [
    "version",
    "role",
    "repository",
    "branch",
    "head",
    "stack_profile",
    "active_overrides",
    "constraints",
    "worktree",
];

const ROLES = new Set(["primary", "context-refresher"]);
const STACK_PROFILES = new Set(["generic", "php-symfony-postgres"]);
const PATH_KEYS = ["rules", "documentation", "already_read", "omitted"];
const WORKTREE_HASH_KEYS = ["staged_sha256", "unstaged_sha256", "untracked_sha256", "combined_sha256"];
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
function gitValue(args, execFile = execFileSync, cwd = process.cwd()) {
    try {
        return String(execFile("git", args, {cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]})).trim();
    } catch {
        return "";
    }
}

function gitOutput(args, {cwd, execFile}) {
    // Canonical binary diffs from large refactors can exceed Node's 1 MiB default.
    return String(execFile("git", args, {cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024}));
}

function sha256(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function canonicalDiffHash(args, context) {
    return sha256(gitOutput(args, context));
}

function canonicalUntrackedHash({cwd, execFile}) {
    const listed = gitOutput(["ls-files", "--others", "--exclude-standard", "-z", "--"], {cwd, execFile});
    const relativePaths = [...new Set(listed.split("\0").filter(Boolean))].sort();
    const representation = crypto.createHash("sha256");

    for (const relativePath of relativePaths) {
        const absolutePath = path.resolve(cwd, relativePath);
        const stats = lstatSync(absolutePath);
        representation.update(`path:${relativePath}\0mode:${stats.mode & 0o7777}\0`);
        if (stats.isSymbolicLink()) {
            representation.update(`link:${readlinkSync(absolutePath)}\0`);
        } else if (stats.isFile()) {
            representation.update(readFileSync(absolutePath));
            representation.update("\0");
        } else {
            throw new Error(`Unsupported untracked entry type: ${relativePath}`);
        }
    }

    return representation.digest("hex");
}

export function getWorktreeFingerprint({cwd = process.cwd(), execFile = execFileSync} = {}) {
    const context = {cwd: requireRepositoryRoot(cwd), execFile};
    const staged_sha256 = canonicalDiffHash([
        "diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--",
    ], context);
    const unstaged_sha256 = canonicalDiffHash([
        "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--",
    ], context);
    const untracked_sha256 = canonicalUntrackedHash(context);
    const combined_sha256 = sha256([
        "worktree-fingerprint-v2",
        staged_sha256,
        unstaged_sha256,
        untracked_sha256,
    ].join("\0"));

    return {staged_sha256, unstaged_sha256, untracked_sha256, combined_sha256};
}

function normalizeRepository(value) {
    return String(value ?? "")
        .trim()
        .replace(/^git@[^:]+:/, "")
        .replace(/^https?:\/\/[^/]+\//, "")
        .replace(/\.git$/, "");
}

/** Origin remote when present; otherwise a local identifier from the repository root name. */
function repositoryIdentity(execFile, cwd) {
    const origin = normalizeRepository(gitValue(["remote", "get-url", "origin"], execFile, cwd));
    if (origin) { return origin; }
    const toplevel = gitValue(["rev-parse", "--show-toplevel"], execFile, cwd);
    return toplevel ? `local/${path.basename(toplevel)}` : "";
}

export function enrichContextManifest(manifest, {execFile = execFileSync, now = new Date(), cwd = process.cwd()} = {}) {
    const repositoryRoot = requireRepositoryRoot(cwd);
    return {
        ...manifest,
        version: manifest.version ?? 2,
        repository: manifest.repository || repositoryIdentity(execFile, repositoryRoot),
        branch: manifest.branch || gitValue(["branch", "--show-current"], execFile, repositoryRoot) || "detached",
        head: manifest.head || gitValue(["rev-parse", "HEAD"], execFile, repositoryRoot),
        worktree: getWorktreeFingerprint({cwd: repositoryRoot, execFile}),
        generated_at: manifest.generated_at || now.toISOString(),
    };
}

function isStringArray(value) {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const SKILLS_ROOT = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const ENV_LOADER = fileURLToPath(new URL("./env-load.sh", import.meta.url));
const CQRS = "CQRS_MONOLITH_STANDARD_OVERRIDES=1";
const READ = new Set(["full", "partial"]);

function currentContextProfile(cwd) {
    const script = `source "$1" || exit 1
ensure_repo_env_loaded "$2" >/dev/null || exit 1
resolve_stack_profile "$2" || exit 1
if [ "\${CQRS_MONOLITH_STANDARD_OVERRIDES:-0}" = 1 ]; then echo "${CQRS}"; fi`;
    const result = spawnSync("bash", ["-c", script, "manifest", ENV_LOADER, cwd], {cwd, encoding: "utf8"});
    const [stack_profile, ...active_overrides] = (result.stdout ?? "").trim().split("\n");
    if (result.status !== 0 || !STACK_PROFILES.has(stack_profile)
        || active_overrides.some(value => value !== CQRS)) {
        throw new Error("Cannot resolve project profile or CQRS override through env-load.sh");
    }
    return {stack_profile, active_overrides};
}

function normalizePath(value) {
    if (typeof value !== "string" || !value || value !== value.trim() || value.startsWith("~")
        || path.win32.isAbsolute(value) || /[\\:*?{}\[\]#\r\n\0]/u.test(value)) {
        throw new Error("expected a relative file path");
    }
    const normalized = path.posix.normalize(value);
    if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.endsWith("/")
        || /^[A-Z][A-Z0-9_]*_[A-Z0-9_]+$/.test(normalized)) {
        throw new Error("invalid source path");
    }
    return normalized;
}

// Check every existing prefix, including symlinks before a missing leaf.
function sourcePath(root, value) {
    const normalized = normalizePath(value);
    let current = root;
    for (const part of value.split("/")) {
        current = path.resolve(current, part);
        if (!inside(root, current)) { throw new Error("path escapes source root"); }
        let stat;
        try { stat = lstatSync(current); }
        catch (error) {
            if (error.code === "ENOENT") { continue; }
            throw new Error("cannot inspect source path");
        }
        if (stat.isSymbolicLink()) {
            try { current = realpathSync(current); }
            catch { throw new Error("unresolved source symlink"); }
            if (!inside(root, current)) { throw new Error("symlink escapes source root"); }
        }
    }
    if (value.split("/").includes("..") && current !== path.resolve(root, normalized)) {
        throw new Error("ambiguous path through symlink");
    }
    return current;
}

function inside(root, file) {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function contains(parent, child) {
    return parent.every((heading, i) => heading === child[i]);
}

function sourceRoots(cwd) {
    return {project: realpathSync(requireRepositoryRoot(cwd)), skills: SKILLS_ROOT};
}

function validateSources(sources, cwd, errors) {
    if (!Array.isArray(sources)) { errors.push("sources must be an array"); return; }
    const roots = sourceRoots(cwd);
    const files = new Map();
    for (const [index, source] of sources.entries()) {
        const label = `sources[${index}]`;
        if (!source || !["project", "skills"].includes(source.origin)
            || !["rules", "documentation"].includes(source.kind)
            || !["full", "partial", "missing", "omitted"].includes(source.status)
            || Object.keys(source).some(key => !["origin", "path", "section", "kind", "status", "sha256"].includes(key))
            || ("sha256" in source && (!READ.has(source.status) || typeof source.sha256 !== "string" || !SHA256_PATTERN.test(source.sha256)))) {
            errors.push(`${label}: invalid source schema`);
            continue;
        }
        const section = source.section === undefined ? [] : source.section;
        if (!isStringArray(section) || (source.section !== undefined && section.length === 0)
            || section.some(title => !title.trim() || /[\r\n]/.test(title))) {
            errors.push(`${label}: section must be a nonempty heading path`);
            continue;
        }
        let file;
        try { file = sourcePath(roots[source.origin], source.path); }
        catch (error) { errors.push(`${label}: ${error.message}`); continue; }
        const key = source.origin + ":" + file;
        const previous = files.get(key) ?? [];
        const headings = section.map(title => title.trim().normalize("NFC"));
        for (const prior of previous) {
            const parent = contains(prior.headings, headings);
            const child = contains(headings, prior.headings);
            if (parent && child) { errors.push(`${label}: duplicate scope`); }
            if ((prior.status === "missing" && READ.has(source.status))
                || (source.status === "missing" && READ.has(prior.status))) {
                errors.push(`${label}: missing file conflicts with read`);
            }
            if ((parent && prior.status === "full" && source.status === "omitted")
                || (child && source.status === "full" && prior.status === "omitted")) {
                errors.push(`${label}: omitted scope inside full read`);
            }
        }
        previous.push({headings, status: source.status});
        files.set(key, previous);
    }
}

export function validateContextManifest(manifest, cwd = process.cwd()) {
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
        return {valid: false, errors: ["manifest must be an object"]};
    }

    const errors = REQUIRED_KEYS
        .filter((key) => !(key in manifest))
        .map((key) => `missing key: ${key}`);

    const legacy = manifest.version === 1;
    if (!legacy && manifest.version !== 2) { errors.push("version must be 1 or 2"); }
    if (!legacy) {
        if (manifest.role !== "primary") { errors.push("v2 role must be primary"); }
        if (Object.keys(manifest).some(key => ![...REQUIRED_KEYS, "sources", "generated_at"].includes(key))) {
            errors.push("unexpected or legacy field in v2 manifest");
        }
        if (typeof manifest.generated_at !== "string" || !Number.isFinite(Date.parse(manifest.generated_at))) {
            errors.push("generated_at must be a timestamp");
        }
        if (isStringArray(manifest.active_overrides) && manifest.active_overrides.length
            && (manifest.stack_profile !== "php-symfony-postgres" || manifest.active_overrides.length !== 1
                || manifest.active_overrides[0] !== CQRS)) { errors.push("invalid active_overrides"); }
        try { validateSources(manifest.sources, cwd, errors); }
        catch { errors.push("cannot establish project root"); }
    } else if ("sources" in manifest) { errors.push("v1 cannot contain sources"); }
    if (legacy && !ROLES.has(manifest.role)) { errors.push("role must be primary or context-refresher"); }
    if (!STACK_PROFILES.has(manifest.stack_profile)) {
        errors.push("stack_profile must be generic or php-symfony-postgres (result of resolve_stack_profile)");
    }
    for (const key of ["repository", "branch", "head"]) {
        if (typeof manifest[key] !== "string" || manifest[key].trim() === "") {
            errors.push(`${key} must be a non-empty string`);
        }
    }
    for (const key of ["active_overrides", "constraints", ...(legacy ? PATH_KEYS : [])]) {
        if (!isStringArray(manifest[key])) {
            errors.push(`${key} must be an array of strings`);
        }
    }

    if (typeof manifest.worktree !== "object" || manifest.worktree === null || Array.isArray(manifest.worktree)) {
        errors.push("MANIFEST_REGENERATION_REQUIRED: regenerate the manifest with context-manifest.mjs write before prepare");
        errors.push("worktree must be an object");
    } else {
        if (!legacy && Object.keys(manifest.worktree).some(key => !WORKTREE_HASH_KEYS.includes(key))) {
            errors.push("unexpected worktree field");
        }
        for (const key of WORKTREE_HASH_KEYS) {
            if (typeof manifest.worktree[key] !== "string" || !SHA256_PATTERN.test(manifest.worktree[key])) {
                errors.push(`worktree.${key} must be a lowercase sha256 hash`);
            }
        }
    }

    for (const key of PATH_KEYS) {
        if (isStringArray(manifest[key]) && manifest[key].some((value) => value.startsWith("/") || value.startsWith("~"))) {
            errors.push(`${key} must contain repo-relative paths`);
        }
    }

    if (legacy && isStringArray(manifest.already_read) && isStringArray(manifest.omitted)) {
        const read = new Set(manifest.already_read.map(value => path.posix.normalize(value)));
        if (manifest.omitted.some(value => read.has(path.posix.normalize(value)))) {
            errors.push("MANIFEST_REGENERATION_REQUIRED: already_read conflicts with omitted");
        }
    }

    if ("issue" in manifest || "issue_comments" in manifest || "document_contents" in manifest) {
        errors.push("manifest must not contain issue/comments/document contents");
    }

    errors.push(...formatSecretValidationErrors("manifest", manifest));

    return {valid: errors.length === 0, errors};
}

function sourceErrors(manifest, cwd, recordHashes = false) {
    const errors = [];
    const roots = sourceRoots(cwd);
    for (const [index, source] of manifest.sources.entries()) {
        if (!READ.has(source.status)) { continue; }
        try {
            const file = sourcePath(roots[source.origin], source.path);
            if (!statSync(file).isFile()) { throw new Error("not a file"); }
            accessSync(file, constants.R_OK);
            if (source.sha256 || (recordHashes && source.origin === "skills")) {
                const hash = sha256(readFileSync(file));
                if (source.sha256 && hash !== source.sha256) {
                    errors.push(`sources[${index}]: content changed`);
                } else if (recordHashes) { source.sha256 = hash; }
            }
        } catch { errors.push(`sources[${index}]: read source unavailable`); }
    }
    return errors;
}

export function createContextManifest(input, cwd = process.cwd()) {
    const root = requireRepositoryRoot(cwd);
    const profile = currentContextProfile(root);
    // A benchmark template may describe a different project and checkout.
    const manifest = enrichContextManifest({
        ...input, ...profile, repository: "", branch: "", head: "", generated_at: undefined,
        role: input.role ?? "primary", sources: structuredClone(input.sources),
    }, {cwd: root});
    if (manifest.version !== 2) { throw new Error("MANIFEST_REGENERATION_REQUIRED: write requires v2"); }
    const validation = validateContextManifest(manifest, root);
    if (!validation.valid) { throw new Error(validation.errors.join("; ")); }
    const errors = sourceErrors(manifest, root, true);
    if (errors.length) { throw new Error(errors.join("; ")); }
    return manifest;
}

export function renderContextManifestSummary(manifest, verification = verifyContextManifest(manifest)) {
    if (!verification.checks) { throw new Error(verification.errors.join("; ")); }
    const {git, profile, sources} = verification.checks;
    return [
        `context-manifest v${manifest.version} (${manifest.role})`,
        `repository=${manifest.repository} branch=${manifest.branch} stack_profile=${manifest.stack_profile}`,
        `head=${manifest.head} overrides=${manifest.active_overrides.length} constraints=${manifest.constraints.length}`,
        `git=${git} profile=${profile} sources=${sources}`,
        manifest.version === 1 ? "legacy reads unconfirmed; regenerate v2 before discovery"
            : ["full", "partial", "omitted", "missing"].map(status =>
                `${status}=${manifest.sources.filter(source => source.status === status).length}`).join(" "),
        "Completeness and personal reads are not verified.",
    ].join("\n") + "\n";
}

function readJson(path) {
    const bytes = readFileSync(path, "utf8");
    try { return JSON.parse(bytes); }
    catch { throw new Error("Invalid manifest JSON"); }
}

function parseOutputPath(args) {
    const outputIndex = args.indexOf("--output");
    return outputIndex >= 0 ? args[outputIndex + 1] : "";
}

export function currentGitMetadata(cwd = process.cwd()) {
    return {
        repository: repositoryIdentity(execFileSync, cwd),
        branch: gitValue(["branch", "--show-current"], execFileSync, cwd) || "detached",
        head: gitValue(["rev-parse", "HEAD"], execFileSync, cwd),
    };
}

function gitErrors(manifest, cwd) {
    const current = currentGitMetadata(cwd);
    if (!current.repository || !current.head || !current.branch) {
        return ["cannot verify manifest: current git metadata is unavailable"];
    }

    const mismatches = ["repository", "branch", "head"]
        .filter((key) => manifest[key] && current[key] && manifest[key] !== current[key])
        .map((key) => `${key}: manifest=${manifest[key]} current=${current[key]}`);
    let currentWorktree;
    try {
        currentWorktree = getWorktreeFingerprint({cwd});
    } catch (error) {
        return [`cannot verify worktree fingerprint: ${error.message}`];
    }
    for (const key of WORKTREE_HASH_KEYS) {
        if (manifest.worktree[key] !== currentWorktree[key]) {
            mismatches.push(`worktree.${key}: manifest=${manifest.worktree[key]} current=${currentWorktree[key]}`);
        }
    }

    return mismatches;
}

export function verifyContextManifest(manifest, cwd = process.cwd()) {
    const validation = validateContextManifest(manifest, cwd);
    if (!validation.valid) { return validation; }
    const errors = gitErrors(manifest, cwd);
    const checks = {git: errors.length ? "failed" : "matched", profile: "unchecked", sources: "unconfirmed"};
    if (manifest.version === 2) {
        try {
            const profile = currentContextProfile(requireRepositoryRoot(cwd));
            if (manifest.stack_profile !== profile.stack_profile
                || manifest.active_overrides.join() !== profile.active_overrides.join()) {
                checks.profile = "changed";
                errors.push("profile: stack_profile or active_overrides changed");
            } else { checks.profile = "matched"; }
        } catch {
            checks.profile = "unavailable";
            errors.push("profile: configuration unavailable or invalid");
        }
        const issues = sourceErrors(manifest, cwd);
        const hasReads = manifest.sources.some(source => READ.has(source.status));
        checks.sources = issues.length ? "failed" : hasReads ? "available" : "no-reads";
        errors.push(...issues);
    }
    return {valid: errors.length === 0, errors, checks};
}

function main(argv) {
    const [command, inputPath] = argv;
    if (command === "validate" && inputPath) {
        const manifest = readJson(inputPath);
        const validation = validateContextManifest(manifest);
        if (!validation.valid) {
            process.stderr.write(`${validation.errors.join("\n")}\n`);
            return 1;
        }
        process.stdout.write(`context-manifest v${manifest.version}: schema valid\n`);
        return 0;
    }

    if (command === "write") {
        const outputPath = parseOutputPath(argv.slice(1));
        if (!outputPath) {
            process.stderr.write("write wymaga --output <manifest.json>\n");
            return 2;
        }
        let manifest;
        try {
            const input = JSON.parse(readFileSync(0, "utf8"));
            manifest = createContextManifest(input);
            if ((input.stack_profile !== undefined && input.stack_profile !== manifest.stack_profile)
                || (input.active_overrides !== undefined && JSON.stringify(input.active_overrides) !== JSON.stringify(manifest.active_overrides))) {
                throw new Error("profile: supplied configuration does not match project");
            }
        } catch (error) {
            process.stderr.write(error instanceof SyntaxError ? "Invalid manifest JSON\n" : error.message + "\n");
            return 1;
        }
        writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
        process.stdout.write(`${outputPath}\n`);
        return 0;
    }

    if ((command === "summary" || command === "verify") && inputPath) {
        const manifest = readJson(inputPath);
        const verification = verifyContextManifest(manifest);
        if (verification.checks) { process.stdout.write(renderContextManifestSummary(manifest, verification)); }
        if (!verification.valid) {
            process.stderr.write(`${verification.errors.join("\n")}\n`);
            return 1;
        }
        return 0;
    }

    process.stderr.write("Usage: context-manifest.mjs validate <manifest.json> | write --output <manifest.json> | summary <manifest.json> | verify <manifest.json>\n");
    return 2;
}

if (isMainModule(import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
}
