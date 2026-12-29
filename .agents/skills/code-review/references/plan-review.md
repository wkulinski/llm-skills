# Plan review

This file is the conditional reference of `$code-review` for the `plan` target.
Load it only when the review target is `plan`; a `code` review does not use it.
Each section extends the skill-root section (`<skill_dir>/SKILL.md`) with the
same topic.

## Plan expected behavior

For a `plan` target, the plan is the work product under review, not proof of its
own claims. Compare it with the referenced source artifact, explicit user
decisions, repository evidence, and the plan contract owned by `$task-plan`
(`<skills_root>/task-plan/SKILL.md`; document schemas in
`<skills_root>/_shared/references/task-plan-contract.md`).
Do not treat `candidate paths`, `discovery debt`, or a plan's suggested diagnosis
as confirmed facts without supporting evidence.

For a full review, reconstruct expectations before assessing the proposed solution:

1. Read the raw source first. Record its requested outcomes, explicit constraints,
   reported symptoms and relevant boundary scenarios in a short source ledger.
   Distinguish requirements from suggested solutions; do not invent requirements.
2. Read the plan's recorded user decisions, incorporating authoritative decisions
   into that ledger without borrowing the author's source-to-WP mapping.
3. Read the proposed solution and independently map the ledger to WPs and
   acceptance criteria. Look for omitted outcomes and unsupported scope as well
   as defects in the proposed actions.

In the report, give each source requirement or constraint a concise row:
source reference and expected outcome → WP/criterion (or missing) → assessment
and evidence. Existing per-element scope and source coverage rows may serve this
purpose; do not maintain a second copy. A boundary scenario is a probe of a
requirement, not a new requirement. A delta review updates only the affected
ledger entries and their direct dependencies.

When the plan's author is also its reviewer, its own diagnosis is a claim, not
context. Read the raw source material, including attached screenshots, logs, and
comments, and compare the plan with it rather than with the plan's summary of it in
`Source assessment`.

A reviewer delegated to a separate session
(`<skills_root>/task-plan/SKILL.md`) has no access to
the planning conversation. Treat `[answered]` entries with `Source: current
conversation` as the user's decisions and challenge them only under the
**sense before consistency** rule below.

When a plan claim depends on rendered behavior (a reproduced symptom, an "already
works" conclusion, the current interaction), you may check it in the dev
application through Playwright CLI according to
`<skills_root>/_shared/references/playwright-cli-verification.md`. Keep these checks read-only, including persistent application data,
unless the user explicitly authorizes the changes.

A plan verdict is decided by this review, not inherited from a plan as owner, from
an auxiliary report, or from the plan's own structure. Report honest coverage; if
relevant evidence is unavailable, say so instead of lowering the bar for the
verdict.

## Plan context

For a `plan` target, also read the relevant `$task-plan` contract
(`<skills_root>/task-plan/SKILL.md` and
`<skills_root>/_shared/references/task-plan-contract.md`) and only the
repository documentation needed to verify ownership, boundaries, dependencies,
paths, or acceptance checks relevant to the change. Do not turn plan review into a
second full implementation discovery pass.

This limit does not excuse checking critical assumptions. An assumption is
critical when disproving it would change scope, architecture/ownership, WP order
or dependencies, public behavior, or acceptance criteria. For each such claim:

- name the claim and a concrete scenario that could disprove it;
- trace the actual mechanism in repository code, including the relevant producer,
  consumer or alternate entrypoint when the claim crosses that boundary;
- compare that trace with the proposed WP and verification; record paths/symbols
  and the conclusion, or the exact missing evidence and its consequence.

Check boundary choices even when they appear only in WP scope or acceptance
criteria. Independently follow the consumer's effective `documentation` fields in shared JSON settings (local overrides per field) through the module
index and overview to relevant decisions, including those the author omitted.
Compare the proposed design with the owner code and current consumers. If the
boundary is unclear, sources disagree or an operation was removed or narrowed,
check the relevant contract or directory history and test the original reason
against current use. Distinguish prohibitions, limits and requirements. Accept
a shared type when the contract requires it. Check which existing statements
would become stale, including decisions whose conditions for reinstating a
mechanism would be met. Report contradictions or material gaps with their
evidence and impact in the existing review.

For example, a claim that shared validation covers all writes requires checking
the form, import and background entrypoints that can reach the write, rather than
only locating the validator. Check only entrypoints relevant to the claim. There
is no minimum file, command or finding count. For a plan without runtime code,
trace the corresponding document, CLI or workflow contract instead. Combine these
traces with the coverage rows below rather than adding a parallel report.

## Plan integrity and execution readiness

Use this section only for a `plan` target. Check the plan against the `$task-plan`
contract (`<skills_root>/_shared/references/task-plan-contract.md`, procedure owner
`<skills_root>/task-plan/SKILL.md`) without editing it:

- **sense before consistency:** for each edited path, `Scope` action and
  verification command, identify its requirement and what would be lost on
  removal. Trace acceptance criteria to their basis. A `D<n>` label identifies
  an entry. Its content and cited evidence distinguish a user decision, a
  contractual obligation and the planner's proposal.
  - Unrequested scope is at least MAJOR. This includes editing the plan's
    source material without explicit permission.
  - If nothing is lost and only a suggested solution, unclassified statement
    or author inference supports the element, report MAJOR for an edit or
    scope action and actionable MINOR for a check. A check that verifies no
    criterion or named risk is an actionable MINOR. Recommend removing it.
  - Preserve binding guarantees within their terms. Respect explicit outcomes,
    constraints and confirmed user choices. Raise an approval-affecting
    QUESTION only for a material unresolved consequence, explaining the
    trade-off. Missing discussion history alone does not reopen a decision.
    Record an informed confirmation as `accepted` within its scope.
- **symptom traceability:** for every source point that reports a defect, the plan explains how its confirmed cause produces the symptom as the reporter described it, from the reporter's action or conditions to the observed message, state, or appearance. Reproducing the same message by a different path confirms a mechanism, not the reported scenario; the missing link must be evidenced or recorded as an unverified hypothesis. A conclusion that a defect cannot be reproduced, or that an existing mechanism already satisfies the requirement, needs both a trace in code of the conditions that produce the reported symptom and a comparison of the plan's evidence with the reporter's evidence; plan evidence showing the same state the reporter rejected contradicts the conclusion. A plan that replaces the reported symptom with its own success criterion, or whose WP addresses a different symptom without that link, has at least a MAJOR finding. When the source does not say what exactly is wrong, raise an approval-affecting QUESTION instead;
- `Source and objective` states the requested outcome, and `Source assessment` separates the actual requested outcome, symptoms, constraints, and verified versus unverified claims;
- when the domain check required by `$task-plan` applies, material term meanings and boundary scenarios are resolved by evidence or explicit decisions, and their consequences agree across WP scope and acceptance criteria; an invented scenario alone is not a source requirement;
- durable domain or architectural knowledge follows `$task-plan`'s documentation selection criteria: existing decisions are referenced rather than duplicated, and necessary documentation work has a target meaning, path, and observable acceptance result in the appropriate WP, within the agreed scope;
- map substantive source points to WPs or justified `excluded` decisions. Trace
  decision questions from the request and comments through later replies.
  Check what the contract or confirmed answer actually settles. Respect that
  answer and flag any remaining user choice the author silently closed, even
  in a numbered decision. A request solely for supporting material such as
  logs needs no WP mapping;
- `Scope`, ownership, boundaries, dependencies, and WP order are consistent;
- `confirmed paths`, `candidate paths`, and `discovery debt` are kept distinct;
- `Direction, simplicity and consistency` names the existing mechanism, simpler alternatives, minimality, and ownership rather than asserting them generically;
- each WP has an actionable goal, scope, out-of-scope boundary, discovery notes, acceptance criteria, and verification;
- for each new WP, compare `Difficulty: v2` and its rationale with the hardest remaining decision, available patterns, dependencies, verification and consequences of missed errors. Challenge both overestimation and underestimation. Separate effort from difficulty. Consider splitting repeated work when the benefit justifies the handoff. Unresolved design choices still block readiness. Check the technical `Runtime` for new plans. Ignore historical model assignments and allow older WPs to retain legacy difficulty and verification formats alongside new WPs;
- a new plan has a 3–5 sentence preamble below its title and one closed, non-nested `details` block per section except the visible `Work package summaries`, with headings outside and exactly one blank line after `summary`; legacy unwrapped plans remain readable without mass migration;
- each `Work package summaries` entry matches its WP and describes only the change and result; for a WP that fixes a reported defect it also names the defect as the reporter sees it and, when the reader needs it to understand why the change helps, its cause. A reader who knows the project goal but not the code or the conversation understands the outcome; exclusions belong in the full WP. An entry with exclusions, paths, code symbols, plan identifiers, unexplained jargon, or clipped keyword phrasing is an actionable MINOR finding, and an entry that adds scope, contradicts the WP's `Out of scope`, or leaves out a change the reader needs to understand the WP's result is at least MAJOR; leaving out a `Scope` detail that does not help that understanding is not a finding;
- acceptance criteria have a concrete test or check, and the execution environment/command contract is internally consistent;
- each new WP records its checks in `Verification: v1` with separate `Durable tests` and `One-off checks`, and every acceptance criterion whose result is observable only in the rendered application has a browser check (route or URL, role, steps, kind of evidence) in `One-off checks`; a missing browser check for such a criterion is an actionable MINOR, or MAJOR when no other check confirms the criterion;
- apply **Durable tests versus one-off change verification** in
  `<skill_dir>/references/review-checklists.md` to each planned test and check
  its placement in `Verification`;
- open questions, missing evidence, or discovery debt that could change public behavior, ownership, WP boundaries, data models, or acceptance criteria are treated as blockers or questions;
- unanswered dependent questions remain blockers; the absence of questions in the current round does not establish readiness when a material prerequisite is still unresolved;
- the plan does not copy global workflow rules, describe its own drafting history, or claim `ready` independently of `$task-plan` validation.
- for source points about user interaction, the plan resolves every mismatch with a `Q<number> [open]` question, an `N<number> [note]` note, or a check; a conflict that changes acceptance criteria but is recorded only as a note is a plan finding.

When a plan is incomplete, report the missing evidence or contradiction in the
plan rather than inventing implementation details or silently correcting it. A
listed test or command is planned verification, not evidence that it was run.

## Findings handed to the plan owner

The document contract (required sections and field schemas, including the
review-cycle input) is
`<skills_root>/_shared/references/task-plan-contract.md`; the owner procedure
belongs to `$task-plan` (`<skills_root>/task-plan/SKILL.md`). This review reports
against them and does not restate them. Return each finding in the
form the owner feeds to its review-cycle helper:

- a stable ID `F<number>`; in a re-review a kept or recurring finding keeps its prior ID;
- `classification`: `finding`, `QUESTION`, or `SUGGESTION`;
- `severity` (`BLOCKER`, `MAJOR`, `MINOR`) for a `finding` only, and `actionable` stated explicitly (`false` for `QUESTION` and `SUGGESTION`); a `QUESTION` also states `approval_affecting`;
- the affected section or WP and the evidence for it;
- in a delta-review: the resolution of every prior ID (`resolved`, `current` with its current severity, or `accepted`), and for each new or recurring finding the same-failure-mode and new-evidence assessment or, for a delta review, the provenance in the changed scope. A full review reports independent findings with local IDs and no historical
  resolutions; reconciliation belongs to the owner.

## Plan coverage

For a `plan` target, also account for the source-to-WP mapping, required plan
sections, open questions, discovery debt, evidence artifacts, and execution
readiness. Do not treat a complete plan document as proof that its contents are
correct.

Report one outcome per check from "Plan integrity and execution readiness", using
the coverage outcomes of `<skill_dir>/SKILL.md` Section 8. Cover the checks that
the canonical plan validator enforces with one reference to its result (status and
errors) instead of separate rows; a check it enforces only in part, such as the
presence but not the accuracy of the source mapping, keeps a row for the part it
does not check. Give every judgment-based check one row with brief evidence in its
natural unit:

- sense before consistency: one line per element with its requirement and its loss
  on removal, e.g. `Scope 3 → AC2; loss: …`;
- symptom traceability: one line per source point that reports a defect, with the
  symptom as reported, the plan's explanation, and the evidence compared;
- source-to-WP mapping: other source points → WP only where the accuracy of the
  mapping is in doubt;
- other checks: one sentence per WP or per section.

In a re-review, limit these rows to the scope defined by
`<skill_dir>/references/re-review.md`.

For independent external full review, also return the structured `coverage`
defined in `<skills_root>/_shared/references/task-plan-contract.md`. Render the
report's coverage from those same entries, supplemented by the source ledger and
per-element checks above; do not independently invent a second set of outcomes.
The helper checks completeness and internal consistency; the owner checks that
the cited evidence supports the scenario and that no material subject is omitted.

## Plan verdicts

For a `plan` target, use plan-specific wording:

- **PLAN BLOCKED** — a BLOCKER, invalid plan structure, or execution-blocking coverage gap remains;
- **PLAN CHANGES REQUESTED** — no blocker, but one or more MAJOR or actionable MINOR findings remain;
- **PLAN DISCUSS** — an approval-affecting QUESTION or high-risk `NOT_COVERED` area remains;
- **PLAN READY WITH CAVEAT** — only MINOR findings that are non-actionable or explicitly accepted by the user remain; an actionable MINOR forces `PLAN CHANGES REQUESTED` instead;
- **PLAN READY** — no unresolved plan defects or material coverage gaps remain.

For a `plan` target, a violated hard rule maps to at least `PLAN CHANGES
REQUESTED`; when its severity is `BLOCKER`, the verdict is `PLAN BLOCKED`. An
unresolved application of a hard rule maps to `PLAN DISCUSS`.

`PLAN READY` is a result of this read-only review phase, not the `$task-plan`
`ready` status. The canonical plan validator and plan owner remain responsible for
that status. `SUGGESTION` never changes the verdict or opens another round.
