#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {isMainModule} from "./is-main-module.mjs";

export const SESSION_MODEL_ENV = "OPENCODE_SESSION_MODEL";
export const SESSION_REASONING_ENV = "OPENCODE_SESSION_VARIANT";

function value(input) {
    return typeof input === "string" && input.trim() ? input.trim() : null;
}

function profile(runtime, source, modelName, effort) {
    const model = value(modelName);
    const reasoning = value(effort);
    const status = model && reasoning ? "detected" : model || reasoning ? "partial" : "unknown";
    return {status, runtime, model, reasoning, source};
}

// Never substitute a different session or accept a path/glob from the environment.
function sessionFiles(root, id, pattern) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id)) {
        return [];
    }
    return fs.globSync(pattern, {cwd: root}).map((file) => path.join(root, file));
}

// Read backwards in bounded chunks. A torn record must not expose an older profile.
function* records(file) {
    const fd = fs.openSync(file, "r");
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            return;
        }
        const data = Buffer.alloc(Math.min(stat.size, 16 * 1024 * 1024));
        const start = stat.size - data.length;
        let end = data.length;
        for (let offset = end; offset > 0;) {
            const size = Math.min(offset, 65536);
            offset -= size;
            if (fs.readSync(fd, data, offset, size, start + offset) !== size) {
                return;
            }
            for (let i = offset + size - 1; i >= offset; i -= 1) {
                if (data[i] === 10) {
                    const line = data.toString("utf8", i + 1, end).trim();
                    if (line) {
                        yield JSON.parse(line);
                    }
                    end = i;
                }
            }
        }
        if (start === 0 && end > 0) {
            yield JSON.parse(data.toString("utf8", 0, end));
        }
    } finally {
        fs.closeSync(fd);
    }
}

function codexProfile(env, id) {
    const root = path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
    const files = sessionFiles(root, id, `????/??/??/rollout-*-${id}.jsonl`);
    if (files.length !== 1) {
        return null;
    }
    let context;
    for (const {type, payload} of records(files[0])) {
        if (type === "turn_context") {
            context ??= payload;
        }
        if (type === "event_msg") {
            if (payload.type === "task_complete" || payload.type === "turn_aborted") {
                return null;
            }
            if (payload.type === "task_started") {
                return context?.turn_id && context.turn_id === payload.turn_id
                    ? profile("codex", "codex-turn-context", context.model, context.effort)
                    : null;
            }
        }
    }
    return null;
}

// Claude's Bash wrapper runs eval '<command>'. Bind the pending tool call to
// this shell, since the main agent and its subagents can share a session ID.
function pendingBash(file, id, shell) {
    const completed = new Set();
    for (const entry of records(file)) {
        if (entry.type !== "assistant" && entry.type !== "user") {
            continue;
        }
        if (entry.sessionId !== id || !Array.isArray(entry.message?.content)) {
            return null;
        }
        for (const block of entry.message.content) {
            if (block.type === "tool_result") {
                completed.add(block.tool_use_id);
            }
            if (block.type === "tool_use" && block.name === "Bash" && block.id && !completed.has(block.id)) {
                const command = value(block.input?.command);
                if (command && shell.includes(`eval '${command.replaceAll("'", "'\\''")}'`)) {
                    return entry;
                }
            }
        }
        if (entry.type === "assistant" || completed.size === 0) {
            return null;
        }
    }
    return null;
}

function claudeProfile(env, id) {
    const root = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
    const files = sessionFiles(root, id, `*/${id}.jsonl`);
    if (files.length !== 1) {
        return null;
    }
    const shell = fs.readFileSync(`/proc/${process.ppid}/cmdline`, "utf8");
    const agents = sessionFiles(path.dirname(files[0]), id, `${id}/subagents/agent-*.jsonl`);
    const matches = [files[0], ...agents].map((file) => pendingBash(file, id, shell)).filter(Boolean);
    if (matches.length !== 1) {
        return null;
    }
    const entry = matches[0];
    const effort = value(entry.perTurnEffort) || value(entry.effort);
    const current = value(env.CLAUDE_EFFORT);
    if (current && effort && current !== effort) {
        return null;
    }
    return profile("claude-code", "claude-tool-use", entry.message.model, current || effort);
}

export function detectSessionProfile(env = process.env) {
    const codex = value(env?.CODEX_THREAD_ID) || value(env?.CODEX_SESSION_ID);
    const claude = value(env?.CLAUDE_CODE_SESSION_ID);
    const openCode = value(env?.OPENCODE_SESSION_ID) || value(env?.[SESSION_MODEL_ENV]) || value(env?.[SESSION_REASONING_ENV]);
    if ([codex, claude, openCode].filter(Boolean).length !== 1) {
        return profile(null, null);
    }
    if (openCode) {
        return profile("opencode", "session-env", env[SESSION_MODEL_ENV], env[SESSION_REASONING_ENV]);
    }
    try {
        const result = codex ? codexProfile(env, codex) : claudeProfile(env, claude);
        if (result) {
            return result;
        }
    } catch {
        // Missing, unreadable or malformed transcript. Never print its contents.
    }
    return codex ? profile("codex", null) : profile("claude-code", "claude-env", null, env.CLAUDE_EFFORT);
}

if (isMainModule(import.meta.url)) {
    if (process.argv.length === 3 && process.argv[2] === "detect") {
        console.log(JSON.stringify(detectSessionProfile()));
    } else {
        console.error("Usage: session-profile.mjs detect");
        process.exitCode = ["--help", "-h"].includes(process.argv[2]) ? 0 : 1;
    }
}
