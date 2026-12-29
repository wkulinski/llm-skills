---
name: plan-execute
description: >-
  Wykonuje gotowy plan task-plan sekwencyjnie: wybiera pierwszy niezakończony
  work package, zleca implementację i zapis ukończenia z dowodem. Użyj, gdy
  chcesz zrealizować lub wznowić plan albo uzyskać poradę o doborze wykonawcy WP.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/scripts/file-process.mjs
  - _shared/references/skill-routing-policy.md
  - _shared/references/task-plan-contract.md
  - _shared/references/test-durability.md
  - _shared/scripts/session-profile.mjs
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/artifact-path.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/env-load.sh
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/task-plan/atomic-file.mjs
  - _shared/scripts/task-plan/difficulty.mjs
  - _shared/scripts/task-plan/source.mjs
  - _shared/scripts/task-plan/store.mjs
  - _shared/scripts/task-plan/document.mjs
  - _shared/scripts/task-plan/validate.mjs
---

# `$plan-execute`

## Cel i granice

`$plan-execute` jest prostym orkiestratorem pomiędzy gotowym planem a
`$code-implement`.

Wybór tego skilla wynika z
`<skills_root>/_shared/references/skill-routing-policy.md`: jeżeli użytkownik
prosi o wykonanie albo kontynuację istniejącego planu lub WP, `$plan-execute`
jest pierwszym workflow, nawet gdy WP wygląda jak pojedyncza zmiana kodu.

Odpowiedzialności są rozdzielone jednoznacznie:

- `$task-plan` jest jedynym właścicielem formatu, parsowania, walidacji i
  atomowego zapisu planu;
- `$plan-execute` rozwiązuje ścieżkę i wybiera pierwszy niezakończony WP;
- `$code-implement` implementuje i weryfikuje dokładnie jeden WP;
- `$plan-execute` nie edytuje Markdowna samodzielnie, tylko wywołuje operację `complete-wp` należącą do task-plan.

## Porada o wykonawcy bez realizacji

Gdy użytkownik pyta np. „Które WP mogę wykonać tańszym modelem?” albo
„Czy wystarczy obecny profil?”, odpowiedz tylko na pytanie. Przeczytaj wskazany
plan lub ścieżkę z lokalnego wskaźnika i dokument, bez zapisu. Pomiń poniższy
workflow wykonania, w tym komendy zapisujące wskaźnik. Nie zmieniaj planu,
nie rozpoczynaj WP i nie deleguj pracy. Jeżeli trwało planowanie, po poradzie
nadal traktuj nowe wymagania jako zmiany planu aż do zlecenia realizacji.

Dla wskazanego pakietu lub pozostałych WP uwzględnij opis trudności, zakres,
kryteria i dostępne kontrole. Wskaż możliwie ekonomiczny wystarczający profil
lub kilka porównywalnych wariantów, także niższy poziom rozumowania. Uzasadnij
wybór najtrudniejszym wymaganiem. Uwzględnij ograniczenia użytkownika.
Gdy porównanie wymaga aktualnych informacji, sprawdź odpowiednie źródła i podaj
ograniczenia porównania. Bez danych o cenie, dostępności albo obsłudze wariantu
nie zgaduj ich i nie obiecuj najniższego kosztu.

## Kontrakt wykonania

Plan przechowuje wyłącznie binarną informację o ukończeniu w sekcji
`## Execution` na początku dokumentu:

```md
## Execution

- [ ] WP1
- [x] WP2 — 2026-08-27 — focused test passed
```

- `[ ]` oznacza WP niezakończony;
- `[x]` oznacza WP zakończony i zweryfikowany;
- kolejność wpisów jest kolejnością wykonania;
- następny WP to pierwszy wpis `[ ]`;
- plan jest ukończony, gdy nie ma wpisów `[ ]`.

Pełny kontrakt planu (sekcje, format `Execution` i `Execution environment`) opisuje
`<skills_root>/_shared/references/task-plan-contract.md`; właścicielem procedury
planowania i zapisu pozostaje `<skills_root>/task-plan/SKILL.md`.

Nie zapisuj rozpoczęcia pracy, blokady ani stanu sesji do planu. Przerwane lub
zablokowane wykonanie pozostawia WP jako `[ ]`. Bieżący working tree i lokalny
stan `$code-implement` służą do wznowienia implementacji, ale nie są drugim
źródłem statusu planu.

## Rozwiązywanie planu

1. Jeśli użytkownik podał ścieżkę, użyj jej.
2. W przeciwnym razie odczytaj
   `./var/agent/plan-execute/last-plan.txt` względem repozytorium konsumenta,
   niezależnie od `<CACHE_PATH>`.
3. Pointer musi zawierać dokładnie jedną repo-relative ścieżkę do
   `docs/plans/*.md`.
4. Każde rozwiązanie planu — jawne (z podanej ścieżki) lub pośrednie (z
   pointera) — odświeża plik `last-plan.txt` bieżącą ścieżką, co pozwala na
   wznowienie w następnej sesji. Komendy `resolve` i `next`
   zapisują pointer przed walidacją planu, więc po wskazaniu planu niepoprawnego
   albo niegotowego pointer i tak wskazuje właśnie ten plan, mimo że komenda
   kończy się błędem.

Pointer jest wyłącznie lokalnym skrótem do ostatniego planu. Nie zawiera statusu
ani kopii work packages.

**Uwaga — plan musi być kanonicznym plikiem task-plan.** `execute.mjs` odczytuje
plan przez API task-plan, które wiąże ścieżkę pliku z `source_identity` z
frontmatteru. Jeśli wskażesz plik skopiowany lub przemianowany (o innej nazwie niż
kanoniczna `docs/plans/<plan-id>.md` wynikająca z `source_identity`), krok `next` zakończy się błędem `NON_CANONICAL_PLAN_PATH`, mimo że samo
rozwiązanie ścieżki się powiedzie. Używaj ścieżki zwróconej przez task-plan lub
zapisanej w pointerze.

## Workflow

### 1. Walidacja i wybór WP

`next` ładuje plan przez API task-plan i sam odrzuca plan, który nie ma wyniku
`ready` (`valid=true`), kodem `PLAN_NOT_READY`; osobne wywołanie walidatora jest
potrzebne tylko do diagnozy. `ready` jest wynikiem walidacji, nie polem ani
trwałym statusem zapisanym w planie. Plan bez zapisanego review ma status
`review_pending` i wymaga review w `$task-plan` oraz `record-review`.

Wybierz dokładnie pierwszy niezaznaczony WP w kolejności dokumentu:

```bash
node <skill_dir>/scripts/execute.mjs next --path ./docs/plans/<plan-id>.md
```

Wynik zawiera `selected.body` — pełną treść wybranego WP z sekcji
`Work packages`, nie jego wpis z `Work package summaries` — oraz
`estimatedSize`, `difficulty` (poziom `level` i uzasadnienie `rationale` albo
`null` dla WP bez oceny), wszystkie decyzje `decisions` i właściwe dla WP
oraz globalne ryzyka `risks`. Przekaż je razem z treścią do implementacji.

### Ocena możliwości przed każdym WP i w trakcie pracy

Oceń, czy bieżący wykonawca może samodzielnie zrealizować cały zakres wraz
z weryfikacją. Uwzględnij gotowe wzorce, trudne decyzje i błędy, które mogą
umknąć testom. Jeśli brakuje oceny, oprzyj się na treści WP. Pomiń historyczne
przypisania i punktację. Do rozpoznania sesji służy wyłącznie
`node <skills_root>/_shared/scripts/session-profile.mjs detect`. Brak lub
częściowy odczyt sam nie blokuje pracy. Nie uzupełniaj braków domysłami.

Gdy profil wystarcza, kontynuuj bez pytania, także przy mocniejszym modelu.
W razie ujawnienia nowej trudności powtórz ocenę. Najpierw odróżnij problem
środowiska lub planu od ograniczeń wykonawcy. Jeśli masz konkretną wątpliwość,
zatrzymaj się w bezpiecznym miejscu, wskaż zagrożone kryterium i powód.
Zaproponuj zmianę modelu lub zwiększenie poziomu rozumowania i zaczekaj
na wybór użytkownika między zmianą profilu, kontynuacją w obecnej sesji
a zatrzymaniem. Po zmianie oceń profil ponownie. Zgoda na kontynuację
dotyczy tylko tego WP i zachowuje pozostałe wymagania bezpieczeństwa,
weryfikacji i odbioru.

### 2. Implementacja

Przekaż pełne `selected.body` z wyniku `next` do `$code-implement` jako jedno
wymaganie, razem z `decisions` i `risks` jako ograniczeniami. Zachowaj wszystkie
pola WP, w tym `Goal`, `Scope`, `Out of scope`, `Acceptance criteria` i
`Verification`; nie zastępuj ich tytułem ani streszczeniem z
`Work package summaries`. Nie przekazuj całego planu ani planowej sekcji
`Acceptance and verification`. Odebranie części przyrostu, np. PASS zakresu
`point` lub `partial`, nie kończy WP. Kontrole wykonuje `$code-implement`;
`$plan-execute` nie dodaje drugiej rundy QA. `$code-implement`
jest źródłem prawdy dla:

- intake i read-before-write;
- implementacji;
- punktowego testu lub checku;
- `$review-quick`;
- raportowania blockera.

### 3. Zapis ukończenia

Oznacz WP jako ukończony dopiero po uzyskaniu konkretnego evidence. Zapis zleć
task-plan:

```bash
node <skill_dir>/scripts/execute.mjs complete \
  --path ./docs/plans/<plan-id>.md \
  --wp WP1 \
  --evidence "focused test passed" \
  --root "$PWD"
```

Fasada najpierw rozwiązuje jawnie wskazany plan i atomowo ustawia go jako pointer
ostatniego planu, a dopiero potem przekazuje zapis ukończenia do `$task-plan`.
Dzięki temu błąd walidacji lub kolejności nie zmienia planu i pozostawia pointer
przy jawnie wybranym planie, a nie przy poprzednim.

Operacja task-plan:

- odrzuca brak evidence;
- odrzuca ukończenie WP poza kolejnością;
- zmienia wyłącznie odpowiedni wpis `[ ]` na `[x]` z datą i evidence;
- ponownie waliduje cały plan;
- zapisuje go atomowo.

Jeśli implementacja lub weryfikacja nie zakończyła się powodzeniem, nie wykonuj
`complete-wp`. Pozostaw plan bez zmian i przekaż użytkownikowi konkretny powód.

### Ocena publikacji po odbiorze

Jeśli plan ma zapisane jawne powiązanie publikacji, po udanym `complete`
przekaż właścicielowi `<skills_root>/task-plan/SKILL.md` ocenę dla ostatecznych
bajtów planu i raportów. `complete` zmienia hash całego planu: ocena sprzed
odbioru jest nieaktualna także wtedy, gdy zmieniło się tylko `Execution`.
Właściciel utrwala gotowe teksty i selekcję (również jawny pusty wybór), po
ewentualnym review wymaganym przez zmianę treści. Przy ponownym otwarciu WP
ocenia dawny wynik jako historyczny; ponowne zamknięcie wymaga potwierdzenia
lub korekty ustaleń dla nowych kryteriów. Zmiana raportu przy zaznaczonym WP
również unieważnia ocenę. Dla niezmienionych wejść nie ponawiaj selekcji.

Błąd oceny nie cofa poprawnego ukończenia WP. Zgłoś blokadę odświeżenia i
następny krok: osobne `assess` właściciela. Nie dodawaj publish do `next` ani
do bramki ukończenia; publikacja nie jest wejściem wykonawczym i nadal podlega
odrzuceniu przez `NON_CANONICAL_PLAN_PATH`/`PLAN_NOT_READY`. Bez jawnego
powiązania nie zgaduj issue ani nie inicjuj publikowania.

### 4. Kontynuacja

Po ukończeniu WP możesz ponownie wybrać pierwszy wpis `[ ]`, jeśli kontynuacja w
tej samej sesji jest rozsądna. Jeśli nie ma kolejnego wpisu `[ ]`, zgłoś ukończenie planu.

## Helper `execute.mjs`

Helper jest małą fasadą orkiestracyjną. Obsługuje tylko:

```text
resolve  — rozwiąż ścieżkę i pointer
next     — zwróć pierwszy niezakończony WP
complete — ustaw pointer na jawnie wskazany plan i przekaż ukończenie WP do task-plan
```

## Warunki przerwania

- brak planu lub niepoprawny pointer;
- walidator task-plan nie zwraca `ready`;
- wybrany WP wymaga decyzji użytkownika albo zmiany planu;
- `$code-implement` nie zakończył WP lub nie dostarczył evidence;
- task-plan odrzucił zapis ukończenia.

W każdym z tych przypadków plan pozostaje bez nowego oznaczenia `[x]`.

## Punktowa weryfikacja skilla

```bash
node <skill_dir>/scripts/execute.mjs --help
npm test -- tests/skills/plan-execute/plan-execute.test.mjs tests/skills/task-plan/task-plan-v2.test.mjs
```
