import {lstatSync, readFileSync, realpathSync} from "node:fs";
import path from "node:path";
import {prepareAgentDirectories, resolveAgentTool} from "./agent-runtime.mjs";
import {isDiagnostic, memoryLimitBytes, normalizeArguments, projectPath, validateComposerMaps} from "./phpactor-cli.mjs";

function readConfiguration(root) {
    const filename = path.join(root, ".phpactor.json");
    if (!lstatSync(filename, {throwIfNoEntry: false})?.isFile()) {
        throw new Error(`Phpactor requires a regular .phpactor.json in ${root}.`);
    }
    const local = JSON.parse(readFileSync(filename, "utf8"));
    if (!local || typeof local !== "object" || Array.isArray(local)) {
        throw new Error(`Phpactor configuration must be an object: ${filename}.`);
    }
    const yaml = lstatSync(path.join(root, ".phpactor.yml"), {throwIfNoEntry: false});
    if (yaml && !yaml.isFile()) { throw new Error("Phpactor YAML configuration must be a regular file."); }
    return {filename, local, hasYaml: Boolean(yaml)};
}

export function createPhpactor({exec: {exec}, git, lock: {withLock}, index_control: {runIndexProcess}}) {
    const configArgs = ["config:dump", "--config-only"];

    function validateWorktree(paths, root) {
        if (root === paths.main || git.gitOptional(root, "rev-parse", "--show-toplevel") !== root
            || !git.worktreeList(paths.main).some(entry => entry.path === root)) {
            throw new Error("Phpactor requires a linked worktree of the managing checkout.");
        }
    }

    async function effectiveConfiguration(command, root, env) {
        const {filename, local, hasYaml} = readConfiguration(root);
        const {stdout} = await exec(command, [...configArgs, "--working-dir", root], {cwd: root, env});
        const effective = JSON.parse(stdout);
        if (effective["core.trusted"] !== true || effective["file_path_resolver.project_root"] !== root
            || !effective["core.project_config_candidates"]?.includes(filename)) {
            throw new Error(`Phpactor did not load trusted configuration for ${root}.`);
        }
        const indexPath = effective["indexer.index_path"];
        if (typeof indexPath === "string") {
            projectPath(root, indexPath.replaceAll("%project_root%", root).replaceAll("%cache%", env.XDG_CACHE_HOME));
        }
        if (!hasYaml) {
            for (const [key, value] of Object.entries(local)) {
                if ((key.startsWith("indexer.") || key === "core.min_memory_limit") && JSON.stringify(effective[key]) !== JSON.stringify(value)) {
                    throw new Error(`Phpactor ignored local setting ${key} in ${filename}.`);
                }
            }
        }
        return effective;
    }

    async function toolEnvironment(paths, root) {
        const env = {...process.env, ...prepareAgentDirectories(root)};
        const php = async args => {
            const command = await resolveAgentTool(exec, paths.main, "php");
            const result = await exec(command, args, {cwd: root, env});
            return result.stdout;
        };
        const ini = path.join(root, ".serena/php-conf.d");
        if (lstatSync(ini, {throwIfNoEntry: false})) {
            if (projectPath(root, ini) !== ini || !lstatSync(ini).isDirectory()) {
                throw new Error(`PHP INI directory must belong to ${root}.`);
            }
            const defaults = env.PHP_INI_SCAN_DIR ?? await php(["-r", "echo PHP_CONFIG_FILE_SCAN_DIR;"]);
            env.PHP_INI_SCAN_DIR = `${defaults}${path.delimiter}${ini}`;
        }
        // Let the selected executable's own requirements check host PHP.
        delete env.BOX_REQUIREMENT_CHECKER;
        return {env, php};
    }

    async function preparePhpactorConfig(paths, root, {log} = {}) {
        validateWorktree(paths, root);
        readConfiguration(root);
        const command = await resolveAgentTool(exec, paths.main, "phpactor");
        const {env} = await toolEnvironment(paths, root);
        return withLock(path.join(root, "var/agent/locks/phpactor-trust.lock"), "exclusive", async () => {
            await exec(command, ["config:trust", "--trust", "--no-interaction", "--working-dir", root], {cwd: root, env, log});
            return effectiveConfiguration(command, root, env);
        });
    }

    async function launch(paths, root, args) {
        validateWorktree(paths, root);
        const command = await resolveAgentTool(exec, paths.main, "phpactor");
        const {env, php} = await toolEnvironment(paths, root);
        const effective = await effectiveConfiguration(command, root, env);
        const normalized = normalizeArguments(root, args.length ? args : ["language-server"]);
        if (normalized.length === 2 && normalized.every((value, index) => value === configArgs[index])) {
            process.stdout.write(`${JSON.stringify(effective)}
`);
            return {code: 0};
        }
        if (effective["composer.class_maps_only"] !== true) {
            throw new Error("Managed Phpactor requires composer.class_maps_only for project commands.");
        }
        if (!isDiagnostic(normalized)) {
            const limit = await php(["-r", 'echo ini_get("memory_limit");']);
            const bytes = memoryLimitBytes(limit);
            if (limit !== "-1" && (!Number.isFinite(bytes) || bytes < effective["core.min_memory_limit"])) {
                throw new Error(`Host PHP memory_limit ${limit} is below the project's Phpactor minimum.`);
            }
            await validateComposerMaps(root, php, effective);
        }
        return runIndexProcess(root, "phpactor", command, ["--working-dir", root, ...normalized], {environment: env});
    }

    return {preparePhpactorConfig, launch};
}
