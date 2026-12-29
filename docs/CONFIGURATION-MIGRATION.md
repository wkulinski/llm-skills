# Migrating skill settings to JSON

Use this guide when upgrading a skill that moves existing settings to JSON. Fresh installations can skip it. The procedure covers configuration files only. It leaves databases, running environments and the `multienv` registry untouched.

**Current status.** The checker and a [runnable example](DEVELOPMENT.md#declaring-consumer-requirements) are available. The shared owner maps the runtime settings and documentation paths. The task-plan owner maps review settings. Keep the existing settings active until the new release supplies a mapping for each setting you need to move.

## Prepare the upgrade

Finish active sessions and record the current revision and Git status. Keep a private copy of the affected files outside all Git worktrees, including ignored settings and startup instructions. Restrict access to your account.

[Export the reviewed release](INSTALLATION.md#1-select-and-inspect-an-immutable-source) to a separate directory. Set `NEW_SOURCE` to that export and `CONSUMER` to the absolute project root. Use the export only for inspection and comparison until the check passes.

## Identify the active settings

For each skill and the shared settings it uses, inspect the candidate's `consumer-transition.json` beside `consumer.json`. Compare it with the old release. Check review profiles and timeout, shared profile, standards, tools, cache, documentation paths, Slack settings, reports and pricing where applicable. Exclude templates, secrets and [process inputs](CONFIGURATION.md#inputs-that-stay-outside-configuration-json).

List every environment in use. The old loader reads files in this order.

| Order | Old source | Destination layer |
| --- | --- | --- |
| 1 | `.env` | Project |
| 2 | `.env.local` except in `test` | Local |
| 3 | `.env.<environment>` | Project |
| 4 | `.env.<environment>.local` | Local |

The loader selects `APP_ENV` after reading `.env` and defaults to `dev`. Record the last assignment in each layer and the final winner. Check shell and launcher overrides manually. If an expression or environment is uncertain, resolve it before switching. Never execute untrusted files.

## Copy each setting to its destination

Use the target file and field from the mapping. For example, `EXAMPLE_LABEL` in `.env` becomes `label` in `.agents/config/example.json`. The same key in `.env.local` becomes `label` in `.agents/config/example.local.json`.

For each old `docs_map` entry or JSON field, decide who owns the value before copying it. Move team settings to the project file. Move private settings only to an [ignored, untracked local file](CONFIGURATION.md#protect-private-settings). Keep the old sources intact during comparison. The [override example](CONFIGURATION.md#checking-a-local-override) shows why both layers must match separately.

For the shared owner, copy each document path to the same key under `documentation`
in `_shared.json` or `_shared.local.json`. Move `COMMIT_MESSAGE_DIR` to
`paths.commitMessageDir`. Keep module globs and absolute commit directories intact.
For each old key add a `docs:<KEY>` entry to the `_shared` inventory. Include
the active environments for this owner even when only documentation paths changed.

### Shared runtime settings

Compare every active environment with the `_shared` owner before switching.
Resolve any differences between dev and test. Both will use the same JSON settings.

| Previous variable | Field in `_shared.json` or `_shared.local.json` |
| --- | --- |
| `SKILLS_STACK_PROFILE` | `project.stackProfile` (use `generic` for an empty value) |
| `CQRS_MONOLITH_STANDARD_OVERRIDES` | `project.standards.cqrsMonolith` (only `1` becomes `true`) |
| `BIN_PATH` | `tools.binPath` |
| `CACHE_PATH` | `paths.cache` |

After migration, exporting `CACHE_PATH` has no effect. The placeholder
`<CACHE_PATH>` denotes the [resolved cache directory](CONFIGURATION.md#cache-and-durable-state).

### Plan reviewers

Check the `task-plan` owner. Convert `PLAN_REVIEW_1_*` through `PLAN_REVIEW_3_*`
to `review.profiles` in order. Map each slot to `harness`, `model`, `thinking`
and `mode`. Preserve gaps with `{}`. A local list replaces the whole project
list, so include any inherited fields. Move `PLAN_REVIEW_TIMEOUT_SECONDS` to
`review.timeoutSeconds` as a positive integer. Follow the [catalog privacy rules](CONFIGURATION.md#private-settings-in-this-catalog)
when working in this repository.

### QA matrix

If `.agents/qa-run.matrix.json` exists and `.agents/config/qa-run.matrix.json`
is absent, move the matrix to the latter path. A normal run stops with exit
code 2 until you do so, even if a local override exists. If both paths exist,
the project file under `.agents/config/` takes precedence. Compare the files
before retiring the old copy.

## Check the candidate against the project

Write an inventory using source identifiers and ownership labels only. Include `_shared` when applicable. An owner with no migration history takes an empty object and needs no transition file.

| Source identifier | Inventory value |
| --- | --- |
| `env:EXAMPLE_LABEL` | `auto` because the filename identifies the layer |
| `docs:MAIN_DOC` | `project` or `local` |
| `file:.old/settings.json#section.field` | `project` or `local` for that field |
| `file:.old/pricing.json` | `project` or `local` if the whole file has one owner |

For Slack, assign `file:.slack/config.json` to the chosen layer of `slack.json`.
Leave the token and state in place. For `opencode-workflow-economics`, assign
`file:.owe/config.json` and `file:.owe/pricing.json` to the corresponding
[settings and pricing files](CONFIGURATION.md#slack-and-cost-reports).
Move a nonempty `OWC_PATH` to `reportsPath` in the same layer and omit the field
for an empty value. Use `env:OWC_PATH` with `auto` when listing the old variable.
The old report tool read this variable only from the process environment, `.env`
and `.env.local`, even in `test`. The checker assumes the shared order above.
If another env file sets `OWC_PATH`, or you use only `test`, compare the old
report directory with `reportsPath` manually.
Check each integration separately with its own owner and active environments.

Replace the example inventory with your own. The command needs Node.js 22+ and Git. It reads the project without installing or rewriting files.

```bash
(
  cd "$CONSUMER" || exit 1
  node "$NEW_SOURCE/.agents/skills/_shared/scripts/check-config-transition.mjs" <<'JSON'
{
    "environments": ["dev"],
    "owners": {
        "example": {"env:EXAMPLE_LABEL": "auto"}
    }
}
JSON
)
```

**BLOCKED (exit 2)** means keep the old installation. Review the indicated locations privately, correct the inventory, ownership or destination and repeat. Obtain any missing mappings from the author. Check incompatible deployments in separate working copies.

**READY** covers the listed owners, environments and mapped settings. The check cannot find a setting absent from both your inventory and the candidate mappings. Confirm the inventory against the old release before proceeding.

## Switch to the new settings

After `READY` and the manual inventory check, [apply the update](INSTALLATION.md#update-and-rollback). Replace the old documentation block in `AGENTS.md` with the
[shared reader instructions](CONFIGURATION.md#ownership-and-skill-paths).
Compare the diff with your snapshot to confirm that all unrelated rules remain intact.
Only the transition checker reads the old block. Retire only migrated entries from active use. Keep the rest of `.env`, the Slack directory and report data intact.

Start a fresh session. Verify the profile, cache location and Git status. Confirm that private settings remain outside version control.
