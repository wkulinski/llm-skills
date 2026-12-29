# Skill configuration ownership

**Status** — The reader and transition check are implemented. Every catalog skill ships a declaration. Owners with legacy inputs also supply migration mappings.

## Why each skill declares its requirements

An installer needs to distinguish an explicit absence of settings from an incomplete installation. Under this contract the author ships a versioned `consumer.json` beside `SKILL.md`. This lets a new skill describe its operations without a corresponding change to a central registry. Older installations with missing declarations need an update before tools can establish their requirements.

## Who validates settings

The installation owns templates, validation and defaults. The consuming project owns values. Shared settings have one owner, `_shared`, so two skills using the same key cannot silently assign different defaults. Each skill names just the keys its operations use. Its delivery includes the shared assets it needs.

Shared settings have a single reader, `shared-settings.mjs`. Helpers call it on behalf of many skills, so it does not check a skill's declaration. A gap there is an authoring error, which `$skill-review` looks for before release instead of stopping a user's workflow.

## Why local settings use the same rules

A developer can edit either configuration layer. Local precedence therefore selects a value but confers no extra permission. The same owner validates the effective setting in both cases. Deriving the local name from the project name keeps the two paths together without a separate override registry.

## What discovery establishes

Discovery reports requirements without executing code from the project. The caller still needs to check dependencies and run the owner's validation for the selected operation. A missing resource prevents successful discovery.

See the [author example](../DEVELOPMENT.md#declaring-consumer-requirements) and [consumer layers](../CONFIGURATION.md#project-and-local-settings).
