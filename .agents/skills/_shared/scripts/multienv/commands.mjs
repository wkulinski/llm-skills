import {cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync} from "node:fs";
import path from "node:path";
import process from "node:process";
import {renderTemplate} from "./config.mjs";
import {assertVolumePurposes} from "./postgresql.mjs";
import {createHooks} from "./hooks.mjs";
import {createEvidence, dependencyUser} from "./evidence.mjs";

export function createCommands(dependencies, configuration) {
    const hooks = createHooks(configuration);
    const evidence = createEvidence(dependencies, configuration);
    const direct = (_id, action) => action();
    const selected = (operation, kind) => configuration.commands.filter(command => command.operation === operation && (!command.kind || command.kind === kind));
    const assertActive = () => dependencies.signals.assertNotAborted();
    const present = filename => { try { lstatSync(filename); return true; } catch (error) { if (error.code === "ENOENT") { return false; } throw error; } };

    function within(root, filename) {
        const relative = path.relative(realpathSync(root), realpathSync(filename));
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) { throw new Error("Project workspace path escapes its checkout."); }
    }
    function target(worktree, relative) {
        const filename = path.join(worktree, relative);
        let parent = filename;
        while (!present(parent)) { parent = path.dirname(parent); }
        within(worktree, parent);
        return filename;
    }
    function values(context) {
        const {issue = null, kind = null, worktree, paths, managementRoot = paths?.main, image, images = {}, edgeEnabled = false, nodeName} = context;
        const naming = configuration.naming;
        const [uid, gid] = dependencyUser().split(":");
        return Object.freeze({issue, kind, worktree, managementRoot, image, uid, gid, appImage: images.dev ?? (kind === "dev" ? image : undefined),
            appImageTest: images.test ?? (kind === "test" ? image : undefined),
            ...(issue === null ? {} : {alias: naming.envAlias(issue), projectBase: naming.projectBase(issue),
                projectName: kind ? naming.projectName(issue, kind) : undefined, defaultUri: edgeEnabled && nodeName ? naming.tailnetAddress(nodeName, issue) : naming.localAddress(issue),
                ...Object.fromEntries(Object.entries(naming.ports(issue)).map(([key, value]) => [`port.${key}`, value]))}),
            ...context.variables});
    }
    // Restrict substitution to public variables so inline scripts/JSON keep literal braces.
    const render = (text, variables) => text.replace(/\{(?:issue|kind|alias|projectBase|projectName|worktree|managementRoot|image|appImage|appImageTest|defaultUri|templateAttempt|uid|gid|port\.[A-Za-z_][A-Za-z0-9_-]*)\}/g,
        token => renderTemplate(token, variables));
    async function validate(managementRoot) {
        const exports = await hooks.load(managementRoot);
        if (configuration.version === 2 && (exports?.lifecycle !== undefined && !configuration.adapterLifecycle
            || exports?.composeBase !== undefined && exports.composeBase !== configuration.composeBase
            || exports?.environmentFiles !== undefined && configuration.projectEnvironmentFiles !== exports.environmentFiles)) {
            throw new Error("Load v2 adapter declarations with loadProjectConfiguration before executing the engine.");
        }
    }

    async function execute(command, context, shared) {
        const ensureActive = () => { assertActive(); context.assertActive?.(); };
        ensureActive();
        const variables = values(context), managementRoot = context.managementRoot ?? context.paths?.main;
        const commandEnvironment = Object.fromEntries(Object.entries(command.env ?? {}).map(([key, value]) => [key, render(value, variables)]));
        const env = {...(context.kind && context.image ? dependencies.docker.imageEnvironment(context.kind, context.image) : {}),
            ...commandEnvironment};
        const compose = (args, options = {}) => {
            ensureActive();
            const settings = {log: context.log, ...options, env: {...env, ...options.env}};
            if (context.compose) { return context.compose(args, settings); }
            if (context.issue === null || !context.kind) { throw new Error("Project command requires an explicit Compose stack context."); }
            return dependencies.docker.compose(context.worktree, context.issue, context.kind, context.edgeEnabled ?? false, args, settings);
        };
        const run = (binary, args, options = {}) => {
            ensureActive();
            return dependencies.exec.exec(binary, args, {...options, cwd: context.worktree, log: context.log, env: {...process.env, ...env, ...options.env, ...context.environment}});
        };
        const hookContext = {issue: context.issue ?? null, kind: context.kind ?? null, step: command.id,
            worktree: context.worktree, managementRoot, log: context.log, variables,
            volumeAt: async (service, target, {externalCache = false} = {}) => {
                ensureActive();
                const model = context.composeModel ? await context.composeModel()
                    : await dependencies.docker.composeModel(context.worktree, context.issue, context.kind, context.edgeEnabled ?? false,
                        {env: dependencies.docker.imageEnvironment(context.kind, context.image)});
                ensureActive();
                const mounts = (model.services?.[service]?.volumes ?? []).filter(mount => mount.target === target);
                const mount = mounts[0], definition = model.volumes?.[mount?.source];
                if (mounts.length !== 1 || mount.type !== "volume" || mount.read_only || !definition?.name) {
                    throw new Error(`Expected one writable named volume for ${service}:${target}.`);
                }
                if (externalCache) {
                    if (!definition.external || context.issue === null && !context.templateVolume) {
                        throw new Error("Expected an independent external cache.");
                    }
                    assertVolumePurposes(configuration, model, context.issue, context.kind, context.templateVolume);
                    if (definition.name === context.templateVolume) { throw new Error("Template data cannot be used as an external cache."); }
                }
                return definition.name;
            },
            ...(command.evidence ? {evidence: command.evidence} : {})};
        const host = {run, compose, assertActive: ensureActive};
        const args = command.args?.map(arg => render(arg, variables));
        const user = command.user ? render(command.user, variables) : null;
        const action = command.action ?? "exec";
        const service = (argv, identity) => compose([action, ...(action === "run" ? ["--rm", "--no-deps"] : []), "-T",
            ...(identity ? ["--user", identity] : []),
            ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), command.service, ...argv]);
        const invoke = async prefix => {
            if (command.mode === "hook") { await hooks.invoke(command.hook, hookContext, host); return; }
            if (command.mode === "host") { return run(args[0], args.slice(1)); }
            return service([...(prefix ?? []), ...args], user);
        };
        if (command.evidence) {
            await evidence.execute(command, context, {
                runtime: () => command.mode === "service"
                    ? dependencies.docker.dependencyRuntime(context, {action, service: command.service, user, env, compose,
                        environmentPrefixes: command.evidence.environmentPrefixes})
                    : null,
                contract: runtime => ({mode: command.mode, action, service: command.service, args, hook: command.hook, env: commandEnvironment,
                    hookSource: configuration.hooks?.module && (command.hook || command.evidence.qualificationHook || command.evidence.readinessHook)
                        ? readFileSync(path.join(configuration.adapterRoot ?? managementRoot, configuration.hooks.module), "utf8") : null,
                    runtime, ...(command.mode === "service" ? {} : {environment: Object.fromEntries(
                        Object.entries({...process.env, ...context.environment})
                            .filter(([name]) => command.evidence.environmentPrefixes.some(prefix => name.startsWith(prefix)))
                            .sort(([left], [right]) => left.localeCompare(right)))})}),
                run: invoke,
                ownership: argv => service(argv, "0:0"),
                hook: (name, root, runtime) => name ? hooks.invoke(name, {...hookContext, root, runtime}, host) : undefined,
            }, shared);
        } else { await invoke(); }
        ensureActive();
    }

    async function run(operation, context, step = direct) {
        await validate(context.managementRoot ?? context.paths.main);
        const candidates = selected(operation, context.kind);
        if (!context.templateCopy && candidates.some(command => command.requiresJournal) && !context.initializationSteps) {
            throw new Error("Missing database initialization journal. Verify provenance and restore a backup in isolation following the project recovery guide.");
        }
        const commands = candidates.filter(command => command.when !== "cold" || context.cold);
        const shared = evidence.start(commands, context);
        for (const command of commands) {
            const key = `${operation}:${command.id}`;
            if (command.when === "cold" && context.initializationSteps?.[key] === true) { continue; }
            await step(command.id, async () => {
                if (command.when === "cold") { await context.beginInitializationStep?.(key); }
                await execute(command, context, shared);
                if (command.when === "cold") { await context.completeInitializationStep?.(key); }
            });
        }
    }
    async function prepareWorkspace(context, step = direct) {
        assertActive();
        const root = context.paths.main;
        for (const [entries, missingOnly] of [[configuration.workspace.copy, false], [configuration.workspace.copyIfMissing, true]]) {
            for (const relative of entries) {
                const source = path.join(root, relative), destination = target(context.worktree, relative);
                if (!existsSync(source) || missingOnly && present(destination)) { continue; }
                within(root, source);
                mkdirSync(path.dirname(destination), {recursive: true});
                cpSync(source, destination, {recursive: true, dereference: true});
            }
        }
        for (const link of configuration.workspace.links) {
            const source = path.join(root, link.source), destination = path.join(context.worktree, link.target);
            if (present(destination) || !existsSync(source)) { continue; }
            target(context.worktree, link.target);
            within(root, source);
            mkdirSync(path.dirname(destination), {recursive: true});
            symlinkSync(source, destination);
        }
        await run("prepareWorkspace", context, step);
    }
    async function prepareFiles(context, step = direct) {
        await run("prepareFiles", context, step);
    }
    function projectEnvironment(context) {
        const mapping = configuration.projectEnvironmentFiles(Object.freeze({...values(context), title: context.title ?? "",
            edgeEnabled: Boolean(context.edgeEnabled), runtimeMode: context.runtimeMode ?? "full"}));
        if (!mapping || typeof mapping !== "object" || Array.isArray(mapping) || typeof mapping.then === "function") {
            Promise.resolve(mapping).catch(() => { return; });
            throw new Error("Adapter environmentFiles must return a synchronous path-to-values mapping.");
        }
        return mapping;
    }
    function* renderEnvironmentFiles(context) {
        const naming = configuration.naming;
        const files = naming.environmentFile({issue: context.issue, edgeEnabled: context.edgeEnabled, appImage: context.images.dev ?? "",
            appImageTest: context.images.test ?? "", defaultUri: context.edgeEnabled && context.nodeName ? naming.tailnetAddress(context.nodeName, context.issue) : naming.localAddress(context.issue),
            title: context.title ?? "", runtimeMode: context.runtimeMode ?? "full"});
        if (configuration.projectEnvironmentFiles) {
            const mapping = projectEnvironment(context);
            for (const [relative, entries] of Object.entries(mapping)) {
                if (!relative || path.isAbsolute(relative) || /[\\\x00-\x1f]/.test(relative) || relative.split("/").some(part => !part || part === "." || part === "..")
                    || !entries || typeof entries !== "object" || Array.isArray(entries)) { throw new Error("Invalid adapter environment file mapping."); }
                const content = Object.entries(entries).map(([key, value]) => {
                    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !["string", "number", "boolean"].includes(typeof value) || /[\x00\r\n]/.test(String(value))) {
                        throw new Error(`Invalid environment value for ${relative}:${key}.`);
                    }
                    const text = String(value);
                    return `${key}=${text.includes("'") || text.includes("\\") ? JSON.stringify(text).replaceAll("$", "\\$") : `'${text}'`}`;
                }).join("\n");
                files.push({path: relative, content});
            }
        }
        const rendered = new Map();
        for (const file of files) {
            const filename = target(context.worktree, file.path);
            const declared = new Map(file.content.split("\n").filter(line => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)).map(line => [line.slice(0, line.indexOf("=")), line]));
            const old = rendered.get(filename) ?? (existsSync(filename) ? readFileSync(filename, "utf8") : "");
            const seen = new Set();
            const lines = old.split("\n").flatMap(line => {
                const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
                if (!declared.has(key)) { return [line]; }
                if (seen.has(key)) { return []; }
                seen.add(key); return [declared.get(key)];
            });
            const missing = [...declared].filter(([key]) => !seen.has(key)).map(([, line]) => line);
            const content = old ? `${[...lines, ...missing].join("\n").replace(/\n+$/, "")}\n` : `${file.content.replace(/\n+$/, "")}\n`;
            rendered.set(filename, content);
            yield {path: file.path, filename, content, changed: content !== old};
        }
    }
    async function environmentFiles(context, step = direct) {
        assertActive();
        for (const {filename, content, changed} of renderEnvironmentFiles(context)) {
            if (changed) { dependencies.registry.atomicWrite(filename, content); }
        }
        await run("environmentFiles", context, step);
    }
    function readyFiles(worktree, operation, kind) {
        const commands = selected(operation, kind).filter(command => command.evidence);
        return commands.length > 0 && commands.every(command => command.evidence?.readyFiles.length > 0
            && command.evidence.readyFiles.every(relative => existsSync(path.join(worktree, relative))));
    }
    return {validate, run, selected, prepareWorkspace, prepareFiles, environmentFiles, renderEnvironmentFiles, projectEnvironment, readyFiles, invalidateDependencies: evidence.invalidate, manualWriter: evidence.manualWriter};
}
