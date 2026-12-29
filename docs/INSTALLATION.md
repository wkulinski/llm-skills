# Reference delivery: Linux and OpenCode

Reference procedure for the **v1 delivery contract** on Linux with OpenCode. It copies regular files and does not depend on LSM. LSM, the recommended installer, implements the same contract; its correctness and release testing belong to LSM.

For an existing installation, see [update and rollback](#update-and-rollback). If the release changes where a skill reads settings, follow the [configuration migration guide](CONFIGURATION-MIGRATION.md) before applying it.

## Delivery and ownership

The versioned specification is [`distribution/linux-opencode/manifest.json`](../distribution/linux-opencode/manifest.json). Its directory selectors expand at the **pinned source revision** into a sorted list of file paths, SHA-256 hashes and executable flags. Review that concrete list, not just the selector names. The delivered set contains:

- the [12-skill starter closure](SKILLS.md#starter-set-and-dependency-closure), including each skill's scripts, references and assets;
- all of `_shared`, including transitive local module dependencies and the PHP standards (activated only by the [stack profile](CONFIGURATION.md#stack-profile-and-tool-entrypoints));
- the three conditional specialist branches (`dev-mate`, `frontend-ui-consistency`, `php-structure-refactor`), for 15 skills total;
- the `context-scout` adapter for repository discovery;
- `.opencode/plugins/session-model-env.js` (automatically loaded project plugin);
- OpenCode and env **templates** plus the license, placed under `.agents/skills-templates/`, not over the consumer's active configuration.

The catalog's `.claude/skills` symlink, other plugins and machine-specific MCP wrapper are **not** copied. A symlink in the source or target paths, a missing declared shared file, a missing skill definition or a non-regular payload stops the copy with a concrete error.

Consumer-owned files (`AGENTS.md`, documentation, QA matrix, OpenCode/MCP/provider config, permissions and secrets) are never copied. On first installation even an existing byte-identical payload file is a conflict, because its ownership cannot be inferred; this includes an existing role adapter or plugin.

For a selective installation, keep each chosen skill directory and its `shared_files` under the same skills root. Include the skills for the workflows you invoke. For example, `context-refresh` with its declarations suffices for the [first context check](FIRST-USE.md#invoke-the-first-skill). Its cache, inventory and manifest helpers run from the consumer root. The scout adapter is for separate repository discovery.

The optional [`multienv` skill](../.agents/skills/multienv/SKILL.md) is outside the default skill set above. A selective installer delivers its directory and the exact `shared_files` declared by that definition, preserving executable modes. The delivered files include the shared engine and configuration template. The active configuration remains consumer-owned. DEV and TEST activation are separate commands.

### multienv delivery and updates

Choose and record the full commit hash of a reviewed catalog revision that contains the [example project](../.agents/skills/multienv/examples/project/README.md). Choose a branch or tag that points at that commit and substitute its name for `REVIEWED_REF` in the consumer's LSM source entry.

```json
{
    "source": "https://github.com/wkulinski/llm-skills/tree/REVIEWED_REF/.agents/skills",
    "skills": ["multienv"]
}
```

In an isolated copy of the consumer, run `lsm sync --update` from its root. Compare the source's `resolvedCommit` in `skills.lock.json` with the full hash you reviewed. If the reference moved, resolve the lock again from a branch or tag at the approved commit before changing the consumer. Transfer the reviewed manifest and lock together, then run `lsm sync` in the consumer. To reinstall, restore the same two files and run `lsm sync` without `--update` in a clean checkout. Verify that the lock and installed modes match the first installation. Preserve consumer-owned configuration.

The selected skill directory and every path in `shared_files` must be available under the same skills root. For a colocated installation that root is `.agents/skills`; for a shared installation, set the absolute path. The selective payload includes `multienv/scripts/cli.mjs`, `multienv/templates/multienv.dist.json`, `multienv/assets/dependency-writer.sh` and `multienv/examples/project/` including its hidden configuration, Compose files and seed data. Keep the whole directory and executable modes.

```bash
SKILLS_ROOT="$(pwd)/.agents/skills"
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" --help
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" init-config
# Set namespace and git.baseRef. Add Compose inputs when enabling DEV or TEST.
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" check-config
```

In a disposable Git project using the example, copy the contents of `multienv/examples/project/` including dotfiles before committing them. The example already contains its active JSON, so proceed from its README to `check-config`. Use `init-config` for a new declaration. It refuses to overwrite an existing configuration. Successful `check-config` is the preflight before starting DEV or TEST.

To upgrade, generate and verify a new lock for the next exact commit using the same procedure. Compare the managed files and retain the prior lock and snapshot for rollback. The consumer owns its registry, UUID and locks. Container images that run the CLI must include the same complete static payload. Local bind mounts must resolve to the selected installation.

## Shared installation and private project data

A is the installation supplying `<skills_root>`, helpers and role instructions; B is the consumer project, either a main checkout or a Git worktree. Installing inside B gives the colocated case A=B. B may also use a complete shared installation A outside its directory, without copying skills into every worktree. The reference-copy steps below deliver the colocated set; sharing an existing installation does not change its dependency or integrity requirements.

Run a helper from A with its actual working directory in B:

```bash
SKILLS_ROOT=/absolute/path/to/shared/skills
PROJECT_B=/absolute/path/to/project-or-worktree
cd "$PROJECT_B"
node "$SKILLS_ROOT/_shared/scripts/artifact-path.mjs" cache-root
```

Git root/branch, active env, documentation and workflow data come from B, including a worktree whose `.git` is a file. Read B's `AGENTS.md`; resolve documentation paths there and use the returned absolute cache path. The [shared path contract](../.agents/skills/_shared/references/skill-structure-contract.md) defines these rules. Shared binaries and instructions are allowed; each environment owns its data, tool state and connections as described in [consumer configuration](CONFIGURATION.md#private-tool-contexts).

The client must discover the shared skills and allow reads from A. For delegated discovery, also register `context-scout` and allow it to write B's attempt file. OpenCode 1.19.5 was exercised with shared adapters loaded through `OPENCODE_CONFIG_DIR`, with A outside the session opened in B, and with B accessed from a session in A. An actual permission denial belongs to client configuration; moving B under A is not an isolation requirement. After config changes, restart the process.

Live native `task` primary/fallback and the canonical controller were checked for the local checkout, independent B and worktree. The successful fallback checks used an explicitly approved DeepSeek test override; they do not certify every configured provider/model pair. Codex shell tools were also used to run absolute A helpers with `workdir` B. For Claude Code, apply the same helper/cwd contract through its working-directory control. Native scout delegation in Claude Code and Codex was not tested; discovering a skill does not establish it.

## 1. Select and inspect an immutable source

Prerequisites: Linux, Git, Bash, Node.js 22+ and an existing consumer repository. OpenCode and authenticated model providers are needed for agent runs, not for the copy. Config shapes were checked against OpenCode 1.18.x.

Use a trusted local clone of this catalog. Choose a reviewed release tag or full commit hash; do not install from an unpinned branch tip or a dirty working tree. The selected revision must include this document and the delivery helper.

```bash
CATALOG=/absolute/path/to/llm-skills
CONSUMER=/absolute/path/to/consumer
REV='replace-with-reviewed-tag-or-full-commit-hash'
COMMIT=$(git -C "$CATALOG" rev-parse --verify "$REV^{commit}")
WORK=$(mktemp -d)
mkdir "$WORK/source"
git -C "$CATALOG" archive "$COMMIT" | tar -x -C "$WORK/source"
SOURCE="$WORK/source"
node "$SOURCE/distribution/reference-copy.mjs" --help
node "$SOURCE/distribution/reference-copy.mjs" list "$SOURCE" > "$WORK/files.json"
```

Inspect `files.json` and the source itself. Keep `COMMIT`, the expanded list and the exported source together for update/rollback, and record the commit in your change log; the receipt records only the payload's `contentSha256`. The hashes detect drift, not publisher identity. The helper never fetches sources, executes their scripts or installs packages.

## 2. Preview, compare, then copy

Make a recoverable consumer snapshot first, including ignored configuration you want to protect. Do not run copies concurrently with agent edits or another installer.

```bash
node "$SOURCE/distribution/reference-copy.mjs" copy "$SOURCE" "$CONSUMER" > "$WORK/preview.json"
# Review every add/update/remove in preview.json and the candidate contents.
git -C "$CONSUMER" status --short
node "$SOURCE/distribution/reference-copy.mjs" copy "$SOURCE" "$CONSUMER" --apply
git -C "$CONSUMER" diff -- .agents/skills .opencode/agents .opencode/plugins/session-model-env.js
git -C "$CONSUMER" status --short
```

Dry-run is the default and writes nothing to the consumer. New files are untracked, so `git diff` alone is not a review of them: use the expanded list and read the candidate source files before `--apply`, then inspect `git status`. For an existing path, `git diff --no-index -- "$CONSUMER/path" "$SOURCE/path"` shows the candidate difference (exit code 1 means a difference, not an error).

On success, `.agents/skills-delivery.json` records the managed file set with hashes and modes; keep it with your snapshot and do not edit it. For a conflict, compare the local file to the candidate and either keep the local installation or move the file outside the delivery paths before retrying. There is no `--force` or implicit configuration merge.

Conflicts are checked before the first write, but the batch is **not a filesystem transaction**: an I/O error or interruption can leave a partial copy. Restore the consumer snapshot before retrying.

## 3. Integrate consumer configuration explicitly

Node.js 22+ must be available on PATH before the JSON reader starts. A project wrapper named `node` selected by that reader cannot supply the initial runtime. Selective installations need the shared declaration, template, validator and imports listed in `shared_files`.

The installer leaves both settings files to the consumer. For a first refresh, merge
`{"documentation":{"MAIN_DOC":"README.md"}}` into `.agents/config/_shared.json`.
To override only that path, put `{"documentation":{"MAIN_DOC":"docs/local-start.md"}}`
in the [ignored and untracked](CONFIGURATION.md#protect-private-settings) `.agents/config/_shared.local.json`.
From B, run `node .agents/skills/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC`
and check that the selected document exists. Use the installed helper in A for a shared installation.

The local file also overrides individual fields for the profile (`project.stackProfile`), CQRS (`project.standards.cqrsMonolith`), wrappers (`tools.binPath`) and cache (`paths.cache`). See [examples for both layers](CONFIGURATION.md#stack-profile-and-tool-entrypoints). Check the sources with `node .agents/skills/_shared/scripts/shared-settings.mjs` in B. Run `node .agents/skills/_shared/scripts/artifact-path.mjs cache-root` for the absolute `<CACHE_PATH>`.

Compare the delivered templates and merge local values using [consumer configuration](CONFIGURATION.md):

- [AGENTS and shared documentation settings](CONFIGURATION.md#ownership-and-skill-paths), including [additional workflow keys and path exceptions](CONFIGURATION.md#additional-workflow-paths);
- [stack migration and tool entrypoints](CONFIGURATION.md#stack-profile-and-tool-entrypoints);
- [OpenCode roles, MCP and session metadata](CONFIGURATION.md#opencode-agent-runtime-model--thinking);
- [consumer QA configuration](CONFIGURATION.md#qa-and-further-configuration).

## 4. Preflight before invoking a workflow

```bash
node "$SOURCE/distribution/reference-copy.mjs" verify "$SOURCE" "$CONSUMER"
```

For the full starter, `verify` checks payload integrity and the presence of `AGENTS.md` and `opencode.jsonc` in the consumer project. It names any missing dependency and exits nonzero. The [QA matrix](CONFIGURATION.md#qa-and-further-configuration) is optional at installation time. For a context-only first run, use the context preflight below.

### Context preflight

- In a fresh Bash shell at B's root, source `<skills_root>/_shared/scripts/env-load.sh` from A, run `ensure_repo_env_loaded`, then `resolve_stack_profile`; require the intended result and no error.
- Before delegated discovery, inspect `opencode debug agent context-scout`. Check the intended profile and read-only scout permissions, including the profile's native `write` or `apply_patch` tool and read-only shell access only when file tools are unavailable.
- Only query Codebase Memory after the environment owner confirms its private store, runtime and index readiness; otherwise use the documented file fallback.
- Check Serena's private context before code operations. See [private tool contexts](CONFIGURATION.md#private-tool-contexts); other MCP tools are required only by the workflows that use them.

### Verify consumer requirements after either delivery

After LSM sync or reference copy, run this from the consumer root. Set `SKILLS_ROOT` to the installed skills directory. Substitute an installed name for `qa-run` when testing a different selection.

```bash
node --input-type=module - "$SKILLS_ROOT" qa-run <<'JS'
import path from "node:path";
import {pathToFileURL} from "node:url";
const [, , root, skill] = process.argv;
const reader = await import(pathToFileURL(path.resolve(root, "_shared/scripts/consumer-config.mjs")));
const owner = reader.discoverConsumerConfig(skill);
console.log(owner.owner, owner.ownConfig, owner.dependencies, owner.files.map(f => [f.project, f.local]));
JS
```

Compare the listed requirements with the selected workflows. Check each declared shared file against the pinned source, including executable modes. Resolve missing declarations or templates in the owning skill before switching. For QA, run `node "$SKILLS_ROOT/qa-run/scripts/run-matrix.mjs" --dry-run --json` against a configured fixture. For multienv, run `node "$SKILLS_ROOT/multienv/scripts/cli.mjs" resolve 7` in a disposable configured checkout. If issue 7 has no environment, expect `environment: "missing"` and exit 1. Repeat after updating. Remove the skill from the selection in the disposable project, sync again and verify that remaining skills still resolve. Compare both layers in `.agents/config/` and the multienv state with the private backup after each step. Restore the previous lock and selection or the previous reference source to roll back.

### Additional workflow checks

- For execution, validate the plan and inspect the first unfinished work package with `node .agents/skills/plan-execute/scripts/execute.mjs next --path <plan>`. This updates the local plan pointer. Ask for advice separately to keep it unchanged.
- See [session metadata](CONFIGURATION.md#session-model-environment) for optional detection of the current model and reasoning level.
- Before QA/commit, validate the project-specific QA matrix through the qa-run workflow.

## Update and rollback

Keep the old exported source and receipt/snapshot. Export the next **pinned** revision into another directory, expand its manifest, and compare the old/new lists and source diff before copying. For example:

```bash
node "$NEW_SOURCE/distribution/reference-copy.mjs" list "$NEW_SOURCE" > "$WORK/new-files.json"
diff -u "$WORK/files.json" "$WORK/new-files.json"
node "$NEW_SOURCE/distribution/reference-copy.mjs" copy "$NEW_SOURCE" "$CONSUMER"
# For a configuration change, complete the check in CONFIGURATION-MIGRATION.md first.
# After reviewing the source diff and all operations, apply the update.
node "$NEW_SOURCE/distribution/reference-copy.mjs" copy "$NEW_SOURCE" "$CONSUMER" --apply
node "$NEW_SOURCE/distribution/reference-copy.mjs" verify "$NEW_SOURCE" "$CONSUMER"
```

Updates replace or remove **only** files from the previous receipt whose content and executable flags still match it; a missing or edited managed file blocks the whole batch. A new path must not collide with an unmanaged file, and extra consumer files are left untouched.

### Moving to main-agent refresh

1. Before applying the preview above, save the consumer's instructions and active configuration. Look for `.opencode/agents/context-refresher.md` in the old `.agents/skills-delivery.json` and a matching `remove` operation. If a local edit blocks the update, keep it and reconcile it with the owner before restoring the receipt version and previewing again. An adapter outside the receipt needs separate review and retirement by its owner.
2. After applying and verifying, before starting another session, merge the [startup block](CONFIGURATION.md#ownership-and-skill-paths) into the consumer's `AGENTS.md`. Replace the old section 2.1 link and any instruction to delegate refresh. Set all paths for the actual installation and run the startup command from the consumer root. Confirm the full agreed text.
3. Remove `agent.context-refresher` from active client settings. An override can recreate the role. Keep the scout settings, local rules, active env and QA matrix. Restart OpenCode, repeat the [preflight](#context-preflight) and confirm the old role is absent. Run [Quick](FIRST-USE.md#invoke-the-first-skill) to rebuild the manifest from current reads. Check for version 2, matching Git and profile, available sources and no gaps in required reads.

### Rolling back

To roll back, run the same `copy OLD_SOURCE CONSUMER` preview/apply and `verify OLD_SOURCE CONSUMER` sequence. It restores the old set, deleting only unchanged receipt-owned files introduced by the newer set; it never removes unmanaged files or directories. Consumer-owned configuration is restored from your own snapshot. Restore the matching startup links, delegation rules and client role configuration before restarting. Repeat the preflight and refresh with the restored version.

## Tests

`tests/distribution/reference-copy.test.mjs` exercises the real manifest and closure with a synthetic consumer (`tests/fixtures/delivery/consumer/`): install, update, rollback, conflicts, missing dependencies and symlink rejection.
