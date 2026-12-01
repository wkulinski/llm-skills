#!/usr/bin/env node

import fs from "node:fs";
import {isMainModule} from "../../_shared/scripts/is-main-module.mjs";
import {MAX_RESPONSE_BYTES, parseEnvelope} from "../../_shared/scripts/review-session-job.mjs";
import {PLAN_REVIEW_AREAS} from "./review-coverage.mjs";
import {validatePlanReviewerPayload, validatePlanReportMarkdown} from "./review-cycle.mjs";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const issue = (code, message) => ({code, message});

export function draftPlanReviewPayload({scope, request = {}}) {
    return {
        verdict: null,
        findings: [],
        previous_resolutions: scope === "delta"
            ? (request.previous_findings ?? []).map(finding => ({id: finding.id, status: null})) : [],
        ...(scope === "full" ? {coverage: PLAN_REVIEW_AREAS.map(area => ({
            area, subject: "", outcome: "NOT_COVERED", evidence: [], gap: "", material: true,
        }))} : {}),
    };
}

/** Use the acceptance validators without accepting a job or exposing full-review history. */
export function validatePlanReviewResponse(response, context) {
    return validateResponseText(`${JSON.stringify(response)}\n`, context);
}

function validateResponseText(text, {jobId, bindingSha256, scope, request = {}}) {
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
        return {ok: false, errors: [issue("RESPONSE_TOO_LARGE", "The final response must not exceed 16 MiB, including its trailing newline.")]};
    }
    const parsed = parseEnvelope(text, {strict: true});
    if (!parsed.ok) {
        return {ok: false, errors: parsed.errors.map(message => issue("INVALID_ENVELOPE", message))};
    }
    const response = parsed.envelope;
    const errors = [];
    if (!UUID.test(jobId ?? "") || response.job_id !== jobId) {
        errors.push(issue("JOB_MISMATCH", "Response job_id must match the supplied job UUID."));
    }
    if (!SHA256.test(bindingSha256 ?? "") || response.binding_sha256 !== bindingSha256) {
        errors.push(issue("BINDING_MISMATCH", "Response binding_sha256 must match the supplied SHA-256."));
    }
    if (!["full", "delta"].includes(scope)) {
        errors.push(issue("INVALID_REVIEW_SCOPE", "scope must be full or delta."));
    }
    if (response.status !== "COMPLETE") {
        return {ok: errors.length === 0, errors};
    }
    errors.push(...validatePlanReviewerPayload(response.payload, {
        scope, previousFindings: request.previous_findings, deltaReview: request.delta_review,
    }));
    if (errors.length === 0) {
        const previousIds = scope === "full" ? [] : (request.previous_findings ?? []).map(finding => finding.id);
        errors.push(...validatePlanReportMarkdown(response, previousIds).errors);
    }
    return {ok: errors.length === 0, errors};
}

/** Construct the envelope and required empty evidence arrays; never invent review judgments. */
export function buildPlanReviewResponse({payload, reportMarkdown, status = "COMPLETE"}, context) {
    const coverage = Array.isArray(payload?.coverage) ? payload.coverage.map(row => {
        if (["NOT_RELEVANT", "NOT_COVERED"].includes(row?.outcome) && !Object.hasOwn(row, "evidence")) {
            return {...row, evidence: []};
        }
        return row;
    }) : payload?.coverage;
    const response = {
        version: 1,
        job_id: context.jobId,
        binding_sha256: context.bindingSha256,
        status,
        report_markdown: reportMarkdown,
        payload: Array.isArray(coverage) ? {...payload, coverage} : payload,
    };
    const validation = validatePlanReviewResponse(response, context);
    return {...validation, ...(validation.ok ? {response} : {})};
}

function parseArgs(argv) {
    const [command, ...args] = argv;
    if (!["draft", "build", "validate"].includes(command)) {
        throw new Error("Expected draft, build or validate. Use --help for usage.");
    }
    const values = {};
    const allowed = new Set(["scope", "job-id", "binding-sha256", "request", "input", "report", "status", "output"]);
    for (let index = 0; index < args.length; index += 2) {
        const key = args[index].replace(/^--/, "");
        if (!args[index].startsWith("--") || !allowed.has(key) || !args[index + 1] || Object.hasOwn(values, key)) {
            throw new Error(`Unknown, duplicate or incomplete option: ${args[index]}`);
        }
        values[key] = args[index + 1];
    }
    if (!["full", "delta"].includes(values.scope)) {
        throw new Error("--scope full|delta is required.");
    }
    if (values.output && command !== "build") { throw new Error("--output is only valid for build."); }
    if (values.scope === "full" && values.request) {
        throw new Error("Full independent review must not read an owner request; omit --request.");
    }
    if (values.scope === "delta" && !values.request) {
        throw new Error("Delta review requires --request <bound-owner-request.json>.");
    }
    if (command !== "draft" && (!UUID.test(values["job-id"] ?? "") || !SHA256.test(values["binding-sha256"] ?? ""))) {
        throw new Error("--job-id <UUID> and --binding-sha256 <SHA-256> from the prompt are required.");
    }
    if ((command !== "draft" && !values.input) || (command === "build" && !values.report)) {
        throw new Error("build requires --input <payload.json> and --report <report.md>; validate requires --input <response.json>.");
    }
    return {command, values};
}

const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));

function main(argv) {
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
        process.stdout.write(`Usage:
  review-response.mjs draft --scope full|delta [--request <bound-request.json>]
  review-response.mjs build --scope full|delta [--request <bound-request.json>] --job-id <UUID> --binding-sha256 <SHA-256> --input <payload.json> --report <report.md> [--output <assigned-response.json>] [--status COMPLETE|INCOMPLETE|BLOCKED|STALE]
  review-response.mjs validate --scope full|delta [--request <bound-request.json>] --job-id <UUID> --binding-sha256 <SHA-256> --input <response.json>

draft emits an incomplete payload template. Fill its judgments and coverage.
build --output atomically writes a validated response to the assigned file (0600).
Without --output, build emits validated JSON on stdout. Errors go to stderr (exit 1).
validate checks the final bytes and the shared 16 MiB limit, including whitespace.
Full review never reads an owner request. Delta review requires the bound request.
Use the job UUID and binding hash from the review prompt, not invented metadata.
`);
        return;
    }
    const {command, values} = parseArgs(argv);
    const request = values.request ? readJson(values.request) : {};
    if (values.scope === "delta" && (request.review_scope ?? (request.delta_review_count > 0 ? "delta" : "full")) !== "delta") {
        throw new Error("--request must describe the bound delta review.");
    }
    const context = {scope: values.scope, jobId: values["job-id"], bindingSha256: values["binding-sha256"], request};
    if (command === "draft") {
        process.stdout.write(`${JSON.stringify(draftPlanReviewPayload(context), null, 2)}\n`);
        return;
    }
    const result = command === "build" ? buildPlanReviewResponse({
        payload: readJson(values.input), reportMarkdown: fs.readFileSync(values.report, "utf8"), status: values.status,
    }, context) : validateResponseText(fs.readFileSync(values.input), context);
    if (!result.ok) {
        process.stderr.write(`${JSON.stringify({ok: false, errors: result.errors}, null, 2)}\n`);
        process.exitCode = 1;
        return;
    }
    // Keep stdout responses usable by callers of the earlier final-message protocol.
    const output = command === "build" ? JSON.stringify(result.response) : JSON.stringify(result, null, 2);
    if (values.output) {
        const temporary = `${values.output}.tmp-${process.pid}`;
        try {
            fs.writeFileSync(temporary, `${output}\n`, {mode: 0o600, flag: "wx"});
            fs.renameSync(temporary, values.output);
        } finally {
            if (fs.existsSync(temporary)) { fs.unlinkSync(temporary); }
        }
        process.stdout.write(`${JSON.stringify({ok: true, output: values.output})}\n`);
        return;
    }
    process.stdout.write(`${output}\n`);
}

if (isMainModule(import.meta.url)) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${JSON.stringify({ok: false, errors: [issue("REVIEW_RESPONSE_ERROR", error.message)]})}\n`);
        process.exitCode = 1;
    }
}
