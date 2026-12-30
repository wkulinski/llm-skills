import {createHash} from "node:crypto";
import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync} from "node:fs";
import path from "node:path";
import {expectedConnection} from "./postgresql.mjs";

function blockEntries(lines) {
    const entries = lines.flatMap(line => {
        const match = /^( *)([\w.-]+):(?:\s+(.*))?$/.exec(line);
        return match ? [{indent: match[1].length, key: match[2], value: match[3] ?? ""}] : [];
    });
    return entries;
}

function childBlock(entries, key) {
    const matches = entries.flatMap((entry, index) => entry.key === key && entry.indent === entries[0].indent ? [index] : []);
    if (matches.length !== 1 || !/^\s*(?:#.*)?$/.test(entries[matches[0]].value)) { return []; }
    const index = matches[0], parent = entries[index];
    const end = entries.findIndex((entry, offset) => offset > index && entry.indent <= parent.indent);
    return entries.slice(index + 1, end === -1 ? undefined : end);
}

function databaseImage(source, service) {
    let image;
    if (source.trimStart().startsWith("{")) {
        image = JSON.parse(source).services?.[service]?.image;
    } else {
        const fields = childBlock(childBlock(blockEntries(source.split(/\r?\n/)), "services"), service);
        const images = fields.filter(entry => entry.indent === fields[0].indent && entry.key === "image");
        const match = /^(['"]?)([^\s'"]+)\1\s*(?:#.*)?$/.exec(images.length === 1 ? images[0].value : "");
        image = match?.[2];
    }
    if (!/^(?:[\w.-]+(?::\d+)?\/)*[\w.-]+(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?$/.test(image ?? "")) {
        throw new Error("Committed Compose service requires a literal PostgreSQL image.");
    }
    return image;
}

// The schema admits only relative paths without traversal. Pin each directory
// while opening its child so a concurrent replacement cannot redirect the read.
function readAdapterSeed(root, kind, file) {
    const descriptors = [];
    try {
        const parts = file.split("/");
        let directory = root;
        for (const part of parts.slice(0, -1)) {
            const fd = openSync(path.join(directory, part), constants.O_DIRECTORY | constants.O_NOFOLLOW);
            descriptors.push(fd);
            directory = `/proc/self/fd/${fd}`;
        }
        const filename = path.join(directory, parts.at(-1));
        if (!lstatSync(filename).isFile()) { throw new Error("Expected a regular file."); }
        const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        descriptors.push(fd);
        if (!fstatSync(fd).isFile()) { throw new Error("Expected a regular file."); }
        return readFileSync(fd);
    } catch (cause) {
        throw new Error(`Cannot read ${kind.toUpperCase()} adapter seed Compose file "${file}": expected a regular file without symlinks.`, {cause});
    } finally {
        for (const fd of descriptors.reverse()) { closeSync(fd); }
    }
}

export function templateIdentityFromGit(git, configuration, root, ref, kind) {
    return templateInputsFromGit(git, configuration, root, ref, kind).identity;
}

// Only the identity is persisted. The build consumes the exact bytes hashed here.
export function templateInputsFromGit(git, configuration, root, ref, kind) {
    if (!["dev", "test"].includes(kind) || typeof ref !== "string" || !ref) { throw new Error("Invalid template kind or Git commit."); }
    const {service, template} = expectedConnection(git, configuration, root, kind, ref);
    const declaration = configuration.templates.kinds[kind];
    const commit = git.git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
    const image = databaseImage(git.gitRaw(root, "show", `${commit}:${declaration.composeFile}`), service);
    const entries = new Map(git.gitRaw(root, "ls-tree", "-r", "-t", "-z", commit).split("\0").filter(Boolean).map(line => {
        const tab = line.indexOf("\t");
        return [line.slice(tab + 1), line.slice(0, tab).split(" ")[2]];
    }));
    const patterns = declaration.migrationPaths.map(pattern => new RegExp(pattern));
    const migrations = [...entries].filter(([name]) => patterns.some(pattern => pattern.test(name)))
        .sort(([left], [right]) => left.localeCompare(right));
    const seeds = declaration.seedPaths.filter(seed => !seed.optional || entries.has(seed.path))
        .map(seed => [seed.path, entries.get(seed.path) ?? "absent"]);
    const seed = declaration.seedComposeFile;
    const adapterSeed = seed?.source === "adapter" ? readAdapterSeed(configuration.adapterRoot ?? root, kind, seed.path) : null;
    const seedHash = adapterSeed === null ? git.digest(seeds)
        : git.digest(["adapter-compose-v1", seeds, createHash("sha256").update(adapterSeed).digest("hex")]);
    const key = git.digest([kind, image, migrations, seedHash, template.database, template.role]);
    const identity = {version: 1, key, kind, image, seedHash, migrations, commit, volume: configuration.templateVolumeName(kind, key), database: template.database, databaseRole: template.role};
    return {identity, adapterSeed};
}
