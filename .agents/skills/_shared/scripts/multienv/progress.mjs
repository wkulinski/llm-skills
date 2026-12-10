import {AsyncLocalStorage} from "node:async_hooks";
import {appendFileSync, mkdirSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import path from "node:path";
import process from "node:process";

const progress = new AsyncLocalStorage();

export function progressLog() {
    return progress.getStore()?.log;
}

// Only caller-selected phase/resource names and counters are emitted. Exception
// messages, command arguments and file contents are deliberately not telemetry.
export function beginPhase(name, details = {}) {
    const context = progress.getStore();
    if (!context) { return () => { return; }; }
    const id = ++context.sequence, started = performance.now();
    const emit = event => {
        const line = `[env] ${JSON.stringify({time: new Date().toISOString(), issue: context.issue, operation: context.operation, id, phase: name, ...details, ...event})}\n`;
        appendFileSync(context.log, line, {mode: 0o600});
        if (process.env.MULTIENV_QUIET !== "1") { process.stderr.write(line); }
    };
    emit({event: "start"});
    let finished = false;
    return (result, counters = {}) => {
        if (finished) { return; }
        finished = true;
        emit({event: "end", result, durationMs: performance.now() - started, ...counters});
    };
}

export async function phase(name, action, details = {}, counters = {}) {
    const finish = beginPhase(name, details);
    try {
        const result = await action();
        const exitCode = Number.isInteger(result?.code) ? result.code : null;
        finish(exitCode !== null && exitCode !== 0 ? "failed" : "ok", {...counters, ...(exitCode !== null ? {exitCode} : {})});
        return result;
    } catch (error) {
        finish("failed", counters);
        throw error;
    }
}

export function withLifecycleProgress(paths, issue, operation, action) {
    const directory = path.join(paths.main, "var/agent/logs");
    mkdirSync(directory, {recursive: true, mode: 0o700});
    const log = path.join(directory, `env-${issue}-${Date.now()}-${randomUUID()}.log`);
    return progress.run({issue, operation, log, sequence: 0}, () => phase(operation, action, {log}));
}
