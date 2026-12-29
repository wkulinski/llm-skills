---
name: gh-issue-status-set
description: >-
  Ustawia status issue w GitHub Projects v2 na podstawie brancha lub numeru
  issue i danych z GitHub; dopytuje tylko o brakujące dane. Użyj, gdy chcesz
  zaktualizować status issue w projekcie.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/skill-routing-policy.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/scripts/file-process.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-collaboration-guidelines.md
  - _shared/scripts/env-load.sh
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/issue-branch.mjs
  - _shared/scripts/slugify-title.mjs
  - _shared/scripts/is-main-module.mjs
---

# $gh-issue-status-set

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Ustawić status issue w GitHub Projects v2 na podstawie bieżącego brancha, numeru issue i danych z GitHub. Najpierw próbujemy ustalić wszystko automatycznie; dopytujemy tylko, gdy brakuje danych lub jest konflikt.

## Kroki (domyślne)
1. Dobierz status na podstawie kontekstu (patrz: „Dobór statusu”).
2. Sprawdź autoryzację i uprawnienia:
   - `gh auth status`
   - Jeśli używasz `GH_TOKEN`: upewnij się, że token ma scope `project` i `read:org` (Projects v2 w org); `gh auth refresh` nie zadziała przy ustawionym `GH_TOKEN`.
   - Jeśli nie używasz `GH_TOKEN` i brakuje scope `project` lub `read:org`: `gh auth refresh -h github.com -s project,read:org`
3. Uruchom skrypt:
   - `<skill_dir>/scripts/set-status.mjs --status "<STATUS>"`
   - Opcjonalnie: `--issue <ID>`, `--project-number <NUM>`, `--field <NAZWA>`
4. Jeśli issue nie należy do projektu i nie podano `--project-number`, skrypt sprawdza projekty powiązane z repozytorium. Przy zerowej liczbie projektów zwraca kod 0 i `skipped: true`. Zgłoś pominięcie i kontynuuj workflow bez ponawiania operacji ani pytania o projekt. Błąd odczytu pozostaje błędem.
5. Jeśli skrypt zwraca błąd, zinterpretuj kod wyjścia i **zawsze** uruchom skrypt ponownie z uzupełnionymi danymi (bez ręcznego “rzeźbienia”). Skrypt rozpoznaje lokalne aliasy statusów, np. `In progress` → `W trakcie`, `Ready` → `Do wzięcia`, `Done` → `Ukończone`.

## Interpretacja kodów wyjścia i retry
- `3` brak numeru issue: spróbuj ustalić issue przez MCP (`mcp__github__search_issues` w repo, użyj słów z ostatniego subject). Jeśli 1 wynik → uruchom skrypt z `--issue`. Jeśli wiele/brak → dopytaj użytkownika.
- `4` repozytorium ma powiązane projekty, ale issue nie należy do żadnego. Sprawdź `gh repo view --json projectsV2`. Jeśli jest jeden powiązany projekt, ponów z jego `--project-number`. Przy wielu dopytaj użytkownika.
- `5` issue jest w wielu projektach: poproś użytkownika o numer projektu i uruchom skrypt z `--project-number`.
- `6` issue nie jest w wybranym projekcie i nie udało się dodać: dopytaj o właściwy numer projektu albo upewnij się, że issue istnieje w repo, po czym uruchom skrypt ponownie.
- `7` przy błędzie odczytu projektów sprawdź dostęp i ponów po usunięciu przyczyny. Inne przyczyny to brak pola/opcji statusu albo nieprawidłowy numer projektu: sprawdź pola `gh project field-list <PROJECT_NUMBER> --owner <OWNER>` i uruchom skrypt z `--field <NAZWA>` oraz poprawnym `--status`, jeśli potrzeba. Gdy nadal niejasne → dopytaj użytkownika.
- `8` brak statusu: ustal oczekiwany status z kontekstu rozmowy albo dopytaj użytkownika i uruchom skrypt z `--status`.

## Dobór statusu (proste mapowanie)
- Wystawiony PR / prośba o review → `In review`
- Start pracy / WIP / rozpoczęcie zadania → `In progress`
- Gotowe do podjęcia → `Ready`
- Zakończone → `Done`
- Jeśli niejednoznaczne → dopytaj użytkownika.

## Heurystyka ustalania issue (w skrypcie)
Skrypt próbuje kolejno:
1. Numer z bieżącego brancha przez wspólny helper `node <skills_root>/_shared/scripts/issue-branch.mjs` (schemat `issue/<ID>-*` lub `issue-<ID>-*`).
2. Numer z tytułu ostatniego commita (np. `#123` w subject).
3. Wyszukanie po tytule: słowa kluczowe z subject (max 7 słów), `gh search issues ...`.
   - Gdy wynik jest jeden → używa go.
   - Gdy jest wiele → wypisuje listę i kończy działanie.

Skrypt sam próbuje ustalić owner/repo, numer issue i projekt. Jeśli danych brakuje lub jest konflikt, wypisze komunikat, na podstawie którego dopytasz użytkownika.

## Format odpowiedzi
- Wynik: status ustawiony / pominięty z powodu braku projektu / brak danych do ustalenia.
- Uwagi: czego brakuje lub co wymaga decyzji użytkownika.
