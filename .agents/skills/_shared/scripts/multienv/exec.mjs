import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { AbortError, assertLocksHeld, assertNotAborted, isAborted, trackChild, taskLockLifelines } from "./signals.mjs";

function append(log, chunk) {
    if (log) {
        appendFileSync(log, chunk, {mode: 0o600});
    }
}

export async function exec(command, args, {cwd, input, env, log, cleanup = false, allowFailure = false} = {}) {
    assertLocksHeld();
    if (!cleanup) {
        assertNotAborted();
    }
    return new Promise((resolve, reject) => {
        const child = trackChild(spawn(command, args, {cwd, env, stdio: ["pipe", "pipe", "pipe", ...taskLockLifelines({cleanup})]}), {abortable: !cleanup});
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", data => {
            stdout += data.toString();
            append(log, data);
        });
        child.stderr.on("data", data => {
            stderr += data.toString();
            append(log, data);
        });
        child.once("error", () => reject(new Error(`Cannot launch ${command}.`)));
        child.once("close", code => {
            try { assertLocksHeld(); } catch (error) { reject(error); return; }
            if (!cleanup && isAborted()) {
                reject(new AbortError());
                return;
            }
            const result = {stdout: stdout.trim(), stderr: stderr.trim(), code};
            if (code === 0 || allowFailure) {
                resolve(result);
            } else {
                const detail = stderr.trim() ? ` ${stderr.trim()}` : "";
                reject(new Error(`${command} ${args[0] ?? ""} failed (${code}).${detail}`));
            }
        });
        child.stdin.on("error", () => {
            // The child may exit before consuming its input.
        });
        child.stdin.end(input ?? "");
    });
}

export async function spawnDetached(command, args, {cwd, env} = {}) {
    assertNotAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {cwd, env: env ?? process.env, detached: true, stdio: "ignore"});
        child.once("error", reject);
        child.once("spawn", () => {
            child.unref();
            resolve(child.pid);
        });
    });
}
