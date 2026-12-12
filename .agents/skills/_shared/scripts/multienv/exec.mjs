import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import process from "node:process";
import {constants} from "node:os";
import { AbortError, assertLocksHeld, assertNotAborted, isAborted, trackChild, taskLockLifelines } from "./signals.mjs";

function append(log, chunk) {
    if (log) {
        appendFileSync(log, chunk, {mode: 0o600});
    }
}

export async function exec(command, args, {cwd, input, env, log, cleanup = false, allowFailure = false, stdio = "capture"} = {}) {
    if (!["capture", "inherit"].includes(stdio)) { throw new Error("Invalid process stdio mode."); }
    assertLocksHeld();
    if (!cleanup) {
        assertNotAborted();
    }
    return new Promise((resolve, reject) => {
        const child = trackChild(spawn(command, args, {cwd, env, stdio: [...(stdio === "inherit" ? ["inherit", "inherit", "inherit"] : ["pipe", "pipe", "pipe"]), ...taskLockLifelines({cleanup})]}), {abortable: !cleanup, forwardSignal: stdio === "inherit"});
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", data => {
            stdout += data.toString();
            append(log, data);
        });
        child.stderr?.on("data", data => {
            stderr += data.toString();
            append(log, data);
        });
        child.once("error", () => reject(new Error(`Cannot launch ${command}.`)));
        child.once("close", (exitCode, signal) => {
            try { assertLocksHeld(); } catch (error) { reject(error); return; }
            if (!cleanup && isAborted()) {
                reject(new AbortError());
                return;
            }
            const code = exitCode ?? 128 + (constants.signals[signal] ?? 0);
            const result = {stdout: stdout.trim(), stderr: stderr.trim(), code};
            if (code === 0 || allowFailure) {
                resolve(result);
            } else {
                const detail = stderr.trim() ? ` ${stderr.trim()}` : "";
                reject(new Error(`${command} ${args[0] ?? ""} failed (${code}).${detail}`));
            }
        });
        child.stdin?.on("error", () => {
            // The child may exit before consuming its input.
        });
        child.stdin?.end(input ?? "");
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
