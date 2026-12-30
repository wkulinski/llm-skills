import {realpathSync} from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";

export async function loadProjectHooks(managementRoot, module) {
    const root = realpathSync(managementRoot);
    const filename = realpathSync(path.join(root, module));
    const relative = path.relative(root, filename);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("Project hooks module must resolve inside the managing checkout or the selected adapter checkout.");
    }
    return import(pathToFileURL(filename).href);
}

// Import promises belong to this configuration/engine, never to a global active project.
export function createHooks(configuration) {
    const modules = new Map();
    async function load(managementRoot) {
        if (!configuration.hooks?.module) { return null; }
        const root = configuration.adapterRoot ?? realpathSync(managementRoot);
        if (!modules.has(root)) {
            modules.set(root, (async () => {
                const exports = await loadProjectHooks(root, configuration.hooks.module);
                for (const command of configuration.commands) {
                    for (const name of [command.hook, command.evidence?.qualificationHook, command.evidence?.readinessHook].filter(Boolean)) {
                        if (typeof exports[name] !== "function") { throw new Error(`Missing project hook export: ${name}.`); }
                    }
                }
                return exports;
            })());
        }
        return modules.get(root);
    }

    async function invoke(name, context, {run, compose, assertActive}) {
        const exports = await load(context.managementRoot);
        if (typeof exports?.[name] !== "function") { throw new Error(`Missing project hook export: ${name}.`); }
        const pending = [];
        let active = true;
        const check = () => {
            if (!active) { throw new Error("Project hook context is no longer active."); }
            assertActive();
        };
        const track = action => {
            check();
            // Attach a rejection handler immediately, even when the hook forgets to await.
            const promise = Promise.resolve().then(() => { check(); return action(); });
            pending.push(promise.then(value => ({ok: true, value}), error => ({ok: false, error})));
            return promise;
        };
        let failure, value, failed = false;
        try {
            value = await exports[name](Object.freeze({...context,
                ...(context.volumeAt ? {volumeAt: (...args) => track(() => context.volumeAt(...args))} : {}),
                run: (command, args, options) => track(() => run(command, args, options)),
                compose: (args, options) => track(() => compose(args, options)), assertActive: check}));
        } catch (error) { failure = error instanceof Error ? error : new Error(String(error), {cause: error}); failed = true; }
        // Stop accepting new work, while already-started processes retain their lock lifelines.
        active = false;
        const results = await Promise.all(pending);
        if (failed) { throw failure; }
        const rejected = results.find(result => !result.ok);
        if (rejected) { throw rejected.error instanceof Error ? rejected.error : new Error(String(rejected.error), {cause: rejected.error}); }
        assertActive();
        return value;
    }
    return {load, invoke};
}
