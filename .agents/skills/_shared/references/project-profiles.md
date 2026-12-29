# Project profiles

This file is the single owner of stack-profile selection and the activation of
its rules. A profile selects rules, not workflows or the set of tools to run.

## Resolve before work

Before reading stack standards, implementing, reviewing, running QA or writing
project files, source the existing `<skills_root>/_shared/scripts/env-load.sh`
and call `resolve_stack_profile` in the consumer repository root. Do not continue
after an error:

```bash
source .agents/skills/_shared/scripts/env-load.sh
ensure_repo_env_loaded || exit $?
STACK_PROFILE="$(resolve_stack_profile)" || exit $?
```

A read-only snapshot and local workflow artifacts (cache, state, commit snapshot)
may be created earlier; they do not permit project changes before validation.

Use the actual installation path if the catalog is external. Node.js 22+ must
be on PATH before the shell reads JSON. The initial Node reads settings without
`resolve_tool_cmd`. The resolver can then select a project wrapper, even for Node.
`ensure_repo_env_loaded` still loads application variables.

Read B's optional `.agents/config/_shared.json` and ignored, untracked
`.agents/config/_shared.local.json`. Local values take precedence field by field.
To inspect the effective values and sources privately, run
`node <skills_root>/_shared/scripts/shared-settings.mjs` from B.
The same JSON settings apply in every application environment.

| Effective `project.stackProfile` | Active standards |
|---|---|
| omitted or `generic` | portable collaboration and quality rules |
| `php-symfony-postgres` | `php-symfony-postgres-standards.md` is mandatory |
| any other value | `INVALID_STACK_PROFILE`, exit 2, stop before changes |

`project.standards.cqrsMonolith` accepts a boolean and defaults to false.
When true, read `cqrs-monolith-standard-overrides.md` in the PHP profile.
For any effective generic profile with CQRS enabled, stop on
`CQRS_OVERRIDE_REQUIRES_PHP_PROFILE` (exit 2). The manifest retains the v2
label `cqrsMonolith` for the active override.

Do not infer the profile from file extensions, the presence of `composer.json`,
the workflow name or the CQRS flag alone. Record the resolved profile and override
state in the existing manifest/state/report without copying the whole env. After
a configuration change, resolve the profile again in a fresh shell and refresh
the context.

When active standards conflict, precedence is (highest first): the CQRS override,
the stack baseline, the runtime rules (`runtime-core.md`, `runtime-collaboration-guidelines.md`,
`runtime-quality-procedures.md`). The position of standards relative to the
user's command, repository rules and `SKILL.md` is defined by
`./skill-structure-contract.md`.

## Consumption and tools

Resolve the profile on every context refresh. Read only activated standards,
always in Full and in Quick before any dependent technical assessment, technical
planning, implementation or review. Apply the same deadline when reusing context.
Read active standards before QA or project edits as well.

`shared_files` remains a
declaration of availability: keep the baseline, the override, this reference and
`env-load.sh` in the distribution of the skills that use them; being listed does
not activate a standard.

Preflight covers only the tools needed in the current step, through the existing
`resolve_tool_cmd`. The PHP profile alone does not require running every PHP
tool, and `generic` does not exclude a tool a specific task needs. QA matrix
commands and workflow order stay with their skills.

## Changing profiles

Set `project.stackProfile` explicitly for PHP projects.
To leave the PHP profile, disable CQRS before or together with the profile change.
Refresh the context after changing either effective value.
