import {cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync} from "node:fs";
import path from "node:path";
import process from "node:process";
import {renderTemplate} from "./config.mjs";
import {createHooks} from "./hooks.mjs";

export function createCommands(dependencies, configuration) {
    const hooks = createHooks(configuration);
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
        return Object.freeze({issue, kind, worktree, managementRoot, image, appImage: images.dev ?? (kind === "dev" ? image : undefined),
            appImageTest: images.test ?? (kind === "test" ? image : undefined),
            ...(issue === null ? {} : {alias: naming.envAlias(issue), projectBase: naming.projectBase(issue),
                projectName: kind ? naming.projectName(issue, kind) : undefined, defaultUri: edgeEnabled && nodeName ? naming.tailnetAddress(nodeName, issue) : naming.localAddress(issue),
                ...Object.fromEntries(Object.entries(naming.ports(issue)).map(([key, value]) => [`port.${key}`, value]))}),
            ...context.variables});
    }
    // Restrict substitution to public variables so inline scripts/JSON keep literal braces.
    const render = (text, variables) => text.replace(/\{(?:issue|kind|alias|projectBase|projectName|worktree|managementRoot|image|appImage|appImageTest|defaultUri|templateAttempt|port\.[A-Za-z_][A-Za-z0-9_-]*)\}/g,
        token => renderTemplate(token, variables));
    async function validate(managementRoot) { await hooks.load(managementRoot); }

    async function execute(command, context) {
        const ensureActive = () => { assertActive(); context.assertActive?.(); };
        ensureActive();
        const variables = values(context), managementRoot = context.managementRoot ?? context.paths?.main;
        const env = {...(context.kind && context.image ? dependencies.docker.imageEnvironment(context.kind, context.image) : {}),
            ...Object.fromEntries(Object.entries(command.env ?? {}).map(([key, value]) => [key, render(value, variables)]))};
        const compose = (args, options = {}) => {
            ensureActive();
            const settings = {...options, env: {...env, ...options.env}, log: context.log};
            if (context.compose) { return context.compose(args, settings); }
            if (context.issue === null || !context.kind) { throw new Error("Project command requires an explicit Compose stack context."); }
            return dependencies.docker.compose(context.worktree, context.issue, context.kind, context.edgeEnabled ?? false, args, settings);
        };
        const run = (binary, args, options = {}) => {
            ensureActive();
            return dependencies.exec.exec(binary, args, {...options, cwd: context.worktree, log: context.log, env: {...process.env, ...env, ...options.env, ...context.environment}});
        };
        if (command.mode === "hook") {
            await hooks.invoke(command.hook, {issue: context.issue ?? null, kind: context.kind ?? null, step: command.id,
                worktree: context.worktree, managementRoot, log: context.log, variables}, {run, compose, assertActive: ensureActive});
        } else {
            const args = command.args.map(arg => render(arg, variables));
            if (command.mode === "host") { await run(args[0], args.slice(1)); }
            else {
                const action = command.action ?? "exec";
                await compose([action, ...(action === "run" ? ["--rm", "--no-deps"] : []), "-T",
                    ...(command.user ? ["--user", render(command.user, variables)] : []),
                    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), command.service, ...args]);
            }
        }
        ensureActive();
    }

    async function run(operation, context, step = direct) {
        await validate(context.managementRoot ?? context.paths.main);
        for (const command of selected(operation, context.kind)) {
            if (command.when === "cold" && !context.cold) { continue; }
            await step(command.id, () => execute(command, context));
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
    async function environmentFiles(context, step = direct) {
        assertActive();
        const naming = configuration.naming;
        const files = naming.environmentFile({issue: context.issue, edgeEnabled: context.edgeEnabled, appImage: context.images.dev ?? "",
            appImageTest: context.images.test ?? "", defaultUri: context.edgeEnabled && context.nodeName ? naming.tailnetAddress(context.nodeName, context.issue) : naming.localAddress(context.issue),
            title: context.title ?? "", runtimeMode: context.runtimeMode ?? "full"});
        for (const file of files) {
            const filename = target(context.worktree, file.path);
            const declared = new Map(file.content.split("\n").filter(line => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)).map(line => [line.slice(0, line.indexOf("=")), line]));
            const old = existsSync(filename) ? readFileSync(filename, "utf8") : "";
            const seen = new Set();
            const lines = old.split("\n").flatMap(line => {
                const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
                if (!declared.has(key)) { return [line]; }
                if (seen.has(key)) { return []; }
                seen.add(key); return [declared.get(key)];
            });
            const missing = [...declared].filter(([key]) => !seen.has(key)).map(([, line]) => line);
            const content = old ? `${[...lines, ...missing].join("\n").replace(/\n+$/, "")}\n` : `${file.content.replace(/\n+$/, "")}\n`;
            if (content !== old) { dependencies.registry.atomicWrite(filename, content); }
        }
        await run("environmentFiles", context, step);
    }
    function readyFiles(worktree, operation, kind) {
        const commands = selected(operation, kind).filter(command => command.evidence);
        return commands.length > 0 && commands.every(command => command.evidence?.readyFiles.length > 0
            && command.evidence.readyFiles.every(relative => existsSync(path.join(worktree, relative))));
    }
    return {validate, run, selected, prepareWorkspace, prepareFiles, environmentFiles, readyFiles};
}
