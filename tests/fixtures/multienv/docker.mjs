import {existsSync, readFileSync} from "node:fs";
import path from "node:path";

// Process boundary fake: engine Compose, inspection and ownership guards stay real.
export function dockerProcess(configuration) {
    const containers = new Map(), volumes = new Map(), networks = new Map(), markers = new Map();
    let serial = 0;
    const result = (stdout = "", code = 0, stderr = "") => ({code, stdout, stderr});
    const missing = (type, id) => result("", 1, `Error: No such ${type}: ${id}`);
    const labelFilter = (values, args) => {
        const filters = args.flatMap((arg, index) => arg === "--filter" ? [args[index + 1]] : []);
        return values.filter(value => filters.every(filter => {
            if (filter.startsWith("volume=")) { return value.Mounts?.some(mount => mount.Name === filter.slice(7)); }
            const [key, ...parts] = filter.replace(/^label=/, "").split("="), labels = value.Config?.Labels ?? value.Labels ?? {};
            return parts.length ? labels[key] === parts.join("=") : Object.hasOwn(labels, key);
        }));
    };
    const state = {containers, volumes, networks, markers, stopCode: 0, running: true, profile: null, composeError: null, mountOverride: null, modelTransform: null, imagePresent: true};
    function model(args, options) {
        const project = args[args.indexOf("--project-name") + 1];
        const kind = ["dev", "test"].find(value => project === configuration.projectName(7, value)) ?? "dev";
        const roles = configuration.stack.services[kind], binding = configuration.database.kinds[kind];
        const names = [...new Set(Object.values(roles))];
        const value = {name: project, services: Object.fromEntries(names.map(name => [name, {image: "fixture:database", labels: {}, volumes: [], ...(state.profile ? {profiles: [state.profile]} : {})}])),
            volumes: Object.fromEntries(configuration.volumeNames[kind].map(name => [name, {name: `${project}_${name}`, labels: {}}])),
            networks: {default: {name: `${project}_default`, labels: {}}}};
        value.services[roles.application].environment = {[binding.application.passwordEnvironment]: "fixture-password"};
        value.services[roles.database].volumes = [{type: "volume", source: binding.volumeKey, target: binding.mountPath}];
        for (let index = 0; index < args.length; index++) {
            if (args[index] !== "-f") { continue; }
            const file = path.resolve(options.cwd, args[++index]);
            if (!file.endsWith(".json") || !existsSync(file)) { continue; }
            const overlay = JSON.parse(readFileSync(file, "utf8"));
            for (const [name, service] of Object.entries(overlay.services ?? {})) {
                const previous = value.services[name];
                value.services[name] = {...previous, ...service, labels: {...previous?.labels, ...service.labels},
                    environment: {...previous?.environment, ...service.environment}};
            }
            for (const [name, network] of Object.entries(overlay.networks ?? {})) {
                value.networks[name] = {...value.networks[name], ...network};
            }
        }
        return state.modelTransform ? state.modelTransform(value, args) : value;
    }
    function inspect(type, id) {
        const value = (type === "container" ? containers : type === "volume" ? volumes : networks).get(id)
            ?? (type === "network" ? [...networks.values()].find(item => item.Name === id) : null)
            ?? [...containers.values()].find(item => item.Name.replace(/^\//, "") === id);
        if (type === "network" && value && value.Name.endsWith("_default")) {
            const endpoints = [...containers.values()].filter(item => item.State.Running
                && item.NetworkSettings?.Networks?.[value.Name]?.IPAddress);
            return result(JSON.stringify([{...value, Containers: {...value.Containers, ...Object.fromEntries(endpoints.map(item => [
                item.Id, {IPv4Address: `${item.NetworkSettings.Networks[value.Name].IPAddress}/24`},
            ]))}}]));
        }
        return value ? result(JSON.stringify([value])) : missing(type, id);
    }
    function compose(args, options) {
        const rendered = model(args, options), project = rendered.name;
        if (args.includes("config")) { return result(JSON.stringify(rendered)); }
        const action = args.find(arg => ["up", "stop", "rm", "ps", "exec", "run"].includes(arg));
        if (state.composeError && action === "up") { throw state.composeError; }
        const candidates = [...containers.values()].filter(item => item.Config.Labels["com.docker.compose.project"] === project);
        if (action === "ps") {
            const service = args.at(-1), all = args.includes("-aq");
            return result(candidates.filter(item => (!Object.hasOwn(rendered.services, service) || item.Config.Labels["com.docker.compose.service"] === service)
                && (all || item.State.Running)).map(item => item.Id).join("\n"));
        }
        if (action === "stop") {
            if (state.stopCode) { return result("", state.stopCode, "stop failed"); }
            candidates.forEach(item => { item.State.Running = false; });
        }
        if (action === "rm") { candidates.forEach(item => containers.delete(item.Id)); }
        if (action === "up") {
            const after = args.slice(args.indexOf("up") + 1), selected = after.filter(arg => Object.hasOwn(rendered.services, arg));
            for (const name of selected.length ? selected : Object.keys(rendered.services)) {
                const definition = rendered.services[name], previous = candidates.find(item => item.Config.Labels["com.docker.compose.service"] === name);
                const id = previous?.Id ?? (++serial).toString(16).padStart(64, "0");
                containers.set(id, {Id: id, Image: `sha256:${"f".repeat(64)}`, Name: `/${project}-${name}-1`, Created: previous?.Created ?? new Date().toISOString(),
                    Config: {Labels: {...definition.labels, "com.docker.compose.project": project, "com.docker.compose.service": name}}, State: {Running: true},
                    Mounts: (definition.volumes ?? []).map(mount => ({Type: mount.type, Name: state.mountOverride ?? rendered.volumes[mount.source].name, Destination: mount.target, RW: true})),
                    NetworkSettings: {Networks: {[`${project}_default`]: {NetworkID: `${project}_network`, EndpointID: id, IPAddress: "172.20.0.2"}}, Ports: {}}});
            }
            for (const [name, network] of Object.entries(rendered.networks)) {
                if (network.external) { continue; }
                const id = name === "default" ? `${project}_network` : `${project}_${name}_network`;
                if (!networks.has(id)) { networks.set(id, {Id: id, Name: network.name, Created: new Date().toISOString(), Labels: {...network.labels, "com.docker.compose.project": project}, Containers: {}}); }
            }
        }
        return result();
    }
    state.exec = async (command, args, options = {}) => {
        if (command !== "docker") { throw new Error(`Unexpected process: ${command}.`); }
        if (args[0] === "compose") { return compose(args, options); }
        if (args[0] === "image") { return state.imagePresent ? result(JSON.stringify([{Config: {Volumes: state.imageVolumes}}])) : result("", 1, "No such image"); }
        if (args[0] === "inspect") { return inspect("container", args.at(-1)); }
        if (args[1] === "inspect") { return inspect(args[0], args.at(-1)); }
        if (args[0] === "volume" && args[1] === "create") {
            const name = args.at(-1), labels = {};
            args.forEach((arg, index) => { if (arg === "--label") { const [key, ...value] = args[index + 1].split("="); labels[key] = value.join("="); } });
            if (!volumes.has(name)) { volumes.set(name, {Name: name, CreatedAt: new Date().toISOString(), Labels: labels}); }
            return result(name);
        }
        if (args[0] === "ps") {
            const all = args.includes("-a") || args.includes("-aq");
            const values = labelFilter([...containers.values()].filter(item => all || state.running && item.State.Running), args);
            return result(values.map(item => args.includes("--format") ? item.Name.slice(1) : item.Id).join("\n"));
        }
        if (args[1] === "ls") {
            const values = labelFilter([...(args[0] === "volume" ? volumes : networks).values()], args);
            return result(values.map(item => args.includes("--format") ? item.Labels[`${configuration.labelPrefix}issue`] : item.Id ?? item.Name).filter(Boolean).join("\n"));
        }
        if (args[0] === "stop") { const item = containers.get(args.at(-1)); if (item) { item.State.Running = false; } return result(); }
        if (args[0] === "rm") { containers.delete(args.at(-1)); return result(); }
        if (args[1] === "rm") { (args[0] === "volume" ? volumes : networks).delete(args.at(-1)); return result(); }
        if (args[0] === "run") {
            if (args.includes("postgresql-client")) { return result("authenticated"); }
            const mount = args.find(arg => arg.startsWith("type=volume,") && arg.includes("target=/target"));
            const name = mount?.match(/source=([^,]+)/)?.[1];
            if (options.input) { markers.set(name, JSON.parse(options.input)); }
            if (args.some(arg => arg.includes("printf 'present"))) { return result(markers.has(name) ? `present\n${JSON.stringify(markers.get(name))}` : "absent"); }
            return result();
        }
        throw new Error(`Unimplemented Docker request: ${args.join(" ")}`);
    };
    return state;
}
