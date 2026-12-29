---
name: skills-index-refresh
description: >-
  Aktualizuje indeks lokalnych skilli w dokumencie wskazanym przez
  `documentation.SKILLS_INDEX_DOC`. Użyj, gdy lista skilli, ich opisy lub tabela triggerów wymagają
  odświeżenia.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/scripts/env-load.sh
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-collaboration-guidelines.md
  - _shared/references/skill-routing-policy.md
---

# $skills-index-refresh

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Celem jest odświeżenie indeksu skilli tak, aby odzwierciedlał zestaw skilli projektu i pozwalał wybrać skill po intencji. Indeks zawiera alfabetyczną listę skilli projektu oraz tabelę triggerów (intencja → skill → następny krok); odświeżenie aktualizuje lub zachowuje oba elementy i nie zastępuje tabeli gołą listą. Routing głównego workflow pozostaje własnością `<skills_root>/_shared/references/skill-routing-policy.md`.

## Wymagane ustawienia ścieżek
Ścieżki dokumentów pobieraj osobno w B poleceniem
`node <skills_root>/_shared/scripts/shared-settings.mjs documentation.<KLUCZ>`.

- Wymagane:
  - `SKILLS_INDEX_DOC`: ścieżka pliku indeksu skilli.
- Przy tworzeniu nieistniejącego indeksu:
  - `MAIN_DOC`: źródło języka nowego dokumentu.

## Które skille należą do projektu

Pracuj w katalogu głównym projektu, którego indeks odświeżasz. Skanuj jego
`./.agents/skills/` (lub inny katalog skilli wskazany przez projekt).
`<skills_root>` wskazuje instalację aktywnego skilla, czasem poza projektem.
Stamtąd pobieraj tylko instrukcje i narzędzia. Przed utworzeniem dokumentu,
katalogów lub zmianą indeksu zakończ wszystkie poniższe kontrole.

1. **LSM.** Jeśli w projekcie nie ma `./skills.json`, przyjmij pustą listę LSM
   i przejdź do kontroli Gita. W przeciwnym razie wykonaj w Bash po podstawieniu
   ścieżki instalacji za `<skills_root>`:

   ```bash
   source "<skills_root>/_shared/scripts/env-load.sh" &&
       lsm_cmd="$(resolve_tool_cmd lsm ./node_modules/.bin/lsm)" &&
       "$lsm_cmd" list --json --paths
   ```

   Wymagaj kodu 0 i tablicy obiektów z niepustą nazwą `name` i tablicą
   `paths` ze ścieżkami do `SKILL.md` względem projektu. Przykład:
   `[{"name":"qa-run","paths":[".agents/skills/review/SKILL.md"]}]`.
   Pusta lista `[]` jest poprawna. Przy błędzie, braku LSM, braku obsługi
   `--paths` lub niepoprawnym wyniku zgłoś przyczynę i przerwij bez zapisu.
   Nie przechodź na listę samych nazw ani na sam Git. Nie odczytuj samodzielnie
   zawartości manifestu ani lockfile, nie instaluj zależności i nie synchronizuj.
2. **Git.** Najpierw sprawdź, czy katalog skilli projektu (np. `./.agents/skills`)
   lub któryś z jego katalogów nadrzędnych wewnątrz projektu jest dowiązaniem
   symbolicznym. Jeśli tak, pomiń kontrolę Git dla całego tego drzewa i wybierz
   wyłącznie definicje potwierdzone przez LSM w punkcie 3. Wynik kontroli
   wspólnego dowiązania nie określa przynależności poszczególnych skilli.

   W pozostałych przypadkach dla każdego skilla wykonaj
   `git check-ignore -q -- "$sciezka"` ze ścieżką względem projektu:
   - dla zwykłego katalogu skilla sprawdź plik `SKILL.md`,
   - dla dowiązania do katalogu pojedynczego skilla sprawdź samo dowiązanie
     (np. `.agents/skills/qa-run`), bez końcowego ukośnika i bez `/SKILL.md`.

   Kod 1 kwalifikuje definicję, także nową i jeszcze nieśledzoną. Kod 0 oznacza
   definicję ignorowaną. Przy innym kodzie przerwij bez zmian i zgłoś błąd.
   Nie używaj `--no-index`, aby zachować pliki śledzone.
3. **Połącz wyniki.** Zachowaj definicje zakwalifikowane przez Git. Dla każdej
   pozostałej definicji (ignorowanej lub pod wspólnym dowiązaniem) wymagaj
   potwierdzenia przez LSM. Pełna ścieżka pliku względem projektu
   (np. `.agents/skills/qa-run/SKILL.md`, bez rozwijania dowiązań) musi wystąpić
   w `paths`, a pole `name` w nagłówku musi odpowiadać nazwie tego samego wpisu
   LSM. Pusta lista LSM nie potwierdza żadnej definicji.
   Nie wyprowadzaj ścieżki z nazwy. Nie korzystaj
   z opisów ani triggerów prywatnych plików o tej samej nazwie.
4. **Braki i konflikty.** Dla każdej nazwy LSM sprawdź wskazaną definicję
   w katalogu projektu. Gdy brakuje ścieżki lub pliku, nazwa się nie zgadza
   albo kilka zakwalifikowanych definicji konkuruje o tę samą nazwę, zachowaj
   istniejące wpisy tej nazwy w liście i tabeli bez zmian. Nie dodawaj nowego
   wpisu na podstawie domysłów. Zgłoś nazwę, przyczynę i niepełne odświeżenie.
   Ta sama ścieżka zakwalifikowana przez Git i LSM liczy się raz.

## Kroki
1. Odczytaj zasady z `./AGENTS.md` projektu B.
2. Odczytaj klucz `SKILLS_INDEX_DOC`.
   - Jeśli klucza brakuje: zatrzymaj się i dopytaj użytkownika o ścieżkę indeksu skilli.
   - Jeśli indeks istnieje: ustal język z jego treści i zachowaj go, niezależnie od języka tego skilla lub rozmowy.
   - Jeśli plik nie istnieje: odczytaj `MAIN_DOC` i ustal język przyszłego indeksu. Na tym etapie niczego nie twórz. Brak klucza, dokumentu lub niejednoznaczny język blokuje tylko utworzenie indeksu — dopytaj zamiast zgadywać.
3. Ustal zakres według sekcji „Które skille należą do projektu”. Tylko dla wybranych skilli zbierz triggery z pól `description` (`Użyj, gdy …`).
4. Dopiero po pomyślnych kontrolach utwórz brakujące katalogi i plik lub zaktualizuj `SKILLS_INDEX_DOC`. W przypadku braków i konfliktów stosuj wyjątki z punktu 4 powyżej. Zachowaj oba elementy formatu:
   - alfabetyczną listę skilli projektu z prefiksem `$`;
   - trzykolumnową tabelę triggerów o znaczeniu `intencja | skill | następny krok`, pokrywającą wszystkie skille z listy. Zachowaj istniejące grupy i kolejność grup; dla nowego indeksu użyj grup planowania, implementacji, review kodu i planu, review instrukcji, QA i commita, dokumentacji, obsługi issue, diagnostyki oraz komunikacji. Nagłówki, opisy i nowe triggery pisz w ustalonym języku dokumentu (np. `Intent | Skill | Next step` w angielskim).
5. Dla wierszy głównego workflow użyj tabeli routingu z `<skills_root>/_shared/references/skill-routing-policy.md` jako źródła; nie zmieniaj tej polityki lokalnie i nie kopiuj z niej reguł, których indeks nie potrzebuje.
6. Zachowaj wpisy objęte wyjątkiem dla braków i konfliktów. Usuń z listy i tabeli pozostałe odwołania do skilli spoza ustalonego zakresu, również z wierszy routingu. Dodaj brakujące skille i triggery na podstawie dostępnych definicji.
7. Upewnij się, że nazwy w indeksie mają prefiks `$`.
8. Jeśli indeks opisuje zestaw startowy, sprawdź jego zależności pośrednie po zmianie katalogu; nie myl odwołania do właściciela innej procedury z obowiązkowym wywołaniem.
9. Sprawdź kompletność listy i triggerów względem ustalonego zakresu. Porównaj wynik ze stanem wejściowym: jeśli indeks jest już kompletny i aktualny, odświeżenie ma być no-op; nie przepisuj języka, grup ani poprawnych opisów „dla stylu”.

## Format odpowiedzi
- Wynik: krótka informacja, czy indeks został zaktualizowany, odświeżony częściowo, pozostawiony bez zmian lub czy kontrola przerwała operację.
- Użyte klucze dokumentacji:
  - `SKILLS_INDEX_DOC=<resolved-path>`
- Uwagi: opcjonalne (np. brakujące pliki).

## Przykłady wejścia
- "odśwież indeks skilli"
- "zaktualizuj listę skilli"
- "odśwież SKILLS.md"

## Przykłady wyjścia
- ```text
  Wynik: indeks zaktualizowany.
  Uwagi: dodano `$context-refresh`, `$docs-sync`, `$docs-todo`, `$git-commit`, `$handoff-refresh`, `$review-quick`, `$skills-index-refresh`, `$commit-message-write`.
  ```
- ```text
  Wynik: indeks bez zmian.
  Uwagi: brak.
  ```

## Efekt
`SKILLS_INDEX_DOC` zawiera aktualną, alfabetyczną listę skilli z prefiksem `$` oraz tabelę triggerów pokrywającą wszystkie skille, albo potwierdzenie braku zmian.

## Przypadki brzegowe
- Katalog skilla bez `SKILL.md` — zgłoś i pomiń przy skanowaniu. Zachowaj wpisy skilli wskazanych przez LSM.
- Istniejący indeks bez tabeli triggerów — dodaj tabelę zamiast poprzestawać na liście.
- Skill bez czytelnego triggera w `description` — zbuduj intencję z opisu i zgłoś to w Uwagach.
- Brak klucza `SKILLS_INDEX_DOC` — dopytaj użytkownika o ścieżkę indeksu skilli.
