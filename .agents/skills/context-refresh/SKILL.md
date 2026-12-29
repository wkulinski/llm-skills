---
name: context-refresh
description: >-
  Inicjalizuje lub odświeża kontekst projektu: wczytuje dokumenty startowe,
  reguły, env i stan repo oraz tworzy manifest kontekstu. Użyj, gdy brakuje
  ważnego manifestu, kontekst jest nieaktualny albo zadanie jest przekrojowe.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/scripts/file-process.mjs
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-collaboration-guidelines.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/references/php-symfony-postgres-standards.md
  - _shared/references/project-profiles.md
  - _shared/scripts/env-load.sh
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/references/cqrs-monolith-standard-overrides.md
  - _shared/references/symbolic-navigation-and-editing-policy.md
  - _shared/references/context-subagent-contract.md
  - _shared/references/skill-routing-policy.md
  - _shared/references/repository-context.md
  - _shared/scripts/artifact-path.mjs
  - _shared/scripts/context-manifest.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/secret-detector.mjs
  - _shared/scripts/change-inventory.mjs
  - _shared/scripts/is-main-module.mjs
---

# $context-refresh

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Kiedy i kto

Agent główny wykonuje odświeżenie osobiście. Decyzję o uruchomieniu, trybie
i ponownym użyciu kontekstu podejmij według sekcji 1
`<skills_root>/_shared/references/runtime-quality-procedures.md`.
Przykładowe żądania to `$context-refresh` (Quick) i `$context-refresh Full`.
Nie deleguj odświeżenia. Nie uruchamiaj przez nie QA, review, implementacji
ani innych procedur wymienionych w indeksach.

## 1. Ustal instalację i projekt

Instalacja A pochodzi z lokalizacji tego skilla. Projekt B to wskazane drzewo
robocze, także poza katalogiem sesji. Czytaj instrukcje wspólne z A. Polecenia
i helpery z A uruchamiaj w katalogu głównym B. Używaj tylko danych i stanu B.

1. Zastosuj obowiązki lokalne z sekcji 1 procedur jakości. W katalogu B uruchom
   `node <skills_root>/_shared/scripts/shared-settings.mjs documentation.MAIN_DOC`.
   Rozwiąż wynik względem B. Przy braku ścieżki w obu warstwach JSON zapytaj
   o nią i wstrzymaj odświeżenie. Pozostałe klucze z sekcji 2 pobieraj osobno
   z prefiksem `documentation.` dopiero po spełnieniu warunku odczytu.
   Lokalne nadpisanie jednego pola zachowuje pozostałe ustawienia projektu.
2. Przy każdym odświeżeniu rozstrzygnij profil i override przez
   `<skills_root>/_shared/references/project-profiles.md` w ustawieniach JSON projektu B.
   Błąd zatrzymuje procedurę. Przestrzegaj wskazanych tam terminów odczytu
   aktywnych standardów. Nie pobieraj nieaktywnych.
3. Wyznacz absolutny `<CACHE_PATH>` poleceniem
   `node <skills_root>/_shared/scripts/artifact-path.mjs cache-root`.
   Nie używaj wartości odziedziczonej z innego projektu.
4. Sprawdź `git status -sb`, `git diff --name-only` oraz
   `git ls-files --others --exclude-standard`. Zawsze wygeneruj bieżący spis:

   ```bash
   node <skills_root>/_shared/scripts/change-inventory.mjs build --output "<CACHE_PATH>/repository-context/change-inventory.json"
   ```

   Odczytaj z niego liczbę i rodzaj zmian, podsystemy oraz fingerprint drzewa.
   Uwzględnij staged, unstaged i untracked. Przy małym zakresie przejrzyj
   kluczowe fragmenty zmian, przy dużym zacznij od statystyk i zawęź analizę
   do obszaru zadania i zmian wysokiego ryzyka. Nie powtarzaj rozpoznania,
   gdy masz aktualne dowody.

## 2. Dobierz dokumenty

W obu trybach przeczytaj cały `MAIN_DOC` i wszystkie obowiązkowe źródła
lokalne. Stosuj regułę pełnego odczytu z
`<skills_root>/_shared/references/runtime-core.md`. Nie ponawiaj aktualnych
pełnych odczytów. Wymagania projektu mają pierwszeństwo przed tabelą.
Dla pozostałych skonfigurowanych dokumentów najpierw oceń warunek.

| Źródło | Quick | Full |
|---|---|---|
| `MODULE_INDEX_DOC` | Ustalasz właściciela lub analizujesz moduły | Zawsze, razem z pozostałymi indeksami |
| `MODULE_DOCS_GLOB` | Moduły potrzebne do ustalenia odpowiedzialności lub dotknięte zadaniem | Szerszy zakres według atlasu |
| `SKILLS_INDEX_DOC` | Korzystasz z indeksu lub go aktualizujesz | Zawsze |
| `HANDOFF_DOC` | Kontynuujesz pracę i przekazanie jest dostępne | Każde dostępne przekazanie |
| `TESTS_README` | Praca dotyczy testów lub ich uruchamiania | Zawsze |
| Aktywne standardy | Przed zależną pracą techniczną | Zawsze |

Pomiń nieskonfigurowane pola opcjonalne. Odnotuj niedostępne źródła opcjonalne. Jeśli dokument jest wymagany przez
projekt lub bieżącą czynność, jego brak wyklucza sukces.

### Jak interpretować `MODULE_INDEX_DOC`
Gdy tabela wymaga odczytu atlasu, zastosuj go do wyboru modułów:
1. Z każdego wpisu wyciągnij rolę modułu, punkty wejścia, powiązania, sygnały `Czytać, gdy` / `Nie czytać, gdy` oraz opcjonalne pole `Mechanizmy i wzorce`. To pole wskazuje kandydatów do ponownego użycia i analogie; zachowaj ich zastosowanie oraz odsyłacze do kodu, bez automatycznego odczytu wszystkich wskazanych implementacji.
2. Na tej podstawie wybierz:
   - moduł główny, który jest bezpośrednio dotknięty zadaniem,
   - maksymalnie 0-2 moduły pomocnicze, jeśli atlas wskazuje zależność albo współużycie funkcjonalności.
3. Doczytaj pełne README wybranych modułów. W Full rozszerz wybór o kolejne powiązania uzasadnione atlasem.
4. Jeśli atlas mówi `Nie czytać, gdy`, nie ładuj pełnej dokumentacji danego modułu bez dodatkowego triggera z promptu, diffu albo decyzji architektonicznej.
5. Jeśli wpis atlasu jest zbyt ogólny albo sprzeczny z innymi źródłami, zanotuj to w uwagach i oprzyj decyzję na pełnej dokumentacji modułu oraz `MAIN_DOC`.

## 3. Zapisz i sprawdź manifest

Porównaj wykaz z obowiązkami aktywnego trybu, profilu i lokalnych reguł.
Przygotuj JSON wersji 2 według sekcji „Manifest kontekstu” w
`<skills_root>/_shared/references/context-subagent-contract.md`. Zapisz
`role: primary`, `stack_profile`, `active_overrides`, ograniczenia projektu
w `constraints` i jedną listę `sources` dla zasad i dokumentacji odświeżenia.
Pomiń pliki znalezione tylko przy eksploracji. Odróżnij źródła B (`project`)
od instrukcji A (`skills`). Odtwórz
wykaz z aktualnych odczytów. Wybierz osobny plik, jeśli dotychczasowy jest
wejściem trwającej próby, i używaj tej samej ścieżki we wszystkich krokach.

Utwórz katalog docelowy. Przekaż JSON przez stdin do `write`. Po sukcesie
wykonaj kolejno `validate` i `verify` na tym samym pliku. Zatrzymaj się na
pierwszym błędzie.

```bash
mkdir -p "<CACHE_PATH>/context-refresh"
node <skills_root>/_shared/scripts/context-manifest.mjs write --output "<CACHE_PATH>/context-refresh/context-manifest.json"
node <skills_root>/_shared/scripts/context-manifest.mjs validate "<CACHE_PATH>/context-refresh/context-manifest.json"
node <skills_root>/_shared/scripts/context-manifest.mjs verify "<CACHE_PATH>/context-refresh/context-manifest.json"
```

Helper zapisuje `documentation_sha256` dla efektywnych ścieżek dokumentacji.
Zmiana lokalnej ścieżki unieważnia odczyty także przy zgodnym stanie Git.
Przy starszym manifeście bez tego pola odtwórz odczyty przed użyciem.
Porównaj fingerprint spisu zmian z manifestem. Jeśli stan drzewa zmienił się
podczas pracy, zaktualizuj zależne odczyty i wygeneruj oba artefakty ponownie.

## 4. Wynik

Wypisz osobno wynik Git, zgodność profilu i rozszerzeń, dostępność źródeł
i braki względem obowiązków. Pusta lista jest poprawnym opisem stanu.
Brak wymaganego wpisu lub pełnego pokrycia jego zakresu wyklucza sukces.
Pominięta nieaktywna referencja nie jest brakiem. Sprawdź własny dostęp do
aktualnego tekstu nawet przy cudzym `full`. Git B nie potwierdza wersji A.
Po zmianie instalacji lub przy niepewności pobierz wymagany tekst ponownie.

- `COMPLETE` tylko po wszystkich wymaganych odczytach, zgodnym stanie drzewa
  i sukcesie obu kontroli. Podaj tryb, ścieżki spisu i manifestu, branch, HEAD,
  fingerprint, zakres zmian, profil, override, użyte klucze i źródła oraz braki.
- `INCOMPLETE` oznacza częściowy wynik, `BLOCKED` brak możliwości wykonania
  wymaganej czynności. Wskaż konkretny brak lub błąd i zależny krok.
  Nie przedstawiaj kontekstu jako gotowego.
- Raportuj zwięźle, bez sekretów i prywatnych treści.

## Dalsza praca

Do znanego pliku lub symbolu wracaj punktowo, gdy decyzja wymaga dodatkowego
dowodu. Większe rozpoznanie prowadź według
`<skills_root>/_shared/references/repository-context.md`. Dopiero przy takim
rozpoznaniu stosuj instrukcje scouta. Samo odświeżenie ich nie wymaga.
