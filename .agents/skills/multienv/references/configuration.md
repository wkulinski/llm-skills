# Konfiguracja multienv w projekcie

Domyślnie CLI czyta z kopii zarządzającej `.agents/config/multienv.json` i
`.agents/config/multienv.local.json`. Lokalnie można podać całość lub wybrane
pola, np. `{"git":{"baseRef":"origin/release"}}`. Pozostałe pola sekcji są
dziedziczone. Listy i mapy definicji, np. `ports.bindings`, wymieniaj w całości.
Plik lokalny musi być ignorowany i nieśledzony przez Git. Jawny `--config`
zastępuje obie warstwy jednym plikiem względem katalogu wywołania. Wszystkie deklarowane ścieżki są
względne wobec projektu, bez segmentów `..`. Poszczególne rodzaje konfiguracji
poniżej określają, którego checkoutu dotyczą.

Opcja `--adapter-root /repo/.worktree/i7` czyta obie warstwy z tego checkoutu.
Plik lokalny zarządcy nie jest wtedy używany. Prywatne ustawienia potrzebne
w worktree zapisz w jego własnym `multienv.local.json`. CLI ostrzega na stderr,
gdy taki plik ma tylko zarządca, bo aktywacja z worktree może wtedy np. zmienić
porty działającego środowiska. Ścieżkę względną opcji liczymy od katalogu
wywołania, tak jak `--config`. W API `withProjectRuntime` odpowiada jej
`adapterRoot`, liczony od checkoutu wywołującego. Katalog musi być głównym
checkoutem albo korzeniem zarejestrowanego worktree wewnątrz niego. Moduł projektu, jego odcisk i pliki
zasiewania ze źródłem `adapter` korzystają z tego katalogu. Rejestr i historia
pozostają u zarządcy. Brak obu warstw lub błąd deklaracji zatrzymuje operację.
Wybierz jedno źródło. Jawne `--config` lub `configJson` pozostawia podstawę
ścieżek modułu i zasiewania w checkoucie zarządzającym.

`init-config` tworzy nowy plik przed odczytem konfiguracji. Bez wskazania celu
samodzielne CLI używa katalogu zarządcy. Opcja `--config` wskazuje cel,
a `--namespace` ustala przestrzeń nazw. Istniejący plik pozostaje bez zmian.
`init-config` odrzuca `--adapter-root`, także przy jawnym celu.

## Wejście adaptera

Konsument wybiera fizyczny katalog instalacji i przed importem potwierdza,
że `multienv/scripts/adapter.mjs` jest w nim zwykłym plikiem bez dowiązań.
Import korzysta tylko z modułów wbudowanych Node.js. Wymagaj
`adapterVersion === 1` oraz funkcji `ready`. Po wywołaniu `await ready()`
sprawdź używane funkcje wyniku. Nie próbuj starszego wejścia po odmowie.

```js
const {runCli} = await adapter.ready();
process.exitCode = await runCli(process.argv.slice(2), {
    launcherName: "bin/env",
    adapterRoot: projectRoot,
    prepare: prepareProject,
});
```

Parser wywołuje opcjonalne `prepare` po ustaleniu katalogów i przed odczytem
deklaracji. Przekazuje `callerRoot`, `managementRoot`, `adapterRoot`, `useCaller`,
`compose`, `preview`, `template` i `tools`. Compose i polecenia narzędzi
domyślnie wybierają checkout wywołujący. Jawny wybór ma pierwszeństwo.
Launcher podający domyślny adapter wymaga celu `--config` dla `init-config`.

Pola wynikają z samego polecenia, przed odczytem konfiguracji:

- `template` ma wartość `true` dla `template build`, `up`, `test-start`
  i `reset-db`. Nie obejmuje `compose --env test`, które może uruchomić TEST
  i zbudować szablon. Launcher przygotowuje wtedy dane szablonu na podstawie
  `compose` i `preview`.
- `tools` wymienia programy `codebase-memory-mcp` i `serena`, których polecenie
  może użyć, także gdy projekt nie włącza tych integracji. Nie zawiera
  Phpactora, choć `check-config` i `agent-tool phpactor` go uruchamiają.

Biblioteka sprawdza położenie swoich zależności przed załadowaniem,
również przy indeksowaniu i uruchamianiu Phpactora. Konsument przed
bezpośrednim wykonaniem sprawdza ścieżki zwrócone jako `envLoader` i
`phpactor`. Funkcje kwalifikacji są dostępne w `installers`. Przed budową,
zatrzymaniem obserwatora lub innym skutkiem poprzedzającym zapis użyj
`await ready({dependencyWrite: true})`. Silnik czyta ponownie zwykły,
niepusty skrypt we własnej instalacji przed operacją i przekazuje sprawdzoną
treść do zapisu. Nadal obowiązują kontrole stosu, generacji i montowań.
Kontrola nie pobiera plików i nie wymaga dokumentacji.

## Minimalny manifest

```json
{
  "version": 2,
  "namespace": "example",
  "git": {"baseRef": "origin/main"}
}
```

`init-config` tworzy ten plik do pracy z worktree. Ustaw nazwę projektu
i zdalną gałąź bazową. Domyślna gałąź issue to `issue/{issue}-{slug}`,
a katalog to `.worktree/i{issue}`. Pominięte funkcje są wyłączone.
Na Linuksie podstawowe polecenia korzystają z Node.js 22+, Git, `flock` i `gh`.

```bash
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" init-config --namespace example
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" check-config
```

`init-config` zachowuje istniejący plik. `check-config` waliduje JSON, importuje
zaufany moduł `hooks.module` z wybranego adaptera, domyślnie z checkoutu
zarządzającego, i sprawdza eksporty
wskazane przez kroki oraz ich dowody. Import wykonuje kod na najwyższym
poziomie modułu. Operacje projektu umieść w ciałach eksportowanych funkcji.
Następnie CLI sprawdza narzędzia aktywnych funkcji i sesję GitHub. Przy DEV,
TEST, szablonach lub edge sprawdza też Docker z Compose. Dla aktywnych stosów
renderuje warianty lokalne i skonfigurowane warianty CI z zadeklarowanymi
profilami oraz sprawdza model
edge, jeśli go włączono. Przygotuj wejściowe pliki Compose przed kontrolą.
Renderowanie korzysta z tymczasowych plików env i nie uruchamia usług.
Każdy zadeklarowany plik env musi istnieć albo wynikać z szablonu
`workspace.environmentFiles`. Walidator sprawdza prywatne wolumeny w obie strony.

## Statyczny kontrakt wersji 2

Wersja 2 opisuje wybory projektu. `validateConfiguration` i
`normalizeConfiguration` sprawdzają je synchronicznie, bez Dockera, importu
modułu projektu i wykonania operacji aplikacji. `loadProjectConfiguration`
odczytuje zaufane deklaracje `commandPresets`, `lifecycle` i `environmentFiles` z modułu adaptera; sprawdza
strukturę przed importem i nie wywołuje hooków wykonawczych. Moduł nie powinien
wykonywać operacji aplikacji podczas importu.

Do wykonania deklaracji adaptera używaj loadera. Czysty normalizator może
przyjąć jawne eksporty w opcji `{projectHooks}`; bez nich nie importuje modułu.
Silnik odmawia wykonania v2, jeżeli adapter zawiera niezaładowane deklaracje.

```json
{
  "version": 2,
  "namespace": "example",
  "git": {"baseRef": "origin/main"},
  "ports": {
    "base": 30000,
    "issueStep": 10,
    "bindings": {
      "http": {"offset": 0, "kinds": ["dev"]},
      "db": {"offset": 1, "kinds": ["dev"]},
      "testDb": {"offset": 2, "kinds": ["test"]}
    }
  },
  "integrations": ["plans"],
  "stack": {
    "services": {"database": "db", "application": "app", "web": "web"},
    "image": {"tag": "example:{kind}-{hash}", "inputs": ["docker/app"]},
    "kinds": {
      "dev": {"composeFiles": {"local": ["compose.dev.yaml"], "worktree": ["compose.issue.yaml"]}},
      "test": {"composeFiles": {"local": ["compose.test.yaml"]}}
    }
  },
  "workspace": {"links": ["docs/drafts"]}
}
```

To przykład danych statycznych. Efektywny model Compose jest odczytywany
dopiero dla operacji wymagającej stosu. Kompletny uruchamialny wariant v2
znajduje się w `examples/project/.agents/config/multienv-v2.json` wraz z
adapterem, zatwierdzonymi oczekiwaniami bazy i plikami Compose.
Minimalny manifest bez stosu obsługuje `prepare` i `resolve` bez Dockera.

| Wybór projektu | Wyliczenie i nadpisania |
| --- | --- |
| `ports.bindings.<nazwa>` | `offset` oraz niepusta lista różnych `kinds`: `dev`, `test`. Biblioteka wyprowadza mapę przesunięć i listy portów dla rodzajów. Port to `base + issue * issueStep + offset`. |
| `maxIssue` | Domyślnie `floor((65535 - base - największy offset) / issueStep)`. Jawny limit może być niższy. Bez portów obowiązuje dodatni zakres bezpiecznych liczb całkowitych. Pełna mapa musi mieścić issue 1, a porty różnych nazw i issue nie mogą kolidować. |
| `stack.kinds.dev`, `.test`, `templates`, `edge` | Obecność sekcji włącza funkcję; `enabled: false` ją wyłącza. Pominięta sekcja pozostaje wyłączona. |
| `integrations` | Wyłącznie ta lista włącza `cmm`, `serena`, `phpactor`, `plans`. Nieznane nazwy i powtórzenia są błędem. |
| `stack.services` | Wspólne role usług. `stack.kinds.<kind>.services` nadpisuje pojedyncze role. Aktywny stos wymaga `database` i `application`; DEV wymaga też `web`. |
| `stack.image` | Wspólny `tag`, `inputs` i nazwa zmiennej `environment` (domyślnie `APP_IMAGE`). Rodzaj może nadpisać te pola w swoim `image`. Każdy aktywny stos wymaga tagu wspólnego lub własnego. |
| `stack.kinds.<kind>` | Własne `composeFiles` (`local`, opcjonalne `worktree`, `ci`, `edge`), `environmentFiles`, `profiles`, `readiness` i nazwane `variants` (`composeFiles`, opcjonalne `profiles`). Statyczna walidacja nie czyta tych plików. |
| `names` | Zachowuje jawne nadpisania konwencji nazw. Przy wiązaniu `http` adresy domyślne to `http://localhost:{port.http}` i `https://{nodeName}:{port.http}`. Aktywny stos bez `http` wymaga jawnego adresu. DEV dziedziczy lokalny adres jako `readiness`, chyba że ma własny. |
| `workspace.links[]` | Ścieżka tekstowa oznacza identyczne `source` i `target`. Nadal można podać jawny obiekt tych dwóch pól. |
| `workspace.generatedDirectories` | Wyłącznie własne wyniki projektu. Katalog `vendor` i wyniki Yarn są dodawane przez wybrane standardowe instalatory, a `var/agent` należy już do silnika. `.gitignore` nie daje prawa pominięcia pozostałych danych. |
| `database.expectedEnvironmentFiles` | Plik zatwierdzony w Git dla `dev` i `test`. `fields` mapuje `host`, `port`, `role`, `database` na nazwy zmiennych; `passwordEnvironment` wskazuje odrębne źródło hasła usługi aplikacji. `templatePasswordEnvironment` wskazuje osobne hasło szablonu. |
| `database.kinds.<kind>.volumeKey`, `.mountPath` | Jawne rozstrzygnięcie niejednoznacznego montowania. Biblioteka szuka jednego zapisywalnego wolumenu danych PostgreSQL według `PGDATA` lub domyślnego korzenia `/var/lib/postgresql`. Jawny wybór musi odpowiadać najgłębszemu montowaniu obsługującemu `PGDATA`. Montowanie zewnętrzne lub przesłonięcie części danych blokuje operację. |
| `migrationDirectories` | Jedna lista katalogów, z `*` dla segmentów, służy wykrywaniu zmian plików i wyborowi historycznych drzew Git. |
| `templates.seedInputs` | Uporządkowane `common`, następnie dodatki `dev`/`test`. Element to ścieżka lub `{path, optional: true}`. Nieobecny opcjonalny seed jest pomijany. |
| `templates.kinds.<kind>` | Przy włączonych szablonach każdy aktywny stos wymaga konfiguracji rodzaju. `imageComposeFile` wskazuje historyczne źródło obrazu, domyślnie pierwszy plik CI rodzaju; jedno z tych źródeł jest wymagane. Wymagane są też rola usługi bazy, `database.expectedEnvironmentFiles.<kind>` i `database.templatePasswordEnvironment`. `seedComposeFile` opisuje aplikacyjne zasiewanie. Obraz i drzewa zawsze pochodzą z żądanego commita. |
| `edge` | Włączona funkcja wymaga ścieżki `edge.composeFile`. Z wybranego osobnego modelu biblioteka wyprowadza projekt, usługę z montowaniem katalogu konfiguracji, wolumen stanu i sieć. Z modelu DEV wyprowadza alias WWW i port celu. Wiele dopasowań wymaga jawnego `service`, `stateVolume`, `network`, `webAlias` lub `webPort`. |

W `templates.kinds.<kind>.seedComposeFile` wybierasz źródło dodatkowych
usług Compose dla `templateSeed`. Wybór jest osobny dla DEV i TEST.

- Bez pola silnik używa wyłącznie generowanego modelu bazy.
- Tekst `"templates/seed.yaml"` wskazuje plik względem korzenia historycznego
  drzewa Git wybranego do budowy. Tak samo działa konfiguracja v1.
- Obiekt `{"source":"adapter","path":"templates/seed.yaml"}` w v2 wskazuje plik
  względem wybranego adaptera, domyślnie zarządcy, tak jak `hooks.module`. Opcja `--config`
  nie zmienia tej podstawy. Silnik przed wyborem publikacji odczytuje zwykły
  plik bez dowiązań w ścieżce. Brak pliku lub niedozwolona ścieżka zatrzymuje
  operację. Podczas budowy wszystkie wywołania Compose korzystają z tych samych
  bajtów zapisanych w prywatnym pliku próby.

Dla obiektu `source: "adapter"` silnik włącza do `seedHash` znacznik
`adapter-compose-v1` i SHA-256 dokładnych bajtów pliku. DEV i TEST liczy osobno.
Zmiana nawet komentarza lub końca linii wyklucza zarówno ponowne użycie
starego szablonu, jak i budowę przyrostową na jego podstawie. Dotyczy to też
publikacji bez skrótu adaptera. Identyczna treść przy tych samych wejściach
pozwala współdzielić szablon między checkoutami. Lokalna ścieżka, numer issue,
sekrety środowiska i pełny SHA commita nie wchodzą do klucza. Plik powinien
odwoływać się do sekretów przez zmienne środowiskowe.

Edycja pliku w trakcie budowy obowiązuje od następnego wywołania. Po przerwaniu
próby zachowaj pierwotne bajty i commit. Budowa z innym kluczem nie posprząta
tej próby. Aby ją odzyskać, odtwórz pierwotną treść oraz pozostałe wejścia
i ponów `template build` dla tej samej podstawy Git. Silnik pod blokadą
pierwotnego klucza sprawdza własność, generację i aktywność zasobów. Przy
niepewnej tożsamości pozostaw zasoby do wyjaśnienia. Metadane publikacji
i prób pozostają w wersji 1.

W każdym wariancie obraz PostgreSQL, kod, migracje i dane pochodzą z wybranego
commita. Względne montowania, np. `./seeds:/data:ro`, Compose rozwiązuje
w historycznym katalogu roboczym ustawionym przez `--project-directory`.
Model zasiewania nie może publikować portów ani dodawać obcych sieci lub
lokalnych wolumenów.

Model Compose określa wykaz prywatnych wolumenów, sieci i fizyczne nazwy cache.
Przy ponownej aktywacji DEV i TEST silnik przygotowuje nowo zadeklarowane
prywatne wolumeny przed startem usług, również gdy PostgreSQL już działa.
Zmiana listy tych wolumenów unieważnia poprzednią gotowość TEST. Kolejne
`test-start <issue> --if-needed` sprawdzi konfigurację i zapisze generacje nowych
wolumenów. Istniejący wolumen bez potwierdzonej własności nadal blokuje start.
Dotyczy to również aktywacji TEST przez `compose --env test --ci -- exec`.
Odcisk konfiguracji TEST obejmuje listę tych wolumenów. Po aktualizacji
silnika, która wprowadziła tę zasadę, środowisko TEST z dodatkowymi prywatnymi
wolumenami jednorazowo traci gotowość. Pierwsze `test-start <issue> --if-needed` albo `compose --env
test` obsługiwane na żądanie ponowi wtedy aktywację, a dane PostgreSQL pozostaną
bez zmian.

Przy pierwszej aktywacji po aktualizacji silnik może rozpoznać starszy wolumen
pomocniczy, dla którego rejestr nie zawiera osobnego wpisu o utworzeniu.
Porównuje tożsamość środowiska, etykiety ze starego pliku Compose i montowania
w istniejących kontenerach. Kontener może być zatrzymany, ale musi nadal
wskazywać ten wolumen we właściwym miejscu. Te same zasady obowiązują przy
jawnym starcie i przy pierwszym `exec` w TEST, również w CI.

**Granica ochrony przed podmianą.** Jeśli przed pierwszą kontrolą Compose
odtworzył zarówno kontener, jak i wolumen z tymi samymi etykietami, silnik
uzna tę parę za bieżący stan starszego środowiska. Nie może wtedy potwierdzić
ciągłości danych sprzed odtworzenia. Podczas importu porównuje dwa odczyty
wolumenu, w tym czas utworzenia i etykiety. Po zapisaniu generacji w rejestrze
każde kolejne użycie wymaga zgodności z tym zapisem.

Polecenie `compose` uruchamiające usługi (np. `up`, `run`, `start`) nie tworzy
prywatnych wolumenów. Jeśli zadeklarowany wolumen nie istnieje, polecenie kończy
się błędem przed uruchomieniem Compose. Uruchom wtedy `up <issue>` dla DEV albo
`test-start <issue>` dla TEST. Wyjątkiem są polecenia TEST obsługiwane na
żądanie, czyli `exec` i start usług poza `create` i `unpause`. Najpierw
uruchamiają one `test-start <issue> --if-needed`, który przygotowuje wolumeny.

Silnik tworzy prywatne wolumeny ze sterownikiem `local` bez dodatkowych opcji.
Możesz pominąć `driver` albo podać `driver: local`. Inny sterownik lub niepuste
`driver_opts` powodują błąd podczas `check-config` i aktywacji. Ograniczenie
nie dotyczy wolumenów `external`.

Prywatne sieci używają nazw `<projekt>_<klucz>` i otrzymują etykiety własności
środowiska; sieć `default` musi być prywatna. Dodatkowe prywatne sieci są
sprawdzane tak samo jak `default`, a sieci `external` pozostają bez zmian.
Sam model nie stanowi dowodu własności: każda operacja nadal potwierdza instalację,
issue, próbę, generację i faktyczne montowanie. Zasoby `external` są zachowywane;
ich odkrycie nie pozwala ich adoptować ani usuwać. Oczekiwania połączenia
pochodzą z Git, a nie z działającej aplikacji ani zmienionego lokalnego env.
Przed uruchomieniem bazy porównywany jest model aplikacji, a następnie
uwierzytelniona sesja TCP potwierdza bazę, rolę, adres i port.

Podczas aktywacji v2 rejestr zapisuje minimalny wykaz prywatnych zasobów
oraz montowania PostgreSQL, powiązany z tożsamością środowiska. Nie zawiera on
haseł ani pełnego modelu aplikacji. Po utracie katalogu worktree `destroy`
i `gc --apply` korzystają z tego wykazu oraz bieżącej inspekcji i dowodów
generacji. Bez zapisanego wykazu starszego środowiska v2 trzeba przywrócić
worktree; same nazwy i etykieta issue nie uprawniają do usunięcia zasobów.

### Adapter v2: kolejność i pliki środowiska

Eksport `lifecycle` mapuje operacje na uporządkowane tablice. Wpis jest nazwą
istniejącej komendy albo funkcją o nazwanym eksporcie adaptera. Obiekt
`{id, run, when: "cold"}` pozwala zachować identyfikator etapu i warunek.
Operacja z `lifecycle` zastępuje kolejność jej deklarowanych komend; nieznane
operacje, brakujące komendy, anonimowe funkcje i sprzeczne identyfikatory są błędem.

```js
export async function migrate({kind, compose}) {
    await compose(["exec", "-T", "app", "php", "bin/console", "migrate", `--env=${kind}`]);
}
export async function fixtures({compose}) {
    await compose(["exec", "-T", "app", "php", "bin/console", "fixtures"]);
}
export const lifecycle = {
    testDependencies: ["composer", "yarn", migrate, {id: "fixtures-test", run: fixtures, when: "cold"}],
};
export function environmentFiles(values) {
    return {"generated.env": {PORT: values["port.http"], COOKIE: `session_${values.alias}`}};
}
```

`environmentFiles` zwraca synchronicznie mapę ścieżka → pary klucz/wartość;
nie wykonuje operacji. Wartości są tekstem, liczbą albo booleanem, bez NUL
i nowych linii. Dostępne są te same wyliczone `variables` co w hookach oraz
`title`, `edgeEnabled` i `runtimeMode`. Writer scala zadeklarowane klucze z
lokalnymi wpisami, zachowuje pozostałe linie i zapisuje atomowo. `check-config`
renderuje ten sam wynik do plików tymczasowych, bez zapisu w źródłowym env.

Hook ma też strzeżone `await volumeAt(service, target)`: wynik to fizyczna
nazwa jednego zapisywalnego wolumenu z wybranego modelu. Podczas zasiewania
odczytywany jest model stosu szablonu. Adapter zachowuje własne polecenia,
obrazy, katalogi, użytkownika i prawa cache. Nie powtarza nazwy wolumenu.

Przed utworzeniem cache lub zmianą praw użyj
`await volumeAt(service, target, {externalCache: true})`. Ten tryb wymaga
zewnętrznego montowania i odrzuca aliasy danych prywatnych, bazy i szablonu.
Zwykły Compose wyklucza hasło szablonu także dla edge. Wpisz wszystkie
pliki usług `env_file` do `environmentFiles`, także dla nazwanych wariantów.
`check-config` sprawdza te deklaracje również dla wariantów. Jawny `--env-file` zastępuje
pierwszy plik interpolacji, ale kontrola hasła nadal obejmuje pliki usług.
Dodatkowe montowania `run` należy deklarować w modelu Compose.

Po lokalnym starcie wybór CI korzysta z tymczasowych etykiet usług.
Polecenie `exec` porównuje montowania wolumenów Dockera z jednym modelem.
Ta kontrola nie obejmuje katalogów hosta montowanych przez `bind`.
W TEST bez dziennika kroków standardowy Composer zachowuje ocenę na
podstawie autoloadera i działających usług sprzed naprawy zależności.

Kopia szablonu pomija kroki `cold` nawet po zmianie migracji.
Dla starszego wolumenu silnik przed wykonaniem kroku potwierdza własność,
nazwę i czas utworzenia. Uszkodzona mapa kroków zatrzymuje odzyskiwanie bazy.
Zimne kroki aplikacji są zapisywane dla generacji bazy przed ich rozpoczęciem
i po sukcesie. Mapa `initializationSteps` jest opcjonalna. Gdy jej nie ma,
silnik dla bazy bez szablonu uwzględnia zmianę migracji dla DEV
i `prepareDatabase`, a dla TEST również dostępność gotowych zależności,
działających usług i poprzedni status inicjalizacji. Sam brak mapy nie blokuje
startu ani nie potwierdza wykonania któregokolwiek kroku. Silnik nie odtwarza
historii poleceń ze starego statusu `ready` i nie wymaga osobnej konwersji.
Mapę uzupełnia dopiero przy rzeczywistym wykonywaniu wybranych kroków,
pod istniejącą blokadą i dla tej samej generacji. Bez wykonania pozostaje nieobecna.
Potwierdzony sukces pozwala pominąć powtórzenie. Znane przerwanie w kroku wymaga
rozstrzygnięcia: nie uruchamia się automatycznie ponownie polecenia, które mogło
już zmienić dane. Nowe puste bazy otrzymują mapę od początku; starsza baza bez
mapy zachowuje dotychczasowe gwarancje do czasu zapisania faktycznych wykonań.

Nazwy domyślne to `i{issue}`, `<namespace>-{alias}`,
`{projectBase}-{kind}` i `<namespace>-tpl-{kind}-{key}`. Sekcja `templates`
domyślnie używa projektu `<namespace>-tpl-{key}` i obrazu aplikacji
`<namespace>-tpl-app:{commit}-{kind}`. Jawne wartości mają pierwszeństwo.
Nieznane pola i niebezpieczne ścieżki są odrzucane przed odczytem adaptera.

Nazwa launchera pochodzi z wywołania, np. `--launcher-name bin/env`;
API loadera i normalizatora przyjmują opcję `{launcherName}`. Domyślna nazwa
v2 to `multienv`. Nie wpisuj `launcherName` ani wyliczonego obiektu `features`
do deklaracji v2.

Wersja 1 zachowuje dotychczasowe znaczenie, wartości domyślne i synchroniczne
API. Pozostałe tabele opisują jej jawną, rozwiniętą deklarację.

## Tożsamość i funkcje wersji 1

| Pole | Znaczenie |
| --- | --- |
| `version` | Wersja formatu, obecnie `1`. |
| `_comment` | Opcjonalny komentarz tekstowy w obiektach konfiguracji. |
| `git.baseRef`, `git.branchPrefix`, `git.branchName` | Zdalna gałąź bazowa `origin/…`, prefiks i wzór gałęzi issue. `branchName` zawiera `{issue}` i `{slug}`. Slug pochodzi z tytułu issue. |
| `worktreesDirectory` | Katalog worktree i wspólnego stanu w checkoucie zarządzającym. |
| `namespace`, `marker`, `labelPrefix`, `attemptEnvironment` | Przestrzeń nazw projektu, katalog znacznika ukończenia na wolumenie, prefiks etykiet Docker zakończony kropką i zmienna identyfikująca próbę szablonu. |
| `maxIssue` | Opcjonalna górna granica numeru issue. Domyślnie dopuszcza dodatnie bezpieczne liczby całkowite JavaScript. Jawny limit musi mieścić wszystkie zadeklarowane porty w zakresie 1–65535. Każdy port jest też sprawdzany podczas obliczania. |
| `names.envAlias`, `names.projectBase`, `names.projectName` | Wzór nazwy worktree z `{issue}`. Baza projektu z `{issue}` lub `{alias}`. Nazwa Compose z `{kind}` oraz identyfikatorem issue, np. `{projectBase}-{kind}`. |
| `names.templateVolumeName` | Wzór wolumenu publikacji, zawiera `{kind}` i `{key}`. |
| `names.localAddress`, `names.tailnetAddress` | URI środowiska. Adres lokalny jest wymagany dla DEV lub TEST, a tailnet dla edge. Dostępne są `{issue}`, `{alias}`, `{port.<nazwa>}`. Adres tailnet wymaga także `{nodeName}`. |
| `ports.base`, `ports.issueStep`, `ports.offsets` | Port oblicza się jako `base + issue * issueStep + offsets[nazwa]`. |
| `ports.dev`, `ports.test` | Nazwy portów sprawdzanych przed aktywacją rodzaju. |
| `features.dev`, `features.test`, `features.templates`, `features.edge` | Dostępność aktywacji DEV/TEST, katalogu szablonów i usług edge. |
| `features.cmm`, `features.serena`, `features.phpactor`, `features.plans` | Dostępność prywatnych narzędzi i rozwiązywania planów issue. |
| `features.github` | Tolerowane pole wcześniejszych deklaracji. GitHub jest częścią publicznego przepływu niezależnie od tej wartości. |
| `launcherName` | Opcjonalna nazwa polecenia konsumenta podawana we wskazówkach CLI. |

## Stos Compose i workspace

Włącz wybrane środowisko, np. `"features": {"test": true}`. Dla aktywnego
rodzaju podaj `names.localAddress`, formułę i listę portów, lokalne pliki
Compose, role usług, prywatny wolumen, tag obrazu i wiązanie PostgreSQL.
DEV wymaga dodatkowo adresu gotowości HTTP. Osobny model CI jest opcjonalny. Przy samym TEST sekcje DEV można
pominąć. Listy profili, plików środowiska, zasobów współdzielonych, poleceń
i wpisów workspace są domyślnie puste. Pełny manifest obu środowisk zawiera
[przykładowy projekt](../examples/project/README.md).

| Pole | Znaczenie |
| --- | --- |
| `stack.composeFiles[kind].local`, `.ci`, `.edge` | Uporządkowane pliki modelu lokalnego, CI oraz pliki dokładane przy włączonym edge. Ścieżki dotyczą checkoutu stosu. Gdy lista CI jest pusta, wywołanie Compose w trybie CI korzysta z plików lokalnych, a `check-config` sprawdza wspólny model raz. |
| `stack.environmentFiles[kind]`, `stack.unsetEnvironment` | Kolejne pliki środowiska Compose i nazwy zmiennych usuwanych z odziedziczonego środowiska procesu. |
| `stack.profiles[kind]` | Profile aktywne przy kontroli konfiguracji i wywołaniach Compose danego rodzaju, także z hooków. |
| `stack.services[kind].database`, `.application`, `.web` | Usługi pełniące role bazy, aplikacji i serwera WWW. Kilka ról może wskazywać tę samą usługę. Aplikacja i baza muszą współdzielić dokładnie jedną sieć. |
| `stack.volumes[kind]`, `stack.optionalVolumes[kind]` | Wymagane i opcjonalne klucze prywatnych wolumenów. Wolumen bazy należy do wymaganych. Wolumen opcjonalny powstaje tylko tam, gdzie zawiera go model Compose. Fizyczna nazwa ma postać `<projekt>_<klucz>`. |
| `stack.sharedVolumes`, `stack.sharedNetworks` | Fizyczne nazwy zasobów współdzielonych, zachowywanych przy sprzątaniu issue. |
| `stack.imageEnvironment[kind]` | Zmienna służąca do przekazywania tagu obrazu do Compose. |
| `stack.imageTag[kind]`, `stack.imageInputs[kind]` | Wzór tagu z `{kind}` i opcjonalnie `{hash}`, którego wejścia są ścieżkami w worktree. Stały tag jest dozwolony. |
| `stack.readiness.dev` | Adres gotowości HTTP z `{issue}`, `{alias}` i `{port.<nazwa>}`. Silnik toleruje wcześniejsze pole `stack.readiness.test`. Gotowość TEST zależy od zapisanego modelu i działających usług. |
| `workspace.copy`, `workspace.copyIfMissing`, `workspace.links[]` | Ścieżki kopiowane z zarządcy oraz dowiązania `{source, target}` tworzone dla brakujących celów. |
| `workspace.environmentFiles[]` | Każdy element ma `path` i `template`. Silnik aktualizuje zadeklarowane pary `KLUCZ=wartość` i zachowuje pozostałe wpisy. Dostępne zmienne to `{issue}`, `{title}`, `{alias}`, `{projectBase}`, `{edgeEnabled}`, `{appImage}`, `{appImageTest}`, `{defaultUri}`, `{runtimeMode}` oraz `{port.<nazwa>}`. |
| `workspace.generatedDirectories` | Katalogi mogące wyłącznie zawierać dane generowane, pomijane w dowodzie katalogu przed usunięciem. Silnik już zarządza `var/agent`. |

## Bazy, publikacje i edge

| Pole | Znaczenie |
| --- | --- |
| `database.driver` | `postgresql`. Obowiązkowy przy DEV, TEST lub szablonach. |
| `database.kinds[kind].volumeKey`, `.mountPath` | Prywatny klucz wolumenu w modelu Compose oraz bezwzględna ścieżka montowania, domyślnie `/var/lib/postgresql`. |
| `database.kinds[kind].application` | `role`, `database`, `host`, `port` i `passwordEnvironment`, czyli zmienna z konfiguracji usługi aplikacji. Silnik weryfikuje połączenie TCP z właściwym wolumenem, adresem i sesją. |
| `database.kinds[kind].template` | `role`, `database`, `passwordEnvironment`. Wiązanie jest wymagane przy zadeklarowanym szablonie tego rodzaju. Pominięte `role` i `database` dziedziczą wartości aplikacji. Hasło budowy pochodzi ze środowiska procesu. Wybór sterownika i wiązań bazy jest jawny. |
| `templates.projectName`, `templates.imageTag` | Wzór projektu budowy z wymaganym `{key}` i opcjonalnym `{kind}` lub `{commit}`. Tag obrazu aplikacji budowy zawiera `{commit}` i `{kind}`. |
| `templates.kinds[kind].composeFile`, `.seedComposeFile` | Z pierwszego pliku z drzewa Git silnik czyta literalny tag PostgreSQL. Opcjonalny drugi plik deklaruje usługi zasiewania, które wykonuje `templateSeed`. Nie może dodawać publicznych portów, obcych sieci ani lokalnych wolumenów w stosie budowy. |
| `templates.kinds[kind].migrationPaths`, `.seedPaths` | Wyrażenia regularne ścieżek migracji i uporządkowane obiekty `{path, optional?}` wejść seed, używane do wyliczenia klucza publikacji wraz z obrazem PostgreSQL, nazwą bazy i rolą. Starsza publikacja v2 bez zapisanej roli może służyć jako baza przyrostowa, jeśli jej commit potwierdza zgodność. |
| `migrationPaths` | Wyrażenia regularne ścieżek zmienionych migracji w diffie gałęzi issue, używane przy decyzji, czy nową bazę wolno skopiować z publikacji. Dodanie nowego pliku migracji, który można wykonać na kopii, pomija tę przesłankę. |
| `edge.composeFile`, `.projectName`, `.service`, `.stateVolume`, `.network` | Osobny model Compose z usługą Tailscale, dokładną nazwą projektu, fizycznym wolumenem stanu i siecią. |
| `edge.configDirectory`, `.configEnvironment` | Katalog pod checkoutem zarządzającym i zmienna wskazująca go do montowania w Compose. |
| `edge.webAlias`, `.webPort` | Nazwa celu proxy, z opcjonalnymi `{issue}` i `{alias}`, oraz port celu w kontenerze. |

## Polecenia i dowody instalatorów

W wersji 2 standardowe instalatory deklaruje się bez ręcznych list wyników,
kwalifikatorów ani numeru protokołu writera:

```json
{
  "installers": {
    "composer": {"service": "app", "args": ["composer", "install", "--no-interaction", "--prefer-dist", "--no-scripts"], "extraInputs": ["symfony.lock", ".docker/php"]},
    "yarn": {"service": "node", "user": "{uid}:{gid}", "args": ["yarn", "install", "--immutable"], "extraInputs": [".docker/node", "composer.lock"]}
  },
  "writers": ["bin/proxy/composer", "bin/proxy/yarn", "Makefile"]
}
```

Biblioteka rozwija je przed presetami do zwykłych komend `composer`, następnie
`yarn`, dla `devDependencies` i `testDependencies`. Kolejne wpisy `commands`
zachowują swoją kolejność. Nazwy instalatorów są zarezerwowane dla tych kroków;
`extraInputs` dodaje ścieżki do standardowych wejść. Composer uwzględnia manifest,
lock i opcjonalny `auth.json`; Yarn manifest, lock, `.yarnrc.yml`, opcjonalny
`.npmrc` i patche. Brak pliku również wpływa na odcisk. Lokalny `file:` pod
`vendor/`, również zakodowany wewnątrz `patch:`, dodaje `composer.lock` i manifest
pakietu automatycznie, z docelowego worktree podczas wykonania. Nie jest czytany
z checkoutu zarządzającego. Selektor wejścia Yarn przechodzi także przez
uporządkowane kopiowanie wejść w istniejących presetach.

Odtwarzanie zachowuje konserwatywną kwalifikację: Composer wymaga standardowego
manifestu, bez autoloadera classmap i repozytoriów `path`; Yarn wymaga
`node-modules`, bez workspace'ów, skryptów instalacyjnych, pluginów ani `yarnPath`.
Nieobsługiwane argumenty lub układ powodują instalację bez odtwarzania i bez
aktualnego dowodu. Standardowy Composer dopuszcza `install --no-scripts` z
`--no-interaction` i `--prefer-dist`, a Yarn `install` z `--immutable`.
Gotowość Composer obejmuje także `autoload_runtime.php`, gdy lock zawiera
`symfony/runtime`; Yarn sprawdza oba pliki stanu instalacji.

`writers` wymienia każde wejście zapisu raz. Biblioteka sprawdza delegację
przez `--dependency-write` albo, dla dotychczasowych klientów, odwołania
do publicznego `dependency-invalidate` i dostarczonego
`multienv/assets/dependency-writer.sh`; zna bieżący protokół i odrzuca sprzeczny
starszy znacznik, jeśli taki pozostał. Projekt nie deklaruje wersji ani kopii
skryptu. Nie łącz `writers` z `evidenceDefaults.wrappers`. Brak zgodnej delegacji
wyłącza ponowne użycie wyników. Blokady, generacje, unieważnienie i skrypt writera
pozostają wspólne ze zwykłymi komendami.

#### Ręczny zapis zależności

W zarządzanym worktree v2 użyj etapu usługowego z dowodami. Oba przykłady
zakładają etap `deps` przypisany do usługi `worker`. Dopasuj usługę, program
oraz numery użytkownika i grupy do projektu.

```bash
multienv compose --env dev --dependency-write deps -- exec -T worker -- sh -c 'echo ready'
multienv compose --env dev --dependency-write deps --no-wait -- run --rm --user 1000:1000 worker -- sh -c 'echo ready'
```

Pierwszy separator rozpoczyna argumenty Compose. Przed akcją wolno podać
`--ansi`, `--progress` i `--parallel` z wartościami. Po akcji można dodać
`-T` i `--user UID:GID`. Tylko `run` wymaga i przyjmuje `--rm`. Drugi separator
rozpoczyna program, którego argumenty trafiają bez zmian do procesu.
Dla `run` silnik ustawia punkt wejścia na `sh`. Podgląd `--dry-run` pomija
program i skrypt ochronny. Sprawdź `capabilities.dependencyWrite === 1`
w publicznym module przed delegacją.

Silnik wymaga zapisywalnego montowania worktree w katalogu roboczym usługi.
Sprawdza je w działającym kontenerze dla `exec` i w wybranym modelu dla `run`.
Odmowa przed dopuszczeniem ręcznej operacji zachowuje poprzednie dowody.
Dla `run` przygotuj lokalny obraz przed wywołaniem. Silnik sprawdza również
wolumeny zadeklarowane przez obraz i wyłącza pobieranie przy uruchomieniu.
Dozwolony start TEST może niezależnie przygotować zależności. Bezpośrednio
przed przekazaniem programu silnik unieważnia etap, jego następców i dowód
własności. Proces w kontenerze powtarza to pod blokadami `dependencies.lock`
i `assets.lock`, trzymanymi do zakończenia programu. Opcja `--no-wait` wyłącza
czekanie tylko na te dwie blokady. Po odmowie w kontenerze lub utracie odpowiedzi
poprzedni sukces pozostaje nieważny. Dzierżawa issue jest współdzielona
dla `exec` i wyłączna dla `run`.

Publiczny moduł `multienv/scripts/installers.mjs` eksportuje `qualifyComposer`,
`composerReady`, `qualifyYarn` i `yarnInputs`. Ostatnia funkcja przyjmuje kontekst
`{root, evidence}` i zwraca `null` albo `{manifest, paths}`, gdzie `paths` jest
zbiorem `Set` rozpoznanych ścieżek. Pozwala zachować politykę presetu projektu
przy jednym właścicielu analizy zależności w bibliotece.

Każdy wpis `commands[]` ma `id`, `mode` oraz jedno z pól: `operation` albo
`operations`. Wspólnemu instalatorowi DEV i TEST ustaw
`"operations": ["devDependencies", "testDependencies"]`. Podaj argumenty i
`evidence` raz. Każda operacja wykonuje wybrane kroki w kolejności z listy.
Opcjonalne opisy `completion` i `resume` mogą objaśniać wynik lub wznowienie.

Projekt może też udostępnić nazwany krok. Wtedy wpis zawiera dokładnie trzy pola:

```json
{"id": "assets", "operation": "devDependencies", "use": "frontend-build"}
```

Moduł `hooks.module` eksportuje mapę `commandPresets`. Własny klucz mapy
odpowiada `use`, a jego wartość jest synchroniczną funkcją przyjmującą
niezmienną deklarację projektu, przed podziałem `operations` na osobne kroki:

```js
export const commandPresets = {
    "frontend-build": project => ({mode: "service", service: "node", args: ["yarn", "build"]}),
};
```

Wynik dostarcza pola pełnej komendy, bez `id`, `operation`, `operations` ani
kolejnego `use`. Wpis `use` przyjmuje wyłącznie wymagane trzy pola. CLI sprawdza
wersję i strukturę manifestu przed odczytem modułu z wybranego adaptera,
domyślnie z checkoutu zarządzającego.
Rozwija wpis na tej samej pozycji i stosuje zwykłe wartości domyślne, walidację
komendy w postaci JSON oraz kontrolę eksportów hooków. Komunikaty wypisane
podczas ładowania modułu i rozwijania presetów trafiają na stderr.
Brak nazwy, modułu lub poprawnego wyniku zatrzymuje operację.

API `loadConfiguration`, `normalizeConfiguration` i `validateConfiguration`
pozostają synchroniczne dla jawnych deklaracji. Dla bibliotecznego rozwinięcia
mapę można podać jako opcję `{commandPresets}` do dwóch ostatnich funkcji.
Odczyt pliku z modułem zapewnia asynchroniczne
`loadProjectConfiguration(file, {managementRoot})`, używane również przez CLI.

`ensureImage` jest wymagane przy braku lokalnego obrazu, a `migrateDatabase`
przy pełnym `reset-db`.
`kind` może ograniczać wywołanie do `dev` lub `test`. W operacjach
zależności oraz `prepareDatabase` krok z `when: "cold"` wykonuje się dla
nowej generacji utworzonej bez kopiowania publikacji. Silnik zapisuje ukończenie
każdego kroku dla konkretnego wolumenu i przy wznowieniu pomija kroki z tym
zapisem. Znane przerwanie w kroku zatrzymuje automatyczne powtórzenie. Przy
braku opcjonalnej mapy silnik zachowuje dotychczasowe warunki wyboru opisane
przy `lifecycle`, a informacje dopisuje podczas rzeczywistego wykonania.
Nie rekonstruuje ukończenia na podstawie ogólnego `ready`.
Pełny reset tworzy nową generację. W `templateSeed`
warunek `cold` oznacza budowę bez przyrostowej publikacji bazowej.

| Pole | Znaczenie |
| --- | --- |
| `operation` | `prepareWorkspace`, `prepareFiles`, `environmentFiles`, `ensureImage`, `initializeCaches`, `devDependencies`, `testDependencies`, `migrateDatabase`, `prepareDatabase` lub `templateSeed`. Kroki tej samej operacji zachowują kolejność. |
| `mode: "host"`, `args`, opcjonalne `env` | Program i argumenty oraz zmienne procesu uruchamianego w worktree. |
| `mode: "service"`, `service`, `args`, opcjonalne `action`, `user`, `env` | Usługa i argumenty, `exec` lub jednorazowe `run`, użytkownik i przekazywane zmienne. |
| `mode: "hook"`, `hook`, `hooks.module` | Nazwa eksportu funkcji z modułu zaufanego przez checkout zarządzający. |
| `evidenceDefaults` | Wspólne pola deklaracji `evidence`. Pole podane w kroku zastępuje odpowiednią wartość domyślną, łącznie z listą. |
| `evidence.inputs[]` | Obiekty `{path, include?}`. `include` to lista wzorów nazw plików w drzewie (gwiazdka i znak zapytania), bez podążania za dowiązaniami katalogów. |
| `evidence.readyFiles`, `.sharedDirectories`, `.allowedSymlinkTargets` | Pliki wymagane do uznania wyniku, kopiowane wyjścia i dozwolone cele dowiązań względem workspace. |
| `evidence.environmentPrefixes`, `.ownershipDirectories` | Prefiksy zmiennych faktycznego środowiska istotnych dla dowodu oraz katalogi objęte kontrolą właściciela. |
| `evidence.wrappers[]` | Obiekty `{path, marker}`. Wrapper projektu musi zawierać znacznik zgodnego protokołu writera. |
| `evidence.qualificationHook`, `.readinessHook` | Opcjonalne eksporty kontrolujące kwalifikację wejść i gotowość wyjść. `false` odmawia użycia dowodu. |

Argumenty, zmienne i użytkownik mogą używać `{issue}`, `{kind}`, `{alias}`,
`{projectBase}`, `{projectName}`, `{worktree}`, `{managementRoot}`, `{image}`,
`{appImage}`, `{appImageTest}`, `{defaultUri}`, `{uid}`, `{gid}`,
`{templateAttempt}` i `{port.<nazwa>}` tam, gdzie zmienna jest dostępna.
Rozwinięcie argumentu nie podlega powłoce.

Hook otrzymuje `issue`, `kind`, `step`, `worktree`, `managementRoot`, `log`,
`variables`, `run(command, args, options)`, `compose(args, options)`
oraz `assertActive()`. Zarówno `run`, jak i `compose` zwracają obiekt
`{code, stdout, stderr}`, również przy budowie szablonu. Hook dowodu otrzymuje
też `root` i `runtime` instalatora. Hook zasiewania ma `issue: null`, rodzaj
publikacji oraz `compose` tymczasowego projektu.

Podczas inicjalizacji rejestr zapisuje identyfikator kroku przed wykonaniem.
Hook działa pod blokadą operacji. Oczekuj na wywołania. Po zakończeniu hooka
silnik odmawia nowych zadań i czeka na rozpoczęte przed zwolnieniem blokady.
Wyjątek zatrzymuje dalsze kroki i zapisuje `lastFailedStage`.
`prepareFiles` musi atomowo zapisać lokalne nakładki przed pierwszą inspekcją Compose.

Szybka ścieżka TEST wymaga wszystkich plików `readyFiles` dowodów
`testDependencies` i działających usług. Bez takich dowodów silnik przechodzi
pełne przygotowanie bazy. `dependency-invalidate <krok>` unieważnia dowody od
tego kroku i wypisuje ich identyfikatory w kolejności instalacji. Writer usługi
pochodzi z wybranej instalacji skilla.

## Integracje

### Lokalne plany issue

W wersji 1 ustaw `features.plans` na `true`. W wersji 2 dodaj `"plans"`
do tablicy `integrations`. Wystarczy sam Multienv ze wspólnym modułem odczytu
Markdowna. Nie trzeba instalować skilli `task-plan` i `plan-execute`, konfigurować
hierarchii modeli ani migrować planów. Pełna walidacja profili i trudności
pozostaje w narzędziach planowania.

**Przy wyłączonej integracji** (`features.plans=false` lub brak `plans` na liście
w wersji 2) można przygotować i rozpoznać środowisko bez dokumentu i wskaźnika.
`prepare` pozostawia istniejące pliki na miejscu. Kandydat ma pustą listę
`plans` oraz `null` w polach `plan`, `active_plan` i `next_wp`.
**Przed usunięciem worktree zachowaj potrzebne pliki samodzielnie.**
Multienv nie sprawdzi postępu ani nie odzyska lokalnych planów i ich artefaktów.

**Przy włączonej integracji** podczas tworzenia worktree `prepare` przenosi
z głównego checkoutu nieśledzone dokumenty `docs/plans/*.md`, których
`source_identity` kończy się numerem danego issue, np. `owner/repo#7`.
Z dokumentem przenosi katalog `var/agent/task-plan/<plan_id>/` oraz wskaźnik
`var/agent/plan-execute/last-plan.txt`, jeśli wskazuje przenoszony dokument.
Plany śledzone przez Git i plany innych issue zostają u źródła. Istniejący
dokument lub katalog docelowy albo inny wskaźnik w miejscu docelowym zatrzymuje
transfer przed przeniesieniem pierwszego pliku.

W wyniku `resolve <issue>` pola mają różne znaczenie.

- `plans` zawiera pasujące dokumenty z worktree. Gdy tam ich brak, Multienv
  szuka w głównym checkoucie.
- `plan` to dokument wybrany z tej listy. Pierwszeństwo ma wskazany w tym
  samym checkoucie, potem pierwszy z otwartym WP, a na końcu pierwszy dostępny.
- `active_plan` pokazuje wskaźnik worktree, a gdy worktree nie istnieje,
  wskaźnik głównego checkoutu. Może różnić się od `plan` lub być pusty.
- `next_wp` to pierwszy otwarty pakiet w sekcji `Execution` wybranego dokumentu.
  Bez planu lub otwartego pakietu zwraca `null`. Przy wyborze środowiska
  spoza worktree `resolve --with-plan` filtruje kandydatów według tego pola.

Zwykłe `destroy` sprawdza **wszystkie** pasujące plany w obu checkoutach.
Otwarty WP lub nieczytelna sekcja `Execution` blokuje usunięcie. Ukończenie
wszystkich WP usuwa tę przeszkodę. Nadal obowiązują pozostałe kontrole,
w tym wymagane potwierdzenie z GitHuba.

Przed usunięciem worktree Multienv odzyskuje do głównego checkoutu wszystkie
nieśledzone dokumenty z `docs/plans/` i ich artefakty, również dla innych issue.
Wskaźnik pozostaje lokalny i znika wraz z worktree. Po przerwaniu odzyskiwania
można ponowić `destroy`. Identyczne dane w miejscu docelowym są akceptowane.
Konflikt treści zatrzymuje usuwanie i zachowuje worktree także przy `--force`.

### Pozostałe integracje

`features.edge` włącza polecenie `edge enable|disable`. Projekt deklaruje osobny
plik Compose określający usługę Tailscale, sieć, trwały wolumen stanu i montowany
katalog konfiguracji z plikami `authkey` oraz `serve.json`. Katalog rozwiązuje się
względem checkoutu zarządzającego. Plik klucza ma tryb `0600`. Zapisany stan
węzła pozwala uruchomić usługę z pustym kluczem. Cel proxy określają
`edge.webAlias` i `edge.webPort`, a adres publiczny wynika z
`names.tailnetAddress`. Wyłączenie zatrzymuje usługę i zachowuje wolumen stanu.

Pola `features.cmm`, `features.serena` i `features.phpactor` włączają
prywatny stan narzędzi pod `var/agent` danego worktree. Silnik rozwiązuje
`codebase-memory-mcp`, `serena` i `phpactor` w checkoucie zarządzającym przez
`resolve_tool_cmd` (ustawienie `tools.binPath` lub `PATH`). Przygotowanie
worktree kolejkuje CMM przez CLI skilla. Gdy ścieżka worktree jest za długa
dla gniazda CMM, silnik używa krótszego katalogu procesu z trybem `0700` pod
`/tmp`. Dane indeksu pozostają w worktree, a `destroy` usuwa katalog procesu
po jego zatrzymaniu. Dla Phpactora wymagana jest
`.phpactor.json` w worktree, której zaufanie trafia do jego rejestru XDG.

Klient MCP uruchamia `agent-tool cmm` lub `agent-tool serena` przez CLI skilla
z katalogiem roboczym przygotowanego worktree. Serena wiąże jego ścieżkę podczas
startu. Phpactora uruchamia `agent-tool phpactor`. Odczyt efektywnej konfiguracji
jest dostępny jako `agent-tool phpactor -- config:dump --config-only`. Argumenty
Phpactora podaj po `--`. Bez nich CLI wyświetla domyślną listę poleceń.
Serwer językowy wymaga jawnego `-- language-server`. Diagnostyka oraz jawne
`config:trust --trust --no-interaction` działają także przed nadaniem zaufania.
Refaktor wymaga zaufanej konfiguracji projektu, lokalnych map kodu projektu
i odpowiedniej pamięci PHP.

Dla głównego checkoutu i repozytoriów testowych poza zarządzaniem issue
adapter może wywołać `node <skill_dir>/scripts/phpactor.mjs /pełna/ścieżka/do/phpactor [argumenty]`.
Adapter podaje bezwzględną ścieżkę do zwykłego pliku wykonywalnego.
Skrypt wybiera projekt Git z katalogu wywołania, ustawia prywatne katalogi XDG
i stosuje te same kontrole polecenia. W zarządzanym worktree korzystaj
z `agent-tool phpactor`, aby zachować nadzór nad procesem i jego generacją.

Argumenty globalne CLI podaj przed `--`. Hooki dowodów otrzymują efektywną
deklarację kroku jako `evidence`, również po wybraniu innego `--config`.

Proces `index-build` ponownie czyta wybrane źródło przy starcie. Zmiana
deklaracji w tym czasie może uniemożliwić indeksowanie. Przy poprawnej
deklaracji `resolve` i `ls` pokazują `failed`, jeśli proces bieżącego zlecenia
zakończył się przed przejęciem pracy. Odczyt nie zmienia pliku stanu.
Przy braku pewnej tożsamości albo podczas oczekiwania pozostaje `queued`.
Przy brakującym pliku sprawdź stan z main albo wskaż poprawny plik przez
`--config` dla tego samego zarządcy, aliasu i rejestru. Po naprawie ponów
aktywację z CMM, aby zlecić pracę ponownie.

Aktywacja z CMM i niegotowym indeksem zatrzymuje także proces oczekujący
podczas importu. Tak samo działają `down` i `destroy` z co najmniej jedną
integracją narzędziową. Aktywacja z innym narzędziem bez CMM unieważnia
zlecenie. Sesje Sereny i Phpactora zostają zachowane, chyba że jest już
wpis `builder` lub niedokończona operacja `intent`. Wtedy silnik zatrzymuje
wszystkie narzędzia tego worktree. Bez żadnej integracji aktywacja omija
kontrolę i po zwolnieniu importu proces może rozpocząć pracę.
Po usunięciu worktree odmówi jej z powodu braku rejestracji.
Jeśli rodzic zakończy się przed zapisaniem tożsamości potomka, ten nie
przejmie zlecenia. Zawieszony import w tym oknie lub po wyłączeniu CMM
może wymagać ręcznego zakończenia procesu po potwierdzeniu jego tożsamości.

Zatrzymanie, usuwanie lub odzyskanie przerwanej operacji wciąż może zamknąć
sesje. Po błędzie usuń przyczynę i ponów właściwe polecenie cyklu życia.
Po udanym zakończeniu ponownie uruchom klienta narzędzia. Celowa blokada
nowych sesji chroni środowisko podczas odzyskiwania.

Przed aktywacją silnik odczytuje próg `ENV_MEMORY_WARN_MB` z
`<worktreesDirectory>/state/config.env` w checkoucie zarządzającym.
Domyślnie ostrzega poniżej 2048 MiB dostępnej pamięci. Zapisany stan edge
w tym samym pliku zmieniają polecenia `edge enable` i `edge disable`.

[Publiczne polecenia i cykl życia](../SKILL.md).


## Wspólne uruchomienie Compose

Publiczne wejście `compose --env <dev|test> [--dry-run] [--ci] [--variant <nazwa>]
[--env-file <plik>] -- <argumenty Compose>` korzysta z tego samego konstruktora
co inspekcja modelu i operacje silnika. Komenda przekazuje stdin, stdout,
stderr i terminal procesu wywołującego; wynik jest strumieniowany, a kod
zakończenia i sygnały zachowują znaczenie procesu potomnego.

Dla wersji 2 bez `composeBase` pole `stack.kinds.<kind>.composeFiles.local` określa pliki bazowe,
`worktree` nakładki issue dla trybu lokalnego, `ci` pliki zamiast bazowych,
a `edge` nakładki aktywnego edge. Nazwany `variants.<nazwa>` dodaje swoje
`composeFiles` i `profiles`. Po nich konstruktor dołącza zweryfikowane
nakładki tożsamości i generacji bazy. Wersja 1 zachowuje pełne jawne listy.
Wybór `--env-file` zastępuje pierwszy bazowy plik env; pozostałe lokalne
nakładki zachowują kolejność i pierwszeństwo. Jawny brakujący plik jest błędem.

**Opcjonalny wybór bazowy w wersji 2**

Zaufany moduł `hooks.module` może eksportować synchroniczną funkcję
`composeBase(declaration, request)`. Użyj `loadProjectConfiguration` tak jak dla
pozostałych funkcji adaptera. Silnik sprawdza położenie modułu w wybranym
adapterze, domyślnie w checkoucie zarządzającym. Przekazuje zamrożoną deklarację wybraną także przez `--config`,
przed przekształceniem pól stosu. Nie trzeba ponownie czytać pliku domyślnego.
Wersja 1 zachowuje własny wybór.

Żądanie zawiera bezwzględny katalog `worktree`, rodzaj `kind` (`dev` lub `test`),
numer `issue` (wartość `null` dla głównego checkoutu), `mode` (`local` lub `ci`)
oraz opcjonalne `variant` i `envFile`. Funkcja wybiera dane bez uruchamiania
procesów i bez zapisu. Silnik zachowuje wybór dla tego samego żądania i stanu
edge w ramach instancji silnika. Wartości z plików i prywatne nakładki odczytuje
przy budowaniu wywołania. Nie przekazuj w wyniku wartości środowiska ani haseł.

| Pole wyniku | Wymagania |
| --- | --- |
| `kind`, `main` | Rodzaj z żądania i wartość logiczna `issue === null`. |
| `project` | Wymagane tylko w głównym checkoucie. Nazwa pasuje do `^[a-z0-9][a-z0-9_-]*$` i nie zaczyna się od `<namespace>-`. Nie może też odpowiadać nazwie DEV ani TEST wyliczonej dla issue z własnych wzorów `names`. Dla issue pomiń pole. Nazwę nadaje silnik. |
| `files` | Bezwzględne ścieżki z listy dla wybranego trybu w kolejności deklaracji. Zachowaj pierwszy plik i dopisz wszystkie pliki wybranego wariantu. Pusta lista CI oznacza wybór lokalny. |
| `environmentFiles` | Bezwzględne ścieżki w kolejności deklaracji. Dla issue zachowaj pełną listę. W głównym checkoucie pomiń pliki przeznaczone tylko dla issue. Jawny `envFile` zastępuje pierwszy wpis i jest rozwiązywany względem `worktree`. |
| `profiles` | Profile rodzaju i wariantu w kolejności deklaracji, bez powtórzeń. |
| `imageKey`, `unsetEnvironment` | Nazwa zmiennej obrazu rodzaju, w dalszej kolejności stosu lub `APP_IMAGE`. Lista usuwanych zmiennych pochodzi z `stack.unsetEnvironment` (domyślnie pusta). Dla głównego DEV zwróć pustą listę. |
| `passwordEnvironment`, `filesToCheck` | Przy skonfigurowanym haśle szablonu podaj nazwę zmiennej `database.templatePasswordEnvironment`. Opcjonalne `filesToCheck` zawiera pierwotne i wybrane pliki środowiska bez powtórzeń. Silnik zawsze sam sprawdza oba zestawy dla zastrzeżonej zmiennej. |

W issue silnik wstawia przed plikami wariantu `composeFiles.worktree` zarówno
lokalnie, jak i w CI, następnie pliki aktywnego edge. Sam dodaje nakładki
tożsamości i generacji. Podgląd, kontrola konfiguracji, aktywacja i wykonanie
korzystają z tego wyboru. Przy nadawaniu etykiet, kontroli źródeł środowiska,
sprawdzaniu magazynu danych przed startem i ustalaniu gotowości TEST silnik
uwzględnia też usługi z nieaktywnych profili. Compose może uruchomić taką
usługę po nazwie. Samo sprawdzenie nie włącza dodatkowych profili. Sieć
pominięta przez bieżący profil musi należeć do zapisanego wykazu zasobów
i pełnego lokalnego modelu.

Błędny eksport, obietnica zamiast danych, obce pola, niezgodne ścieżki, role,
profile lub nazwa z zarządzanej przestrzeni powodują odmowę. Wybór modelu podaj
przez opcje launchera. Próba przekazania w wyniku funkcji dodatkowych argumentów
Compose kończy się błędem bez przejścia do starszego mechanizmu.

Opcję `--dry-run` podaj przed separatorem, np.
`compose --env test --dry-run -- exec -T app bin/console about`.
Na standardowym wyjściu otrzymasz jedno polecenie z dostępnymi plikami,
projektem i profilami. Wartości opcji i argumenty aplikacji mogą być zastąpione
przez `***`. Dla `run` podgląd maskuje wszystkie argumenty po nazwie usługi,
ponieważ obraz może mieć własny `ENTRYPOINT`. Podgląd służy wyłącznie do sprawdzenia wyboru. Nie uruchamia
Dockera ani TEST, nie tworzy brakujących nakładek i nie potwierdza uprawnień.
Przy wykonaniu argumenty trafiają do procesu w oryginalnej postaci.
Podawaj sekrety przez właściwe źródła konfiguracji, ponieważ argumenty
samego wywołania mogą być widoczne na liście procesów systemu.

W issue i głównym TEST obowiązuje lista `stack.unsetEnvironment`.
W issue przy interpolacji Compose wartości pól generowanych przez adapter
`environmentFiles` pochodzą z wybranych plików stosu. Dzięki temu zmienna
powłoki nie zastępuje np. portu ani adresu środowiska. Lokalnie dodane
wpisy spoza mapowania zachowują zwykłe reguły Compose.

W głównym checkoucie dla każdej nazwy obrazu konstruktor najpierw sprawdza
niepustą wartość powłoki, następnie wartość z plików. Dla TEST zmienna
`<imageEnvironment>_TEST` ma pierwszeństwo przed `imageEnvironment`. Przy
domyślnych nazwach wybór `APP_IMAGE_TEST` trafia do `APP_IMAGE` w Compose.
W issue pierwszeństwo ma obraz z plików środowiska danego rodzaju.
Gdy brak ustawień, obowiązuje wartość domyślna Compose.

Bez `composeBase` moduł `hooks.module` podaje nazwy projektów głównego checkoutu przez
`export const mainProjects = {dev: "example-dev", test: "example-test"}`.
Główny checkout nie tworzy issue, rejestru ani overlayów issue. W formacie 2
nie otrzymuje plików `composeFiles.worktree` ani lokalnych env środowiska issue.
Projekt dostarcza własną paczkę runtime przez zadeklarowane pliki Compose.

Issue korzysta z dotychczasowego `guard-runtime` i kontrolowanego TEST na
żądanie dla `exec`, `run`, `up`, `start`, `restart`, `scale` i `watch`. Inspekcja, zatrzymanie
i pomoc podkomendy Compose (`up --help`) nie uruchamiają TEST. Argumenty
programu po nazwie usługi, np. `exec app tool --help`, wymagają działającej usługi. Wybrany wariant, env-file i tryb obowiązują również przy kontroli
własności. Proces utrzymuje istniejącą dzierżawę blokady issue do zamknięcia;
operacje zmieniające stos mają blokadę wyłączną. Dla dodatkowych usług
wariantu silnik tworzy tymczasową nakładkę etykiet na czas polecenia.
Wariant w worktree issue może korzystać z prywatnych wolumenów i sieci
zdefiniowanych w modelu bazowym. Dodatkowe prywatne wolumeny lub sieci
zatrzymują polecenie przed ich utworzeniem, ponieważ to model bazowy służy
do przygotowania i późniejszego usuwania zasobów.
W worktree issue polecenia `wait`, `events` oraz `logs -f` i `logs --follow`
są odrzucane, bo mogłyby blokować zatrzymanie stosu. Użyj `ps` lub `logs`
bez śledzenia. Symlink, obca instalacja,
nieaktualna generacja lub nieaktywowany rodzaj zatrzymują uruchomienie.
Opcje Compose zmieniające model, np. `-f` lub `-p`, nie mogą omijać konstruktora:
wybór odbywa się opcjami launchera i deklaracją projektu. Przed komendą Compose
można przekazać opcje prezentacji `--ansi`, `--progress` i `--parallel`.
Hooki wersji 1 mogą dodatkowo przekazać `--profile` przed podkomendą.
Silnik dołącza te profile do profili stosu przy kontroli i wykonaniu polecenia.

## Operacje projektu

Moduł `multienv/scripts/project-runtime.mjs` eksportuje
`capabilities = {composeBase: 1, projectRuntime: 1}`. Adapter sprawdza obie
wersje przed użyciem. Przekazuje katalog główny worktree jako `callerRoot`.
Silnik odnajduje checkout zarządzający przez Git. Domyślnie czyta jego manifest
z opcjonalnym `multienv.local.json`, tak jak CLI.
Jeżeli launcher przygotowuje deklarację dla worktree, przekaż ten sam tekst JSON
jako `configJson` i nazwę launchera jako `launcherName`. Obowiązują te same
reguły walidacji i zaufania do modułu co w CLI. Błąd deklaracji nie powoduje
powrotu do manifestu zarządcy. Rejestr i blokady pozostają u zarządcy.

```js
const identity = await withProjectRuntime({callerRoot, operation: "identity"}, info => info);
await withProjectRuntime({callerRoot, kind: "dev", operation: "write", variant: "jobs"},
    async runtime => runtime.compose(["up", "-d"]));
```

- `identity` zwraca do funkcji projektu wyłącznie `issue`, `installationId` i
  `edge`. Działa po `prepare`, bez Dockera. Silnik sprawdza wspólną tożsamość
  rejestru i pliku oraz katalog, numer, gałąź i stan usuwania. Obsługuje
  starsze opisy bez trybu i obecne opisy z trybem. Pierwsze przygotowanie
  utrwala UUID. Gdy w starszej instalacji brakuje potwierdzenia, ponów
  `prepare` dla przygotowanego issue. Jeśli są ślady aktywacji, najpierw
  ustal pochodzenie zasobów. Odczyt nie naprawia tożsamości.
- `preview` sprawdza aktywację `kind`, wariant i tożsamość z plików pod
  blokadą współdzieloną. Zwraca dane `identity` oraz nazwę `project`, bez
  wywołania Dockera, inspekcji zasobów ani uprawnień do wykonania polecenia.
- `read` wymaga aktywnego `kind` (`dev` lub `test`). Udostępnia nazwę
  `project`, etykiety generacji, ograniczony `model`, listę `containers`
  i metody `list()`, `inspect(id, labels)` oraz
  `processInfo(id, labels, "logs" | "top")`. Oba odczyty trzymają
  współdzieloną blokadę issue.
- W TEST `compare({service, field, healthCommand})` renderuje definicje
  `dev`, `test` i listę `defaultServices` DEV z plików. Nie uruchamia DEV.
  `distinct` potwierdza różne, obecne wartości pola środowiska usługi.
  `healthcheck.matches` sprawdza obecność argumentu w teście zdrowia.
  Wartości środowiska i treść polecenia pozostają wewnątrz silnika.
- `write` zakłada blokadę wyłączną. Dodatkowo udostępnia `compose(argv)`
  dla `up`, `run` i `exec`, `control(id, labels, "stop" | "remove")`
  oraz `exec(id, labels, argv, input)`. Używaj pełnych ID i potwierdzaj
  etykiety specyficzne dla projektu. Operacja `stop` czeka na zakończenie
  procesu bez wymuszania zatrzymania po upływie limitu. Wariant wybiera pole `variant` z nazwą
  zadeklarowaną dla danego stosu. Surowe opcje profilu są niedozwolone.
- W TEST `withNetwork(peerId, peerLabels, callback)` podłącza potwierdzony
  kontener projektu do prywatnej sieci domyślnej na czas wywołania.
  Projekt odpowiada za identyfikację tego kontenera. Silnik dodaje do połączenia
  unikalny alias. Jeśli Docker nie potwierdzi wyniku podłączenia, silnik
  sprawdza alias i identyfikatory kontenera oraz sieci przed odłączeniem.
  Po pierwszym sygnale przerwania kończy podłączanie i sprząta połączenie.
  Opcjonalne
  `dockerSocket` to bezwzględna ścieżka lokalnego gniazda. Wszystkie
  wywołania Docker i Compose tej operacji używają tego samego celu unix.
  Błąd połączenia przerywa operację.

Własne blokady projektu zakładaj wewnątrz funkcji po blokadzie issue.
Nie wywołuj tam ponownie CLI ani operacji wymagającej tej samej blokady.
Poczekaj na zakończenie poleceń. Po powrocie funkcji uchwyty wygasają.

### Kroki wymagające historii generacji

W adapterze v2 krok zależności lub przygotowania bazy może użyć
`{run: seed, when: "cold", requiresJournal: true}`. Dla pustej bazy
silnik wymaga dziennika bieżącej generacji przed pierwszym zapisem kroku.
Pomija zakończony krok i kopię szablonu. Przy braku dziennika lub
niepotwierdzonym wyniku zatrzymuje wykonanie. Sprawdź pochodzenie bazy
i odtwórz kopię w izolacji według instrukcji projektu. Nie dopisuj
historii ręcznie. Bez tej opcji obowiązuje dotychczasowe zachowanie.

## Stan środowiska i wynik polecenia

Wyniki `resolve` i `ls` rozdzielają bieżący stan usług od ostatniej inicjalizacji.

| Pole | Jak je interpretować |
|---|---|
| `environment` | `prepared` oznacza przygotowanie plików, `missing` brak środowiska lub worktree. `running` i `stopped` opisują usługi łącznie. Przy `partial` sprawdź `residuals`, przy `unknown` sprawdź `inspection_errors`. Błąd inspekcji nie potwierdza braku zasobu. |
| `runtime_mode` | Tryb `prepared` oznacza przygotowanie worktree, `test` aktywację samego TEST, a `full` aktywację DEV. W trybie `full` TEST mógł jeszcze nie być uruchamiany. Ostatnią inicjalizację TEST sprawdź w `initialization.test`, a bieżącą gotowość przez `test-readiness`. Zatrzymanie usług zachowuje tryb. |
| `test_stack` | Opisuje tylko TEST. Jeśli działa wyłącznie TEST, zarówno `environment`, jak i `test_stack` mogą mieć wartość `running`. Przed użyciem DEV sprawdź go oddzielnie. |
| `initialization.dev`, `initialization.test` | `ready` oznacza ukończenie ostatniego przebiegu. Przy `failed` lub pozostawionym `in-progress` sprawdź `stage`, `lastFailedStage` i `log`. Brak wpisu nie potwierdza sukcesu. |

Wynik `ls` zawiera listę `environments`. Polecenie `resolve` zwraca opis
wybranego środowiska. Przy braku jednoznacznego wyboru sprawdź `ambiguous`
i `candidates` w JSON, nawet jeśli kod zakończenia jest niezerowy.
Znaczenie pól planu opisują [lokalne plany issue](#lokalne-plany-issue).
Odczytaj również kod zakończenia. Przykładowo `test-readiness` wypisuje
`ready` albo `stale`. Oba wyniki oznaczają udany odczyt. Tylko pierwszy
potwierdza gotowość. `initialization-state` również zwraca tekst.

### Git i postęp operacji

Po `prepare` lub `up` odczytaj pola `fetch`, `sync`, `rebase` i `reason`
w obiekcie `git_update`. Przy `dirty_worktree` pole `files` wskazuje lokalne zmiany.
Przy `remote_diverged` porównaj obie historie przed wypchnięciem zmian.
Przy `fetch_failed` nie zakładaj aktualności lokalnych referencji.
Sprawdź też `force_with_lease_may_be_needed`. Polecenie nie wykonuje push.

Poniższy przykład pokazuje udany rebase i późniejszy błąd aplikacji.

```json
{"git_update":{"sync":"not_needed","rebase":"rebased","continued":true},"error":"Application did not respond"}
```

`continued` dotyczy przejścia z etapu Git do konfiguracji. O wyniku całego
polecenia rozstrzyga kod zakończenia. Przy konflikcie rebase sprawdź
`restored` i `head_after`. Wycofanie rebase zachowuje wcześniejszy fast-forward.

`--move-changes` wymaga zgody i czystego docelowego worktree, gdy są zmiany
do przeniesienia. Po konflikcie sprawdź oba katalogi i wskazany stash.
Jeśli zastosowanie zmian jest niepewne, nie stosuj stasha drugi raz.

CLI wypisuje zdarzenia faz oznaczone `[env]` na stderr, chyba że ustawiono
`MULTIENV_QUIET=1`. Polecenie `template build` wypisuje na stdout najpierw
zdarzenia budowy (po jednym obiekcie JSON w wierszu), a po sukcesie
wielowierszowy raport JSON z polami `commit` i `templates`. W automatyzacji
odczytuj zdarzenia i raport oddzielnie.

W logu łącz początek i koniec fazy po `id`. Nie dodawaj czasu zagnieżdżonych etapów
do czasu całej operacji. `lock-wait` oznacza oczekiwanie
na blokadę, a `database-preparation-slot-wait` na miejsce do przygotowania
bazy. Sprawdź równoległe operacje. Nie usuwaj plików blokad.

## Ponowne użycie zależności

| Co widać | Co sprawdzić |
|---|---|
| Pominięcie lokalnego etapu | Zgodne wejścia, opcje, środowisko wykonania i wymagane wyniki pozwalają zachować poprzedni sukces. Kontrola podstawowych plików nie wykrywa dowolnej zmiany wewnątrz pakietu. |
| Próba odtworzenia w nowym worktree | Dla pustych katalogów docelowych silnik może użyć zgodnego wyniku z tej samej instalacji. Sprawdź wynik i aktualne potwierdzenie etapu. Sama faza `*-artifact-restore` potwierdza próbę. |
| Próba uruchomienia instalatora | Faza `*-execute` może nastąpić także po nieudanej próbie odtworzenia. Sprawdź wynik fazy i komunikat błędu. Zajęta blokada lub niezgodna generacja zapisu mogą zatrzymać próbę przed startem instalatora. Aby ustalić powód ponownej instalacji, sprawdź zmiany obrazu, opcji, wejść i poprzedniego etapu oraz ostatni ręczny zapis. |

Przy [ręcznym zapisie](#ręczny-zapis-zależności) przerwanie po unieważnieniu
wyniku wymaga ponownego sprawdzenia etapu i jego następców. Najpierw upewnij
się, że proces zapisujący zakończył pracę. Potem ponów inicjalizację właściwego
stosu. Dla `ownershipDirectories` silnik naprawia potwierdzoną niezgodność
właściciela i sprawdza wynik. Przy błędzie odczytu metadanych przywróć dostęp
do wskazanej ścieżki przed ponowieniem.

## Indeks i sesje narzędzi

Przy włączonym CMM sprawdź `index` w wyniku `resolve`. Aplikacja może już
działać, gdy indeks czeka w kolejce (`queued`) lub powstaje (`building`).
Przy `deferred` sprawdź trwające operacje na środowisku. Przy `failed`
ustal przyczynę przed ponowieniem. Nie uruchamiaj ręcznie `index-build`.

Zwykła aktywacja może zachować sesję z gotowym indeksem. Multienv
kontroluje start procesów. Obsługę żądań w otwartej sesji określa klient.
`down` i `destroy` zatrzymują zarządzane procesy narzędzi danego worktree,
również odłączone procesy potomne rozpoznane po danych uruchomienia.
Gdy trwa `index-stop`,
sprawdź log operacji i status narzędzia. Jeśli silnik nie potwierdzi
zakończenia procesów, zachowaj ich dane i wyjaśnij przeszkodę.

## Bezpieczne ponowienie operacji

Po przerwaniu odczytaj `resolve` i log. Ponawiaj operację w granicach
[udzielonej zgody](../SKILL.md#zatrzymanie-i-usuwanie). Nie dopisuj
brakujących potwierdzeń i nie dodawaj `--force` w celu obejścia odmowy.

| Objaw | Bezpieczny następny krok |
|---|---|
| Przerwana kopia bazy | Po potwierdzeniu właściciela i zakończenia pracy ponów właściwą aktywację. `reset-db --incomplete` dotyczy tylko niedokończonych kopii. W wyniku `recovered` lista `databases` wskazuje cele do ponownego przygotowania, a `preserved` zachowane bazy. `nothing to recover` oznacza brak kopii do uzgodnienia. |
| Baza ma stan `credentials-pending` | Sprawdź ustawienia połączenia i log. Stan bazy `ready` potwierdza połączenie danymi aplikacji. Osobno sprawdź migracje i wynik inicjalizacji stosu. |
| Brak dziennika lub niepewny wynik kroku zmieniającego dane | Zatrzymaj zapisy. Sprawdź [historię generacji](#kroki-wymagające-historii-generacji) i zastosuj instrukcję odzyskiwania danych projektu. |
| Utrata odpowiedzi po publikacji szablonu | Sprawdź `template ls` i log. Przy ponowieniu silnik sprawdzi zasoby publikacji. Ostrzeżenie o sprzątaniu po publikacji samo w sobie nie wymaga usunięcia szablonu. |
| TEST po zmianie modelu Compose | Sprawdź `test-readiness`. Przy `stale` zweryfikuj pliki i własność zasobów. Po usunięciu przyczyny ponów dozwoloną aktywację TEST. |
| `removal incomplete` | Sprawdź pozostałości. Przed ponowieniem `destroy` oceń nową pracę, zmiany gałęzi i nowe zasoby. Poprzednia zgoda nie obejmuje zmian powstałych po ocenie. |
