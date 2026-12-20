import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {afterEach, it} from "vitest";

import {normalizeGitHubIssue, normalizeUserInput, normalizeFileSource, persistSource, buildPlanId} from "../../../.agents/skills/task-plan/scripts/source.mjs";
import {assessPublication, bindPublication, checkAssessment, checkPublication, loadPublication, publishPlan, refreshCommitPublication, renderIssueIndex, renderPublication, selectCommitPublication, updatePublication} from "../../../.agents/skills/task-plan/scripts/publish.mjs";
import {writeFileAtomic} from "../../../.agents/skills/task-plan/scripts/atomic-file.mjs";
import {PUBLICATION_RULES_VERSION} from "../../../.agents/skills/_shared/scripts/task-plan/publication.mjs";

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) { fs.rmSync(root, {recursive: true, force: true}); } });

function fixture(kind = "user") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "publication-"));
    roots.push(root);
    assert.equal(spawnSync("git", ["init", "--quiet"], {cwd: root}).status, 0);
    fs.mkdirSync(path.join(root, "docs/plans"), {recursive: true});
    fs.writeFileSync(path.join(root, "input.md"), "File input");
    const normalizedSource = kind === "github" ? normalizeGitHubIssue({owner: "owner", repo: "repo", issue: 123, body: "Work"})
        : kind === "file" ? normalizeFileSource({repoRoot: root, filePath: "input.md"})
            : normalizeUserInput({body: "Work"});
    const persisted = persistSource(normalizedSource, {repoRoot: root});
    const planId = buildPlanId(normalizedSource.identity);
    const planPath = `docs/plans/${planId}.md`;
    fs.writeFileSync(path.join(root, planPath), `---\nplan_id: "${planId}"\nsource_identity: "${normalizedSource.identity}"\nsource_artifact: "var/agent/task-plan/${planId}/source.json"\nsource_sha256: "${persisted.sha256}"\n---\n# Example\n\n## Execution\n\n- [x] WP1 — 2026-10-01 — focused check passed\n`);
    fs.mkdirSync(path.join(root, "var/agent/plan-execute"), {recursive: true});
    fs.writeFileSync(path.join(root, "var/agent/plan-execute/last-plan.txt"), `${planPath}\n`);
    return {repoRoot: root, planPath};
}

const empty = () => ({confirm_current_inputs: true, sources: [], summaries: [], replacements: [], materials: []});
const issueUrl = "https://github.com/owner/repo/issues/123";
const bind = (options) => bindPublication({...options, issueUrl});
const load = (options) => loadPublication(options);
const outputName = (options) => load(options).record?.output ?? "plan.md";
const current = (options) => { const {context, record} = load(options); return checkAssessment(context, record); };
function setTitle(options, title) {
    const file = path.join(options.repoRoot, options.planPath);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^# .*$/m, `# ${title}`));
}
function report(options, filename = "var/receipts/WP1-report.md", content = "Reason for the compromise.") {
    fs.mkdirSync(path.dirname(path.join(options.repoRoot, filename)), {recursive: true});
    fs.writeFileSync(path.join(options.repoRoot, filename), content);
    return filename;
}
function source(filename, disposition = "summary") {
    return {path: filename, disposition, status: "current", reason: "Unique rationale"};
}
function material(filename, overrides = {}) {
    return {name: "rationale.md", source_path: filename, kind: "report", duplicate: false,
        available_in_project: false, technical: false, text: "Detailed rationale", status: "current", source_paths: [filename],
        justification: {essential: "Explains the decision", unique: "Not in project or upstream", summary_insufficient: "Detailed table is necessary"}, ...overrides};
}
function registryPath(options, issue = {owner: "owner", repo: "repo", number: 123}) {
    return path.join(options.repoRoot, "var/agent/task-plan/.publication-issues", `${issue.owner}--${issue.repo}--${issue.number}.json`);
}
function readRegistry(options, issue) {
    return JSON.parse(fs.readFileSync(registryPath(options, issue), "utf8"));
}
function addPlan(root, normalizedSource, title) {
    const persisted = persistSource(normalizedSource, {repoRoot: root});
    const planId = buildPlanId(normalizedSource.identity);
    const planPath = `docs/plans/${planId}.md`;
    fs.writeFileSync(path.join(root, planPath), `---\nplan_id: "${planId}"\nsource_identity: "${normalizedSource.identity}"\nsource_artifact: "var/agent/task-plan/${planId}/source.json"\nsource_sha256: "${persisted.sha256}"\n---\n# ${title}\n\n## Execution\n\n- [x] WP1 — 2026-10-01 — focused check passed\n`);
    return {repoRoot: root, planPath, planId};
}
function addUserPlan(root, title, identity) {
    return addPlan(root, normalizeUserInput({body: `Work: ${identity}`, identity}), title);
}
function addGitHubPlan(root, owner, repo, issue) {
    return addPlan(root, normalizeGitHubIssue({owner, repo, issue, body: "Work"}), "Issue plan");
}

it("bind requires an explicit full URL and rejects a different GitHub source without writes", () => {
    const options = fixture("github");
    for (const value of ["123", "owner/repo#123", "https://github.com/owner/else/issues/123", "https://github.com/owner/repo/issues/124"]) {
        assert.throws(() => bindPublication({...options, issueUrl: value}));
        assert.equal(load(options).record, null);
    }
    assert.equal(bind(options).record.issue.url, issueUrl);
    const before = fs.readFileSync(load(options).context.recordPath);
    assert.throws(() => bindPublication({...options, issueUrl: "https://github.com/other/repo/issues/123"}));
    assert.deepEqual(fs.readFileSync(load(options).context.recordPath), before);
});

it("bind/assess support file and user plans, explicit empty selection and leave plan and pointer unchanged", () => {
    for (const kind of ["file", "user"]) {
        const options = fixture(kind);
        const before = fs.readFileSync(path.join(options.repoRoot, options.planPath));
        const pointer = fs.readFileSync(path.join(options.repoRoot, "var/agent/plan-execute/last-plan.txt"));
        bind(options);
        assert.throws(() => assessPublication({...options, input: {confirm_current_inputs: true}}));
        assert.throws(() => assessPublication({...options, input: {...empty(), confirm_current_inputs: false}}));
        assessPublication({...options, input: empty()});
        assert.equal(current(options).current, true);
        assert.deepEqual(fs.readFileSync(path.join(options.repoRoot, options.planPath)), before);
        assert.deepEqual(fs.readFileSync(path.join(options.repoRoot, "var/agent/plan-execute/last-plan.txt")), pointer);
        const recordFile = load(options).context.recordPath;
        const mtime = fs.statSync(recordFile).mtimeMs;
        assessPublication({...options, input: empty()});
        bind(options);
        assert.equal(fs.statSync(recordFile).mtimeMs, mtime);
        fs.copyFileSync(path.join(options.repoRoot, options.planPath), path.join(options.repoRoot, "docs/plans/renamed.md"));
        assert.throws(() => bind({...options, planPath: "docs/plans/renamed.md"}), {code: "NON_CANONICAL_PLAN_PATH"});
    }
});

it("hashes all evaluated reports including omitted duplicates and confirms unchanged ready text for new hashes", () => {
    const options = fixture();
    const filename = report(options);
    const duplicate = report(options, "var/receipts/WP1-duplicate.md");
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), `\nReceipt: [report](../../../${filename}) and \`${duplicate}\`.\n`);
    bind(options);
    assert.throws(() => assessPublication({...options, input: empty()}), {code: "ASSESSMENT_SOURCE_REQUIRED"});
    const input = {...empty(), sources: [source(filename), source(duplicate, "omitted")],
        summaries: [{text: "The bounded compromise is intentional.", status: "current", source_paths: [filename], wp_id: "WP1"}]};
    assessPublication({...options, input});
    assert.equal(current(options).current, true);
    fs.appendFileSync(path.join(options.repoRoot, duplicate), " Changed duplicate");
    assert.equal(current(options).current, false);
    assessPublication({...options, input});
    assert.equal(current(options).current, true);
    assert.equal(load(options).record.assessment.selection.summaries[0].text, input.summaries[0].text);
    fs.appendFileSync(path.join(options.repoRoot, filename), " Changed source");
    assert.equal(current(options).current, false);
    fs.unlinkSync(path.join(options.repoRoot, filename));
    assert.match(current(options).reasons.join(), /source unavailable/);
});

it("invalidates on any plan bytes, selection and publication rule changes even with a completed WP", () => {
    const options = fixture();
    bind(options);
    assessPublication({...options, input: empty()});
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), "\nA new shared decision.\n");
    assert.match(current(options).reasons.join(), /plan changed/);
    assessPublication({...options, input: empty()});
    const {context, record} = load(options);
    record.assessment.selection.summaries.push({text: "Unconfirmed edit", status: "current", source_paths: []});
    fs.writeFileSync(context.recordPath, JSON.stringify(record));
    assert.match(current(options).reasons.join(), /selection changed/);
    assessPublication({...options, input: empty()});
    const next = load(options).record;
    next.rules_version = 0;
    fs.writeFileSync(context.recordPath, JSON.stringify(next));
    assert.match(current(options).reasons.join(), /rules changed/);
});

it("requires all three material exceptions and rejects duplicates, norms, technical paths and output collisions", () => {
    const options = fixture();
    const filename = report(options);
    bind(options);
    const input = {...empty(), sources: [source(filename, "material")], materials: [material(filename)]};
    assessPublication({...options, input});
    for (const overrides of [{duplicate: true}, {technical: true}, {available_in_project: true}, {kind: "standard"},
        {justification: {essential: "yes", unique: "yes"}}, ...["plan.md", "PLAN.md", "README.md", "../escape.md", "sub/file.md", "plan.original.md"].map((name) => ({name}))]) {
        assert.throws(() => assessPublication({...options, input: {...input, materials: [material(filename, overrides)]}}));
    }
    assert.throws(() => assessPublication({...options, input: {...input, materials: [material(filename), material(filename, {name: "Rationale.md"})]}}));
    const technical = report(options, "var/agent/qa-run/report.md");
    assert.throws(() => assessPublication({...options, input: {...empty(), sources: [source(technical, "material")], materials: [material(technical)]}}), {code: "INVALID_MATERIAL"});
});

it("preserves publisher hashes and unresolved intent across bind/assess, and applies common lock/base checks", () => {
    const options = fixture();
    bind(options);
    const {context} = load(options);
    const outputs = {"plan.md": "publisher hash"};
    const intent = {outputs: {"plan.md": "pending hash"}};
    const previous = updatePublication(context, (record) => ({...record, outputs, intent}));
    assessPublication({...options, input: empty()});
    bind(options);
    assert.deepEqual(load(options).record.outputs, outputs);
    assert.deepEqual(load(options).record.intent, intent);
    assert.throws(() => assessPublication({...options, input: empty(), expectedBase: previous.base}), {code: "PUBLICATION_CONFLICT"});
    fs.writeFileSync(`${context.recordPath}.lock`, "another writer");
    assert.throws(() => assessPublication({...options, input: empty()}), {code: "PUBLICATION_LOCKED"});
    fs.unlinkSync(`${context.recordPath}.lock`);
    const fresh = load(options).context;
    assert.throws(() => updatePublication(fresh, (record) => {
        fs.appendFileSync(fresh.absolute, "\nchanged concurrently\n");
        return record;
    }), {code: "PUBLICATION_CONFLICT"});
});

it("CLI help is nonmutating and bind/assess/check use the shared facade", () => {
    const options = fixture();
    const cli = path.resolve(".agents/skills/task-plan/scripts/publish.mjs");
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], {cwd: options.repoRoot, encoding: "utf8"});
    assert.equal(run("--help").status, 0);
    assert.equal(load(options).record, null);
    assert.equal(run("bind", "--path", options.planPath, "--issue", issueUrl).status, 0);
    const result = spawnSync(process.execPath, [cli, "assess", "--path", options.planPath, "--input", "-"], {
        cwd: options.repoRoot, encoding: "utf8", input: JSON.stringify(empty()),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(run("check", "--path", options.planPath).status, 0);
});

function render(options, projectFiles = [], siblings = {}) {
    const {context, record} = load(options);
    return renderPublication({markdown: context.loaded.markdown, record, projectFiles, siblings,
        sourceContents: Object.fromEntries(record.assessment.sources.map((entry) => [entry.path, fs.readFileSync(path.join(options.repoRoot, entry.path), "utf8")]))});
}

it("renders unstarted, partial and completed states faithfully with stable identity and no tooling metadata", () => {
    for (const progress of ["- [ ] WP1\n- [ ] WP2", "- [x] WP1 — 2026-10-01 — Narrow test passed\n- [ ] WP2", "- [x] WP1 — 2026-10-01 — Narrow test passed\n- [x] WP2 — 2026-10-02 — Review accepted"]) {
        const options = fixture();
        const file = path.join(options.repoRoot, options.planPath);
        const front = fs.readFileSync(file, "utf8").split("# Example")[0];
        const body = `# Example\n\n## Execution\n\n<details>\n<summary>Progress</summary>\n\n${progress}\n\n</details>\n\n## Scope\n\nPreserve the bounded scope, criteria and świadomy kompromis.\n\n## Work packages\n\n### WP1 — Work\n\n- Goal: Correct result.\n- Acceptance criteria: Scope remains bounded.\n- Estimated size: medium\n- Difficulty: v2\n  - Level: hard\n  - Rationale: Internal reason\n    private continuation\n\n    second private paragraph\n- Verification: v1\n  - Durable tests: none\n  - One-off checks: Focused checks.\n\n### WP2 — Next\n\n- Scope: Next result.\n-  Difficulty: v2\n  - Level: simple\n  - Rationale: Private second rating.\n- Acceptance criteria: Next result visible.\n\n## Decisions and open questions\n\nD1: Intentional compromise.\n\n## Risks and discovery debt\n\nBounded risk.\n\n## Execution environment\n\n- Default model: hidden\n- Default reasoning: high\n`;
        fs.writeFileSync(file, front + body);
        bind(options);
        assessPublication({...options, input: empty()});
        const outputs = render(options);
        const snapshot = outputName(options);
        assert.deepEqual(Object.keys(outputs), [snapshot]);
        assert.ok(outputs[snapshot].includes(progress));
        for (const value of ["Preserve the bounded scope, criteria and świadomy kompromis.", "- Acceptance criteria: Scope remains bounded.", "- Verification: v1\n  - Durable tests: none\n  - One-off checks: Focused checks.", "- Acceptance criteria: Next result visible.", "D1: Intentional compromise.", "Bounded risk.", issueUrl]) {
            assert.ok(outputs[snapshot].includes(value));
        }
        assert.doesNotMatch(outputs[snapshot], /source_sha256|source_artifact|Default model|Difficulty|private continuation|second private paragraph|Private second rating|Internal reason|Estimated size|Execution environment/);
        assert.deepEqual(render(options), outputs);
    }
});

it("replaces assessed local reports in Markdown, reference links, HTML and plain text without deleting rationale", () => {
    const options = fixture();
    const filename = report(options);
    const file = path.join(options.repoRoot, options.planPath);
    fs.appendFileSync(file, `\n## Work packages\n\n### WP1 — Work\n\nReason stays: [receipt](../../${filename}).\n[receipt again][local]\n[local]: ../../${filename}\n<a href="../../${filename}">receipt</a>\n<a href=../../${filename}>receipt</a>\nTrace: \`${filename}\`.\nTooling [proof](../../var/agent/context/manifest.json).\n`);
    bind(options);
    const replacement = {reference: filename, text: "Exact unique compromise — no new verification claimed.", status: "current", source_paths: [filename]};
    assessPublication({...options, input: {...empty(), sources: [source(filename)], replacements: [replacement]}});
    const result = render(options)[outputName(options)];
    assert.match(result, /Reason stays: Exact unique compromise/);
    assert.equal(result.split(replacement.text).length - 1, 5);
    assert.ok(result.includes(`Trace: ${replacement.text}.`));
    assert.doesNotMatch(result, /var\/|manifest\.json|href=|\[local\]:/);
    assert.match(result, /Tooling proof/);
});

it("rebases project/upstream links, handles definitions across fences, and preserves fenced examples", () => {
    const options = fixture();
    const file = path.join(options.repoRoot, options.planPath);
    fs.appendFileSync(file, '\n[code](../../src/Example.mjs)\n[docs][d]\n<a href="../guide.md">Guide</a>\n```md\n[example](var/local/sample.md)\n```\n[d]: ../guide.md\nProfile: `.agents/profiles/local.md`\n');
    bind(options);
    assessPublication({...options, input: {...empty(), replacements: [{reference: ".agents/profiles/local.md", text: "[Profile](https://github.com/owner/upstream/blob/main/profile.md)", status: "current", source_paths: []}]}});
    const result = render(options, ["src/Example.mjs", "docs/guide.md"])[outputName(options)];
    assert.match(result, /\[code\]\(\.\.\/\.\.\/\.\.\/src\/Example\.mjs\)/);
    assert.match(result, /\[d\]: \.\.\/\.\.\/guide\.md/);
    assert.match(result, /href="\.\.\/\.\.\/guide\.md"/);
    assert.match(result, /```md\n\[example\]\(var\/local\/sample\.md\)\n```/);
    assert.match(result, /https:\/\/github.com\/owner\/upstream/);
});

it("requires explicit history on reopened work and keeps original result dates", () => {
    const options = fixture();
    const file = path.join(options.repoRoot, options.planPath);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/- \[x\] WP1[^\n]+/, "- [ ] WP1") + "\n## Work packages\n\n### WP1 — Work\n\n- Acceptance criteria: Revised result.\n");
    bind(options);
    const summary = {text: "2026-10-01 — original check passed for earlier criteria.", status: "current", source_paths: [], wp_id: "WP1"};
    assessPublication({...options, input: {...empty(), summaries: [summary]}});
    assert.throws(() => render(options), {code: "ASSESSMENT_REOPENED_WP"});
    assessPublication({...options, input: {...empty(), summaries: [{...summary, status: "historical"}]}});
    const result = render(options)[outputName(options)];
    assert.match(result, /- \[ \] WP1/);
    assert.match(result, /\[historical\] 2026-10-01 — original check passed for earlier criteria/);
    assert.match(result, /Revised result/);
});

it("emits only a selected exceptional material and refuses unknown local references or changed source bytes", () => {
    const options = fixture();
    const filename = report(options, "var/receipts/decision-report.md", "# Essential reasoning\n\nUnique result.\n");
    bind(options);
    assessPublication({...options, input: {...empty(), sources: [source(filename, "material")], materials: [material(filename)]}});
    const result = render(options);
    const snapshot = outputName(options);
    assert.deepEqual(Object.keys(result), [snapshot, "rationale.md"]);
    assert.equal(result["rationale.md"], "# Essential reasoning\n\nUnique result.\n");
    assert.match(result[snapshot], /\[rationale.md\]\(rationale.md\) — Detailed rationale Explains the decision/);
    fs.appendFileSync(path.join(options.repoRoot, filename), "Changed");
    assert.throws(() => render(options), {code: "ASSESSMENT_STALE"});
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), "\n[Unknown](../../var/unknown.md)\n");
    assessPublication({...options, input: empty()});
    assert.throws(() => render(options), {code: "UNRESOLVED_REFERENCE"});
});

it("renders without validator-only source/context artifacts and ignores report paths used solely in fenced examples", () => {
    const options = fixture("file");
    const file = path.join(options.repoRoot, options.planPath);
    fs.appendFileSync(file, "\n```md\nExample var/receipts/WP1-report.md\n```\n");
    const sourceFile = path.join(options.repoRoot, "var/agent/task-plan", path.basename(file, ".md"), "source.json");
    fs.unlinkSync(sourceFile);
    bind(options);
    assessPublication({...options, input: empty()});
    const result = render(options)[outputName(options)];
    assert.match(result, /Snapshot — kopia do czytania, nie plan wykonawczy/);
    assert.match(result, /2026-10-01 — focused check passed/);
    assert.match(result, /```md\nExample var\/receipts\/WP1-report.md\n```/);
});

function preparedPublication() {
    const options = fixture();
    bind(options);
    assessPublication({...options, input: empty()});
    return options;
}
function target(options, name = outputName(options)) { return path.join(options.repoRoot, "docs/plans/issue-123", name); }

it("publishes idempotently without writes, staging or changes to canonical bytes and pointer; check is read-only", () => {
    const options = preparedPublication();
    const planBefore = fs.readFileSync(path.join(options.repoRoot, options.planPath));
    const pointerPath = path.join(options.repoRoot, "var/agent/plan-execute/last-plan.txt");
    const pointerBefore = fs.readFileSync(pointerPath);
    const recordFile = load(options).context.recordPath;
    const recordBefore = fs.readFileSync(recordFile);
    assert.deepEqual(checkPublication(options).changed, [outputName(options), "README.md"]);
    assert.equal(fs.existsSync(target(options)), false);
    assert.deepEqual(fs.readFileSync(recordFile), recordBefore);
    assert.deepEqual(publishPlan(options).changed, [outputName(options), "README.md"]);
    const mtime = fs.statSync(target(options)).mtimeMs;
    const bytes = fs.readFileSync(target(options));
    const readmeMtime = fs.statSync(target(options, "README.md")).mtimeMs;
    const readmeBytes = fs.readFileSync(target(options, "README.md"));
    const recordMtime = fs.statSync(recordFile).mtimeMs;
    assert.equal(publishPlan({...options, writeAtomic() { assert.fail("No writes expected"); }}).unchanged, true);
    assert.deepEqual(fs.readFileSync(target(options)), bytes);
    assert.equal(fs.statSync(target(options)).mtimeMs, mtime);
    assert.deepEqual(fs.readFileSync(target(options, "README.md")), readmeBytes);
    assert.equal(fs.statSync(target(options, "README.md")).mtimeMs, readmeMtime);
    assert.equal(fs.statSync(recordFile).mtimeMs, recordMtime);
    assert.deepEqual(fs.readFileSync(path.join(options.repoRoot, options.planPath)), planBefore);
    assert.deepEqual(fs.readFileSync(pointerPath), pointerBefore);
    assert.equal(spawnSync("git", ["diff", "--cached", "--name-only"], {cwd: options.repoRoot, encoding: "utf8"}).stdout, "");
});

it("refuses manual edits, missing local ownership and a publication bound to another plan/repository", () => {
    const options = preparedPublication();
    publishPlan(options);
    const originalPath = target(options);
    const original = fs.readFileSync(originalPath);
    fs.appendFileSync(target(options), "Manual result edit");
    assert.throws(() => publishPlan(options), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    assessPublication({...options, input: empty()});
    assert.throws(() => publishPlan(options), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    fs.writeFileSync(target(options), original);
    fs.unlinkSync(load(options).context.recordPath);
    assert.throws(() => publishPlan(options), {code: "PUBLICATION_NOT_BOUND"});
    assert.throws(() => bind(options), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    assert.deepEqual(fs.readFileSync(originalPath), original);
    const other = fixture();
    bindPublication({...other, issueUrl: "https://github.com/other/repo/issues/123"});
    assessPublication({...other, input: empty()});
    fs.mkdirSync(path.dirname(target(other)), {recursive: true});
    fs.writeFileSync(target(other), original);
    assert.throws(() => publishPlan(other), {code: "PUBLICATION_OUTPUT_CONFLICT"});
});

it("resumes a first bind by its registered name but refuses a lost record after publication", () => {
    const options = fixture("user");
    const recordPath = load(options).context.recordPath;
    assert.throws(() => bind({...options, outputName: "custom.md", writeAtomic(filename, content, config) {
        if (filename === recordPath) { throw new Error("Interrupted bind"); }
        return writeFileAtomic(filename, content, config);
    }}), /Interrupted bind/);
    assert.equal(bind(options).output, "custom.md");
    assessPublication({...options, input: empty()});
    publishPlan(options);
    const file = target(options);
    const original = fs.readFileSync(file);
    const registry = fs.readFileSync(registryPath(options));
    fs.unlinkSync(recordPath);
    for (const override of [{}, {outputName: "different.md"}]) {
        assert.throws(() => bind({...options, ...override}), {code: "PUBLICATION_OUTPUT_CONFLICT"});
        assert.equal(fs.existsSync(recordPath), false);
        assert.deepEqual(fs.readFileSync(registryPath(options)), registry);
        assert.deepEqual(fs.readFileSync(file), original);
    }
});

it("keeps both names reserved until the owner retries an interrupted rename", () => {
    const owner = fixture("user");
    const other = addUserPlan(owner.repoRoot, "Other", "user-input:other-rename");
    bind({...owner, outputName: "a.md"});
    bind(other);
    assessPublication({...other, input: empty()});
    const recordPath = load(owner).context.recordPath;
    assert.throws(() => bind({...owner, outputName: "b.md", writeAtomic(filename, content, config) {
        if (filename === recordPath) { throw new Error("Interrupted rename"); }
        return writeFileAtomic(filename, content, config);
    }}), /Interrupted rename/);
    const registry = fs.readFileSync(registryPath(owner));
    for (const name of ["a.md", "b.md"]) {
        assert.throws(() => bind({...other, outputName: name}), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    }
    assert.throws(() => publishPlan(other), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    assert.deepEqual(fs.readFileSync(registryPath(owner)), registry);
    assert.equal(bind({...owner, outputName: "b.md"}).output, "b.md");
    assert.equal(bind({...other, outputName: "a.md"}).output, "a.md");
});

it("fails before output writes on changed/missing sources, rules, selection and plan, including reopened WP", () => {
    const options = preparedPublication();
    const filename = report(options);
    const input = {...empty(), sources: [source(filename, "omitted")]};
    assessPublication({...options, input});
    publishPlan(options);
    const before = fs.readFileSync(target(options));
    fs.appendFileSync(path.join(options.repoRoot, filename), "Changed");
    assert.throws(() => publishPlan(options), {code: "ASSESSMENT_STALE"});
    fs.unlinkSync(path.join(options.repoRoot, filename));
    assert.throws(() => publishPlan(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input: empty()});
    const {context, record} = load(options);
    record.rules_version = 0;
    fs.writeFileSync(context.recordPath, JSON.stringify(record));
    assert.throws(() => publishPlan(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input: empty()});
    const changed = load(options).record;
    changed.assessment.selection.summaries.push({text: "New selection", status: "current", source_paths: []});
    fs.writeFileSync(context.recordPath, JSON.stringify(changed));
    assert.throws(() => publishPlan(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input: empty()});
    fs.writeFileSync(context.absolute, fs.readFileSync(context.absolute, "utf8").replace(/- \[x\] WP1[^\n]+/, "- [ ] WP1"));
    assert.throws(() => publishPlan(options), {code: "ASSESSMENT_STALE"});
    assert.deepEqual(fs.readFileSync(target(options)), before);
    assessPublication({...options, input: empty()});
    publishPlan(options);
    assert.match(fs.readFileSync(target(options), "utf8"), /- \[ \] WP1/);
});

it("rejects ignored outputs, secrets and output/source symlinks before publishing", () => {
    const ignored = preparedPublication();
    fs.writeFileSync(path.join(ignored.repoRoot, ".gitignore"), "/docs/plans/\n");
    assert.throws(() => publishPlan(ignored), {code: "PUBLICATION_IGNORED"});
    assert.equal(fs.existsSync(target(ignored)), false);
    const secret = preparedPublication();
    fs.appendFileSync(path.join(secret.repoRoot, secret.planPath), `\npassword = ${"highly" + "Sensitive" + "SyntheticCredential928374"}\n`);
    assessPublication({...secret, input: empty()});
    assert.throws(() => publishPlan(secret), {code: "PUBLICATION_SECRET"});
    assert.equal(fs.existsSync(target(secret)), false);
    const symlink = preparedPublication();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "publication-outside-"));
    roots.push(outside);
    const unbound = fixture("user");
    fs.symlinkSync(outside, path.dirname(target(unbound, "custom.md")), "dir");
    assert.throws(() => bind({...unbound, outputName: "custom.md"}), /symlinks/);
    assert.equal(load(unbound).record, null);
    assert.equal(fs.existsSync(registryPath(unbound)), false);
    fs.symlinkSync(outside, path.dirname(target(symlink)), "dir");
    assert.throws(() => publishPlan(symlink));
    assert.deepEqual(fs.readdirSync(outside), []);
    const sourceLink = preparedPublication();
    const external = path.join(outside, "report.md");
    fs.writeFileSync(external, "External data");
    fs.symlinkSync(external, path.join(sourceLink.repoRoot, "linked-report.md"));
    assert.throws(() => assessPublication({...sourceLink, input: {...empty(), sources: [source("linked-report.md")]}}));
});

it("preserves deselected and foreign files and publishes all selected materials before replacing plan", () => {
    const options = preparedPublication();
    publishPlan(options);
    const filename = report(options, "var/receipts/decision-report.md", "# Detailed rationale\n");
    assessPublication({...options, input: {...empty(), sources: [source(filename, "material")], materials: [material(filename)]}});
    const written = [];
    publishPlan({...options, writeAtomic(outputFilename, content, config) {
        written.push(path.basename(outputFilename));
        if (outputFilename === target(options)) { assert.equal(fs.existsSync(target(options, "rationale.md")), true); }
        return writeFileAtomic(outputFilename, content, config);
    }});
    assert.ok(written.indexOf("rationale.md") < written.indexOf(outputName(options)));
    const foreign = target(options, "foreign.md");
    fs.writeFileSync(foreign, "Foreign bytes");
    assessPublication({...options, input: empty()});
    publishPlan(options);
    assert.equal(fs.readFileSync(foreign, "utf8"), "Foreign bytes");
    assert.equal(fs.readFileSync(target(options, "rationale.md"), "utf8"), "# Detailed rationale\n");
    assert.doesNotMatch(fs.readFileSync(target(options), "utf8"), /rationale\.md/);
});

it("recovers only recognized partial writes at every record/material/plan boundary", () => {
    for (const failureAt of [1, 2, 3, 4]) {
        const options = preparedPublication();
        const filename = report(options, "var/receipts/decision-report.md", "# Rationale\n");
        assessPublication({...options, input: {...empty(), sources: [source(filename, "material")], materials: [material(filename)]}});
        let writes = 0;
        assert.throws(() => publishPlan({...options, writeAtomic(outputFilename, content, config) {
            if (++writes === failureAt) { throw new Error("Injected I/O failure"); }
            return writeFileAtomic(outputFilename, content, config);
        }}), /Injected I\/O failure/);
        if (fs.existsSync(target(options))) { assert.match(fs.readFileSync(target(options), "utf8"), /^> Snapshot/); }
        publishPlan(options);
        assert.equal(load(options).record.intent, null);
        assert.equal(publishPlan(options).unchanged, true);
    }
    const options = preparedPublication();
    assert.throws(() => publishPlan({...options, writeAtomic(filename, content, config) {
        const result = writeFileAtomic(filename, content, config);
        if (filename === target(options)) { throw new Error("After plan publication"); }
        return result;
    }}));
    assert.ok(load(options).record.intent);
    fs.appendFileSync(target(options), "Unrecognized manual edit");
    assert.throws(() => publishPlan(options), {code: "PUBLICATION_OUTPUT_CONFLICT"});
});

it("blocks a competing publisher and detects input changes immediately before output writes", () => {
    const options = preparedPublication();
    let competing = false;
    publishPlan({...options, writeAtomic(filename, content, config) {
        if (!competing) {
            competing = true;
            assert.throws(() => publishPlan(options), {code: "PUBLICATION_LOCKED"});
        }
        return writeFileAtomic(filename, content, config);
    }});
    const another = preparedPublication();
    assert.throws(() => publishPlan({...another, writeAtomic(filename, content, config) {
        const result = writeFileAtomic(filename, content, config);
        if (filename.endsWith("publication.json")) { fs.appendFileSync(path.join(another.repoRoot, another.planPath), "\nConcurrent new decision\n"); }
        return result;
    }}), {code: "ASSESSMENT_STALE"});
    assert.equal(fs.existsSync(target(another)), false);
});

it("commit preparation refreshes only an explicit binding or the read-only pointer, never scans or re-assesses", () => {
    const options = preparedPublication();
    const pointerPath = path.join(options.repoRoot, "var/agent/plan-execute/last-plan.txt");
    const pointer = fs.readFileSync(pointerPath);
    const selected = selectCommitPublication({repoRoot: options.repoRoot});
    assert.equal(selected.planPath, options.planPath);
    const assessment = load(options).record.assessment;
    const otherSource = normalizeUserInput({body: "Other plan"});
    const otherId = buildPlanId(otherSource.identity);
    fs.writeFileSync(path.join(options.repoRoot, "docs/plans", `${otherId}.md`), "Other local plan must not be inspected");
    const first = refreshCommitPublication({repoRoot: options.repoRoot});
    assert.deepEqual(first.changed, [outputName(options), "README.md"]);
    assert.deepEqual(load(options).record.assessment, assessment);
    assert.deepEqual(fs.readFileSync(pointerPath), pointer);
    assert.deepEqual(fs.readdirSync(path.dirname(target(options))).sort(), [outputName(options), "README.md"].sort());
    assert.equal(refreshCommitPublication({repoRoot: options.repoRoot}).unchanged, true);
    fs.writeFileSync(pointerPath, "broken pointer\n");
    assert.throws(() => refreshCommitPublication({repoRoot: options.repoRoot}), {code: "INVALID_PLAN_POINTER"});
    assert.equal(refreshCommitPublication(options).unchanged, true); // explicit selection overrides pointer
    fs.unlinkSync(pointerPath);
    assert.deepEqual(refreshCommitPublication({repoRoot: options.repoRoot}), {action: "skip", reason: "no-plan-selected"});
    assert.deepEqual(fs.readFileSync(target(options), "utf8").includes("Other local plan"), false);
    const unbound = fixture();
    assert.deepEqual(refreshCommitPublication({repoRoot: unbound.repoRoot}), {action: "skip", reason: "selected-plan-not-bound"});
    assert.throws(() => refreshCommitPublication(unbound), {code: "PUBLICATION_NOT_BOUND"});
});

it("commit preparation stops on stale completed-WP report or changed shared decision, reopen and reclose criteria", () => {
    const options = preparedPublication();
    const filename = report(options);
    const input = {...empty(), sources: [source(filename, "omitted")]};
    assessPublication({...options, input});
    refreshCommitPublication(options);
    fs.appendFileSync(path.join(options.repoRoot, filename), "Report change while checkbox stays completed");
    assert.throws(() => refreshCommitPublication(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input});
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), "\nD1: A changed shared decision.\n");
    assert.throws(() => refreshCommitPublication(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input});
    const file = path.join(options.repoRoot, options.planPath);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/- \[x\] WP1[^\n]+/, "- [ ] WP1"));
    assert.throws(() => refreshCommitPublication(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input});
    refreshCommitPublication(options);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("- [ ] WP1", "- [x] WP1 — 2026-11-01 — Revised criteria check passed") + "\nNew acceptance criteria: revised.\n");
    assert.throws(() => refreshCommitPublication(options), {code: "ASSESSMENT_STALE"});
    assessPublication({...options, input});
    refreshCommitPublication(options);
    assert.match(fs.readFileSync(target(options), "utf8"), /2026-11-01 — Revised criteria check passed/);
    fs.appendFileSync(target(options), "Manual edit");
    assert.throws(() => refreshCommitPublication(options), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    assert.equal(spawnSync("git", ["diff", "--cached", "--name-only"], {cwd: options.repoRoot, encoding: "utf8"}).stdout, "");
});

it("Git sees only issue publications and exceptional materials while canonical plans, drafts and state stay local", () => {
    const options = preparedPublication();
    const rootIgnore = fs.readFileSync(new URL("../../../.gitignore", import.meta.url), "utf8");
    fs.writeFileSync(path.join(options.repoRoot, ".gitignore"), rootIgnore);
    const filename = report(options, "var/receipts/decision-report.md", "# Essential result\n");
    assessPublication({...options, input: {...empty(), sources: [source(filename, "material")], materials: [material(filename)]}});
    publishPlan(options);
    fs.mkdirSync(path.join(options.repoRoot, "docs/drafts"), {recursive: true});
    fs.writeFileSync(path.join(options.repoRoot, "docs/drafts/draft.md"), "Local draft");
    for (const name of [options.planPath, "docs/drafts/draft.md", path.relative(options.repoRoot, load(options).context.recordPath)]) {
        assert.equal(spawnSync("git", ["check-ignore", "--quiet", name], {cwd: options.repoRoot}).status, 0, name);
    }
    const snapshot = outputName(options);
    for (const name of [`docs/plans/issue-123/${snapshot}`, "docs/plans/issue-123/rationale.md"]) {
        assert.equal(spawnSync("git", ["check-ignore", "--quiet", name], {cwd: options.repoRoot}).status, 1, name);
    }
    const visible = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {cwd: options.repoRoot, encoding: "utf8"}).stdout;
    assert.ok(visible.includes(`docs/plans/issue-123/${snapshot}`));
    assert.ok(visible.includes("docs/plans/issue-123/rationale.md"));
    assert.ok(!visible.includes(options.planPath));
});

it("never copies the canonical plan, tracked project documentation or identical materials under new names", () => {
    const options = preparedPublication();
    assert.throws(() => assessPublication({...options, input: {...empty(), sources: [source(options.planPath, "material")], materials: [material(options.planPath)]}}), {code: "INVALID_MATERIAL"});
    const filename = report(options, "var/receipts/decision-report.md", "Unique details\n");
    const duplicate = report(options, "var/receipts/duplicate-report.md", "Unique details\n");
    const input = {...empty(), sources: [source(filename, "material")], materials: [material(filename)]};
    assessPublication({...options, input});
    assert.throws(() => render(options, [filename]), {code: "INVALID_MATERIAL"});
    assessPublication({...options, input: {...empty(), sources: [source(filename, "material"), source(duplicate, "material")],
        materials: [material(filename), material(duplicate, {name: "different.md"})]}});
    assert.throws(() => render(options), {code: "INVALID_MATERIAL"});
});

it("preserves the bare writable var/ directory in the application specification", () => {
    const options = fixture();
    const specification = "Worker UID/GID 1000 requires writable `var/`.\nDirectory: var/\nThe directory is var/.\nUse var/, then continue.\n";
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), `\n${specification}`);
    bind(options);
    assessPublication({...options, input: empty()});
    assert.ok(render(options)[outputName(options)].includes(specification));
});

it("keeps emphasis and table boundaries outside prose paths while preserving filename punctuation in code", () => {
    const options = fixture();
    const text = "**var/** and _var/_ and ***var/***.\n| Directory |\n|---|\n|var/|\n**.agents/example.md**\n";
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), `\n${text}See *var/manifest.json* for details.\nRemoved: **\`var/manifest.json\`**.\n\`\`.agents/example*|_.md\`\`\n`);
    bind(options);
    assessPublication({...options, input: empty()});
    const result = render(options, [".agents/example.md", ".agents/example*|_.md"])[outputName(options)];
    assert.ok(result.includes("**var/** and _var/_ and ***var/***.\n| Directory |\n|---|\n|var/|"));
    assert.ok(result.includes("**../../../.agents/example.md**"));
    assert.ok(result.includes("See  for details."));
    assert.ok(result.includes("Removed: ."));
    assert.ok(result.includes("``../../../.agents/example*|_.md``"));
});

it("still rejects descendant paths in confirmed summary text while allowing the bare var/ directory", () => {
    const options = preparedPublication();
    for (const localPath of ["var/agent/private.md", "var/.hidden", "var/zażółć", "var/%61gent",
        "`var/,private`", "`var/;private`", "`var/:private`", "`var/!private`", "`var/)private`", "``var/]private``"]) {
        assessPublication({...options, input: {...empty(), summaries: [
            {text: `Writable var/; private artifact: ${localPath}`, status: "current", source_paths: []},
        ]}});
        assert.throws(() => render(options), {code: "UNRESOLVED_REFERENCE"});
    }
});

it.each([1, 2, 3, 4])("requires a fresh assessment after upgrading publication rules from version %i", oldVersion => {
    const options = preparedPublication();
    publishPlan(options);
    const before = fs.readFileSync(target(options));
    const readmeBefore = fs.readFileSync(target(options, "README.md"));
    const {context, record} = load(options);
    assert.equal(record.rules_version, PUBLICATION_RULES_VERSION);
    record.rules_version = oldVersion;
    record.assessment.rules_version = oldVersion;
    fs.writeFileSync(context.recordPath, JSON.stringify(record));
    const recordBytes = fs.readFileSync(context.recordPath);
    assert.equal(checkAssessment(context, record).current, false);
    assert.ok(checkAssessment(context, record).reasons.includes("rules changed"));
    assert.throws(() => checkPublication(options),
        (error) => error.code === "ASSESSMENT_STALE" && error.details?.reasons?.includes("rules changed"));
    assert.throws(() => render(options), {code: "ASSESSMENT_STALE"});
    assert.throws(() => publishPlan(options), {code: "ASSESSMENT_STALE"});
    assert.throws(() => refreshCommitPublication(options),
        (error) => error.code === "ASSESSMENT_STALE" && error.details?.reasons?.includes("rules changed"));
    assert.deepEqual(fs.readFileSync(target(options)), before);
    assert.deepEqual(fs.readFileSync(target(options, "README.md")), readmeBefore);
    assert.deepEqual(fs.readFileSync(context.recordPath), recordBytes);
    assessPublication({...options, input: empty()});
    assert.equal(load(options).record.rules_version, PUBLICATION_RULES_VERSION);
    assert.equal(refreshCommitPublication(options).ok, true);
});

it("does not leak local traces introduced by otherwise confirmed replacement or summary text", () => {
    const options = preparedPublication();
    fs.appendFileSync(path.join(options.repoRoot, options.planPath), "\n[Receipt](../../var/private.md)\n");
    assessPublication({...options, input: {...empty(), replacements: [{reference: "var/private.md", text: "[Still private](../../var/other.md)", status: "current", source_paths: []}]}});
    assert.throws(() => render(options), {code: "UNRESOLVED_REFERENCE"});
});

it("publishes issue-sourced plan.md and title-derived sibling names for one issue", () => {
    const gh = fixture("github");
    const first = addUserPlan(gh.repoRoot, "Zażółć gęślą jaźń — test #1", "user-input:title-a");
    const second = addUserPlan(gh.repoRoot, "Zażółć gęślą jaźń — test #1", "user-input:title-b");
    const ghBound = bind(gh);
    assert.equal(ghBound.output, "plan.md");
    assert.equal(ghBound.path, "docs/plans/issue-123/plan.md");
    const firstBound = bind(first);
    assert.equal(firstBound.output, "zazolc-gesla-jazn-test-1.md");
    assert.equal(firstBound.path, "docs/plans/issue-123/zazolc-gesla-jazn-test-1.md");
    const secondBound = bind(second);
    assert.equal(secondBound.output, "zazolc-gesla-jazn-test-1-2.md");
    assert.equal(load(gh).record.output, "plan.md");
    assert.equal(load(first).record.output, "zazolc-gesla-jazn-test-1.md");
    assert.equal(load(second).record.output, "zazolc-gesla-jazn-test-1-2.md");
    const registry = readRegistry(gh);
    assert.equal(registry.schema_version, 1);
    assert.equal(registry.issue.url, issueUrl);
    assert.equal(registry.readme, null);
    assert.equal(registry.intent, null);
    assert.deepEqual(registry.entries, [
        {plan_id: load(gh).record.plan.plan_id, source_identity: "owner/repo#123", output: "plan.md"},
        {plan_id: load(first).record.plan.plan_id, source_identity: "user-input:title-a", output: "zazolc-gesla-jazn-test-1.md"},
        {plan_id: load(second).record.plan.plan_id, source_identity: "user-input:title-b", output: "zazolc-gesla-jazn-test-1-2.md"},
    ]);
    for (const options of [gh, first, second]) { assessPublication({...options, input: empty()}); }
    publishPlan(gh);
    const ghBytes = fs.readFileSync(target(gh));
    const firstResult = publishPlan(first);
    assert.equal(firstResult.path, "docs/plans/issue-123/zazolc-gesla-jazn-test-1.md");
    const firstBytes = fs.readFileSync(target(first));
    assert.deepEqual(fs.readFileSync(target(gh)), ghBytes);
    publishPlan(second);
    assert.deepEqual(fs.readFileSync(target(gh)), ghBytes);
    assert.deepEqual(fs.readFileSync(target(first)), firstBytes);
    assert.deepEqual(fs.readdirSync(path.join(gh.repoRoot, "docs/plans/issue-123")).sort(),
        ["README.md", "plan.md", "zazolc-gesla-jazn-test-1-2.md", "zazolc-gesla-jazn-test-1.md"].sort());
    assert.match(fs.readFileSync(target(gh), "utf8"),
        /^> Snapshot — kopia do czytania, nie plan wykonawczy\.\n> Issue: https:\/\/github\.com\/owner\/repo\/issues\/123\n/);
});

it("suffixes reserved title names and rejects reserved or colliding explicit names without writes", () => {
    const base = fixture();
    const planTitle = addUserPlan(base.repoRoot, "Plan", "user-input:reserved-plan");
    const readmeTitle = addUserPlan(base.repoRoot, "README", "user-input:reserved-readme");
    assert.equal(bind(planTitle).output, "plan-2.md");
    assert.equal(bind(readmeTitle).output, "readme-2.md");
    const registryBefore = fs.readFileSync(registryPath(base));
    const explicit = addUserPlan(base.repoRoot, "Explicit", "user-input:explicit-reserved");
    for (const name of ["plan.md", "README.md", "plan.original.md"]) {
        assert.throws(() => bindPublication({...explicit, issueUrl, outputName: name}), {code: "INVALID_MATERIAL"});
        assert.equal(load(explicit).record, null);
        assert.deepEqual(fs.readFileSync(registryPath(base)), registryBefore);
    }
    const github = addGitHubPlan(base.repoRoot, "owner", "repo", 123);
    for (const name of ["plan.md", "other.md"]) {
        assert.throws(() => bindPublication({...github, issueUrl, outputName: name}), {code: "INVALID_ARGUMENT"});
        assert.equal(load(github).record, null);
        assert.deepEqual(fs.readFileSync(registryPath(base)), registryBefore);
    }
    assert.equal(bindPublication({...explicit, issueUrl, outputName: "shared.md"}).output, "shared.md");
    const colliding = addUserPlan(base.repoRoot, "Other", "user-input:explicit-collision");
    const registryAfterShared = fs.readFileSync(registryPath(base));
    assert.throws(() => bindPublication({...colliding, issueUrl, outputName: "shared.md"}), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    assert.equal(load(colliding).record, null);
    assert.deepEqual(fs.readFileSync(registryPath(base)), registryAfterShared);
});

it("keeps a stored output name when the plan title changes and a later bind omits --name", () => {
    const options = fixture();
    const bound = bindPublication({...options, issueUrl, outputName: "a.md"});
    assert.equal(bound.output, "a.md");
    assessPublication({...options, input: empty()});
    publishPlan(options);
    setTitle(options, "B");
    const rebound = bind(options);
    assert.equal(rebound.output, "a.md");
    assert.equal(rebound.path, "docs/plans/issue-123/a.md");
    assert.equal(load(options).record.output, "a.md");
    assert.equal(readRegistry(options).entries.find((entry) => entry.plan_id === load(options).record.plan.plan_id).output, "a.md");
    assert.equal(fs.existsSync(target(options, "b.md")), false);
});

it("refuses output name changes after publication or while an interrupted write is unresolved", () => {
    const published = fixture("user");
    bindPublication({...published, issueUrl, outputName: "a.md"});
    assessPublication({...published, input: empty()});
    publishPlan(published);
    const recordPath = load(published).context.recordPath;
    const recordBefore = fs.readFileSync(recordPath);
    const registryBefore = fs.readFileSync(registryPath(published));
    assert.throws(() => bindPublication({...published, issueUrl, outputName: "b.md"}), {code: "PUBLICATION_IDENTITY_CONFLICT"});
    assert.deepEqual(fs.readFileSync(recordPath), recordBefore);
    assert.deepEqual(fs.readFileSync(registryPath(published)), registryBefore);

    const interrupted = fixture("user");
    bindPublication({...interrupted, issueUrl, outputName: "a.md"});
    assessPublication({...interrupted, input: empty()});
    assert.throws(() => publishPlan({...interrupted, writeAtomic(filename, content, config) {
        const result = writeFileAtomic(filename, content, config);
        if (filename === target(interrupted, "a.md")) { throw new Error("After plan snapshot"); }
        return result;
    }}), /After plan snapshot/);
    assert.ok(load(interrupted).record.intent);
    assert.equal(load(interrupted).record.output, "a.md");
    const interruptedRecord = fs.readFileSync(load(interrupted).context.recordPath);
    const interruptedRegistry = fs.readFileSync(registryPath(interrupted));
    assert.throws(() => bindPublication({...interrupted, issueUrl, outputName: "b.md"}), {code: "PUBLICATION_IDENTITY_CONFLICT"});
    assert.deepEqual(fs.readFileSync(load(interrupted).context.recordPath), interruptedRecord);
    assert.deepEqual(fs.readFileSync(registryPath(interrupted)), interruptedRegistry);
    publishPlan(interrupted);
    assert.equal(load(interrupted).record.intent, null);
    assert.equal(load(interrupted).record.output, "a.md");
    assert.deepEqual(Object.keys(load(interrupted).record.outputs), ["a.md"]);
    assert.equal(fs.existsSync(target(interrupted, "b.md")), false);
});

it("rejects materials that collide with the own snapshot or another issue plan output before writes", () => {
    const own = fixture("user");
    bindPublication({...own, issueUrl, outputName: "rationale.md"});
    const ownReport = report(own);
    const ownInput = material(ownReport);
    assessPublication({...own, input: {...empty(), sources: [source(ownReport, "material")], materials: [ownInput]}});
    const ownRecord = fs.readFileSync(load(own).context.recordPath);
    for (const run of [() => checkPublication(own), () => publishPlan(own)]) {
        assert.throws(run, {code: "INVALID_MATERIAL"});
        assert.equal(fs.existsSync(path.join(own.repoRoot, "docs/plans/issue-123")), false);
        assert.deepEqual(fs.readFileSync(load(own).context.recordPath), ownRecord);
    }
    assessPublication({...own, input: {...empty(), sources: [source(ownReport, "material")], materials: [material(ownReport, {name: "Rationale.md"})]}});
    assert.throws(() => checkPublication(own), {code: "INVALID_MATERIAL"});

    const base = fixture("user");
    const planA = addUserPlan(base.repoRoot, "Alpha", "user-input:material-a");
    const planB = addUserPlan(base.repoRoot, "Beta", "user-input:material-b");
    bindPublication({...planA, issueUrl, outputName: "a.md"});
    bindPublication({...planB, issueUrl, outputName: "b.md"});
    const reportFile = report(planB);
    assessPublication({...planB, input: {...empty(), sources: [source(reportFile, "material")], materials: [material(reportFile, {name: "A.md"})]}});
    const planBRecord = fs.readFileSync(load(planB).context.recordPath);
    const registryBefore = fs.readFileSync(registryPath(planB));
    for (const run of [() => checkPublication(planB), () => publishPlan(planB)]) {
        assert.throws(run, {code: "PUBLICATION_OUTPUT_CONFLICT"});
        assert.equal(fs.existsSync(path.join(base.repoRoot, "docs/plans/issue-123")), false);
        assert.deepEqual(fs.readFileSync(load(planB).context.recordPath), planBRecord);
        assert.deepEqual(fs.readFileSync(registryPath(planB)), registryBefore);
    }
});

it("treats a record without output as plan.md and records it in the issue registry on publish", () => {
    const legacy = fixture("user");
    bind(legacy);
    const recordPath = load(legacy).context.recordPath;
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.output;
    record.outputs = {};
    record.intent = null;
    fs.writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
    fs.rmSync(path.join(legacy.repoRoot, "var/agent/task-plan/.publication-issues"), {recursive: true, force: true});
    assessPublication({...legacy, input: empty()});
    publishPlan(legacy);
    const snapshotBytes = fs.readFileSync(target(legacy, "plan.md"));
    const recordBytes = fs.readFileSync(recordPath);
    assert.equal(Object.hasOwn(load(legacy).record, "output"), false);
    assert.deepEqual(readRegistry(legacy).entries, [{
        plan_id: load(legacy).record.plan.plan_id,
        source_identity: load(legacy).record.plan.source_identity,
        output: "plan.md",
    }]);
    assert.equal(publishPlan(legacy).unchanged, true);
    assert.deepEqual(fs.readFileSync(target(legacy, "plan.md")), snapshotBytes);
    assert.deepEqual(fs.readFileSync(recordPath), recordBytes);
    assert.equal(Object.hasOwn(load(legacy).record, "output"), false);
});

it("refuses plan.md occupied by a legacy publication and registers that legacy plan on publish", () => {
    const legacy = fixture("user");
    bind(legacy);
    const recordPath = load(legacy).context.recordPath;
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.output;
    record.outputs = {};
    record.intent = null;
    fs.writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
    fs.rmSync(path.join(legacy.repoRoot, "var/agent/task-plan/.publication-issues"), {recursive: true, force: true});
    assessPublication({...legacy, input: empty()});
    publishPlan(legacy);
    fs.rmSync(path.join(legacy.repoRoot, "var/agent/task-plan/.publication-issues"), {recursive: true, force: true});
    fs.unlinkSync(target(legacy, "README.md"));
    const github = addGitHubPlan(legacy.repoRoot, "owner", "repo", 123);
    const recordBefore = fs.readFileSync(recordPath);
    const snapshotBefore = fs.readFileSync(target(legacy, "plan.md"));
    assert.throws(() => bindPublication({...github, issueUrl}), {code: "PUBLICATION_OUTPUT_CONFLICT"});
    assert.equal(load(github).record, null);
    assert.equal(fs.existsSync(registryPath(legacy)), false);
    assert.equal(fs.existsSync(target(legacy, "README.md")), false);
    assert.deepEqual(fs.readFileSync(recordPath), recordBefore);
    assert.deepEqual(fs.readFileSync(target(legacy, "plan.md")), snapshotBefore);
    assert.deepEqual(publishPlan(legacy).changed, ["README.md"]);
    assert.deepEqual(readRegistry(legacy).entries, [{
        plan_id: load(legacy).record.plan.plan_id,
        source_identity: load(legacy).record.plan.source_identity,
        output: "plan.md",
    }]);
    assert.equal(Object.hasOwn(load(legacy).record, "output"), false);
});

it("rejects an issue registry with another schema version or issue", () => {
    const options = fixture();
    bind(options);
    assessPublication({...options, input: empty()});
    const file = registryPath(options);
    const original = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(original), schema_version: 2}, null, 2) + "\n");
    for (const run of [() => bind(options), () => checkPublication(options), () => publishPlan(options)]) {
        assert.throws(run, {code: "PUBLICATION_IDENTITY_CONFLICT"});
    }
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(original),
        issue: {repository: "owner/other", number: 123, url: "https://github.com/owner/other/issues/123"}}, null, 2) + "\n");
    for (const run of [() => bind(options), () => checkPublication(options), () => publishPlan(options)]) {
        assert.throws(run, {code: "PUBLICATION_IDENTITY_CONFLICT"});
    }
    fs.writeFileSync(file, original);
    assert.deepEqual(publishPlan(options).changed, [outputName(options), "README.md"]);
});

it("CLI documents bind --name and returns the output name and path", () => {
    const options = fixture();
    const cli = path.resolve(".agents/skills/task-plan/scripts/publish.mjs");
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], {cwd: options.repoRoot, encoding: "utf8"});
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /publish\.mjs bind .*--name <file\.md>/);
    const result = run("bind", "--path", options.planPath, "--issue", issueUrl, "--name", "custom.md");
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.output, "custom.md");
    assert.equal(parsed.path, "docs/plans/issue-123/custom.md");
    assert.equal(load(options).record.output, "custom.md");
});

it("renders the issue index in deterministic order with roles, escaped titles and execution counts", () => {
    const issue = {repository: "owner/repo", number: 123, url: issueUrl};
    const issueEntry = {
        output: "plan.md", plan_id: "v2-issue-123-abcdef12", source_identity: "OWNER/Repo#123",
        content: "# Main [Issue]\n\n## Execution\n\n- [x] WP1 — 2026-10-01 — done\n- [ ] WP2\n- [x] WP3 — 2026-10-02 — done\n",
    };
    const userEntry = {
        output: "other.md", plan_id: "v2-user-input-2", source_identity: "user-input:abc",
        content: "# Other [B]\n\nNo execution section.\n",
    };
    const rendered = renderIssueIndex({issue, entries: [userEntry, issueEntry]});
    assert.equal(rendered, [
        "> Spis planów — plik generowany przy publikacji planów, nie edytuj go ręcznie.",
        `> Issue: ${issueUrl}`,
        "",
        "# Plany issue #123",
        "",
        "- [Main \\[Issue\\]](plan.md) — plan z issue; ukończone pakiety: 2 z 3; plan źródłowy: `v2-issue-123-abcdef12`",
        "- [Other \\[B\\]](other.md) — plan powiązany; ukończone pakiety: 0 z 0; plan źródłowy: `v2-user-input-2`",
        "",
    ].join("\n"));
    const mismatched = renderIssueIndex({issue, entries: [
        {...issueEntry, source_identity: "other/repo#123"},
        {...userEntry, source_identity: "owner/repo#123"},
    ]});
    assert.match(mismatched, /- \[Main \\\[Issue\\\]\]\(plan\.md\) — plan powiązany;/);
    assert.match(mismatched, /- \[Other \\\[B\\\]\]\(other\.md\) — plan powiązany;/);
});

it("publishes a README index beside the snapshot without altering snapshot bytes", () => {
    const gh = fixture("github");
    bind(gh);
    assessPublication({...gh, input: empty()});
    publishPlan(gh);
    const ghId = load(gh).record.plan.plan_id;
    const rendered = fs.readFileSync(target(gh), "utf8");
    assert.equal(fs.readFileSync(target(gh), "utf8"), render(gh)["plan.md"]);
    assert.equal(fs.readFileSync(target(gh, "README.md"), "utf8"), [
        "> Spis planów — plik generowany przy publikacji planów, nie edytuj go ręcznie.",
        `> Issue: ${issueUrl}`,
        "",
        "# Plany issue #123",
        "",
        `- [Example](plan.md) — plan z issue; ukończone pakiety: 1 z 1; plan źródłowy: \`${ghId}\``,
        "",
    ].join("\n"));

    const userPlan = addUserPlan(gh.repoRoot, "Zażółć gęślą jaźń — test #1", "user-input:index-user");
    bind(userPlan);
    assessPublication({...userPlan, input: empty()});
    publishPlan(userPlan);
    const userId = load(userPlan).record.plan.plan_id;
    const expectedReadme = [
        "> Spis planów — plik generowany przy publikacji planów, nie edytuj go ręcznie.",
        `> Issue: ${issueUrl}`,
        "",
        "# Plany issue #123",
        "",
        `- [Example](plan.md) — plan z issue; ukończone pakiety: 1 z 1; plan źródłowy: \`${ghId}\``,
        `- [Zażółć gęślą jaźń — test #1](zazolc-gesla-jazn-test-1.md) — plan powiązany; ukończone pakiety: 1 z 1; plan źródłowy: \`${userId}\``,
        "",
    ].join("\n");
    assert.equal(fs.readFileSync(target(userPlan, "README.md"), "utf8"), expectedReadme);
    assert.equal(fs.readFileSync(target(gh), "utf8"), rendered);
});

it("stops publication on a manually edited index or another plan snapshot before any writes", () => {
    const base = fixture("user");
    const root = base.repoRoot;
    const other = addUserPlan(root, "Second", "user-input:index-second");
    bind(base);
    bind(other);
    assessPublication({...base, input: empty()});
    assessPublication({...other, input: empty()});
    publishPlan(base);
    publishPlan(other);
    const readmeFile = target(base, "README.md");
    const readmeOriginal = fs.readFileSync(readmeFile);
    const snapshotBefore = fs.readFileSync(target(base));
    const otherSnapshotBefore = fs.readFileSync(target(other));
    const baseRecordPath = load(base).context.recordPath;
    const otherRecordPath = load(other).context.recordPath;
    const registryFile = registryPath(base);
    const baseRecordBefore = fs.readFileSync(baseRecordPath);
    const otherRecordBefore = fs.readFileSync(otherRecordPath);
    const registryBefore = fs.readFileSync(registryFile);

    fs.appendFileSync(readmeFile, "Manual index edit");
    const editedReadme = fs.readFileSync(readmeFile);
    for (const run of [() => checkPublication(other), () => publishPlan(other)]) {
        assert.throws(run, (error) => error.code === "PUBLICATION_OUTPUT_CONFLICT" && error.message.includes("README.md"));
    }
    assert.deepEqual(fs.readFileSync(readmeFile), editedReadme);
    assert.deepEqual(fs.readFileSync(target(base)), snapshotBefore);
    assert.deepEqual(fs.readFileSync(target(other)), otherSnapshotBefore);
    assert.deepEqual(fs.readFileSync(baseRecordPath), baseRecordBefore);
    assert.deepEqual(fs.readFileSync(otherRecordPath), otherRecordBefore);
    assert.deepEqual(fs.readFileSync(registryFile), registryBefore);

    fs.writeFileSync(readmeFile, readmeOriginal);
    fs.appendFileSync(target(base), "Manual snapshot edit");
    const editedSnapshot = fs.readFileSync(target(base));
    for (const run of [() => checkPublication(other), () => publishPlan(other)]) {
        assert.throws(run, (error) => error.code === "PUBLICATION_OUTPUT_CONFLICT" && error.message.includes(outputName(base)));
    }
    assert.deepEqual(fs.readFileSync(target(base)), editedSnapshot);
    assert.deepEqual(fs.readFileSync(target(other)), otherSnapshotBefore);
    assert.deepEqual(fs.readFileSync(readmeFile), readmeOriginal);
    assert.deepEqual(fs.readFileSync(baseRecordPath), baseRecordBefore);
    assert.deepEqual(fs.readFileSync(otherRecordPath), otherRecordBefore);
    assert.deepEqual(fs.readFileSync(registryFile), registryBefore);
});

it("omits unpublished bound plans and conflicts on missing or foreign publication records", () => {
    const base = fixture("user");
    const root = base.repoRoot;
    const published = addUserPlan(root, "Published", "user-input:index-published");
    const bound = addUserPlan(root, "Bound only", "user-input:index-bound");
    bind(base);
    bind(published);
    bind(bound);
    assessPublication({...published, input: empty()});
    assessPublication({...bound, input: empty()});
    publishPlan(published);
    const readme = fs.readFileSync(target(published, "README.md"), "utf8");
    assert.match(readme, /\[Published\]\(published\.md\) — plan powiązany;/);
    assert.doesNotMatch(readme, /Bound only|Example/);

    const publishedRecord = load(published).context.recordPath;
    const publishedName = outputName(published);
    const recordBytes = fs.readFileSync(publishedRecord);
    fs.unlinkSync(publishedRecord);
    assert.throws(() => checkPublication(bound),
        (error) => error.code === "PUBLICATION_OUTPUT_CONFLICT" && error.message.includes(publishedName));
    fs.writeFileSync(publishedRecord, JSON.stringify({...JSON.parse(recordBytes),
        issue: {repository: "owner/other", number: 123, url: "https://github.com/owner/other/issues/123"}}, null, 2));
    assert.throws(() => checkPublication(bound),
        (error) => error.code === "PUBLICATION_OUTPUT_CONFLICT" && error.message.includes(publishedName));
});

it("resumes an interrupted README write, clears the registry intent and keeps plan bytes", () => {
    const options = preparedPublication();
    assert.throws(() => publishPlan({...options, writeAtomic(filename, content, config) {
        if (path.basename(filename) === "README.md") { throw new Error("Before README write"); }
        return writeFileAtomic(filename, content, config);
    }}), /Before README write/);
    const registryFile = registryPath(options);
    const failedRegistry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
    assert.equal(failedRegistry.readme, null);
    assert.ok(failedRegistry.intent);
    assert.equal(failedRegistry.intent.before, null);
    assert.match(failedRegistry.intent.after, /^[a-f0-9]{64}$/);
    assert.equal(fs.existsSync(target(options, "README.md")), false);
    assert.equal(load(options).record.intent, null);
    assert.deepEqual(Object.keys(load(options).record.outputs), [outputName(options)]);
    const snapshotBytes = fs.readFileSync(target(options));
    const recordBytes = fs.readFileSync(load(options).context.recordPath);
    const result = publishPlan(options);
    assert.deepEqual(result.changed, ["README.md"]);
    assert.equal(result.unchanged, false);
    const finalRegistry = readRegistry(options);
    assert.equal(finalRegistry.intent, null);
    assert.equal(finalRegistry.readme, failedRegistry.intent.after);
    assert.match(fs.readFileSync(target(options, "README.md"), "utf8"), /plan z issue|plan powiązany/);
    assert.deepEqual(fs.readFileSync(target(options)), snapshotBytes);
    assert.deepEqual(fs.readFileSync(load(options).context.recordPath), recordBytes);
});

it("commit refresh republishes only the pointer plan and refreshes the index from published snapshots", () => {
    const first = fixture("user");
    const root = first.repoRoot;
    const second = addUserPlan(root, "Second", "user-input:refresh-second");
    bind(first);
    bind(second);
    assessPublication({...first, input: empty()});
    assessPublication({...second, input: empty()});
    publishPlan(first);
    publishPlan(second);
    const firstFile = target(first);
    const secondFile = target(second);
    const firstBefore = fs.readFileSync(firstFile);
    const secondBefore = fs.readFileSync(secondFile);
    const readmeBefore = fs.readFileSync(target(first, "README.md"));

    setTitle(first, "First updated");
    setTitle(second, "Second updated");
    fs.appendFileSync(path.join(root, second.planPath), "\nSecond canonical change.\n");
    assessPublication({...first, input: empty()});

    const result = refreshCommitPublication({repoRoot: root});
    assert.ok(result.changed.includes(outputName(first)));
    assert.ok(result.changed.includes("README.md"));
    assert.ok(!result.changed.includes(outputName(second)));
    assert.notDeepEqual(fs.readFileSync(firstFile), firstBefore);
    assert.match(fs.readFileSync(firstFile, "utf8"), /# First updated/);
    assert.deepEqual(fs.readFileSync(secondFile), secondBefore);
    const readme = fs.readFileSync(target(first, "README.md"), "utf8");
    assert.notDeepEqual(fs.readFileSync(target(first, "README.md")), readmeBefore);
    assert.match(readme, new RegExp(`\\[First updated\\]\\(${outputName(first).replace(".", "\\.")}\\) — plan powiązany; ukończone pakiety: 1 z 1;`));
    assert.match(readme, new RegExp(`\\[Second\\]\\(${outputName(second).replace(".", "\\.")}\\) — plan powiązany; ukończone pakiety: 1 z 1;`));
    assert.doesNotMatch(readme, /Second updated/);
});

it("rewrites sibling plan links and mentions while preserving fences and outside mentions", () => {
    const base = fixture("user");
    const root = base.repoRoot;
    const planB = addUserPlan(root, "Plan B", "user-input:target-b");
    const sourcePlan = addUserPlan(root, "Plan A", "user-input:source-a");
    bind(planB);
    bind(sourcePlan);
    const targetRef = `docs/plans/${planB.planId}.md`;
    const sourceRef = `docs/plans/${sourcePlan.planId}.md`;
    const outsideRef = "docs/plans/v2-outside-12345678.md";
    const untouched = `https://example.org/${targetRef} ../${targetRef} other/${targetRef} ${targetRef}.bak`;
    const sourceFile = path.join(root, sourcePlan.planPath);
    fs.appendFileSync(sourceFile, `\n## Work packages\n\n### WP1 — Links\n\n` +
    `- Same: [${targetRef}](${targetRef} "title").\n` +
    `- References: [plan][${targetRef}], [${targetRef}][] and [${targetRef}].\n\n` +
    `[${targetRef}]: <${targetRef}> "title"\n` +
    `- Paths: ${untouched} (${targetRef}).\n` +
    `- Markdown: [plan bazowy](${targetRef}#wp2).\n` +
    `- Dot prefix: [prefix](./${targetRef}#wp3).\n` +
    `- Inline: \`${targetRef}\`.\n` +
    `- Text: ${targetRef}.\n` +
    `- Dot mention: ./${targetRef}.\n` +
    `- Self: [self](${sourceRef}).\n` +
    `- Outside text: ${outsideRef}.\n` +
    `- Outside inline: \`${outsideRef}\`.\n\n` +
    `\`\`\`md\n[${targetRef}](${targetRef})\n[self](${sourceRef})\n\`\`\`\n`);
    assessPublication({...sourcePlan, input: empty()});
    publishPlan(sourcePlan);
    const snapshot = fs.readFileSync(target(sourcePlan), "utf8");
    assert.ok(snapshot.includes(`- Same: [${targetRef}](plan-b.md "title").`));
    assert.ok(snapshot.includes(`- References: [plan][${targetRef}], [${targetRef}][] and [${targetRef}].`));
    assert.ok(snapshot.includes(`[${targetRef}]: <plan-b.md> "title"`));
    assert.ok(snapshot.includes(`- Paths: ${untouched} ([plan-b.md](plan-b.md)).`));
    assert.ok(snapshot.includes("- Markdown: [plan bazowy](plan-b.md#wp2)."));
    assert.ok(snapshot.includes("- Dot prefix: [prefix](plan-b.md#wp3)."));
    assert.ok(snapshot.includes("- Inline: [plan-b.md](plan-b.md)."));
    assert.ok(snapshot.includes("- Text: [plan-b.md](plan-b.md)."));
    assert.ok(snapshot.includes("- Dot mention: [plan-b.md](plan-b.md)."));
    assert.ok(snapshot.includes("- Self: [self](plan-a.md)."));
    assert.ok(snapshot.includes(`- Outside text: ${outsideRef}.`));
    assert.ok(snapshot.includes(`- Outside inline: \`${outsideRef}\`.`));
    assert.ok(snapshot.includes(`\`\`\`md\n[${targetRef}](${targetRef})\n[self](${sourceRef})\n\`\`\``));
});

it("keeps outside plans unchanged in prose and inline code and rejects their Markdown links", () => {
    const options = fixture("user");
    const outsideRef = "docs/plans/v2-user-input-outside-12345678.md";
    const file = path.join(options.repoRoot, options.planPath);
    fs.appendFileSync(file, `\nOutside text ${outsideRef}.\nOutside inline \`${outsideRef}\`.\n\n` +
    `\`\`\`md\n[outside](${outsideRef})\n\`\`\`\n`);
    bind(options);
    assessPublication({...options, input: empty()});
    publishPlan(options);
    const snapshot = fs.readFileSync(target(options), "utf8");
    assert.ok(snapshot.includes(`Outside text ${outsideRef}.`));
    assert.ok(snapshot.includes(`Outside inline \`${outsideRef}\`.`));
    assert.ok(snapshot.includes(`\`\`\`md\n[outside](${outsideRef})\n\`\`\``));
    fs.appendFileSync(file, `\n[outside](${outsideRef})\n`);
    assessPublication({...options, input: empty()});
    assert.throws(() => checkPublication(options), {code: "UNRESOLVED_REFERENCE"});
    assert.throws(() => publishPlan(options), {code: "UNRESOLVED_REFERENCE"});
});
