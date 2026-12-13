import {lstatSync, readFileSync} from "node:fs";
import path from "node:path";

// The library selects the existing writer; consumers declare entry paths only.
export const dependencyWriterProtocol = 4;
const events = ["preinstall", "install", "postinstall", "prepare"];
const safe = relative => typeof relative === "string" && !path.posix.isAbsolute(relative)
    && !/[\\\x00-\x1f]/.test(relative) && relative.split("/").every(part => part && part !== "." && part !== "..");
function regular(root, relative) {
    let filename = root;
    const parts = relative.split("/");
    return parts.every((part, index) => {
        filename = path.join(filename, part);
        const stat = lstatSync(filename, {throwIfNoEntry: false});
        return index === parts.length - 1 ? stat?.isFile() === true : stat?.isDirectory() === true;
    });
}
const json = (root, relative) => JSON.parse(readFileSync(path.join(root, relative), "utf8"));

function localDependency(spec) {
    if (typeof spec !== "string") { return {valid: false}; }
    let decoded = spec;
    try { for (let count = 0; count < 3; count++) { decoded = decodeURIComponent(decoded); } }
    catch { return {valid: false}; }
    const local = decoded.match(/file:([^#&~]+)/)?.[1];
    if (!local) { return {valid: !/(?:^|:)(portal|link|exec):/.test(decoded)}; }
    return {valid: local.startsWith("vendor/") && safe(local), local};
}

function yarnDependencies(root) {
    if (!regular(root, "package.json")) { return null; }
    const manifest = json(root, "package.json");
    const specs = [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.resolutions];
    return {manifest, dependencies: specs.flatMap(group => Object.values(group ?? {})).map(localDependency)};
}

// This selector survives the existing preset's ordered spread of Yarn inputs.
// Resolve at hashing/qualification time, against the executing issue worktree.
export function installerInputs(root, evidence) {
    return (evidence?.inputs ?? []).flatMap(input => {
        if (input.discover !== "yarn") { return [input]; }
        const checked = yarnDependencies(root);
        const paths = checked?.dependencies.filter(item => item.valid && item.local)
            .flatMap(item => ["composer.lock", `${item.local}/package.json`]) ?? [];
        return [{path: input.path}, ...[...new Set(paths)].map(path => ({path}))];
    }).filter((input, index, inputs) => inputs.findIndex(other => JSON.stringify(other) === JSON.stringify(input)) === index);
}

export function yarnInputs({root, evidence}) {
    if (!regular(root, "package.json") || !regular(root, "yarn.lock") || !regular(root, ".yarnrc.yml")) { return null; }
    const checked = yarnDependencies(root), {manifest, dependencies} = checked;
    const yarnrc = readFileSync(path.join(root, ".yarnrc.yml"), "utf8");
    if (manifest.workspaces || !/^nodeLinker:\s*node-modules\s*$/m.test(yarnrc)
        || /^\s*(plugins|yarnPath):/m.test(yarnrc) || events.some(event => manifest.scripts?.[event])) { return null; }
    const paths = new Set(installerInputs(root, evidence).map(input => input.path));
    if (!dependencies.every(item => item.valid && (!item.local || paths.has("composer.lock")
        && paths.has(`${item.local}/package.json`) && regular(root, "composer.lock") && regular(root, `${item.local}/package.json`)))) { return null; }
    return {manifest, paths};
}
export const qualifyYarn = context => yarnInputs(context) !== null;

export function qualifyComposer({root, runtime}) {
    if (!runtime || !regular(root, "composer.json") || !regular(root, "composer.lock")) { return false; }
    const manifest = json(root, "composer.json");
    const {COMPOSER = "", COMPOSER_NO_DEV = ""} = runtime.environment;
    return ["", "composer.json", "./composer.json"].includes(COMPOSER)
        && ["", "0", "1"].includes(COMPOSER_NO_DEV)
        && !manifest.config?.["classmap-authoritative"] && !manifest.config?.["optimize-autoloader"]
        && ![manifest.autoload, manifest["autoload-dev"]].some(item => item?.classmap?.length)
        && !Object.values(manifest.repositories ?? {}).some(item => item.type === "path");
}

// Legacy TEST fixtures depend on the autoloader alone. Installer output
// validation below deliberately requires additional metadata.
export function composerAutoloadPresent(root) {
    return regular(root, "vendor/autoload.php");
}

export function composerReady({root, worktree, runtime}) {
    const lock = json(worktree, "composer.lock");
    const dev = runtime?.environment?.COMPOSER_NO_DEV === "1" ? [] : lock["packages-dev"] ?? [];
    const needsRuntime = [...(lock.packages ?? []), ...dev].some(pkg => pkg.name === "symfony/runtime");
    return composerAutoloadPresent(root) && regular(root, "vendor/composer/installed.json")
        && (!needsRuntime || regular(root, "vendor/autoload_runtime.php"));
}

export function qualifyInstaller(name, context, args) {
    const allowed = name === "composer" ? ["--no-interaction", "--prefer-dist", "--no-scripts"] : ["--immutable"];
    if (args[0] !== name || args[1] !== "install" || args.slice(2).some(arg => !allowed.includes(arg))
        || name === "composer" && !args.includes("--no-scripts")) { return false; }
    return name === "composer" ? qualifyComposer(context) : qualifyYarn(context);
}

export function installerCommands(installers = {}) {
    return ["composer", "yarn"].filter(name => installers[name]).map(name => {
        const {extraInputs = [], ...command} = installers[name];
        const composer = name === "composer";
        return {id: name, operations: ["devDependencies", "testDependencies"], mode: "service", ...command,
            completion: "Installer and evidence publication succeed.", resume: "Reuse matching input and output evidence.",
            evidence: {
                installer: name,
                inputs: [...(composer ? [{path: "composer.json"}, {path: "composer.lock"}, {path: "auth.json"}]
                    : [{path: "package.json", discover: "yarn"}, {path: "yarn.lock"}, {path: ".yarnrc.yml"}, {path: ".npmrc"}, {path: ".yarn/patches"}]),
                ...extraInputs.map(path => ({path}))],
                readyFiles: composer ? ["vendor/autoload.php", "vendor/composer/installed.json"] : ["node_modules/.yarn-state.yml", ".yarn/install-state.gz"],
                sharedDirectories: composer ? ["vendor"] : ["node_modules", ".yarn/install-state.gz"],
                allowedSymlinkTargets: composer ? ["vendor"] : ["vendor", "node_modules"],
                environmentPrefixes: composer ? ["COMPOSER", "PHP_", "PATH", "LANG", "LC_", "TZ"]
                    : ["CI", "COREPACK_", "NODE_", "NPM_CONFIG_", "npm_config_", "YARN_", "PATH", "LANG", "LC_", "TZ", "UID", "GID", "SASS_", "WEBPACK_", "BABEL_"],
                ownershipDirectories: composer ? [] : ["node_modules", ".yarn"],
            }};
    });
}
