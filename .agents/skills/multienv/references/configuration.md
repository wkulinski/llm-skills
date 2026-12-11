# Konfiguracja multienv w projekcie

CLI ładuje `.agents/config/multienv.json` z checkoutu zarządzającego. `--config`
rozwiązuje ścieżkę od checkoutu wywołującego. Wszystkie deklarowane ścieżki są
względne wobec projektu, bez segmentów `..`. Poszczególne rodzaje konfiguracji
poniżej określają, którego checkoutu dotyczą.

## Minimalny manifest

```json
{
  "version": 1,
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
zaufany moduł `hooks.module` z checkoutu zarządzającego i sprawdza eksporty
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

## Tożsamość i funkcje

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
| `templates.kinds[kind].migrationPaths`, `.seedPaths` | Wyrażenia regularne ścieżek migracji i uporządkowane obiekty `{path, optional?}` wejść seed, używane do odcisku klucza publikacji w Git. |
| `migrationPaths` | Wyrażenia regularne ścieżek zmienionych migracji w diffie gałęzi issue, używane przy decyzji, czy nową bazę wolno skopiować z publikacji. Dodanie nowego pliku migracji, który można wykonać na kopii, pomija tę przesłankę. |
| `edge.composeFile`, `.projectName`, `.service`, `.stateVolume`, `.network` | Osobny model Compose z usługą Tailscale, dokładną nazwą projektu, fizycznym wolumenem stanu i siecią. |
| `edge.configDirectory`, `.configEnvironment` | Katalog pod checkoutem zarządzającym i zmienna wskazująca go do montowania w Compose. |
| `edge.webAlias`, `.webPort` | Nazwa celu proxy, z opcjonalnymi `{issue}` i `{alias}`, oraz port celu w kontenerze. |

## Polecenia i dowody instalatorów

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
wersję i strukturę manifestu przed odczytem modułu w checkoucie zarządzającym.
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
zapisem. Krok przerwany przed zapisem może wykonać się ponownie, dlatego jego
polecenie musi obsłużyć powtórzenie. Silnik stosuje tę inicjalizację do
starszej pustej bazy tylko po potwierdzeniu z rejestru, że aplikacja jeszcze
nie uzyskała do niej dostępu. Pełny reset tworzy nową generację. W `templateSeed`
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

`features.plans` włącza odczyt planów z `docs/plans/` oraz wskaźnika
`var/agent/plan-execute/last-plan.txt`. `resolve --with-plan` pokazuje pierwszy
otwarty pakiet planu. `destroy` bez `--force` chroni worktree z otwartym pakietem
i odmawia, gdy potrzebnego dowodu z GitHuba nie uda się odczytać.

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
`resolve_tool_cmd` (ustawienie `BIN_PATH` lub `PATH`). Przygotowanie
worktree kolejkuje CMM przez CLI skilla. Gdy ścieżka worktree jest za długa
dla gniazda CMM, silnik używa krótszego katalogu procesu z trybem `0700` pod
`/tmp`. Dane indeksu pozostają w worktree, a `destroy` usuwa katalog procesu
po jego zatrzymaniu. Dla Phpactora wymagana jest
`.phpactor.json` w worktree, której zaufanie trafia do jego rejestru XDG.

Klient MCP uruchamia `agent-tool cmm` lub `agent-tool serena` przez CLI skilla
z katalogiem roboczym przygotowanego worktree. Serena wiąże jego ścieżkę podczas
startu. Phpactora uruchamia `agent-tool phpactor`. Odczyt efektywnej konfiguracji
jest dostępny jako `agent-tool phpactor -- config:dump --config-only`. Inne
polecenia Phpactora podaj po `--` i wykonuj w przygotowanym worktree.
Argumenty globalne CLI podaj przed `--`. Hooki dowodów otrzymują efektywną
deklarację kroku jako `evidence`, również po wybraniu innego `--config`.

Zwykła aktywacja zachowuje sesje Sereny i Phpactora w projekcie bez CMM.
Zatrzymanie, usuwanie lub odzyskanie przerwanej operacji wciąż może zamknąć
sesje. Po błędzie usuń przyczynę i ponów właściwe polecenie cyklu życia.
Po udanym zakończeniu ponownie uruchom klienta narzędzia. Celowa blokada
nowych sesji chroni środowisko podczas odzyskiwania.

Przed aktywacją silnik odczytuje próg `ENV_MEMORY_WARN_MB` z
`<worktreesDirectory>/state/config.env` w checkoucie zarządzającym.
Domyślnie ostrzega poniżej 2048 MiB dostępnej pamięci. Zapisany stan edge
w tym samym pliku zmieniają polecenia `edge enable` i `edge disable`.

[Publiczne polecenia i cykl życia](../SKILL.md).
