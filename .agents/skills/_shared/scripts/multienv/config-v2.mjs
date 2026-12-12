function projectPorts(ports, maxIssue, errors) {
    const bindings = Object.entries(ports?.bindings ?? {}).filter(([name]) => name !== "_comment");
    const offsets = Object.fromEntries(bindings.map(([name, binding]) => [name, binding.offset]));
    for (const [name, binding] of bindings) {
        if (!binding.kinds.length || new Set(binding.kinds).size !== binding.kinds.length) {
            errors.push({path: `$.ports.bindings.${name}.kinds`, message: "Expected a nonempty list of distinct environment kinds."});
        }
    }
    const limit = bindings.length ? Math.floor((65535 - ports.base - Math.max(...Object.values(offsets))) / ports.issueStep) : Number.MAX_SAFE_INTEGER;
    if (limit < 1) { errors.push({path: "$.ports", message: "The complete port map must fit issue 1 in 1..65535."}); }
    if (maxIssue !== undefined && maxIssue > limit) {
        errors.push({path: "$.maxIssue", message: `Must not exceed the safe port limit ${limit}.`});
    }
    return {offsets, bindings, limit};
}

// Pure projection of the public v2 declaration. Compose models and project hooks
// are resolved by their runtime owners, never by static configuration parsing.
export function projectVersion2(input, errors) {
    const {namespace} = input;
    const enabled = section => section !== undefined && section.enabled !== false;
    const {integrations = [], ports, stack = {}, workspace = {}, templates, edge, ...common} = input;
    const {offsets, bindings, limit} = projectPorts(ports, input.maxIssue, errors);
    if (new Set(integrations).size !== integrations.length) {
        errors.push({path: "$.integrations", message: "Expected distinct integrations."});
    }
    const names = {
        ...(Object.hasOwn(offsets, "http") ? {localAddress: "http://localhost:{port.http}", tailnetAddress: "https://{nodeName}:{port.http}"} : {}),
        ...input.names,
    };
    const stacks = stack.kinds ?? {};
    const migrationPatterns = (input.migrationDirectories ?? []).map(directory => {
        if (directory.includes("**")) { errors.push({path: "$.migrationDirectories", message: "Use a single * for a directory segment, not **."}); }
        return directory.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+");
    });
    const result = {...common, maxIssue: input.maxIssue ?? limit, names,
        features: {dev: enabled(stacks.dev), test: enabled(stacks.test), templates: enabled(templates), edge: enabled(edge),
            ...Object.fromEntries(["cmm", "serena", "phpactor", "plans"].map(name => [name, integrations.includes(name)]))},
        ...(ports ? {ports: {base: ports.base, issueStep: ports.issueStep, offsets,
            dev: bindings.filter(([, entry]) => entry.kinds.includes("dev")).map(([name]) => name),
            test: bindings.filter(([, entry]) => entry.kinds.includes("test")).map(([name]) => name)}} : {}),
        stack: {unsetEnvironment: stack.unsetEnvironment ?? [], kinds: stacks,
            composeFiles: {}, environmentFiles: {}, profiles: {}, imageTag: {}, imageInputs: {}, imageEnvironment: {}, services: {}, readiness: {}},
        workspace: {...workspace, links: (workspace.links ?? []).map(link => typeof link === "string" ? {source: link, target: link} : link)},
    };
    result.workspace.generatedDirectories = [...new Set([
        ...(input.installers?.composer ? ["vendor"] : []),
        ...(input.installers?.yarn ? ["node_modules", ".yarn/install-state.gz"] : []),
        ...(workspace.generatedDirectories ?? []),
    ])];
    if (input.database?.expectedEnvironmentFiles) {
        result.database = {...input.database, driver: "postgresql", kinds: Object.fromEntries(["dev", "test"].map(kind => [kind, {
            ...input.database.kinds?.[kind],
            application: {passwordEnvironment: input.database.passwordEnvironment},
            ...(input.database.templatePasswordEnvironment ? {template: {passwordEnvironment: input.database.templatePasswordEnvironment}} : {}),
        }]))};
    }
    if (input.migrationDirectories) {
        result.migrationPaths = migrationPatterns.map(pattern => `^${pattern}/`);
    }
    for (const kind of ["dev", "test"]) {
        const section = stacks[kind] ?? {};
        result.stack.composeFiles[kind] = {local: [], ci: [], edge: [], ...section.composeFiles};
        result.stack.environmentFiles[kind] = section.environmentFiles ?? [];
        result.stack.profiles[kind] = section.profiles ?? [];
        const image = {...stack.image, ...section.image};
        if (image.tag !== undefined) { result.stack.imageTag[kind] = image.tag; }
        result.stack.imageInputs[kind] = image.inputs ?? [];
        result.stack.imageEnvironment[kind] = image.environment ?? "APP_IMAGE";
        const services = {...stack.services, ...section.services};
        if (Object.keys(services).length) { result.stack.services[kind] = services; }
        const readiness = section.readiness ?? (kind === "dev" && result.features.dev ? names.localAddress : undefined);
        if (readiness !== undefined) { result.stack.readiness[kind] = readiness; }
    }
    if (templates !== undefined) {
        const {enabled: _enabled, ...declaration} = templates;
        result.templates = {projectName: `${namespace}-tpl-{key}`, imageTag: `${namespace}-tpl-app:{commit}-{kind}`, ...declaration, kinds: {...declaration.kinds}};
        for (const [kind, section] of Object.entries(result.templates.kinds)) {
            result.templates.kinds[kind] = {...section,
                composeFile: section.imageComposeFile ?? stacks[kind]?.composeFiles?.ci?.[0],
                migrationPaths: migrationPatterns.map(pattern => `^${pattern}$`),
                seedPaths: [...(templates.seedInputs?.common ?? []), ...(templates.seedInputs?.[kind] ?? [])].map(seed => typeof seed === "string" ? {path: seed} : seed),
            };
        }
    }
    if (edge !== undefined) {
        if (result.features.edge && !edge.composeFile) {
            errors.push({path: "$.edge.composeFile", message: "Enabled edge requires a Compose file."});
        }
        const {enabled: _enabled, ...declaration} = edge;
        result.edge = {configDirectory: ".worktree/config/edge", ...declaration};
    }
    return result;
}
