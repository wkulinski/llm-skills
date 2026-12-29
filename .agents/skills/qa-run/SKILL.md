---
name: qa-run
description: >-
  Uruchamia deterministyczne QA (linty, testy i review-quick) na podstawie
  repo-konfigurowalnej macierzy komend JSON, snapshotów i sesji QA. Użyj, gdy
  uruchamiasz `$qa-run`.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/skill-routing-policy.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/scripts/file-process-async.mjs
  - _shared/scripts/file-process.mjs
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-collaboration-guidelines.md
  - _shared/references/project-profiles.md
  - _shared/scripts/env-load.sh
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/artifact-path.mjs
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/secret-detector.mjs
---

# $qa-run

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Uruchomić QA w sposób deterministyczny:
- wykryć zmienione pliki na podstawie Git,
- przypisać je do jawnie skonfigurowanych sekcji QA przez patterny ścieżek,
- uruchomić tylko komendy przypisane do aktywnych sekcji,
- zapisywać pełny stdout/stderr komend jako artefakty na dysku,
- raportować do kontekstu tylko statusy komend oraz konkretne skróty błędów,
- pomijać komendy w cache'owalnych sekcjach, jeśli poprzedni `PASS` ma identyczny fingerprint resolved `section.patterns`,
- włączyć `$review-quick` jako fazę QA, a nie osobny krok commita,
- po poprawkach uruchamiać reruny delta względem snapshotów,
- odkładać finalny pełny przebieg do końca sesji QA i wykonywać go najwyżej raz.

## Zasada minimalnej heurystyki
- Runner nie analizuje semantyki diffu (np. "to tylko komentarz", "to tylko PHPDoc").
- Decyzje o sekcjach wynikają z jawnych patternów ścieżek w macierzy po uwzględnieniu ustawień lokalnych.
- Decyzje o finalnym pełnym przebiegu wynikają z jawnego pola `requiresFinalFullPass` w konfiguracji sekcji.
- Agent nie dobiera komend "na wyczucie"; wykonuje komendy z matrixa i fazy opisane w tym skillu.

## Tryb domyślny
- Środowisko wykonania wybierz według
  `<skills_root>/_shared/references/runtime-collaboration-guidelines.md` §5:
  domyślnie poza sandboxem narzędzi agenta, przez dostępny mechanizm uprawnień,
  także dla `point`/`partial` i rerunów.
- Domyślnie `$qa-run` działa w trybie `repair`.
- `repair` oznacza: matrix QA -> naprawa po FAIL -> delta rerun -> `$review-quick` -> naprawa po review -> delta rerun -> ewentualny final full pass.
- Tryb `report-only` uruchamiaj tylko, gdy użytkownik wyraźnie zaznaczy brak napraw (np. "tylko sprawdź", "bez poprawek", "check-only").
- `fail-fast` dotyczy pojedynczego uruchomienia `run-matrix.mjs`, nie całego skilla.

## CLI contract: `run-matrix.mjs`
Podstawowy runner:
- `node <skill_dir>/scripts/run-matrix.mjs --rerun-reason initial`
- `node <skill_dir>/scripts/run-matrix.mjs --snapshot-only --snapshot-write <ścieżka>`
- `node <skill_dir>/scripts/run-matrix.mjs --rerun-reason post-fix-delta --delta-from-snapshot <ścieżka>`
- `node <skill_dir>/scripts/run-matrix.mjs --rerun-reason review-fix-delta --delta-from-snapshot <ścieżka>`
- `node <skill_dir>/scripts/run-matrix.mjs --rerun-reason full-final-pass`
- `node <skill_dir>/scripts/run-matrix.mjs --rerun-reason post-fix-delta --delta-from-snapshot <ścieżka> --no-cache`

Opcjonalnie przekazuj sesję:
- `--session <ścieżka>` zapisuje ledger QA: hash matrixa, ostatni przebieg (zakres, wybór, status, hashe stanu przed i po wykonaniu, `evidenceCurrent`), ostatni full pass i `pendingFinalFullPass`.
- `lastFullPass` powstaje tylko po udanym przebiegu `scope=full` i `mode=full`, gdy working tree nie zmienił się w trakcie kontroli. Zaległość `pendingFinalFullPass` czyści taki przebieg `full-final-pass` albo jego zakończenie przez `failed-tests` po błędach testów.

Każdy przebieg QA zapisuje artefakty w `<CACHE_PATH>/qa-run/<run-id>/` (domyślnie `var/agent/cache/qa-run/<run-id>/`):
- `summary.json`: maszynowy wynik przebiegu, status komend, ścieżki logów i skróty błędów,
- `summary.txt`: zwięzłe streszczenie dla człowieka,
- `commands/*.stdout.log` i `commands/*.stderr.log`: pełne logi komend.

Nowo tworzone katalogi artefaktów mają prawa `0700`, a pliki `0600`. Artefakty są lokalnymi, ignorowanymi przez Git danymi wrażliwymi: nie wklejaj ich w całości do kontekstu.

Pełne stdout/stderr komend QA jest artefaktem diagnostycznym, nie treścią raportu dla użytkownika. Agent otwiera pełny log tylko wtedy, gdy `summary.json` lub skrót błędu nie wystarcza do diagnozy.

Dozwolone `--rerun-reason`:
- `initial`:
  - pierwszy pełny przebieg albo świadomie rozpoczęty pełny przebieg,
  - bez `--delta-from-snapshot`.
- `post-fix-delta`:
  - rerun po naprawie błędu z matrix QA,
  - wymaga `--delta-from-snapshot`.
- `review-fix-delta`:
  - rerun po poprawce wynikającej z `$review-quick`,
  - wymaga `--delta-from-snapshot`.
- `failed-tests`: kontynuacja istniejącej sesji po naprawie konkretnych błędów testów; wymaga `--session`, nie przyjmuje `--selection` ani `--delta-from-snapshot`.
- `full-final-pass`:
  - pełny finalny przebieg uruchamiany na końcu sesji QA, jeśli ledger albo wynik delta ma `pending_final_full_pass=1`,
  - bez `--delta-from-snapshot`.

Niepoprawna kombinacja flag jest błędem procedury.

## Sprawdzenie macierzy bez wykonywania QA

Uruchom w katalogu głównym projektu. Samo `--dry-run` sprawdza istniejącą
macierz. Dodaj `--file` dla każdej przykładowej ścieżki, aby zobaczyć wybór
sekcji dla pełnego przebiegu. Pliki nie muszą istnieć. Runner uwzględnia
wyłącznie podane ścieżki i traktuje je jako widoczne dla Git.

```bash
node <skill_dir>/scripts/run-matrix.mjs --dry-run
node <skill_dir>/scripts/run-matrix.mjs --dry-run --file .agents/config/qa-run.matrix.json
node <skill_dir>/scripts/run-matrix.mjs --dry-run --file src/Order.php --file assets/app.ts
```

W przykładowej macierzy poniżej zmiana samej macierzy wybiera wyłącznie
`QA_CONFIG_CHANGED`. Zmiana PHP i TypeScript wybiera `PHP_CHANGED` i
`JS_TS_CHANGED`. Przy migracji zastąp `--help` przez `--dry-run` i usuń ścieżkę
macierzy z `project-php-checks`, jeśli jej edycja nie powinna aktywować PHP.
Pozostaw pozostałe zależności projektu. Jawne powiązanie nadal aktywuje PHP.
Przed użyciem zastąp `<skill_dir>` rzeczywistą ścieżką instalacji skilla.

```json
{
    "patternSets": {"project-php-checks": ["@php-safe"]},
    "sectionOrder": ["QA_CONFIG_CHANGED", "PHP_CHANGED", "JS_TS_CHANGED"],
    "sections": {
        "QA_CONFIG_CHANGED": {
            "patterns": [".agents/config/qa-run.matrix.json"],
            "commands": ["node <skill_dir>/scripts/run-matrix.mjs --dry-run"],
            "runOn": ["full", "rerun"],
            "requiresFinalFullPass": false
        },
        "PHP_CHANGED": {
            "patterns": ["@project-php-checks"],
            "commands": ["vendor/bin/phpstan analyse", "vendor/bin/phpunit"],
            "runOn": ["full", "rerun"],
            "requiresFinalFullPass": false
        },
        "JS_TS_CHANGED": {
            "patterns": ["@js-ts-safe"],
            "commands": ["npm test"],
            "runOn": ["full", "rerun"],
            "requiresFinalFullPass": false
        }
    }
}
```

Sama walidacja struktury nie wykrywa usunięcia poprawnej komendy. W CI
porównaj wynik `--json` z oczekiwaniami projektu. Przykład dla Bash i jq
zakończy się błędem przy nadmiarowej sekcji albo braku PHPStan.

```bash
set -eo pipefail
node <skill_dir>/scripts/run-matrix.mjs --dry-run --file .agents/config/qa-run.matrix.json --json |
    jq -e '[.sections[].name] == ["QA_CONFIG_CHANGED"]'
node <skill_dir>/scripts/run-matrix.mjs --dry-run --file src/Order.php --json |
    jq -e 'any(.sections[]; .name == "PHP_CHANGED" and (.commands | index("vendor/bin/phpstan analyse") != null))'
```

Raport podaje pierwsze dopasowanie ścieżki i rozwiniętego wzorca lub regułę
specjalną (`reason`), komendy w kolejności macierzy i ich liczbę (`commandCount`),
również zero. Podejrzane komendy mogą zostać ukryte przez filtr sekretów.
Brak pliku macierzy lub błąd konfiguracji daje kod 2. `--dry-run` odrzuca
też powtórzone nazwy w `sectionOrder` i puste `runOn`, nawet w sekcjach
bez dopasowania. Zwykłe QA nadal pomija powtórzenia i sekcje bez trybu.
Błąd `testRetry` wskazuje sekcję i indeks komendy w pliku, liczony od zera.
Inną macierz wskaż przez `--config`. Tryb nie tworzy szablonu, sesji ani
artefaktów QA.
Wynik `valid: true` i `executed: 0` potwierdza tylko poprawność konfiguracji.
Działanie zmienionej komendy sprawdź przez jej rzeczywiste wykonanie.


## Zakresy `point` i `partial`
Jawne wywołanie `$qa-run` bez zakresu oznacza pełne QA opisane niżej. Zakres ograniczony wybiera workflow albo użytkownik zgodnie z `<skills_root>/_shared/references/runtime-collaboration-guidelines.md` §5; ten skill go wykonuje, nie dobiera.

```bash
node <skill_dir>/scripts/run-matrix.mjs --scope point --selection var/agent/cache/qa-selection.json
node <skill_dir>/scripts/run-matrix.mjs --scope partial --selection var/agent/cache/qa-selection.json --session <session>
```

Plik wyboru leży pod `<CACHE_PATH>`. `matrixHash` to SHA-256 z `JSON.stringify` aktualnej macierzy (odczytaj to pole z wyniku `--dry-run --json` lub z aktualnego `summary.json`):

```json
{
    "matrixHash": "<sha256>",
    "checks": [
        {"section": "PHP_CHANGED", "commandIndex": 3},
        {"runner": "codeception", "selectors": ["tests/Unit/FooTest.php"]}
    ]
}
```

- `point` przyjmuje dokładnie jedną kontrolę, `partial` co najmniej jedną. `commandIndex` liczy od zera pozycje `commands` sekcji i musi wskazywać niepustą komendę.
- Komendy macierzy wykonują się w kolejności macierzy, potem testy w kolejności wyboru. Runner nie dodaje sekcji specjalnych ani aktywowanych zmianami i niczego nie rekomponuje przy ponowieniu.
- `runner` wskazuje wpis `targetedTests`. Selektory są przekazywane narzędziu jako osobne argumenty, bez powłoki; nie łącz ich z `cmd`.
- Przed pierwszą kontrolą runner sprawdza cały wybór i rozwiązuje narzędzia. Nieznany zakres, niezgodny hash, zły indeks, brak runnera lub pusty selektor kończą się kodem `2` bez wykonania czegokolwiek; to nie jest zgoda na pełne QA.
- Zakres ograniczony nie używa cache, nie tworzy `lastFullPass`, nie czyści zaległej bramki i nie łączy się z `full-final-pass` ani `--snapshot-only`. Wynik nigdy nie spełnia bramki pełnego QA.
- Wywołanie punktowe wykonuje wskazaną kontrolę i kończy się raportem; nie uruchamia pętli naprawczej, `$review-quick` ani pozostałej macierzy.

## Konfiguracja repo (JSON)
Domyślna ścieżka: `./.agents/config/qa-run.matrix.json`.

Opcjonalny `./.agents/config/qa-run.matrix.local.json` może sam zawierać całą
macierz. W Git musi być ignorowany i nieśledzony. Lokalnie można nadpisać
każde pole sekcji. Lista, np. `commands`, zastępuje całą listę projektu.
Jawny `--config` wybiera jeden plik. Walidacja, dobór kontroli, wykonanie
i sprawdzanie sesji używają tej samej macierzy. Runner nie zapisuje połączonych
ustawień do projektu.

Jeśli runner zgłosi konieczność przeniesienia macierzy, zastosuj ścieżki
z komunikatu przed ponowieniem QA.

W nowym projekcie bez obu warstw zwykły przebieg QA tworzy katalog i kopiuje
`<skill_dir>/templates/qa-run.matrix.dist.json`. Brak szablonu jest błędem.
Szablon zawiera `{"sectionOrder": [], "sections": {}}`. Taka macierz jest
poprawna dla projektu bez automatycznych kontroli. Pełny przebieg zwraca
`PASS` z `commands=0`. W raporcie zaznacz, że nie wykonano żadnych komend.
Profil projektu nie wpływa na zawartość szablonu.

Wymagany format:
```json
{
    "outputDefaults": {
        "outputMode": "quiet-on-pass",
        "failTailLines": 120,
        "maxOutputBytes": 20000,
        "stripAnsi": true,
        "parserInputBytes": 5242880,
        "parser": "generic-tail"
    },
    "patternSets": {
        "project-js-tests": [
            "@js-ts-safe",
            "tests/**/*.mjs"
        ]
    },
    "sectionOrder": [
        "ALWAYS_FULL",
        "ALWAYS_ON_RERUN",
        "PHP_CHANGED"
    ],
    "sections": {
        "ALWAYS_FULL": {
            "patterns": [],
            "commands": ["..."],
            "runOn": ["full"],
            "requiresFinalFullPass": false
        },
        "ALWAYS_ON_RERUN": {
            "patterns": [],
            "commands": ["..."],
            "runOn": ["rerun"],
            "requiresFinalFullPass": false
        },
        "PHP_CHANGED": {
            "patterns": ["@php-safe"],
            "cache": {
                "enabled": true
            },
            "output": {
                "failTailLines": 160
            },
            "commands": [
                "...",
                {
                    "cmd": "...",
                    "parser": "phpstan-json",
                    "failTailLines": 80
                }
            ],
            "runOn": ["full", "rerun"],
            "requiresFinalFullPass": false
        }
    }
}
```

Znaczenie pól:
- `sectionOrder`: jawna kolejność wykonywania wszystkich sekcji; musi zawierać każdą sekcję z `sections` dokładnie raz.
- `patterns`: jawne globy ścieżek repo, które aktywują sekcje.
- `commands`: pełne komendy do wykonania 1:1; wpis może być stringiem albo obiektem z polem `cmd`.
- `runOn`: `full`, `rerun` albo oba.
- `requiresFinalFullPass`: jeśli `true`, udany rerun delta nie odpala od razu pełnej macierzy, tylko ustawia `pendingFinalFullPass`.
- `outputDefaults`: opcjonalne domyślne ustawienia raportowania outputu dla wszystkich komend.
- `output`: opcjonalne ustawienia outputu dla sekcji.
- `patternSets`: opcjonalne projektowe aliasy patternów; wartości mogą zawierać globy oraz referencje do innych setów przez `@nazwa`.
- `cache`: opcjonalne ustawienia cache sekcji; cache działa tylko przy `cache.enabled: true` i niepustych resolved `patterns`.
- `targetedTests`: opcjonalne nazwane runnery testów dla zakresów `point`/`partial`. Wpis ma `tool` (nazwa dla `resolve_tool_cmd`), stałe `args` i opcjonalne ustawienia outputu; nigdy nie wykonuje się w pełnym QA. Przykład: `"unit": {"tool": "npm", "args": ["run", "test:unit", "--"]}`.

Każda sekcja musi jawnie deklarować `patterns`, `commands`, `runOn` i `requiresFinalFullPass`.

### Kontrakt outputu komend
Domyślny tryb outputu to `quiet-on-pass`:
- pełny stdout/stderr i pełne komendy zawsze trafiają do artefaktów QA (`summary.json`, logi),
- konsola identyfikuje kontrolę krótką etykietą: `[SEKCJA] #indeks` albo `[targeted:<runner>] <selektory>`,
- udana komenda wypisuje tylko status, etykietę i czas trwania,
- błędna komenda wypisuje `FAIL` (narzędzie zwróciło kod niezerowy) albo `ERROR` (runner nie uruchomił procesu lub nie zapisał logu), exit code, ścieżki logów i ograniczony skrót błędu,
- przebieg kończy jedna linia `QA: <status> scope=… evidence=current|stale … artifacts=…`; dla `point` i `partial` dodatkowo `NOTE: scope=… is not full QA.`,
- błąd zapisu artefaktów lub podsumowania kończy przebieg kodem niezerowym, nigdy jako `PASS`,
- pełnego outputu udanych komend nie wklejaj do odpowiedzi użytkownikowi.

Tekst trafiający do kontekstu (skrót błędu, etykieta, komunikat błędu runnera) przechodzi przez heurystyczny `<skills_root>/_shared/scripts/secret-detector.mjs`. Podejrzaną linię pomija i zastępuje informacją o pominięciu z odesłaniem do lokalnych logów; pełny log pozostaje bez zmian. Detektor nie gwarantuje wykrycia każdego sekretu, więc nie przekazuj całych logów do modelu automatycznie.

`silent` ukrywa tylko skrót błędu: status, exit code i ścieżki logów pozostają widoczne.

Priorytet ustawień outputu:
1. ustawienia bezpośrednio przy komendzie,
2. `section.output`,
3. `outputDefaults`,
4. domyślne wartości runnera.

Obsługiwane pola outputu:
- `outputMode`: `quiet-on-pass` albo `silent`;
- `failTailLines`: ile końcowych linii może trafić do skrótu błędu;
- `maxOutputBytes`: maksymalny rozmiar skrótu błędu;
- `parserInputBytes`: maksymalny rozmiar wejścia przechowywanego dla parsera maszynowego;
- `stripAnsi`: czy usuwać kody ANSI ze skrótu;
- `parser`: `generic-tail`, `phpstan-json`, `eslint-json` albo `codeception-junit`.

Parsery maszynowe są preferowane tam, gdzie narzędzie stabilnie je wspiera:
- PHPStan: preferuj `--error-format=json` i `parser: "phpstan-json"`;
- ESLint: preferuj `--format json` i `parser: "eslint-json"`;
- Codeception: preferuj JUnit XML z `--xml` i `parser: "codeception-junit"`;
- pozostałe narzędzia zaczynają od `parser: "generic-tail"`.

Runner raportuje `NOTICE` dla aktywnych komend, które wyglądają na narzędzie z dedykowanym parserem, ale używają `generic-tail`, albo mają parser maszynowy bez widocznej flagi JSON w `cmd`. To jest sugestia konfiguracji, nie błąd: wrapper projektowy może emitować JSON wewnętrznie.

Komendy w matrixie konfiguruj pod output dla agenta:
- preferuj flagi `--no-progress`, `--no-interaction`, `--ansi=never`, `--colors=never` albo odpowiedniki, jeśli narzędzie je obsługuje;
- nie stosuj `--quiet`, jeśli narzędzie ukrywa wtedy przyczynę błędu;
- nie dodawaj flag automatycznie w runnerze, bo obsługa flag jest zależna od narzędzia.

### Cache poprzednich PASS
Cache jest opt-in per sekcja. Cache działa tylko wtedy, gdy sekcja ma `cache.enabled: true` oraz jej resolved `patterns` nie są puste. Brak `cache`, `cache.enabled: false` albo puste `patterns` oznaczają cache wyłączony dla sekcji.

Runner zapisuje wyłącznie poprzednie wyniki `PASS`. Wyniki `FAIL` i `ERROR` nigdy nie są podstawą do pominięcia kolejnego uruchomienia.

Cache hit jest sprawdzany względem aktualnego fingerprintu resolved `section.patterns`. Po udanym wykonaniu komendy runner przelicza fingerprint ponownie i zapisuje `PASS` pod stanem po komendzie. Jeśli komenda zmieniła pliki objęte resolved `section.patterns`, wpis cache dostaje metadane `mutatedInputs: true`, ale kolejne pominięcie komendy jest możliwe dopiero dla stanu po tej zmianie.

Przykład:
```json
{
    "patterns": ["@js-ts-safe"],
    "cache": {
        "enabled": true,
        "envKeys": ["NODE_ENV"]
    },
    "commands": ["npm test"]
}
```

Semantyka pól:
- `enabled`: `true` włącza cache sekcji, o ile resolved `patterns` nie są puste.
- `envKeys`: opcjonalna lista zmiennych środowiskowych włączanych do fingerprintu.

Cache działa tylko dla rerunów delta:
- `post-fix-delta`,
- `review-fix-delta`.

Pierwszy `initial` oraz `full-final-pass` są zawsze uruchamiane na czysto. Jeśli użytkownik poprosi o sprawdzenie bez cache albo wynik wygląda podejrzanie, użyj `--no-cache`.

Fingerprint cache obejmuje:
- wersję kontraktu cache,
- nazwę sekcji i komendę `cmd`,
- hash pełnej macierzy QA,
- resolved `section.patterns` po rozwinięciu pattern setów,
- hashe plików widocznych dla Git (`tracked` + `untracked` nieignorowane), które pasują do resolved `section.patterns`; link symboliczny jest hashowany po ścieżce celu, a link do zwykłego pliku dodatkowo po treści tego pliku (cache unieważnia się także po edycji pliku za linkiem; zawartość katalogu za linkiem nie jest hashowana),
- wartości zmiennych z `envKeys`.

Wbudowane pattern sety:
- `@git-visible`: wszystkie pliki widoczne dla Git (`tracked` + `untracked` nieignorowane); najbezpieczniejszy, ale najczęściej invalidowany preset.
- `@php-safe`: szeroki preset dla PHP/static analysis/testów; zawiera m.in. `**/*.php`, Composer lockfile/configi, PHPStan/Psalm/PHPUnit/Rector/ECS/Pint/Deptrac configi, `config/**`, `bin/**`, `migrations/**/*.php`, `stubs/**/*.php`.
- `@js-ts-safe`: szeroki preset dla JS/TS lintów/testów/typechecków; zawiera źródła JS/TS/Vue/Svelte, testy, package lockfile i typowe configi ESLint/Prettier/Vitest/Vite/Jest/Babel/PostCSS/Tailwind/TS.
- Dostępne są też mniejsze presety: `@php-source`, `@php-tooling`, `@js-ts-source`, `@js-ts-tooling`, `@js-ts-tests`.

Projektowe `patternSets` mogą składać się z globów i presetów:
```json
{
    "patternSets": {
        "project-phpstan": [
            "@php-safe",
            "templates/**/*.twig",
            "translations/**/*.yaml"
        ]
    }
}
```

Nie nadpisuj wbudowanych nazw presetów w `patternSets`. Jeśli sekcja ma trudny do opisania zakres, użyj konserwatywnego `@git-visible` albo zostaw cache wyłączony.

Przy trafieniu cache runner raportuje:
```text
SKIP-CACHED [PHP_CHANGED] composer lint:phpstan previous_pass=...
```

W `summary.json` komenda ma status `SKIP-CACHED`, `cached: true` i metadane poprzedniego `PASS`.

Sekcje specjalne:
- `ALWAYS_FULL`: uruchamia się przy pełnym przebiegu.
- `ALWAYS_ON_RERUN`: uruchamia się przy każdym rerunie delta z niepustą delta.

Rekomendowane sekcje zmianowe:
- `DEPENDENCIES_CHANGED`
- `PHP_CHANGED`
- `TWIG_CHANGED`
- `JS_TS_CHANGED`
- `CSS_SCSS_CHANGED`
- `TRANSLATIONS_CHANGED`
- `YAML_CHANGED`
- `MAKEFILE_CHANGED`
- `DOCS_CHANGED`
- `QA_CONFIG_CHANGED`
- `AGENT_SKILLS_CHANGED`

Stary format z płaskimi tablicami nie jest obsługiwany. Runner ma przerwać wykonanie na niezgodnym formacie zamiast stosować fallbacki.

## Ponowienie nieudanych testów

Gdy pełna komenda testowa zgłosi konkretne błędy, stosuj
`<skill_dir>/references/failed-test-retry.md`. Konfiguracja `testRetry` wiąże ją
z istniejącym `targetedTests` i raportem maszynowym. Po naprawie wykonaj
`node <skill_dir>/scripts/run-matrix.mjs --session <session> --rerun-reason failed-tests`.
Nie powtarzaj całej sekcji ani pełnego zestawu testów wyłącznie z powodu tych
napraw. To kontynuacja sesji: wyniki poprawnych testów pozostają wykorzystane,
a kontrole pominięte po błędzie muszą zostać wykonane przed zakończeniem QA.
Zmiana dotyczy testów; linty i inne kontrole zachowują zasady rerunów delta.

## Snapshoty i reruny delta
- Snapshot jest lekkim JSON-em opisującym aktualny stan dirty files:
  - ścieżka pliku,
  - `exists`,
  - hash zawartości.
- Snapshot zapisuj przed każdą naprawą po `FAIL` oraz przed każdą poprawką wynikającą z `$review-quick`.
- Delta rerun uruchamia tylko sekcje wynikające z różnicy między snapshotem a bieżącym working tree.
- Jeśli delta jest pusta, runner nie uruchomi żadnej sekcji zmianowej; agent musi ocenić, czy naprawa faktycznie wprowadziła zmianę.

## Final full pass
- `pending_final_full_pass=1` nie oznacza natychmiastowego pełnego rerunu.
- Agent kumuluje ten stan w sesji QA.
- Runner ustawia go też w rerunie delta, gdy macierz różni się od użytej w ostatnim pełnym `PASS`, a bez niego w ostatnim przebiegu `scope=full`.
- Pełny finalny przebieg wolno uruchomić najwyżej raz na końcu sesji, po:
  - udanych rerunach delta,
  - wykonaniu `$review-quick`,
  - poprawkach wynikających z `$review-quick` i ich rerunach delta.
- Jeśli finalny pełny przebieg przejdzie, status końcowy QA to `PASS`.
- Jeśli finalny pełny przebieg nie jest wymagany, status końcowy QA można zwrócić po udanych sekcjach i `$review-quick`.

## Pętla wykonania (kontrakt)
Przed komendami macierzy i naprawami rozstrzygnij profil według
`<skills_root>/_shared/references/project-profiles.md`; po błędzie przerwij.
Profil nie zmienia wyboru sekcji ani komend macierzy.

- `MAX_ITERATIONS=20`; kontynuacja `failed-tests` również liczy się jako iteracja.
- Iteracja = jedno uruchomienie matrix runnera (`full` albo `delta`) albo faza `$review-quick` zakończona poprawką wymagającą rerunu.

Algorytm:
1. Utwórz ścieżkę sesji, np. `/tmp/qa-run-session-<timestamp>.json`.
2. Uruchom pełny przebieg:
   - `node <skill_dir>/scripts/run-matrix.mjs --session <session> --rerun-reason initial --snapshot-write <snapshot>`
   - `initial` może zakończyć się sukcesem najwyżej raz w danej sesji. Także zakończenie przez `lastCompletedQa` zamyka sesję dla kolejnego `initial`. Jeśli sesja ma już `lastFullPass`, runner odrzuca kolejne `initial`; niezależny pełny przebieg wymaga nowej ścieżki `--session`.
   - Przerwany lub nieudany pierwszy przebieg bez checkpointu nieudanych testów i bez ukończonego QA można ponowić z tym samym `initial` i tą samą sesją. Checkpoint testów wymaga `failed-tests`.
   - Jeśli przebieg zakończy się `PASS` z `evidence=stale` (komenda, np. autofix, zmieniła pliki), potraktuj zmianę jak naprawę: uruchom `post-fix-delta` od snapshotu zapisanego przed tym przebiegiem.
3. Jeśli matrix zwróci `FAIL`:
   - zapisz snapshot,
   - wykonaj dozwoloną naprawę,
   - jeśli raport ma `testRecoveryAvailable=true`, po naprawie uruchom
     `failed-tests` z tą samą sesją zamiast `post-fix-delta`; runner wybierze
     nieudane testy i wznowi pominięte kontrole,
   - dla pozostałych błędów uruchom `post-fix-delta` z tym snapshotem i tą samą sesją.
   - brak wiarygodnych selektorów jest luką weryfikacji: popraw konfigurację
     raportu lub uzgodnij dalszy zakres; nie uruchamiaj automatycznie całego
     suite jako zastępstwa dla wąskiego ponowienia.
4. Powtarzaj snapshot -> naprawa -> delta do `PASS`, hard blockera albo limitu.
5. Po udanym matrix QA uruchom `$review-quick`.
6. Jeśli `$review-quick` nie ma uwag: przejdź do finalizacji.
7. Jeśli `$review-quick` wykryje problem do poprawy w zakresie zadania:
   - zapisz snapshot przed poprawką,
   - popraw minimalnie,
   - uruchom `review-fix-delta` z tym snapshotem i tą samą sesją,
   - wróć do oceny, czy `$review-quick` trzeba ponowić dla poprawionego zakresu.
8. Jeśli sesja albo ostatni rerun raportuje `pending_final_full_pass=1`, uruchom raz:
   - `node <skill_dir>/scripts/run-matrix.mjs --session <session> --rerun-reason full-final-pass`
9. Zakończ `PASS` albo `BLOCKED`. `PASS` procedury wymaga, aby ostatni przebieg miał `evidence=current`. Gdy `full-final-pass` kończy się `evidence=stale`, wykonaj `post-fix-delta` dla zmian, ale nie powtarzaj finalnego przebiegu bez decyzji użytkownika; zgłoś zaległą bramkę jako `BLOCKED`.

## Zakres automatycznych poprawek
Dozwolone bez dodatkowej zgody:
- poprawki w plikach wskazanych bezpośrednio przez błąd QA,
- poprawki w plikach ściśle powiązanych z błędem,
- deterministyczne autofixy narzędzi QA z matrixa,
- minimalne poprawki wynikające z `$review-quick`, jeśli mieszczą się w bieżącym zakresie zadania.

Niedozwolone bez decyzji użytkownika:
- szerokie refaktory poza obszarem błędu,
- zmiany architektoniczne lub domenowe wykraczające poza naprawę QA,
- zmiany security,
- migracje danych,
- dodawanie/usuwanie zależności.

## Raport
Raport końcowy zawiera:
- status `PASS` albo `BLOCKED`/`FAIL`,
- liczbę komend łącznie, faktycznie wykonanych, pominiętych przez cache i aktywnych sekcji,
- ścieżkę do katalogu artefaktów i `summary.json`,
- sekcje pominięte z powodem w formie zwięzłej,
- przebieg iteracji (`full`, `post-fix-delta`, `review-fix-delta`, `$review-quick`, `full-final-pass`),
- informacje o sesji: `pending_final_full_pass` i powody,
- `Wykonano iteracji: X/20`,
- konkretne błędy z `summary.json`, jeśli wystąpiły,
- blokery, jeśli wystąpiły.

Udane komendy raportuj zbiorczo. Nie wklejaj outputu udanych lintów/testów. Przy błędzie pokaż tylko skrót błędu i ścieżki do logów; pełne logi otwieraj selektywnie dopiero do diagnozy.

## Warunki przerwania
- Niepoprawny JSON w konfiguracji.
- Brak dostępu do repo Git.
- Twardy błąd środowiskowy lub uprawnień.
- Konieczność zmiany wykraczającej poza dozwolony zakres automatycznych poprawek.
- Legacy debt poza bieżącym zakresem wymagający szerokiego refaktoru.
- Osiągnięcie `MAX_ITERATIONS=20`.

## Przykłady wejścia
- "$qa-run"
- "uruchom QA"
- "sprawdź linty i testy"

## Efekt
QA jest wykonywane według jawnych sekcji i stanu sesji. `$review-quick` jest częścią przepływu QA, a pełny finalny przebieg jest odkładany do końca i uruchamiany najwyżej raz, tylko gdy wymaga tego skonfigurowana polityka.
