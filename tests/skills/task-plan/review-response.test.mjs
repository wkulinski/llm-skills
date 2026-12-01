import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync, spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {prepareJob, bindSession, responseFile, MAX_RESPONSE_BYTES} from "../../../.agents/skills/_shared/scripts/review-session-job.mjs";
import {acceptPlanReview, validateReviewCycleInput} from "../../../.agents/skills/task-plan/scripts/review-cycle.mjs";
import {PLAN_REVIEW_AREAS} from "../../../.agents/skills/task-plan/scripts/review-coverage.mjs";
import {buildPlanReviewResponse, draftPlanReviewPayload, validatePlanReviewResponse} from "../../../.agents/skills/task-plan/scripts/review-response.mjs";

const SCRIPT = path.resolve(".agents/skills/task-plan/scripts/review-response.mjs");
const CONTEXT = {scope: "full", jobId: "6f1c2d3e-4a5b-4c6d-8e7f-901234567890", bindingSha256: "a".repeat(64)};
const FINDING = {id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0};
const ROOTS = [];

function tempRoot() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-response-")));
    ROOTS.push(root);
    return root;
}

afterEach(() => {
    for (const root of ROOTS.splice(0)) {
        fs.rmSync(root, {recursive: true, force: true});
    }
});

function payload() {
    return {verdict: "PLAN CHANGES REQUESTED", findings: [{...FINDING}], previous_resolutions: [],
        coverage: PLAN_REVIEW_AREAS.map(area => ({area, subject: area, outcome: "REVIEWED",
            scenario: "Trace the task producer and receiver for the acceptance criterion.", evidence: ["plan.md:12"]}))};
}

function markdown({verdict = "PLAN CHANGES REQUESTED", severity = "MAJOR", previous = false, resolved = false} = {}) {
    return `${resolved ? "No findings." : `#### F1 [${severity}] Missing recovery check — plan.md:12

- **Behavior:** The plan omits recovery verification.
- **Impact:** A failed delivery can remain undiscovered.
- **Evidence:** WP1 lists only successful delivery.
- **Fix direction:** Verify recovery after a failed delivery.
- **Confidence:** high
- **Actionable:** true`}

### Target

- **Type:** plan
- **Artifact and revision:** plan.md revision 2.
- **Scope:** The supplied current plan.
- **Requirements:** Preserve recoverable work after a delivery error.

### Coverage

- REVIEWED — Traced delivery and its acceptance criterion to WP1.
- **Omitted axes:** Browser behavior, because the task uses CLI only.
${previous ? `\n### Finding resolutions\n\n- F1 — ${resolved ? "resolved — WP1 now verifies recovery after failed delivery." : "current — MAJOR — The recovery criterion is still absent."}\n` : ""}
### Plan alignment

The requested reliability behavior belongs to WP1.

### Verification

- **Checks:** Source and WP1 comparison.
- **Gaps:** Runtime verification belongs to future implementation.

### Verdict

${verdict} — ${resolved ? "WP1 now covers recovery verification." : "The recovery check is absent."}

### Summary and next step

- **Summary:** ${resolved ? "No findings." : "A recovery verification issue remains."}
- **Next step:** The plan owner should repair the missing check.
`;
}

function build(data = payload(), options = {}, context = CONTEXT) {
    return buildPlanReviewResponse({payload: data, reportMarkdown: markdown(), ...options}, context);
}

function cli(args) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {encoding: "utf8", cwd: tempRoot()});
}

const flags = context => ["--scope", context.scope, "--job-id", context.jobId, "--binding-sha256", context.bindingSha256];

describe("reviewer response construction and preflight", () => {
    it("creates a full template with all areas and required evidence arrays without inventing a verdict", () => {
        const draft = draftPlanReviewPayload(CONTEXT);
        expect(draft.verdict).toBeNull();
        expect(draft.coverage.map(row => row.area)).toEqual(PLAN_REVIEW_AREAS);
        expect(draft.coverage.every(row => Array.isArray(row.evidence) && row.material === true)).toBe(true);
        expect(build(draft).ok).toBe(false);
    });

    it("constructs required empty arrays for unreviewed subjects without losing findings or changing judgments", () => {
        const data = payload();
        data.coverage.push({area: "scope_justification", subject: "Symptom traceability", outcome: "NOT_RELEVANT", reason: "New feature."});
        data.coverage.push({area: "execution_verification", subject: "Owner validator", outcome: "NOT_COVERED", gap: "Run by owner.", material: false});
        const original = JSON.stringify(data);
        const result = build(data);
        expect(result.ok).toBe(true);
        expect(result.response.payload.coverage.slice(-2).every(row => row.evidence.length === 0)).toBe(true);
        expect(result.response.payload.findings).toEqual([FINDING]);
        expect(result.response.payload.verdict).toBe("PLAN CHANGES REQUESTED");
        expect(JSON.stringify(data)).toBe(original);
        expect(validatePlanReviewResponse(result.response, CONTEXT)).toEqual({ok: true, errors: []});
    });

    it.each([null, "plan.md", [""]])("rejects malformed evidence %j instead of normalizing a semantic error", evidence => {
        const data = payload();
        data.coverage[0].evidence = evidence;
        expect(build(data)).toMatchObject({ok: false, errors: expect.arrayContaining([expect.objectContaining({code: "INVALID_REVIEW_COVERAGE"})])});
        expect(build(data).response).toBeUndefined();
    });

    it("uses acceptance rules for material gaps, finding fields and Markdown disagreements", () => {
        const missing = payload();
        missing.findings[0].severity = "unknown";
        expect(build(missing).ok).toBe(false);
        const gap = payload();
        gap.verdict = "PLAN READY";
        gap.coverage[0] = {...gap.coverage[0], outcome: "NOT_COVERED", gap: "Untraced consumer.", material: true};
        expect(build(gap).errors.map(entry => entry.code)).toContain("REVIEW_COVERAGE_VERDICT_CONFLICT");
        expect(build(payload(), {reportMarkdown: markdown({verdict: "PLAN BLOCKED", severity: "MINOR"})}).errors.map(entry => entry.code))
            .toEqual(expect.arrayContaining(["REPORT_VERDICT_MISMATCH", "REPORT_FINDINGS_MISMATCH"]));
    });

    it("checks identity and the final bytes after a valid build", () => {
        const response = build().response;
        response.binding_sha256 = "b".repeat(64);
        expect(validatePlanReviewResponse(response, CONTEXT).errors.map(entry => entry.code)).toContain("BINDING_MISMATCH");
        const invalid = build().response;
        delete invalid.payload.coverage[0].evidence;
        expect(validatePlanReviewResponse(invalid, CONTEXT).ok).toBe(false);
    });

    it("uses the receiver byte limit for UTF-8 output and validates whitespace in the actual file", () => {
        const root = tempRoot();
        const input = path.join(root, "payload.json");
        const report = path.join(root, "report.md");
        const response = path.join(root, "response.json");
        const data = payload();
        const base = markdown();
        const size = Buffer.byteLength(`${JSON.stringify(build(data).response)}\n`);
        const remaining = MAX_RESPONSE_BYTES - size;
        const padded = base + "ą".repeat(Math.floor(remaining / 2)) + (remaining % 2 ? "." : "");
        fs.writeFileSync(input, JSON.stringify(data));
        fs.writeFileSync(report, padded);
        const args = ["build", ...flags(CONTEXT), "--input", input, "--report", report, "--output", response];
        const built = cli(args);
        expect(built.status, built.stderr).toBe(0);
        expect(fs.statSync(response).size).toBe(MAX_RESPONSE_BYTES);
        expect(cli(["validate", ...flags(CONTEXT), "--input", response]).status).toBe(0);
        // The extra byte is whitespace, so a parse/stringify-only check would miss it.
        fs.appendFileSync(response, " ");
        const checked = cli(["validate", ...flags(CONTEXT), "--input", response]);
        expect(checked.status).toBe(1);
        expect(checked.stderr).toContain("RESPONSE_TOO_LARGE");
        const before = fs.readFileSync(response);
        fs.writeFileSync(report, `${padded}.`);
        const oversized = cli(args);
        expect(oversized.status).toBe(1);
        expect(oversized.stderr).toContain("RESPONSE_TOO_LARGE");
        expect(fs.readFileSync(response).equals(before)).toBe(true);
    });

    it("prevents full-review history and owner bookkeeping from entering the payload", () => {
        const history = payload();
        history.previous_resolutions = [{id: "F1", status: "resolved"}];
        expect(build(history).errors.map(entry => entry.code)).toContain("UNKNOWN_PREVIOUS_RESOLUTION");
        expect(build({...payload(), full_review_count: 1}).errors.map(entry => entry.code)).toContain("INVALID_REVIEWER_FIELDS");
        const repairHistory = payload();
        repairHistory.findings[0].repair_attempts = 2;
        expect(build(repairHistory).errors.map(entry => entry.code)).toContain("INDEPENDENT_REPAIR_HISTORY_PRESENT");
    });

    it("validates delta resolutions and provenance using the bound request", () => {
        const request = {review_scope: "delta", previous_findings: [{id: "F1", severity: "MAJOR"}],
            delta_review: {plan_id: "example", base_revision: 1, current_revision: 2,
                base_sha256: "1".repeat(64), current_sha256: "2".repeat(64), changed_sections: ["Work packages"],
                changed_work_packages: ["WP1"], previous_finding_ids: ["F1"], allowed_direct_dependencies: []}};
        const context = {...CONTEXT, scope: "delta", request};
        expect(draftPlanReviewPayload(context)).toEqual({verdict: null, findings: [], previous_resolutions: [{id: "F1", status: null}]});
        const data = payload();
        delete data.coverage;
        data.previous_resolutions = [{id: "F1", status: "current", current_severity: "MAJOR"}];
        expect(build(data, {reportMarkdown: markdown({previous: true})}, context).ok).toBe(true);
        data.previous_resolutions = [];
        expect(build(data, {reportMarkdown: markdown({previous: true})}, context).errors.map(entry => entry.code))
            .toContain("MISSING_PREVIOUS_RESOLUTION");
    });

    it.each(["INCOMPLETE", "BLOCKED", "STALE"])("constructs an honest %s envelope without claiming a completed review", status => {
        expect(build(null, {status, reportMarkdown: "A bound source is unavailable."})).toMatchObject({ok: true, response: {status}});
    });

    it("emits no response on invalid CLI input and returns only valid JSON after repair", () => {
        const root = tempRoot();
        const input = path.join(root, "payload.json");
        const report = path.join(root, "report.md");
        const response = path.join(root, "response.json");
        fs.writeFileSync(report, markdown());
        fs.writeFileSync(input, JSON.stringify(draftPlanReviewPayload(CONTEXT)));
        const args = ["build", ...flags(CONTEXT), "--input", input, "--report", report, "--output", response];
        const invalid = cli(args);
        expect(invalid.status).toBe(1);
        expect(invalid.stdout).toBe("");
        expect(fs.existsSync(response)).toBe(false);
        expect(JSON.parse(invalid.stderr)).toMatchObject({ok: false});
        fs.writeFileSync(input, JSON.stringify(payload()));
        const valid = cli(args);
        expect(valid.stderr).toBe("");
        expect(valid.status).toBe(0);
        expect(JSON.parse(valid.stdout)).toMatchObject({ok: true, output: response});
        expect(validatePlanReviewResponse(JSON.parse(fs.readFileSync(response, "utf8")), CONTEXT).ok).toBe(true);
        expect(cli(["validate", ...flags(CONTEXT), "--input", response]).status).toBe(0);
        expect(cli(["draft", "--scope", "full", "--request", "/must-not-open.json"]).stderr).toContain("must not read an owner request");
    });

    it.each(["full", "delta"])("passes a %s response file through acceptance to the owner decision", scope => {
        const root = tempRoot();
        execFileSync("git", ["init", "--quiet"], {cwd: root});
        const plan = {plan_id: "example", revision: 2, content_sha256: "2".repeat(64)};
        const request = {review_scope: scope, full_review_count: 1, delta_review_count: scope === "delta" ? 1 : 0,
            plan, previous_findings: scope === "delta" ? [{id: "F1", severity: "MAJOR"}] : [],
            ...(scope === "delta" ? {delta_review: {plan_id: "example", base_revision: 1, current_revision: 2,
                base_sha256: "1".repeat(64), current_sha256: "2".repeat(64), changed_sections: ["Work packages"],
                changed_work_packages: ["WP1"], previous_finding_ids: ["F1"], allowed_direct_dependencies: []}} : {})};
        const bytes = JSON.stringify(request);
        fs.writeFileSync(path.join(root, "plan.md"), "---\nrevision: 2\n---\n# Plan\n");
        fs.writeFileSync(path.join(root, "request.json"), bytes);
        fs.writeFileSync(path.join(root, "task.md"), "Review this plan.");
        const prepared = prepareJob({root, prefix: "RESPONSE", kind: "plan-review", jobId: CONTEXT.jobId,
            task: path.join(root, "task.md"), context: [path.join(root, "plan.md"), path.join(root, "request.json")]},
        {readConfig: () => ({RESPONSE_1_HARNESS: "claude", RESPONSE_1_MODEL: "test-model", RESPONSE_1_THINKING: "high", RESPONSE_1_MODE: "auto"})});
        const jobPath = path.join(root, prepared.job_path);
        const job = JSON.parse(fs.readFileSync(jobPath));
        const inspect = {Id: "session", Provider: "claude", Model: "test-model", Thinking: "high", Cwd: root};
        bindSession({jobPath, inspect});
        const input = path.join(root, "payload.json");
        const report = path.join(root, "report.md");
        const data = scope === "delta" ? {verdict: "PLAN READY", findings: [], previous_resolutions: [{id: "F1", status: "resolved"}]} : payload();
        fs.writeFileSync(input, JSON.stringify(data));
        fs.writeFileSync(report, markdown(scope === "delta" ? {verdict: "PLAN READY", previous: true, resolved: true} : {}));
        const responsePath = responseFile(job, job.attempts[0]);
        const generated = cli(["build", ...flags({...CONTEXT, scope, bindingSha256: job.binding_sha256}),
            ...(scope === "delta" ? ["--request", path.join(root, "request.json")] : []),
            "--input", input, "--report", report, "--output", responsePath]);
        expect(generated.stderr).toBe("");
        expect(generated.status).toBe(0);
        const response = JSON.parse(fs.readFileSync(responsePath, "utf8"));
        expect(JSON.parse(generated.stdout)).toMatchObject({ok: true, output: responsePath});
        expect(fs.statSync(responsePath).mode & 0o777).toBe(0o600);
        expect(validateReviewCycleInput({...request, ...response.payload})).toEqual([]);
        const accepted = acceptPlanReview({jobPath, inspect, request,
            requestSha256: crypto.createHash("sha256").update(bytes).digest("hex"), responsePath});
        expect(accepted).toMatchObject({decision: "ACCEPTED", reviewer: {attempt: "1"}, payload: data});
        expect(JSON.parse(fs.readFileSync(jobPath)).disabled_profiles).toEqual({});
        const ingested = spawnSync(process.execPath, [path.resolve(".agents/skills/task-plan/scripts/review-cycle.mjs"), "ingest",
            "--result", path.join(job.directory, "result.json"), "--request", path.join(root, "request.json")], {encoding: "utf8", cwd: root});
        expect(ingested.stderr).toBe("");
        expect(ingested.status).toBe(0);
        expect(JSON.parse(ingested.stdout)).toMatchObject({ok: true, action: scope === "delta" ? "finish-ready" : "apply-repair", plan,
            actionable_finding_ids: scope === "delta" ? [] : ["F1"]});
    });
});
