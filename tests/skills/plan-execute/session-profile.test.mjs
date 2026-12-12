import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, beforeEach, it} from "vitest";
import {detectSessionProfile} from "../../../.agents/skills/_shared/scripts/session-profile.mjs";

const script = fileURLToPath(new URL("../../../.agents/skills/_shared/scripts/session-profile.mjs", import.meta.url));
const id = "12345678-1234-1234-1234-123456789abc";
let root;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-profile-"));
});
afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

function append(file, ...entries) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.appendFileSync(file, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
}

function turn(turnId, model, effort) {
    return [
        {type: "event_msg", payload: {type: "task_started", turn_id: turnId}},
        {type: "turn_context", payload: {turn_id: turnId, model, effort}},
    ];
}

it("reads only the active Codex turn, including across chunk boundaries and changes of model", () => {
    const env = {CODEX_HOME: root, CODEX_THREAD_ID: id};
    const file = path.join(root, "sessions/2026/12/12", `rollout-date-${id}.jsonl`);
    append(file, ...turn("a", "first", "medium"), {type: "response_item", text: "ł".repeat(40000)});
    append(file.replace(id, id.replace("1", "2")), ...turn("other", "unrelated", "max"));
    assert.deepEqual(detectSessionProfile(env), {
        status: "detected", runtime: "codex", source: "codex-turn-context", model: "first", reasoning: "medium",
    });
    const [start, context] = turn("b", "second", "high");
    append(file, start);
    assert.equal(detectSessionProfile(env).status, "unknown");
    append(file, context);
    assert.equal(detectSessionProfile(env).model, "second");
    append(file, ...turn("c", "third"));
    assert.equal(detectSessionProfile(env).status, "partial");
    append(file, {type: "event_msg", payload: {type: "task_complete"}});
    assert.equal(detectSessionProfile(env).status, "unknown");
});

it("rejects ambiguous, torn, missing and mismatched Codex records without leaking transcript data", () => {
    const env = {CODEX_HOME: root, CODEX_SESSION_ID: id};
    const file = path.join(root, "sessions/2026/12/12", `rollout-date-${id}.jsonl`);
    assert.equal(detectSessionProfile(env).status, "unknown");
    append(file, turn("a")[0], turn("b", "other", "high")[1]);
    assert.equal(detectSessionProfile(env).status, "unknown");
    append(file, ...turn("b", "new", "high"));
    fs.appendFileSync(file, '{"secret":"private');
    const result = spawnSync(process.execPath, [script, "detect"], {env, encoding: "utf8"});
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(JSON.parse(result.stdout).status, "unknown");
    assert.ok(!result.stdout.includes("private"));
    append(file.replace("date", "copy"), ...turn("b", "new", "high"));
    assert.equal(detectSessionProfile(env).status, "unknown");
});

it("never combines evidence across runtimes", () => {
    assert.equal(detectSessionProfile({CODEX_THREAD_ID: id, OPENCODE_SESSION_MODEL: "model",
        OPENCODE_SESSION_VARIANT: "high"}).status, "unknown");
    assert.equal(detectSessionProfile({CLAUDE_CODE_SESSION_ID: "*", CLAUDE_CONFIG_DIR: root,
        CLAUDE_EFFORT: "high"}).status, "partial");
    assert.equal(detectSessionProfile({}).status, "unknown");
});

const command = 'node "$SCRIPT" detect';
function bashCall(model, input = command) {
    return {sessionId: id, type: "assistant", perTurnEffort: "high", message: {model, content: [
        {type: "tool_use", name: "Bash", id: "tool", input: {command: input}},
    ]}};
}

function claude(effort = "high") {
    const env = {CLAUDE_CODE_SESSION_ID: id, CLAUDE_CONFIG_DIR: root, CLAUDE_EFFORT: effort,
        SCRIPT: script, PATH: path.dirname(process.execPath)};
    const result = spawnSync("/bin/bash", ["-c", `eval '${command}'; :`], {env, encoding: "utf8"});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

it("binds Claude to a pending Bash call, isolates siblings and refuses a completed or ambiguous call", () => {
    const file = path.join(root, "projects/repo", `${id}.jsonl`);
    const agent = path.join(root, "projects/repo", id, "subagents/agent-1.jsonl");
    append(file, bashCall("main"));
    assert.deepEqual(claude(), {status: "detected", runtime: "claude-code", source: "claude-tool-use",
        model: "main", reasoning: "high"});
    assert.equal(claude("low").status, "partial");
    append(agent, bashCall("sub"));
    assert.equal(claude().status, "partial");
    append(file, bashCall("main", "different command"));
    assert.equal(claude().model, "sub");
    append(agent, {type: "user", sessionId: id, message: {content: [{type: "tool_result", tool_use_id: "tool"}]}});
    assert.equal(claude().status, "partial");
});
