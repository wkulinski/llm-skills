import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {prepareJob, bindSession, responseFile} from "../../../.agents/skills/_shared/scripts/review-session-job.mjs";
import {describe, expect, it} from "vitest";

import {PLAN_REVIEW_AREAS} from "../../../.agents/skills/task-plan/scripts/review-coverage.mjs";

import {acceptPlanReview, decideReviewCycle, ingestExternalReview} from "../../../.agents/skills/task-plan/scripts/review-cycle.mjs";

const COVERAGE = PLAN_REVIEW_AREAS.map(area => ({area, subject: area, outcome: "REVIEWED",
    scenario: "Source requirement traced to the relevant WP and repository mechanism.", evidence: ["plan.md:10", "src/example.mjs:4"]}));

const PLAN = {plan_id: "v2-example-1111aaaa-2222bbbb", revision: 1, content_sha256: "1".repeat(64)};
const REQUEST = {full_review_count: 1, delta_review_count: 0, plan: PLAN, previous_findings: []};
const REVIEWER = {mode: "external", attempt: "1", provider: "claude", model: "claude-opus-5-5", thinking: "high", session_id: "s1"};

function requestSha(request) {
    return crypto.createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

function accepted(payload, request = REQUEST, overrides = {}) {
    return {
        decision: "ACCEPTED",
        reviewer: REVIEWER,
        context_refs: [{path: "var/agent/cache/review-request.json", sha256: requestSha(request)}],
        payload,
        ...overrides,
    };
}

describe("external plan review ingest", () => {
    it.each([false, true])("blocks readiness for a current rejected observation omitted by the accepted reviewer (independent=%s)", independent => {
        const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], ...(independent ? {coverage: COVERAGE} : {})};
        const rejected_reports = [{path: "submitted-1.json", sha256: "c".repeat(64), finding_ids: ["F1"], requires_report_resolution: false},
            {path: "submitted-1-repair.json", sha256: "d".repeat(64), finding_ids: []}];
        const result = accepted(payload, REQUEST, {independent_full_review: independent,
            binding_sha256: "b".repeat(64), rejected_reports});
        const original = JSON.stringify(result);
        const reconciliation = {binding_sha256: result.binding_sha256, payload_sha256: requestSha(payload),
            rejected_report_resolutions: rejected_reports.map(report => ({report_sha256: report.sha256,
                finding_id: report.finding_ids[0] ?? null, status: "current", evidence: "WP1 still omits recovery after failure; raw report describes that missing criterion."}))};
        expect(ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST), reconciliation}))
            .toMatchObject({ok: true, action: "blocked", reason: "rejected-report-findings-current", plan: PLAN,
                reviewer: REVIEWER, rejected_report_resolutions: reconciliation.rejected_report_resolutions});
        expect(JSON.stringify(result)).toBe(original);
        reconciliation.rejected_report_resolutions[0].evidence = " ";
        expect(() => ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST), reconciliation}))
            .toThrow(expect.objectContaining({code: "REJECTED_REPORT_RESOLUTION_REQUIRED"}));
    });

    it("requires evidence-backed disposition of findings from rejected responses", () => {
        const payload = {verdict: "PLAN CHANGES REQUESTED", findings: [
            {id: "F2", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0},
        ], previous_resolutions: []};
        const report = {path: "submitted-1.json", sha256: "c".repeat(64), finding_ids: ["F1"], requires_report_resolution: false};
        const result = accepted(payload, REQUEST, {binding_sha256: "b".repeat(64), rejected_reports: [report, report]});
        const run = reconciliation => ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST), reconciliation});
        expect(() => run(null)).toThrow(expect.objectContaining({code: "OWNER_RECONCILIATION_REQUIRED"}));
        const bound = {binding_sha256: result.binding_sha256, payload_sha256: requestSha(payload)};
        expect(() => run(bound)).toThrow(expect.objectContaining({code: "REJECTED_REPORT_RESOLUTION_REQUIRED"}));
        const row = {report_sha256: report.sha256, finding_id: "F1", status: "included", current_id: "F2", evidence: "The same missing recovery criterion appears as F2 in the accepted report."};
        expect(run({...bound, rejected_report_resolutions: [row]})).toMatchObject({ok: true, action: "apply-repair"});
        expect(() => run({...bound, rejected_report_resolutions: [{...row, current_id: "F99"}]})).toThrow(/Resolve every/);
        expect(run({...bound, rejected_report_resolutions: [{...row, status: "rejected", evidence: "WP1 A3 already verifies recovery; the original observation omitted that criterion."}]}))
            .toMatchObject({ok: true});
    });

    it("accounts for an unparseable rejected report explicitly", () => {
        const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: []};
        const result = accepted(payload, REQUEST, {binding_sha256: "b".repeat(64),
            rejected_reports: [{path: "submitted-1.json", sha256: "c".repeat(64), finding_ids: []}]});
        const reconciliation = {binding_sha256: result.binding_sha256, payload_sha256: requestSha(payload),
            rejected_report_resolutions: [{report_sha256: "c".repeat(64), finding_id: null, status: "rejected", evidence: "The raw response was empty and contained no review observations."}]};
        expect(ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST), reconciliation}))
            .toMatchObject({ok: true, action: "finish-ready"});
    });

    it("decides from the reviewer payload and the bound request", () => {
        const payload = {
            verdict: "PLAN CHANGES REQUESTED",
            findings: [{id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0}],
            previous_resolutions: [],
        };
        const decision = ingestExternalReview({result: accepted(payload), request: REQUEST, requestSha256: requestSha(REQUEST)});

        expect(decision).toMatchObject({ok: true, action: "apply-repair", plan: PLAN, reviewer: REVIEWER, actionable_finding_ids: ["F1"]});
    });

    it("ignores counters and plan references smuggled into the payload", () => {
        const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], delta_review_count: 3, plan: {...PLAN, revision: 9}};
        const decision = ingestExternalReview({result: accepted(payload), request: REQUEST, requestSha256: requestSha(REQUEST)});

        expect(decision).toMatchObject({ok: true, action: "finish-ready", plan: PLAN});
    });

    it("takes full continuation scope from the bound request, not the reviewer", () => {
        const request = {full_review_count: 2, delta_review_count: 1, review_scope: "full", plan: {...PLAN, revision: 2},
            previous_findings: [{id: "F1", severity: "MAJOR"}],
            delta_review: {plan_id: PLAN.plan_id, base_revision: 1, current_revision: 2,
                base_sha256: "2".repeat(64), current_sha256: PLAN.content_sha256,
                changed_sections: ["Work packages"], changed_work_packages: ["WP1"],
                previous_finding_ids: ["F1"], allowed_direct_dependencies: []}};
        const payload = {review_scope: "delta", verdict: "PLAN CHANGES REQUESTED",
            findings: [{id: "F2", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0}],
            previous_resolutions: [{id: "F1", status: "resolved"}]};
        expect(ingestExternalReview({result: accepted(payload, request), request, requestSha256: requestSha(request)}))
            .toMatchObject({ok: true, action: "apply-repair", review_scope: "full", actionable_finding_ids: ["F2"]});
    });

    it("rejects a request that was not bound to the session", () => {
        const changed = {...REQUEST, previous_findings: [{id: "F1", severity: "MAJOR"}]};
        expect(() => ingestExternalReview({result: accepted({verdict: "PLAN READY", findings: [], previous_resolutions: []}), request: changed, requestSha256: requestSha(changed)}))
            .toThrow(expect.objectContaining({code: "EXTERNAL_REQUEST_UNBOUND"}));
    });

    it("rejects a result that was not accepted", () => {
        expect(() => ingestExternalReview({result: {decision: "REJECTED"}, request: REQUEST, requestSha256: requestSha(REQUEST)}))
            .toThrow(expect.objectContaining({code: "EXTERNAL_RESULT_NOT_ACCEPTED"}));
    });

    it("blocks an incomplete reviewer payload through the normal decide validation", () => {
        const decision = ingestExternalReview({result: accepted({verdict: "PLAN READY"}), request: REQUEST, requestSha256: requestSha(REQUEST)});
        expect(decision).toMatchObject({ok: false, action: "blocked", reviewer: null});
    });
});

describe("reviewer in decide", () => {
    it("applies the same rejected-report gate to self review and retains owner dispositions", () => {
        const reports = [{sha256: "c".repeat(64), finding_ids: ["F2"], requires_report_resolution: false}];
        const resolutions = [{report_sha256: reports[0].sha256, finding_id: "F2", status: "current", evidence: "WP1 still omits recovery."}];
        const input = {...REQUEST, verdict: "PLAN READY", findings: [], previous_resolutions: [],
            rejected_reports: reports, rejected_report_resolutions: resolutions};
        expect(decideReviewCycle(input)).toMatchObject({ok: true, action: "blocked", reason: "rejected-report-findings-current",
            reviewer: {mode: "self"}, rejected_reports: reports, rejected_report_resolutions: resolutions});
        expect(decideReviewCycle({...input, rejected_report_resolutions: []})).toMatchObject({ok: false,
            errors: expect.arrayContaining([expect.objectContaining({code: "REJECTED_REPORT_RESOLUTION_REQUIRED"})])});
        expect(decideReviewCycle({...input, rejected_report_resolutions: [{...resolutions[0], status: "rejected"}]}))
            .toMatchObject({ok: true, action: "finish-ready"});
    });

    it("records a decision without reviewer as self review", () => {
        const decision = decideReviewCycle({...REQUEST, verdict: "PLAN READY", findings: [], previous_resolutions: []});
        expect(decision).toMatchObject({ok: true, reviewer: {mode: "self"}});
    });

    it("rejects a malformed reviewer", () => {
        const decision = decideReviewCycle({...REQUEST, verdict: "PLAN READY", findings: [], previous_resolutions: [], reviewer: {mode: "external"}});
        expect(decision.errors.map((issue) => issue.code)).toContain("INVALID_REVIEWER");
    });
});

function planMarkdown({verdict = "PLAN DISCUSS", findings = []}) {
    const beginning = findings.length ? `#### F1 [${findings[0].severity}] Missing verification — plan.md:12

- **Behavior:** WP1 omits a check for its acceptance criterion.
- **Impact:** The plan could be executed without evidence of its result.
- **Evidence:** WP1's verification contains only a build.
- **Fix direction:** Check the observable acceptance criterion.
- **Confidence:** high
- **Actionable:** true` : "No findings.";
    return `${beginning}

### Target

- **Type:** plan
- **Artifact and revision:** plan.md rev. 1.
- **Scope:** The current revision in its entirety.
- **Requirements:** WP1 must verify its acceptance criterion.

### Coverage

- REVIEWED — traced the source requirement and verification in WP1.
- **Omitted axes:** Browser lifecycle because WP1 is a CLI change.

### Plan alignment

The source requirement is linked to the WP1 acceptance criterion.

### Verification

- **Checks:** Source comparison only.
- **Gaps:** No runtime checks needed to read the plan.

### Verdict

${verdict} — See the checks and evidence for WP1.

### Summary and next step

- **Summary:** ${findings.length ? "A verification issue remains." : "No findings."}
- **Next step:** The plan owner should apply the decision from this review.
`;
}

function withSession(callback) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plan-accept-")));
    try {
        execFileSync("git", ["init", "--quiet"], {cwd: root});
        fs.writeFileSync(path.join(root, "request.json"), JSON.stringify(REQUEST));
        fs.writeFileSync(path.join(root, "task.md"), "Review the plan.");
        fs.writeFileSync(path.join(root, "plan.md"), "---\nrevision: 1\n---\n# Plan\n");
        const prepared = prepareJob({root, prefix: "TEST_REVIEW", kind: "plan-review", jobId: crypto.randomUUID(),
            task: path.join(root, "task.md"), context: [path.join(root, "plan.md"), path.join(root, "request.json")]},
        {readConfig: () => Object.fromEntries([1, 2].flatMap(n => [
            [`TEST_REVIEW_${n}_HARNESS`, "opencode"], [`TEST_REVIEW_${n}_MODEL`, "deepseek"], [`TEST_REVIEW_${n}_THINKING`, "high"], [`TEST_REVIEW_${n}_MODE`, "build"],
        ]))});
        const jobPath = path.resolve(root, prepared.job_path);
        const inspect = {Id: "session", Provider: "opencode", Model: "deepseek", Thinking: "high", Cwd: root};
        const bind = () => bindSession({jobPath, inspect});
        const bindRepair = () => {
            inspect.Id = "repair-session";
            return bindSession({jobPath, inspect, responseRepair: true});
        };
        const accept = (payload, reportMarkdown = planMarkdown(payload)) => {
            const job = JSON.parse(fs.readFileSync(jobPath));
            return acceptPlanReview({jobPath, inspect, request: REQUEST, requestSha256: requestSha(REQUEST),
                envelopeText: JSON.stringify({version: 1, job_id: job.job_id, binding_sha256: job.binding_sha256,
                    status: "COMPLETE", report_markdown: reportMarkdown, payload})});
        };
        const acceptFile = (payload, frame = text => text, request = REQUEST) => {
            const job = JSON.parse(fs.readFileSync(jobPath));
            const responsePath = responseFile(job, job.attempts.find(attempt => attempt.outcome === null));
            fs.writeFileSync(responsePath, frame(JSON.stringify({version: 1, job_id: job.job_id, binding_sha256: job.binding_sha256,
                status: "COMPLETE", report_markdown: planMarkdown(payload), payload})));
            return acceptPlanReview({jobPath, responsePath, inspect, request, requestSha256: requestSha(request)});
        };
        callback({jobPath, bind, bindRepair, accept, acceptFile});
    } finally { fs.rmSync(root, {recursive: true, force: true}); }
}

describe("plan session acceptance", () => {
    it("checks request binding before payload validation and leaves an unbound attempt retryable", () => {
        withSession(({jobPath, bind, acceptFile}) => {
            bind();
            const before = fs.readFileSync(jobPath, "utf8");
            const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE};
            const foreignRequest = {...REQUEST, review_scope: "delta", delta_review_count: 1};
            expect(() => acceptFile(payload, text => text, foreignRequest))
                .toThrow(expect.objectContaining({code: "EXTERNAL_REQUEST_UNBOUND"}));
            expect(fs.readFileSync(jobPath, "utf8")).toBe(before);
            expect(fs.existsSync(path.join(path.dirname(jobPath), "submitted-1.json"))).toBe(false);
            expect(acceptFile(payload)).toMatchObject({decision: "ACCEPTED", reviewer: {attempt: "1"}});
        });
    });

    it("requires disposition of Markdown-only findings, including in archived receipts from earlier jobs", () => {
        withSession(({jobPath, bind, acceptFile}) => {
            bind();
            const payload = {verdict: "PLAN CHANGES REQUESTED", findings: [
                {id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0},
            ], previous_resolutions: [], coverage: COVERAGE};
            const rejected = acceptFile(payload, text => {
                const response = JSON.parse(text);
                const finding = response.report_markdown.split("\n\n### Target")[0].replaceAll("F1", "F2");
                response.report_markdown = response.report_markdown.replace("### Target", `${finding}\n\n### Target`);
                return JSON.stringify(response);
            });
            const receipt = rejected.rejected_reports[0];
            expect(receipt).toMatchObject({finding_ids: ["F1", "F2"], requires_report_resolution: false});
            // Earlier receipts stored only the structured F1. Recover F2 from the hash-bound copy.
            const {requires_report_resolution, ...legacy} = receipt;
            expect(requires_report_resolution).toBe(false);
            legacy.finding_ids = ["F1"];
            const ready = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE};
            const result = accepted(ready, REQUEST, {independent_full_review: true,
                binding_sha256: JSON.parse(fs.readFileSync(jobPath)).binding_sha256, rejected_reports: [legacy]});
            const reconciliation = {binding_sha256: result.binding_sha256, payload_sha256: requestSha(ready),
                rejected_report_resolutions: [{report_sha256: receipt.sha256, finding_id: "F1", status: "rejected", evidence: "F1 was disproved."}]};
            const ingest = () => ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST), reconciliation});
            expect(ingest).toThrow(expect.objectContaining({code: "REJECTED_REPORT_RESOLUTION_REQUIRED"}));
            reconciliation.rejected_report_resolutions.push({report_sha256: receipt.sha256, finding_id: "F2", status: "current", evidence: "Recovery remains absent."});
            expect(ingest()).toMatchObject({ok: true, action: "blocked", reason: "rejected-report-findings-current"});
            fs.appendFileSync(receipt.path, "changed");
            expect(ingest).toThrow(expect.objectContaining({code: "RESPONSE_CHANGED"}));
        });
    });

    it("requires a whole-report disposition when only some finding headings can be parsed", () => {
        withSession(({bind, acceptFile}) => {
            bind();
            const payload = {verdict: "PLAN CHANGES REQUESTED", findings: [
                {id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0},
            ], previous_resolutions: [], coverage: COVERAGE};
            const rejected = acceptFile(payload, text => {
                const response = JSON.parse(text);
                response.report_markdown = response.report_markdown.replace("### Target", "#### F2 malformed heading\n\nAnother observation.\n\n### Target");
                return JSON.stringify(response);
            });
            const receipt = rejected.rejected_reports[0];
            expect(receipt).toMatchObject({finding_ids: ["F1"], requires_report_resolution: true});
            const input = {...REQUEST, ...payload, rejected_reports: [receipt], rejected_report_resolutions: [
                {report_sha256: receipt.sha256, finding_id: "F1", status: "included", current_id: "F1", evidence: "F1 is present."},
            ]};
            expect(decideReviewCycle(input).ok).toBe(false);
            input.rejected_report_resolutions.push({report_sha256: receipt.sha256, finding_id: null, status: "current", evidence: "Raw F2 still applies."});
            expect(decideReviewCycle(input)).toMatchObject({ok: true, action: "blocked"});
        });
    });

    it("recovers misplaced finding headings without turning mentions or code examples into findings", () => {
        withSession(({bind, acceptFile}) => {
            bind();
            const payload = {verdict: "PLAN CHANGES REQUESTED", findings: [
                {id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0},
            ], previous_resolutions: [], coverage: COVERAGE};
            const rejected = acceptFile(payload, text => {
                const response = JSON.parse(text);
                response.report_markdown = response.report_markdown.replace("### Coverage", `### Coverage

Mentioning F3 adds no observation.

\`\`\`markdown
#### F9 [MAJOR] Example finding — plan.md:12
\`\`\`

#### F2 [MAJOR] Misplaced recovery issue — plan.md:12`);
                delete response.payload.coverage[0].evidence;
                return JSON.stringify(response);
            });
            expect(rejected.rejected_reports[0]).toMatchObject({finding_ids: ["F1", "F2"], requires_report_resolution: true});
        });
    });

    it("does not ask a formatting session to invent missing independent coverage judgments", () => {
        withSession(({bind, acceptFile}) => {
            bind();
            expect(acceptFile({verdict: "PLAN READY", findings: [], previous_resolutions: []}))
                .toMatchObject({decision: "REJECTED", reason: "REPORT_PAYLOAD_INVALID", next: {action: "launch", attempt: "2"}});
        });
    });

    it("applies the reviewer payload validator before projecting fields from the response file", () => {
        withSession(({jobPath, bind, bindRepair, acceptFile}) => {
            bind();
            const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE, full_review_count: 7};
            const rejected = acceptFile(payload);
            expect(rejected).toMatchObject({decision: "REPAIR", reason: "REPORT_PAYLOAD_INVALID",
                details: expect.arrayContaining([expect.objectContaining({code: "INVALID_REVIEWER_FIELDS"})])});
            expect(JSON.parse(fs.readFileSync(jobPath)).result).toBeNull();
            bindRepair();
            delete payload.full_review_count;
            expect(acceptFile(payload)).toMatchObject({decision: "ACCEPTED", payload});
        });
    });

    it("rejects surrounding prose instead of accepting the last JSON line of a response file", () => {
        withSession(({jobPath, bind, acceptFile}) => {
            bind();
            expect(acceptFile({verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE},
                text => `prefix\n${text}\nsuffix`)).toMatchObject({decision: "REJECTED", reason: "REPORT_INVALID", next: {attempt: "2"}});
            expect(JSON.parse(fs.readFileSync(jobPath)).result).toBeNull();
        });
    });

    it("rejects malformed payload before finalizing, then accepts the next profile", () => {
        withSession(({jobPath, bind, accept}) => {
            bind();
            expect(accept({verdict: "PLAN READY"})).toMatchObject({reason: "REPORT_PAYLOAD_INVALID", next: {action: "launch", attempt: "2"}});
            expect(fs.existsSync(path.join(path.dirname(jobPath), "result.json"))).toBe(false);
            bind();
            expect(accept({verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE})).toMatchObject({decision: "ACCEPTED", reviewer: {attempt: "2"}});
        });
    });
    it("falls back to self when all payloads fail validation", () => {
        withSession(({bind, accept}) => {
            bind(); accept({}); bind();
            expect(accept({})).toMatchObject({reason: "REPORT_PAYLOAD_INVALID", next: {action: "self", reason: "ATTEMPTS_EXHAUSTED"}});
        });
    });
    it("rejects shortened Markdown before accepting the result, then accepts a complete report", () => {
        const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE};
        withSession(({jobPath, bind, accept}) => {
            bind();
            const rejected = accept(payload, "PLAN READY — The checks passed.");
            expect(rejected).toMatchObject({reason: "REPORT_PAYLOAD_INVALID", next: {action: "launch", attempt: "2"},
                details: expect.arrayContaining([expect.objectContaining({code: "INVALID_REPORT_MARKDOWN"})])});
            expect(fs.existsSync(path.join(path.dirname(jobPath), "result.json"))).toBe(false);
            bind();
            expect(accept(payload)).toMatchObject({decision: "ACCEPTED", report_markdown: planMarkdown(payload)});
        });
    });

    it("rejects a valid-looking Markdown report when the findings or verdict differ from the payload", () => {
        const payload = {verdict: "PLAN CHANGES REQUESTED", findings: [{id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0}],
            previous_resolutions: [], coverage: COVERAGE};
        withSession(({bind, accept}) => {
            bind();
            expect(accept(payload, planMarkdown({verdict: "PLAN BLOCKED", findings: [{severity: "MINOR"}]})))
                .toMatchObject({reason: "REPORT_PAYLOAD_INVALID", details: expect.arrayContaining([
                    expect.objectContaining({code: "REPORT_VERDICT_MISMATCH"}),
                    expect.objectContaining({code: "REPORT_FINDINGS_MISMATCH"}),
                ])});
        });
    });

    it.each(["PLAN DISCUSS", "PLAN BLOCKED", "PLAN CHANGES REQUESTED"])("accepts valid %s without trying another profile", verdict => {
        withSession(({bind, accept}) => {
            bind();
            const findings = verdict === "PLAN CHANGES REQUESTED"
                ? [{id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0}] : [];
            expect(accept({verdict, findings, previous_resolutions: [], coverage: COVERAGE})).toMatchObject({decision: "ACCEPTED", next: {action: "evaluate"}});
        });
    });
});

describe("independent review reconciliation", () => {
    const request = {...REQUEST, review_scope: "full", previous_findings: [{id: "F1", severity: "MAJOR"}]};
    const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE};
    const result = accepted(payload, request, {independent_full_review: true, binding_sha256: "b".repeat(64)});
    const run = options => ingestExternalReview({result, request, requestSha256: requestSha(request), ...options});
    it("accepts independent coverage without exposing prior findings, but cannot finalize without owner evidence", () => {
        expect(run({acceptanceOnly: true})).toMatchObject({ok: true});
        expect(() => run({})).toThrow(/reconciliation/);
    });
    it("rejects historical resolutions in an independent payload before accepting the session", () => {
        expect(run({acceptanceOnly: true, result: {...result,
            payload: {...payload, previous_resolutions: [{id: "F1", status: "resolved"}]}}}))
            .toMatchObject({ok: false, errors: [{code: "INDEPENDENT_HISTORY_PRESENT"}]});
    });
    it("rejects an unbound or evidence-free reconciliation", () => {
        expect(() => run({reconciliation: {}})).toThrow(/reconciliation/);
        expect(() => run({reconciliation: {binding_sha256: result.binding_sha256,
            payload_sha256: requestSha(payload), finding_mappings: [], previous_resolutions: [{id: "F1", status: "resolved"}]}})).toThrow(/evidence/);
    });
    it("requires owner-supplied repair_attempts when a mapping links a previous finding", () => {
        const found = {...result, payload: {...payload, verdict: "PLAN CHANGES REQUESTED", findings: [{id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0}]}};
        const reconcile = mapping => ({binding_sha256: found.binding_sha256, payload_sha256: requestSha(found.payload),
            finding_mappings: [mapping], previous_resolutions: [{id: "F1", status: "current", current_severity: "MAJOR", evidence: "Same defect remains in WP1."}]});
        const linked = {report_id: "F1", id: "F1", previous_id: "F1", recurrence: {same_failure_mode: true, new_evidence: true, evidence: "New trace in WP1 A2."}};
        expect(() => run({result: found, reconciliation: reconcile(linked)})).toThrow(/repair_attempts/);
        expect(run({result: found, reconciliation: reconcile({...linked, repair_attempts: 1})})).toMatchObject({ok: true, action: "apply-repair"});
    });
    it("rejects reviewer-supplied repair history before owner mapping", () => {
        const found = {...result, payload: {...payload, verdict: "PLAN CHANGES REQUESTED", findings: [
            {id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 2},
        ]}};
        expect(run({result: found, acceptanceOnly: true})).toMatchObject({ok: false, action: "blocked",
            errors: [expect.objectContaining({code: "INDEPENDENT_REPAIR_HISTORY_PRESENT"})]});
    });
    it("keeps included receipt IDs relative to the accepted report when owner mapping renumbers findings", () => {
        const found = {...result, payload: {...payload, verdict: "PLAN CHANGES REQUESTED", findings: [
            {id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0},
        ]}, rejected_reports: [{sha256: "c".repeat(64), finding_ids: ["F7"], requires_report_resolution: false}]};
        const resolutions = [{report_sha256: "c".repeat(64), finding_id: "F7", status: "included", current_id: "F1", evidence: "Same recovery issue."}];
        const reconciliation = {binding_sha256: found.binding_sha256, payload_sha256: requestSha(found.payload),
            finding_mappings: [{report_id: "F1", id: "F2"}],
            previous_resolutions: [{id: "F1", status: "resolved", evidence: "Earlier failure mode was repaired."}],
            rejected_report_resolutions: resolutions};
        expect(run({result: found, reconciliation})).toMatchObject({ok: true, action: "apply-repair",
            actionable_finding_ids: ["F2"], rejected_report_resolutions: resolutions});
    });
    it("never permits dropping an independent finding", () => {
        const found = {...result, payload: {...payload, verdict: "PLAN CHANGES REQUESTED", findings: [{id: "F1", classification: "finding", severity: "MAJOR", actionable: true, repair_attempts: 0}]}};
        expect(() => run({result: found, reconciliation: {binding_sha256: found.binding_sha256,
            payload_sha256: requestSha(found.payload), finding_mappings: [], previous_resolutions: []}})).toThrow(/exactly once/);
    });
});


it("finalizes an independent continuation only with explicit bound owner resolutions", () => {
    const request = {...REQUEST, review_scope: "full", full_review_count: 2,
        previous_findings: [{id: "F1", severity: "MAJOR"}],
        delta_review: {plan_id: PLAN.plan_id, base_revision: 1, current_revision: 2,
            base_sha256: "2".repeat(64), current_sha256: PLAN.content_sha256,
            changed_sections: ["Work packages"], changed_work_packages: ["WP1"],
            previous_finding_ids: ["F1"], allowed_direct_dependencies: []}};
    delete request.plan;
    const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE};
    const result = accepted(payload, request, {independent_full_review: true, binding_sha256: "b".repeat(64)});
    const reconciliation = {binding_sha256: result.binding_sha256, payload_sha256: requestSha(payload),
        finding_mappings: [], previous_resolutions: [{id: "F1", status: "resolved", evidence: "WP1 A2 now covers the missing branch."}]};
    expect(ingestExternalReview({result, request, requestSha256: requestSha(request), reconciliation}))
        .toMatchObject({ok: true, action: "finish-ready", plan: {...PLAN, revision: 2}});
    reconciliation.previous_resolutions = [];
    expect(ingestExternalReview({result, request, requestSha256: requestSha(request), reconciliation}))
        .toMatchObject({ok: false});
});


describe("independent full review coverage acceptance", () => {
    it("rejects empty coverage before finalizing and accepts the next profile's complete report", () => {
        withSession(({jobPath, bind, accept}) => {
            bind();
            expect(accept({verdict: "PLAN READY", findings: [], previous_resolutions: []}))
                .toMatchObject({reason: "REPORT_PAYLOAD_INVALID", next: {attempt: "2"}});
            expect(fs.existsSync(path.join(path.dirname(jobPath), "result.json"))).toBe(false);
            bind();
            expect(accept({verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE}))
                .toMatchObject({decision: "ACCEPTED", payload: {coverage: COVERAGE}});
        });
    });
    it("does not take coverage from the owner request or reconciliation", () => {
        const request = {...REQUEST, coverage: COVERAGE};
        const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: []};
        const result = accepted(payload, request, {independent_full_review: true});
        expect(ingestExternalReview({result, request, requestSha256: requestSha(request), reconciliation: {coverage: COVERAGE}}))
            .toMatchObject({ok: false, errors: [{code: "REVIEW_COVERAGE_REQUIRED"}]});
    });
    it("rechecks coverage at ingest and keeps valid evidence in the owner decision", () => {
        const payload = {verdict: "PLAN READY", findings: [], previous_resolutions: [], coverage: COVERAGE};
        const result = accepted(payload, REQUEST, {independent_full_review: true});
        expect(ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST)}))
            .toMatchObject({ok: true, action: "finish-ready", coverage: COVERAGE});
        result.payload.coverage = COVERAGE.filter(row => row.area !== "critical_assumptions");
        expect(ingestExternalReview({result, request: REQUEST, requestSha256: requestSha(REQUEST)}))
            .toMatchObject({ok: false, action: "blocked", errors: [{code: "REVIEW_COVERAGE_AREA_MISSING"}]});
    });
    it("accepts an honest material gap for discussion and never turns it into ready", () => {
        withSession(({bind, accept}) => {
            bind();
            const coverage = COVERAGE.map(row => row.area === "critical_assumptions"
                ? {...row, outcome: "NOT_COVERED", gap: "Import implementation unavailable.", material: true} : row);
            expect(accept({verdict: "PLAN DISCUSS", findings: [], previous_resolutions: [], coverage}))
                .toMatchObject({decision: "ACCEPTED", next: {action: "evaluate"}});
        });
    });
});
