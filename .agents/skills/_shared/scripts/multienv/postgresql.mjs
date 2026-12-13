import path from "node:path";
import {parseEnv} from "node:util";

// PostgreSQL's data root is a driver default, never a project service name.
export const DEFAULT_MOUNT_PATH = "/var/lib/postgresql";

export function databaseDeclaration(configuration, kind) {
    const binding = configuration.database?.kinds[kind];
    if (!binding) { throw new Error(`Missing ${kind} PostgreSQL binding.`); }
    const template = binding.template && {...(binding.application.role ? {role: binding.application.role, database: binding.application.database} : {}), ...binding.template};
    return {...binding, template, service: configuration.stack.services[kind].database, mountPath: binding.mountPath ?? DEFAULT_MOUNT_PATH};
}

const connectionFields = ["host", "port", "role", "database"];
function connectionValues(fields, values) {
    return Object.fromEntries(connectionFields.map(field => [field, values?.[fields[field]]]));
}

export function expectedConnection(git, configuration, root, kind, ref = "HEAD") {
    const binding = databaseDeclaration(configuration, kind);
    if (configuration.version !== 2) { return binding; }
    const file = configuration.database.expectedEnvironmentFiles[kind];
    if (!file) { throw new Error(`Missing committed ${kind} database expectations file.`); }
    const commit = git.git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
    const values = parseEnv(git.gitRaw(root, "show", `${commit}:${file}`));
    const connection = connectionValues(configuration.database.fields, values);
    if (Object.values(connection).some(value => typeof value !== "string" || !value || /[\x00\r\n$]/.test(value))
        || !/^[1-9]\d*$/.test(connection.port) || Number(connection.port) > 65535) {
        throw new Error(`Invalid committed ${kind} database expectations in ${file}.`);
    }
    connection.port = Number(connection.port);
    const application = {...binding.application, ...connection};
    return {...binding, application, template: binding.template && {role: application.role, database: application.database, ...binding.template}};
}

export function applicationConnection(configuration, model, kind) {
    const application = model.services?.[configuration.stack.services[kind].application];
    return connectionValues(configuration.database.fields, application?.environment);
}

export function assertApplicationConnection(git, configuration, root, model, kind) {
    if (configuration.version !== 2) { return; }
    const {application} = expectedConnection(git, configuration, root, kind), current = applicationConnection(configuration, model, kind);
    if (connectionFields.some(key => String(current[key]) !== String(application[key]))) {
        throw new Error("Application PostgreSQL connection differs from the committed expectations; data preserved.");
    }
}

function covers(target, dataPath) {
    return typeof target === "string" && (target === dataPath || dataPath.startsWith(target === "/" ? "/" : `${target}/`));
}

// Compose's rendered model is the authority for the physical volume name. Both
// the logical key and target must identify exactly one mount, without aliases.
export function databaseBinding(configuration, model, issue, kind, project = configuration.projectName(issue, kind)) {
    const binding = databaseDeclaration(configuration, kind);
    const mounts = model.services?.[binding.service]?.volumes ?? [];
    const raw = model.services?.[binding.service]?.environment?.PGDATA ?? binding.mountPath;
    if (typeof raw !== "string" || !raw.startsWith("/") || raw.split("/").includes("..")) {
        throw new Error(`Invalid ${kind} PostgreSQL data path.`);
    }
    const dataPath = path.posix.resolve(raw);
    const candidates = mounts.filter(mount => covers(mount.target, dataPath));
    const deepest = Math.max(...candidates.map(mount => mount.target.length));
    const explicit = binding.volumeKey || configuration.database.kinds[kind].mountPath;
    const matching = explicit ? candidates.filter(mount => mount.target.length === deepest) : candidates;
    const volumeKey = binding.volumeKey ?? matching[0]?.source, mountPath = configuration.version === 2 ? matching[0]?.target : binding.mountPath;
    const definition = model.volumes?.[volumeKey];
    const name = definition?.name ?? `${project}_${volumeKey}`;
    if (matching.length !== 1 || matching[0].type !== "volume" || matching[0].source !== volumeKey
        || matching[0].target !== mountPath || matching[0].read_only || !definition || definition.external
        || mounts.some(mount => mount !== matching[0] && (mount.source === volumeKey || covers(dataPath, mount.target ?? "")))
        || configuration.database.kinds[kind].mountPath && mountPath !== binding.mountPath
        || name !== `${project}_${volumeKey}`) {
        throw new Error(`Invalid ${kind} PostgreSQL volume binding for ${binding.service}.`);
    }
    return {...binding, name, volumeKey, mountPath, dataPath};
}

// Compare physical storage before projecting private resources. Different
// Compose keys can name the same database or template generation.
export function assertVolumePurposes(configuration, model, issue, kind, templateVolume = null, recorded = {}) {
    const project = issue === null ? model.name : configuration.projectName(issue, kind);
    const binding = templateVolume ? {...databaseDeclaration(configuration, kind), name: templateVolume, volumeKey: "template-data"}
        : configuration.database?.kinds[kind] && databaseBinding(configuration, model, issue, kind, project);
    const reserved = new Set(Object.values(recorded).map(volume => volume.name));
    for (const volume of Object.values(model.volumes ?? {})) {
        if (!volume.external) { reserved.add(volume.name); }
    }
    for (const [key, volume] of Object.entries(model.volumes ?? {})) {
        const name = volume.name;
        if (!name) { throw new Error("Missing physical Compose volume name."); }
        if (key === binding?.volumeKey) {
            if (name !== binding.name || Boolean(templateVolume) !== Boolean(volume.external)) {
                throw new Error("Conflicting database volume identity.");
            }
            continue;
        }
        const template = [...name.matchAll(/[a-f0-9]{64}/g)].some(([hash]) =>
            ["dev", "test"].some(type => configuration.templateVolumeName(type, hash) === name));
        if (name === binding?.name || template || volume.external && (reserved.has(name) || project && name.startsWith(project + "_"))) {
            throw new Error("Conflicting Compose volume purpose. Data preserved.");
        }
    }
    if (!binding) { return; }
    let count = 0;
    for (const [service, definition] of Object.entries(model.services)) {
        for (const mount of definition.volumes ?? []) {
            if (mount.type !== "volume" || model.volumes?.[mount.source]?.name !== binding.name) { continue; }
            if (service !== binding.service || mount.target !== binding.mountPath || mount.read_only || ++count > 1) {
                throw new Error("Conflicting PostgreSQL data mount.");
            }
        }
    }
    if (count !== 1) { throw new Error("Missing PostgreSQL data mount."); }
}

export function databaseMountMatches(configuration, mounts, kind, name, binding = databaseDeclaration(configuration, kind)) {
    const {mountPath, dataPath = mountPath} = binding;
    const matching = mounts.filter(mount => mount.Destination === mountPath || mount.Name === name
        || covers(dataPath, mount.Destination ?? "") || covers(mount.Destination, dataPath) && mount.Destination.length > mountPath.length);
    return matching.length === 1 && matching[0].Type === "volume" && matching[0].Name === name
        && matching[0].Destination === mountPath && matching[0].RW !== false;
}

export function applicationNetwork(application, database) {
    if (!application || application.network_mode || database.network_mode) {
        throw new Error("Cannot determine the application network for PostgreSQL.");
    }
    const common = Object.keys(application.networks ?? {default: null}).filter(key => Object.hasOwn(database.networks ?? {default: null}, key));
    if (common.length !== 1) { throw new Error("Expected one shared network for the application and PostgreSQL."); }
    return common[0];
}

// Resolve on the application network, then pin libpq to the inspected address.
// The password travels via stdin and never enters Docker's container config.
const CLIENT = String.raw`
set -eu
export LC_ALL=C PGHOST="$1" PGHOSTADDR="$2" PGPORT="$3" PGUSER="$4" PGDATABASE="$5"
export PGCONNECT_TIMEOUT=5 PGREQUIREAUTH=password,md5,scram-sha-256 PGPASSFILE=/dev/null
# libpq before 16 ignores PGREQUIREAUTH, which would accept a trust connection.
major="$(psql --version | awk '{split($3, version, "."); print version[1]}')"
test "$major" -ge 16 || exit 22
test "$(getent hosts "$PGHOST" | awk '{print $1}' | sort -u)" = "$PGHOSTADDR" || exit 20
attempt=0
until pg_isready -q -t 2; do
    attempt=$((attempt + 1))
    test "$attempt" -lt 15 || exit 21
    sleep 1
done
IFS= read -r encoded
PGPASSWORD="$(printf '%s' "$encoded" | base64 -d; printf .)"
export PGPASSWORD="${"$"}{PGPASSWORD%.}"
psql -XAtqw -v ON_ERROR_STOP=1 -v expectedAddress="$PGHOSTADDR" -v expectedPort="$PGPORT" \
    -v expectedRole="$PGUSER" -v expectedDatabase="$PGDATABASE"
`;

const SESSION = String.raw`
SELECT current_database() = :'expectedDatabase'
    AND session_user = :'expectedRole'
    AND inet_server_addr() = :'expectedAddress'::inet
    AND inet_server_port() = :'expectedPort'::int AS confirmed
\gset
\if :confirmed
\else
    \echo identity-mismatch
    \quit
\endif
\echo authenticated
`;

function usablePassword(value) {
    return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

export async function verifyCredentials(dependencies, configuration, {kind, identity, allowRecovery, verifyMount, worktree}) {
    const {application} = configuration.version === 2 ? expectedConnection(dependencies.git, configuration, worktree, kind) : databaseDeclaration(configuration, kind);
    const {host, port, role, database} = application;
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(host) || !role || !database || /[=\x00]/.test(database)) {
        throw new Error("Invalid PostgreSQL connection configuration.");
    }
    const original = await verifyMount();
    if (configuration.version === 2 && connectionFields.some(key => String(original.connection?.[key]) !== String(application[key]))) {
        throw new Error("Application PostgreSQL connection differs from the committed expectations; data preserved.");
    }
    if (!usablePassword(original.password) || !/^sha256:[a-f0-9]{64}$/.test(original.image)) {
        throw new Error("Missing application password or unverified PostgreSQL client image.");
    }
    const sameEndpoint = async () => {
        const current = await verifyMount();
        if (["id", "endpoint", "network", "address", "image", "password", "templatePassword"].some(key => current[key] !== original[key])) {
            throw new Error("PostgreSQL connection identity changed during credential verification.");
        }
        if (configuration.version === 2 && JSON.stringify(current.connection) !== JSON.stringify(original.connection)) {
            throw new Error("Application PostgreSQL connection changed during credential verification.");
        }
    };
    const labels = identity ? Object.entries(dependencies.resources.resourceLabels({...identity, role: "database-task"}))
        .flatMap(([key, value]) => ["--label", `${key}=${value}`]) : [];
    const env = identity ? {...process.env, [dependencies.resource_attempts.ATTEMPT_ENV]: dependencies.resource_attempts.attemptToken({
        installationId: identity.installationId, id: identity.attemptId,
    })} : process.env;
    const client = async (password, update = false) => {
        await sameEndpoint();
        const script = update ? SESSION + `\\password\n${original.password}\n${original.password}\n\\echo recovered\n` : SESSION;
        const result = await dependencies.exec.exec("docker", [
            "run", "--rm", "-i", "--network", original.network, ...labels, "--entrypoint", "sh", original.image,
            "-ec", CLIENT, "postgresql-client", host, original.address, String(port), role, database,
        ], {env, allowFailure: true, input: `${Buffer.from(password).toString("base64")}\n${script}`});
        await sameEndpoint();
        if (result.code === 22) { throw new Error("PostgreSQL credential verification requires a version 16 or newer client."); }
        if (result.code === 20 || result.stdout === "identity-mismatch") { throw new Error("PostgreSQL host does not resolve uniquely to the confirmed service."); }
        if (result.code === 21 || /connection refused|connection timed out|no route to host/i.test(result.stderr)) {
            throw new Error("The confirmed PostgreSQL service did not accept TCP connections.");
        }
        if (result.code === 0 && result.stdout === (update ? "authenticated\nrecovered" : "authenticated")) { return true; }
        if (!result.stdout && /password authentication failed/i.test(result.stderr)) { return false; }
        throw new Error(update ? "PostgreSQL password change failed." : "PostgreSQL connection or session verification failed.");
    };
    if (await client(original.password)) { return "ready"; }
    if (!allowRecovery || !usablePassword(original.templatePassword)) { throw new Error("PostgreSQL rejected the application credentials. Recovery is unavailable for this volume."); }
    if (/[\r\n]/.test(original.password)) { throw new Error("The PostgreSQL password prompt cannot accept line breaks."); }
    if (!(await client(original.templatePassword, true))) { throw new Error("PostgreSQL rejected both application and template credentials."); }
    if (!(await client(original.password))) { throw new Error("PostgreSQL rejected the application password after recovery."); }
    return "recovered";
}
