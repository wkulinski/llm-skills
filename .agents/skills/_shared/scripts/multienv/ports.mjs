export function portsForKind(configuration, issue, kind) {
    const values = configuration.ports(issue);
    return configuration.portNames[kind].map(name => values[name]);
}

export async function checkPorts(configuration, registry, docker, paths, issue, kind = "dev") {
    const installationId = await registry.installationId(paths);
    const state = registry.readRegistry(paths);
    const own = new Set(await docker.portsUsedByIssue(issue, installationId, registry.findEnvironment(state, issue), kind));
    const values = portsForKind(configuration, issue, kind);
    const busy = [];
    for (const port of values) {
        if (!own.has(port) && !(await docker.isPortFree(port))) {
            busy.push(port);
        }
    }
    if (busy.length > 0) {
        throw new Error(`Ports already in use: ${busy.join(", ")}. ${kind === "dev" ? "No containers were created." : "No TEST start was attempted."}`);
    }
}

