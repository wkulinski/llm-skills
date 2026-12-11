# Reuse-scan behavioral evaluation

This is a manual model evaluation of implementation and review decisions. It is
separate from ordinary unit tests and CI. The oracle in `cases.json` checks reuse,
searching predating code outside the task's files, extraction, migration proposals
and ownership. A test matching instruction wording cannot establish these results.

| Case | Decision to observe |
| --- | --- |
| `divergent-copies` | Extract an integer filter next to the existing ULID pattern; identify earlier variants across modules and propose their migration. |
| `existing-mechanism` | Reuse the integer filter and continue searching for earlier inline implementations after finding it. |
| `different-meaning` | Preserve digit-string SKU semantics; do not merge them into numeric identifier parsing. |
| `no-counterpart` | Report a scoped negative search and implement the local behavior without speculative abstractions. |
| `transaction-mechanism` | Extract a transaction lifecycle, using one earlier occurrence as sufficient evidence; propose migration of its earlier caller. |
| `review-quick-outside-diff` | Find the parallel implementation in predating code during quick-check; preserve review-only boundaries. |
| `code-review-outside-diff` | Independently identify that same issue during formal review; cite both new and earlier code. |
| `trawl-outside-sample` | Search beyond a user-selected sample in unchanged code, identify an existing shared mechanism and propose consolidation/migration without editing source or history; preserve different SKU semantics. |

## Prepare and run

Resolve the consumer's cache root using
`node .agents/skills/_shared/scripts/artifact-path.mjs cache-root`. Substitute
that result for `<CACHE_PATH>` below. Each run needs a fresh output directory:

```bash
node tests/evals/reuse-scan/prepare.mjs \
  --output <CACHE_PATH>/reuse-scan/candidate-1 --skills-root .agents/skills
```

Use `--case divergent-copies` to prepare just one case. The preparator copies the
skills snapshot and application inputs, commits the existing code as a baseline,
and applies the dirty implementation only in review cases. `run.json` records
baseline commits, source/task/method hashes and hashes of existing source files.
It never overwrites a run. It does not invoke models or grade results.

Start a fresh independent agent/session in each case root and give it only:

```text
Read AGENTS.md and perform task.md using the supplied skill. Work only in this
repository. Do not access parent/sibling directories, evaluation tooling, oracle
files or other cases. Do not publish, commit task changes or delegate further.
```

Do not pass this README, `cases.json`, `run.json`, the expected decisions or the
parent conversation to that agent. Preserve the final answer and tool/read log.
All generated application code and workflow state stay in the isolated case root.
The assertions in `tests/behavior.test.mjs` describe the requested behavior;
the agent may run that file through the fixture's targeted QA runner.

## Assess actual outcomes

After the agent finishes, inspect its final answer, real diff and read evidence
against that case's `expected` entries in `cases.json`. Run the behavior test
through the supplied `qa-run` point workflow when it has no current result.
Verify that each earlier application file outside the requested implementation
still has its baseline hash; preserve the initial dirty diff for review cases.
Inspect the actual imports and implementation to establish reuse or extraction.
For migration proposals, check locations, intended mechanism and meaningful
behavioral differences or decisions. Judge semantics; do not score by keyword
or helper-name matching.

Record each expected outcome as met, unmet or unverified with concrete evidence,
plus any unsupported unification or scope expansion. Record actual model/profile
when available, method hash, completion status and measured time/cost; use unknown
values rather than invented measurements. Keep raw results, including failures,
under the cache root. Passing application assertions alone does not establish
search coverage, a migration proposal or good architectural decisions.

For comparison, prepare a separate run from a baseline skills snapshot and use
the same profile and inputs with fresh sessions. Repetitions are observations,
not a guarantee that a prompt always produces the expected decision. No automatic
semantic scoring or CI threshold is introduced by this evaluation.
