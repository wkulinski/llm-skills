---
name: docs-todo
description: >-
  Wypisuje sekcje TODO z dokumentacji wskazanej w `documentation` (README główny
  i README modułów). Użyj, gdy potrzebujesz listy otwartych zadań
  dokumentacyjnych bez ich implementacji.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/skill-routing-policy.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-collaboration-guidelines.md
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/is-main-module.mjs
---

# $docs-todo

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Celem jest zebranie wszystkich otwartych TODO z dokumentacji głównej i modułowej w jednym zestawieniu. Dzięki temu użytkownik widzi pełną listę prac do wykonania bez przeszukiwania plików.

## Wymagane ustawienia ścieżek
Ścieżki dokumentów pobieraj osobno w B poleceniem
`node <skills_root>/_shared/scripts/shared-settings.mjs documentation.<KLUCZ>`.

- Wymagane:
  - `MAIN_DOC`: główny dokument opisowy projektu.
  - `MODULE_DOCS_GLOB`: glob dla README dokumentacji modułów.

## Kroki
1. Odczytaj zasady z `./AGENTS.md` projektu B.
2. Znajdź:
   - główny dokument opisowy projektu (`MAIN_DOC`),
   - dokumentację modułową (`MODULE_DOCS_GLOB`, np. `docs/modules/*/README.md`).
   - Jeśli któregoś wymaganego klucza brakuje: zatrzymaj się i dopytaj użytkownika.
3. Przeczytaj `MAIN_DOC` oraz wszystkie pliki pasujące do `MODULE_DOCS_GLOB`.
4. Wyciągnij sekcje TODO (nagłówki zawierające "TODO" lub "Otwarte zadania / TODO") wraz z listą punktów.
5. Zgłoś wyniki pogrupowane wg ścieżki pliku, zachowując oryginalne brzmienie punktów.
6. Jeśli plik nie ma sekcji TODO, pomiń go. Jeśli nic nie ma, powiedz to wprost.

## Format odpowiedzi
- Wynik: dla każdego pliku nazwa pliku jako nagłówek, pod spodem lista punktów TODO.
- Użyte klucze dokumentacji:
  - `MAIN_DOC=<resolved-path>`
  - `MODULE_DOCS_GLOB=<resolved-glob>`
- Uwagi: opcjonalne.
- Jeśli brak sekcji TODO w całej dokumentacji, napisz jedno zdanie: "Brak sekcji TODO w dokumentacji."

## Przykłady wejścia
- "wypisz TODO z dokumentacji"
- "pokaż TODO w docs"
- "lista TODO"

## Przykłady wyjścia
- ```text
  Wynik:
  (poniższe tokeny to nazwy pól dokumentacji, nie literalne ścieżki)
  `<MAIN_DOC>`
  - TODO: doprecyzować proces aktualizacji dokumentacji po zmianach w architekturze.
  `<MODULE_DOCS_GLOB>/Billing/README.md`
  - Dodać opis scenariuszy błędnych i ograniczeń integracji z bramką płatności.
  - Uzupełnić checklistę testów regresyjnych dla zmian w rozliczeniach.
  `<MODULE_DOCS_GLOB>/Reporting/README.md`
  - Dopisać sekcję o strategii cache raportów i zasadach invalidacji.
  - Uzupełnić przykłady użycia endpointów raportowych.
  Uwagi: brak.
  ```
- ```text
  Brak sekcji TODO w dokumentacji.
  ```

## Efekt
Zwrócona lista TODO jest kompletna i pogrupowana per plik, albo podana jest informacja, że brak TODO w dokumentacji.

## Przypadki brzegowe
- Brak sekcji TODO w całej dokumentacji.
- Brak wymaganego klucza (`MAIN_DOC`, `MODULE_DOCS_GLOB`) — dopytaj użytkownika i wstrzymaj wykonanie do czasu uzupełnienia.

## Uwagi
- Aby szybko znaleźć nagłówki TODO, użyj: `rg -n "TODO" <ścieżki z pola documentation>`.
