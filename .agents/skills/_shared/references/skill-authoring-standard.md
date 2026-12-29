# Standard jakości autorskiej skilli i instrukcji

Ten standard opisuje jakość autorską artefaktów instrukcji: skilli,
`.opencode/agents/*.md` oraz dokumentów reguł (`AGENTS.md` i bloków instrukcji
w `README.md`). Jest podstawą oceny w `$skill-review`, a nie drugim zbiorem
reguł wykonywalnych.

## Właściciele reguł MUST

Reguły strukturalno-wykonawcze mają jednego właściciela: `skill-structure-contract.md`.
Testy repozytorium (`tests/skills/**`) sprawdzają reguły strukturalne (frontmatter,
`shared_files`, konfigurację agentów, linki) i zachowanie skryptów, a nie
brzmienie instrukcji. Ten standard:

- nie powtarza notacji ścieżek, priorytetu zasad, semantyki `shared_files`,
  rozwiązywania entrypointów ani żadnej innej reguły strukturalnej;
- nie definiuje nowych progów MUST, limitów liczbowych ani kodów błędów;
- wskazuje właściciela zamiast kopiować jego treść.

Ocena w `$skill-review` jest read-only: standard opisuje oczekiwaną jakość,
a nie procedurę automatycznych poprawek. Zmiana standardu należy do użytkownika
i planu, nie do audytu.

## Wymiary jakości

### 1. Opis i trigger (semantyka)

- `description` jest triggerem wyboru: mówi, jaki rezultat daje artefakt i kiedy
  po niego sięgnąć, a nie jak jest zbudowany od środka.
- Opis nie zawiera polityki wewnętrznej (np. warunków uruchamiania QA) ani
  duplikacji tabeli routingu.
- Semantykę opisu ocenia się jakościowo: czy da się wybrać skill po intencji,
  bez otwierania treści. Test sprawdza tylko obecność opisu i limit długości.

### 2. Progressive disclosure

- Korzeń `SKILL.md` jest routerem: cel, workflow, twarde bramki i tabela
  routingu referencji. Szczegóły żyją w plikach referencyjnych ładowanych
  warunkowo, zgodnie z aktywnym krokiem. Projektuj warunki tak, aby można
  je było ocenić przed pobraniem referencji zgodnie z
  [regułą pełnego odczytu](./runtime-core.md#pełny-odczyt-przed-działaniem).
- Tabela routingu wiąże warunek użycia z plikiem; brak warunku oznacza, że plik
  jest zbędny albo korzeń go nie potrzebuje.
- Przeniesienie treści nie może osłabić bramki bezpieczeństwa.

Reguły wydzielania do referencji:

- Najpierw treść spełnia wymiar 9; dopiero korzeń, który mimo to wykracza poza
  rolę routera, oddaje treść do referencji.
- O wydzieleniu decyduje rola treści, nie liczba słów ani linii. Wydziela się
  blok stosowany tylko w warunku obserwowalnym w wejściu albo aktywnym kroku.
- W korzeniu zostają cel, twarde reguły, workflow, bramki obowiązujące w każdym
  przebiegu i tabela routingu. Z bloku mieszanego wydziela się tylko część
  warunkową.
- Wiersz routingu nazywa warunek rozpoznawalny bez otwierania pliku.
- Referencja zaczyna się od zdania, kiedy jest ładowana, i nie wymaga kolejnej
  referencji do zrozumienia.
- W miejscu bloku korzeń zostawia jedno zdanie odsyłające; odwołania
  i `shared_files` wskazują nowy plik.
- Treść przenosi się bez zmian merytorycznych i po przeniesieniu ma jedno
  miejsce.

### 3. Przenośność modeli

- Artefakt opisuje role i wymagania, a nie konkretne modele, warianty ani
  reasoningi. Pary runtime pochodzą z konfiguracji projektu.
- Nazwy modeli w tekście normatywnym to zapach: jeśli występują, wskazują na
  przypięcie do jednego środowiska.

### 4. Granice decyzyjne i definicja ukończenia

- Skill jest właścicielem procedury, a agent jej wykonawcą. Procedura działa
  bez dedykowanego subagenta; opcjonalny adapter nie przechowuje jej unikalnych
  kroków ani bramek. Wyjątki wymagające delegacji i izolacji, takie jak
  repository-context, zachowują kontrakt swojego kanonicznego właściciela.
- Artefakt mówi, kiedy działa samodzielnie, kiedy pyta, a kiedy przekazuje
  sterowanie innemu workflow.
- Warunek zakończenia jest obserwowalny: lista statusów, dowodów albo kryteriów,
  nie ogólne „dopóki nie będzie dobrze”.
- Brak granic („działaj zawsze i pytaj o wszystko”) jest równie wadliwy jak
  nadmiar bramek blokujących rutynową pracę.

### 5. Spójność i sprzeczności

- Jedna reguła ma jedno kanoniczne miejsce; pozostałe dokumenty odsyłają do
  właściciela zamiast kopiować treść.
- Powielony blok to dług: przy dotknięciu obszaru scala się go do właściciela.
- Sprzeczność między korzeniem a referencją rozstrzyga się na korzyść
  właściciela reguły, nie lokalnej interpretacji.

### 6. Evidence i kontrakty testowe

- Każde twierdzenie o zachowaniu helpera ma pokrycie w jego kodzie albo teście;
  deklaracje bez pokrycia są findingiem.
- Artefakt nie obiecuje zachowania, którego nic nie egzekwuje.
- Luka evidence jest raportowana jawnie, nigdy maskowana.

### 7. Język

- Opisy skilli są polskie i spójne z warstwą, w której żyje artefakt.
- Jeden artefakt nie miesza języków bez powodu; mieszanie języka w obrębie
  jednej sekcji utrudnia wybór i utrzymanie.

### 8. Ekonomia kontekstu

- Rozmiar korzenia jest proporcjonalny do roli routera; monolit wypiera
  progressive disclosure.
- Nadmiar w korzeniu rozwiązuje się według reguł wydzielania z wymiaru 2;
  bloki używane przez kilka skilli żyją w `_shared`.
- Koszt utrzymania mierzy się liczbą miejsc wymagających edycji przy jednej
  zmianie reguły.

### 9. Jakość treści

Wymiar obowiązuje każdy artefakt objęty standardem.

Przy ocenie, czy instrukcja przekazuje kontekst potrzebny odbiorcy, stosuj
[zasady komunikacji z rdzenia](./runtime-core.md#zrozumiała-komunikacja-z-użytkownikiem).

- Bez powtórzeń: ta sama reguła, definicja albo lista nie występuje w dwóch
  miejscach artefaktu, także wyrażona innymi słowami. Jedno kanoniczne miejsce
  między dokumentami opisuje wymiar 5.
- Bez błędów: ścieżki, komendy, nazwy sekcji, symbole i odwołania są poprawne.
  Pokrycie twierdzeń o zachowaniu opisuje wymiar 6.
- Bez szumu: każdy fragment ma rozpoznawalną funkcję — przekazuje wymaganie,
  wyjaśnia jego sens, dostarcza potrzebnego kontekstu, pokazuje przykład albo
  pomaga uniknąć błędnej interpretacji. Usuwaj treść bez takiej funkcji, nie
  objaśnienia potrzebne do zrozumienia instrukcji. Nie uznawaj znajomości
  ogólnego tematu przez model za dowód, że zna on intencję konkretnej reguły.
- Bez niejasności: zdanie ma jedną interpretację, warunek jest obserwowalny,
  wynik albo status jest nazwany, termin ma jedno znaczenie w całym artefakcie,
  a sformułowania typu „gdzie zasadne” albo „w razie potrzeby” mają kryterium.

Długość nie jest osobnym kryterium jakości: treść spełniająca ten wymiar nie
jest skracana do limitu, a nadmiar w korzeniu rozwiązuje wydzielenie do
referencji.

### 10. Kontrakt konfiguracji konsumenta

W nowym formacie każdy skill dostarcza obok `SKILL.md` deklarację `consumer.json`. Poniższy przykład opisuje skill bez własnego pliku. Operacja `run` potrzebuje wspólnego klucza `paths.cache`, a skill wymaga instalacji `context-refresh`.

```json
{
    "version": 1,
    "ownConfig": "none",
    "shared": {"run": ["paths.cache"]},
    "dependencies": {"required": ["context-refresh"]}
}
```

- Pominięte wymagania wspólne i zależności są puste. Dla zależności warunkowej podaj np. `"conditional": {"run": ["qa-run"]}` w `dependencies`. Wskaż walidator właściciela, który oceni warunek dla tej operacji.
- Własne pliki opisz w `files`. Użyj nazwy `<skill-name>.json` lub `<skill-name>.<domain>.json`, szablonu `templates/<skill-name>.dist.json` i opcjonalnego schematu `schemas/<skill-name>.schema.json`. Zachowaj domenę w nazwach zasobów. Nazwa pliku lokalnego wynika z nazwy projektowej.
- Podaj walidator i wymagania według operacji. Ustaw `ownConfig` na `required`, gdy choć jedna operacja wymaga pliku, albo `optional`, gdy wszystkie użycia są opcjonalne.
- Przy wspólnych ustawieniach dołącz przez `shared_files` deklarację `_shared/consumer.json`, jej zasoby, moduł odczytu i ich zależności. Wspólny właściciel określa wartości domyślne i walidację dla obu warstw.

Zobacz [przykład autora](../../../../docs/DEVELOPMENT.md#declaring-consumer-requirements) i [uzasadnienie podziału odpowiedzialności](../../../../docs/decisions/skill-configuration.md).

Dalsze kryteria dotyczą skilli, które wymagają w projekcie konsumenta pliku konfiguracyjnego, oraz dostarczanych z nimi szablonów, przykładów i instrukcji migracji. Oceniają kontrakt widziany przez autora konfiguracji. Poprawność kodu walidatora i silnika pozostaje w `$code-review`.

- Minimalny manifest działa: dokumentacja pokazuje najmniejszą poprawną konfigurację podstawowego użycia, a polecenie inicjalizacji albo szablon tworzy właśnie ją.
- Pole wymagane ma konsumenta w działaniu skilla. Pole potrzebne wyłącznie kontroli konfiguracji jest opcjonalne. Pole bez efektu schemat odrzuca albo dokumentacja nazywa jego zakres, np. „tylko DEV” lub „pole przestarzałe”.
- Wartości domyślne mają jedno źródło. Dokumentacja je nazywa, a szablony, przykłady i instrukcje migracji ich nie powtarzają. Pole równe domyślnemu zostaje tylko z podanym powodem, np. zgodnością z istniejącymi zasobami.
- Ten sam blok powtórzony w kilku wpisach albo wartość wyprowadzalna z innego pola to koszt utrzymania w rozumieniu wymiaru 8. Kontrakt daje sposób jej uniknięcia albo raport zgłasza ją jako dług.
- Ograniczenia obiecane w dokumentacji schematu, np. zakresy wartości, wymagane polecenia i zależności między polami, egzekwuje walidator albo kontrola konfiguracji. Brak egzekwowania ocenia się według wymiaru 6.
- Instrukcja migracji projektu konsumenta podaje sprawdzalny punkt odniesienia: commit albo polecenie odtwarzające stan wyjściowy. Jej konfiguracja przechodzi walidator bieżącej wersji skilla, a wskazane pliki, usługi i gałęzie istnieją w repozytorium docelowym albo instrukcja każe je utworzyć. Zalecane obejście jest wykonalne w modelu działania silnika.

## Agent instructions (`.opencode/agents/*.md`)

Dotyczy plików `.opencode/agents/*.md`; runtime, uprawnienia i wybór modelu
pozostają poza oceną.

- Opis agenta jest triggerem delegacji: mówi, jakie zadanie agent przyjmuje,
  jakie odrzuca i co zwraca.
- Frontmatter nie przypina `model`, `variant` ani `thinking`; konfiguracja
  runtime żyje w `opencode.jsonc`.
- Body zawiera kontrakt delegacji (co agent dostaje) i format zwrotu (status i
  pola wyniku), spójny z delegującym skillem.
- Relacje są kompletne: adapter wskazuje właściciela procedury — skill albo
  wspólny kontrakt. Plik agenta ma wpis w `opencode.jsonc`. Jeśli workflow wymaga delegacji, wskazuje również rolę wykonawcy;
  opcjonalny adapter nie wymaga obowiązkowego kierowania do niego pracy.
  Osierocony plik, wpis konfiguracji albo brak właściciela procedury to finding.
- Długość i język opisu agenta są metryką monitorowaną, bez twardego progu
  długości.

## Rules documents (`AGENTS.md` i bloki instrukcji w `README.md`)

Dotyczy `AGENTS.md` oraz bloków instrukcji dla konsumentów w `README.md`;
dokumentacja domenowa (np. `docs/**`) pozostaje w `$docs-sync`.

- Aktualność: dokument nie zawiera zdań nieprawdziwych dla bieżącego stanu repo
  ani historii, która przestała obowiązywać.
- Brak duplikatów: kluczowe bloki instrukcji występują raz.
- Sprawdź odwołania względem pól `documentation` po lokalnych nadpisaniach.
- Przenośność: reguły runtime konsumentów żyją w `.agents/skills/**`, a
  `AGENTS.md` trzyma wyłącznie wskazania lokalne dla danego repo.
- Jasność entrypointu: procedura startu, warunkowy refresh kontekstu i rola
  agenta głównego są jednoznaczne.
- `rules-sync` pozostaje właścicielem synchronizacji i edycji tych plików;
  `skill-review` wyłącznie je ocenia.

## Powiązania

- Reguły strukturalne MUST: `skill-structure-contract.md`.
- Routing nadrzędnego workflow: `skill-routing-policy.md`.
- Kontrakt oceny i format findings: `<skills_root>/skill-review/SKILL.md`.
- Testy reguł strukturalnych: `tests/skills/**` (opisy, `shared_files`,
  konfiguracja agentów).
