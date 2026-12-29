# First safe result

The goal is to establish project context **without changing application code,
running full QA or making a commit**. Installation and configuration still change
the consumer repository; review those changes separately.

## Before you start

Use a disposable copy or recoverable snapshot of a Git project with at least one
commit (a resolvable `HEAD`). You need Linux, Git, Bash and Node.js 22+ for the
reference delivery, plus OpenCode with a usable model account. The project does
not need to be a PHP application: this example uses the generic core.

1. Follow [installation](INSTALLATION.md) steps 1–2 to deliver the starter files.
2. In the consumer, merge the [AGENTS startup instructions](CONFIGURATION.md#ownership-and-skill-paths).
   Run the startup command in that block from the consumer root and confirm
   that you can read the entire file before starting a session.
   Merge `{"documentation":{"MAIN_DOC":"README.md"}}` into `.agents/config/_shared.json`.
   Confirm that `README.md` describes your project. This is the only path needed for the first refresh.
   To switch documents locally, set `{"documentation":{"MAIN_DOC":"docs/local-start.md"}}`
   in the [ignored, untracked local file](CONFIGURATION.md#protect-private-settings)
   `.agents/config/_shared.local.json` and make sure that document exists.
   Add `var/agent/` to the
   consumer's `.gitignore` so cache and durable work state stay local.
   Keep canonical working plans local while allowing optional read-only publications:

   ```gitignore
   /.agents/config/*.local.json
   /var/agent/
   /docs/drafts/
   /docs/plans/*
   !/docs/plans/issue-*/
   ```

   Replace an existing `/docs/plans/` rule with the last two lines; leaving the
   parent directory ignored would also hide its publications. The publisher
   reports ignored outputs instead of editing `.gitignore` or forcing staging.
3. Register the installed skills path in [OpenCode](CONFIGURATION.md#opencode-agent-runtime-model--thinking).
   Configure the scout and its tools before delegated discovery. You can run
   the first refresh without them. Restart OpenCode.
4. Run the [context preflight](INSTALLATION.md#context-preflight).
   This context-only run needs no plan or QA matrix.

## Check the installed generic profile locally

In a **fresh Bash shell at the consumer root**, with the generic profile unset
or explicitly configured and no PHP/CQRS override, run:

```bash
source .agents/skills/_shared/scripts/env-load.sh
ensure_repo_env_loaded
resolve_stack_profile
NODE_CMD="$(resolve_tool_cmd node node)"
"$NODE_CMD" --version
"$NODE_CMD" .agents/skills/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC
```

Expected result: `generic`, a Node version such as `v22.x.x`, then the selected document path. If the result
is `php-symfony-postgres`, check the project's [shared settings](CONFIGURATION.md#stack-profile-and-tool-entrypoints). Existing PHP consumers
follow [the migration steps](CONFIGURATION-MIGRATION.md#shared-runtime-settings).

## Invoke the first skill

Open the consumer root in the restarted OpenCode instance and send this prompt to
the agent:

```text
$context-refresh Quick. Load this project's context and report the manifest path
and any missing configuration. Do not edit application code, run full QA, or commit.
```

The main agent runs Quick by default. Request Full explicitly for a wider
document review. Neither mode delegates the refresh to the discovery scout.
See [context-refresh](../.agents/skills/context-refresh/SKILL.md) for the selection rules.

Expected outcome for a complete refresh:

- a short context summary;
- the effective `documentation` fields and documents used, including your `MAIN_DOC`;
- a change inventory and a validated and verified v2 context manifest under [`<CACHE_PATH>`](CONFIGURATION.md#cache-and-durable-state)
  (default `var/agent/cache/`); use the returned paths;
- a list of missing files or tools, if any.

Compare `git status --short` before and after: it should remain unchanged; cache
files stay ignored. If the agent asks for a missing `MAIN_DOC`, supply the real
consumer path and update the map. If a role or tool cannot start, see
[troubleshooting](TROUBLESHOOTING.md).

## Next steps

Use the [skills index](SKILLS.md#trigger-table) to route by intent. Planning,
implementation, QA and commit are separate requests; a commit needs explicit
permission. For an existing plan, ask to execute its next WP.

Optional publication is a separate task-plan operation: explicitly bind a
canonical plan to a full GitHub issue URL, assess its final content (an explicit
empty selection is valid), then publish it to `docs/plans/issue-<number>/`. A
plan sourced from the issue is published as `docs/plans/issue-<number>/plan.md`,
other linked plans of the same issue get files named from their titles, and
`README.md` is the generated index of published plans.
See the [publication contract and command examples](../.agents/skills/_shared/references/task-plan-contract.md#publikacja-do-czytania)
and the [task-plan workflow](../.agents/skills/task-plan/SKILL.md#ocena-i-publikacja-planu).

The publication is not a new review or an input to plan execution. It remains
readable after a fresh checkout, even if the ignored local binding, assessment
or sources are unavailable. Missing inputs block refresh without deleting or
reconstructing anything. Manual output edits are conflicts requiring explicit
reconciliation; there is no automatic adoption/force mode. After WP completion
or any changed plan/report, the owner must confirm or correct the assessment
for final bytes. Commit preparation only refreshes one existing binding and
does not repeat that assessment or discover other plans.
