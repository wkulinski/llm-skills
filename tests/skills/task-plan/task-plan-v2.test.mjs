import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {it} from "vitest";

import {
    buildPlanId,
    loadPersistedSource,
    normalizeFileSource,
    normalizeGitHubIssue,
    normalizeUserInput,
    persistSource,
    SourceError,
} from "../../../.agents/skills/task-plan/scripts/source.mjs";
import {
    completeWorkPackage,
    loadPlan,
    loadPlanFile,
    recordReview,
    resolvePlanPaths,
    savePlan,
    StoreError,
} from "../../../.agents/skills/task-plan/scripts/store.mjs";
import {extractPackages, parseExecutionContract, parsePlanDocument, reviewBodyHash, validatePlanDocument} from "../../../.agents/skills/task-plan/scripts/validate.mjs";
import * as document from "../../../.agents/skills/_shared/scripts/task-plan/document.mjs";
import {planExecution} from "../../../.agents/skills/_shared/scripts/multienv/plans.mjs";
import {AtomicWriteError, writeFileAtomic} from "../../../.agents/skills/task-plan/scripts/atomic-file.mjs";

const NOW = "2026-08-24T12:00:00.000Z";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");

it("reads the same metadata and progress through the lightweight and full parser APIs", () => {
    const header = '---\nplan_id: sample\nsource_identity: "org/repo#7"\n---\n';
    const metadata = {plan_id: "sample", source_identity: "org/repo#7"};
    const body = [
        "~~~md", "## Execution", "- [ ] WP9", "~~~", "## Execution", "",
        "<details>", "<summary>Progress</summary>", "",
        "- [x] WP1 — 2026-02-28 — tests passed", "- [ ] WP2", "", "</details>", "## Scope",
    ].join("\n");
    const pending = {id: "WP2", completed: false, completedAt: null, verification: null};
    const invalidDate = body.replace("02-28", "02-29");
    for (const parser of [document, {parseExecutionContract, parsePlanDocument}]) {
        assert.deepEqual(parser.parsePlanDocument(header + body), {metadata, body, errors: []});
        assert.deepEqual(parser.parsePlanDocument(body), {
            metadata: {}, body, errors: ["Plan must start with managed front matter."],
        });
        assert.deepEqual(parser.parseExecutionContract(body), {items: [
            {id: "WP1", completed: true, completedAt: "2026-02-28", verification: "tests passed"}, pending,
        ], errors: []});
        assert.deepEqual(parser.parseExecutionContract(invalidDate), {
            items: [pending], errors: ["Invalid Execution entry: - [x] WP1 — 2026-02-29 — tests passed."],
        });
    }
    for (const newline of ["\n", "\r\n"]) {
        const read = text => planExecution(text.replaceAll("\n", newline));
        assert.deepEqual(read(header + body), {next: "WP2", invalid: false});
        assert.deepEqual(read(body), {next: "WP2", invalid: true});
        assert.deepEqual(read(header + invalidDate), {next: "WP2", invalid: true});
        assert.deepEqual(read(header + "## Execution\n"), {next: null, invalid: true});
    }
});

it("parses legacy and folded section content without leaking wrappers into the final WP", () => {
    const packages = `### WP1 — First\n\n- Goal: First result.\n\n### WP2 — Last\n\n- Goal: Last result.\n- Verification: Check the last result.`;
    for (const wrap of [
        (content) => `\n\n${content}\n\n`,
        (content) => `\n\n<details>\n<summary>Details</summary>\n\n${content}\n\n</details>\n\n`,
    ]) {
        const body = `# Plan\n\n## Execution${wrap("- [ ] WP1\n- [ ] WP2")}## Work packages${wrap(packages)}## Order${wrap("- Order: WP1 then WP2.")}`;
        const parsed = extractPackages(body);
        assert.deepEqual(parsed.map((wp) => wp.id), ["WP1", "WP2"]);
        assert.equal(parsed[1].body.trim(), packages.slice(packages.indexOf("### WP2")));
        assert.doesNotMatch(parsed[1].body, /details|summary|## Order/);
        assert.deepEqual(parseExecutionContract(body).errors, []);
        assert.deepEqual(parseExecutionContract(body).items.map((wp) => wp.id), ["WP1", "WP2"]);
        assert.equal(reviewBodyHash(body), reviewBodyHash(body.replace("- [ ] WP1", "- [x] WP1 — 2026-10-02 — focused test passed")));
        assert.notEqual(reviewBodyHash(body), reviewBodyHash(body.replace("# Plan", "# Plan\n\nA changed objective.")));
    }
});

function temporaryRepository() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-plan-v2-"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "docs", "plans"), {recursive: true});
    return root;
}

function source(body = "Implement point one.") {
    return normalizeUserInput({identity: "owner/repository#123", title: "Example issue", body}, {fetched_at: NOW});
}

function completePlanBody({
    goal = "Implement the requested behavior.",
    confirmed = "src/Example.php",
    discovery = "none",
    decisions = "No open questions.",
} = {}) {
    return `# Example implementation plan

## Execution

- [ ] WP1

## Work package summaries

- WP1 — Implement point one: Adds the requested point-one behavior to the existing Example flow without a parallel mechanism.

## Source and objective

Implement point one without adding a parallel mechanism.

## Source assessment

- Requested outcome: Point one works in the existing flow.
- Observed symptoms: The requested behavior is currently absent.
- Explicit constraints: Do not add a parallel mechanism.
- Suggested diagnosis or solution: The source suggests only the desired outcome, not an architecture.
- Claims verified in evidence: The current Example flow remains the owner.
- Claims corrected or still unverified: The exact implementation detail remains subject to focused discovery.

## Scope

The requested behavior is in scope. Unrelated refactors are out of scope.

## Direction, simplicity and consistency

- Existing mechanism reused: The current Example flow remains the owner.
- Simpler alternative considered: A local update was selected over a parallel service.
- Why the selected approach is minimal: Only the existing behavior changes.
- Duplicate or parallel responsibilities: None; WP1 keeps the current owner.
- Cross-WP consistency and ownership: WP1 is the only package and uses the existing owner.

## Source coverage

- Point 1: WP1

## Work packages

### WP1 — Implement point one

- Source: Point 1
- Goal: ${goal}
- Scope: Update the existing behavior.
- Out of scope: Unrelated cleanup.
- Confirmed paths: ${confirmed}
- Candidate paths: none
- Discovery required: ${discovery}
- Estimated size: medium
- Acceptance criteria: Existing flow exposes the requested behavior.
- Difficulty: v2
  - Level: moderate
  - Rationale: Adapt the existing flow to the new input.
- Verification: v1
  - Durable tests: none
  - One-off checks: Run the focused unit test and inspect the resulting behavior.

## Order

WP1 runs first.

## Decisions and open questions

${decisions}

## Risks and discovery debt

No known discovery debt.

## Acceptance and verification

Run the focused unit test for WP1.

## Execution environment

- Runtime: Node.js and Git.
`;
}

function prepareSource(root, sourceValue = source()) {
    return persistSource(sourceValue, {repoRoot: root});
}

function saveInput(repoRoot, overrides = {}) {
    return {
        repo_root: repoRoot,
        source_identity: source().identity,
        markdown_body: completePlanBody(),
        context: null,
        ...overrides,
    };
}

function contentHash(markdown) {
    return crypto.createHash("sha256").update(markdown).digest("hex");
}

const FINISH_READY = {ok: true, action: "finish-ready", reason: "plan-ready", actionable_finding_ids: [], errors: []};

/** Record the review confirmation that lets a saved plan become ready. */
function recordReady(root, saved, options = {verbose: true}) {
    return recordReview({repoRoot: root, planPath: saved.paths?.draft_path ?? saved.plan_path, decision: boundFinishReady(saved)}, options);
}

function boundFinishReady(saved) {
    return {...FINISH_READY, plan: {plan_id: saved.plan_id, revision: saved.revision, content_sha256: saved.content_sha256}};
}

function updateToken(saved) {
    return {expected_revision: saved.revision, base_sha256: saved.content_sha256};
}

it("normalizes and persists source without escaping repository root", () => {
    const root = temporaryRepository();
    fs.writeFileSync(path.join(root, "task.md"), "Plan this task.\n", "utf8");
    const file = normalizeFileSource({filePath: "./task.md", repoRoot: root, options: {fetched_at: NOW}});
    const persisted = persistSource(source(), {repoRoot: root});
    const loaded = loadPersistedSource({repoRoot: root, sourceIdentity: source().identity});

    assert.match(file.identity, /^file:task\.md:[a-f0-9]{12}$/);
    assert.equal(persisted.plan_id, buildPlanId(source().identity));
    assert.equal(loaded.source.body, "Implement point one.");
    assert.throws(
        () => normalizeFileSource({filePath: "../outside.md", repoRoot: root}),
        (error) => error instanceof SourceError && error.code === "UNSAFE_PATH",
    );
});

it("creates a plan from a GitHub issue containing only a title", () => {
    const root = temporaryRepository();
    const titleOnly = normalizeGitHubIssue({
        owner: "owner",
        repo: "repository",
        issue_number: 321,
        title: "Prepare the requested change",
        body: "",
    }, {fetched_at: NOW});
    persistSource(titleOnly, {repoRoot: root});

    const saved = savePlan({
        repo_root: root,
        source_identity: titleOnly.identity,
        markdown_body: completePlanBody(),
        context: null,
    }, {now: NOW, verbose: true});

    assert.equal(saved.status, "blocked");
    assert.equal(recordReady(root, saved).status, "ready");
    assert.equal(loadPersistedSource({repoRoot: root, sourceIdentity: titleOnly.identity}).source.body, "");
    assert.throws(
        () => normalizeGitHubIssue({owner: "owner", repo: "repository", issue_number: 322, title: "", body: ""}, {fetched_at: NOW}),
        (error) => error instanceof SourceError && error.code === "INVALID_SOURCE",
    );
});

it("normalizes GitHub authors and comments with validated timestamps", () => {
    const normalized = normalizeGitHubIssue({
        owner: "owner",
        repo: "repository",
        issue_number: 123,
        title: "Structured issue",
        body: "Implement the structured request.",
        authors: [{login: "alice"}, "alice", {name: "Bob"}],
        comments: [
            "Plain comment",
            {body: "Structured comment", user: "carol", created_at: NOW},
        ],
        updated_at: NOW,
    }, {fetched_at: NOW});

    assert.deepEqual(normalized.authors, ["alice", "Bob"]);
    assert.deepEqual(normalized.comments, [
        {body: "Plain comment", author: null, created_at: null},
        {body: "Structured comment", author: "carol", created_at: NOW},
    ]);
    assert.equal(normalized.source_updated_at, NOW);
    assert.throws(
        () => normalizeGitHubIssue({
            owner: "owner",
            repo: "repository",
            issue_number: 123,
            title: "Invalid timestamp",
            comments: [{body: "Comment", created_at: "not-a-date"}],
        }, {fetched_at: NOW}),
        (error) => error instanceof SourceError && error.code === "INVALID_SOURCE",
    );
});

it("source-only is a valid resume point before a complete plan exists", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const loaded = loadPlan({repoRoot: root, sourceIdentity: source().identity});

    assert.equal(loaded.status, "source-only");
    assert.equal(loaded.markdown, null);
});

it("writes a ready Markdown plan without sidecar state", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const drafted = savePlan(saveInput(root), {now: NOW, verbose: true});
    const saved = recordReady(root, drafted);
    const loaded = loadPlan({repoRoot: root, sourceIdentity: source().identity});
    const paths = resolvePlanPaths({repoRoot: root, sourceIdentity: source().identity});

    assert.equal(drafted.status, "blocked");
    assert.equal(saved.status, "ready");
    assert.equal(loaded.status, "ready");
    assert.match(saved.markdown, /revision: 1/);
    assert.doesNotMatch(saved.markdown, /^status:/m);
    assert.doesNotMatch(saved.markdown, /reviewed_at|blocking_questions|last_error/);
    assert.equal(paths.draftPath, path.join(root, "docs", "plans", `${saved.metadata.plan_id}.md`));
    assert.equal(fs.existsSync(path.join(path.dirname(paths.sourcePath), "state.json")), false);
});

it("requires one execution checkbox per work package", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const valid = savePlan(saveInput(root), {now: NOW, verbose: true});
    assert.equal(valid.validation.valid, true);
    assert.deepEqual(valid.validation.packages.map((packageRecord) => packageRecord.id), ["WP1"]);
    const token = updateToken(valid);

    const duplicateEntry = completePlanBody().replace(
        "- [ ] WP1",
        "- [ ] WP1\n- [ ] WP1",
    );
    assert.throws(
        () => savePlan(saveInput(root, {markdown_body: duplicateEntry, ...token}), {now: NOW}),
        (error) => error instanceof StoreError
            && error.code === "INVALID_PLAN"
            && error.details.errors.some((message) => message.includes("duplicate work-package")),
    );

    const legacyStatus = completePlanBody().replace("- [ ] WP1", "- Status: not_started\n- [ ] WP1");
    assert.throws(
        () => savePlan(saveInput(root, {markdown_body: legacyStatus, ...token}), {now: NOW}),
        (error) => error instanceof StoreError
            && error.code === "INVALID_PLAN"
            && error.details.errors.some((message) => message.includes("Invalid Execution entry")),
    );

    for (const evidence of ["none", "none."]) {
        const missingEvidence = completePlanBody().replace("- [ ] WP1", `- [x] WP1 — 2026-08-24 — ${evidence}`);
        assert.throws(
            () => savePlan(saveInput(root, {markdown_body: missingEvidence, ...token}), {now: NOW}),
            (error) => error instanceof StoreError
                && error.code === "INVALID_PLAN"
                && error.details.errors.some((message) => message.includes("concrete verification evidence")),
            evidence,
        );
    }
});

it("rejects an invalid size", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const invalidSize = completePlanBody().replace("- Estimated size: medium", "- Estimated size: huge");
    assert.throws(() => savePlan(saveInput(root, {markdown_body: invalidSize}), {now: NOW}), /Estimated size/);
});

it("requires difficulty, a concrete runtime and a verification step on creation", () => {
    const root = temporaryRepository();
    prepareSource(root);
    for (const body of [
        completePlanBody().replace(/- Difficulty: v2[\s\S]*?- Verification:/, "- Verification:"),
        completePlanBody().replace("- Runtime: Node.js and Git.", "- Default model: retired"),
    ]) {
        assert.throws(() => savePlan(saveInput(root, {markdown_body: body})), /Difficulty: v2|Runtime/);
    }
    for (const value of ["none", "...", "…", "placeholder"]) {
        const runtime = completePlanBody().replace("Node.js and Git.", value);
        const verification = completePlanBody().replace(/- One-off checks: .+/, `- One-off checks: ${value}`);
        assert.throws(() => savePlan(saveInput(root, {markdown_body: runtime})), /concrete Runtime/, value);
        assert.throws(() => savePlan(saveInput(root, {markdown_body: verification})), /Verification needs at least one/, value);
    }
});

it("rejects invalid changes to an inherited runtime but allows correcting it", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = savePlan(saveInput(root), {now: NOW, verbose: true});
    const old = saved.markdown.replace("- Runtime: Node.js and Git.", "- Runtime: none");
    fs.writeFileSync(path.join(root, saved.paths.draft_path), old);
    const revise = value => savePlan(saveInput(root, {
        markdown_body: completePlanBody().replace("Node.js and Git.", value),
        expected_revision: saved.revision, base_sha256: contentHash(old),
    }), {verbose: true});
    assert.throws(() => revise("unknown"), /concrete Runtime/);
    assert.throws(() => revise("Git\n- Runtime: Node.js"), /concrete Runtime/);
    assert.equal(revise("Git").revision, saved.revision + 1);
});

it("accepts an indented legacy list but ignores nested and fenced verification examples", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = savePlan(saveInput(root), {now: NOW, verbose: true});
    const old = saved.markdown.replace(/- Difficulty: v2[\s\S]*?\n\n## Order/, "- Verification: Check output.\n\n## Order")
        .replace(/### WP1 — [\s\S]*?\n\n## Order/, block => block.replace(/^- /gm, "  - "));
    const validate = markdown => validatePlanDocument(markdown, {repoRoot: root});
    assert.deepEqual(validate(old).errors, []);
    for (const example of ["    - Verification: Nested.", "~~~md\n  - Verification: Example.\n~~~"]) {
        const invalid = validate(old.replace("  - Verification: Check output.", example));
        assert.ok(invalid.errors.some(message => message.includes("missing non-empty field: Verification")));
    }
});

it("adds a v2 WP to a legacy plan without rewriting the inline check or accepting downgrades", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = savePlan(saveInput(root), {now: NOW, verbose: true});
    const old = saved.markdown.replace(/- Difficulty: v2[\s\S]*?\n\n## Order/, "- Verification: Check the result.\n\n## Order")
        .replace("- Runtime: Node.js and Git.", "- Default model: retired");
    const file = path.join(root, saved.paths.draft_path);
    fs.writeFileSync(file, old);
    const original = parsePlanDocument(old).body;
    const second = extractPackages(completePlanBody())[0].body.trim().replace("WP1", "WP2");
    const mixed = original.replace("- [ ] WP1", "- [ ] WP1\n- [ ] WP2")
        .replace("## Source and objective", "- WP2 — Implement point one: Check a second result.\n\n## Source and objective")
        .replace("Point 1: WP1", "Point 1: WP1, WP2")
        .replace("## Order", second + "\n\n## Order");
    const revise = (markdown, base) => savePlan(saveInput(root, {markdown_body: markdown, ...updateToken(base)}), {verbose: true});
    const base = {revision: saved.revision, content_sha256: contentHash(old)};
    const noRating = mixed.replace(/- Difficulty: v2[\s\S]*?- Verification:/, "- Verification:");
    assert.throws(() => revise(noRating, base), /WP2 requires Difficulty/);
    const updated = revise(mixed, base);
    assert.ok(updated.markdown.includes(extractPackages(original)[0].body));
    assert.throws(() => revise(noRating, updated), /WP2 requires Difficulty/);
    assert.throws(() => revise(mixed.replace("  - Durable tests: none\n", ""), updated), /Durable tests/);
    assert.throws(() => revise(mixed.replace(/- Verification: v1[\s\S]*?\n\n## Order/, "- Verification: Inline.\n\n## Order"), updated), /cannot downgrade/);
    assert.equal(fs.readFileSync(file, "utf8"), updated.markdown);
});

it("completes a work package through the task-plan store", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = recordReady(root, savePlan(saveInput(root), {now: NOW, verbose: true}));
    const completed = completeWorkPackage({
        repoRoot: root,
        planPath: saved.paths.draft_path,
        wpId: "WP1",
        evidence: "focused unit test passed",
    }, {now: NOW, verbose: true});

    assert.equal(completed.changed, true);
    assert.equal(completed.metadata.revision, 2);
    assert.match(completed.markdown, /- \[x\] WP1 — 2026-08-24 — focused unit test passed/);
    assert.equal(loadPlanFile({repoRoot: root, planPath: saved.paths.draft_path}).status, "ready");
});

it("rejects completion evidence that is only a generic value with punctuation and leaves the plan unchanged", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = recordReady(root, savePlan(saveInput(root), {now: NOW, verbose: true}));
    const planFile = path.join(root, saved.paths.draft_path);
    const before = fs.readFileSync(planFile, "utf8");
    for (const evidence of ["none.", "None.", "n/a;"]) {
        assert.throws(
            () => completeWorkPackage({repoRoot: root, planPath: saved.paths.draft_path, wpId: "WP1", evidence}, {now: NOW}),
            (error) => error instanceof StoreError && error.code === "INVALID_ARGUMENT",
            evidence,
        );
    }
    assert.equal(fs.readFileSync(planFile, "utf8"), before);
});

it("accepts pending and completed WP execution-checklist bullets without the named-bullet rule", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = recordReady(root, savePlan(saveInput(root), {now: NOW, verbose: true}));
    const completed = completeWorkPackage({
        repoRoot: root,
        planPath: saved.paths.draft_path,
        wpId: "WP1",
        evidence: "focused unit test passed",
    }, {now: NOW, verbose: true});

    const validation = validatePlanDocument(completed.markdown, {repoRoot: root});
    assert.equal(validation.valid, true, validation.errors.join("\n"));
    assert.equal(
        validation.errors.some((error) => error.includes("Bullet must have a name")),
        false,
        `WP checkbox bullets must not trigger the named-bullet rule: ${validation.errors.join("; ")}`,
    );
});

it("rejects a completed WP entry that omits the completion date and verification", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const malformed = completePlanBody().replace("- [ ] WP1", "- [x] WP1");
    const validation = validatePlanDocument(malformed, {repoRoot: root});
    assert.equal(validation.valid, false);
    assert.equal(
        validation.errors.some((error) => error.includes("Invalid Execution entry")),
        true,
        `Malformed completed WP must be reported by parseExecutionContract: ${validation.errors.join("; ")}`,
    );
});

it("preserves replacement tokens in completion evidence", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = recordReady(root, savePlan(saveInput(root), {now: NOW, verbose: true}));
    const completed = completeWorkPackage({
        repoRoot: root,
        planPath: saved.paths.draft_path,
        wpId: "WP1",
        evidence: "saw $& in output",
    }, {now: NOW, verbose: true});

    assert.match(completed.markdown, /- \[x\] WP1 — 2026-08-24 — saw \$& in output/);
});

it("rejects a plan id that does not belong to the source identity", () => {
    const root = temporaryRepository();
    prepareSource(root);

    assert.throws(
        () => resolvePlanPaths({repoRoot: root, sourceIdentity: source().identity, planId: "plan-wrong"}),
        (error) => error instanceof StoreError && error.code === "PLAN_ID_MISMATCH",
    );
});

it("derives blocked and ready from questions stored only in Markdown", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const open = "- Q1 [open]: Which existing contract should remain the owner?";
    const blocked = savePlan(saveInput(root, {markdown_body: completePlanBody({decisions: open})}), {now: NOW});
    assert.equal(blocked.status, "blocked");

    const answered = `- Q1 [answered]: Which existing contract should remain the owner?
  - Answer: Keep the existing Core contract.
  - Source: current conversation`;
    const reviewPending = savePlan(saveInput(root, {markdown_body: completePlanBody({decisions: answered}), ...updateToken(blocked)}), {
        now: "2026-08-24T12:05:00.000Z",
        verbose: true,
    });
    assert.equal(reviewPending.status, "blocked");
    assert.equal(reviewPending.blocked_reason, "review_pending");
    const ready = recordReady(root, reviewPending);
    assert.equal(ready.status, "ready");
    assert.equal(ready.metadata.revision, 2);
    assert.equal(ready.validation.questions[0].answer, "Keep the existing Core contract.");
});

it("rejects answered questions without visible answer provenance", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const decisions = `- Q1 [answered]: Which contract?
  - Answer: Use Core.`;
    assert.throws(
        () => savePlan(saveInput(root, {markdown_body: completePlanBody({decisions})}), {now: NOW}),
        (error) => error instanceof StoreError
            && error.code === "INVALID_PLAN"
            && error.details.errors.some((message) => message.includes("Source: current conversation")),
    );
});

it("requires critical source and direction reviews", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const missingSourceAssessment = completePlanBody().replace(
        "- Claims corrected or still unverified: The exact implementation detail remains subject to focused discovery.\n",
        "",
    );
    const missingDirection = completePlanBody().replace(
        "- Simpler alternative considered: A local update was selected over a parallel service.\n",
        "",
    );
    for (const body of [missingSourceAssessment, missingDirection]) {
        assert.throws(
            () => savePlan(saveInput(root, {markdown_body: body}), {now: NOW}),
            (error) => error instanceof StoreError && error.code === "INVALID_PLAN",
        );
    }
});

it("rejects none in essential package fields and requires evidence or discovery", () => {
    const root = temporaryRepository();
    prepareSource(root);
    for (const goal of ["none", "none.", "None.", "n/a;", "Not applicable! "]) {
        assert.throws(
            () => savePlan(saveInput(root, {markdown_body: completePlanBody({goal})}), {now: NOW}),
            (error) => error instanceof StoreError && error.details.errors.some((message) => message.includes("Goal cannot be none")),
            goal,
        );
    }
    for (const [confirmed, discovery] of [["none", "none"], ["none.", "none."], ["None.", "n/a."]]) {
        assert.throws(
            () => savePlan(saveInput(root, {markdown_body: completePlanBody({confirmed, discovery})}), {now: NOW}),
            (error) => error instanceof StoreError && error.details.errors.some((message) => message.includes("confirmed paths or concrete discovery")),
            `${confirmed} / ${discovery}`,
        );
    }
    const generalClaims = completePlanBody().replace(
        "- Claims corrected or still unverified: The exact implementation detail remains subject to focused discovery.",
        "- Claims corrected or still unverified: none.",
    );
    assert.throws(
        () => savePlan(saveInput(root, {markdown_body: generalClaims}), {now: NOW}),
        (error) => error instanceof StoreError && error.details.errors.some((message) => message.includes("cannot be none")),
    );
});

it("treats headings in fenced code as examples for validation, review hash and completion", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const example = ["```md", "## Execution", "", "- [ ] WP9", "```", "", "~~~md", "## Execution", "### WP8 — Tilde example", "~~~"].join("\n");
    const body = completePlanBody().replace("\n## Order", `\n${example}\n\n## Order`);
    const saved = recordReady(root, savePlan(saveInput(root, {markdown_body: body}), {now: NOW, verbose: true}));

    const validation = validatePlanDocument(saved.markdown, {repoRoot: root});
    assert.equal(validation.valid, true, validation.errors.join("\n"));
    assert.deepEqual(validation.packages.map((item) => item.id), ["WP1"]);
    assert.equal(validation.status, "ready");

    const completed = completeWorkPackage({
        repoRoot: root,
        planPath: saved.paths.draft_path,
        wpId: "WP1",
        evidence: "focused unit test passed",
    }, {now: NOW, verbose: true});
    assert.equal(completed.status, "ready");
    assert.match(completed.markdown, /^- \[x\] WP1 — 2026-08-24 — focused unit test passed$/m);
    assert.match(completed.markdown, /^- \[ \] WP9$/m);
    assert.equal(
        reviewBodyHash(parsePlanDocument(completed.markdown).body),
        reviewBodyHash(parsePlanDocument(saved.markdown).body),
    );
});

it("still rejects a real second Execution section and ignores a WP heading outside Work packages", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const second = `${completePlanBody()}\n## Execution\n\n- [ ] WP1\n`;
    assert.throws(
        () => savePlan(saveInput(root, {markdown_body: second}), {now: NOW}),
        (error) => error instanceof StoreError
            && error.details.errors.some((message) => message.includes("exactly one ## Execution section")),
    );

    const stray = completePlanBody().replace("WP1 runs first.", "WP1 runs first.\n\n### WP2 — Heading outside Work packages");
    assert.deepEqual(extractPackages(stray).map((item) => item.id), ["WP1"]);
    assert.doesNotThrow(() => savePlan(saveInput(root, {markdown_body: stray}), {now: NOW}));
});

it("excludes Execution from the review hash at the top or at the end of the body", () => {
    const body = completePlanBody();
    const execution = "## Execution\n\n- [ ] WP1\n\n";
    const withoutExecution = body.replace(execution, "").trim();
    assert.equal(reviewBodyHash(body), contentHash(withoutExecution));

    const atEnd = `${withoutExecution}\n\n${execution.trim()}\n`;
    assert.equal(reviewBodyHash(atEnd), contentHash(withoutExecution));
});

it("requires one titled summary per work package in document order", () => {
    const valid = validatePlanDocument(completePlanBody(), {verifyEvidence: false});
    assert.deepEqual(valid.errors.filter((message) => message.includes("summar")), []);

    const summary = "- WP1 — Implement point one: Adds the requested point-one behavior to the existing Example flow without a parallel mechanism.";
    const cases = [
        ["", "Missing section: ## Work package summaries."],
        ["- WP1 — Implement point one: none", "Work package summary for WP1 must be concrete."],
        ["- WP1 — Other title: Adds the behavior.", "must use the work package title: Implement point one."],
        [`${summary}\n${summary}`, "exactly once and in document order"],
        ["Free text without an entry.", "Invalid Work package summaries entry"],
    ];
    for (const [replacement, expected] of cases) {
        const section = replacement === "" ? "" : `## Work package summaries\n\n${replacement}\n\n`;
        const body = completePlanBody().replace(`## Work package summaries\n\n${summary}\n\n`, section);
        const validation = validatePlanDocument(body, {verifyEvidence: false});
        assert.equal(validation.errors.some((message) => message.includes(expected)), true, validation.errors.join("\n"));
    }

    const continued = completePlanBody().replace(summary, "- WP1 — Implement point one: Adds the requested behavior.\n  It keeps the existing owner.");
    assert.deepEqual(validatePlanDocument(continued, {verifyEvidence: false}).errors.filter((message) => message.includes("summar")), []);

    const colonTitle = completePlanBody()
        .replace("### WP1 — Implement point one", "### WP1 — Implement point one: preserve source")
        .replace(summary, "- WP1 — Implement point one: preserve source: Adds the requested behavior without a parallel mechanism.");
    assert.deepEqual(validatePlanDocument(colonTitle, {verifyEvidence: false}).errors.filter((message) => message.includes("summar")), []);

    const duplicateSection = `## Work package summaries\n\n${summary}\n`;
    const unknownPackageSection = "## Work package summaries\n\n- WP99 — Unknown package: Changes unrelated behavior.\n";
    for (const section of [duplicateSection, unknownPackageSection]) {
        const body = `${completePlanBody()}\n${section}`;
        const validation = validatePlanDocument(body, {verifyEvidence: false});
        assert.equal(validation.errors.includes("Plan must contain exactly one ## Work package summaries section."), true);
    }

    for (const fence of ["```", "~~~"]) {
        const body = `${completePlanBody()}\n## Appendix\n\n${fence}md\n${duplicateSection}${fence}\n`;
        assert.deepEqual(validatePlanDocument(body, {verifyEvidence: false}).errors.filter((message) => message.includes("summar")), []);
    }
});

it("rejects duplicate work-package and question identifiers", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const duplicatePackage = completePlanBody().replace(
        "\n## Order",
        `\n### WP1 — Duplicate package

- Source: Point 1
- Goal: Duplicate the requested behavior.
- Scope: Duplicate scope.
- Out of scope: none
- Confirmed paths: src/Example.php
- Candidate paths: none
- Discovery required: none
- Estimated size: small
- Acceptance criteria: Duplicate acceptance.
- Verification: Duplicate verification.
\n## Order`,
    );
    const duplicateQuestion = completePlanBody({
        decisions: "- Q1 [open]: First question?\n- Q1 [open]: Duplicate question?",
    });

    for (const body of [duplicatePackage, duplicateQuestion]) {
        assert.throws(
            () => savePlan(saveInput(root, {markdown_body: body}), {now: NOW}),
            (error) => error instanceof StoreError
                && error.code === "INVALID_PLAN"
                && error.details.errors.some((message) => message.includes("Duplicate")),
        );
    }
});

it("rejects placeholders without replacing the last valid plan", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const placeholderBody = completePlanBody().replace("Implement the requested behavior.", "TODO");
    assert.throws(
        () => savePlan(saveInput(root, {markdown_body: placeholderBody, ...updateToken(first)}), {now: "2026-08-24T12:05:00.000Z"}),
        (error) => error instanceof StoreError && error.code === "INVALID_PLAN",
    );
    assert.equal(fs.readFileSync(first.paths.draft_path.startsWith("/") ? first.paths.draft_path : path.join(root, first.paths.draft_path), "utf8"), first.markdown);
});

it("rejects sidecar-era input fields", () => {
    const root = temporaryRepository();
    prepareSource(root);
    for (const field of ["status", "blocking_questions", "reviewed_at", "last_error", "state"]) {
        assert.throws(
            () => savePlan({...saveInput(root), [field]: field === "status" ? "ready" : {}}, {now: NOW}),
            (error) => error instanceof StoreError && error.code === "SIDECAR_INPUT_FORBIDDEN",
        );
    }
});

it("stores and verifies canonical context references in plan front matter", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const reportPath = path.join(root, "var", "agent", "context.report.json");
    const criteriaPath = path.join(root, "var", "agent", "context.criteria.json");
    fs.mkdirSync(path.dirname(reportPath), {recursive: true});
    fs.writeFileSync(reportPath, "{\"status\":\"COMPLETE\"}\n", "utf8");
    fs.writeFileSync(criteriaPath, "{\"version\":2}\n", "utf8");
    const context = {status: "COMPLETE", report_path: reportPath, criteria_path: criteriaPath};
    const saved = savePlan(saveInput(root, {context}), {now: NOW, verbose: true});
    assert.equal(saved.metadata.context_status, "COMPLETE");
    assert.match(saved.metadata.context_report, /\/evidence\/[a-f0-9]{64}\/report.json$/);
    const durableReport = path.join(root, saved.metadata.context_report);
    assert.deepEqual(fs.readFileSync(durableReport), fs.readFileSync(reportPath));
    assert.deepEqual(fs.readFileSync(path.join(root, saved.metadata.context_criteria)), fs.readFileSync(criteriaPath));
    const repeated = savePlan(saveInput(root, {context, ...updateToken(saved)}), {now: NOW, verbose: true});
    assert.equal(repeated.changed, false);
    assert.equal(repeated.revision, saved.revision);

    fs.writeFileSync(reportPath, "{\"status\":\"tampered\"}\n", "utf8");
    fs.rmSync(criteriaPath);
    assert.equal(loadPlan({repoRoot: root, sourceIdentity: source().identity}).validation.valid, true);
    fs.writeFileSync(durableReport, "{\"status\":\"tampered\"}\n", "utf8");
    const loaded = loadPlan({repoRoot: root, sourceIdentity: source().identity});
    assert.equal(loaded.status, "invalid");
    assert.ok(loaded.validation.errors.some((message) => message.includes("context report hash")));
});

it("withdraws ready while a material revision references an incomplete canonical run", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const ready = recordReady(root, savePlan(saveInput(root), {now: NOW, verbose: true}));
    const reportPath = path.join(root, "var", "agent", "incomplete-context.report.json");
    const criteriaPath = path.join(root, "var", "agent", "incomplete-context.criteria.json");
    fs.mkdirSync(path.dirname(reportPath), {recursive: true});
    fs.writeFileSync(reportPath, "{\"status\":\"INCOMPLETE\"}\n", "utf8");
    fs.writeFileSync(criteriaPath, "{\"version\":2}\n", "utf8");
    const saved = savePlan(saveInput(root, {
        markdown_body: parsePlanDocument(ready.markdown).body,
        context: {status: "INCOMPLETE", report_path: reportPath, criteria_path: criteriaPath},
        ...updateToken(ready),
    }), {now: "2026-08-24T13:00:00.000Z", verbose: true});

    assert.equal(ready.status, "ready");
    assert.equal(saved.status, "blocked");
    assert.equal(saved.metadata.revision, 2);
    assert.equal(saved.metadata.context_status, "INCOMPLETE");
    assert.match(saved.metadata.context_criteria, /\/evidence\/[a-f0-9]{64}\/criteria.json$/);
    assert.equal(parsePlanDocument(saved.markdown).body, parsePlanDocument(ready.markdown).body);

    fs.writeFileSync(path.join(root, saved.metadata.context_report), "{\"status\":\"tampered\"}\n", "utf8");
    const loaded = loadPlan({repoRoot: root, sourceIdentity: source().identity});
    assert.equal(loaded.status, "invalid");
    assert.ok(loaded.validation.errors.some((message) => message.includes("context report hash")));
});

it("derives blocked from a blocked repository-context without requiring a synthetic question", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = savePlan(saveInput(root, {context: {status: "BLOCKED"}}), {now: NOW, verbose: true});

    assert.equal(saved.validation.valid, true);
    assert.equal(saved.metadata.context_status, "BLOCKED");
    assert.equal(saved.status, "blocked");
});

function contextFixture(root, report = "{  \"status\": \"COMPLETE\" }\r\n", status = "COMPLETE") {
    const directory = path.join(root, "var/agent/cache/run");
    fs.mkdirSync(directory, {recursive: true});
    fs.writeFileSync(path.join(directory, "report.json"), report);
    fs.writeFileSync(path.join(directory, "criteria.json"), "{\"version\":2}\n");
    return {status, report_path: path.join(directory, "report.json"), criteria_path: path.join(directory, "criteria.json")};
}

it("keeps older evidence sets and preserves byte identity without JSON reserialization", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const context = contextFixture(root);
    const first = savePlan(saveInput(root, {context}), {now: NOW, verbose: true});
    const firstBytes = fs.readFileSync(path.join(root, first.metadata.context_report));
    assert.equal(firstBytes.toString(), "{  \"status\": \"COMPLETE\" }\r\n");
    const secondContext = contextFixture(root, "{\"status\":\"COMPLETE\",\"new\":true}\n");
    const second = savePlan(saveInput(root, {context: secondContext, ...updateToken(first)}), {now: NOW, verbose: true});
    assert.notEqual(first.metadata.context_report, second.metadata.context_report);
    assert.deepEqual(fs.readFileSync(path.join(root, first.metadata.context_report)), firstBytes);
    fs.rmSync(path.join(root, "var/agent/cache"), {recursive: true});
    const input = saveInput(root, {...updateToken(second)});
    delete input.context;
    const unchanged = savePlan(input, {now: NOW, verbose: true});
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.metadata.context_report, second.metadata.context_report);
});

it.each(["INCOMPLETE", "BLOCKED"])("retains every supplied reference with %s and explicit absence", (status) => {
    const root = temporaryRepository();
    prepareSource(root);
    const context = contextFixture(root, "{}\n", status);
    const first = savePlan(saveInput(root, {context: {...context, report_path: null}}), {now: NOW, verbose: true});
    assert.equal(first.metadata.context_report, null);
    assert.ok(first.metadata.context_criteria);
    assert.equal(first.status, "blocked");
    const second = savePlan(saveInput(root, {context, ...updateToken(first)}), {now: NOW, verbose: true});
    assert.notEqual(first.metadata.context_criteria, second.metadata.context_criteria);
    assert.equal(second.metadata.context_status, status);
    assert.equal(second.status, "blocked");
});

it.each(["copy", "publication", "corruption"])("preserves the previous document on %s failure and safely retries", (failure) => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const context = contextFixture(root);
    const failingFs = {
        ...fs,
        linkSync(from, to) {
            if (failure === "copy" && to.endsWith("criteria.json")) { throw new Error("copy failed"); }
            fs.linkSync(from, to);
            if (failure === "corruption" && to.endsWith("criteria.json")) { fs.writeFileSync(to, "corrupt"); }
        },
        renameSync(from, to) {
            if (failure === "publication" && to.endsWith(".md")) { throw new Error("publication failed"); }
            fs.renameSync(from, to);
        },
    };
    assert.throws(() => savePlan(saveInput(root, {context, ...updateToken(first)}), {now: NOW, fsOps: failingFs}));
    assert.equal(fs.readFileSync(path.join(root, first.plan_path), "utf8"), first.markdown);
    if (failure === "corruption") {
        assert.throws(() => savePlan(saveInput(root, {context, ...updateToken(first)})), {code: "CONTEXT_COPY_CONFLICT"});
    } else {
        const retried = savePlan(saveInput(root, {context, ...updateToken(first)}), {now: NOW, verbose: true});
        assert.equal(retried.validation.valid, true);
        assert.deepEqual(fs.readFileSync(path.join(root, retried.metadata.context_report)), fs.readFileSync(context.report_path));
    }
});

it("rejects bad hashes and incomplete COMPLETE evidence before copying", () => {
    const root = temporaryRepository();
    const sourceRef = prepareSource(root);
    const context = contextFixture(root);
    for (const invalid of [
        {...context, report_sha256: "0".repeat(64)},
        {...context, criteria_path: null},
        {...context, status: "NOT_REQUIRED"},
        {status: "BLOCKED", report_sha256: "0".repeat(64)},
    ]) {
        assert.throws(() => savePlan(saveInput(root, {context: invalid})));
    }
    assert.equal(fs.existsSync(path.join(root, path.dirname(sourceRef.source_artifact), "evidence")), false);
});

it("does not repair inherited references when context is omitted", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = savePlan(saveInput(root, {context: contextFixture(root)}), {now: NOW, verbose: true});
    fs.rmSync(path.join(root, saved.metadata.context_report));
    const input = saveInput(root, {...updateToken(saved)});
    delete input.context;
    assert.throws(() => savePlan(input), {code: "INVALID_PLAN"});
    assert.equal(fs.existsSync(path.join(root, saved.metadata.context_report)), false);
    assert.equal(fs.readFileSync(path.join(root, saved.plan_path), "utf8"), saved.markdown);
});

it("refuses symlinked evidence input and durable output directories", () => {
    const root = temporaryRepository();
    const sourceRef = prepareSource(root);
    const context = contextFixture(root);
    fs.symlinkSync(context.report_path, path.join(root, "link.json"));
    assert.throws(() => savePlan(saveInput(root, {context: {...context, report_path: "link.json"}})), /symlinks/);
    const target = path.join(root, "target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(root, path.dirname(sourceRef.source_artifact), "evidence"));
    assert.throws(() => savePlan(saveInput(root, {context})), /symlinks/);
    assert.deepEqual(fs.readdirSync(target), []);
});

it("detects source artifact tampering during resume", () => {
    const root = temporaryRepository();
    const persisted = prepareSource(root);
    savePlan(saveInput(root), {now: NOW});
    const artifactPath = path.join(root, persisted.source_artifact);
    const changed = {...source(), body: "Changed source body."};
    fs.writeFileSync(artifactPath, `${JSON.stringify(changed, null, 2)}\n`, "utf8");

    const loaded = loadPlan({repoRoot: root, sourceIdentity: source().identity});
    assert.equal(loaded.status, "invalid");
    assert.ok(loaded.validation.errors.some((message) => message.includes("source artifact hash")));
    const planBeforeRetry = fs.readFileSync(path.join(root, loaded.paths.draft_path), "utf8");
    assert.throws(
        () => savePlan(saveInput(root), {now: "2026-08-24T12:05:00.000Z"}),
        (error) => error instanceof StoreError && error.code === "SOURCE_ARTIFACT_CHANGED",
    );
    assert.equal(fs.readFileSync(path.join(root, loaded.paths.draft_path), "utf8"), planBeforeRetry);
});

it("keeps the last valid Markdown when atomic save fails", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root, {markdown_body: completePlanBody({goal: "Stable goal."})}), {now: NOW, verbose: true});
    const failingFs = {
        ...fs,
        renameSync(from, to) {
            if (to.endsWith(".md")) {
                throw new Error("simulated rename failure");
            }
            return fs.renameSync(from, to);
        },
    };
    assert.throws(
        () => savePlan(saveInput(root, {
            markdown_body: completePlanBody({goal: "Uncommitted goal."}),
            ...updateToken(first),
        }), {
            now: "2026-08-24T12:05:00.000Z",
            fsOps: failingFs,
        }),
        (error) => error?.code === "WRITE_FAILED",
    );
    const persistedMarkdown = fs.readFileSync(path.join(root, first.paths.draft_path), "utf8");
    assert.match(persistedMarkdown, /Stable goal\./);
    assert.doesNotMatch(persistedMarkdown, /Uncommitted goal\./);
});

it("rejects missing or stale update tokens without changing the canonical plan", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const planPath = path.join(root, first.paths.draft_path);
    const before = fs.readFileSync(planPath, "utf8");
    const cases = [
        {},
        {...updateToken(first), expected_revision: first.metadata.revision + 1},
        {...updateToken(first), base_sha256: "0".repeat(64)},
    ];

    for (const token of cases) {
        assert.throws(
            () => savePlan(saveInput(root, {
                markdown_body: completePlanBody({goal: "Rejected stale update."}),
                ...token,
            }), {now: "2026-08-24T12:05:00.000Z"}),
            (error) => error instanceof StoreError && error.code === "PLAN_CONFLICT",
        );
        assert.equal(fs.readFileSync(planPath, "utf8"), before);
    }
    assert.equal(fs.existsSync(`${planPath}.lock`), false);
});

it("accepts only one update from the same base snapshot", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const token = updateToken(first);
    const accepted = savePlan(saveInput(root, {
        markdown_body: completePlanBody({goal: "First writer."}),
        ...token,
    }), {now: "2026-08-24T12:05:00.000Z", verbose: true});

    assert.equal(accepted.metadata.revision, 2);
    assert.throws(
        () => savePlan(saveInput(root, {
            markdown_body: completePlanBody({goal: "Second writer."}),
            ...token,
        }), {now: "2026-08-24T12:06:00.000Z"}),
        (error) => error instanceof StoreError && error.code === "PLAN_CONFLICT",
    );
    const persisted = fs.readFileSync(path.join(root, accepted.paths.draft_path), "utf8");
    assert.match(persisted, /First writer\./);
    assert.doesNotMatch(persisted, /Second writer\./);
});

it("reclaims a dead stale lock and removes its takeover claim", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const planPath = path.join(root, first.paths.draft_path);
    const lockPath = `${planPath}.lock`;
    const staleAt = new Date(Date.now() - 60_000);
    fs.writeFileSync(lockPath, "999999999:dead-owner\n", "utf8");
    fs.utimesSync(lockPath, staleAt, staleAt);

    const saved = savePlan(saveInput(root, {
        markdown_body: completePlanBody({goal: "Reclaimed stale lock."}),
        ...updateToken(first),
    }), {now: "2026-08-24T12:05:00.000Z"});

    assert.equal(saved.changed, true);
    assert.equal(saved.revision, 2);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.stale-claim`), false);
});

it("does not remove a replacement lock observed during stale-lock takeover", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const planPath = path.join(root, first.paths.draft_path);
    const lockPath = `${planPath}.lock`;
    const staleAt = new Date(Date.now() - 60_000);
    fs.writeFileSync(lockPath, "999999999:dead-owner\n", "utf8");
    fs.utimesSync(lockPath, staleAt, staleAt);

    let lockReads = 0;
    const racingFs = {
        ...fs,
        readFileSync(file, ...args) {
            if (path.resolve(file) !== lockPath) {
                return fs.readFileSync(file, ...args);
            }
            const content = fs.readFileSync(file, ...args);
            lockReads += 1;
            if (lockReads === 1) {
                fs.unlinkSync(lockPath);
                fs.writeFileSync(lockPath, `${process.pid}:replacement-owner\n`, "utf8");
            }
            return content;
        },
    };

    assert.throws(
        () => savePlan(saveInput(root, {
            markdown_body: completePlanBody({goal: "Must not replace a new owner."}),
            ...updateToken(first),
        }), {now: "2026-08-24T12:05:00.000Z", fsOps: racingFs}),
        (error) => error instanceof StoreError && error.code === "PLAN_LOCK_TIMEOUT",
    );
    assert.match(fs.readFileSync(lockPath, "utf8"), /replacement-owner/);
    assert.equal(fs.existsSync(`${lockPath}.stale-claim`), false);
});

it("treats an identical update from the current base as a no-op", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const first = savePlan(saveInput(root), {now: NOW, verbose: true});
    const repeated = savePlan(saveInput(root, {
        markdown_body: parsePlanDocument(first.markdown).body,
        ...updateToken(first),
    }), {now: "2026-08-24T12:05:00.000Z", verbose: true});

    assert.equal(repeated.changed, false);
    assert.equal(repeated.metadata.revision, first.metadata.revision);
    assert.equal(repeated.metadata.updated_at, first.metadata.updated_at);
    assert.equal(repeated.markdown, first.markdown);
});

it("writes atomically inside the configured root and rejects path escape", () => {
    const root = temporaryRepository();
    const target = path.join(root, "var", "artifact.txt");

    const written = writeFileAtomic(target, "first\n", {rootDir: root});
    assert.equal(written.written, true);
    assert.equal(fs.readFileSync(target, "utf8"), "first\n");
    assert.throws(
        () => writeFileAtomic(path.join(root, "..", "outside.txt"), "unsafe\n", {rootDir: root}),
        (error) => error instanceof AtomicWriteError && error.code === "UNSAFE_PATH",
    );
});

it("CLI persists source, saves and validates a plan without sidecar", () => {
    const root = temporaryRepository();
    const sourceFile = path.join(root, "source-input.json");
    const planFile = path.join(root, "plan-input.json");
    fs.writeFileSync(sourceFile, JSON.stringify(source()), "utf8");
    const sourceScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../.agents/skills/task-plan/scripts/source.mjs");
    const storeScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../.agents/skills/task-plan/scripts/store.mjs");
    const validateScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../.agents/skills/task-plan/scripts/validate.mjs");
    const persisted = spawnSync(process.execPath, [sourceScript, "persist", "--input", sourceFile, "--root", root], {encoding: "utf8"});
    assert.equal(persisted.status, 0, persisted.stderr);

    fs.writeFileSync(planFile, JSON.stringify(saveInput(root)), "utf8");
    const saved = spawnSync(process.execPath, [storeScript, "save", "--input", planFile], {encoding: "utf8"});
    assert.equal(saved.status, 0, saved.stderr);
    const savedResult = JSON.parse(saved.stdout);
    assert.equal(savedResult.status, "blocked");
    assert.equal(savedResult.blocked_reason, "review_pending");
    const decisionFile = path.join(root, "decision.json");
    fs.writeFileSync(decisionFile, JSON.stringify(boundFinishReady(savedResult)), "utf8");
    const recorded = spawnSync(process.execPath, [storeScript, "record-review", "--file", savedResult.plan_path, "--input", decisionFile, "--root", root], {encoding: "utf8"});
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.equal(JSON.parse(recorded.stdout).status, "ready");

    const validated = spawnSync(process.execPath, [
        validateScript,
        "validate",
        "--file",
        path.join(root, savedResult.plan_path),
        "--root",
        root,
    ], {encoding: "utf8"});
    assert.equal(validated.status, 0, validated.stderr);
    assert.equal(JSON.parse(validated.stdout).valid, true);
});

it("CLI store save stays compact by default and a separate load reads the full document", () => {
    const root = temporaryRepository();
    try {
        prepareSource(root);
        const storeScript = path.join(ROOT, ".agents/skills/task-plan/scripts/store.mjs");
        const planFile = path.join(root, "plan-input.json");
        fs.writeFileSync(planFile, JSON.stringify(saveInput(root)), "utf8");

        const saved = spawnSync(process.execPath, [storeScript, "save", "--input", planFile], {encoding: "utf8"});
        assert.equal(saved.status, 0, saved.stderr);
        const compact = JSON.parse(saved.stdout);
        assert.equal(compact.ok, true);
        assert.equal(compact.status, "blocked");
        assert.equal(compact.blocked_reason, "review_pending");
        assert.equal(compact.previous_sha256, null);
        assert.equal(compact.revision, 1);
        assert.match(compact.content_sha256, /^[a-f0-9]{64}$/);
        assert.equal(typeof compact.plan_path, "string");
        assert.equal(Object.hasOwn(compact, "markdown"), false);
        assert.equal(saved.stdout.includes("## Work packages"), false);

        const verboseSource = normalizeUserInput({
            identity: "owner/repository#777",
            title: "Verbose save",
            body: "Save with full output.",
        }, {fetched_at: NOW});
        persistSource(verboseSource, {repoRoot: root});
        const verbosePlanFile = path.join(root, "verbose-plan-input.json");
        fs.writeFileSync(verbosePlanFile, JSON.stringify({
            ...saveInput(root),
            source_identity: verboseSource.identity,
        }), "utf8");
        const verbose = spawnSync(process.execPath, [storeScript, "save", "--input", verbosePlanFile, "--verbose"], {encoding: "utf8"});
        assert.equal(verbose.status, 0, verbose.stderr);
        assert.equal(JSON.parse(verbose.stdout).markdown.includes("## Work packages"), true);

        const loaded = spawnSync(process.execPath, [
            storeScript,
            "load",
            "--source-identity", source().identity,
            "--root", root,
        ], {encoding: "utf8"});
        assert.equal(loaded.status, 0, loaded.stderr);
        const full = JSON.parse(loaded.stdout);
        assert.equal(full.markdown.includes("## Work packages"), true);
        assert.equal(full.content_sha256, compact.content_sha256);
    } finally {
        fs.rmSync(root, {force: true, recursive: true});
    }
});

it("CLI validate returns a compact projection and full payload with --verbose", () => {
    const root = temporaryRepository();
    try {
        prepareSource(root);
        const validateScript = path.join(ROOT, ".agents/skills/task-plan/scripts/validate.mjs");
        const saved = savePlan(saveInput(root), {now: NOW, verbose: true});
        const planFile = path.join(root, saved.paths.draft_path);

        const pending = spawnSync(process.execPath, [validateScript, "validate", "--file", planFile, "--root", root], {encoding: "utf8"});
        assert.equal(pending.status, 0, pending.stderr);
        assert.equal(JSON.parse(pending.stdout).status, "blocked");
        assert.equal(JSON.parse(pending.stdout).blocked_reason, "review_pending");
        recordReady(root, saved);

        const compact = spawnSync(process.execPath, [validateScript, "validate", "--file", planFile, "--root", root], {encoding: "utf8"});
        assert.equal(compact.status, 0, compact.stderr);
        const compactResult = JSON.parse(compact.stdout);
        assert.equal(compactResult.valid, true);
        assert.equal(compactResult.status, "ready");
        assert.equal(compactResult.blocked_reason, null);
        assert.match(compactResult.content_sha256, /^[a-f0-9]{64}$/);
        assert.equal(Object.hasOwn(compactResult, "packages"), false);
        assert.equal(Object.hasOwn(compactResult, "questions"), false);

        const verbose = spawnSync(process.execPath, [validateScript, "validate", "--file", planFile, "--root", root, "--verbose"], {encoding: "utf8"});
        assert.equal(verbose.status, 0, verbose.stderr);
        const verboseResult = JSON.parse(verbose.stdout);
        assert.equal(Array.isArray(verboseResult.packages), true);
        assert.deepEqual(verboseResult.packages.map((record) => record.id), ["WP1"]);
    } finally {
        fs.rmSync(root, {force: true, recursive: true});
    }
});

it("normalizes a conversational source through stdin before persisting it", () => {
    const root = temporaryRepository();
    try {
        const sourceScript = path.join(ROOT, ".agents/skills/task-plan/scripts/source.mjs");
        const storeScript = path.join(ROOT, ".agents/skills/task-plan/scripts/store.mjs");
        const conversation = JSON.stringify({title: "Conversation task", body: "Implement point one."});

        const normalized = spawnSync(process.execPath, [sourceScript, "normalize-user", "--input", "-"], {
            cwd: root,
            input: `${conversation}\n`,
            encoding: "utf8",
        });
        assert.equal(normalized.status, 0, normalized.stderr);
        const normalizedSource = JSON.parse(normalized.stdout);
        assert.equal(normalizedSource.source_kind, "user-input");

        const persisted = spawnSync(process.execPath, [sourceScript, "persist", "--input", "-", "--root", root], {
            cwd: root,
            input: normalized.stdout,
            encoding: "utf8",
        });
        assert.equal(persisted.status, 0, persisted.stderr);
        const persistedSource = JSON.parse(persisted.stdout);
        assert.match(persistedSource.source_identity, /^user-input:/);
        assert.equal(fs.existsSync(path.join(root, persistedSource.source_artifact)), true);

        const saved = spawnSync(process.execPath, [storeScript, "save", "--input", "-"], {
            cwd: root,
            input: `${JSON.stringify({
                repo_root: root,
                source_identity: persistedSource.source_identity,
                markdown_body: completePlanBody(),
                context: null,
            })}\n`,
            encoding: "utf8",
        });
        assert.equal(saved.status, 0, saved.stderr);
        assert.equal(JSON.parse(saved.stdout).status, "blocked");
    } finally {
        fs.rmSync(root, {force: true, recursive: true});
    }
});

it("prints source and store CLI help without inputs or side effects", () => {
    const root = temporaryRepository();
    try {
        const sourceScript = path.join(ROOT, ".agents/skills/task-plan/scripts/source.mjs");
        const storeScript = path.join(ROOT, ".agents/skills/task-plan/scripts/store.mjs");
        const cases = [
            {
                script: sourceScript,
                helpArgs: [["--help"], ["-h"], ["persist", "--help"], ["normalize-file", "-h"]],
                literals: ["normalize-file", "normalize-user", "normalize-github", "persist", "validate", "--input -", "never writes a source artifact"],
            },
            {
                script: storeScript,
                helpArgs: [["--help"], ["-h"], ["save", "--help"], ["load", "-h"]],
                literals: ["save", "load", "paths", "complete-wp", "repo_root", "--root", "never changes a plan"],
            },
        ];

        const helpCases = cases.flatMap(({script, literals, helpArgs}) => helpArgs.map((args) => ({args, literals, script})));
        for (const {args, literals, script} of helpCases) {
            const result = spawnSync(process.execPath, [script, ...args], {cwd: root, encoding: "utf8"});
            assert.equal(result.status, 0, `${script} ${args.join(" ")}\n${result.stderr}`);
            assert.equal(result.stderr, "");
            for (const literal of literals) {
                assert.match(result.stdout, new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${script} ${args.join(" ")} missing ${literal}`);
            }
        }

        assert.equal(fs.existsSync(path.join(root, "var")), false);
        assert.deepEqual(fs.readdirSync(path.join(root, "docs", "plans")), []);
    } finally {
        fs.rmSync(root, {force: true, recursive: true});
    }
});

it("validation can run directly against persisted evidence", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = recordReady(root, savePlan(saveInput(root), {now: NOW, verbose: true}));
    const validation = validatePlanDocument(saved.markdown, {repoRoot: root});
    assert.equal(validation.valid, true);
    assert.equal(validation.status, "ready");
    assert.match(saved.metadata.source_sha256, /^[a-f0-9]{64}$/);
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(root, saved.metadata.source_artifact))).digest("hex"), saved.metadata.source_sha256);
});

it("projects a compact default save result and exposes the full document on request", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const compact = savePlan(saveInput(root), {now: NOW});

    assert.equal(compact.ok, true);
    assert.equal(compact.status, "blocked");
    assert.equal(compact.blocked_reason, "review_pending");
    assert.equal(compact.changed, true);
    assert.equal(compact.plan_id, savedPlanId(root));
    assert.equal(compact.revision, 1);
    assert.match(compact.content_sha256, /^[a-f0-9]{64}$/);
    assert.equal(typeof compact.plan_path, "string");
    assert.deepEqual(compact.changed_sections.length > 0, true);
    assert.deepEqual(compact.changed_work_packages, ["WP1"]);
    assert.deepEqual(compact.errors, []);
    assert.deepEqual(compact.warnings, []);
    assert.equal(Object.hasOwn(compact, "markdown"), false);
    assert.equal(Object.hasOwn(compact, "validation"), false);
    assert.equal(JSON.stringify(compact).includes("## Work packages"), false);
    assert.equal(JSON.stringify(compact).includes("Goal: Implement the requested behavior."), false);

    const verbose = savePlan(saveInput(root, {
        markdown_body: completePlanBody({goal: "Explicit full read."}),
        ...updateToken(compact),
    }), {now: "2026-08-24T12:05:00.000Z", verbose: true});
    assert.match(verbose.markdown, /Goal: Explicit full read\./);
    assert.equal(verbose.metadata.revision, 2);
    assert.equal(verbose.content_sha256, contentHash(verbose.markdown));
});

it("returns the canonical content hash consistently across save, load and no-op", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = savePlan(saveInput(root), {now: NOW});
    const loaded = loadPlan({repoRoot: root, sourceIdentity: source().identity});
    const repeated = savePlan(saveInput(root, {
        markdown_body: parsePlanDocument(loaded.markdown).body,
        ...updateToken(saved),
    }), {now: "2026-08-24T12:05:00.000Z"});

    assert.equal(saved.content_sha256, contentHash(loaded.markdown));
    assert.equal(loaded.content_sha256, contentHash(loaded.markdown));
    assert.equal(repeated.content_sha256, saved.content_sha256);
    assert.equal(repeated.changed, false);
    assert.equal(repeated.revision, saved.revision);
});

it("projects complete-wp without the Markdown body and reports the changed package", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const saved = recordReady(root, savePlan(saveInput(root), {now: NOW}), {});
    const completed = completeWorkPackage({
        repoRoot: root,
        planPath: saved.plan_path,
        wpId: "WP1",
        evidence: "focused unit test passed",
    }, {now: NOW});

    assert.equal(completed.ok, true);
    assert.equal(completed.changed, true);
    assert.equal(completed.revision, 2);
    assert.equal(completed.status, "ready");
    assert.equal(completed.previous_sha256, saved.content_sha256);
    assert.match(completed.content_sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(completed.changed_work_packages, ["WP1"]);
    assert.equal(Object.hasOwn(completed, "markdown"), false);
    assert.equal(JSON.stringify(completed).includes("## Execution"), false);
});

function savedPlanId(root) {
    return loadPlan({repoRoot: root, sourceIdentity: source().identity}).metadata.plan_id;
}

it("keeps product notes non-blocking while open questions still block", () => {
    const root = temporaryRepository();
    prepareSource(root);
    const notes = [
        "- N1 [note]: Row click target; koszt: unpredictable result; podstawa: hipoteza; kierunek: confirm with the product owner.",
    ].join("\n");
    const ready = recordReady(root, savePlan(saveInput(root, {markdown_body: completePlanBody({decisions: notes})}), {now: NOW, verbose: true}));
    const readyValidation = validatePlanDocument(ready.markdown, {repoRoot: root});
    assert.equal(readyValidation.valid, true, readyValidation.errors.join("\n"));
    assert.equal(readyValidation.status, "ready");

    const blocked = validatePlanDocument(
        ready.markdown.replace(notes, `${notes}\n- Q1 [open]: Keep, reformulate, or exclude the row click?`),
        {repoRoot: root},
    );
    assert.equal(blocked.status, "blocked");
});
