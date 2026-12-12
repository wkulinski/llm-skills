import process from "node:process";
import { AsyncLocalStorage } from "node:async_hooks";

const SIGNALS = { SIGINT: 130, SIGTERM: 143 };
const children = new Map();
const protectedLocks = new AsyncLocalStorage();
let signalCode = null;
let installed = false;

export class AbortError extends Error {
    constructor() {
        super("Build interrupted.");
        this.name = "AbortError";
    }
}

export function isAborted() {
    return signalCode !== null;
}

export function abortExitCode() {
    return signalCode;
}

function handleSignal(code, signal) {
    if (signalCode !== null) {
        process.exit(code);
    }
    signalCode = code;
    process.exitCode = code;
    for (const [child, {abortable, role, forwardSignal}] of children) {
        if (!abortable || role === "lock-holder") {
            continue;
        }
        try {
            child.kill(forwardSignal ? signal : "SIGTERM");
        } catch {
            // The child may have exited between iteration and kill.
        }
    }
    // The first signal must not impose a deadline on protected cleanup. A second
    // explicit signal still terminates the owner and closes its control pipes.
}

export function installSignalHandlers() {
    if (installed) {
        return;
    }
    installed = true;
    process.on("SIGINT", () => handleSignal(SIGNALS.SIGINT, "SIGINT"));
    process.on("SIGTERM", () => handleSignal(SIGNALS.SIGTERM, "SIGTERM"));
}

export function trackChild(child, { abortable = true, role = "task", forwardSignal = false } = {}) {
    children.set(child, {abortable, role, forwardSignal});
    child.once("close", () => children.delete(child));
    for (const lock of protectedLocks.getStore() ?? []) {
        if (role === "task") {
            const closed = new Promise(resolve => child.once("close", resolve));
            lock.tasks.add(closed);
            closed.then(() => lock.tasks.delete(closed));
        }
    }
    if (abortable && role !== "lock-holder" && signalCode !== null) {
        try {
            child.kill("SIGTERM");
        } catch {
            // Ignore a child that already exited.
        }
    }
    return child;
}

export function assertNotAborted() {
    assertLocksHeld();
    if (signalCode !== null) {
        throw new AbortError();
    }
}

// Also checked by cleanup operations: cancellation permits cleanup, loss of a lock does not.
export function assertLocksHeld() {
    for (const lock of protectedLocks.getStore() ?? []) {
        lock.assertHeld();
    }
}

export function underLock(lock, callback) {
    return protectedLocks.run([...(protectedLocks.getStore() ?? []), lock], callback);
}

export function taskLockLifelines({cleanup = false} = {}) {
    if (cleanup) { assertLocksHeld(); }
    else { assertNotAborted(); }
    return (protectedLocks.getStore() ?? []).map(lock => lock.control);
}

export function heldLock(filename) {
    const lock = (protectedLocks.getStore() ?? []).find(item => item.filename === filename);
    if (!lock) { throw new Error(`Required lock is not held: ${filename}`); }
    lock.assertHeld();
    return lock;
}
