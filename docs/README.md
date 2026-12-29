# Documentation

This repository is a source catalog of reusable agent workflows. Start with the [catalog README](../README.md).

## Use the skills in your project

| Need | Guide |
| --- | --- |
| Reach a first safe context result | [First use](FIRST-USE.md) |
| Deliver the complete starter, update or roll back | [Reference installation](INSTALLATION.md) |
| Move existing skill settings to JSON | [Configuration migration](CONFIGURATION-MIGRATION.md) |
| Define and test a skill’s settings | [Author example](DEVELOPMENT.md#declaring-consumer-requirements) |
| Set documentation paths, profiles, roles, tools and MCP access | [Consumer configuration](CONFIGURATION.md) |
| Diagnose a missing dependency or blocked workflow | [Troubleshooting](TROUBLESHOOTING.md) |
| Choose a skill by intent | [Skills index](SKILLS.md) |
| Manage issue environments from project configuration | [multienv](../.agents/skills/multienv/SKILL.md) |
| Understand permissions, secrets and security reporting | [Security and trust boundaries](../SECURITY.md) |

## Scope
- Skill instructions live in `.agents/skills/<skill-name>/SKILL.md`.
- Optional helper scripts live in `.agents/skills/<skill-name>/scripts/`.
- Project-local OpenCode extensions live in `.opencode/`; [configuration](CONFIGURATION.md) explains consumer runtime setup and [development](DEVELOPMENT.md) explains catalog-local extensions.
- Tests for repository tooling and reference delivery live under `tests/`.
- The optional multienv skill owns the environment procedure and shared engine; the consumer configures stack commands in `.agents/config/multienv.json`, along with ports, resource naming and the engine's optional integrations. Each managing checkout keeps its installation UUID, registry and locks when the skill is updated. See the [configuration reference](../.agents/skills/multienv/references/configuration.md).
- Ready execution plans live in `docs/plans/`; working drafts remain in `docs/drafts/`.

## Documentation Map
- [Developing the catalog](DEVELOPMENT.md) — authoring, tests and local extensions
- [Skill configuration ownership](decisions/skill-configuration.md) — how skills declare their requirements
- [Workflow routing policy](../.agents/skills/_shared/references/skill-routing-policy.md) — selecting the top-level workflow
- [Module index](./modules/README.md)
- [Context scout benchmark](./benchmark/context-scout-fast-vs-inline.md)
- [Repository-context protocol](../.agents/skills/_shared/references/repository-context.md)

## Notes
- This repo does not define application modules like a business monolith.
- The module index is kept for compatibility with shared documentation skills.
