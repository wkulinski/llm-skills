import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {it} from "vitest";

import {persistSource, normalizeUserInput} from "../../../.agents/skills/task-plan/scripts/source.mjs";
import {completeWorkPackage, recordReview, savePlan, StoreError} from "../../../.agents/skills/task-plan/scripts/store.mjs";
import {parsePlanDocument} from "../../../.agents/skills/task-plan/scripts/validate.mjs";
import {assessPublication, bindPublication, checkAssessment, loadPublication, selectCommitPublication} from "../../../.agents/skills/task-plan/scripts/publish.mjs";
import {
    completeExecutionWorkPackage,
    loadExecutionPlan,
    PlanExecuteError,
    resolvePlanPath,
    selectNextWorkPackage,
    writeLastPlanPointer,
} from "../../../.agents/skills/plan-execute/scripts/execute.mjs";

const NOW = "2026-08-26T12:00:00.000Z";
const EXECUTE_SCRIPT = fileURLToPath(new URL("../../../.agents/skills/plan-execute/scripts/execute.mjs", import.meta.url));
it("publication assessment follows final completion bytes without changing the pointer or execution gates", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [{id: "WP1", title: "First"}]);
    writeLastPlanPointer({repoRoot: root, planPath});
    const options = {repoRoot: root, planPath: path.relative(root, planPath)};
    const pointer = path.join(root, "var/agent/plan-execute/last-plan.txt");
    const pointerBefore = fs.readFileSync(pointer);
    bindPublication({...options, issueUrl: "https://github.com/owner/repo/issues/456"});
    const input = {confirm_current_inputs: true, sources: [], summaries: [], replacements: [], materials: []};
    assessPublication({...options, input});
    completeExecutionWorkPackage({repoRoot: root, planPath, wpId: "WP1", evidence: "Focused check passed"});
    let loaded = loadPublication(options);
    assert.equal(checkAssessment(loaded.context, loaded.record).current, false);
    assessPublication({...options, input});
    loaded = loadPublication(options);
    assert.equal(checkAssessment(loaded.context, loaded.record).current, true);
    assert.deepEqual(selectNextWorkPackage(loadExecutionPlan({repoRoot: root, planPath})), {action: "complete", selected: null});
    assert.equal(selectCommitPublication({repoRoot: root}).planPath, options.planPath);
    assert.deepEqual(fs.readFileSync(pointer), pointerBefore);
    const snapshot = path.join(root, "docs/plans/issue-456/plan.md");
    fs.mkdirSync(path.dirname(snapshot), {recursive: true});
    fs.copyFileSync(planPath, snapshot);
    assert.throws(() => loadExecutionPlan({repoRoot: root, planPath: snapshot}), {code: "NON_CANONICAL_PLAN_PATH"});
});

function updateToken(saved) {
    return {
        expected_revision: saved.revision,
        base_sha256: saved.content_sha256,
    };
}

function temporaryRepository() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-execute-"));
    fs.mkdirSync(path.join(root, ".git"));
    return root;
}

function makePlan(root, packages, identity = `user-input:plan-execute-${packages.length}`, extras = {}) {
    const source = normalizeUserInput({identity, title: "Plan execute test", body: "Execute the requested plan."}, {fetched_at: NOW});
    persistSource(source, {repoRoot: root});
    const drafted = savePlan({
        repo_root: root,
        source_identity: source.identity,
        markdown_body: planBody(packages, extras),
    }, {now: NOW, verbose: true});
    const planPath = path.join(root, drafted.paths.draft_path);
    const saved = recordReview({
        repoRoot: root,
        planPath,
        decision: {
            ok: true,
            action: "finish-ready",
            reason: "plan-ready",
            plan: {plan_id: drafted.plan_id, revision: drafted.revision, content_sha256: drafted.content_sha256},
        },
    }, {verbose: true});
    return {saved, planPath};
}

function planBody(packages, extras = {}) {
    const packageSections = packages.map((item) => `### ${item.id} — ${item.title}

- Source: ${item.id} requirement
- Goal: Execute ${item.title}.
- Scope: Update the planned behavior.
- Out of scope: Unrelated changes.
- Confirmed paths: .agents/skills/plan-execute/SKILL.md
- Candidate paths: none
- Discovery required: none
- Estimated size: ${item.size ?? "medium"}
- Acceptance criteria: ${item.title} is complete and verified.
- Difficulty: v2
  - Level: moderate
  - Rationale: Adapt the existing flow
    and check its result.
- Verification: v1
  - Durable tests: none
  - One-off checks: Run the focused check for ${item.id}.
`).join("\n");
    const sourceCoverage = packages.map((item) => `- ${item.id} requirement: ${item.id}`).join("\n");
    const execution = packages.map((item) => `- [ ] ${item.id}`).join("\n");
    const summaries = packages.map((item) => `- ${item.id} — ${item.title}: Delivers this package in the existing plan flow and leaves unrelated changes out.`).join("\n");
    return `# Plan execute test

## Execution

${execution}

## Work package summaries

${summaries}

## Source and objective

Execute the requested plan without a parallel state store.

## Source assessment

- Requested outcome: The planned work is executed and resumed safely.
- Observed symptoms: Execution has not started.
- Explicit constraints: Keep Markdown as the state source.
- Suggested diagnosis or solution: Execute work packages in document order.
- Claims verified in evidence: Task-plan owns the plan format.
- Claims corrected or still unverified: Implementation details remain scoped to each WP.

## Scope

Only the plan execution flow is in scope.

## Direction, simplicity and consistency

- Existing mechanism reused: Task-plan Markdown and store are reused.
- Simpler alternative considered: Binary completion replaces intermediate statuses.
- Why the selected approach is minimal: Only completed work is persisted.
- Duplicate or parallel responsibilities: Plan-execute does not write Markdown itself.
- Cross-WP consistency and ownership: Work packages run in document order.

## Source coverage

${sourceCoverage}

## Work packages

${packageSections}${extras.afterPackages ?? ""}
## Order

Work packages run in document order.

## Decisions and open questions

${extras.decisions ?? "No open questions."}

## Risks and discovery debt

${extras.risks ?? "No known discovery debt."}

## Acceptance and verification

Run the focused plan-execute tests.

## Execution environment

- Runtime: Node.js with Git.
`;
}

it("resolves an explicit plan and continues through a path-only pointer", () => {
    const root = temporaryRepository();
    const {saved, planPath} = makePlan(root, [{id: "WP1", title: "First"}], "user-input:pointer");

    const explicit = resolvePlanPath({repoRoot: root, explicitPath: saved.paths.draft_path});
    assert.equal(explicit.source, "explicit");
    const pointer = writeLastPlanPointer({planPath, repoRoot: root});
    assert.equal(pointer.value, saved.paths.draft_path);
    assert.equal(pointer.path, path.join(root, "var/agent/plan-execute/last-plan.txt"));
    assert.equal(fs.readFileSync(pointer.path, "utf8"), `docs/plans/${path.basename(planPath)}\n`);

    const continued = resolvePlanPath({repoRoot: root});
    assert.equal(continued.source, "last-plan");
    assert.equal(continued.relative, saved.paths.draft_path);
});

it("keeps the durable pointer location when CACHE_PATH changes", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [{id: "WP1", title: "First"}], "user-input:durable-pointer");
    const previous = process.env.CACHE_PATH;
    try {
        process.env.CACHE_PATH = "custom-cache";
        const pointer = writeLastPlanPointer({planPath, repoRoot: root});
        process.env.CACHE_PATH = "other-cache";
        assert.equal(resolvePlanPath({repoRoot: root}).pointerPath, pointer.path);
        assert.equal(pointer.path, path.join(root, "var/agent/plan-execute/last-plan.txt"));
        assert.equal(fs.existsSync(path.join(root, "custom-cache")), false);
        assert.equal(fs.existsSync(path.join(root, "other-cache")), false);
    } finally {
        if (typeof previous === "undefined") { delete process.env.CACHE_PATH; } else { process.env.CACHE_PATH = previous; }
    }
});

it("completes through the facade, refreshes the canonical pointer, and resumes the next WP", () => {
    const root = temporaryRepository();
    const {saved, planPath} = makePlan(root, [
        {id: "WP1", title: "First"},
        {id: "WP2", title: "Follow-up"},
    ], "user-input:facade");

    const completed = completeExecutionWorkPackage({
        repoRoot: root,
        planPath,
        wpId: "WP1",
        evidence: "facade test passed",
    }, {now: NOW});

    assert.equal(completed.changed, true);
    assert.equal(completed.pointer.value, saved.paths.draft_path);
    assert.equal(fs.readFileSync(completed.pointer.path, "utf8"), `${saved.paths.draft_path}\n`);
    assert.equal(path.dirname(completed.pointer.path), path.join(root, "var", "agent", "plan-execute"));
    assert.deepEqual(
        fs.readdirSync(path.dirname(completed.pointer.path)).filter((name) => name.includes(".tmp-")),
        [],
    );

    const resumed = resolvePlanPath({repoRoot: root});
    assert.equal(resumed.source, "last-plan");
    assert.equal(resumed.relative, saved.paths.draft_path);
    assert.equal(selectNextWorkPackage(loadExecutionPlan({planPath: resumed.absolute, repoRoot: root})).selected.id, "WP2");
});

it("reports a completed one-WP plan when next resumes through the pointer", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [{id: "WP1", title: "Only"}], "user-input:facade-complete");

    completeExecutionWorkPackage({
        repoRoot: root,
        planPath,
        wpId: "WP1",
        evidence: "facade test passed",
    }, {now: NOW});

    const resumed = resolvePlanPath({repoRoot: root});
    assert.deepEqual(selectNextWorkPackage(loadExecutionPlan({planPath: resumed.absolute, repoRoot: root})), {
        action: "complete",
        selected: null,
    });
});

it("keeps the plan and pointer unchanged when facade completion fails", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [
        {id: "WP1", title: "First"},
        {id: "WP2", title: "Follow-up"},
    ], "user-input:facade-errors");
    const pointer = writeLastPlanPointer({planPath, repoRoot: root});
    const originalPlan = fs.readFileSync(planPath, "utf8");
    const originalPointer = fs.readFileSync(pointer.path, "utf8");

    assert.throws(
        () => completeExecutionWorkPackage({
            repoRoot: root,
            planPath,
            wpId: "WP2",
            evidence: "out of order",
        }, {now: NOW}),
        (error) => error instanceof PlanExecuteError && error.code === "WORK_PACKAGE_OUT_OF_ORDER",
    );
    assert.throws(
        () => completeExecutionWorkPackage({
            repoRoot: root,
            planPath,
            wpId: "WP1",
        }, {now: NOW}),
        (error) => error instanceof PlanExecuteError && error.code === "INVALID_ARGUMENT",
    );

    assert.equal(fs.readFileSync(planPath, "utf8"), originalPlan);
    assert.equal(fs.readFileSync(pointer.path, "utf8"), originalPointer);
});

it("points at the explicitly chosen plan when facade completion fails", () => {
    const root = temporaryRepository();
    const previous = makePlan(root, [{id: "WP1", title: "Previous"}], "user-input:pointer-previous");
    const selected = makePlan(root, [
        {id: "WP1", title: "First"},
        {id: "WP2", title: "Follow-up"},
    ], "user-input:pointer-selected");
    const pointer = writeLastPlanPointer({planPath: previous.planPath, repoRoot: root});
    const previousPlanBefore = fs.readFileSync(previous.planPath, "utf8");
    const selectedPlanBefore = fs.readFileSync(selected.planPath, "utf8");

    assert.equal(fs.readFileSync(pointer.path, "utf8"), `${previous.saved.paths.draft_path}\n`);

    assert.throws(
        () => completeExecutionWorkPackage({
            repoRoot: root,
            planPath: selected.planPath,
            wpId: "WP2",
            evidence: "out of order",
        }, {now: NOW}),
        (error) => error instanceof PlanExecuteError && error.code === "WORK_PACKAGE_OUT_OF_ORDER",
    );

    assert.equal(fs.readFileSync(pointer.path, "utf8"), `${selected.saved.paths.draft_path}\n`);
    assert.equal(fs.readFileSync(selected.planPath, "utf8"), selectedPlanBefore);
    assert.equal(fs.readFileSync(previous.planPath, "utf8"), previousPlanBefore);

    const resumed = resolvePlanPath({repoRoot: root});
    assert.equal(resumed.source, "last-plan");
    assert.equal(resumed.relative, selected.saved.paths.draft_path);
});

it("selects exactly the first unchecked work package", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [
        {id: "WP1", title: "Foundation"},
        {id: "WP2", title: "Follow-up"},
    ], "user-input:selection");

    const first = selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root}));
    assert.equal(first.action, "execute");
    assert.equal(first.selected.id, "WP1");
    assert.equal(first.selected.estimatedSize, "medium");
    assert.match(first.selected.body, /^### WP1 — Foundation$/m);
    assert.match(first.selected.body, /^- Goal: Execute Foundation\.$/m);
    assert.match(first.selected.body, /^- Scope: Update the planned behavior\.$/m);
    assert.match(first.selected.body, /^- Out of scope: Unrelated changes\.$/m);
    assert.match(first.selected.body, /^- Acceptance criteria: Foundation is complete and verified\.$/m);
    assert.match(first.selected.body, /^  - One-off checks: Run the focused check for WP1\.$/m);
    assert.equal(first.selected.body.includes("Delivers this package in the existing plan flow"), false);
    assert.equal(first.selected.body.includes("### WP2"), false);
    assert.deepEqual(first.selected.difficulty, {level: "moderate", rationale: "Adapt the existing flow and check its result."});

    completeWorkPackage({repoRoot: root, planPath, wpId: "WP1", evidence: "focused test passed"}, {now: NOW, verbose: true});
    const second = selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root}));
    assert.equal(second.selected.id, "WP2");
    assert.match(second.selected.body, /^### WP2 — Follow-up$/m);
    assert.match(second.selected.body, /^- Goal: Execute Follow-up\.$/m);
    assert.match(second.selected.body, /^  - One-off checks: Run the focused check for WP2\.$/m);
    assert.equal(second.selected.body.includes("Delivers this package in the existing plan flow"), false);
    assert.equal(second.selected.body.includes("### WP1"), false);
});

it("hands decisions, answered questions, notes and the risks of the selected WP to the executor", () => {
    const root = temporaryRepository();
    const packages = Array.from({length: 10}, (_unused, index) => ({id: `WP${index + 1}`, title: `Package ${index + 1}`}));
    const {planPath} = makePlan(root, packages, "user-input:handoff", {
        decisions: [
            "- D1: Keep the existing contract.",
            "  Its callers stay unchanged.",
            "- Q1 [answered]: Which owner stays?",
            "  It decides the module boundary.",
            "  - Answer: Core stays the owner.",
            "    - Reason: Core already owns the contract.",
            "  - Source: current conversation",
            "- N1 [note]: Row click target; koszt: unpredictable result; podstawa: hipoteza; kierunek: confirm with the product owner.",
        ].join("\n"),
        risks: [
            "- R1 [medium]: WP1 may change the persisted format.",
            "- R2 [low]: WP10 depends on the new format.",
            "- R3 [low]: The whole rollout needs a final smoke run.",
            "  It runs after the last package.",
        ].join("\n"),
    });

    const first = selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root}));
    assert.deepEqual(first.selected.decisions, [
        {id: "D1", type: "decision", text: "Keep the existing contract.\nIts callers stay unchanged."},
        {
            id: "Q1",
            type: "question",
            status: "answered",
            text: "Which owner stays?\nIt decides the module boundary.",
            answer: "Core stays the owner.\n- Reason: Core already owns the contract.",
            source: "current conversation",
        },
        {
            id: "N1",
            type: "note",
            text: "Row click target; koszt: unpredictable result; podstawa: hipoteza; kierunek: confirm with the product owner.",
        },
    ]);
    assert.deepEqual(first.selected.risks.map((risk) => [risk.id, risk.level, risk.scope]), [
        ["R1", "medium", "work-package"],
        ["R3", "low", "plan"],
    ]);
    assert.equal(first.selected.risks[1].text, "The whole rollout needs a final smoke run.\nIt runs after the last package.");

    for (const id of packages.slice(0, 9).map((item) => item.id)) {
        completeWorkPackage({repoRoot: root, planPath, wpId: id, evidence: "focused test passed"}, {now: NOW});
    }
    const last = selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root}));
    assert.equal(last.selected.id, "WP10");
    assert.deepEqual(last.selected.risks.map((risk) => risk.id), ["R2", "R3"]);
});

it("ignores example Execution and WP headings inside fenced code when selecting and completing", () => {
    const root = temporaryRepository();
    const afterPackages = [
        "```md",
        "## Execution",
        "",
        "- [ ] WP7",
        "",
        "### WP9 — Example only",
        "```",
        "",
        "~~~md",
        "## Execution",
        "### WP8 — Tilde example",
        "~~~",
        "",
    ].join("\n");
    const {planPath} = makePlan(root, [{id: "WP1", title: "First"}, {id: "WP2", title: "Second"}], "user-input:fenced-headings", {afterPackages});

    const plan = loadExecutionPlan({planPath, repoRoot: root});
    assert.deepEqual(plan.packages.map((item) => item.id), ["WP1", "WP2"]);
    assert.equal(selectNextWorkPackage(plan).selected.id, "WP1");

    const completed = completeWorkPackage({repoRoot: root, planPath, wpId: "WP1", evidence: "focused test passed"}, {now: NOW, verbose: true});
    assert.match(completed.markdown, /^- \[x\] WP1 — 2026-08-26 — focused test passed$/m);
    assert.match(completed.markdown, /^- \[ \] WP7$/m);
    assert.equal(selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root})).selected.id, "WP2");
});

it("rejects unknown commands and flags before writing a pointer", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [{id: "WP1", title: "Gate"}]);
    for (const command of [
        ["unknown-command"], ["next", "--unknown-flag"], ["resolve", "--__proto__"],
        ["--bogus", "next"], ["next", "--_"], ["next", "--help", "--bogus"],
    ]) {
        const cli = spawnSync(process.execPath, [EXECUTE_SCRIPT, ...command, "--root", root, "--path", planPath], {encoding: "utf8"});
        assert.equal(cli.status, 2);
        assert.equal(JSON.parse(cli.stderr).error, "INVALID_ARGUMENT");
    }
    assert.equal(fs.existsSync(path.join(root, "var/agent/plan-execute/last-plan.txt")), false);
});

it("keeps help available without resolving a plan", () => {
    for (const args of [[], ["--help"], ["next", "--help"]]) {
        const cli = spawnSync(process.execPath, [EXECUTE_SCRIPT, ...args], {encoding: "utf8"});
        assert.equal(cli.status, 0);
        assert.match(cli.stdout, /^Usage:/);
    }
});

function reviewLegacyPlan(root, planPath, saved, old) {
    recordReview({repoRoot: root, planPath, decision: {
        ok: true, action: "finish-ready", reason: "plan-ready",
        plan: {plan_id: saved.plan_id, revision: saved.revision, content_sha256: crypto.createHash("sha256").update(old).digest("hex")},
    }});
}

it.each(["- Runtime: none", "- Runtime: Git\n- Runtime: Node.js"])("preserves inherited %s during completion", runtime => {
    const root = temporaryRepository();
    const {planPath, saved} = makePlan(root, [{id: "WP1", title: "Legacy"}]);
    const old = saved.markdown.replace("- Runtime: Node.js with Git.", runtime);
    fs.writeFileSync(planPath, old);
    reviewLegacyPlan(root, planPath, saved, old);
    const read = () => selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root}));
    assert.equal(read().selected.id, "WP1");
    completeExecutionWorkPackage({repoRoot: root, planPath, wpId: "WP1", evidence: "Focused check passed"});
    assert.equal(read().action, "complete");
    assert.ok(fs.readFileSync(planPath, "utf8").includes(runtime));
});

it("returns null for an older WP without a difficulty and ignores former assignments", () => {
    const root = temporaryRepository();
    const {planPath, saved} = makePlan(root, [{id: "WP1", title: "Legacy"}]);
    const old = saved.markdown.replace(/- Difficulty: v2[\s\S]*?\n\n## Order/, "- Verification: Check the result.\n\n## Order")
        .replace(/### WP1 — [\s\S]*?\n\n## Order/, block => block.replace(/^- /gm, "  - "))
        .replace("- Runtime: Node.js with Git.", "- Default model: retired/model");
    assert.ok(old.includes("\n  - Verification: Check the result."));
    fs.writeFileSync(planPath, old);
    const run = () => spawnSync(process.execPath, [EXECUTE_SCRIPT, "next", "--root", root, "--path", planPath], {encoding: "utf8"});
    assert.equal(JSON.parse(run().stderr).error, "PLAN_NOT_READY");
    reviewLegacyPlan(root, planPath, saved, old);
    const {selected} = JSON.parse(run().stdout);
    assert.equal(selected.difficulty, null);
    completeExecutionWorkPackage({repoRoot: root, planPath, wpId: "WP1", evidence: "Focused check passed"});
    assert.equal(JSON.parse(run().stdout).action, "complete");
});

it("marks completion through task-plan with date and evidence", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [{id: "WP1", title: "Only"}], "user-input:completion");

    const completed = completeWorkPackage({
        repoRoot: root,
        planPath,
        wpId: "WP1",
        evidence: "focused test passed",
    }, {now: NOW, verbose: true});

    assert.equal(completed.changed, true);
    assert.match(completed.markdown, /- \[x\] WP1 — 2026-08-26 — focused test passed/);
    const repeated = completeWorkPackage({
        repoRoot: root,
        planPath,
        wpId: "WP1",
        evidence: "focused test passed",
    }, {now: NOW, verbose: true});
    assert.equal(repeated.changed, false);
    assert.equal(repeated.metadata.revision, 2);
    assert.deepEqual(selectNextWorkPackage(loadExecutionPlan({planPath, repoRoot: root})), {
        action: "complete",
        selected: null,
    });
});

it("rejects out-of-order completion and missing evidence", () => {
    const root = temporaryRepository();
    const {planPath} = makePlan(root, [
        {id: "WP1", title: "First"},
        {id: "WP2", title: "Second"},
    ], "user-input:order");

    assert.throws(
        () => completeWorkPackage({repoRoot: root, planPath, wpId: "WP2", evidence: "passed"}, {now: NOW}),
        (error) => error instanceof StoreError && error.code === "WORK_PACKAGE_OUT_OF_ORDER",
    );
    assert.throws(
        () => completeWorkPackage({repoRoot: root, planPath, wpId: "WP1", evidence: ""}, {now: NOW}),
        (error) => error instanceof StoreError && error.code === "INVALID_ARGUMENT",
    );
});

it("propagates a completion conflict when the transformed snapshot becomes stale", () => {
    const root = temporaryRepository();
    const created = makePlan(root, [{id: "WP1", title: "Concurrent"}], "user-input:completion-conflict");
    let planReads = 0;
    let concurrentBytes = null;
    const racingFs = {
        ...fs,
        readFileSync(file, ...args) {
            if (path.resolve(file) === created.planPath) {
                planReads += 1;
                if (planReads === 3) {
                    concurrentBytes = fs.readFileSync(file, "utf8").replace(
                        "- Goal: Execute Concurrent.",
                        "- Goal: Concurrent writer changed the package.",
                    );
                    fs.writeFileSync(file, concurrentBytes, "utf8");
                }
            }
            return fs.readFileSync(file, ...args);
        },
    };

    assert.throws(
        () => completeExecutionWorkPackage({
            repoRoot: root,
            planPath: created.planPath,
            wpId: "WP1",
            evidence: "stale implementation evidence",
            fsOps: racingFs,
        }, {now: NOW}),
        (error) => error instanceof PlanExecuteError && error.code === "PLAN_CONFLICT",
    );
    assert.equal(fs.readFileSync(created.planPath, "utf8"), concurrentBytes);
    assert.match(concurrentBytes, /- \[ \] WP1/);
});

it("does not execute a plan blocked by an open planning question", () => {
    const root = temporaryRepository();
    const created = makePlan(root, [{id: "WP1", title: "Questioned"}], "user-input:question");
    const blockedBody = parsePlanDocument(created.saved.markdown).body.replace(
        "No open questions.",
        "- Q1 [open]: Which owner should execute this?",
    );
    savePlan({
        repo_root: root,
        source_identity: "user-input:question",
        markdown_body: blockedBody,
        ...updateToken(created.saved),
    }, {now: NOW});

    assert.throws(
        () => loadExecutionPlan({planPath: created.planPath, repoRoot: root}),
        (error) => error instanceof PlanExecuteError && error.code === "PLAN_NOT_READY",
    );
});

it("refuses a plan without review keys until its review is recorded", () => {
    const root = temporaryRepository();
    const created = makePlan(root, [{id: "WP1", title: "Unreviewed"}], "user-input:no-review-keys");
    const legacy = created.saved.markdown.replace(/^(previous_sha256|reviewed_revision|reviewed_body_sha256|review_base_revision|review_base_sha256): .*\n/gm, "");
    fs.writeFileSync(created.planPath, legacy, "utf8");

    assert.throws(
        () => loadExecutionPlan({planPath: created.planPath, repoRoot: root}),
        (error) => error instanceof PlanExecuteError
            && error.code === "PLAN_NOT_READY"
            && error.details.blocked_reason === "review_pending"
            && /record-review/.test(error.message),
    );

    const reviewed = recordReview({
        repoRoot: root,
        planPath: created.planPath,
        decision: {
            ok: true,
            action: "finish-ready",
            reason: "plan-ready",
            plan: {plan_id: created.saved.plan_id, revision: created.saved.revision, content_sha256: crypto.createHash("sha256").update(legacy).digest("hex")},
        },
    }, {verbose: true});
    assert.equal(reviewed.status, "ready");
    assert.equal(loadExecutionPlan({planPath: created.planPath, repoRoot: root}).status, "ready");
});

it("does not execute a ready plan withdrawn by an incomplete material revision", () => {
    const root = temporaryRepository();
    const created = makePlan(root, [{id: "WP1", title: "Revised"}], "user-input:revision");
    const reportPath = path.join(root, "var", "agent", "incomplete-context.report.json");
    fs.mkdirSync(path.dirname(reportPath), {recursive: true});
    fs.writeFileSync(reportPath, "{\"status\":\"INCOMPLETE\"}\n", "utf8");
    const blocked = savePlan({
        repo_root: root,
        source_identity: "user-input:revision",
        markdown_body: parsePlanDocument(created.saved.markdown).body,
        context: {status: "INCOMPLETE", report_path: reportPath},
        ...updateToken(created.saved),
    }, {now: "2026-08-26T13:00:00.000Z"});

    assert.equal(created.saved.status, "ready");
    assert.equal(blocked.status, "blocked");
    assert.throws(
        () => loadExecutionPlan({planPath: created.planPath, repoRoot: root}),
        (error) => error instanceof PlanExecuteError && error.code === "PLAN_NOT_READY",
    );
    assert.throws(
        () => completeWorkPackage({repoRoot: root, planPath: created.planPath, wpId: "WP1", evidence: "passed"}),
        (error) => error instanceof StoreError && error.code === "PLAN_NOT_READY",
    );
});
