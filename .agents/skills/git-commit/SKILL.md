---
name: git-commit
description: >-
  Przeprowadza pełną procedurę testów, walidacji i przygotowania treści commita,
  a następnie tworzy commit. Użyj, gdy chcesz zacommitować zmiany zgodnie
  z workflow repo.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/skill-routing-policy.md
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
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/artifact-path.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/secret-detector.mjs
  - _shared/scripts/task-plan/publication.mjs
  - _shared/scripts/task-plan/atomic-file.mjs
  - _shared/scripts/task-plan/source.mjs
  - _shared/scripts/task-plan/store.mjs
  - _shared/scripts/task-plan/document.mjs
  - _shared/scripts/task-plan/validate.mjs
  - _shared/scripts/task-plan/difficulty.mjs
---

# $git-commit

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Celem jest przeprowadzenie kompletnej procedury QA, przygotowania commit message i commita zgodnie z lokalnymi zasadami. Chodzi o to, by commit był spójny z dokumentacją, procedurami i stanem repozytorium.

## Wymagane ustawienia ścieżek
W B pobierz `paths.commitMessageDir` przez `<skills_root>/_shared/scripts/shared-settings.mjs`.
Ścieżkę względną rozwiąż od katalogu głównego B, absolutną zachowaj.
Nazwy dokumentów oznaczają osobne pola `documentation.<KLUCZ>`.

- Wymagane:
  - `paths.commitMessageDir`: katalog z plikiem `commit-message.txt`.
- Opcjonalne:
  - `HANDOFF_DOC`: plik handoffu (lokalny, niecommitowany).
  - `MODULE_INDEX_DOC` i `MODULE_DOCS_GLOB`: włączają krok `$docs-sync`.
  - `SKILLS_INDEX_DOC`: włącza krok `$skills-index-refresh`.

## Reguła aktywacji
Uruchom ten skill zawsze, gdy użytkownik wyraża intencję wykonania commita
(np. `zrób commit`, `commit`, `skomituj`, `zakomituj`, `przygotuj commit`).
Literalne `$git-commit` jest aliasem, nie jedynym poprawnym triggerem.

## Reguła wygaszania intencji
Po zakończeniu tej procedury intencja wykonywania commita jest uznana za zrealizowaną i wygasa.
Nie wolno zakładać „ciągłej” intencji na kolejne commity.
Każdy następny commit wymaga ponownego spełnienia kryteriów aktywacji z sekcji „Reguła aktywacji”.

## Kroki
1. Upewnij się, że użytkownik wyraził intencję wykonania commita
   (polecenie `$git-commit` lub równoważne polecenie językowe). Jeśli nie — przerwij (bez `git add`/`git commit`).
   - Domyślny zakres commita: jeśli użytkownik nie ograniczył zakresu, commit obejmuje wszystkie zmiany widoczne dla Git zgodnie z krokiem 11 (`git add .`), w tym nieignorowane pliki untracked.
   - W trybie domyślnym nie przedstawiaj listy plików do akceptacji i nie wykluczaj plików jako „niepowiązanych” lub „lokalnych”. Ignorowane pliki nie trafiają do `git add .` zgodnie z regułami Git.
   - Selektywny commit wolno wykonać tylko przy jednoznacznym poleceniu użytkownika (np. „commit tylko te pliki: ...”).
2. Wykonaj snapshot bazowy (punkt odniesienia do kroku akceptacji), zanim zaczniesz wprowadzać poprawki w repo:
   - Utwórz katalog snapshotu unikalny dla tego uruchomienia (np. `/tmp/agent-git-commit-snapshot-<timestamp>-<ulid>/`) i zapamiętaj jego ścieżkę.
   - Preferowana ścieżka deterministyczna: uruchom `node <skill_dir>/scripts/snapshot-tools.mjs create` i zapamiętaj ścieżkę z stdout.
   - Zasada: nie polegaj na „pamięci” ścieżki snapshotu:
     - `snapshot-tools.mjs create` zapisuje pointer do snapshotu w `/tmp/agent-git-commit-snapshot-pointer.txt`,
     - kolejne kroki używają wariantu `--current`, aby nie przenosić `snapshot_dir` ręcznie (odporne na wznowienia sesji).
   - Zapisz do snapshotu:
     - `git status -sb`
     - hash bazowy `HEAD` (np. z `git rev-parse HEAD`) jako punkt odniesienia dla plików, które w momencie snapshotu są czyste
     - listę plików zmienionych (`git diff --name-only`)
     - listę plików nieśledzonych (`git ls-files --others --exclude-standard`)
   - Skopiuj do katalogu snapshotu bieżące wersje plików, które w momencie snapshotu są zmienione lub nieśledzone (z zachowaniem ścieżek).
   - Snapshot służy wyłącznie do raportowania zmian “delta od snapshotu” w kroku akceptacji — nie trafia do commita.
3. Przeczytaj aktualne:
   - `<skills_root>/_shared/references/runtime-collaboration-guidelines.md`
   - `<skills_root>/_shared/references/runtime-quality-procedures.md`
   - `<skills_root>/_shared/references/project-profiles.md`: rozstrzygnij profil i wczytaj wyłącznie aktywowane standardy; po błędzie konfiguracji przerwij przed poprawkami, QA i commitem.
   oraz:
   - sprawdź `git status -sb`
   - pobierz `paths.commitMessageDir`. Jeśli brakuje wartości w obu plikach, wstrzymaj przygotowanie commita i zapytaj o katalog.
   - odczytaj `HANDOFF_DOC`, jeśli klucz jest zdefiniowany
4. Autonomiczne poprawki przygotowawcze (pre-QA) — dozwolone, ale w ograniczonym zakresie celu:
   - Cel: wykonać minimalne, sensowne poprawki, które są konieczne lub bardzo prawdopodobne do przejścia QA/lintów i utrzymania spójności kodu, bez wprowadzania nowej funkcjonalności.
   - Dozwolone: poprawki wynikające z zasad projektu lub spodziewanych błędów QA (typy/importy/formatowanie, refaktory redukujące complexity, porządki w configach narzędzi, adaptacja stubów testowych do zmian kontraktów).
   - Niedozwolone: nowe funkcjonalności i zmiany domenowe, migracje/zmiany schematu, zmiany bezpieczeństwa/autoryzacji zmieniające zachowanie w sposób nieoczywisty, dodawanie nowych zależności lub zmiany `composer.json`/`package.json` bez wyraźnego polecenia użytkownika.
   - Dopuszczalne wyjątki: zmiany w lockfile (`composer.lock`, `yarn.lock`) wynikające z uruchomionych narzędzi QA są akceptowalne, ale muszą zostać pokazane jako “delta od snapshotu” w kroku akceptacji.
   - Zasada “ostatniego słowa użytkownika”: wszystkie zmiany z tego kroku muszą trafić do raportu w kroku akceptacji jako „delta od snapshotu” (krok 2).
5. Wykonaj skill `$qa-run`. `$qa-run` obejmuje matrix QA, reruny delta oraz fazę `$review-quick`; nie uruchamiaj `$review-quick` osobno z poziomu `$git-commit`.
   - Naprawy i ponowienia domyka `$qa-run` w tej samej sesji, w tym ponowienie
     wyłącznie nieudanych testów. Po jego ukończeniu nie wracaj automatycznie
     do kroku 3 tylko dlatego, że podczas QA poprawiono testy; wykorzystaj
     aktualny wynik zakończonej procedury.
   - Zasada: nie uruchamiaj „na boku” pojedynczych lintów/testów poza `$qa-run` tylko po to, aby „coś się uruchomiło”.
   - Jeśli `$qa-run` zdecyduje, że nie ma relewantnych zmian (wszystkie kategorie pominięte), to jest poprawny wynik — przejdź dalej w procedurze.
6. Jeśli `documentation` zawiera `MODULE_INDEX_DOC` i `MODULE_DOCS_GLOB`, wykonaj skill `$docs-sync`. W przeciwnym razie pomiń ten krok bez pytania i odnotuj pominięcie w podsumowaniu.
7. Jeśli `documentation` zawiera `SKILLS_INDEX_DOC`, wykonaj skill `$skills-index-refresh`. W przeciwnym razie pomiń ten krok bez pytania i odnotuj pominięcie w podsumowaniu.
   - Zmiany ograniczone do dokumentacji oraz indeksu skilli, powstałe w krokach 6-7, nie uruchamiają ponownie `$qa-run`; przejdź z nimi bezpośrednio do kroku akceptacji delty.
   - Nie interpretuj każdej zmiany po QA jako automatycznego powodu do kolejnego przebiegu. Powrót do kroku 3 i ponowne QA jest dozwolone tylko wtedy, gdy kroki 6-7 ujawniły konieczność zmiany kodu, konfiguracji lub toolingu poza dokumentacją albo inna procedura wymaga tego jawnie.
   - Jeśli taki wyjątkowy powrót jest konieczny po zakończonym `PASS`, rozpocznij nową sesję `$qa-run`; nie uruchamiaj ponownie `initial` w zakończonej sesji.
   - Bramkę spełnia `PASS` pełnej procedury `$qa-run` (jej ostatni przebieg ma
     `evidence=current` i nie ma zaległego pełnego sprawdzenia). Obejmuje to
     zakończenie sesji przez `failed-tests` z `qaCompletion=full-with-failed-test-retry`;
     nie wymaga ponownego pełnego suite ani nowego `lastFullPass`. Wynik `point`, `partial` albo nieaktualny jej nie spełnia. Aktualnego pełnego PASS tej samej sesji i snapshotu nie powtarzaj ani nie uruchamiaj osobno lintów i `$review-quick`, które już obejmuje.
   - Po dokumentacji, lecz przed krokiem akceptacji delty i generowaniem commit message,
     odśwież najwyżej jedną jawnie powiązaną publikację przez wspólną implementację task-plan:
     `node <skills_root>/_shared/scripts/task-plan/publication.mjs refresh-for-commit --root "$PWD"`.
     Jeśli bieżące zlecenie commita wskazuje konkretny kanoniczny plan, dodaj `--path <plan>`;
     w przeciwnym razie helper tylko odczyta istniejący pointer plan-execute, bez jego aktualizacji.
     Brak pointera lub powiązania oznacza pominięcie bez skanowania innych planów i bez
     wywodzenia issue z nazwy/brancha. Jawne wskazanie bez powiązania, uszkodzony pointer,
     sprzeczna tożsamość lub błąd publish zatrzymują workflow przed stagingiem.
     Przy nieaktualnej ocenie wróć do osobnej oceny właściciela
     `<skills_root>/task-plan/SKILL.md`; commit nie streszcza raportów i nie potwierdza
     nowych hashy za właściciela. Konflikt wyniku wymaga jawnego uzgodnienia użytkownika,
     bez force/adopcji. Odświeżenie przelicza też `README.md` folderu issue, a ręczna
     zmiana spisu albo snapshotu innego planu tego issue zatrzymuje workflow przed
     stagingiem jak inne konflikty wyniku. Wygenerowany snapshot nie uruchamia nowego review planu ani
     osobnej sesji QA, tak jak zmiany dokumentacji po QA. Nie usuwa innych publikacji
     ze stagingu i nie generuje innych lokalnych planów.
8. Krok akceptacji: jeśli od momentu snapshotu (krok 2) zaszły jakiekolwiek zmiany w repo, zaraportuj je do akceptacji (wyłącznie „delta od snapshotu”, niepełna lista wszystkich zmian w repo):
   - Preferowane obliczenie delty: `node <skill_dir>/scripts/snapshot-tools.mjs list --current` (generuje `delta-all.txt`, wypisuje `DELTA_EMPTY` przy pustej delcie albo `DELTA_PRESENT` z listą ścieżek przy niepustej; wrapper zwraca kod 0 w obu przypadkach).
   - Jeśli “delta od snapshotu” jest pusta: napisz wprost “Brak zmian delta od snapshotu (krok 2)” i przejdź do kroku 9.
   - Jeśli “delta od snapshotu” nie jest pusta:
     - wypisz listę plików, których treść zmieniła się względem snapshotu (oraz pliki dodane/usunięte od snapshotu),
     - dla każdego pliku: “Co”, “Dlaczego” i (jeśli zmiany nie są rozległe) pokaż konkretny diff “snapshot → teraz”.
       - Preferowane pokazywanie diffów: `node <skill_dir>/scripts/snapshot-tools.mjs show --current <path>` (lub `--all`).
     - baseline diffu:
       - jeśli plik istniał i był zmieniony/nieśledzony w momencie snapshotu: porównaj z kopią w katalogu snapshotu,
       - jeśli plik był czysty w momencie snapshotu: porównaj z wersją z `HEAD` (hash zapisany w snapshotie).
     - dla plików binarnych lub nieczytelnych diffem (np. `.gz`) pokaż metadane: rozmiar i hash (bez próby prezentowania pełnego diffu).
      - STOP: kontynuuj dopiero po zatwierdzeniu przez użytkownika; w razie poprawek wróć do kroku 3.
    - W domyślnym zakresie akceptacja delty nie zmienia późniejszego `git add .`; pokazuje wyłącznie poprawki wykonane po snapshotcie.
     - Przy jednoznacznie zleconym commicie selektywnym przed stagingiem pokaż użytkownikowi i uzyskaj akceptację dokładnej listy plików. Stage’uj wyłącznie tę listę.
     - Zmiany wybranej publikacji obejmuje ta sama akceptacja delty i zwykły staging.
       Przy commicie selektywnym pokaż dokładną listę z wybraną publikacją albo
       jawnie pozostaw ją poza zaakceptowanym zakresem; nie poszerzaj go automatycznie.
9. Wykonaj skill `$commit-message-write` i odczytaj plik `<paths.commitMessageDir>/commit-message.txt`.
    - Jeśli plik nie istnieje, nie jest czytelny albo jest pusty: przerwij i wróć do kroku 9.
10. W domyślnym zakresie uruchom `git add .` (wszystkie pliki widoczne dla Git, w tym nowe/nieśledzone oraz zmiany z fixerów). Przy commicie selektywnym stage’uj wyłącznie listę zaakceptowaną w kroku 8.
11. Sprawdź staging (`git diff --cached --name-only`).
    - Preferowana sanity-check: `<skill_dir>/scripts/staging-sanity.mjs` (exit 0 = OK; exit 1 = wykryto twardo blokowane ścieżki, np. sekrety lub cache).
    - W domyślnym zakresie nie usuwaj ze stagingu zwykłych plików projektu tylko dlatego, że wyglądają na lokalne lub niezwiązane z bieżącym zadaniem.
    - Jeśli sanity-check wykryje twardo blokowaną ścieżkę, wstrzymaj procedurę i poproś użytkownika o decyzję; nie usuwaj jej ze stagingu automatycznie.
    - Przy commicie selektywnym porównaj staged paths z listą zaakceptowaną w kroku 8. Przy różnicy wstrzymaj procedurę i poproś o ponowną akceptację zakresu.
12. Wykonaj `git commit -F "<paths.commitMessageDir>/commit-message.txt"`.
    - Treść commita ma pochodzić 1:1 z pliku wygenerowanego przez `$commit-message-write` (krok 9), bez dopisywania lub przepisywania przez `$git-commit`.
    - Jeśli odczyt pliku się nie powiedzie: przerwij i wróć do kroku 9.
13. Potwierdź czystość `git status`, sprawdź poprawność commit message/body.
14. Jeśli zdefiniowano klucz `HANDOFF_DOC`: usuń plik handoffu wskazany przez ten klucz (jeżeli istnieje). Plik jest lokalny i nie powinien trafiać do commita.
15. Usuń katalog snapshotu z kroku 2 (sprzątanie obowiązkowe; snapshot jest tymczasowy i nie powinien zostawać po procedurze).
    - Preferowane sprzątanie bezpieczne: `<skill_dir>/scripts/snapshot-clean.mjs --current` (usuwa też `/tmp/agent-git-commit-snapshot-pointer.txt`).
16. Commit nie kończy innych workflow: nie czyść wspólnego cache ani trwałych danych pracy.
17. Po wykonaniu procedury nie uruchamiaj jej ponownie ani `git commit` bez nowej, wyraźnej intencji commita od użytkownika.

## Zakres
- W zakresie: pełna procedura QA, commit message i commit dla bieżących zmian.
- Poza zakresem: nowe, nieuzgodnione zmiany funkcjonalne.

## Niedozwolone skróty
- Nie zastępuj tego skilla ręcznym flow (`git commit -m`, selektywny commit), jeśli trigger intencji commita został spełniony.
- Obowiązkowo wykonaj krok 9 (`$commit-message-write`) i commit z `-F`.
- Wykonanie commita z całkowitym pominięciem tego skilla jest kategorycznie zabronione.

## Format odpowiedzi
- Wynik: czy procedura zakończona, czy wstrzymana.
- Użyte ustawienia:
  - `paths.commitMessageDir=<resolved-path>`
  - `HANDOFF_DOC=<resolved-path>` (jeśli klucz był zdefiniowany)
- Uwagi: jeśli wstrzymana, podaj powód i krok powrotu.

## Format akceptacji zmian (krok 8)
Cel: użytkownik ma zobaczyć i zaakceptować wyłącznie zmiany powstałe „delta od snapshotu” (krok 2), niepełną listę plików, które finalnie trafią do commita. W domyślnym zakresie finalny commit nadal obejmuje wszystkie pliki widoczne dla Git przez `git add .`.

Podsumowanie zmian do akceptacji (delta od snapshotu):
- `ścieżka/pliku.ext` — Co: krótki opis zmiany. Dlaczego: krótki powód.
  - Zmiana (snapshot → teraz): pokaż diff, jeśli nie jest rozległy.
- `ścieżka/innego.ext` — Co: … Dlaczego: …
  - Zmiana (snapshot → teraz): …

Reguły pokazywania diffów:
- Lista plików w delcie jest zawsze kompletna.
- Jeśli diff jest niewielki, pokaż go w całości.
- Jeśli diff jest bardzo duży (np. lockfile), pokaż skrót + kluczowe fragmenty; pełny diff pokaż na żądanie.
- Jeśli plik jest binarny lub nieczytelny diffem, pokaż metadane (rozmiar/hash) zamiast diffu.
- Jeśli potrzebujesz zachować snapshot do debugowania, skopiuj go w inne miejsce przed krokiem 15 (sprzątanie snapshotu jest obowiązkowe).

Pytanie: Akceptujesz te zmiany? Jeśli tak, kontynuuję kolejne kroki. Jeśli nie, napisz poprawki.

## Warunki przerwania
- Brak intencji wykonania commita (komenda `$git-commit` lub równoważne polecenie językowe).
- Brak akceptacji zmian w kroku 8 — wstrzymaj procedurę przed `$commit-message-write` i `git commit`.
- Błędy w lintach lub testach — napraw i dokończ bieżącą sesję według `$qa-run`, z zakresem ponowienia określonym przez ten skill.

## Przykłady wejścia
- "$git-commit"
- "commit"
- "zrób commit"
- "skomituj mi te zmiany"
- "zakomituj to"

## Przykłady wyjścia
- ```text
  Wynik: Procedura zakończona.
  Uwagi: commit utworzony z `<paths.commitMessageDir>/commit-message.txt`, `git status` czysty.
  ```
- ```text
  Wynik: Procedura wstrzymana.
  Uwagi: błąd `<CONSOLE_CMD> app:deptrac-config:generate` (np. brak połączenia z DB), wróć do kroku 5 po usunięciu blokady.
  ```
- ```text
  Wynik: Procedura wstrzymana.
  Uwagi: `<COMPOSER_CMD> lint:phpstan:fresh` zakończył się błędem, popraw i wróć do kroku 3.
  ```

## Efekt
Commit został utworzony poprawnie z `<paths.commitMessageDir>/commit-message.txt`, a repo jest w czystym stanie.

## Przypadki brzegowe
- Brak intencji wykonania commita po stronie użytkownika.
- Brak klucza `paths.commitMessageDir` — przerwij i dopytaj użytkownika.
