# Konfiguracja multienv w projekcie

CLI ładuje `.agents/config/multienv.json` z checkoutu zarządzającego. `--config`
rozwiązuje ścieżkę od checkoutu wywołującego. Wszystkie deklarowane ścieżki są
względne wobec projektu, bez segmentów `..`. Poszczególne rodzaje konfiguracji
poniżej określają, którego checkoutu dotyczą.

Na Linuksie potrzebujesz Node.js 22+, Git, `flock`, Docker z Compose v2 oraz
zalogowanego `gh`. `features.cmm`, `features.serena` i `features.phpactor`
wymagają odpowiednio `codebase-memory-mcp`, `serena` i `phpactor` z checkoutu
zarządzającego, przez `BIN_PATH` lub `PATH`. Phpactor używa konfiguracji
`.phpactor.json` w worktree, a Tailscale działa przez zadeklarowaną usługę Compose.

```bash
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" init-config
# Uzupełnij plik zgodnie z rzeczywistym stosem projektu.
node "$SKILLS_ROOT/multienv/scripts/cli.mjs" check-config
```

`init-config` kopiuje [neutralny szablon](../templates/multienv.dist.json) do
wybranego pliku i odmawia nadpisania istniejącego. `check-config` odczytuje JSON,
sprawdza narzędzia i autoryzację GitHub, renderuje lokalne oraz CI warianty Compose
dla aktywnych rodzajów stosu i sprawdza model edge. Do renderowania używa
tymczasowych kopii deklarowanych plików środowiska. Nie uruchamia poleceń
projektu. Przygotuj pliki wejściowe Compose, których później użyje `prepareFiles`,
przed sprawdzeniem. [Przykładowy projekt](../examples/project/README.md).

## Tożsamość i funkcje

| Pole | Znaczenie |
| --- | --- |
| `version` | Wersja formatu, obecnie `1`. |
| `_comment` | Opcjonalny komentarz tekstowy w obiektach konfiguracji. |
| `git.baseRef`, `git.branchPrefix`, `git.branchName` | Zdalna gałąź bazowa `origin/…`, prefiks i wzór gałęzi issue. `branchName` zawiera `{issue}` i `{slug}`. Slug pochodzi z tytułu issue. |
| `worktreesDirectory` | Katalog worktree i wspólnego stanu w checkoucie zarządzającym. |
| `namespace`, `marker`, `labelPrefix`, `attemptEnvironment` | Przestrzeń nazw projektu, katalog znacznika ukończenia na wolumenie, prefiks etykiet Docker zakończony kropką i zmienna identyfikująca próbę szablonu. |
| `maxIssue` | Górna granica numeru issue, zgodna z zakresem portów. |
| `names.envAlias`, `names.projectBase`, `names.projectName` | Wzór nazwy worktree z `{issue}`. Baza projektu z `{issue}` lub `{alias}`. Nazwa Compose z `{kind}` oraz identyfikatorem issue, np. `{projectBase}-{kind}`. |
| `names.templateVolumeName` | Wzór wolumenu publikacji, zawiera `{kind}` i `{key}`. |
| `names.localAddress`, `names.tailnetAddress` | URI środowiska. Dostępne są `{issue}`, `{alias}`, `{port.<nazwa>}`. Adres tailnet wymaga także `{nodeName}`. |
| `ports.base`, `ports.issueStep`, `ports.offsets` | Port oblicza się jako `base + issue * issueStep + offsets[nazwa]`. |
| `ports.dev`, `ports.test` | Nazwy portów sprawdzanych przed aktywacją rodzaju. |
| `features.dev`, `features.test`, `features.templates`, `features.edge` | Dostępność aktywacji DEV/TEST, katalogu szablonów i usług edge. |
| `features.cmm`, `features.serena`, `features.phpactor`, `features.plans` | Dostępność prywatnych narzędzi i rozwiązywania planów issue. |
| `features.github` | Tolerowane pole wcześniejszych deklaracji. GitHub jest częścią publicznego przepływu niezależnie od tej wartości. |
| `launcherName` | Opcjonalna nazwa polecenia konsumenta podawana we wskazówkach CLI. |

## Stos Compose i workspace

Pola z sufiksem `[kind]` definiuje się osobno dla `dev` i `test`.

| Pole | Znaczenie |
| --- | --- |
| `stack.composeFiles[kind].local`, `.ci`, `.edge` | Uporządkowane pliki modelu lokalnego, CI oraz pliki dokładane przy włączonym edge. Ścieżki dotyczą checkoutu stosu. |
| `stack.environmentFiles[kind]`, `stack.unsetEnvironment` | Kolejne pliki środowiska Compose i nazwy zmiennych usuwanych z odziedziczonego środowiska procesu. |
| `stack.profiles[kind]` | Profile stosu zadeklarowane dla danego rodzaju. |
| `stack.services[kind].database`, `.application`, `.web` | Usługi pełniące role bazy, aplikacji i serwera WWW. Kilka ról może wskazywać tę samą usługę. Aplikacja i baza muszą współdzielić dokładnie jedną sieć. |
| `stack.volumes[kind]`, `stack.sharedVolumes`, `stack.sharedNetworks` | Prywatne klucze wolumenów Compose dla rodzaju oraz fizyczne nazwy zasobów współdzielonych, zachowywanych przy sprzątaniu issue. |
| `stack.imageEnvironment[kind]` | Zmienna służąca do przekazywania tagu obrazu do Compose. |
| `stack.imageTag[kind]`, `stack.imageInputs[kind]` | Wzór tagu z `{kind}` i opcjonalnie `{hash}`, którego wejścia są ścieżkami w worktree. Stały tag jest dozwolony. |
| `stack.readiness[kind]` | Adres gotowości z `{issue}`, `{alias}` i `{port.<nazwa>}`. DEV sprawdza HTTP, a publiczna gotowość TEST opiera się na zapisanym modelu i działających usługach. |
| `workspace.copy`, `workspace.copyIfMissing`, `workspace.links[]` | Ścieżki kopiowane z zarządcy oraz dowiązania `{source, target}` tworzone dla brakujących celów. |
| `workspace.environmentFiles[]` | Każdy element ma `path` i `template`. Silnik aktualizuje zadeklarowane pary `KLUCZ=wartość` i zachowuje pozostałe wpisy. Dostępne zmienne to `{issue}`, `{title}`, `{alias}`, `{projectBase}`, `{edgeEnabled}`, `{appImage}`, `{appImageTest}`, `{defaultUri}`, `{runtimeMode}` oraz `{port.<nazwa>}`. |
| `workspace.generatedDirectories` | Katalogi mogące wyłącznie zawierać dane generowane, pomijane w dowodzie katalogu przed usunięciem. Silnik już zarządza `var/agent`. |

## Bazy, publikacje i edge

| Pole | Znaczenie |
| --- | --- |
| `database.driver` | `postgresql`. Obowiązkowy przy DEV, TEST lub szablonach. |
| `database.kinds[kind].volumeKey`, `.mountPath` | Prywatny klucz wolumenu w modelu Compose oraz bezwzględna ścieżka montowania, domyślnie `/var/lib/postgresql`. |
| `database.kinds[kind].application` | `role`, `database`, `host`, `port` i `passwordEnvironment`, czyli zmienna z konfiguracji usługi aplikacji. Silnik weryfikuje połączenie TCP z właściwym wolumenem, adresem i sesją. |
| `database.kinds[kind].template` | `role`, `database`, `passwordEnvironment`. Hasło budowy idzie ze środowiska procesu. |
| `templates.projectName`, `templates.imageTag` | Wzór projektu budowy z wymaganym `{key}` i opcjonalnym `{kind}` lub `{commit}`. Tag obrazu aplikacji budowy zawiera `{commit}` i `{kind}`. |
| `templates.kinds[kind].composeFile`, `.seedComposeFile` | Z pierwszego pliku z drzewa Git silnik czyta literalny tag PostgreSQL. Opcjonalny drugi plik deklaruje usługi zasiewania, które wykonuje `templateSeed`. Nie może dodawać publicznych portów, obcych sieci ani lokalnych wolumenów w stosie budowy. |
| `templates.kinds[kind].migrationPaths`, `.seedPaths` | Wyrażenia regularne ścieżek migracji i uporządkowane obiekty `{path, optional?}` wejść seed, używane do odcisku klucza publikacji w Git. |
| `migrationPaths` | Wyrażenia regularne ścieżek zmienionych migracji w diffie gałęzi issue, używane przy decyzji o zimnej bazie. |
| `edge.composeFile`, `.projectName`, `.service`, `.stateVolume`, `.network` | Osobny model Compose z usługą Tailscale, dokładną nazwą projektu, fizycznym wolumenem stanu i siecią. |
| `edge.configDirectory`, `.configEnvironment` | Katalog pod checkoutem zarządzającym i zmienna wskazująca go do montowania w Compose. |
| `edge.webAlias`, `.webPort` | Nazwa celu proxy, z opcjonalnymi `{issue}` i `{alias}`, oraz port celu w kontenerze. |

## Polecenia i dowody instalatorów

Każdy wpis `commands[]` ma `id`, `operation`, `mode`, `completion` oraz `resume`.
`kind` może ograniczać wywołanie do `dev` lub `test`, a `when: "cold"` ogranicza
do zimnej bazy operacje zależności, `prepareDatabase` i `templateSeed`.

| Pole | Znaczenie |
| --- | --- |
| `operation` | `prepareWorkspace`, `prepareFiles`, `environmentFiles`, `ensureImage`, `initializeCaches`, `devDependencies`, `testDependencies`, `migrateDatabase`, `prepareDatabase` lub `templateSeed`. Kroki tej samej operacji zachowują kolejność. |
| `mode: "host"`, `args`, opcjonalne `env` | Program i argumenty oraz zmienne procesu uruchamianego w worktree. |
| `mode: "service"`, `service`, `args`, opcjonalne `action`, `user`, `env` | Usługa i argumenty, `exec` lub jednorazowe `run`, użytkownik i przekazywane zmienne. |
| `mode: "hook"`, `hook`, `hooks.module` | Nazwa eksportu funkcji z modułu zaufanego przez checkout zarządzający. |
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
oraz `assertActive()`. Hook dowodu otrzymuje też `root` i `runtime` faktycznego
instalatora. Hook zasiewania ma `issue: null`, rodzaj publikacji oraz
`compose` tymczasowego projektu. Oczekuj na wywołania. Po zwolnieniu kontekstu
nie można uruchamiać nowych operacji. Wyjątek zatrzymuje krok, a silnik czeka na
już rozpoczętą pracę, zanim zwolni blokadę.

[Publiczne polecenia i cykl życia](../SKILL.md).
