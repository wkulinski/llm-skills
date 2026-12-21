# Developing this catalog

This page is for contributors to **llm-skills**. Start with this repository's
[AGENTS.md](../AGENTS.md).

## Repository layout

- `.agents/skills/<name>/SKILL.md` is the authored skill source.
- A skill may own `scripts/`, `references/`, templates and assets; common runtime
  dependencies live in `_shared`.
- `.opencode/agents/` contains the native scout adapter; `.opencode/plugins/`
  contains project plugins.
- `distribution/` owns the bounded Linux/OpenCode reference delivery.
- `tests/skills/` and `tests/distribution/` test helper and delivery contracts.
- `var/` holds local ignored state/cache, not authored source.

Use kebab-case for new skill directories. See the
[authoring standard](../.agents/skills/_shared/references/skill-authoring-standard.md)
and [structure contract](../.agents/skills/_shared/references/skill-structure-contract.md)
before changing instructions. The [skills index](SKILLS.md) is maintained by
[skills-index-refresh](../.agents/skills/skills-index-refresh/SKILL.md).

## Tests and script choices

Install the development dependencies from the lockfile with `npm ci` when needed.
This catalog uses Vitest; `npm test` runs the unit and integration projects,
`npm run test:unit -- <file>` selects a focused unit file, and
`npm run test:integration -- <file>` selects an integration file. The catalog's
`.agents/config/qa-run.matrix.json` selects its checks for
[qa-run](../.agents/skills/qa-run/SKILL.md). Its `unit` targeted runner maps a
focused file to `npm run test:unit -- <file>`, so a limited run selects, for example:

```json
{"matrixHash": "<sha256 of the matrix>", "checks": [
    {"runner": "unit", "selectors": ["tests/skills/qa-run/scoped-run.test.mjs"]},
    {"section": "QA_CONFIG_CHANGED", "commandIndex": 0}
]}
```

Save it under `var/agent/cache/` and run
`node .agents/skills/qa-run/scripts/run-matrix.mjs --scope partial --selection var/agent/cache/qa-selection.json`.
Such a result reports `scope=partial` and does not replace the full QA required
before a commit.

Use `npm run test:unit` to include both unit projects. The `unit-multienv`
project runs up to three independent files at once. Each test gets private Git
repositories initialized from a clean first commit shared within its file.
The remaining unit files run serially because some tests track changes to the
checkout while running. Keep new files in the serial group until their isolation
has been checked.

Local runs skip the slowest Multienv Docker scenarios, even when selecting a
single file. To include them and require Docker as in CI, run
`MULTIENV_REQUIRE_DOCKER=1 npm run test:integration -- tests/skills/multienv`.
Replace the directory with a test file to narrow the run.

Instruction-only changes to skill roots, shared references or native role
adapters select `INSTRUCTIONS_CHANGED` in the catalog matrix, which runs the
existing description, shared-file, inventory and scout-adapter contracts.
`PUBLIC_DOCS_CHANGED` runs the local-link test for root Markdown and Git-visible
`docs/**/*.md` (including new pages, excluding ignored private plans/cache).

For a focused documentation check:

```bash
npm run test:unit -- tests/documentation/local-links.test.mjs
```

The checker resolves Markdown links/images, reference links and quoted HTML
`href`/`src`: relative links from the page, `/path` from the repository root, and
heading fragments locally; external URLs are not fetched. Missing targets and
anchors report `file:line`. A link to a Git-ignored file fails. Consumer paths,
placeholders and command examples belong in inline or fenced code, not links.

The manual [reuse-scan evaluation](../tests/evals/reuse-scan/README.md) exercises
implementation and review decisions in isolated repositories, including searches
outside the diff, extraction, migration proposals and different semantics.
It is separate from CI; passing structural contracts does not establish those
model behaviors.

### Pull request CI and external tests

[Catalog CI](../.github/workflows/ci.yml) runs on every pull request (including
instruction-only changes), on pushes to `master`, and on manual dispatch. Both
jobs use GitHub-hosted Ubuntu 24.04 with Node 22 and install dependencies with
`npm ci`.

- `offline` checks JavaScript lint and shell syntax. It runs the complete Vitest
  `unit` project, including instruction contracts and link checks, plus the
  `multienv` integration tests for process locking and recovery.
- `multienv-docker` runs the `integration` project for `tests/skills/multienv`
  with Docker required. These tests use isolated fixtures.

The workflow grants only `contents: read`. Both jobs discard checkout
credentials and use actions pinned to full commit SHAs. Reverify the official
release tag and action runtime when updating a pin.

Keep `unit` runnable with synthetic temporary fixtures. Tests that exercise
installed tools belong in `*.integration.test.mjs`. Integrations that require
private configuration, credentials, or live services run locally under operator
control, as do tests that incur external costs.

Keep shell scripts for small glue: env loading, path wiring, Git/filesystem
orchestration, traps and simple dispatch. Use `.mjs` for substantive parsing,
normalization, branching or structured output that benefits from fixture tests.
Do not rewrite a small shell helper solely to use Vitest. JS helpers use
temporary fixtures rather than the live repository for mutations.

## Catalog runtime extensions

Consumer model/role setup and the delivered session plugin are documented in
[configuration](CONFIGURATION.md#opencode-agent-runtime-model--thinking). The
catalog's own `opencode.jsonc` is not a consumer preset.

### Context price guard

`.opencode/plugins/context-price-guard.js` is a catalog-local plugin, not part of
the reference delivery. It tracks input tokens (including cache-read/write) for
models through the OpenAI provider and emits no-reply handoff notifications.

| Input-token threshold | Notification |
| --- | --- |
| 230,000 | Context heads-up |
| 240,000 | Handoff recommended |
| 250,000 | Handoff now |
| 265,000 | Critical context |
| More than 272,000 | Configured high-token threshold exceeded |

The thresholds are fixed, independent of the model's context size, and apply only
to the OpenAI provider. Dropping below the last warning level allows a later
crossing to notify again.

### Removing role adapters

A consumer `agent` override can outlive its `.opencode/agents/<name>.md` file and
recreate a role with defaults. When removing a catalog role, remove both its file
and catalog config key, keep remaining keys backed by an adapter or documented
built-in (`build`, `title`), and document the consumer cleanup.

### Claude access in this checkout

`.agents/skills` is the only authored source; this repository's tracked relative
symlink `.claude/skills → ../.agents/skills` exposes it to Claude Code.
`tests/skills/_shared/claude-skills-access.test.mjs` checks that projection. On
Windows, enable Git symlink support/Developer Mode or the link becomes a text file.

If a consumer has physical copies in both `.agents/skills` and `.claude/skills`,
OpenCode can expose duplicates; configure its Claude-skill discovery explicitly.

MCP configuration lives in root `.mcp.json` for Claude Code, `opencode.jsonc` for
OpenCode and `.codex/config.toml` for Codex. In the catalog's Claude setup,
`serena` must be on the PATH of the process launching the harness (a uv tool
install may require `~/.local/bin`); its `--context=claude-code` setting is
harness-specific.
