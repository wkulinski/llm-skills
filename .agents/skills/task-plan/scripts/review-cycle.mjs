#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {acceptResult, acceptResponse, inspectRejectedReport} from "../../_shared/scripts/review-session-job.mjs";
import {isMainModule} from "../../_shared/scripts/is-main-module.mjs";
import {validateReviewReport} from "../../_shared/scripts/review-report.mjs";
import {REVIEWER_LABEL_PATTERN} from "../../_shared/scripts/task-plan/validate.mjs";
import {loadPlanFile, reviewerLabel} from "../../_shared/scripts/task-plan/store.mjs";
import {validatePlanReviewCoverage} from "./review-coverage.mjs";

export const REVIEW_ACTIONS = Object.freeze({
    FINISH_READY: "finish-ready",
    APPLY_REPAIR: "apply-repair",
    BLOCK: "blocked",
});

export const REVIEW_VERDICTS = Object.freeze([
    "PLAN READY",
    "PLAN READY WITH CAVEAT",
    "PLAN DISCUSS",
    "PLAN CHANGES REQUESTED",
    "PLAN BLOCKED",
]);

const VERDICTS = new Set(REVIEW_VERDICTS);
const CLASSIFICATIONS = new Set(["finding", "QUESTION", "SUGGESTION"]);
const SEVERITIES = new Set(["BLOCKER", "MAJOR", "MINOR"]);
const RESOLUTION_STATUSES = new Set(["resolved", "current", "accepted"]);
const PROVENANCE_KINDS = new Set(["changed_section", "changed_work_package", "direct_dependency"]);
const FINDING_ID_PATTERN = /^F[1-9][0-9]*$/;
const QUESTION_DECISION_REF_PATTERN = /^Q[1-9][0-9]*$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SEVERITY_RANK = Object.freeze({BLOCKER: 3, MAJOR: 2, MINOR: 1});
const MAX_REVIEW_ROUNDS = 4;

/** @typedef {{code: string, message: string, finding_id?: string}} ValidationIssue */
/** @typedef {Record<string, any>} JsonObject */

/**
 * Derive one owner action from explicit review assessments and counters.
 * Semantic claims such as recurrence and provenance are trusted inputs; this
 * helper validates their completeness and consistency, not their truth.
 *
 * A valid decision carries `plan`: the plan id, revision and document hash the
 * review covered, taken from the input `plan` reference or from the current
 * side of the delta artifact. `record-review` accepts only a bound decision.
 *
 * @param {JsonObject} [input]
 * @returns {{ok: boolean, action: string, reason: string, actionable_finding_ids: string[], errors: ValidationIssue[], plan: JsonObject|null}}
 */
export function decideReviewCycle(input = {}, {reviewerFindings = input?.findings} = {}) {
    const result = deriveAction(input, reviewerFindings);
    const reviewer = isRecord(input) && isRecord(input.reviewer) ? input.reviewer : {mode: "self"};
    return {...result, ...(result.ok && hasCoverage(input) ? {coverage: input.coverage} : {}),
        plan: result.ok ? reviewedPlan(input) : null, reviewer: result.ok ? reviewer : null,
        review_scope: result.ok ? reviewScope(input) : null,
        ...(result.ok && input.rejected_reports?.length ? {
            rejected_reports: input.rejected_reports,
            rejected_report_resolutions: input.rejected_report_resolutions,
        } : {})};
}

function validateRejectedReportResolutions(input, errors, reviewerFindings = input.findings) {
    if (typeof input.rejected_reports === "undefined" && typeof input.rejected_report_resolutions === "undefined") { return; }
    const reports = validateArray(input.rejected_reports, "rejected_reports", errors);
    if (reports.some(report => !isRecord(report) || !validHash(report.sha256)
        || !Array.isArray(report.finding_ids) || report.finding_ids.some(id => !validFindingId(id)))) {
        errors.push(error("INVALID_REJECTED_REPORT", "Rejected reports require SHA-256 and a finding_ids array."));
        return;
    }
    const required = reports.map(inspectRejectedReport).flatMap(report => {
        const ids = [...report.finding_ids];
        if (report.requires_report_resolution || ids.length === 0) { ids.push(null); }
        return ids.map(id => ({sha256: report.sha256, id}));
    }).filter((item, index, all) => all.findIndex(other => other.sha256 === item.sha256 && other.id === item.id) === index);
    const resolutions = input.rejected_report_resolutions;
    if (!Array.isArray(resolutions) || resolutions.length !== required.length
        || required.some(item => resolutions.filter(row => row?.report_sha256 === item.sha256 && row.finding_id === item.id).length !== 1)
        || resolutions.some(row => !["included", "rejected", "current"].includes(row?.status)
            || typeof row.evidence !== "string" || !row.evidence.trim()
            || (row.status === "included" && !(Array.isArray(reviewerFindings)
                && reviewerFindings.some(finding => finding?.id === row.current_id))))) {
        errors.push(error("REJECTED_REPORT_RESOLUTION_REQUIRED", "Resolve every rejected report finding and any unreadable part (finding_id:null) as included with current_id, rejected, or current, with evidence."));
    }
}

/** Fields the external reviewer supplies; every other decide field comes from the bound request. */
const REVIEWER_FIELDS = Object.freeze(["verdict", "findings", "previous_resolutions", "coverage"]);
const REQUEST_FIELDS = Object.freeze(["review_scope", "full_review_count", "delta_review_count", "plan", "delta_review", "previous_findings"]);

function assertBoundReviewRequest(refs, request, requestSha256) {
    if (!isRecord(request)) {
        throw new ReviewCycleError("EXTERNAL_REQUEST_INVALID", "The review request must be a JSON object.");
    }
    if (!Array.isArray(refs) || !refs.some(ref => isRecord(ref) && ref.sha256 === requestSha256)) {
        throw new ReviewCycleError("EXTERNAL_REQUEST_UNBOUND", "The review request was not a bound input of this review session, or it changed since.");
    }
}

function independentRepairHistoryErrors(findings) {
    return Array.isArray(findings) && findings.some(finding => isRecord(finding) && finding.repair_attempts !== 0)
        ? [error("INDEPENDENT_REPAIR_HISTORY_PRESENT", "Independent full reviewers must set repair_attempts: 0; the owner supplies repair history.")]
        : [];
}

/**
 * Build the decide input from an accepted external review and decide it.
 *
 * `result` is the ACCEPTED output of `review-session-job.mjs accept`; `request`
 * is the owner's review-request JSON that was bound to the session. The request
 * must be one of the bound inputs with an unchanged hash, so the counters, plan
 * reference and previous findings are the ones the reviewer saw. Only verdict,
 * findings, coverage and (for delta) previous_resolutions come from the reviewer's payload.
 *
 * @param {{result: JsonObject, request: JsonObject, requestSha256: string}} input
 */
export function ingestExternalReview({result, request, requestSha256, reconciliation = null, acceptanceOnly = false}) {
    if (!isRecord(result) || result.decision !== "ACCEPTED" || !isRecord(result.payload) || !isRecord(result.reviewer)) {
        throw new ReviewCycleError("EXTERNAL_RESULT_NOT_ACCEPTED", "ingest requires the ACCEPTED result of review-session-job.mjs accept.");
    }
    assertBoundReviewRequest(result.context_refs, request, requestSha256);
    const input = {};
    for (const field of REQUEST_FIELDS) {
        if (Object.hasOwn(request, field)) { input[field] = request[field]; }
    }
    for (const field of REVIEWER_FIELDS) {
        input[field] = result.payload[field];
    }
    input.reviewer = result.reviewer;
    if (!acceptanceOnly && result.rejected_reports?.length) {
        if (!isRecord(reconciliation) || reconciliation.binding_sha256 !== result.binding_sha256
            || reconciliation.payload_sha256 !== crypto.createHash("sha256").update(JSON.stringify(result.payload)).digest("hex")) {
            throw new ReviewCycleError("OWNER_RECONCILIATION_REQUIRED", "Bind the disposition of rejected reports to this accepted result.");
        }
        input.rejected_reports = result.rejected_reports;
        input.rejected_report_resolutions = reconciliation.rejected_report_resolutions;
        const errors = [];
        validateRejectedReportResolutions(input, errors);
        if (errors.length > 0) { throw new ReviewCycleError(errors[0].code, errors[0].message); }
    }
    if (result.independent_full_review === true) {
        const coverageErrors = validatePlanReviewCoverage(input.coverage, input.verdict);
        if (coverageErrors.length > 0) {
            return {ok: false, action: REVIEW_ACTIONS.BLOCK, reason: "invalid-review-coverage",
                actionable_finding_ids: [], errors: coverageErrors, plan: null, reviewer: null, review_scope: null};
        }
        const historyErrors = independentRepairHistoryErrors(input.findings);
        if (historyErrors.length > 0) {
            return {ok: false, action: REVIEW_ACTIONS.BLOCK, reason: "invalid-independent-repair-history",
                actionable_finding_ids: [], errors: historyErrors, plan: null, reviewer: null, review_scope: null};
        }
        const isolated = {...input, review_scope: "full", full_review_count: 1, delta_review_count: 0,
            plan: reviewedPlan(input), previous_findings: [], previous_resolutions: []};
        delete isolated.delta_review;
        const validation = decideReviewCycle(isolated);
        if (!validation.ok) { return validation; }
        if (!Array.isArray(result.payload.previous_resolutions) || result.payload.previous_resolutions.length > 0) {
            return {...validation, ok: false, action: null, plan: null,
                errors: [{code: "INDEPENDENT_HISTORY_PRESENT", message: "Independent reviewers must return previous_resolutions: []."}]};
        }
        if (acceptanceOnly) { return validation; }
        if ((request.previous_findings ?? []).length > 0) {
            if (!isRecord(reconciliation) || reconciliation.binding_sha256 !== result.binding_sha256
                || reconciliation.payload_sha256 !== crypto.createHash("sha256").update(JSON.stringify(result.payload)).digest("hex")) {
                throw new ReviewCycleError("OWNER_RECONCILIATION_REQUIRED", "Bind owner reconciliation to this report's binding_sha256 and SHA-256 of JSON.stringify(payload).");
            }
            const mappings = reconciliation.finding_mappings;
            if (!Array.isArray(mappings) || mappings.some(item => !isRecord(item)) || mappings.length !== input.findings.length
                || new Set(mappings.map(item => item.report_id)).size !== mappings.length) {
                throw new ReviewCycleError("INVALID_FINDING_MAPPING", "Map every independent finding exactly once; do not omit findings.");
            }
            input.findings = input.findings.map(finding => {
                const mapping = mappings.find(item => item.report_id === finding.id);
                if (!mapping || Object.keys(mapping).some(key => !["report_id", "id", "previous_id", "recurrence", "provenance", "repair_attempts"].includes(key))) {
                    throw new ReviewCycleError("INVALID_FINDING_MAPPING", "Owner may map identity and repair history only, not rewrite reviewer judgments.");
                }
                if (typeof mapping.previous_id !== "undefined"
                    && !(Number.isInteger(mapping.repair_attempts) && mapping.repair_attempts >= 0)) {
                    throw new ReviewCycleError("REPAIR_ATTEMPTS_REQUIRED", `Mapping ${mapping.report_id} sets previous_id; supply repair_attempts from the owner's repair history (the independent reviewer cannot know it).`);
                }
                const {report_id, ...identity} = mapping;
                return {...finding, ...identity};
            });
            input.previous_resolutions = reconciliation.previous_resolutions;
            if (!Array.isArray(input.previous_resolutions) || input.previous_resolutions.some(item => typeof item.evidence !== "string" || !item.evidence.trim())) {
                throw new ReviewCycleError("RESOLUTION_EVIDENCE_REQUIRED", "Each owner resolution needs explicit evidence; absence from the new report is not evidence.");
            }
        }
    }
    return decideReviewCycle(input, {reviewerFindings: result.payload.findings});
}

/** Accept the Markdown and the machine result together. */
export function acceptPlanReview({jobPath, envelopeText, responsePath, inspect, request, requestSha256}) {
    const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    assertBoundReviewRequest(job.context_refs, request, requestSha256);
    const accept = responsePath ? acceptResponse : acceptResult;
    return accept({jobPath, envelopeText, responsePath, inspect,
        validateReport: (result) => {
            if (responsePath) {
                const errors = validatePlanReviewerPayload(result.payload, {
                    scope: reviewScope(request), previousFindings: request.previous_findings, deltaReview: request.delta_review,
                });
                if (errors.length > 0) { return {ok: false, errors}; }
            }
            const validation = ingestExternalReview({result, request, requestSha256, acceptanceOnly: true});
            if (!validation.ok) {
                return validation;
            }
            const previousIds = result.independent_full_review ? [] : (request.previous_findings ?? []).map(finding => finding.id);
            return validatePlanReportMarkdown(result, previousIds);
        },
    });
}

export function validatePlanReportMarkdown({report_markdown, payload}, previousIds) {
    const report = validateReviewReport(report_markdown, {target: "plan", previousIds});
    const errors = report.errors.map(message => error("INVALID_REPORT_MARKDOWN", message));
    if (!report.ok) {
        return {ok: false, errors};
    }
    if (report.verdict !== payload.verdict) {
        errors.push(error("REPORT_VERDICT_MISMATCH", "The Markdown verdict differs from the payload verdict."));
    }
    const findings = new Map(report.findings.map(finding => [finding.id, finding]));
    if (findings.size !== payload.findings.length || payload.findings.some(finding => {
        const entry = findings.get(finding.id);
        return entry?.severity !== (finding.severity ?? finding.classification)
            || entry.actionable !== finding.actionable
            || entry.approvalAffecting !== (finding.approval_affecting === true);
    })) {
        errors.push(error("REPORT_FINDINGS_MISMATCH", "The Markdown findings differ from the payload findings."));
    }
    for (const resolution of payload.previous_resolutions ?? []) {
        const entry = report.resolutions.get(resolution.id);
        if (entry?.status !== resolution.status || (resolution.status === "current" && entry.severity !== resolution.current_severity)) {
            errors.push(error("REPORT_RESOLUTION_MISMATCH", `The Markdown resolution for ${resolution.id} differs from the payload.`, resolution.id));
        }
    }
    return {ok: errors.length === 0, errors};
}

/**
 * @param {JsonObject} [input]
 * @returns {{ok: boolean, action: string, reason: string, actionable_finding_ids: string[], errors: ValidationIssue[]}}
 */
function deriveAction(input = {}, reviewerFindings = input?.findings) {
    const errors = validateReviewCycleInput(input, {reviewerFindings});
    const source = isRecord(input) ? input : {};
    const findings = Array.isArray(source.findings) ? source.findings : [];
    const actionable = findings.filter(isActionableFinding);

    if (errors.length > 0) {
        return decision(REVIEW_ACTIONS.BLOCK, "invalid-review-input", actionable, errors);
    }

    if (source.rejected_report_resolutions?.some(row => row.status === "current")) {
        return decision(REVIEW_ACTIONS.BLOCK, "rejected-report-findings-current", actionable);
    }

    if (findings.some(isApprovalAffectingQuestion)) {
        return decision(REVIEW_ACTIONS.BLOCK, "approval-decision-required", actionable);
    }

    if (source.verdict === "PLAN DISCUSS") {
        return decision(REVIEW_ACTIONS.BLOCK, "review-requires-discussion", actionable);
    }
    if (source.verdict === "PLAN BLOCKED") {
        return decision(REVIEW_ACTIONS.BLOCK, "review-blocked", actionable);
    }

    if (source.verdict === "PLAN READY") {
        return actionable.length === 0
            ? decision(REVIEW_ACTIONS.FINISH_READY, "plan-ready", actionable)
            : decision(REVIEW_ACTIONS.BLOCK, "ready-verdict-has-actionable-findings", actionable);
    }

    if (source.verdict === "PLAN READY WITH CAVEAT") {
        return actionable.length === 0
            ? decision(REVIEW_ACTIONS.FINISH_READY, "nonactionable-or-accepted-caveat", actionable)
            : decision(REVIEW_ACTIONS.BLOCK, "caveat-has-actionable-findings", actionable);
    }

    if (actionable.length === 0) {
        return decision(REVIEW_ACTIONS.BLOCK, "changes-requested-without-actionable-findings", actionable);
    }
    if (actionable.some((finding) => finding.requires_user_decision === true)) {
        return decision(REVIEW_ACTIONS.BLOCK, "repair-requires-user-decision", actionable);
    }
    if (actionable.some((finding) => finding.requires_external_evidence === true)) {
        return decision(REVIEW_ACTIONS.BLOCK, "repair-requires-external-evidence", actionable);
    }
    if (reviewRound(source) >= MAX_REVIEW_ROUNDS) {
        return decision(REVIEW_ACTIONS.BLOCK, "review-budget-exhausted", actionable);
    }
    if (actionable.some((finding) => finding.repair_attempts >= 2)) {
        return decision(REVIEW_ACTIONS.BLOCK, "finding-survived-two-repair-attempts", actionable);
    }

    if (reviewRound(source) > 1) {
        const resolutions = source.previous_resolutions;
        const previousById = new Map(source.previous_findings.map((finding) => [finding.id, finding]));
        if (resolutions.some((resolution) => isWorsenedResolution(resolution, previousById.get(resolution.id)))) {
            return decision(REVIEW_ACTIONS.BLOCK, "previous-finding-worsened", actionable);
        }
        if (actionable.some(isUnsupportedRecurrence)) {
            return decision(REVIEW_ACTIONS.BLOCK, "recurrence-without-new-evidence", actionable);
        }
        if (source.previous_findings.length > 0
            && !resolutions.some((resolution) => isProgressResolution(resolution, previousById.get(resolution.id)))) {
            return decision(REVIEW_ACTIONS.BLOCK, "no-measurable-progress", actionable);
        }
    }

    return decision(REVIEW_ACTIONS.APPLY_REPAIR, "repair-all-actionable-findings", actionable);
}

/**
 * @param {JsonObject} [input]
 * @returns {ValidationIssue[]}
 */
export function validateReviewCycleInput(input = {}, {reviewerFindings = input?.findings} = {}) {
    /** @type {ValidationIssue[]} */
    const errors = [];
    // An empty or null coverage is the schema placeholder, i.e. "not supplied";
    // the independent full review requires it separately in ingestExternalReview.
    if (hasCoverage(input)) {
        errors.push(...validatePlanReviewCoverage(input.coverage, input.verdict));
    }
    if (!isRecord(input)) {
        return [error("INVALID_INPUT", "Review-cycle input must be an object.")];
    }

    if (!VERDICTS.has(input.verdict)) {
        errors.push(error("INVALID_VERDICT", "verdict must be a supported plan review verdict."));
    }
    validateCounter(input.full_review_count, "full_review_count", errors);
    validateCounter(input.delta_review_count, "delta_review_count", errors);
    if (Number.isInteger(input.full_review_count) && input.full_review_count < 1) {
        errors.push(error("INVALID_FULL_REVIEW_COUNT", "The cycle must start with a full review."));
    }
    if (Number.isInteger(input.full_review_count) && Number.isInteger(input.delta_review_count)
        && reviewRound(input) > MAX_REVIEW_ROUNDS) {
        errors.push(error("INVALID_REVIEW_COUNT", "The total number of full and delta reviews must not exceed four."));
    }
    const scope = reviewScope(input);
    if (!["full", "delta"].includes(scope)) {
        errors.push(error("INVALID_REVIEW_SCOPE", "review_scope must be full or delta."));
    } else if ((scope === "delta" && input.delta_review_count < 1)
        || (scope === "full" && reviewRound(input) > 1 && input.full_review_count < 2)
        || (reviewRound(input) === 1 && scope !== "full")) {
        errors.push(error("REVIEW_SCOPE_COUNT_CONFLICT", "The current scope must be included in its counter; the first review is full."));
    }

    const {findings, previous, previousById} = validateReviewContent(input, errors);

    if (reviewRound(input) > 1) {
        const deltaErrors = validateDeltaReviewInput(input.delta_review);
        errors.push(...deltaErrors);
        if (reviewRound(input) > 2 && previous.length === 0) {
            errors.push(error("EMPTY_PREVIOUS_FINDINGS", "A continuation after round two requires at least one previous finding."));
        }
        validateDeltaPreviousIds(input.delta_review, previousById, errors);
        if (scope === "delta") {
            validateDeltaFindingProvenance(findings, previousById, input.delta_review, errors);
        }
    } else if (typeof input.delta_review !== "undefined" && input.delta_review !== null) {
        errors.push(error("UNEXPECTED_DELTA_INPUT", "delta_review is only valid for a continuation after the first round."));
    }
    validatePlanReference(input, errors);
    validateReviewer(input.reviewer, errors);
    validateRejectedReportResolutions(input, errors, reviewerFindings);

    return errors;
}

/** Reviewer-side protocol validation, without owner counters or plan metadata. */
export function validatePlanReviewerPayload(payload, {scope, previousFindings = [], deltaReview} = {}) {
    if (!isRecord(payload)) {
        return [error("INVALID_INPUT", "Reviewer payload must be an object.")];
    }
    const errors = [];
    if (!["full", "delta"].includes(scope)) {
        errors.push(error("INVALID_REVIEW_SCOPE", "scope must be full or delta."));
    }
    if (!VERDICTS.has(payload.verdict)) {
        errors.push(error("INVALID_VERDICT", "verdict must be a supported plan review verdict."));
    }
    if (Object.keys(payload).some(key => !REVIEWER_FIELDS.includes(key))) {
        errors.push(error("INVALID_REVIEWER_FIELDS", "Payload accepts verdict, findings, previous_resolutions and coverage only."));
    }
    if (scope === "full" || hasCoverage(payload)) {
        errors.push(...validatePlanReviewCoverage(payload.coverage, payload.verdict));
    }
    const input = {...payload, previous_findings: scope === "full" ? [] : previousFindings};
    const {findings, previousById} = validateReviewContent(input, errors);
    if (scope === "full") { errors.push(...independentRepairHistoryErrors(findings)); }
    if (scope === "delta") {
        errors.push(...validateDeltaReviewInput(deltaReview));
        validateDeltaPreviousIds(deltaReview, previousById, errors);
        validateDeltaFindingProvenance(findings, previousById, deltaReview, errors);
    }
    return errors;
}

function validateReviewContent(input, errors) {
    const findings = validateArray(input.findings, "findings", errors);
    const previous = validateArray(input.previous_findings, "previous_findings", errors);
    const resolutions = validateArray(input.previous_resolutions, "previous_resolutions", errors);
    validateUniqueRecords(findings, "finding", validateFinding, errors);
    validateUniqueRecords(previous, "previous finding", validatePreviousFinding, errors);
    validateUniqueRecords(resolutions, "previous resolution", validateResolution, errors);

    const previousById = new Map(previous.filter(isRecord).map((finding) => [finding.id, finding]));
    const resolutionsById = new Map(resolutions.filter(isRecord).map((resolution) => [resolution.id, resolution]));

    for (const previousFinding of previous) {
        if (isRecord(previousFinding) && !resolutionsById.has(previousFinding.id)) {
            errors.push(error("MISSING_PREVIOUS_RESOLUTION", `Previous finding ${previousFinding.id} requires an explicit resolution.`, previousFinding.id));
        }
    }
    for (const resolution of resolutions) {
        if (!isRecord(resolution) || !previousById.has(resolution.id)) {
            if (isRecord(resolution) && validFindingId(resolution.id)) {
                errors.push(error("UNKNOWN_PREVIOUS_RESOLUTION", `Resolution ${resolution.id} does not reference a previous finding.`, resolution.id));
            }
            continue;
        }
        validateResolutionConsistency(resolution, findings, errors);
        validateQuestionResolution(resolution, previousById.get(resolution.id), errors);
    }
    for (const finding of findings) {
        if (!isRecord(finding) || typeof finding.previous_id === "undefined") {
            continue;
        }
        if (!previousById.has(finding.previous_id)) {
            errors.push(error("UNKNOWN_PREVIOUS_FINDING", `Finding ${finding.id} references unknown previous finding ${finding.previous_id}.`, finding.id));
        }
    }

    return {findings, previous, previousById};
}

function hasCoverage(input) {
    return isRecord(input) && typeof input.coverage !== "undefined" && input.coverage !== null
        && !(Array.isArray(input.coverage) && input.coverage.length === 0);
}

// Older requests infer their scope; new requests state it explicitly.
function reviewScope(input) {
    return typeof input.review_scope === "undefined"
        ? (input.delta_review_count > 0 ? "delta" : "full") : input.review_scope;
}

function reviewRound(input) {
    return input.full_review_count + input.delta_review_count;
}

function validateReviewer(reviewer, errors) {
    if (typeof reviewer === "undefined") {
        return;
    }
    if (!isRecord(reviewer) || !["self", "external"].includes(reviewer.mode)) {
        errors.push(error("INVALID_REVIEWER", "reviewer must be {mode: \"self\"} or an external reviewer from review-session-job.mjs accept."));
        return;
    }
    if (reviewer.mode === "external") {
        if (!REVIEWER_LABEL_PATTERN.test(reviewerLabel(reviewer))) {
            errors.push(error("INVALID_REVIEWER", "Reviewer label must match the plan metadata contract."));
        }
        for (const field of ["attempt", "provider", "model"]) {
            requireString(reviewer[field], `reviewer.${field}`, errors, "INVALID_REVIEWER");
        }
    }
}

/**
 * Resolve the plan revision a decision covers.
 *
 * @param {JsonObject} input
 * @returns {{plan_id: string, revision: number, content_sha256: string}|null}
 */
function reviewedPlan(input) {
    if (isRecord(input.plan)) {
        return {plan_id: input.plan.plan_id.trim(), revision: input.plan.revision, content_sha256: input.plan.content_sha256};
    }
    if (reviewRound(input) > 1 && isRecord(input.delta_review)) {
        const delta = input.delta_review;
        return {plan_id: delta.plan_id.trim(), revision: delta.current_revision, content_sha256: delta.current_sha256};
    }
    return null;
}

function validatePlanReference(input, errors) {
    if (typeof input.plan === "undefined" || input.plan === null) {
        if (reviewRound(input) === 1) {
            errors.push(error("MISSING_PLAN_REFERENCE", "A full review decision requires plan with plan_id, revision and content_sha256 of the reviewed revision."));
        }
        return;
    }
    if (!isRecord(input.plan)) {
        errors.push(error("INVALID_PLAN_REFERENCE", "plan must be an object with plan_id, revision and content_sha256."));
        return;
    }
    requireString(input.plan.plan_id, "plan.plan_id", errors, "INVALID_PLAN_REFERENCE");
    validatePositiveInteger(input.plan.revision, "plan.revision", errors);
    validateHash(input.plan.content_sha256, "plan.content_sha256", errors);
    const delta = reviewRound(input) > 1 && isRecord(input.delta_review) ? input.delta_review : null;
    if (delta && (input.plan.plan_id !== delta.plan_id
        || input.plan.revision !== delta.current_revision
        || input.plan.content_sha256 !== delta.current_sha256)) {
        errors.push(error("PLAN_REFERENCE_CONFLICT", "plan must match plan_id, current_revision and current_sha256 of delta_review."));
    }
}

/**
 * @param {JsonObject} [input]
 * @returns {ValidationIssue[]}
 */
export function validateDeltaReviewInput(input = {}) {
    /** @type {ValidationIssue[]} */
    const errors = [];
    if (!isRecord(input)) {
        return [error("INVALID_DELTA_INPUT", "delta_review must be an object.")];
    }

    requireString(input.plan_id, "plan_id", errors, "INVALID_DELTA_PLAN_ID");
    validatePositiveInteger(input.base_revision, "base_revision", errors);
    validatePositiveInteger(input.current_revision, "current_revision", errors);
    if (Number.isInteger(input.base_revision) && Number.isInteger(input.current_revision)
        && input.current_revision <= input.base_revision) {
        errors.push(error("INVALID_DELTA_REVISIONS", "current_revision must be greater than base_revision."));
    }
    validateHash(input.base_sha256, "base_sha256", errors);
    validateHash(input.current_sha256, "current_sha256", errors);
    if (validHash(input.base_sha256) && validHash(input.current_sha256)
        && input.base_sha256 === input.current_sha256) {
        errors.push(error("UNCHANGED_DELTA_DOCUMENT", "A delta review requires different base and current document hashes."));
    }

    const changedSections = validateStringArray(input.changed_sections, "changed_sections", errors);
    const changedPackages = validateStringArray(input.changed_work_packages, "changed_work_packages", errors);
    validateStringArray(input.previous_finding_ids, "previous_finding_ids", errors, {findingIds: true});
    validateStringArray(input.allowed_direct_dependencies, "allowed_direct_dependencies", errors);
    if (changedSections.length === 0 && changedPackages.length === 0) {
        errors.push(error("EMPTY_DELTA_SCOPE", "A delta review requires at least one changed section or work package."));
    }
    return errors;
}

/**
 * @param {JsonObject} [input]
 * @returns {{ok: boolean, delta_review: JsonObject|null, errors: ValidationIssue[]}}
 */
export function buildDeltaReviewInput(input = {}) {
    const errors = validateDeltaReviewInput(input);
    if (errors.length > 0) {
        return {ok: false, delta_review: null, errors};
    }
    return {
        ok: true,
        delta_review: {
            plan_id: input.plan_id.trim(),
            base_revision: input.base_revision,
            current_revision: input.current_revision,
            base_sha256: input.base_sha256,
            current_sha256: input.current_sha256,
            changed_sections: [...input.changed_sections],
            changed_work_packages: [...input.changed_work_packages],
            previous_finding_ids: [...input.previous_finding_ids],
            allowed_direct_dependencies: [...input.allowed_direct_dependencies],
        },
        errors: [],
    };
}

export class ReviewCycleError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = "ReviewCycleError";
        this.code = code;
        this.details = details;
    }
}

/**
 * Build delta-review input from the plan file itself.
 *
 * The base is the last reviewed revision recorded by `store.mjs record-review`
 * (`review_base_revision`, `review_base_sha256`), so a repair saved in several
 * revisions is reviewed as one delta. Plan id, current revision and both
 * document hashes come from the plan, and the owner only supplies the semantic
 * fields. Missing history is a hard error: values are never inferred.
 * `base_sha256` and `current_sha256` in `input` are explicit overrides and are
 * reported as such in `sources`.
 *
 * @param {{repoRoot?: string, planPath: string, input?: JsonObject, fsOps?: typeof fs}} options
 * @returns {{ok: boolean, delta_review: JsonObject|null, errors: ValidationIssue[], sources: JsonObject}}
 */
export function buildDeltaReviewInputFromPlan({repoRoot = process.cwd(), planPath, input = {}, fsOps = fs} = {}) {
    const loaded = loadPlanFile({repoRoot, planPath, fsOps});
    const metadata = loaded.metadata;
    const revision = metadata.revision;
    const baseRevision = metadata.review_base_revision;
    if (!Number.isInteger(baseRevision) || baseRevision < 1) {
        throw new ReviewCycleError("DELTA_BASE_UNAVAILABLE", "The plan has no recorded review; run store.mjs record-review with the decision of the previous review before requesting a delta review.", {revision: revision ?? null});
    }
    if (!validHash(metadata.review_base_sha256)) {
        throw new ReviewCycleError("DELTA_BASE_HASH_MISSING", "The plan has no review_base_sha256 in its front matter; record the previous review through store.mjs record-review. Do not supply the hash by hand or review without it.", {revision, base_revision: baseRevision});
    }
    if (!Number.isInteger(revision) || revision <= baseRevision) {
        throw new ReviewCycleError("DELTA_NOTHING_TO_REVIEW", "The plan has not changed since the last recorded review.", {revision: revision ?? null, base_revision: baseRevision});
    }
    if (!isRecord(input)) {
        throw new ReviewCycleError("INVALID_INPUT", "delta-input --file expects an --input object with the semantic fields.");
    }
    const derived = {plan_id: metadata.plan_id, base_revision: baseRevision, current_revision: revision};
    for (const [field, value] of Object.entries(derived)) {
        if (typeof input[field] !== "undefined" && input[field] !== value) {
            throw new ReviewCycleError("DELTA_INPUT_CONFLICT", `${field} in the input contradicts the plan (${JSON.stringify(value)}); remove it and let the plan supply it.`, {field, input: input[field], plan: value});
        }
    }
    const currentSha256 = crypto.createHash("sha256").update(loaded.markdown).digest("hex");
    const sources = {
        base_sha256: typeof input.base_sha256 === "undefined" ? "plan" : "input-override",
        current_sha256: typeof input.current_sha256 === "undefined" ? "plan" : "input-override",
    };
    const result = buildDeltaReviewInput({
        ...input,
        ...derived,
        base_sha256: input.base_sha256 ?? metadata.review_base_sha256,
        current_sha256: input.current_sha256 ?? currentSha256,
    });
    return {...result, sources};
}

function validateFinding(finding, errors) {
    if (!isRecord(finding)) {
        errors.push(error("INVALID_FINDING", "Each finding must be an object."));
        return;
    }
    validateFindingId(finding.id, errors);
    if (!CLASSIFICATIONS.has(finding.classification)) {
        errors.push(error("INVALID_CLASSIFICATION", `Finding ${finding.id ?? "<unknown>"} has an unsupported classification.`, finding.id));
    }
    if (typeof finding.actionable !== "boolean") {
        errors.push(error("INVALID_ACTIONABLE_FLAG", `Finding ${finding.id ?? "<unknown>"} requires an explicit actionable boolean.`, finding.id));
    }
    if (!Number.isInteger(finding.repair_attempts) || finding.repair_attempts < 0) {
        errors.push(error("INVALID_REPAIR_ATTEMPTS", `Finding ${finding.id ?? "<unknown>"} requires a non-negative repair_attempts counter.`, finding.id));
    }

    if (finding.classification === "finding") {
        if (!SEVERITIES.has(finding.severity)) {
            errors.push(error("INVALID_SEVERITY", `Finding ${finding.id ?? "<unknown>"} requires BLOCKER, MAJOR, or MINOR severity.`, finding.id));
        }
        if (["BLOCKER", "MAJOR"].includes(finding.severity) && finding.actionable !== true && !hasDecisionReference(finding)) {
            errors.push(error("CONTRADICTORY_FINDING", `Finding ${finding.id} cannot make ${finding.severity} nonactionable without a user decision reference.`, finding.id));
        }
    } else if (typeof finding.severity !== "undefined" && finding.severity !== null) {
        errors.push(error("UNEXPECTED_SEVERITY", `Finding ${finding.id ?? "<unknown>"} must not assign severity to ${finding.classification}.`, finding.id));
    }

    if (finding.classification === "SUGGESTION" && finding.actionable === true) {
        errors.push(error("ACTIONABLE_SUGGESTION", `Suggestion ${finding.id} cannot be actionable.`, finding.id));
    }
    if (finding.classification === "QUESTION") {
        if (finding.actionable === true) {
            errors.push(error("ACTIONABLE_QUESTION", `Question ${finding.id} uses approval_affecting instead of actionable.`, finding.id));
        }
        if (typeof finding.approval_affecting !== "boolean") {
            errors.push(error("INVALID_APPROVAL_FLAG", `Question ${finding.id} requires approval_affecting boolean.`, finding.id));
        }
    }
    if (typeof finding.accepted_decision_ref !== "undefined") {
        requireString(finding.accepted_decision_ref, "accepted_decision_ref", errors, "INVALID_DECISION_REFERENCE", finding.id);
    }
    validateOptionalBoolean(finding.requires_user_decision, "requires_user_decision", finding.id, errors);
    validateOptionalBoolean(finding.requires_external_evidence, "requires_external_evidence", finding.id, errors);
    validateRecurrence(finding, errors);
}

function validatePreviousFinding(finding, errors) {
    if (!isRecord(finding)) {
        errors.push(error("INVALID_PREVIOUS_FINDING", "Each previous finding must be an object."));
        return;
    }
    validateFindingId(finding.id, errors);
    if (typeof finding.classification !== "undefined" && finding.classification !== "finding" && finding.classification !== "QUESTION") {
        errors.push(error("INVALID_PREVIOUS_CLASSIFICATION", `Previous finding ${finding.id ?? "<unknown>"} must be a finding or a QUESTION.`, finding.id));
        return;
    }
    if (!isPreviousQuestion(finding) && !SEVERITIES.has(finding.severity)) {
        errors.push(error("INVALID_PREVIOUS_SEVERITY", `Previous finding ${finding.id ?? "<unknown>"} requires a valid severity.`, finding.id));
    }
}

function validateResolution(resolution, errors) {
    if (!isRecord(resolution)) {
        errors.push(error("INVALID_PREVIOUS_RESOLUTION", "Each previous resolution must be an object."));
        return;
    }
    validateFindingId(resolution.id, errors);
    if (!RESOLUTION_STATUSES.has(resolution.status)) {
        errors.push(error("INVALID_RESOLUTION_STATUS", `Resolution ${resolution.id ?? "<unknown>"} has an unsupported status.`, resolution.id));
        return;
    }
    if (resolution.status === "current" && !SEVERITIES.has(resolution.current_severity)) {
        errors.push(error("MISSING_CURRENT_SEVERITY", `Current resolution ${resolution.id} requires current_severity.`, resolution.id));
    }
    if (resolution.status === "accepted") {
        requireString(resolution.decision_ref, "decision_ref", errors, "MISSING_DECISION_REFERENCE", resolution.id);
    }
}

function validateResolutionConsistency(resolution, findings, errors) {
    const linked = findings.filter((finding) => isRecord(finding)
        && (finding.id === resolution.id || finding.previous_id === resolution.id)
        && finding.recurrence?.same_failure_mode !== false);
    if (resolution.status === "current") {
        if (linked.length !== 1) {
            errors.push(error("CURRENT_FINDING_MISMATCH", `Current resolution ${resolution.id} must map to exactly one current finding.`, resolution.id));
            return;
        }
        if (linked[0].severity !== resolution.current_severity) {
            errors.push(error("CURRENT_SEVERITY_MISMATCH", `Resolution ${resolution.id} current_severity must match the current finding.`, resolution.id));
        }
    } else if (linked.some((finding) => isActionableFinding(finding))) {
        errors.push(error("RESOLVED_FINDING_STILL_ACTIONABLE", `Resolution ${resolution.id} conflicts with an actionable current finding.`, resolution.id));
    }
}

function validateQuestionResolution(resolution, previousFinding, errors) {
    if (!isPreviousQuestion(previousFinding)) {
        return;
    }
    if (resolution.status !== "accepted" || !QUESTION_DECISION_REF_PATTERN.test(String(resolution.decision_ref).trim())) {
        errors.push(error("INVALID_QUESTION_RESOLUTION", `Previous question ${resolution.id} can only be resolved as accepted with decision_ref Q<number>.`, resolution.id));
    }
}

function validateRecurrence(finding, errors) {
    const hasPreviousId = typeof finding.previous_id !== "undefined";
    const hasRecurrence = typeof finding.recurrence !== "undefined" && finding.recurrence !== null;
    if (hasPreviousId && !hasRecurrence) {
        errors.push(error("MISSING_RECURRENCE_ASSESSMENT", `Finding ${finding.id ?? "<unknown>"} with previous_id requires an explicit recurrence assessment.`, finding.id));
        return;
    }
    if (!hasRecurrence) {
        return;
    }
    if (!isRecord(finding.recurrence) || !validFindingId(finding.previous_id)) {
        errors.push(error("INVALID_RECURRENCE", `Finding ${finding.id ?? "<unknown>"} recurrence requires previous_id.`, finding.id));
        return;
    }
    if (typeof finding.recurrence.same_failure_mode !== "boolean"
        || typeof finding.recurrence.new_evidence !== "boolean") {
        errors.push(error("INCOMPLETE_RECURRENCE_ASSESSMENT", `Finding ${finding.id} recurrence requires same_failure_mode and new_evidence booleans.`, finding.id));
    }
    if (finding.recurrence.new_evidence === true) {
        requireString(finding.recurrence.evidence, "recurrence.evidence", errors, "MISSING_RECURRENCE_EVIDENCE", finding.id);
    }
}

function validateDeltaPreviousIds(delta, previousById, errors) {
    if (!isRecord(delta) || !Array.isArray(delta.previous_finding_ids)) {
        return;
    }
    const declared = new Set(delta.previous_finding_ids);
    for (const id of previousById.keys()) {
        if (!declared.has(id)) {
            errors.push(error("DELTA_MISSING_PREVIOUS_ID", `Delta input omits previous finding ${id}.`, id));
        }
    }
    for (const id of declared) {
        if (!previousById.has(id)) {
            errors.push(error("DELTA_UNKNOWN_PREVIOUS_ID", `Delta input references unknown previous finding ${id}.`, id));
        }
    }
}

function validateDeltaFindingProvenance(findings, previousById, delta, errors) {
    if (!isRecord(delta)) {
        return;
    }
    for (const finding of findings.filter(isActionableFinding)) {
        const linkedToPrevious = previousById.has(finding.id)
            || (validFindingId(finding.previous_id) && previousById.has(finding.previous_id));
        const differentFailureMode = finding.recurrence?.same_failure_mode === false;
        if (linkedToPrevious && !differentFailureMode) {
            continue;
        }
        const provenance = finding.provenance;
        if (!isRecord(provenance) || !PROVENANCE_KINDS.has(provenance.kind)) {
            errors.push(error("MISSING_FINDING_PROVENANCE", `New actionable finding ${finding.id} requires delta provenance.`, finding.id));
            continue;
        }
        requireString(provenance.target, "provenance.target", errors, "INVALID_FINDING_PROVENANCE", finding.id);
        requireString(provenance.evidence, "provenance.evidence", errors, "MISSING_PROVENANCE_EVIDENCE", finding.id);
        const scopes = provenance.kind === "changed_section"
            ? delta.changed_sections
            : provenance.kind === "changed_work_package"
                ? delta.changed_work_packages
                : delta.allowed_direct_dependencies;
        if (Array.isArray(scopes) && !scopes.includes(provenance.target)) {
            errors.push(error("PROVENANCE_OUTSIDE_DELTA", `Finding ${finding.id} provenance target is outside the declared delta scope.`, finding.id));
        }
    }
}

function validateUniqueRecords(records, label, validator, errors) {
    const ids = new Set();
    for (const record of records) {
        validator(record, errors);
        if (!isRecord(record) || !validFindingId(record.id)) {
            continue;
        }
        if (ids.has(record.id)) {
            errors.push(error("DUPLICATE_FINDING_ID", `Duplicate ${label} id: ${record.id}.`, record.id));
        }
        ids.add(record.id);
    }
}

function validateFindingId(id, errors) {
    if (!validFindingId(id)) {
        errors.push(error("INVALID_FINDING_ID", "Finding ids must match F<number>."));
    }
}

function validFindingId(id) {
    return typeof id === "string" && FINDING_ID_PATTERN.test(id);
}

function validateCounter(value, name, errors) {
    if (!Number.isInteger(value) || value < 0) {
        errors.push(error("INVALID_COUNTER", `${name} must be a non-negative integer.`));
    }
}

function validatePositiveInteger(value, name, errors) {
    if (!Number.isInteger(value) || value < 1) {
        errors.push(error("INVALID_DELTA_REVISION", `${name} must be a positive integer.`));
    }
}

function validateHash(value, name, errors) {
    if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
        errors.push(error("INVALID_DOCUMENT_HASH", `${name} must be a lowercase SHA-256 document hash.`));
    }
}

function validHash(value) {
    return typeof value === "string" && SHA256_PATTERN.test(value);
}

function validateArray(value, name, errors) {
    if (!Array.isArray(value)) {
        errors.push(error("INVALID_ARRAY", `${name} must be an array.`));
        return [];
    }
    return value;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {ValidationIssue[]} errors
 * @param {{findingIds?: boolean}} [options]
 * @returns {any[]}
 */
function validateStringArray(value, name, errors, options = {}) {
    const values = validateArray(value, name, errors);
    const seen = new Set();
    for (const item of values) {
        if (typeof item !== "string" || item.trim() === "" || (options.findingIds && !validFindingId(item))) {
            errors.push(error("INVALID_ARRAY_ITEM", `${name} must contain non-empty${options.findingIds ? " finding-id" : ""} strings.`));
            continue;
        }
        if (seen.has(item)) {
            errors.push(error("DUPLICATE_ARRAY_ITEM", `${name} contains duplicate value ${item}.`));
        }
        seen.add(item);
    }
    return values;
}

function validateOptionalBoolean(value, name, findingId, errors) {
    if (typeof value !== "undefined" && typeof value !== "boolean") {
        errors.push(error("INVALID_BOOLEAN", `${name} must be a boolean when provided.`, findingId));
    }
}

function requireString(value, name, errors, code, findingId = null) {
    if (typeof value !== "string" || value.trim() === "") {
        errors.push(error(code, `${name} must be a non-empty string.`, findingId));
    }
}

function hasDecisionReference(finding) {
    return typeof finding.accepted_decision_ref === "string" && finding.accepted_decision_ref.trim() !== "";
}

function isActionableFinding(finding) {
    return isRecord(finding)
        && finding.classification === "finding"
        && finding.actionable === true
        && !hasDecisionReference(finding);
}

function isApprovalAffectingQuestion(finding) {
    return isRecord(finding)
        && finding.classification === "QUESTION"
        && finding.approval_affecting === true;
}

function isPreviousQuestion(finding) {
    return isRecord(finding) && finding.classification === "QUESTION";
}

function isProgressResolution(resolution, previousFinding) {
    return resolution.status === "resolved"
        || (isPreviousQuestion(previousFinding) && resolution.status === "accepted")
        || (resolution.status === "current"
            && SEVERITY_RANK[resolution.current_severity] < SEVERITY_RANK[previousFinding?.severity]);
}

function isWorsenedResolution(resolution, previousFinding) {
    return resolution.status === "current"
        && SEVERITY_RANK[resolution.current_severity] > SEVERITY_RANK[previousFinding?.severity];
}

function isUnsupportedRecurrence(finding) {
    return finding.recurrence?.same_failure_mode === true
        && finding.recurrence?.new_evidence !== true;
}

/**
 * @param {string} action
 * @param {string} reason
 * @param {JsonObject[]} actionable
 * @param {ValidationIssue[]} [errors]
 */
function decision(action, reason, actionable, errors = []) {
    return {
        ok: errors.length === 0,
        action,
        reason,
        actionable_finding_ids: actionable.map((finding) => finding.id),
        errors,
    };
}

/** @returns {ValidationIssue} */
function error(code, message, findingId = null) {
    return typeof findingId === "string" ? {code, message, finding_id: findingId} : {code, message};
}

function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseArgs(argv) {
    const result = {_command: null, input: null, file: null, root: null, result: null, request: null, help: false};
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (token === "--help" || token === "-h") {
            result.help = true;
        } else if (!result._command && !token.startsWith("--")) {
            result._command = token;
        } else if (token === "--input") {
            result.input = argv[index + 1];
            index += 1;
        } else if (token === "--file") {
            result.file = argv[index + 1];
            index += 1;
        } else if (token === "--root") {
            result.root = argv[index + 1];
            index += 1;
        } else if (token === "--result") {
            result.result = argv[index + 1];
            index += 1;
        } else if (["--job", "--envelope", "--response", "--inspect", "--reconciliation"].includes(token)) {
            result[token.slice(2)] = argv[index + 1];
            index += 1;
        } else if (token === "--request") {
            result.request = argv[index + 1];
            index += 1;
        } else {
            throw new TypeError(`Unknown argument: ${token}`);
        }
    }
    return result;
}

function readJsonInput(filePath) {
    if (typeof filePath !== "string" || filePath === "") {
        throw new TypeError("--input <file|-> is required.");
    }
    const content = filePath === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(filePath), "utf8");
    return JSON.parse(content);
}

function usage() {
    return [
        "Usage:",
        "  review-cycle.mjs decide --input <file|->",
        "  review-cycle.mjs delta-input --input <file|->",
        "  review-cycle.mjs delta-input --file <plan> [--root <repo>] --input <file|->",
        "  review-cycle.mjs accept-session --job <job.json> --response <assigned-file> --inspect <file> --request <file>",
        "  review-cycle.mjs ingest --result <accept-result.json> --request <review-request.json> [--reconciliation <file>]",
        "",
        "decide, delta-input and ingest are stateless; accept-session records the session outcome.",
        "Semantic assessments are explicit JSON input.",
        "decide returns `plan` (plan_id, revision, content_sha256) from the input `plan` reference",
        "or from delta_review; store.mjs record-review accepts only such a bound decision.",
        "With --file, the base is the last review recorded in the plan (review_base_revision,",
        "review_base_sha256); the input supplies only changed_sections, changed_work_packages,",
        "previous_finding_ids and allowed_direct_dependencies. A missing review base is a hard error.",
        "base_sha256/current_sha256 in the input remain explicit overrides, reported in `sources`.",
        "ingest decides an ACCEPTED external review: verdict, findings and previous_resolutions come",
        "from the reviewer payload, everything else from the bound review request. Without `reviewer`",
        "in the input, decide records the review as self review.",
    ].join("\n");
}

function main(argv) {
    const args = parseArgs(argv);
    if (args.help) {
        process.stdout.write(`${usage()}\n`);
        return;
    }
    if (args._command === "accept-session") {
        for (const field of ["job", "inspect", "request"]) {
            if (typeof args[field] !== "string") { throw new TypeError(`accept-session requires --${field} <file>.`); }
        }
        if (!args.response && !args.envelope) { throw new TypeError("accept-session requires --response <assigned-file>."); }
        if (!args.response && JSON.parse(fs.readFileSync(args.job, "utf8")).response_mode === "file") {
            throw new TypeError("This job requires --response with the assigned file.");
        }
        const bytes = fs.readFileSync(path.resolve(args.request));
        const accepted = acceptPlanReview({jobPath: args.job,
            ...(args.response ? {responsePath: args.response} : {envelopeText: fs.readFileSync(args.envelope, "utf8")}),
            inspect: JSON.parse(fs.readFileSync(args.inspect, "utf8")),
            request: JSON.parse(bytes.toString("utf8")),
            requestSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        });
        process.stdout.write(`${JSON.stringify(accepted, null, 2)}\n`);
        return;
    }
    if (args._command === "ingest") {
        if (typeof args.result !== "string" || typeof args.request !== "string") {
            throw new TypeError("ingest requires --result <file> and --request <file>.");
        }
        const requestBytes = fs.readFileSync(path.resolve(args.request));
        const ingested = ingestExternalReview({
            result: JSON.parse(fs.readFileSync(path.resolve(args.result), "utf8")),
            reconciliation: args.reconciliation ? readJsonInput(args.reconciliation) : null,
            request: JSON.parse(requestBytes.toString("utf8")),
            requestSha256: crypto.createHash("sha256").update(requestBytes).digest("hex"),
        });
        process.stdout.write(`${JSON.stringify(ingested, null, 2)}\n`);
        return;
    }
    const input = readJsonInput(args.input);
    if (args._command !== "delta-input" && (args.file !== null || args.root !== null)) {
        throw new TypeError("--file and --root are only valid for delta-input.");
    }
    const result = args._command === "decide"
        ? decideReviewCycle(input)
        : args._command === "delta-input"
            ? args.file === null
                ? buildDeltaReviewInput(input)
                : buildDeltaReviewInputFromPlan({repoRoot: args.root ?? process.cwd(), planPath: args.file, input})
            : null;
    if (result === null) {
        throw new TypeError("Command must be decide, delta-input or ingest.");
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
    try {
        main(process.argv.slice(2));
    } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        process.stderr.write(`${JSON.stringify({error: caught?.code ?? "REVIEW_CYCLE_ERROR", message, details: caught?.details ?? {}})}\n`);
        process.exitCode = 2;
    }
}
