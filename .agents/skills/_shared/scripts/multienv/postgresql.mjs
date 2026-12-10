// PostgreSQL's data root is a driver default, never a project service name.
export const DEFAULT_MOUNT_PATH = "/var/lib/postgresql";

export function databaseDeclaration(configuration, kind) {
    const binding = configuration.database?.kinds[kind];
    if (!binding) { throw new Error(`Missing ${kind} PostgreSQL binding.`); }
    const template = binding.template && {role: binding.application.role, database: binding.application.database, ...binding.template};
    return {...binding, template, service: configuration.stack.services[kind].database, mountPath: binding.mountPath ?? DEFAULT_MOUNT_PATH};
}

// Compose's rendered model is the authority for the physical volume name. Both
// the logical key and target must identify exactly one mount, without aliases.
export function databaseBinding(configuration, model, issue, kind) {
    const binding = databaseDeclaration(configuration, kind);
    const mounts = model.services?.[binding.service]?.volumes ?? [];
    const matching = mounts.filter(mount => mount.target === binding.mountPath || mount.source === binding.volumeKey);
    const definition = model.volumes?.[binding.volumeKey];
    const name = definition?.name ?? `${configuration.projectName(issue, kind)}_${binding.volumeKey}`;
    if (matching.length !== 1 || matching[0].type !== "volume" || matching[0].source !== binding.volumeKey
        || matching[0].target !== binding.mountPath || matching[0].read_only || !definition || definition.external
        || name !== `${configuration.projectName(issue, kind)}_${binding.volumeKey}`) {
        throw new Error(`Invalid ${kind} PostgreSQL volume binding for ${binding.service}.`);
    }
    return {...binding, name};
}

export function databaseMountMatches(configuration, mounts, kind, name) {
    const {mountPath} = databaseDeclaration(configuration, kind);
    const matching = mounts.filter(mount => mount.Destination === mountPath || mount.Name === name);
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

export async function verifyCredentials(dependencies, configuration, {kind, identity, allowRecovery, verifyMount}) {
    const {application} = databaseDeclaration(configuration, kind);
    const {host, port, role, database} = application;
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(host) || !role || !database || /[=\x00]/.test(database)) {
        throw new Error("Invalid PostgreSQL connection configuration.");
    }
    const original = await verifyMount();
    if (!usablePassword(original.password) || !/^sha256:[a-f0-9]{64}$/.test(original.image)) {
        throw new Error("Missing application password or unverified PostgreSQL client image.");
    }
    const sameEndpoint = async () => {
        const current = await verifyMount();
        if (["id", "endpoint", "network", "address", "image", "password", "templatePassword"].some(key => current[key] !== original[key])) {
            throw new Error("PostgreSQL connection identity changed during credential verification.");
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
