import path from "node:path";
import {createHash} from "node:crypto";
import {lstatSync, mkdirSync, realpathSync, rmSync} from "node:fs";
import {installationFile} from "./installation.mjs";

function cmmRuntime(root) {
    const local = path.join(root, "var/agent/run/cmm");
    // Reserve room for the native daemon's socket reservation suffix on Linux.
    if (Buffer.byteLength(local) <= 56) { return {directory: local}; }
    const parent = path.join("/tmp", `multienv-cmm-${process.getuid()}`);
    const key = createHash("sha256").update(root).digest("hex").slice(0, 20);
    return {parent, directory: path.join(parent, key)};
}

function checkPrivateDirectory(directory, {create = false} = {}) {
    if (create) {
        try { mkdirSync(directory, {mode: 0o700}); }
        catch (error) { if (error.code !== "EEXIST") { throw error; } }
    }
    const info = lstatSync(directory, {throwIfNoEntry: false});
    if (info && (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))) {
        throw new Error(`Codebase Memory runtime must be owned and private: ${directory}.`);
    }
    return Boolean(info);
}

export function removeExternalCmmRuntime(project) {
    if (!lstatSync(project, {throwIfNoEntry: false})?.isDirectory()) { return; }
    const {parent, directory} = cmmRuntime(realpathSync(project));
    if (parent && checkPrivateDirectory(parent) && checkPrivateDirectory(directory)) {
        rmSync(directory, {recursive: true});
    }
}

export function agentPaths(project) {
    const root = realpathSync(project);
    const state = path.join(root, "var/agent/persistent/mcp");
    return {
        MULTIENV_AGENT_PROJECT_ROOT: root,
        CBM_ALLOWED_ROOT: root,
        CBM_CACHE_DIR: path.join(state, "codebase-memory"),
        CBM_RUNTIME_DIR: cmmRuntime(root).directory,
        SERENA_HOME: path.join(state, "serena"),
        XDG_CONFIG_HOME: path.join(state, "xdg/config"),
        XDG_DATA_HOME: path.join(state, "xdg/data"),
        XDG_CACHE_HOME: path.join(root, "var/agent/cache/mcp/xdg"),
    };
}

export function prepareAgentDirectories(project, {cmm = false} = {}) {
    const stores = agentPaths(project);
    if (stores.MULTIENV_AGENT_PROJECT_ROOT !== project) { throw new Error("Agent tools require the real worktree path."); }
    const {MULTIENV_AGENT_PROJECT_ROOT: root, CBM_ALLOWED_ROOT: _allowed, ...directories} = stores;
    const runtime = cmmRuntime(root);
    if (runtime.parent) {
        delete directories.CBM_RUNTIME_DIR;
        if (cmm) {
            checkPrivateDirectory(runtime.parent, {create: true});
            checkPrivateDirectory(runtime.directory, {create: true});
        }
    }
    for (const directory of new Set([...Object.values(directories), path.join(root, "var/agent/locks")])) {
        let current = root;
        for (const part of path.relative(root, directory).split(path.sep)) {
            current = path.join(current, part);
            try { mkdirSync(current, {mode: 0o700}); }
            catch (error) { if (error.code !== "EEXIST") { throw error; } }
            if (!lstatSync(current).isDirectory()) { throw new Error(`Agent tool state must use private real directories: ${current}.`); }
        }
    }
    return stores;
}

export async function resolveAgentTool(exec, managementRoot, name) {
    const envLoader = installationFile("_shared/scripts/env-load.sh");
    const {stdout} = await exec("bash", ["-c", 'source "$1" && resolve_tool_cmd "$2"', "multienv-tool", envLoader, name], {cwd: managementRoot});
    if (!stdout) { throw new Error(`Cannot resolve ${name} in the managing checkout.`); }
    return stdout.includes("/") ? path.resolve(managementRoot, stdout) : stdout;
}
