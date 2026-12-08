// PostgreSQL's data root is a driver default, never a project service name.
export const DEFAULT_MOUNT_PATH = "/var/lib/postgresql";

export function databaseDeclaration(configuration, kind) {
    const binding = configuration.database?.kinds[kind];
    if (!binding) { throw new Error(`Missing ${kind} PostgreSQL binding.`); }
    return {...binding, service: configuration.stack.services[kind].database, mountPath: binding.mountPath ?? DEFAULT_MOUNT_PATH};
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
