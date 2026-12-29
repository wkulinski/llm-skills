---
name: gh-issue-review
description: >-
  Wypycha gałąź, otwiera PR do domyślnej gałęzi repo, ustawia status In review
  i opcjonalnie przydziela reviewera. Użyj, gdy issue jest gotowe do review.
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

# $gh-issue-review

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Zautomatyzować zlecenie review: push brancha na origin, utworzenie PR do domyślnej gałęzi repo (lub `--base`), ustawienie statusu w Projects v2 na **In review** oraz (opcjonalnie) request review.

## Kroki
1. Sprawdź autoryzację i scope:
   - `gh auth status`
   - Jeśli używasz `GH_TOKEN`: upewnij się, że token ma scope `project` i `read:org` (Projects v2 w org); `gh auth refresh` nie zadziała przy ustawionym `GH_TOKEN`.
   - Jeśli nie używasz `GH_TOKEN` i brakuje `project` lub `read:org`: `gh auth refresh -h github.com -s project,read:org`
2. Uruchom skrypt:
   - `<skill_dir>/scripts/finish.mjs`
   - Opcje:
     - `--issue-number <NUMER>` (numer issue w repo)
     - `--reviewer <login>`
     - `--template <ścieżka>` (gdy istnieje wiele templatek PR)
     - `--base <branch>` (opcjonalnie; domyślnie domyślna gałąź repo)
3. Skrypt:
   - działa w katalogu bieżącego procesu (`process.cwd()`) i odmawia pracy, gdy bieżąca gałąź nie pasuje do `issue/<ID>-*`, jest gałęzią bazową lub HEAD jest odłączony (kod `14`; bez flagi obejścia),
   - fetchuje `origin/<base>`, robi rebase (konflikty → przerwij i dopytaj),
   - wypycha branch komendą `git push --force-with-lease --set-upstream origin HEAD:refs/heads/<branch>`; nieudany push (kod `43`) przerywa przed utworzeniem PR,
   - jeśli istnieje **otwarty** PR dla brancha → używa go i tylko dopycha reviewera,
   - jeśli PR nie istnieje lub jest zamknięty/merge → tworzy nowy PR do wybranej gałęzi bazowej,
   - jeśli dodanie reviewera do istniejącego PR się nie uda, tylko to odnotowuje i kontynuuje.
4. Po powodzeniu skryptu uruchom **osobno** `$gh-issue-status-set`, aby ustawić status **In review**:
   - Preferuj przekazanie numeru issue:
     - jeśli użyto `--issue-number`, przekaż ten numer,
     - w przeciwnym razie użyj numeru z nazwy gałęzi `issue/<ID>-*`.
   - Jeśli nie da się jednoznacznie ustalić numeru issue, pozwól `$gh-issue-status-set` użyć własnych heurystyk i ewentualnie dopytać.
   - Jeśli ustawienie statusu się nie powiedzie: nie ukrywaj błędu, zwróć użytkownikowi jawny komunikat (status nieustawiony + przyczyna), ale pozostaw informację, że push/PR zostały wykonane.

## Algorytm doboru reviewera
1. Jeśli podano `--reviewer` → użyj.
2. W przeciwnym razie: pobierz assignees z issue i pomiń aktualnego użytkownika.
   - Jeśli zostaje dokładnie 1 osoba → użyj.
   - Jeśli zostaje >1 → dopytaj o wybór.
3. Jeśli lista domyślnych reviewerów jest zdefiniowana, użyj pierwszego.
   - Plik: `./default-reviewers.txt` (1 login na linię).
4. Jeśli nadal brak → dopytaj użytkownika.

## Algorytm templatek PR
1. Jeśli istnieje `./.github/PULL_REQUEST_TEMPLATE.md` lub `./.github/pull_request_template.md` → użyj go.
2. Jeśli istnieje `./.github/PULL_REQUEST_TEMPLATE/` z wieloma plikami → dopytaj o wybór i uruchom ponownie z `--template`.
3. Jeśli brak templatek → użyj standardu zdefiniowanego w tym skillu (poniżej). Sekcje wypełnij automatycznie; gdy brak danych, zostaw krótką notę.

## Standardowa templatka PR (gdy brak plików w repo)
```md
## Goal
<krótki cel lub numer issue + tytuł>

## Changes
- <lista zmian lub krótka nota, jeśli brak danych>

## QA
- <co uruchomiono / Not run>

## Checklist
- [ ] Docs updated
- [ ] Migrations
- [ ] New env vars
- [ ] Breaking changes
```

## Kody wyjścia skryptu i retry
Po błędzie zawsze: odczytaj komunikat skryptu, spróbuj samodzielnie ustalić brakujące dane (z repo/GitHub), a następnie **uruchom skrypt ponownie** z uzupełnionymi parametrami. Jeśli nie da się tego ustalić, dopytaj użytkownika i po otrzymaniu danych ponownie uruchom skrypt.

- `14` gałąź nie jest gałęzią issue (`issue/<ID>-*`), jest gałęzią bazową, HEAD jest odłączony lub `--issue-number` nie zgadza się z gałęzią → **nie szukaj obejścia**: uruchom skrypt z worktree/gałęzi issue albo zmień nazwę gałęzi (`git branch -m`).
- `13` issue o podanym numerze nie istnieje lub jest zamknięte → poinformuj użytkownika i poproś o poprawny `--issue-number` (sprawdź, czy issue nie zostało zamknięte).
- `21` wielu assignees → wybierz reviewera tylko jeśli użytkownik podał preferencję; w przeciwnym razie dopytaj i uruchom ponownie z `--reviewer`.
- `22` brak reviewera → jeśli istnieje lista domyślnych reviewerów, użyj pierwszego; w przeciwnym razie dopytaj i uruchom ponownie z `--reviewer`.
- `31` wiele templatek PR → poproś o wybór, następnie uruchom ponownie z `--template`.
- `32` wskazana templatka nie istnieje → popraw ścieżkę i uruchom ponownie z `--template`.
- `12` brak `origin/<base>` → sprawdź zdalne branche lub wskaż poprawne `--base`.
- `42` konflikt podczas rebase → poproś o ręczne rozwiązanie konfliktów i uruchom ponownie po `git rebase --continue`.
- `43` push nie powiódł się (np. odrzucony `--force-with-lease`, bo zdalna gałąź ma cudze commity) → pokaż komunikat, zsynchronizuj z origin; nie wymuszaj ręcznie `--force`.
- `41` nie udało się utworzyć PR → komunikat zawiera stderr z `gh`; sprawdź go i spróbuj ponownie po korekcie danych.
- Inne błędy → odczytaj komunikat i uzupełnij parametry, po czym uruchom skrypt ponownie.

## Format odpowiedzi
- Wynik: branch wypchnięty, PR utworzony, status ustawiony.
- Uwagi: brakujące dane, konflikty oraz ewentualny błąd ustawienia statusu (jeśli dotyczy).

## Przyklady wejscia
- "$gh-issue-review"
- "gh-issue-review --issue-number 46"
- "zleć review 46"
- "gh-issue-review --reviewer jan"
- "zleć review"
- "daj to do review"
- "niech to jan przejrzy"

## Przyklady wyjscia
- ```text
  Wynik: PR utworzony do gałęzi bazowej repo, status In review ustawiony.
  Uwagi: brak.
  ```
