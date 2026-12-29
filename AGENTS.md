# Repository Guidelines

## Project Structure & Module Organization
This repository is a curated set of LLM skills. Keep changes scoped to the relevant skill directory.

- `.agents/skills/<skill-name>/SKILL.md`: primary instructions for a skill.
- `.agents/skills/<skill-name>/scripts/*.sh`: optional automation helpers used by that skill.
- `README.md`: high-level setup notes.
- `.env.dist`: template for local environment variables.
- `var/`: local cache/state (ignored by git; do not treat as source).

Use `kebab-case` for new skill directories (for example, `my-new-skill`).

## Build, Test, and Development Commands
There is no single build system; use lightweight validation commands:

- `cp .env.dist .env.local`: initialize local application variables.
- `rg --files .agents/skills`: quickly list tracked skill files.
- `find .agents/skills -type f -path '*/scripts/*.sh' -print0 | xargs -0 -n1 bash -n`: syntax-check shell scripts.
- `find .agents/skills -type f -path '*/scripts/*.sh' -print0 | xargs -0 -n1 shellcheck`: lint shell scripts (if installed).

If you add a script, ensure it is executable: `chmod +x .agents/skills/<skill>/scripts/<name>.sh`.

## Coding Style & Naming Conventions
- Shell scripts: start with `#!/usr/bin/env bash` and `set -euo pipefail`.
- Prefer small, composable scripts with explicit `usage()` for CLI-style entrypoints.
- Keep paths repo-relative and configurable (avoid hardcoded machine-specific paths).
- Markdown should use clear headings, short sections, and actionable steps.

Match the language and tone of the existing skill when extending it.

## Testing Guidelines
- Smoke-test behavior with a minimal invocation (for example, `--help` or a no-op mode).
- For docs-only updates, verify referenced paths/commands exist.

When adding a skill, include at least one concrete command example in `SKILL.md`.

## Commit & Pull Request Guidelines
Keep each commit scoped to one change and use clear, conventional messages in English:

- `docs(skills): add contributor notes for qa-run`
- `fix(code-implement): guard missing state file`

PR titles and descriptions must be written in English.

PRs should include:
- a short problem/solution summary,
- list of changed skill paths,
- validation commands you ran and outcomes,
- linked issue (if applicable).

## Security & Configuration Tips
- Never commit secrets (`GH_TOKEN`, local `.env.local` values).
- Resolve tool entrypoints through `.agents/skills/_shared/scripts/env-load.sh` (`resolve_tool_cmd`) instead of composing paths manually.
- Keep generated files under `<CACHE_PATH>` and durable state under `var/agent/` out of version control.
- Follow the [catalog's private settings policy](docs/CONFIGURATION.md#private-settings-in-this-catalog). Keep reviewer profiles, OWE prices and personal overrides in ignored, untracked `.local.json` files.

## Documentation paths
Run `node .agents/skills/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC`
from consumer project B. Request each needed field separately. The reader prefers
the ignored, untracked `.agents/config/_shared.local.json` over `.agents/config/_shared.json`
per field. Resolve document paths and module globs relative to B, even when the
session runs elsewhere. Read `paths.commitMessageDir` for commit preparation.
It may be absolute. If a required field is unset in both files, ask for the path
and pause only the step that needs it. Skip unset optional fields.

- Set `paths.cache`, `tools.binPath`, `project.stackProfile` and `project.standards.cqrsMonolith` in B's optional `.agents/config/_shared.json`. The ignored, untracked `_shared.local.json` overrides individual fields. Node.js 22+ must be on PATH before selecting wrappers. Run `node .agents/skills/_shared/scripts/artifact-path.mjs cache-root` in B for the absolute `<CACHE_PATH>`.

## Zrozumiała komunikacja

Jako agent główny przed pierwszą decyzją lub merytoryczną odpowiedzią osobiście
odczytaj i stosuj cały rdzeń, niezależnie od skilla i delegacji. Jeśli klient
wymaga wcześniejszej zapowiedzi, zapowiedz wyłącznie rozpoczęcie pracy.
Jeśli masz już pełny aktualny tekst, nie pobieraj go ponownie. W przeciwnym
razie wykonaj poniższe polecenie z katalogu głównego projektu jako jedyną
operację pierwszego wywołania narzędzia.

```bash
cat .agents/skills/_shared/references/runtime-core.md
```

Przed dalszą pracą uzupełnij widoczne braki mniejszymi ciągłymi zakresami
aż do końca pliku. Jeśli pliku brakuje lub nie możesz
odzyskać całości, wskaż brak i wstrzymaj zależne kroki. Sam odczyt rdzenia
nie uruchamia `$context-refresh`.

## Kontekst projektu

Jako agent główny przed wyborem procedury zastosuj
`.agents/skills/_shared/references/skill-routing-policy.md`. Przy pracy
z projektem lub na żądanie odświeżenia stosuj sekcję 1
`.agents/skills/_shared/references/runtime-quality-procedures.md`.
Uwzględnij lokalne obowiązki przed zależną decyzją. Przed pracą techniczną
przeczytaj całe procedury jakości. Za rozmowę, interpretację issue, kryteria
akceptacji i odświeżenie odpowiada agent główny.
