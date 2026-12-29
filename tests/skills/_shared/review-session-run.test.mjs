import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {execFileSync, spawn} from "node:child_process";
import {afterEach, beforeEach, expect, it} from "vitest";
import {preparePlanReview, acceptResult, acceptResponse, jobDirectory} from "../../../.agents/skills/_shared/scripts/review-session-job.mjs";
import {harnessInvocation, finalMessage, runAttempt} from "../../../.agents/skills/_shared/scripts/review-session-run.mjs";

let repo;
const id = "6f1c2d3e-4a5b-4c6d-8e7f-901234567890";
const modes = {codex: "auto-review", claude: "dontAsk", opencode: "build"};
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const jobPath = () => path.join(jobDirectory(repo, id), "job.json");

function prepare(provider = "codex", model = "test", fallback = false, timeout = "1", mode = modes[provider]) {
    const profiles = [{harness: provider, model, thinking: "high", mode}];
    if (fallback) { profiles.push({harness: "claude", model: "test", thinking: "low", mode: "dontAsk"}); }
    return fromFile({profiles, timeoutSeconds: Number(timeout)});
}

function fromFile(review, local = false) {
    fs.writeFileSync(path.join(repo, ".agents/config", local ? "task-plan.local.json" : "task-plan.json"),
        JSON.stringify({review}));
    return preparePlanReview({root: repo, prefix: "PLAN_REVIEW", kind: "plan-review", jobId: id,
        task: path.join(repo, "task.md"), context: [path.join(repo, "plan.md")]});
}

beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "direct review-")));
    execFileSync("git", ["init", "--quiet"], {cwd: repo});
    fs.writeFileSync(path.join(repo, ".gitignore"), "/var/\n*.local.json\n");
    fs.mkdirSync(path.join(repo, ".agents/config"), {recursive: true});
    fs.writeFileSync(path.join(repo, "plan.md"), "# Plan\n");
    fs.writeFileSync(path.join(repo, "task.md"), "Review the plan.\n");
    fs.mkdirSync(path.join(repo, "fake-bin"));
    writeSharedSettings(repo, {tools: {binPath: "./fake-bin"}});
    fs.writeFileSync(path.join(repo, ".env"), "REVIEW_ENV_PROBE=from-project\n");
    for (const provider of ["codex", "claude", "opencode"]) {
        fs.writeFileSync(path.join(repo, "fake-bin", provider), `#!${process.execPath}
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const args = process.argv.slice(2);
fs.writeFileSync('invocation.json', JSON.stringify(args));
fs.writeFileSync('env-probe.txt', process.env.REVIEW_ENV_PROBE ?? 'unset');
const model = args[args.indexOf('--model') + 1];
if (model === 'timeout' || model === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore'});
    fs.writeFileSync('descendant.pid', String(child.pid));
    setInterval(() => {}, 1000);
} else {
    if (model === 'error') { process.exit(2); }
    const job = JSON.parse(fs.readFileSync(${JSON.stringify(jobPath())}, 'utf8'));
    const attempt = job.attempts.find(entry => entry.outcome === null);
    const correcting = Boolean(attempt.response_repair);
    const payload = {verdict:'PLAN READY', findings:[], previous_resolutions:[]};
    if (model.startsWith('repair-')) {
        payload.findings = [{id:'F1', classification:'SUGGESTION', actionable:false, repair_attempts:0}];
        if (correcting && model !== 'repair-invalid') { payload.coverage = []; }
        if (correcting && model === 'repair-changes') { payload.findings = []; }
    }
    const report = JSON.stringify({version:1, job_id:job.job_id, binding_sha256:job.binding_sha256,
        status:'COMPLETE', report_markdown:'Review reasoning.', payload});
    const response = require('node:path').join(job.directory, 'response-' + attempt.name + (correcting ? '-repair' : '') + '.json');
    fs.writeFileSync(response, report);
    const notice = job.response_mode === 'file' ? 'Response saved.' : report;
    if (model === 'stale') { fs.appendFileSync('plan.md', 'changed'); }
    if (${JSON.stringify(provider)} === 'codex') {
        fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], notice);
        console.log('progress only');
    } else if (${JSON.stringify(provider)} === 'claude') {
        console.log(JSON.stringify({type:'result', subtype:'success', is_error:false, result:notice}));
    } else {
        console.log(JSON.stringify({type:'text', part:{text:notice}}));
        console.log(JSON.stringify({type:'step_finish', part:{reason:'stop'}}));
    }
}
`, {mode: 0o755});
    }
});
afterEach(() => fs.rmSync(repo, {recursive: true, force: true}));

const pairs = [
    ["codex", "auto-review", "--sandbox", "workspace-write"],
    ["codex", "full-access", "--sandbox", "danger-full-access"],
    ...["auto", "acceptEdits", "bypassPermissions", "dontAsk", "plan"].map(mode => ["claude", mode, "--permission-mode", mode]),
    ...["build", "plan"].map(mode => ["opencode", mode, "--agent", mode]),
];

it.each(pairs.flatMap(pair => [false, true].map(local => [...pair, local])))(
    "runs %s %s with %s %s (private=%s)", async (provider, mode, flag, expected, local) => {
        const profile = {harness: provider, model: "test", thinking: "high", mode};
        const prepared = await fromFile({profiles: [{...profile, command: "bad"}, {...profile, mode: "--bad"}, profile]}, local);
        expect(prepared.next.attempt).toBe("3");
        expect(prepared.warnings).toHaveLength(2);
        const outcome = await runAttempt(jobPath());
        expect(outcome.next.action).toBe("accept");
        const result = acceptResponse({jobPath: jobPath(), inspect: read(outcome.inspect_path), responsePath: outcome.response_path});
        expect(result.next.action).toBe("evaluate");
        expect(read(jobPath()).result.decision).toBe("ACCEPTED");
        const args = read(path.join(repo, "invocation.json"));
        expect(args).toContain(flag);
        if (provider === "codex") { expect(args).toContain('approval_policy="never"'); }
        expect(args[args.indexOf(flag) + 1]).toBe(expected);
        expect(args.join(" ")).toContain("high");
        expect(args).toContain("test");
        expect(read(outcome.inspect_path).provider).toBe(provider);
    });

it("retains a prepared profile and a timeout beyond the single-timer limit", async () => {
    await prepare("codex", "test", false, "3000000");
    fs.writeFileSync(path.join(repo, ".agents/config/task-plan.json"), '{"review":{"profiles":[]}}');
    expect((await runAttempt(jobPath())).next.action).toBe("accept");
});

it("advances after a provider error without retrying the same profile", async () => {
    await prepare("codex", "error", true);
    expect((await runAttempt(jobPath())).next.attempt).toBe("2");
    expect((await runAttempt(jobPath())).next.action).toBe("accept");
    expect(read(jobPath()).disabled_profiles["1"].reason).toBe("PROVIDER_ERROR");
});

it("finishes an already prepared final-message job with its historical attempt identity", async () => {
    await prepare();
    const job = read(jobPath());
    delete job.response_mode;
    job.attempts[0].name = "main";
    job.attempts[0].mode = "read-only";
    const prompt = "Review the plan; return a JSON envelope in your final message.";
    fs.writeFileSync(path.join(job.directory, "prompt.md"), prompt);
    job.prompt_sha256 = crypto.createHash("sha256").update(prompt).digest("hex");
    fs.writeFileSync(jobPath(), JSON.stringify(job));
    const outcome = await runAttempt(jobPath());
    expect(outcome.response_path).toBeUndefined();
    expect(read(path.join(repo, "invocation.json"))).toContain("read-only");
    expect(acceptResult({jobPath: jobPath(), inspect: read(outcome.inspect_path),
        envelopeText: fs.readFileSync(outcome.envelope_path, "utf8")})).toMatchObject({decision: "ACCEPTED", reviewer: {attempt: "main"}});
});

const coverageValidator = ({payload}) => ({ok: Array.isArray(payload.coverage), errors: ["coverage must be an array"]});
const receive = (outcome, validateReport = coverageValidator) => acceptResponse({jobPath: jobPath(),
    responsePath: outcome.response_path, inspect: read(outcome.inspect_path), validateReport});

it("corrects a response once in the same profile and retains the original findings", async () => {
    await prepare("codex", "repair-success", true);
    const first = await runAttempt(jobPath());
    const rejected = receive(first);
    expect(rejected).toMatchObject({decision: "REPAIR", next: {action: "repair", attempt: "1"}});
    expect(read(jobPath()).disabled_profiles).toEqual({});
    expect(rejected.rejected_reports[0].finding_ids).toEqual(["F1"]);
    const original = fs.readFileSync(rejected.rejected_reports[0].path, "utf8");
    const prompt = fs.readFileSync(rejected.next.prompt_path, "utf8");
    expect(prompt).toContain("coverage must be an array");
    expect(prompt).not.toContain(path.join(repo, "plan.md"));
    const correction = await runAttempt(jobPath());
    expect(correction.attempt).toBe("1");
    expect(correction.response_path).not.toBe(first.response_path);
    expect(read(correction.inspect_path).id).not.toBe(read(first.inspect_path).id);
    const accepted = receive(correction);
    expect(accepted).toMatchObject({decision: "ACCEPTED", reviewer: {attempt: "1"},
        payload: {findings: [{id: "F1"}]}, rejected_reports: [{finding_ids: ["F1"]}]});
    expect(fs.readFileSync(accepted.rejected_reports[0].path, "utf8")).toBe(original);
    expect(read(jobPath()).disabled_profiles).toEqual({});
});

it("ends correction after one unsuccessful response and carries its findings to the next profile", async () => {
    await prepare("codex", "repair-invalid", true);
    expect(receive(await runAttempt(jobPath())).next.action).toBe("repair");
    const rejected = receive(await runAttempt(jobPath()));
    expect(rejected).toMatchObject({reason: "REPORT_PAYLOAD_INVALID", next: {action: "launch", attempt: "2"}});
    expect(rejected.rejected_reports).toHaveLength(2);
    const accepted = receive(await runAttempt(jobPath()), null);
    expect(accepted.decision).toBe("ACCEPTED");
    expect(accepted.rejected_reports).toHaveLength(2);
    expect(accepted.rejected_reports[0].finding_ids).toEqual(["F1"]);
});

it("rejects a response correction that drops an original finding", async () => {
    await prepare("codex", "repair-changes", true);
    receive(await runAttempt(jobPath()));
    const rejected = receive(await runAttempt(jobPath()));
    expect(rejected).toMatchObject({reason: "REPAIR_CHANGED_JUDGMENTS", next: {action: "launch", attempt: "2"}});
    expect(read(rejected.rejected_reports[0].path).payload.findings[0].id).toBe("F1");
});

it.each([
    {requires_user_decision: true},
    {requires_external_evidence: true},
    {accepted_decision_ref: "Q1"},
    {repair_attempts: 2},
])("rejects new decision-changing finding fields during format repair: %j", async fields => {
    await prepare("codex", "repair-success", true);
    receive(await runAttempt(jobPath()));
    const correction = await runAttempt(jobPath());
    const response = read(correction.response_path);
    Object.assign(response.payload.findings[0], fields);
    fs.writeFileSync(correction.response_path, JSON.stringify(response));
    expect(receive(correction)).toMatchObject({reason: "REPAIR_CHANGED_JUDGMENTS", next: {action: "launch", attempt: "2"}});
});

it("allows only required empty evidence arrays to be filled during format repair", async () => {
    await prepare("codex", "repair-success", true);
    const first = await runAttempt(jobPath());
    const original = read(first.response_path);
    original.payload.coverage = [{area: "scope_justification", subject: "Browser UI", outcome: "NOT_RELEVANT", reason: "CLI change."}];
    fs.writeFileSync(first.response_path, JSON.stringify(original));
    const validation = ({payload}) => ({ok: payload.coverage?.[0]?.evidence?.length === 0, errors: ["Missing evidence array"]});
    expect(receive(first, validation).decision).toBe("REPAIR");
    const correction = await runAttempt(jobPath());
    const response = read(correction.response_path);
    response.payload.coverage = [{...original.payload.coverage[0], evidence: []}];
    fs.writeFileSync(correction.response_path, JSON.stringify(response));
    expect(receive(correction, validation).decision).toBe("ACCEPTED");
});

it("does not run a correction after its original response was modified", async () => {
    await prepare("codex", "repair-success", true);
    const first = await runAttempt(jobPath());
    const rejected = receive(first);
    fs.appendFileSync(rejected.rejected_reports[0].path, "changed");
    expect(await runAttempt(jobPath())).toMatchObject({reason: "INPUT_CHANGED", next: {action: "self"},
        rejected_reports: rejected.rejected_reports, rejected_reports_require_reassessment: true});
    expect(read(jobPath()).disabled_profiles).toEqual({});
    expect(read(jobPath()).attempts[0].session.id).toBe(read(first.inspect_path).id);
});

it.each(["foreign", "symlink", "directory", "oversized"])("does not accept a %s response path", async kind => {
    await prepare("codex", "test", true);
    const outcome = await runAttempt(jobPath());
    const other = path.join(repo, "other-response.json");
    fs.renameSync(outcome.response_path, other);
    if (kind === "symlink") { fs.symlinkSync(other, outcome.response_path); }
    if (kind === "directory") { fs.mkdirSync(outcome.response_path); }
    if (kind === "oversized") {
        fs.writeFileSync(outcome.response_path, "");
        fs.truncateSync(outcome.response_path, 16 * 1024 * 1024 + 1);
    }
    const accept = () => acceptResponse({jobPath: jobPath(), responsePath: kind === "foreign" ? other : outcome.response_path,
        inspect: read(outcome.inspect_path)});
    if (kind === "foreign") {
        expect(accept).toThrow(/assigned/);
        expect(read(jobPath()).attempts[0].outcome).toBeNull();
    } else {
        expect(accept()).toMatchObject({decision: "REJECTED", reason: "UNSAFE_RESPONSE_FILE", next: {action: "launch", attempt: "2"}});
        expect((await runAttempt(jobPath())).next.action).toBe("accept");
    }
    expect(read(jobPath()).result).toBeNull();
});

it("accepts a response of exactly 16 MiB including trailing whitespace", async () => {
    await prepare();
    const outcome = await runAttempt(jobPath());
    const bytes = fs.readFileSync(outcome.response_path);
    fs.appendFileSync(outcome.response_path, " ".repeat(16 * 1024 * 1024 - bytes.length));
    expect(receive(outcome, null).decision).toBe("ACCEPTED");
});

it.each(["missing", "empty", "unreadable", "missing-verdict", "missing-findings"])("never asks a correction to supply judgments for a %s response", async kind => {
    await prepare("codex", "test", true);
    const outcome = await runAttempt(jobPath());
    const response = read(outcome.response_path);
    if (kind === "missing") { fs.unlinkSync(outcome.response_path); }
    if (kind === "empty") { fs.writeFileSync(outcome.response_path, "  \n"); }
    if (kind === "unreadable") { fs.writeFileSync(outcome.response_path, '{"payload":'); }
    if (kind === "missing-verdict" || kind === "missing-findings") {
        delete response.payload[kind === "missing-verdict" ? "verdict" : "findings"];
        fs.writeFileSync(outcome.response_path, JSON.stringify(response));
    }
    const rejected = receive(outcome, () => ({ok: false, errors: ["Missing review judgments"]}));
    expect(rejected).toMatchObject({decision: "REJECTED", next: {action: "launch", attempt: "2"}});
    expect(read(jobPath()).attempts[0].response_repair).toBeUndefined();
    expect(rejected.rejected_reports).toHaveLength(1);
    const accepted = receive(await runAttempt(jobPath()), null);
    expect(accepted).toMatchObject({decision: "ACCEPTED", reviewer: {attempt: "2"}, rejected_reports: rejected.rejected_reports});
});

it("keeps final-message framing compatibility only for historical jobs", async () => {
    await prepare("codex", "test", true);
    const outcome = await runAttempt(jobPath());
    fs.writeFileSync(outcome.response_path, `before\n${fs.readFileSync(outcome.response_path, "utf8")}\nafter`);
    expect(receive(outcome, null)).toMatchObject({decision: "REJECTED", reason: "REPORT_INVALID", next: {attempt: "2"}});
});

it.each(["reported", "changed-input"])("carries rejected reports to self review when correction is stale (%s)", async kind => {
    await prepare("codex", "repair-success", true);
    const original = receive(await runAttempt(jobPath()));
    const correction = await runAttempt(jobPath());
    if (kind === "reported") {
        fs.writeFileSync(correction.response_path, JSON.stringify({...read(correction.response_path), status: "STALE"}));
    } else { fs.appendFileSync(path.join(repo, "plan.md"), "changed"); }
    expect(receive(correction)).toMatchObject({decision: "STALE", next: {action: "self"},
        rejected_reports: original.rejected_reports, rejected_reports_require_reassessment: true});
    expect(read(jobPath()).disabled_profiles).toEqual({});
});

it.each(["matching", "different", "dangling"])("refuses a %s symlink at the immutable snapshot destination", async kind => {
    await prepare();
    const outcome = await runAttempt(jobPath());
    const target = path.join(repo, "snapshot-target.json");
    if (kind !== "dangling") { fs.writeFileSync(target, kind === "matching" ? fs.readFileSync(outcome.response_path) : "Keep original bytes"); }
    const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
    fs.symlinkSync(target, path.join(read(jobPath()).directory, "submitted-1.json"));
    expect(() => receive(outcome, null)).toThrow(expect.objectContaining({code: "UNSAFE_SUBMISSION_FILE"}));
    if (before === null) { expect(fs.existsSync(target)).toBe(false); }
    else { expect(fs.readFileSync(target)).toEqual(before); }
    expect(read(jobPath()).attempts[0].outcome).toBeNull();
});

it("reuses an identical immutable snapshot without rewriting it", async () => {
    await prepare();
    const outcome = await runAttempt(jobPath());
    const snapshot = path.join(read(jobPath()).directory, "submitted-1.json");
    fs.copyFileSync(outcome.response_path, snapshot);
    fs.chmodSync(snapshot, 0o400);
    fs.utimesSync(snapshot, new Date(0), new Date(0));
    const before = fs.statSync(snapshot);
    expect(receive(outcome, null).decision).toBe("ACCEPTED");
    expect(fs.statSync(snapshot).mtimeMs).toBe(before.mtimeMs);
    expect(fs.statSync(snapshot).ino).toBe(before.ino);
    expect(fs.statSync(snapshot).mode & 0o777).toBe(0o400);
});

it.each([0xff, 0xfe])("archives original invalid UTF-8 bytes and their exact hash (%i)", async byte => {
    await prepare("codex", "test", true);
    const outcome = await runAttempt(jobPath());
    const bytes = Buffer.from([0x7b, byte, 0x7d]);
    fs.writeFileSync(outcome.response_path, bytes);
    const rejected = receive(outcome, null).rejected_reports[0];
    expect(fs.readFileSync(rejected.path)).toEqual(bytes);
    expect(rejected.sha256).toBe(crypto.createHash("sha256").update(bytes).digest("hex"));
});

it.each([[false, false], [false, true], [true, false], [true, true]])(
    "skips Codex read-only before launch (fallback=%s, private=%s)", async (fallback, local) => {
        const profiles = [{harness: "codex", model: "test", thinking: "high", mode: "read-only"}];
        if (fallback) { profiles.push({harness: "claude", model: "test", thinking: "low", mode: "dontAsk"}); }
        const prepared = await fromFile({profiles}, local);
        expect(prepared).toMatchObject({warnings: [{code: "PROFILE_RESPONSE_UNWRITABLE", profile: "1"}],
            skipped_profiles: [{profile: "1", reason: "PROFILE_RESPONSE_UNWRITABLE"}],
            next: {action: fallback ? "launch" : "self"}});
        expect(fs.existsSync(path.join(repo, "invocation.json"))).toBe(false);
        if (fallback) {
            expect(prepared.next.attempt).toBe("2");
            expect((await runAttempt(jobPath())).attempt).toBe("2");
            expect(read(path.join(repo, "invocation.json"))).not.toContain("read-only");
        } else { expect(prepared.job_path).toBeNull(); }
    });

it.each(["binding", "session", "input"])("does not offer format repair for a changed %s", async changed => {
    await prepare("codex", "test", true);
    const outcome = await runAttempt(jobPath());
    if (changed === "binding") {
        fs.writeFileSync(outcome.response_path, JSON.stringify({...read(outcome.response_path), binding_sha256: "f".repeat(64)}));
    } else if (changed === "session") {
        fs.writeFileSync(outcome.inspect_path, JSON.stringify({...read(outcome.inspect_path), id: "another-session"}));
    } else { fs.appendFileSync(path.join(repo, "plan.md"), "changed"); }
    const result = receive(outcome, null);
    expect(result.reason).toBe({binding: "BINDING_MISMATCH", session: "SESSION_MISMATCH", input: "INPUT_CHANGED"}[changed]);
    expect(read(jobPath()).attempts[0].response_repair).toBeUndefined();
});

it("records missing CLI as launch failure and falls back to self", async () => {
    await prepare();
    fs.writeFileSync(path.join(repo, "fake-bin/codex"), "#!/bin/sh\nexit 127\n", {mode: 0o755});
    const outcome = await runAttempt(jobPath());
    expect(outcome.reason).toBe("LAUNCH_FAILED");
    expect(outcome.next.action).toBe("self");
});

it("kills the timeout process group including descendants", async () => {
    await prepare("codex", "timeout");
    const outcome = await runAttempt(jobPath());
    expect(outcome.reason).toMatch(/^TIMEOUT_STOP/);
    expect(outcome.next.action).toBe("self");
    const pid = Number(fs.readFileSync(path.join(repo, "descendant.pid"), "utf8"));
    // A reparented zombie can remain until the container init reaps it.
    const stat = `/proc/${pid}/stat`;
    expect(!fs.existsSync(stat) || fs.readFileSync(stat, "utf8").split(") ")[1].startsWith("Z")).toBe(true);
});

it("retains stale-input detection", async () => {
    await prepare("codex", "stale");
    const outcome = await runAttempt(jobPath());
    const accepted = acceptResponse({jobPath: jobPath(), inspect: read(outcome.inspect_path), responsePath: outcome.response_path});
    expect(accepted.next.reason).toBe("INPUT_CHANGED");
    expect(read(jobPath()).disabled_profiles).toEqual({});
});

it("rejects unknown modes and harnesses rather than silently using defaults", () => {
    for (const provider of ["codex", "claude", "opencode", "other"]) {
        expect(() => harnessInvocation({provider, model: "test", thinking: "high", mode: "typo"}, {})).toThrow();
    }
    expect(() => harnessInvocation({provider: "codex", model: "test", thinking: "high", mode: "constructor"}, {})).toThrow();
    const invocation = harnessInvocation({provider: "codex", model: "test", thinking: "high", mode: "auto-review"},
        {cwd: repo, outputFile: "/tmp/message", prompt: "untrusted `text` $(false)"});
    expect(invocation.args).toContain('approval_policy="never"');
    expect(invocation.args).toContain("workspace-write");
    expect(invocation.input).toBe("untrusted `text` $(false)");
});

it("rejects denied permissions, incomplete turns and provider errors", () => {
    expect(() => finalMessage("claude", JSON.stringify({type: "result", subtype: "success", result: "{}",
        permission_denials: [{tool_name: "Read"}]}))).toThrow();
    for (const events of [[{type: "text", part: {text: "{}"}}], [{type: "error"}], []]) {
        expect(() => finalMessage("opencode", events.map(e => JSON.stringify(e)).join("\n"))).toThrow();
    }
});

const RUNNER = path.resolve(import.meta.dirname, "../../../.agents/skills/_shared/scripts/review-session-run.mjs");
const settled = pid => {
    // A reparented zombie can remain until init reaps it.
    const stat = `/proc/${pid}/stat`;
    return !fs.existsSync(stat) || fs.readFileSync(stat, "utf8").split(") ")[1].startsWith("Z");
};

async function startHangingRunner() {
    await prepare("codex", "hang", true, "60");
    const runner = spawn(process.execPath, [RUNNER, "--job", jobPath()], {cwd: repo, stdio: ["ignore", "pipe", "pipe"]});
    let output = "";
    runner.stdout.on("data", chunk => { output += chunk; });
    const exited = new Promise(resolve => runner.once("exit", resolve));
    const pidFile = path.join(repo, "descendant.pid");
    for (let waited = 0; !fs.existsSync(pidFile) && waited < 100; waited += 1) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    // The leftover process is the fake CLI's group; it is killed in the test.
    return {runner, exited, output: () => output, descendant: () => Number(fs.readFileSync(pidFile, "utf8"))};
}

it("runs the reviewer with the coordinator environment, not the project env files", async () => {
    await prepare("codex");
    process.env.REVIEW_ENV_PROBE = "coordinator";
    try { await runAttempt(jobPath()); } finally { delete process.env.REVIEW_ENV_PROBE; }
    expect(fs.readFileSync(path.join(repo, "env-probe.txt"), "utf8")).toBe("coordinator");
});

it("does not leak project env values into the reviewer and still resolves BIN_PATH", async () => {
    await prepare("codex");
    delete process.env.REVIEW_ENV_PROBE;
    expect((await runAttempt(jobPath())).next.action).toBe("accept");
    expect(fs.readFileSync(path.join(repo, "env-probe.txt"), "utf8")).toBe("unset");
});

it("ends the round in self review on SIGTERM without disabling the profile", async () => {
    const {runner, exited, output, descendant} = await startHangingRunner();
    runner.kill("SIGTERM");
    await exited;
    const outcome = JSON.parse(output());
    expect(outcome.reason).toBe("RUNNER_INTERRUPTED");
    expect(outcome.next).toMatchObject({action: "self", reason: "INTERRUPTED"});
    expect(read(jobPath()).disabled_profiles).toEqual({});
    expect(settled(descendant())).toBe(true);
});

it("recovers an attempt whose runner was killed: stops the leftover group, no penalty", async () => {
    const {runner, exited, descendant} = await startHangingRunner();
    runner.kill("SIGKILL");
    await exited;
    expect(settled(descendant())).toBe(false);
    const outcome = await runAttempt(jobPath());
    expect(outcome.recovered).toBe(true);
    expect(outcome.next.action).toBe("self");
    expect(settled(descendant())).toBe(true);
    expect(read(jobPath()).disabled_profiles).toEqual({});
});
