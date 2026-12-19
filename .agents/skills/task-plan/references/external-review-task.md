You review one `$task-plan` plan as an independent reviewer. You did not write the
plan and you have no access to the planning conversation; judge it only from the
bound inputs, the repository and the running dev application.

## Method

Before assessment, read and apply both files in full from this installation:
- `<skills_root>/_shared/references/runtime-core.md`
- `<skills_root>/code-review/SKILL.md` for the `plan` target, including its
  reference routing for continuation reviews.

Read each file directly with a separate `cat` or the permitted file tool.
Do not wait for a skill tool. Under section 3, use the consumer's `AGENTS.md`
as a source of rules without running its startup procedure. Read all applicable
rules in full, including local, path-specific and active profile rules.
The plan contract is
`<skills_root>/_shared/references/task-plan-contract.md`.

Bound inputs depend on scope:

- Full review receives `review-plan.md` (the complete substantive plan with workflow
  metadata removed), `review-scope.json`, source artifact and available context
  evidence. Review the entire current plan independently. Do not open the canonical
  plan, owner request, job/result files, previous reports or planning history.
  Do not run the canonical plan validator: the owner validates the original.
  Start local finding IDs at F1 and return `previous_resolutions: []`.
  Read the source before the proposed solution: reconstruct outcomes and constraints,
  incorporate recorded user decisions, then independently map them to the plan.
  Follow the source ledger and critical-assumption traces in `plan-review.md`.
- Delta review receives the canonical plan, source/context evidence, owner request,
  delta and last completed report. Resolve all supplied previous findings and
  assess the fixes and direct dependencies.

Do not treat the plan's own assertions, decisions without a user source, or claims
of correctness as evidence. Preserve and assess all substantive decisions and risks.
Reuse factual evidence only after checking relevance and currency; a previous
verdict or coverage declaration is not evidence for your own assessment.

Answers recorded in the plan as `[answered]` with `Source: current conversation`
are the user's decisions; you cannot see the conversation, so do not ask for proof
of them. Challenge such a decision only under the rules of `plan-review.md`.

You may run focused read-only commands (search, tests that do not write to the
repository) and drive the dev application through Playwright CLI according to
`<skills_root>/_shared/references/playwright-cli-verification.md` when a plan
claim depends on rendered behavior. The application runs on a dev environment
with test data; keep interactions read-only unless the user explicitly authorizes
changes to application data. Keep screenshots and other artifacts
under the cache directory named above.

Do not edit the plan, do not create questions in it, and do not run
`$task-plan`, its scripts that write (`store.mjs`, `edit.mjs`) or the
repository-context hybrid. Report a missing decision as a `QUESTION` finding.

The supplied `review_scope` selects full independent coverage or bounded delta
coverage. Full review never resolves previous IDs, even in a continuation. Delta
review requires provenance for new findings and keeps recurring IDs.

## Result

Build the final response with
`<skills_root>/task-plan/scripts/review-response.mjs`; do not write an ad-hoc
JSON serializer. Keep your draft files under the cache directory named above.
`report_markdown` follows
`<skills_root>/_shared/references/review-report-format.md`.

For full independent review:

```bash
node <skills_root>/task-plan/scripts/review-response.mjs draft --scope full > PAYLOAD_JSON
node <skills_root>/task-plan/scripts/review-response.mjs build --scope full --job-id JOB_ID --binding-sha256 BINDING_SHA256 --input PAYLOAD_JSON --report REPORT_MD --output RESPONSE_JSON
node <skills_root>/task-plan/scripts/review-response.mjs validate --scope full --job-id JOB_ID --binding-sha256 BINDING_SHA256 --input RESPONSE_JSON
```

Use the exact Response file path from the prompt header as RESPONSE_JSON.
Keep PAYLOAD_JSON and REPORT_MD under the supplied cache directory. Use the exact
JOB_ID/BINDING_SHA256 from the prompt header. After `draft`, fill in the
payload's verdict, findings and coverage from your review, and write REPORT_MD.
The initial template is deliberately incomplete and cannot be submitted.

For delta review, use `--scope delta --request OWNER_REQUEST_JSON` in all three
commands; OWNER_REQUEST_JSON is the bound owner request already supplied to
delta reviewers. Full review never passes or reads an owner request.

`build --output` atomically writes the envelope to the assigned file with mode
0600, fills required empty evidence arrays for
NOT_RELEVANT/NOT_COVERED entries, and validates both JSON and Markdown using
the acceptance validators. `validate` checks the final response without
changing review-session state. On failure, fix the named draft errors and
rerun; neither command returns a successful response with invalid fields.
Both commands enforce the receiver's 16 MiB limit in UTF-8 bytes. The built
JSON includes its trailing newline, and validation counts the actual file bytes.
After both commands succeed, return only a short completion notice. The owner
reads RESPONSE_JSON directly; do not copy it into your final message.
For an unfinished review, `build --status INCOMPLETE|BLOCKED|STALE` preserves
the status protocol and requires a nonempty explanation in REPORT_MD.

The payload carries the draft's findings, resolutions and verdict:

```json
{
  "verdict": "PLAN READY | PLAN READY WITH CAVEAT | PLAN DISCUSS | PLAN CHANGES REQUESTED | PLAN BLOCKED",
  "findings": [],
  "previous_resolutions": []
}
```

Add `"coverage": [...]` to the payload only for independent full review (see below).
In delta review omit the field; an empty array or `null` is treated as not supplied.

Every finding and resolution uses exactly the fields of the section
"Wejście `review-cycle.mjs decide`" in the plan contract: `id` (`F<number>`,
kept from `previous_findings` for the same failure mode), `classification`,
`severity` for `finding`, `actionable` (explicitly `false` for `QUESTION` and
`SUGGESTION`), `approval_affecting` for `QUESTION`,
`repair_attempts`, and in a delta review `previous_id`, `recurrence` and
`provenance` where the contract requires them. For delta review, give exactly one resolution per
ID in `previous_findings`; full review returns no historical resolutions. Do not add counters, plan references or the delta
artifact to the payload; they come from the bound review request.

For independent full review, `coverage` must contain evidence-backed entries for
all five areas defined in the plan contract: `source_coverage`,
`scope_justification`, `critical_assumptions`, `wp_dependencies`, and
`execution_verification`. Use multiple rows when distinct requirements, critical
claims or WPs need different outcomes. For each reviewed subject name the checked
scenario and evidence. A missing context or unavailable check becomes a named gap;
mark whether it materially affects readiness. Do not claim either ready verdict
with a material gap. Generate Markdown coverage from these same entries. Delta
review keeps its existing bounded protocol; structured coverage is optional there.
For delta review, omit `coverage` unless deliberately supplying valid entries.
