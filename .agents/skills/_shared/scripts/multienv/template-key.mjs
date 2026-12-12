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

export function templateIdentityFromGit(git, configuration, root, ref, kind) {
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
    const seedHash = git.digest(seeds);
    const key = git.digest([kind, image, migrations, seedHash, template.database, template.role]);
    return {version: 1, key, kind, image, seedHash, migrations, commit, volume: configuration.templateVolumeName(kind, key), database: template.database, databaseRole: template.role};
}
