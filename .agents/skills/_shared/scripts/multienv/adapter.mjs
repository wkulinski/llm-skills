export function portsForKind(adapter, issue, kind) {
    if (!adapter.capabilities[kind]) { throw new Error(`Unsupported environment kind: ${kind}.`); }
    const values = adapter.configuration.ports(issue), names = adapter.configuration.portNames[kind];
    const all = Object.values(values);
    if (!Array.isArray(names) || all.some(value => !Number.isInteger(value) || value < 1 || value > 65535)
        || new Set(all).size !== all.length || new Set(names).size !== names.length || names.some(name => !Object.hasOwn(values, name))) {
        throw new Error("Invalid adapter ports: range, duplicate or missing mapping.");
    }
    return names.map(name => values[name]);
}

export function assertAdapter(adapter, capabilities = {}) {
    if (adapter?.apiVersion !== 1) { throw new Error("Unsupported multienv adapter API: expected 1."); }
    const required = [];
    if (capabilities.plans) { required.push("readPlans"); }
    if (capabilities.github) { required.push("github"); }
    for (const name of new Set(required)) {
        if (typeof adapter.operations?.[name] !== "function") { throw new Error(`Missing adapter operation: ${name}.`); }
    }
    if (!adapter.steps || !Object.keys(adapter.steps).length) { throw new Error("Missing adapter step contracts."); }
    for (const [id, step] of Object.entries(adapter.steps)) {
        if (!step.completion || !step.resume) { throw new Error(`Incomplete adapter step contract: ${id}.`); }
    }
    return adapter;
}
