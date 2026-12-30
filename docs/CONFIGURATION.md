# Consumer configuration

Use this guide after [installing the delivery](INSTALLATION.md). Examples belong in the **consumer project**: merge them with your existing rules, credentials, provider settings and permissions instead of replacing them with catalog files.

For the current release, start with [ownership and paths](#ownership-and-skill-paths). The [JSON settings example](#project-and-local-settings) at the end of this guide applies only to skills that have adopted the new reader.

## Private settings in this catalog

When working in **llm-skills** itself, keep the following settings in
[ignored, untracked files](#protect-private-settings) under `.agents/config/`.

| File | Settings specific to your machine or account |
| --- | --- |
| `_shared.local.json` | Your tool wrapper directory (`tools.binPath`) |
| `task-plan.local.json` | All reviewer profiles, including the program, model, reasoning level and mode |
| `opencode-workflow-economics.local.json` | OpenCode connection settings and agent groups (`hybrid_families`) |
| `opencode-workflow-economics.pricing.local.json` | The complete price list, including currency, model rates and any pricing metadata |

The catalog's `task-plan.json` sets only the 1200-second limit per attempt.
Without local profiles, plan review uses self-review. The shared
`opencode-workflow-economics.json` defines collection, privacy and tool mappings.
Supply your own local price list for estimates. If you run OWE `init`, keep
the generated project pricing file out of Git and put your rates in the local file.

Other consumer projects can choose which settings to share. The examples below
show how both layers work.

## Ownership and skill paths

| Owner | Content |
| --- | --- |
| Catalog | Skill instructions, shared runtime rules and helper scripts, scout adapter, session plugin, configuration templates |
| Consumer | `AGENTS.md`, documentation paths, active env, tool entrypoints, QA matrix, OpenCode/MCP config and trust |

In your `AGENTS.md`, point the agent at the delivered path contract. A minimal starting block is:

```md
## Skills
Use ./.agents/skills/_shared/references/skill-structure-contract.md for skill
path resolution and instruction priority. Follow the selected SKILL.md and
project rules. Runtime configuration comes from this project, not the catalog.

## Communication
As the main agent, personally read and apply the entire startup file before
your first decision or substantive reply, regardless of skill or delegation.
If the client requires an earlier message, only announce that work is starting.
Skip the read if you already have the complete current text. Otherwise run
this command from the project root as the only operation in the first tool call:

cat .agents/skills/_shared/references/runtime-core.md

Before continuing, recover visible gaps in smaller contiguous ranges through
the end of the file. If the file is absent
or recovery fails, report the gap and pause dependent steps. Reading this
file alone does not trigger `$context-refresh`.

Before choosing a workflow, apply the installation's
`.agents/skills/_shared/references/skill-routing-policy.md`. For project work
or a refresh request, follow section 1 of
`.agents/skills/_shared/references/runtime-quality-procedures.md`.
Apply local obligations before dependent decisions. Read the full quality
procedures before technical work. The main agent handles context refresh.

## Documentation paths
Run node .agents/skills/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC
at the consumer root. Request each needed field separately. The local JSON
file overrides the project file per field. Ask for a missing required path
before continuing the step that needs it.
```

For a shared installation, use the quoted absolute path chosen at installation time. Replace the command above with one like this.

```bash
cat "/absolute/path/to/shared/skills/_shared/references/runtime-core.md"
```

Use the same installation for the routing policy, quality procedures and skill structure contract. Replace their local path prefix as well. Never guess a home directory or commit a personal path to a shared `AGENTS.md`. Use a shared path only after checking it in every supported environment. From each project root, run the exact proposed command and compare its full output with the file from the agreed revision. For example, with `SOURCE` set to that reviewed export, substitute the same absolute path in both commands below.

```bash
cat "/absolute/path/to/shared/skills/_shared/references/runtime-core.md"
cmp "/absolute/path/to/shared/skills/_shared/references/runtime-core.md" "$SOURCE/.agents/skills/_shared/references/runtime-core.md"
```

Both commands must succeed. If the file is absent or differs, align the installations or use the local layout before sharing the instructions.

For the first refresh, merge this setting into the consumer's `.agents/config/_shared.json`.

```json
{"documentation": {"MAIN_DOC": "README.md"}}
```

Choose an existing project document. To use a different document on one machine,
[protect the local file](#protect-private-settings) and set only this field in
`.agents/config/_shared.local.json`.

```json
{"documentation": {"MAIN_DOC": "docs/local-start.md"}}
```

Run `node .agents/skills/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC`
from the project root. With both examples in place it prints `docs/local-start.md`.
Remove that local field to use `README.md` again. Refresh context after changes.
Ignore `var/agent/` in the project to keep workflow state private.

The [skill structure contract](../.agents/skills/_shared/references/skill-structure-contract.md) defines the path notation (`./`, `<skill_dir>`, `<skills_root>`), instruction priority and `shared_files` semantics.

When A supplies shared skills and B is the consumer, read **B's** `AGENTS.md` and resolve its document paths from B, even if the session is open elsewhere. B can be a main checkout or worktree outside A. Configure client discovery and role registration for A's actual paths; no copy into B or parent/child directory layout is required. See the [shared-installation example](INSTALLATION.md#shared-installation-and-private-project-data).

## Additional workflow paths

Merge only the fields needed by the selected workflows. Both layers use the same structure.
For example, the following project also uses module documentation and commit preparation.

```json
{
    "documentation": {
        "MAIN_DOC": "README.md",
        "AGENT_RULES_DOC": "AGENTS.md",
        "MODULE_INDEX_DOC": "docs/modules/README.md",
        "MODULE_DOCS_GLOB": "docs/modules/*/README.md",
        "SKILLS_INDEX_DOC": "docs/SKILLS.md"
    },
    "paths": {"commitMessageDir": "/tmp/"}
}
```

The local example above changes only the main document and retains the module glob,
index paths and commit directory. The table uses short names for fields under `documentation`.

Create a module index (it may state that there are no modules yet). A missing skills index is created by `$skills-index-refresh`.

| Key | Meaning and consumer |
| --- | --- |
| `MAIN_DOC` | Single project document; required by context-refresh and docs-sync |
| `AGENT_RULES_DOC` | Optional single rules document |
| `MODULE_INDEX_DOC`, `MODULE_DOCS_GLOB` | Module index and module README glob; required by docs-sync, which the commit path invokes when both fields are set |
| `paths.commitMessageDir` | Output directory for commit-message-write/git-commit; **an absolute directory such as `/tmp/` is allowed** |
| `SKILLS_INDEX_DOC` | Index destination required by skills-index-refresh |
| `HANDOFF_DOC` | Optional local handoff path; required by handoff-refresh |
| `TESTS_README`, `QUALITY_PROCEDURES_DOC` | Optional existing project documents |

Other paths are repository-relative to the consumer root. A missing required key blocks only the workflow that needs it; ask for the path before proceeding. The reader exits with code 1 for an unset field and 2 for invalid configuration.

## Cache and durable state

Set `paths.cache` in B's optional `.agents/config/_shared.json` or override it in `.agents/config/_shared.local.json`. Missing or empty values select `var/agent/cache`.

Run `node <skills_root>/_shared/scripts/artifact-path.mjs cache-root` with B as the actual working directory. The instructions use `<CACHE_PATH>` for the absolute directory returned by this command. Keep it strictly inside B, ignored by Git and separate from protected durable storage; existing symlink and path-boundary checks still apply.

Durable state remains under B's `var/agent/task-plan/`, `var/agent/plan-execute/` and `var/agent/code-implement/`, independently of cache configuration. These directories must not point to A's or another environment's data. The process creating an environment copies **configuration values**, then assigns its own paths and resources; it must not inherit a pointer or symlink to another store.

## Stack profile and tool entrypoints

Install Node.js 22+ on the shell's `PATH` first. The shell uses this Node to read JSON before selecting any project wrapper, including a wrapper named `node`. A wrapper available only through `tools.binPath` cannot start the reader.

The [template](../.agents/skills/_shared/templates/_shared.dist.json) is optional. For example, a PHP team can put these settings in `.agents/config/_shared.json`.

```json
{
    "project": {"stackProfile": "php-symfony-postgres", "standards": {"cqrsMonolith": true}},
    "tools": {"binPath": "bin/proxy"},
    "paths": {"cache": "var/agent/cache"}
}
```

A developer can choose portable rules, native tools and a separate cache in the [ignored and untracked](#protect-private-settings) `.agents/config/_shared.local.json`.

```json
{
    "project": {"stackProfile": "generic", "standards": {"cqrsMonolith": false}},
    "tools": {"binPath": ""},
    "paths": {"cache": "var/agent/private-cache"}
}
```

Omit fields to inherit them. The defaults are `generic`, CQRS disabled, no wrapper prefix and `var/agent/cache`. CQRS requires the PHP profile after both layers are resolved. Profile errors stop the shell resolver with exit code 2. Run these checks in B, adjusting the installation path for an external catalog.

```bash
node .agents/skills/_shared/scripts/shared-settings.mjs
source .agents/skills/_shared/scripts/env-load.sh
resolve_stack_profile
resolve_tool_cmd node
node .agents/skills/_shared/scripts/artifact-path.mjs cache-root
```

The first command reports values and their sources. Keep its output private. The tool resolver tries the executable wrapper, caller candidates in order, then the native command. Keep application variables in env files. Before upgrading, [compare every active environment](CONFIGURATION-MIGRATION.md) using owner `_shared`. Finish active sessions before changing cache paths. Refresh context after changing [the profile or CQRS](../.agents/skills/_shared/references/project-profiles.md).

## Slack and cost reports

Each file below lives in `.agents/config/`. Local settings override individual
project settings. Keep local files [ignored and untracked](#protect-private-settings).

| Project file | Private file | Purpose |
| --- | --- | --- |
| `slack.json` | `slack.local.json` | Slack identity, channels, messages and downloads |
| `opencode-workflow-economics.json` | `opencode-workflow-economics.local.json` | Optional collection, privacy and report settings |
| `opencode-workflow-economics.pricing.json` | `opencode-workflow-economics.pricing.local.json` | Rates required for estimates |

Slack uses the nearest project with either Slack file, or the project selected
by `SLACK_PROJECT_ROOT`. An empty object is enough. Keep `.slack/user-token`
in that project with mode `0600`. If either `channels` or `aliases` is local,
or only the local file exists, channel edits go to the local file. Otherwise
they go to the project file. See [Slack settings](../.agents/skills/slack/references/configuration.md).

For the [catalog itself](#private-settings-in-this-catalog), keep prices local.
Economics resolves relative paths against `--directory` or the current directory.
`init` creates the two project files and preserves existing ones unless you use
`--force`. Local files remain untouched. Each of `--config` and `--pricing`
replaces its own pair. A local `privacy.include_titles` inherits other privacy
fields, while `models` replaces the entire rate table. Reports go to
`--analysis-dir`, then local or project `reportsPath`, then
[`<CACHE_PATH>/owc`](#cache-and-durable-state), in that order.
For example, set `{"reportsPath":"var/agent/owc"}` in the economics configuration.

## OpenCode agent runtime (model + thinking)

The [delivered template](../distribution/linux-opencode/opencode.json.dist) is a merge example, **not ready-to-run config**. In the consumer's `opencode.jsonc`:

- register the actual local or shared skills path under `skills.paths`;
- configure `agent.context-scout` with an available provider/model ID and a reasoning `variant` supported by the provider. There is no automatic fallback.
- allow the main agent to delegate discovery to the scout and preserve its read-only code permissions. The scout may write its complete JSON only to the exact attempt path supplied by the controller, through the native `write` or `apply_patch` tool exposed by its profile; read-only shell access is permitted only when file tools are unavailable, under the shared playbook boundaries.

Role definitions belong in `.opencode/agents/`; model/thinking overrides belong in consumer config, not `.env` or the adapter Markdown.

Configure MCP servers with your own commands, credentials and tool permissions. Codebase Memory and Serena are optional layers with a file fallback; Context7 and other services are needed only by workflows that use them. Local MCP commands are arrays in OpenCode config; see the [OpenCode configuration documentation](https://opencode.ai/docs/config/). GitHub authentication is needed only for GitHub workflows.

Restart the whole OpenCode process, including a running web/server process, after config, adapter, skill or plugin changes; a new session in the old process does not reload them.

### Private tool contexts

The environment creator owns each B's data directories, MCP configuration and connection lifecycle. Share executables and skill instructions, while assigning separate stores and runtime processes/endpoints to parallel environments. A different project record in a shared database or one switchable active project is not an independent context. These requirements do not require B under A.

For Codebase Memory, provide a private store (for the checked local binary, `CBM_CACHE_DIR`), an allowed root covering B (`CBM_ALLOWED_ROOT`) and a dedicated runtime for B. When sharing a wrapper anchored in A, explicitly configure B's absolute resource paths rather than inheriting the wrapper's defaults.

Preparing and updating B's index belongs to the environment creator; scouts do not index or repair the server. Pass its ready index names and preparation result through the handoff's existing `constraints`, with store/runtime ownership. Without all of these confirmations the scout uses files without querying that connection.

With confirmed readiness, `list_projects` verifies the name, `root_path` and branch. It is not a readiness or isolation certificate, and a `status: ready` field is not required. The live fixture used a local build identifying as `dev`: explicit indexing returned `status: indexed`, and `list_projects` returned the correct root and branch without `status`. The scout then used that index and verified evidence directly in B. A missing matching ready index or another branch requires file fallback and a concrete diagnostic in `risks`.

The checked scope establishes explicit preparation and lookup, not a guarantee that a watcher will keep every later source edit or branch current. Validate automatic refresh for the deployed version in the environment's preparation mechanism; enabling a watcher alone is not proof of readiness. Local `dev` observations must not be advertised as a guarantee for other builds.

For Serena, confirm private state and B's absolute active root before symbol operations. The live fixture used separate `SERENA_HOME` directories and processes, with the project bound at startup. Symbol lookup and editing worked without an exposed `activate_project`; another environment stayed unchanged.

Startup binding is sufficient. Activate only on an owned connection that needs and exposes it. With unconfirmed ownership, a wrong root or unavailable symbols, use files; never switch another environment's active project.

The [symbolic-tool policy](../.agents/skills/_shared/references/symbolic-navigation-and-editing-policy.md#2a-preflight-sereny) and [repository-context policy](../.agents/skills/_shared/references/repository-context.md) remain the procedural owners.

### Session model environment

Run `node .agents/skills/_shared/scripts/session-profile.mjs detect` directly in the agent shell for optional diagnostics. Partial or unknown metadata alone does not block a work package.

- Codex uses `CODEX_THREAD_ID` (fallback `CODEX_SESSION_ID`) to locate one rollout under `$CODEX_HOME/sessions` (default `~/.codex/sessions`). The latest turn context must match the open task.
- Claude Code uses `CLAUDE_CODE_SESSION_ID` under `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`). On Linux it matches the parent Bash command from procfs to one pending tool call in the session or its subagents. Run Node directly. Wrappers, unavailable transcripts or conflicting effort settings can prevent detection. `CLAUDE_EFFORT` alone supplies only reasoning.
- Both adapters rely on local runtime formats. They inspect a bounded tail of session files in memory and emit only profile fields. Mixed harness identifiers disable automatic detection. No transcript is sent over the network.

For OpenCode, the delivered `.opencode/plugins/session-model-env.js` exposes the active profile to **agent shell calls**:

| Variable | Meaning |
| --- | --- |
| `OPENCODE_SESSION_MODEL` | Runtime provider/model identifier |
| `OPENCODE_SESSION_VARIANT` | Exact reasoning variant; omitted for the neutral default |
| `OPENCODE_SESSION_AGENT` | Agent name for diagnostics |
| `OPENCODE_SESSION_ID` | Session ID for diagnostics |

Terminal `!`/PTY commands may not receive these values; inspect them in an agent shell call.

Planning and execution require no model list. For execution, `next` supplies `selected.difficulty` with `level` and `rationale`, or `null` for unrated work. For advice only, ask [plan-execute](../.agents/skills/plan-execute/SKILL.md) which economical profiles could handle the remaining work. This leaves the active plan unchanged.

### External plan review

In [this catalog](#private-settings-in-this-catalog), configure reviewers only in
`.agents/config/task-plan.local.json`. Both files are optional for consumer projects.
For example, a consumer team can start from the [inactive template](../.agents/skills/task-plan/templates/task-plan.dist.json)
and share a limit and a reviewer in `.agents/config/task-plan.json` as follows.

```json
{
    "review": {
        "timeoutSeconds": 600,
        "profiles": [
            {"harness": "claude", "model": "claude-sonnet-5-5", "thinking": "low", "mode": "auto"}
        ]
    }
}
```

To use Codex first and OpenCode second, put the following in the ignored, untracked `.agents/config/task-plan.local.json`. This replaces the whole list and keeps the team's 600-second limit. It also works without the team file, with 1200 seconds per attempt.

```json
{
    "review": {
        "profiles": [
            {"harness": "codex", "model": "gpt-6.1-sol", "thinking": "medium", "mode": "auto-review"},
            {"harness": "opencode", "model": "commandcode/deepseek/deepseek-v4.1-flash", "thinking": "high", "mode": "build"}
        ]
    }
}
```

To keep the team list, set only `review.timeoutSeconds` locally to a positive integer. A local `profiles: []` selects self-review. Both layers follow the same [mode mapping](../.agents/skills/_shared/references/review-session-contract.md#konfiguracja) and [permission considerations](../SECURITY.md#workflows-with-external-effects). Codex `auto-review` passes `--sandbox workspace-write` and `approval_policy="never"`. OpenCode `build` passes `--agent build`.

Direct execution requires a POSIX runtime (use WSL on Windows). The reviewer CLI runs with the coordinator's environment: the resolver uses `tools.binPath` in B and loads B's application environment in a separate shell. Values loaded there stay in that shell. The CLI must support these noninteractive options; unsupported settings fail the profile instead of selecting defaults. Model ids can differ between harnesses.

List up to three profiles in preference order. Empty entries are silent. Missing or extra fields, paths to programs, flags, commands, unsupported modes and Codex `read-only` produce warnings and skip that entry. A reviewer must write a response file. If no attempt succeeds the author reviews the plan.

Changes to review settings apply to new jobs. Prepared jobs retain their settings.

Failed profiles stay disabled for subsequent rounds of the same planning cycle; changing a profile's settings re-enables it. A valid report requesting repairs remains a successful review. A new cycle after a terminal ready/blocked decision resets the ladder. This memory belongs to the cycle's review jobs, not to global provider state.

## Multienv settings

The managing checkout supplies `.agents/config/multienv.json` and an optional ignored, untracked `.agents/config/multienv.local.json`. A complete local manifest also works alone. Override individual fields such as `git.baseRef`, replacing lists and named binding maps as units. An explicit `--config` path resolves from the invocation directory and replaces both files. `--adapter-root` reads both files from the selected checkout instead, without inheriting private settings from the managing checkout. The [engine](../.agents/skills/multienv/references/configuration.md) keeps the registry, locks and installation ID in the managing checkout in every mode.

## QA and further configuration

Configure your checks in `.agents/config/qa-run.matrix.json`. For an existing installation, see the [QA migration instructions](CONFIGURATION-MIGRATION.md#qa-matrix).

You can set any field in the [ignored and untracked](#protect-private-settings) `.agents/config/qa-run.matrix.local.json`. For example, `{"sections":{"JS_CHANGED":{"commands":["npm test"]}}}` replaces the entire command list of an existing section and inherits its patterns and execution modes. Named runners and pattern lists are replaced by name. A complete local matrix works alone. Use `--dry-run --json` to obtain the effective `matrixHash` for selections. Explicit `--config` selects just that file.

On a fresh installation with neither configuration layer, [qa-run](../.agents/skills/qa-run/SKILL.md) copies the empty template. Projects without checks can keep it. A full run then reports `PASS` with zero commands. Add your own commands before relying on [git-commit](../.agents/skills/git-commit/SKILL.md) to run automated checks.

To let workflows run a single test or a few checks instead of the whole matrix, add named test runners to the matrix. A runner is never part of full QA; its `tool` is resolved through `resolve_tool_cmd` and selectors are passed as separate arguments:

```json
"targetedTests": {
    "codeception": {"tool": "composer", "args": ["--proxy-quiet", "test", "--"], "parser": "codeception-junit"}
}
```

A `point` or `partial` run reads a selection file stored under `<CACHE_PATH>`. Its result covers only the selected checks.

```bash
node <skills_root>/qa-run/scripts/run-matrix.mjs --scope point --selection <CACHE_PATH>/qa-selection.json
```

The selection format, ordering and session rules are owned by [qa-run](../.agents/skills/qa-run/SKILL.md); when to run which check is owned by [runtime guidelines §5](../.agents/skills/_shared/references/runtime-collaboration-guidelines.md#5-qa-command-policy-single-source-of-truth).

## Project and local settings

**Applies to skills that declare their settings in `consumer.json`.** The catalog currently includes a reader and a transition check. The examples use a fictional skill called `example`. Shared runtime settings and external plan review use the JSON files described above. Other workflows retain their documented inputs.

### How the reader selects a value

For each setting, the first available source wins.

1. An argument supported by that skill.
2. Your optional `.agents/config/<name>.local.json`.
3. The team's `.agents/config/<name>.json`.
4. The default supplied by the skill.

For example, the local counterpart of `example.pricing.json` is `example.pricing.local.json`. Any setting can be overridden. A local file can supply all required settings on its own. If you explicitly select a configuration file, the reader uses that file alone in place of the pair.

Omit a field to inherit it. The reader validates explicit values such as `null`, `false`, `0`, `""` and `[]` in both layers. An invalid value stops the affected operation even if a higher layer would hide it. Lists and object-valued settings are replaced as a whole. Fields grouped in a section inherit independently.

### Protect private settings

Add `.agents/config/*.local.json` to the project's `.gitignore`. Before putting private data in a file, check both conditions from the project root.

| Command | Expected result |
| --- | --- |
| `git check-ignore -q -- .agents/config/example.local.json` | Exit code 0 |
| `git ls-files -- .agents/config/example.local.json` | No output |

An ignore rule cannot protect a tracked file. Resolve tracking first. Use regular files without symlinks. Keep secrets outside both files and never copy the combined result into the team file.

### Checking a local override

Suppose the old `.env` sets `EXAMPLE_LABEL=team` and `.env.local` sets `EXAMPLE_LABEL=personal`. For the example skill in `dev`, the team sets two fields in `.agents/config/example.json`.

```json
{
    "label": "team",
    "timeoutSeconds": 30
}
```

Your `.agents/config/example.local.json` overrides just the label.

```json
{
    "label": "personal"
}
```

The effective label is `personal` and the timeout is still 30 seconds. Removing the local label restores `team`.

| Team file during migration | Effective label | Transition check |
| --- | --- | --- |
| `"label": "team"` | `personal` | `READY` |
| `"label": "changed"` | `personal` | `VALUE_CONFLICT` |
| No `label` field | `personal` | `MISSING_TARGET` |

In the last two cases, restore the team setting before switching. The private override hides the problem during normal use. See the [migration procedure](CONFIGURATION-MIGRATION.md) or [run this example in a temporary project](DEVELOPMENT.md#declaring-consumer-requirements).

### Inputs that stay outside configuration JSON

| Variable | Purpose |
| --- | --- |
| `OWE_OPENCODE_BIN` | Selects the OpenCode executable for the launcher. |
| `PASEO_READY_TIMEOUT` | Sets how long the launcher waits for Paseo readiness. |
| `PLAYWRIGHT_GUI_BASE_URL` | Supplies the browser URL when the task gives none. If both are missing, ask for the URL. |
| `PLAYWRIGHT_GUI_LOGIN_URL` | Supplies a loopback-only login address for the browser bootstrap. It cannot replace the application URL. |
| `PLAYWRIGHT_GUI_STORAGE_STATE` | Selects a relative browser state file under `.playwright-cli/auth/` in the project. |
| `SLACK_PROJECT_ROOT` | Selects the project directory for Slack operations. |
| `PHP_STRUCTURE_TOOL_REPO_ROOT` | Selects the repository root for PHP structure tooling. |

Keep secrets (including browser credentials), session variables, diagnostic flags and internal child-process parameters outside both JSON layers.
