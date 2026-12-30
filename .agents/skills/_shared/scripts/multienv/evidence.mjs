import {AsyncLocalStorage} from "node:async_hooks";
import {createHash, randomUUID} from "node:crypto";
import {closeSync, openSync, chmodSync, constants, copyFileSync, createReadStream, createWriteStream,
    lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync} from "node:fs";
import {spawn, spawnSync} from "node:child_process";
import path from "node:path";
import {Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import * as zlib from "node:zlib";
import {installationFile} from "./installation.mjs";
import {phase} from "./progress.mjs";
import {assertLocksHeld, assertNotAborted, taskLockLifelines, trackChild} from "./signals.mjs";
import {composerReady, dependencyWriterProtocol, installerInputs, qualifyInstaller} from "./installers.mjs";

const VERSION = 5;
const ARTIFACT_VERSION = 3;
const METADATA = "var/agent/dependency-evidence";
const OWNERSHIP = "var/agent/dependency-ownership";
const writer = new AsyncLocalStorage();
export function readWriter() {
    const source = readFileSync(installationFile("multienv/assets/dependency-writer.sh"), "utf8");
    if (!source.trim()) { throw new Error("Empty Multienv dependency-writer.sh"); }
    return source;
}
export const withDependencyWriter = action => writer.run(readWriter(), action);
const checkedWriter = () => writer.getStore() ?? readWriter();
const missing = error => ["ENOENT", "ENOTDIR"].includes(error.code);
const hash = value => createHash("sha256").update(value).digest("hex");
const digest = value => hash(JSON.stringify(value));
const sorted = entries => entries.sort(([left], [right]) => left.localeCompare(right));
const busy = () => new Error("Dependency output is busy. Stop the active installer or watcher and retry.");

export const dependencyUser = () => `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;

function stat(filename) {
    try { return lstatSync(filename); }
    catch (error) { if (missing(error)) { return null; } throw error; }
}

// Walk declared paths without following directory symlinks into mutable data
// outside the worktree or into another result.
function at(root, relative) {
    let filename = root;
    const parts = relative.split("/");
    for (const part of parts.slice(0, -1)) {
        filename = path.join(filename, part);
        const parent = stat(filename);
        if (parent && !parent.isDirectory()) { return {safe: false, stat: null}; }
    }
    filename = path.join(root, relative);
    return {safe: true, stat: stat(filename), filename};
}

function smallFile(filename) {
    const entry = stat(filename);
    return entry?.isFile() && entry.size <= 1024 ? readFileSync(filename, "utf8") : null;
}

function readRecord(filename) {
    try { return JSON.parse(smallFile(filename)); }
    catch (error) { if (error instanceof SyntaxError) { return null; } throw error; }
}

function filenameFilter(pattern) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
    return new RegExp(`^${escaped}$`);
}

function inputDigest(root, declaration, contract) {
    const entries = [];
    function collect(relative, include, entry) {
        if (!entry) {
            if (!include) { entries.push([relative, null]); }
            return true;
        }
        if (entry.isDirectory()) {
            return readdirSync(path.join(root, relative), {withFileTypes: true})
                .every(child => collect(`${relative}/${child.name}`, include, child));
        }
        if (include && !include.some(pattern => pattern.test(path.basename(relative)))) { return true; }
        if (!entry.isFile()) { return false; }
        entries.push([relative, hash(readFileSync(path.join(root, relative)))]);
        return true;
    }
    for (const input of installerInputs(root, declaration)) {
        const source = at(root, input.path);
        if (!source.safe || !collect(input.path, input.include?.map(filenameFilter), source.stat)) { return null; }
    }
    return digest([VERSION, contract, declaration, sorted(entries)]);
}

function supportsWriter(root, declaration) {
    return declaration.wrappers.every(wrapper => {
        const entry = at(root, wrapper.path);
        if (!entry.safe || !entry.stat?.isFile()) { return false; }
        const source = readFileSync(entry.filename, "utf8");
        if (wrapper.protocol === dependencyWriterProtocol && wrapper.marker === "dependency-invalidate"
            && /(?:^|\s)--dependency-write(?:\s|$)/m.test(source)) {
            return !source.includes("dependency-invalidate") && !source.includes("DEPENDENCY_WRITER_PROTOCOL");
        }
        return source.includes(wrapper.marker) && (wrapper.protocol === undefined
            || wrapper.protocol === dependencyWriterProtocol && source.includes("multienv/assets/dependency-writer.sh")
            && [...source.matchAll(/[A-Z_]*DEPENDENCY_WRITER_PROTOCOL\s*=\s*["']?(\d+)/g)].every(match => Number(match[1]) === dependencyWriterProtocol));
    });
}

function outputsEmpty(root, outputs) {
    return outputs.every(relative => {
        const entry = at(root, relative);
        return entry.safe && (!entry.stat || entry.stat.isDirectory() && readdirSync(entry.filename).length === 0);
    });
}

function walkResults(root, declaration, workingDirectory, visit = () => null) {
    const allowed = declaration.allowedSymlinkTargets.map(relative => path.join(root, relative));
    function walk(relative, entry) {
        assertNotAborted();
        const filename = path.join(root, relative);
        if (entry.isSymbolicLink()) {
            const link = readlinkSync(filename);
            if (path.posix.isAbsolute(link) && !link.startsWith(`${workingDirectory}/`)) {
                throw new Error("Nonportable dependency result link.");
            }
            const target = path.posix.isAbsolute(link)
                ? path.resolve(root, path.posix.relative(workingDirectory, link))
                : path.resolve(path.dirname(filename), link);
            if (!allowed.some(base => target === base || target.startsWith(`${base}${path.sep}`))) {
                throw new Error("Nonportable dependency result link.");
            }
            visit(relative, entry, link);
        } else if (entry.isDirectory()) {
            visit(relative, entry);
            for (const child of readdirSync(filename, {withFileTypes: true})) {
                walk(path.join(relative, child.name), child);
            }
        } else if (entry.isFile()) { visit(relative, entry); }
        else { throw new Error("Unsupported dependency result entry."); }
    }
    for (const relative of declaration.sharedDirectories) {
        const entry = at(root, relative).stat;
        if (!entry || !entry.isDirectory() && !entry.isFile()) { throw new Error("Unsupported dependency result root."); }
        walk(relative, entry);
    }
}

function copyResults(source, destination, declaration, workingDirectory) {
    const directories = [];
    walkResults(source, declaration, workingDirectory, (relative, entry, link) => {
        const from = path.join(source, relative), to = path.join(destination, relative);
        mkdirSync(path.dirname(to), {recursive: true, mode: 0o700});
        if (entry.isDirectory()) {
            mkdirSync(to, {mode: 0o700});
            directories.push([to, lstatSync(from).mode & 0o777]);
        } else if (entry.isFile()) { copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE); }
        else { symlinkSync(link, to); }
    });
    for (const [directory, mode] of directories.reverse()) { chmodSync(directory, mode); }
}

let available = null;
function archiveEncoding() {
    if (available === null) {
        // This is an optional cache capability, never a bootstrap dependency.
        available = Boolean(process.platform === "linux"
            && spawnSync("tar", ["--version"], {encoding: "utf8"}).stdout?.startsWith("tar (GNU tar)")
            && spawnSync("setpriv", ["--help"], {encoding: "utf8"}).stdout?.includes("--pdeathsig"));
    }
    return available ? (typeof zlib.createZstdCompress === "function" ? "tar.zst" : "tar") : null;
}

async function tar(args, transfer) {
    assertNotAborted();
    // setpriv execs the shell, which checks the parent-death setup race before
    // execing tar. There is one native task, no compressor grandchildren.
    const child = trackChild(spawn("setpriv", ["--pdeathsig", "KILL", "sh", "-c",
        "test \"$PPID\" = \"$1\" || exit 1; shift; exec \"$@\"", "dependency-archive", String(process.pid), "tar", ...args],
    {stdio: ["pipe", "pipe", "pipe", ...taskLockLifelines()]}));
    let diagnostic = "";
    child.stderr.on("data", data => { diagnostic = (diagnostic + data).slice(-4096); });
    const closed = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => code === 0 ? resolve() : reject(new Error(`Dependency archive failed (${code ?? signal}): ${diagnostic}`)));
    });
    const stop = () => child.kill("SIGKILL");
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    let transferred;
    try { transferred = transfer(child); await Promise.all([closed, transferred]); assertNotAborted(); }
    catch (error) {
        child.kill("SIGKILL");
        // Process exit can fail before compression or its file stream finishes.
        // Keep the caller's leases until both sides of the pipeline settle.
        await Promise.allSettled([closed, transferred]);
        assertNotAborted();
        throw error;
    } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}

async function packDependencyArchive(root, filename, outputs, encoding) {
    if (!["tar", "tar.zst"].includes(encoding) || !archiveEncoding()) { throw new Error("Archive capability unavailable."); }
    const hash = createHash("sha256"); let bytes = 0;
    const checksum = new Transform({transform(chunk, _, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); }});
    await tar(["-c", "-f", "-", "-C", root, "--format=gnu", "--hard-dereference", "--", ...outputs], child => {
        child.stdin.end();
        return pipeline(child.stdout, ...(encoding === "tar.zst" ? [zlib.createZstdCompress({chunkSize: 1024 * 1024})] : []), checksum,
            createWriteStream(filename, {flags: "wx", mode: 0o600}));
    });
    return {encoding, bytes, sha256: hash.digest("hex")};
}

async function unpackDependencyArchive(filename, root, record) {
    if (!["tar", "tar.zst"].includes(record.encoding) || !archiveEncoding()
        || record.encoding === "tar.zst" && typeof zlib.createZstdDecompress !== "function") { throw new Error("Archive capability unavailable."); }
    // Verify the single immutable payload before any extraction. The cache
    // record is small; there is no inventory or second dependency tree.
    const payload = lstatSync(filename);
    if (!payload.isFile() || payload.size !== record.bytes) { throw new Error("Dependency archive size changed."); }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(filename, {highWaterMark: 1024 * 1024})) { assertNotAborted(); hash.update(chunk); }
    if (hash.digest("hex") !== record.sha256) { throw new Error("Dependency archive checksum changed."); }
    // Consume padding through producer EOF so an early tar exit cannot break the input pipeline.
    await tar(["-x", "-f", "-", "-C", root, "--ignore-zeros", "--no-same-owner", "--same-permissions", "--touch", "--delay-directory-restore"], child => {
        child.stdout.resume();
        return pipeline(createReadStream(filename, {highWaterMark: 1024 * 1024}), ...(record.encoding === "tar.zst" ? [zlib.createZstdDecompress({chunkSize: 1024 * 1024})] : []), child.stdin);
    });
}

const OWNER_ROOTS = `set -eu
uid=$1 gid=$2
shift 2
for dir do [ -d "$dir" ] && [ ! -L "$dir" ] || exit 74; done`;
const OWNER_CHECK = `${OWNER_ROOTS}
bad="$(find "$@" \\( ! -user "$uid" -o ! -group "$gid" \\) -print -quit)" || exit 74
if [ -z "$bad" ]; then printf owned; else printf mismatch; fi`;
const OWNER_REPAIR = `${OWNER_ROOTS}
chown -hR -- "$uid:$gid" "$@"`;

async function ensureOwnership(root, paths, run, user, {repair}) {
    if (!paths.length) { return; }
    if (!/^\d+:\d+$/.test(user)) { throw new Error("Dependency ownership requires a numeric UID:GID."); }
    const args = [...user.split(":"), ...paths.map(relative => `./${relative}`)];
    for (const relative of paths) {
        const entry = at(root, relative);
        if (!entry.safe || entry.stat && !entry.stat.isDirectory()) { throw new Error("Dependency ownership roots must be real directories."); }
        if (repair && !entry.stat) { mkdirSync(entry.filename, {recursive: true}); }
    }
    const check = () => phase("dependencies-ownership-check", async () => {
        const result = await run(["sh", "-c", OWNER_CHECK, "sh", ...args]);
        if (result.code !== 0 || !["owned", "mismatch"].includes(result.stdout)) { throw new Error("Unconfirmed dependency ownership."); }
        return result.stdout === "owned";
    });
    if (await check()) { return; }
    if (!repair) { throw new Error("Dependency writer produced incorrect ownership."); }
    await phase("dependencies-ownership-repair", async () => {
        const result = await run(["sh", "-c", OWNER_REPAIR, "sh", ...args]);
        if (result.code !== 0) { throw new Error("Dependency ownership repair failed."); }
    });
    if (!await check()) { throw new Error("Dependency ownership repair did not restore the complete trees."); }
}

function readArtifact(entry, stage, key) {
    if (!stat(entry)?.isDirectory()) { return null; }
    const record = readRecord(path.join(entry, "entry.json"));
    if (record?.version !== ARTIFACT_VERSION || record.stage !== stage || record.key !== key) { return null; }
    if (record.encoding === "tree") { return stat(path.join(entry, "results"))?.isDirectory() ? record : null; }
    if (!["tar", "tar.zst"].includes(record.encoding) || !/^[a-f0-9]{64}$/.test(record.sha256)
        || !Number.isSafeInteger(record.bytes) || record.bytes <= 0) { return null; }
    const payload = stat(path.join(entry, `payload.${record.encoding}`));
    return payload?.isFile() && payload.size === record.bytes ? record : null;
}

function cleanStaging(directory) {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        if (entry.isDirectory() && /^dependency-artifact-[A-Za-z0-9]{6}$/.test(entry.name)) {
            rmSync(path.join(directory, entry.name), {recursive: true, force: true});
        }
    }
}

export function createEvidence(dependencies, configuration) {
    const {safeDirectory} = dependencies.git;
    const {atomicWrite} = dependencies.registry;
    const {withLock} = dependencies.lock;
    const stages = [...new Set(configuration.commands.filter(command => command.evidence).map(command => command.id))];
    const successors = new Map(stages.map(stage => [stage, new Set()]));
    for (const operation of [...new Set(configuration.commands.map(command => command.operation))].sort()) {
        for (const kind of ["dev", "test"]) {
            const chain = configuration.commands.filter(command => command.evidence && command.operation === operation && (!command.kind || command.kind === kind));
            for (let index = 1; index < chain.length; index++) { successors.get(chain[index - 1].id).add(chain[index].id); }
        }
    }
    const metadata = root => safeDirectory(root, METADATA);
    const generationFile = (directory, stage) => path.join(directory, `${stage}.generation`);
    const generation = (directory, stage) => smallFile(generationFile(directory, stage));

    function prepareMetadata(root) {
        const directory = metadata(root);
        for (const name of ["dependencies", "assets"]) {
            const lock = path.join(directory, `${name}.lock`);
            const fd = openSync(lock, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
            closeSync(fd);
            if (!stat(lock)?.isFile()) { throw new Error("Dependency lock must be a regular file."); }
        }
        return directory;
    }

    function invalidationOrder(stage) {
        if (!successors.has(stage)) { throw new Error(`Unknown dependency step: ${stage}.`); }
        // Count only predecessors reachable from this stage, across both stacks.
        const pending = new Map([[stage, 0]]);
        for (const name of pending.keys()) {
            for (const next of successors.get(name)) { pending.set(next, (pending.get(next) ?? 0) + 1); }
        }
        const names = pending.get(stage) === 0 ? [stage] : [];
        for (const name of names) {
            for (const next of successors.get(name)) {
                pending.set(next, pending.get(next) - 1);
                if (pending.get(next) === 0) { names.push(next); }
            }
        }
        if (names.length !== pending.size) { throw new Error(`Cyclic dependency order reachable from ${stage}.`); }
        return names;
    }

    function invalidate(root, stage) {
        const names = invalidationOrder(stage);
        const directory = prepareMetadata(root);
        const ownership = safeDirectory(root, OWNERSHIP);
        atomicWrite(path.join(ownership, "generation"), randomUUID());
        rmSync(path.join(ownership, "success.json"), {force: true});
        // Retire consumers first so an interrupted invalidation cannot leave
        // a consumer's marker current after the producer has been retired.
        for (const name of names.toReversed()) { atomicWrite(generationFile(directory, name), randomUUID(), 0o644); }
        return names;
    }

    function manualWriter(root, directory, {stage, noWait, program}) {
        const lock = name => ["flock", ...(noWait ? ["-n"] : []), path.posix.join(directory, METADATA, name + ".lock")];
        const prefix = [...lock("dependencies"), ...lock("assets"), "sh", "-c", checkedWriter(), "sh", directory, stage, "invalidate"];
        // From here on a lost response must never make the old result reusable.
        const names = invalidate(root, stage);
        return [...prefix, names.join(" "), ...program];
    }

    async function tryExclusive(filename, action) {
        const result = await withLock(filename, "exclusive", action, {nonblocking: true, reportWait: false});
        if (!result.acquired) { throw busy(); }
        return result.value;
    }

    function start(operationCommands, context) {
        const outputs = operationCommands.flatMap(command => command.evidence?.sharedDirectories ?? []);
        if (!outputs.length || !context.paths?.directory || !outputsEmpty(context.worktree, outputs)) { return null; }
        return {directory: context.paths.directory, previous: null, valid: true};
    }

    async function prune(directory) {
        const entries = readdirSync(directory).filter(name => /^[a-f0-9]{64}$/.test(name))
            .flatMap(name => {
                const entry = stat(path.join(directory, name));
                return entry?.isDirectory() ? [{name, time: entry.mtimeMs}] : [];
            }).sort((left, right) => right.time - left.time || right.name.localeCompare(left.name));
        for (const {name} of entries.slice(3)) {
            await withLock(path.join(directory, `${name}.lock`), "exclusive", () => {
                rmSync(path.join(directory, name), {recursive: true, force: true});
            }, {nonblocking: true, reportWait: false});
        }
    }

    async function restore(entry, record, state) {
        const {root, declaration, runtime, stagingDirectory, ready, current} = state;
        const staging = mkdtempSync(path.join(stagingDirectory, "dependency-artifact-"));
        try {
            const results = safeDirectory(staging, "results");
            try {
                if (record.encoding === "tree") { copyResults(path.join(entry, "results"), results, declaration, runtime.workingDirectory); }
                else {
                    await unpackDependencyArchive(path.join(entry, `payload.${record.encoding}`), results, record);
                    walkResults(results, declaration, runtime.workingDirectory);
                }
            } catch {
                assertLocksHeld();
                assertNotAborted();
                return false;
            }
            if (!await ready(results)) { return false; }
            if (!current() || !outputsEmpty(root, declaration.sharedDirectories)) {
                throw new Error("Dependency inputs or destination changed during restore. Retry initialization.");
            }
            for (const relative of declaration.sharedDirectories) {
                const parent = path.posix.dirname(relative);
                if (parent !== ".") { safeDirectory(root, parent); }
                renameSync(path.join(results, relative), path.join(root, relative));
            }
            return true;
        } finally { rmSync(staging, {recursive: true, force: true}); }
    }

    async function publish(entry, directory, stage, key, state) {
        const {root, declaration, runtime, current, stagingDirectory} = state;
        let staging;
        try {
            staging = mkdtempSync(path.join(stagingDirectory, "dependency-artifact-"));
            const encoding = archiveEncoding();
            let payload;
            if (encoding) {
                walkResults(root, declaration, runtime.workingDirectory);
                payload = await packDependencyArchive(root, path.join(staging, `payload.${encoding}`), declaration.sharedDirectories, encoding);
            } else {
                const results = safeDirectory(staging, "results");
                copyResults(root, results, declaration, runtime.workingDirectory);
                payload = {encoding: "tree"};
            }
            if (!current()) { return false; }
            atomicWrite(path.join(staging, "entry.json"), JSON.stringify({version: ARTIFACT_VERSION, stage, key, ...payload}));
            assertLocksHeld();
            assertNotAborted();
            if (!current()) { return false; }
            renameSync(staging, entry);
            if (!current()) { rmSync(entry, {recursive: true, force: true}); return false; }
        } catch {
            assertLocksHeld();
            assertNotAborted();
            // The archive is an optimization. Keep the successful local result.
            return false;
        } finally {
            if (staging) { rmSync(staging, {recursive: true, force: true}); }
        }
        await prune(directory);
        return true;
    }

    async function withShared(state, stage, before, use) {
        const {root, declaration, shared, runtime, stagingDirectory} = state;
        if (!shared?.valid || !runtime?.image || !declaration.sharedDirectories.length || !outputsEmpty(root, declaration.sharedDirectories)) {
            if (shared) { shared.valid = false; }
            return use(null);
        }
        const key = digest([ARTIFACT_VERSION, stage, before, shared.previous]);
        const directory = safeDirectory(shared.directory, `dependency-artifacts/${stage}`);
        if (statSync(stagingDirectory).dev !== statSync(directory).dev) {
            shared.valid = false;
            return use(null);
        }
        const entry = path.join(directory, key);
        return withLock(path.join(directory, `${key}.lock`), "exclusive", async () => {
            const record = readArtifact(entry, stage, key);
            const artifact = {
                restore: async () => {
                    if (record && await phase(`${stage}-artifact-restore`, () => restore(entry, record, state))) { return true; }
                    rmSync(entry, {recursive: true, force: true});
                    return false;
                },
                publish: () => phase(`${stage}-artifact-publish`, () => publish(entry, directory, stage, key, state)),
            };
            const result = await use(artifact);
            shared.previous = key;
            return result;
        });
    }

    async function execute(command, context, invocation, shared) {
        const {id: stage, evidence: declaration} = command;
        const source = command.mode === "service" ? checkedWriter() : null;
        const root = context.worktree;
        const directory = prepareMetadata(root);
        const assetsLock = path.join(directory, "assets.lock");
        const marker = path.join(directory, `${stage}.json`);
        const underAssets = action => tryExclusive(assetsLock, action);
        const ready = async (resultRoot, runtime) => declaration.readyFiles.every(relative => at(resultRoot, relative).stat?.isFile())
            && (declaration.installer !== "composer" || composerReady({root: resultRoot, worktree: root, runtime}))
            && await invocation.hook(declaration.readinessHook, resultRoot, runtime) !== false;

        return phase(`${stage}-evidence`, () => tryExclusive(path.join(directory, "dependencies.lock"), async () => {
            const old = readRecord(marker);
            if (old?.version !== VERSION || old.generation !== generation(directory, stage)) {
                // A writer queued by a dead controller must fail its guard if it
                // gets the lock after this invocation.
                invalidate(root, stage);
            }
            const runtime = await invocation.runtime();
            const contract = {...invocation.contract(runtime),
                ...(declaration.installer || declaration.inputs.some(input => input.discover)
                    ? {installerSource: readFileSync(new URL("./installers.mjs", import.meta.url), "utf8")} : {})};
            const ownership = async options => {
                if (!runtime || !declaration.ownershipDirectories.length) { return; }
                const ownershipGeneration = path.join(safeDirectory(root, OWNERSHIP), "generation");
                const expected = smallFile(ownershipGeneration);
                await ensureOwnership(root, declaration.ownershipDirectories, invocation.ownership, runtime.user, options);
                if (expected !== smallFile(ownershipGeneration)) { throw new Error("Dependency ownership changed during verification."); }
            };
            let before, token, stagingDirectory, permitsEvidence;
            await underAssets(async () => {
                stagingDirectory = safeDirectory(root, "var/agent/run");
                cleanStaging(stagingDirectory);
                permitsEvidence = (!declaration.installer || qualifyInstaller(declaration.installer, {root, runtime, evidence: declaration}, command.args))
                    && await invocation.hook(declaration.qualificationHook, root, runtime) !== false;
                const qualified = permitsEvidence && (command.mode !== "service" || runtime !== null) && supportsWriter(root, declaration);
                before = qualified ? inputDigest(root, declaration, contract) : null;
                if (before && old?.version === VERSION && old.stage === stage && typeof old.generation === "string"
                    && old.inputs === before && old.generation === generation(directory, stage) && await ready(root, runtime)) {
                    await ownership({repair: true});
                    if (old.generation === generation(directory, stage) && inputDigest(root, declaration, contract) === before) {
                        if (shared) { shared.valid = false; }
                        return;
                    }
                }
                invalidate(root, stage);
                token = generation(directory, stage);
            });
            if (!token) { return {skipped: true, reason: "current-inputs-and-results"}; }
            const current = () => token === generation(directory, stage) && inputDigest(root, declaration, contract) === before;
            const writer = permitsEvidence && runtime?.image ? [
                "flock", path.posix.join(runtime.workingDirectory, METADATA, "assets.lock"), "sh", "-c",
                source, "sh", runtime.workingDirectory, stage, token,
            ] : null;
            if (!before) {
                if (shared) { shared.valid = false; }
                if (!writer) { return underAssets(() => invocation.run()); }
                await underAssets(() => ownership({repair: true}));
                const result = await invocation.run(writer);
                await underAssets(() => ownership({repair: false}));
                return result;
            }
            const state = {root, declaration, shared, runtime, stagingDirectory, current, ready: resultRoot => ready(resultRoot, runtime)};
            const writeMarker = () => {
                if (!current()) {
                    if (shared) { shared.valid = false; }
                    return;
                }
                assertNotAborted();
                atomicWrite(marker, JSON.stringify({version: VERSION, stage, generation: token, inputs: before}));
            };
            return withShared(state, stage, before, async artifact => {
                const restored = await underAssets(async () => {
                    if (artifact && await artifact.restore()) {
                        await ownership({repair: true});
                        if (!await ready(root, runtime)) { throw new Error(`Incomplete results for dependency step ${stage}.`); }
                        writeMarker();
                        return true;
                    }
                    await ownership({repair: true});
                    return false;
                });
                if (restored) { return {skipped: true, reason: "shared-finished-result"}; }
                const result = await phase(`${stage}-execute`, () => writer ? invocation.run(writer) : underAssets(() => invocation.run()));
                if (result?.code) { throw new Error(`Dependency step ${stage} failed (${result.code}).`); }
                return underAssets(async () => {
                    if (!await ready(root, runtime)) { throw new Error(`Incomplete results for dependency step ${stage}.`); }
                    if (!current()) {
                        if (shared) { shared.valid = false; }
                        return result;
                    }
                    await ownership({repair: false});
                    if (artifact && !await artifact.publish()) { shared.valid = false; }
                    writeMarker();
                    return result;
                });
            });
        }));
    }

    return {start, execute, invalidate, manualWriter};
}
