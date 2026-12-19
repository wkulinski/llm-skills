# Kontrakt kontekstu między agentami

## Delegacja między klientami

Wybór mechanizmu delegacji i zastąpienie niedostępnej roli OpenCode niezależnym
subagentem opisuje `repository-context.md`, sekcja
„Harness-independent delegation”. Nazwa narzędzia nie określa dostępności
workflow; granice roli, izolacja wejść i walidacja raportu pozostają obowiązkowe.

## Pytania i blokady podczas delegacji

1. Subagent zgłasza agentowi zlecającemu, jakiej informacji lub decyzji brakuje
   i które działania są przez to zablokowane. Jeśli ma do wyboru kilka rozwiązań,
   opisuje ich skutki i uzasadnia rekomendację. Wykonuje niezależną część
   zlecenia i zwraca wynik z blokadą bez czekania na odpowiedź użytkownika.
2. Agent zlecający sprawdza, czy odpowiedź wynika z dostępnych danych lub
   wcześniejszych ustaleń. Rozstrzyga sprawę w granicach swoich uprawnień.
   Jeśli sam działa jako subagent, przekazuje nierozstrzygnięte pytanie dalej
   do swojego zleceniodawcy.
3. Agent główny zadaje pytania zgodnie z [rdzeniem](./runtime-core.md).
   Może połączyć niezależne pytania od kilku subagentów w jedną rundę.
   Po rozstrzygnięciu przekazuje odpowiedź zainteresowanym subagentom,
   jeśli dalsza praca wymaga ich udziału.

## Role

### Agent główny

Agent główny odpowiada za rozmowę z użytkownikiem oraz:

- odczyt issue i komentarzy,
- interpretację intencji i kryteriów akceptacji,
- decyzje dotyczące zakresu i architektury,
- rozpoczęcie lifecycle kontekstu projektu,
- weryfikację plików przed edycją.

Wspólna instalacja A określa narzędzia i instrukcje, a katalog pracy projektu B
określa źródła oraz prywatne dane workflow. Agent główny przekazuje absolutne
ścieżki wejść i wyjścia B oraz playbooka A. Położenie B wobec katalogu sesji nie
zastępuje izolacji danych i nie jest samodzielnym powodem blokady.

Przed udostępnieniem scoutowi Codebase Memory agent główny ustala z konfiguracji
klienta lub handoffu mechanizmu tworzącego środowisko:

- lokalizację własnego magazynu B, niewspółdzielonego z A/C;
- własność odrębnego runtime/demona B (nie tylko nazwę projektu w bazie);
- potwierdzenie gotowości konkretnych indeksów i jego źródło, np. zakończone
  przygotowanie indeksu albo istniejące metadane środowiska.

Wynik wraz z lokalizacją magazynu, własnością runtime i źródłem gotowości zapisz
w istniejących `constraints` handoffu, bez sekretów. Nie twórz rejestru ani
obowiązkowego narzędzia zarządzającego. Brak dowodu izolacji lub gotowości oznacza
jawną informację o pracy plikowej: scout nie odpytuje niepotwierdzonego połączenia.
Samo `list_projects` nie potwierdza prywatności magazynu ani runtime.
Kontroler zbiera ten dowód przed `prepare` i delegacją, używając istniejących
mechanizmów konsumenta; nie przekazuje scoutowi zadania diagnozy runtime.
Analogicznie zapisuje dowód prywatnego stanu Sereny, jeśli ma być używana.
Brak wykonanego preflightu oznacza brak potwierdzenia, nie wykryty brak izolacji.

Gotowość indeksu nie oznacza pełnego pokrycia składni i plików. Sprawdź
dostępną diagnostykę pokrycia dla zakresu zadania i przekaż znane braki w
`constraints`. Przy błędach parsowania lub pominiętych plikach scout korzysta
z odczytu źródeł albo dostępnej nawigacji symbolicznej. Pusty wynik CMM nie
uzasadnia twierdzenia o braku symbolu lub zależności, gdy pokrycie jest niepełne
albo niepotwierdzone.

Scout przy potwierdzonym połączeniu wywołuje `list_projects` i wybiera pierwszy
alfabetycznie po nazwie gotowy projekt zgodny z absolutnym `root_path` i branchem
B z manifestu. Gotowość wynika z mechanizmu przygotowującego indeks, nie z pola
`status: ready` w tej odpowiedzi (sprawdzona wersja CMM 0.12.1 go nie zwraca).
Brak zgodnego gotowego indeksu lub błąd serwera oznacza narzędzia plikowe i
konkretną przyczynę w ryzykach. Scout nie indeksują ani nie mutują CMM; każde
wykorzystane twierdzenie i tak wymaga odczytu źródła w B.

### Reviewer w osobnej sesji

Sesja uruchomiona według `<skills_root>/_shared/references/review-session-contract.md`
jest delegowaną rolą, mimo że działa jako osobny proces agenta: nie wykonuje
procedury startowej agenta głównego, `$context-refresh` ani repository-context,
nie pyta użytkownika i nie deleguje dalej. Wejścia dostaje jako powiązane pliki
z promptu, a nie z rozmowy.

### `context-scout`

`context-scout` jest tylko do odczytu i wykonuje repozytoryjny rekonesans. Musi:

- nie pobierać ani nie interpretować issue/komentarzy GitHub,
- nie uruchamiać `$context-refresh`,
- nie edytować kodu ani innych danych poza JSON własnej próby; nie uruchamiać
  QA/review, nie commitować i nie diagnozować runtime,
- otrzymać znormalizowany brief oraz manifest od agenta głównego,
- analizować tylko pliki repozytorium potrzebne do zmapowania implementacji.

Używa wyłącznie narzędzi i punktowego wyszukiwania/odczytu dostępnych w swojej
roli. Może doczytać brakujący README modułu lub lokalną konwencję, jeśli wymaga
tego brief. Obowiązek osobistego odczytu lub potrzeba dowodu wystarczają
do otwarcia źródła w granicach roli.

## Triggery routingu

Lifecycle pojedynczego scouta, korektę raportu w tej samej rozmowie i wybór
między rekonesansem a punktowym odczytem definiuje wyłącznie
`<skills_root>/_shared/references/repository-context.md`. Nie ma automatycznego
fallbacku. Kontroler wymaga od scouta pełnego odczytu wskazanego playbooka A
oraz czterech wejść B (prompt, manifest, handoff, criteria) przed rekonesansem.
Scout stosuje procedurę odzyskiwania z polecenia i playbooka. Nie wymaga
startowego odczytu rdzenia.

## Handoff od agenta głównego

Agent główny przekazuje zwarty, znormalizowany handoff, zwykle krótszy niż 1000
tokenów. Handoff ma zawierać wszystkie pola poniżej; brak pola wymaganego blokuje
scouta zamiast uruchamiać zgadywanie:

```yaml
mode: targeted | cross-layer
task_brief: znormalizowany cel implementacji
decisions: [decyzje użytkownika]
constraints: [ograniczenia architektoniczne, bezpieczeństwa i zależności]
```

Handoff nie może zawierać pełnych komentarzy issue, pełnej dokumentacji,
sekretów ani pełnych treści plików. Jeśli brakuje wymaganego pola, scout zgłasza
blokadę zamiast zgadywać.

`task_brief` opisuje cel i zakres, a nie historię rozmowy. Repozytorium, branch,
HEAD i `sources` pochodzą wyłącznie z manifestu. Kryteria pochodzą wyłącznie
z osobnego, walidowanego `criteria.json` i mają stabilne identyfikatory, np.
`C1`, `C2`.

Kryterium może opcjonalnie zawierać deterministyczną bramkę evidence:

```json
{
  "id": "C1",
  "description": "Map the scout agent definition.",
  "forbid_negative_claims": true,
  "required_symbols": 1,
  "required_tests": 0,
  "required_evidence": [
    {
      "path": ".opencode/agents/context-scout.md",
      "relation": "defines",
      "anchors": ["permission:"]
    }
  ]
}
```

Każdy wpis `required_evidence` wymaga dokładnie jednego bezpiecznego `path` albo
`path_prefix`; opcjonalne `relation` i wszystkie `anchors` muszą pasować do
evidence findingu z tym samym `criterion_id`. `forbid_negative_claims` odrzuca
w raporcie `COMPLETE` absolutne twierdzenia o braku lub wyłączności. Pola te
stosuj tylko wtedy, gdy wynikający z zadania target albo rola evidence są znane;
nie zgaduj ścieżek tylko po to, aby utworzyć bramkę.

Opcjonalne `required_symbols` i `required_tests` przyjmują nieujemną liczbę albo
listę nazw. Stosuj je wyłącznie wtedy, gdy symbol albo test jest twardą bramką
criterion. Deklaracje nie ustanawiają limitów liczby plików, symboli ani odczytów.

Scout waliduje wejście w tej kolejności:

1. sprawdza obecność pól handoffu,
2. odczytuje osobny plik criteria zwalidowany przez kontroler,
3. odczytuje manifest zwalidowany i sprawdzony przez kontroler przed delegacją,
4. sprawdza, czy brief i kryteria są spójne z trybem,
5. dopiero wtedy wykonuje odczyty repozytorium.

## Manifest kontekstu

Agent główny opisuje stan projektu i swoje odczyty podczas odświeżenia.
Decyzje zadania przekaż osobno w handoffie. Przykład wejścia do `write`:

```json
{
  "version": 2,
  "role": "primary",
  "stack_profile": "generic",
  "active_overrides": [],
  "constraints": [],
  "sources": [
    {"origin":"project","path":"AGENTS.md","kind":"rules","status":"full"},
    {"origin":"skills","path":"_shared/references/runtime-quality-procedures.md","kind":"rules","section":["QUALITY-PROCEDURES","1. Przed rozpoczęciem pracy"],"status":"full"}
  ]
}
```

- `origin` określa katalog bazowy. `project` to root B, `skills` to
  `<skills_root>` instalacji A. Podaj względny `path` konkretnego pliku.
  Nie używaj globów, kluczy mapy, opisów ani ścieżek wychodzących poza
  katalog bazowy, również przez dowiązania.
- `kind` to `rules` lub `documentation`. Zakresem jest plik albo jednoznaczna
  ścieżka nagłówków `section` od nadrzędnego do wybranego. Podaj kolejne
  tytuły z dokumentu, bez znaków składni Markdown. Zawieranie wymaga zgodności
  całych kolejnych tytułów. Nie powtarzaj tego samego zakresu po normalizacji.
- `full` obejmuje cały wskazany zakres wraz z podsekcjami. Nie oznaczaj jego
  części jako `omitted`. Pełna sekcja nie potwierdza pełnego pliku.
  Przy niejednoznacznym zakresie lub fragmencie pliku wpisz `partial` dla
  pliku. `omitted` oznacza świadome pominięcie, np. nieaktywnej referencji.
  `missing` oznacza niedostępność pliku i wyklucza deklarację jego odczytu.
  Rozłączne sekcje mogą mieć różne stany.
- `active_overrides` jest puste lub zawiera `CQRS_MONOLITH_STANDARD_OVERRIDES=1`
  przy aktywnym rozszerzeniu profilu PHP. Helper zapisuje z B `repository`,
  `branch`, `head`, `worktree` oraz diagnostyczny czas `generated_at`.
  Dla odczytanych źródeł A dodaje `sha256` całego pliku do wykrywania zmian.
  Skrót nie rozszerza zadeklarowanego zakresu.
- Przechowuj manifest w cache B bez treści dokumentów, środowiska, rozmów
  i sekretów. `validate` sprawdza strukturę i granice ścieżek. `verify` oraz
  `summary` rozdzielają stan Git, zgodność konfiguracji i dostępność odczytanych
  źródeł. Żadna z tych kontroli nie potwierdza kompletności obowiązków.
- Wersja 1 (także dawny autor `context-refresher`) służy wyłącznie do
  diagnostyki Git. Odczyty są niepotwierdzone. Sprzeczne `already_read`
  i `omitted` lub niepełny stan Git wymagają odtworzenia. Przed nową próbą
  przygotuj wersję 2 z rzeczywistych odczytów, bez przepisywania starych list,
  historycznych wykonań ani wejść aktywnej próby.

## Polityka zbierania danych

Scout zbiera tylko dane potrzebne do spełnienia acceptance criteria:

- przekazuje dosłownie repo-relative ścieżki, nazwy symboli, nazwy testów,
  literalne kody konfiguracji i zakresy linii;
- streszcza treść dokumentów, klas, metod, diffów i logów zamiast je kopiować;
- kopiuje tylko krótki fragment konieczny do rozstrzygnięcia claimu, nigdy cały
  plik lub pełny dokument;
- nie zbiera issue, komentarzy, pełnych sekretów, wartości env, tokenów,
  credentiali, pełnych logów ani niepowiązanych danych osobowych;
- nie raportuje wartości sekretów nawet wtedy, gdy lokalny odczyt jest dozwolony;
- nie rozszerza wyszukiwania na cały repozytorium po znalezieniu wystarczających
  dowodów, chyba że kryterium wymaga kompletnej listy.

Każdy odczyt musi odpowiadać jednemu z kryteriów albo uzasadnieniu ryzyka.
Odczyty bez takiego powiązania są pomijane.

## Raport scouta

Raport ma stałą, domenowo neutralną kopertę i dynamiczną treść wynikającą z
briefu oraz kryteriów akceptacji. Scout zwraca zwięzłe ustalenia wystarczające do pokrycia kryteriów:

```json
{
  "version": 1,
  "status": "COMPLETE | INCOMPLETE | BLOCKED",
  "mode": "targeted | cross-layer",
  "findings": [
    {
      "criterion_id": "opcjonalny identyfikator kryterium z handoffu",
      "claim": "jedno konkretne twierdzenie",
      "claim_type": "observed | structural | inferred",
      "confidence": "high | medium | low",
      "anchors": ["literal term present in cited evidence"],
      "evidence": [
        {
          "path": "repo/relative/path",
          "line_start": 1,
          "line_end": 2,
          "locator": "opcjonalny symbol lub sekcja",
          "relation": "opcjonalna relacja, np. defines/uses/tests"
        }
      ]
    }
  ],
  "coverage": [
    {
      "criterion_id": "C1",
      "status": "covered | not_applicable | blocked",
      "evidence": [
        {
          "path": "repo/relative/path",
          "line_start": 1,
          "line_end": 2,
          "locator": "opcjonalny symbol lub sekcja",
          "relation": "opcjonalna relacja, np. defines/uses/tests"
        }
      ],
      "reason": "wymagane dla not_applicable/blocked"
    }
  ],
  "risks": ["... lub obiekt claim + evidence"],
  "omitted": ["..."],
  "next_step": "..."
}
```

Opcjonalne `read_coverage` opisuje read-set przekazywany rodzicowi:

```json
{
  "read_coverage": {
    "covered": [
      {"path": "repo/file", "line_start": 1, "line_end": 2, "locator": "Symbol", "relation": "defines", "event": "read", "purpose": "discovery", "source": "scout", "read_mode": "range"}
    ],
    "follow_up": [
      {"path": "repo/other-file", "reason": "konkretny powód punktowego odczytu przez rodzica"}
    ]
  }
}
```

`covered` opisuje rzeczywiste odczyty; `follow_up` może wskazywać ten sam plik
z powodem nazywającym nieodczytany zakres albo nierozstrzygniętą kwestię. Rodzic wykorzystuje
zweryfikowany raport do rozpoznania kodu. Może otworzyć źródło ze względu
na osobisty obowiązek, potrzebę dowodu lub punktowy guard
`read-before-write`, gdy raport nie obejmuje bieżącej wersji lub zakresu patcha,
zmianę snapshotu, lukę w raporcie albo jawne wymaganie użytkownika. Sam status
`dirty`/`untracked` nie unieważnia ważnego odczytu.

`purpose` jest opcjonalną, deklarowaną etykietą celu odczytu. Jeśli pojawia się
którekolwiek pole strukturalnego kontekstu, evidence musi zawierać komplet
`event`, `purpose`, `source` i `read_mode`. Dozwolone wartości `purpose` to
`discovery`, `read-before-write`, `verification`, `snapshot-refresh` oraz
`report-gap`. `source` może wskazywać `main`, `parent`, `scout`, `system` albo
`unknown`, a `read_mode` — `full`, `range` albo `report`. Te pola opisują intencję
workflow; nie są dowodem aktualności treści pliku ani dowodem braku redundancji.

`claim_type`, `confidence` i co najmniej jeden literalny `anchor` są wymagane w każdym findingu. `observed` oznacza
bezpośredni fakt z evidence, `structural` relację lub definicję widoczną w kodzie,
a `inferred` interpretację, która musi jawnie zachować niepewność. Każdy anchor musi występować w zakresie co najmniej jednego cytowanego evidence. `criterion_id`, `locator` i `relation` są opcjonalne w `findings`, ponieważ ich
znaczenie zależy od zadania. `coverage` jest obowiązkową, domenowo neutralną
mapą kompletności kryteriów. Status `covered` wymaga evidence bezpośrednio w
`coverage` albo evidence w findingu z tym samym `criterion_id`, a
`not_applicable` i `blocked` wymagają niepustego `reason`. Nie wolno dodawać pól domenowych do koperty raportu. Dobieraj najmniejszy wystarczający zakres evidence, bez sztywnego limitu linii. Zakres
każdego twierdzenia musi być równy zakresowi dowodów. Uogólnienie dotyczące
zbioru wymaga dowodów obejmujących cały zbiór; w przeciwnym razie elementy
trzeba wymienić osobno albo oznaczyć twierdzenie jako częściowe.

Jeśli `coverage.evidence` nie jest puste, każdy jego element musi mieć ten sam
obiektowy format co `findings.evidence`: `path`, liczbowe `line_start` i
`line_end`, opcjonalnie `locator` oraz `relation`. Skrócone stringi typu
`path:line-line` są niedozwolone. Puste `coverage.evidence` jest dozwolone dla
`covered` wyłącznie wtedy, gdy to samo kryterium ma poprawne evidence w
`findings`, a findings podpierające to kryterium nie ograniczają się do
claimów `inferred`; wymagany jest finding `observed`/`structural` albo jawne
`coverage.evidence`.

Przed statusem `COMPLETE` scout musi wykonać preflight wszystkich ścieżek z
`findings` i `coverage`: skopiować repo-relative path dokładnie z wyniku
narzędzia, potwierdzić istnienie pliku oraz sprawdzić, że zakres linii mieści
się w aktualnym snapshotcie. Nie wolno konstruować ścieżek przez zgadywanie,
skracanie ani zmianę prefiksu. Niepotwierdzony dowód oznacza `INCOMPLETE`, a
nie `COMPLETE`.

Zapis JSON scouta i mechaniczne budowanie raportu po stronie kontrolera definiuje
wyłącznie
`<skills_root>/_shared/references/context-scout-report-protocol.md`. Scout nie
uruchamia helperów ani buildera; odczytową powłokę dopuszcza wyłącznie
kontrakt z `repository-context-scout-playbook.md`. Zapisuje kompletny JSON natywnym narzędziem
`write` albo `apply_patch`, dostępnym w profilu, do pliku
własnej próby i zwraca krótkie potwierdzenie bez treści raportu. Kontroler buduje
i waliduje raport wyłącznie z tego pliku w projekcie konsumenta.

`risks` może zawierać krótkie teksty albo obiekty z `claim` i `evidence`; obiekty
ryzyka podlegają tym samym regułom dowodowym co `findings`. `omitted` pozostaje
listą krótkich tekstów.

Każdy dowód musi zawierać ścieżkę repo-relative bez `...` i bez ścieżki
absolutnej. Agent główny waliduje raport względem `manifest.head` przez:

```text
node <skills_root>/_shared/scripts/context-scout-report.mjs validate <report.json> --head <manifest.head> [--criteria <criteria.json>]
```

Plik `criteria.json` jest obowiązkowy. Walidator sprawdza referencje
`criterion_id` w `findings` i `coverage` oraz wymaga wpisu `covered` albo
`not_applicable` dla każdego kryterium w raporcie `COMPLETE`. Status `blocked`
nie może wystąpić w `COMPLETE`. Opcjonalne `required_evidence` i
`forbid_negative_claims` są egzekwowane deterministycznie, ale nadal nie stanowią
pełnej semantycznej oceny prawdziwości claimów.
Agent główny nie powtarza szerokiego rekonesansu, chyba że raport jest
niekompletny albo sprzeczny z repo.

Schema-valid `INCOMPLETE` albo `BLOCKED` jest zwracany agentowi głównemu jako
raport z jawnymi lukami; `final.reportPath` wskazuje zachowany plik, a `complete`
pozostaje false. Nie oznacza to zgody na zapis gotowego planu: właściciel
`task-plan` nadal wymaga raportu COMPLETE. Niepoprawny format wraca do tego
samego scouta do korekty, bez nowego discovery. Kontroler zachowuje diagnostykę,
a powtarzające się błędy bez postępu kończy wynikiem STOP.
