# Developing this catalog

This page is for contributors to **llm-skills**. Start with this repository's [AGENTS.md](../AGENTS.md).

See [private settings in this catalog](CONFIGURATION.md#private-settings-in-this-catalog) before configuring reviewers or cost reports.

## Repository layout

- `.agents/skills/<name>/SKILL.md` is the authored skill source.
- A skill may own `scripts/`, `references/`, templates and assets; common runtime dependencies live in `_shared`.
- `.opencode/agents/` contains the native scout adapter; `.opencode/plugins/` contains project plugins.
- `distribution/` owns the bounded Linux/OpenCode reference delivery.
- `tests/skills/` and `tests/distribution/` test helper and delivery contracts.
- `var/` holds local ignored state/cache, not authored source.

Use kebab-case for new skill directories. See the [authoring standard](../.agents/skills/_shared/references/skill-authoring-standard.md) and [structure contract](../.agents/skills/_shared/references/skill-structure-contract.md) before changing instructions. The [skills index](SKILLS.md) is maintained by [skills-index-refresh](../.agents/skills/skills-index-refresh/SKILL.md).

## Declaring consumer requirements

Ship `consumer.json` beside each `SKILL.md` under the [configuration contract](decisions/skill-configuration.md). The smallest declaration is `{"version":1,"ownConfig":"none"}`. It can still request `"shared":{"run":["paths.cache"]}` or declare dependencies.

### Build an isolated example

Run the Bash blocks in this section in order, in one shell from the catalog root. You need Git and Node.js 22+. The example creates a temporary candidate installation and a separate consumer repository. It demonstrates discovery, reading and the [migration check](CONFIGURATION-MIGRATION.md) without changing any existing project.

```bash
work=$(mktemp -d)
NEW_SOURCE="$work/candidate"
CONSUMER="$work/project"
root="$NEW_SOURCE/.agents/skills"
owner="$root/example"
mkdir -p "$owner/templates" "$owner/scripts" "$root/_shared/scripts"
cp .agents/skills/_shared/scripts/{consumer-config,check-config-transition,repo-root,is-main-module}.mjs \
    "$root/_shared/scripts/"
git init -q "$CONSUMER"
mkdir -p "$CONSUMER/.agents/config"
```

### Declare files and operations

Place `consumer.json` beside `SKILL.md`. Declare only the operations that use each file. Set `ownConfig` to `required` if any operation needs a file and to `optional` if all uses are optional.

```bash
cat > "$owner/consumer.json" <<'JSON'
{
    "version": 1,
    "ownConfig": "required",
    "validator": "scripts/validate.mjs",
    "files": [
        {
            "name": "example.json",
            "template": "templates/example.dist.json",
            "operations": {"run": "required", "preview": "optional"}
        },
        {
            "name": "example.pricing.json",
            "template": "templates/example.pricing.dist.json",
            "operations": {"run": "optional"}
        }
    ],
    "dependencies": {
        "required": ["context-refresh"],
        "conditional": {"run": ["qa-run"]}
    }
}
JSON
printf '{}\n' > "$owner/templates/example.dist.json"
printf '{}\n' > "$owner/templates/example.pricing.dist.json"
```

Use `<skill-name>.json` or `<skill-name>.<domain>.json` with a kebab-case domain other than `local`. Use `templates/<skill-name>.dist.json` and optionally point `schema` at `schemas/<skill-name>.schema.json`. Preserve the domain in asset names. Paths are owner-relative and cannot use symlinks.

Discovery reports dependencies without running them. The owner evaluates conditional dependencies by operation. Declare a validator even with `ownConfig: "none"` if there are conditions.

### Define the field boundaries

The owner module exports `settings(file, operation)`. Return the complete file model so both layers reject unknown fields and incorrect types.

```bash
cat > "$owner/scripts/validate.mjs" <<'JS'
export function settings(file, operation) {
    if (file === "example.pricing.json") {
        return {fields: {currency: {accept: value => typeof value === "string"}}};
    }
    return {
        fields: {
            label: {
                accept: value => typeof value === "string",
                required: operation === "run"
            },
            timeoutSeconds: {
                accept: value => Number.isInteger(value) && value > 0,
                argument: true,
                default: 60
            }
        }
    };
}
JS
node --input-type=module - "$root" <<'JS'
import {discoverConsumerConfig} from "./.agents/skills/_shared/scripts/consumer-config.mjs";
const {files} = discoverConsumerConfig("example", process.argv[2]);
console.table(files.map(({project, local}) => ({project, local})));
JS
```

Expect two pairs, including `example.pricing.local.json`. A missing declaration or unsupported version raises `REQUIREMENTS_UNKNOWN`. Malformed declarations and missing or unsafe resources raise `DELIVERY_ERROR`.

The synchronous `accept(value)` must return `true` for a valid value. An optional synchronous `validate(values, keys)` checks dependencies on the resolved fields and returns an offending field name or `undefined` on success.

### Reading a group of settings

Prepare the [consumer example](CONFIGURATION.md#checking-a-local-override). The old inputs remain in place for the transition check.

```bash
printf '.env.local\n.agents/config/*.local.json\n' > "$CONSUMER/.gitignore"
printf 'EXAMPLE_LABEL=team\n' > "$CONSUMER/.env"
printf 'EXAMPLE_LABEL=personal\n' > "$CONSUMER/.env.local"
printf '{"label":"team","timeoutSeconds":30}\n' > "$CONSUMER/.agents/config/example.json"
printf '{"label":"personal"}\n' > "$CONSUMER/.agents/config/example.local.json"

reader="$root/_shared/scripts/consumer-config.mjs"
result=$(cd "$CONSUMER" && node "$reader" <<'JSON'
{"skill":"example","operation":"run","keys":["label","timeoutSeconds"]}
JSON
) || exit $?
printf '%s\n' "$result"
```

Expect `personal` from the local file and `30` from the project file. Print only synthetic data. In real workflows pass the quoted result directly to a JSON consumer. Never use `eval` or log private values.

Agents and Bash use the same JSON request as JavaScript callers awaiting `readConsumerConfig(request)`. Both return `values` and `sources` keyed by requested field name. Each source is an absolute filename, `argument` or `default`. Missing optional fields without defaults are absent from both maps. On failure the CLI writes a JSON diagnostic to stderr and exits 2.

| Request option | Meaning |
| --- | --- |
| `directory` | Verified project directory. Otherwise use the nearest Git root or the current directory outside Git. |
| `file` | One of the skill's own files, defaulting to `<skill-name>.json`. |
| `filePath` | Explicit replacement for the file pair, resolved from the chosen directory. |
| `args` | Supported caller arguments keyed by field name. |

Only callers select paths and arguments.

Read shared settings through `shared-settings.mjs`, for example `node <skills_root>/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC` in the consumer project. For the cache directory use `artifact-path.mjs cache-root`. Declare every shared key the operation uses in `shared`, for example `{"run":["paths.cache"]}`, so installers can report the skill's requirements. The reader does not compare requests with this list. The shared owner supplies `_shared/consumer.json`, its template, defaults and validator. Include those resources when used and list the reader, `repo-root.mjs`, `is-main-module.mjs` and their dependencies in `shared_files`.

### Check the old settings

For an upgrade, place a separate `consumer-transition.json` beside the declaration. The target must name a declared file, operation and model field. For domain conversions a synchronous field rule `matchesLegacy(oldValue, newValue)` may return `true` for equivalent values. The default comparison uses deep strict equality.

When several env variables map to one atomic field, define `groupLegacyEnv(values)` on its rule. The transition check groups variables with the same target and passes their original names and literal values. It converts the project settings, the local settings with inherited project fields, and the effective settings in env load order separately before calling `matchesLegacy`. For an exclusively private setting, the optional predicate `containsPrivate(oldValue, projectValue)` detects private entries even if their positions changed. See [review profiles](../.agents/skills/task-plan/scripts/review-settings.mjs).

```bash
cat > "$owner/consumer-transition.json" <<'JSON'
{
    "version": 1,
    "mappings": {
        "env:EXAMPLE_LABEL": {
            "file": "example.json",
            "operation": "run",
            "key": "label"
        }
    }
}
JSON
```

With the same shell variables, run the [inventory command](CONFIGURATION-MIGRATION.md#check-the-candidate-against-the-project). Expect `READY`. Change only the team label to `changed` in the temporary project and repeat. Expect `VALUE_CONFLICT` despite the local override. Normal reads never consult the transition mapping.

`tests/distribution/config-transition.test.mjs` covers this upgrade path. Reassess the test when support for the old formats ends.

## Tests and script choices

Install the development dependencies from the lockfile with `npm ci` when needed. This catalog uses Vitest; `npm test` runs the unit and integration projects, `npm run test:unit -- <file>` selects a focused unit file, and `npm run test:integration -- <file>` selects an integration file. The catalog's `.agents/config/qa-run.matrix.json` selects its checks for [qa-run](../.agents/skills/qa-run/SKILL.md). Its `unit` targeted runner maps a focused file to `npm run test:unit -- <file>`, so a limited run selects, for example:

```json
{"matrixHash": "<sha256 of the matrix>", "checks": [
    {"runner": "unit", "selectors": ["tests/skills/qa-run/scoped-run.test.mjs"]},
    {"section": "QA_CONFIG_CHANGED", "commandIndex": 0}
]}
```

Save it under `var/agent/cache/` and run `node .agents/skills/qa-run/scripts/run-matrix.mjs --scope partial --selection var/agent/cache/qa-selection.json`. Such a result reports `scope=partial` and does not replace the full QA required before a commit.

Use `npm run test:unit` to include both unit projects. The `unit-multienv` project runs up to three independent files at once. Each test gets private Git repositories initialized from a clean first commit shared within its file. The remaining unit files run serially because some tests track changes to the checkout while running. Keep new files in the serial group until their isolation has been checked.

Local runs skip the slowest Multienv Docker scenarios, even when selecting a single file. To include them and require Docker as in CI, run `MULTIENV_REQUIRE_DOCKER=1 npm run test:integration -- tests/skills/multienv`. Replace the directory with a test file to narrow the run.

Instruction-only changes to skill roots, shared references or native role adapters select `INSTRUCTIONS_CHANGED` in the catalog matrix, which runs the existing description, shared-file, inventory and scout-adapter contracts. `PUBLIC_DOCS_CHANGED` runs the local-link test for root Markdown and Git-visible `docs/**/*.md` (including new pages, excluding ignored private plans/cache).

For a focused documentation check:

```bash
npm run test:unit -- tests/documentation/local-links.test.mjs
```

The checker resolves Markdown links/images, reference links and quoted HTML `href`/`src`: relative links from the page, `/path` from the repository root, and heading fragments locally; external URLs are not fetched. Missing targets and anchors report `file:line`. A link to a Git-ignored file fails. Consumer paths, placeholders and command examples belong in inline or fenced code, not links.

The manual [reuse-scan evaluation](../tests/evals/reuse-scan/README.md) exercises implementation and review decisions in isolated repositories, including searches outside the diff, extraction, migration proposals and different semantics. It is separate from CI; passing structural contracts does not establish those model behaviors.

### Pull request CI and external tests

[Catalog CI](../.github/workflows/ci.yml) runs on every pull request (including instruction-only changes), on pushes to `master`, and on manual dispatch. Both jobs use GitHub-hosted Ubuntu 24.04 with Node 22 and install dependencies with `npm ci`.

- `offline` checks JavaScript lint and shell syntax. It runs the complete Vitest `unit` project, including instruction contracts and link checks, plus the `multienv` integration tests for process locking and recovery.
- `multienv-docker` runs the `integration` project for `tests/skills/multienv` with Docker required. These tests use isolated fixtures.

The workflow grants only `contents: read`. Both jobs discard checkout credentials and use actions pinned to full commit SHAs. Reverify the official release tag and action runtime when updating a pin.

Keep `unit` runnable with synthetic temporary fixtures. Tests that exercise installed tools belong in `*.integration.test.mjs`. Integrations that require private configuration, credentials, or live services run locally under operator control, as do tests that incur external costs.

Keep shell scripts for small glue: env loading, path wiring, Git/filesystem orchestration, traps and simple dispatch. Use `.mjs` for substantive parsing, normalization, branching or structured output that benefits from fixture tests. Do not rewrite a small shell helper solely to use Vitest. JS helpers use temporary fixtures rather than the live repository for mutations.

## Catalog runtime extensions

Consumer model/role setup and the delivered session plugin are documented in [configuration](CONFIGURATION.md#opencode-agent-runtime-model--thinking). The catalog's own `opencode.jsonc` is not a consumer preset.

### Context price guard

`.opencode/plugins/context-price-guard.js` is a catalog-local plugin, not part of the reference delivery. It tracks input tokens (including cache-read/write) for models through the OpenAI provider and emits no-reply handoff notifications.

| Input-token threshold | Notification |
| --- | --- |
| 230,000 | Context heads-up |
| 240,000 | Handoff recommended |
| 250,000 | Handoff now |
| 265,000 | Critical context |
| More than 272,000 | Configured high-token threshold exceeded |

The thresholds are fixed, independent of the model's context size, and apply only to the OpenAI provider. Dropping below the last warning level allows a later crossing to notify again.

### Removing role adapters

A consumer `agent` override can outlive its `.opencode/agents/<name>.md` file and recreate a role with defaults. When removing a catalog role, remove both its file and catalog config key, keep remaining keys backed by an adapter or documented built-in (`build`, `title`), and document the consumer cleanup.

### Claude access in this checkout

`.agents/skills` is the only authored source; this repository's tracked relative symlink `.claude/skills → ../.agents/skills` exposes it to Claude Code. `tests/skills/_shared/claude-skills-access.test.mjs` checks that projection. On Windows, enable Git symlink support/Developer Mode or the link becomes a text file.

If a consumer has physical copies in both `.agents/skills` and `.claude/skills`, OpenCode can expose duplicates; configure its Claude-skill discovery explicitly.

MCP configuration lives in root `.mcp.json` for Claude Code, `opencode.jsonc` for OpenCode and `.codex/config.toml` for Codex. In the catalog's Claude setup, `serena` must be on the PATH of the process launching the harness (a uv tool install may require `~/.local/bin`); its `--context=claude-code` setting is harness-specific.
