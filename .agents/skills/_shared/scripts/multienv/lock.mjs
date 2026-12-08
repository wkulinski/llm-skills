import { spawn } from "node:child_process";
import { assertLocksHeld, assertNotAborted, trackChild, underLock } from "./signals.mjs";
import {beginPhase} from "./progress.mjs";
import {setTimeout as sleep} from "node:timers/promises";

export const METADATA_LOCK_TIMEOUT_MS = 30000;

// flock owns the descriptor until the owner and its protected children close stdin.
export async function withLock(filename, mode, callback, {timeoutMs, nonblocking = false, reportWait = true, cleanup = false} = {}) {
    const assertAllowed = cleanup ? assertLocksHeld : assertNotAborted;
    assertAllowed();
    if (typeof timeoutMs !== "undefined" && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
        throw new Error("Lock timeout must be a non-negative number of milliseconds.");
    }
    const finishWaiting = reportWait ? beginPhase("lock-wait", {resource: filename, mode}) : () => { return; };
    // The separate group survives a signal to the owner's group, but not stdin
    // EOF. The blocking form stays portable; try-lock uses util-linux -E to
    // distinguish contention from acquisition/OS errors.
    const holder = trackChild(spawn("flock", [...(nonblocking ? ["-n", "-E", "75"] : []), mode === "shared" ? "-s" : "-x", filename, "sh", "-c", 'trap "" INT TERM; printf ready; cat >/dev/null'], {
        detached: true, stdio: ["pipe", "pipe", "pipe"],
    }), {role: "lock-holder", abortable: false});
    const closed = new Promise(resolve => holder.once("close", resolve));
    let acquired = false;
    let releasing = false;
    let lost = false;
    holder.once("exit", () => { lost = !releasing && acquired; });
    const lease = {
        filename,
        // A protected native task can inherit this pipe. Even if its CLI owner
        // dies, flock then waits for that task to close before releasing.
        control: holder.stdin,
        tasks: new Set(),
        assertHeld() {
            if (lost || holder.exitCode !== null || holder.signalCode !== null) {
                throw new Error(`Lock ownership lost: ${filename}`);
            }
        },
    };
    let timer;
    holder.stdin.on("error", () => {
        // The holder may exit while its input is closing.
    });
    try {
        await new Promise((resolve, reject) => {
            holder.once("error", reject);
            holder.once("exit", code => {
                if (nonblocking && !acquired && code === 75) { resolve(); return; }
                try {
                    assertAllowed();
                    throw new Error(`Lock acquisition failed (${code}): ${filename}`);
                } catch (error) {
                    reject(error);
                }
            });
            holder.stdout.once("data", () => { acquired = true; resolve(); });
            const abort = () => {
                if (!cleanup && !acquired) {
                    stopWaiting();
                    try { assertAllowed(); } catch (error) { reject(error); }
                }
            };
            process.on("SIGINT", abort);
            process.on("SIGTERM", abort);
            closed.then(() => {
                process.off("SIGINT", abort);
                process.off("SIGTERM", abort);
            });
            if (typeof timeoutMs !== "undefined") {
                timer = setTimeout(() => {
                    stopWaiting();
                    reject(new Error(`Timed out waiting ${timeoutMs} ms for lock: ${filename}`));
                }, timeoutMs);
            }
        });
        clearTimeout(timer);
        assertAllowed();
        if (nonblocking && !acquired) { finishWaiting("contended"); return {acquired: false}; }
        finishWaiting("ok");
        return await underLock(lease, async () => {
            lease.assertHeld();
            const result = await callback(lease);
            lease.assertHeld();
            return nonblocking ? {acquired: true, value: result} : result;
        });
    } finally {
        clearTimeout(timer);
        // Do not release exclusivity while a started protected child is alive.
        while (lease.tasks.size) {
            await Promise.all([...lease.tasks]);
        }
        const ownershipLost = acquired && (lost || holder.exitCode !== null || holder.signalCode !== null);
        releasing = true;
        holder.stdin.end();
        if (!acquired) { stopWaiting(); }
        await closed;
        finishWaiting("failed");
        if (ownershipLost) { throw new Error(`Lock ownership lost: ${filename}`); }
    }

    function stopWaiting() {
        if (!holder.pid || holder.exitCode !== null || holder.signalCode !== null) { return; }
        try { process.kill(-holder.pid, "SIGKILL"); } catch (error) {
            if (error.code !== "ESRCH") { throw error; }
        }
    }
}

// Test all slots before waiting; blocking on one busy slot would ignore another
// free slot. Keep stable OS lock files, including after cancellation or failure.
export async function withLockSlot(filenames, callback) {
    if (!filenames.length || new Set(filenames).size !== filenames.length) { throw new Error("Distinct lock slots are required."); }
    for (;;) {
        assertNotAborted();
        const result = await tryLockSlots(filenames, callback);
        if (result) { return result.value; }
        await sleep(50);
    }
}

async function tryLockSlots(filenames, callback) {
    for (const filename of filenames) {
        const result = await withLock(filename, "exclusive", callback, {nonblocking: true, reportWait: false});
        if (result.acquired) { return result; }
    }
    return null;
}
