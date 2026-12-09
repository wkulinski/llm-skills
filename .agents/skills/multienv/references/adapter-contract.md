# Kontrakt adaptera multienv — API v1

To jest kanoniczny kontrakt granicy między silnikiem multienv a projektem.
Dokumentacja konsumenta opisuje wyłącznie jego konfigurację i mapowanie operacji.
Kod źródłowy adaptera należy do projektu; instalacja skilla nie jest jego stanem.

## Zgodność i deklaracje

Adapter eksportuje `adapter` z `apiVersion: 1`, `operations`, `integrations`
i `steps`. Silnik otrzymuje konfigurację osobno przez
`createEngine(adapter, {managementRoot, callerRoot, configuration})`.
`configuration` musi pochodzić z `normalizeConfiguration` albo `loadConfiguration`
modułu `_shared/scripts/multienv/config.mjs`. Zwykły obiekt JSON nie jest
wystarczający. CLI wczytuje plik przed importem adaptera i utworzeniem stanu.

Konfiguracja JSON `version: 1` definiuje Git, katalog worktree, przestrzeń nazw,
etykiety, wzory nazw, wzór portów, funkcje, stos, workspace, polecenia i wiązania
bazy. `init-config` kopiuje neutralny szablon wyłącznie przy braku pliku.
Nazwy i funkcje nie są już pobierane z adaptera. Wewnętrzny obiekt przekazywany
pozostałym modułom silnika łączy operacje adaptera z wstrzykniętą konfiguracją;
nie jest drugim wejściem konfiguracji konsumenta.

`git.branchName` ma dokładnie jedną zmienną `{issue}` i `{slug}`; stały prefiks
przed numerem musi zgadzać się z `git.branchPrefix`. Tego samego wzoru silnik
używa przy tworzeniu i wyszukiwaniu gałęzi lokalnych oraz `origin`, także po
zmianie tytułu. `names.envAlias` zawiera dokładnie jedno `{issue}` i opisuje jeden
katalog; ta sama reguła określa ścieżkę worktree, blokadę indeksu i odczyt numeru
issue z dysku.

`ports` definiuje `base + issue * issueStep + offsets[name]` oraz listy nazw dla
DEV i TEST. Konfiguracja odrzuca kolizje; pełna mapa portów dla wskazanego issue
jest sprawdzana przed utworzeniem zasobów. Granica `maxIssue` dotyczy numeru;
nie gwarantuje zmieszczenia wszystkich portów. `stack.sharedVolumes` i
`stack.sharedNetworks` wyliczają dozwolone zasoby współdzielone; sam atrybut
`external` nie daje uprawnienia do dowolnego zasobu.

`features` zawiera jawne wartości logiczne `dev`, `test`, `templates`, `edge`,
`cmm`, `serena`, `phpactor`, `github` i `plans`. Indeksowanie jest dostępne, gdy
włączono którąś z trzech funkcji narzędziowych. Włączony stos wymaga wiązania
PostgreSQL, szablony wymagają deklaracji budowy, a edge osobnego pliku Compose
i parametrów stosu. Jeśli zapisane ustawienia nadal włączają edge, a konfiguracja
ma `edge: false`, `list` i `resolve` pomijają tę integrację i zwracają ostrzeżenie;
aktywacja odmawia przed przygotowaniem Git i stosu. Projekt może wymagać planów
i dowodu GitHuba jako warunku ochrony pracy przy usuwaniu.

`commands[].evidence` deklaruje `inputs` (`path` i opcjonalne globy nazw plików
`include`), `readyFiles`, `sharedDirectories`, `allowedSymlinkTargets`,
`environmentPrefixes`, `ownershipDirectories` i `wrappers` (`path`, `marker`).
Opcjonalne `qualificationHook` i `readinessHook` wymagają `hooks.module`.
Silnik odczytuje pliki gotowości zależności TEST; zapis i weryfikacja dowodów
instalatorów należą do kolejnego etapu migracji (WP6). Pozostałe integracje
adaptera pozostają wykonawcą do ich przeniesienia. Format stanu i wersja magazynu indeksu
`2` pozostają bez zmian; JSON nie pozwala nadpisać wersji magazynu.

## Kontekst i operacje

Operacja otrzymuje jawny obiekt kontekstu. Zależnie od operacji zawiera on:

- `paths`: ścieżki zweryfikowanego checkoutu zarządzającego;
- `worktree`, `issue`, `kind`: projekt docelowy i rodzaj stosu;
- `owner`, `generation`: trwałego właściciela oraz potwierdzoną generację;
- `assertActive`: kontrolę anulowania i nadal posiadanych lease;
- parametry stosu, np. `image`, `images`, `edgeEnabled`, `nodeName`, `log`,
  `title`, `runtimeMode` albo `cold`.

Operacja nie wyprowadza projektu ani prywatnych katalogów z lokalizacji skilla.
Kontekst bez infrastruktury, np. do odczytu planów lub przygotowania plików,
nie wymaga fikcyjnej generacji zasobów. Operacje działające na istniejącym
zasobie wymagają potwierdzonego właściciela i aktualnej generacji przed skutkiem.

| Operacja | Wejście dodatkowe | Wynik / warunek powodzenia |
|---|---|---|
| `readPlans(context)` | docelowy worktree i issue | Wpisy planów z treścią potrzebną do oceny niezakończonych WP |
| `github(context, args)` | argumenty CLI (odczyt oraz przypisanie issue do użytkownika) | Wynik procesu; silnik rozróżnia brak dowodu i potwierdzony wynik; wywoływane wyłącznie przy `github: true` |

`integrations` udostępnia nazwane funkcje projektu dla szablonów i edge.
Właściciel operacji określa parametry domenowe; lifecycle, katalogi, lease,
zatwierdzanie usunięcia i zapis rejestru pozostają po stronie koordynatora.
Adapter może chronić własne artefakty zależności istniejącymi blokadami ich
pisarzy, ale nie przejmuje issue lease ani rejestru środowisk.

## Kroki, ukończenie i wznowienie

`step(id, action)` pochodzi od silnika. `steps[id]` opisuje warunek ukończenia
i sposób wznowienia. Identyfikator jest stabilny; wersjonowanie API nie zmienia
UUID istniejącej instalacji. Koordynator zapisuje zamiar przed skutkiem,
a checkpoint ukończenia po potwierdzonym skutku. Błąd pozostawia krok
nieukończony. Sama obecność pliku, kontenera lub autoloadera nie dowodzi sukcesu.

Powtórzenie używa istniejącej polityki właściciela etapu, bez nowych timeoutów
lub retry. Istotne granice to utworzenie zasobu przed checkpointem, wykonanie
instalatora przed publikacją evidence oraz start Compose przed potwierdzeniem
gotowości. Po przerwaniu koordynator uzgadnia rzeczywistą generację i zachowane
dowody. Nie ponawia niezaplanowanego skutku na podstawie samej nazwy zasobu.

## Własność, porty, anulowanie i błędy

Kandydatów wyszukuje się szeroko, również według dawnych etykiet i nazw projektu.
Uprawnienie do mutacji wymaga instalacji, issue, rodzaju, roli i generacji.
Legacy wymaga lokalnego dowodu tej samej generacji. Numer issue ani przestrzeń
nazw nie są dowodem własności. Inspekcja zakończona błędem nie dowodzi braku.
Przed Compose należy sprawdzić również usługi dołączane automatycznie, osierocone
kontenery oraz sieci i wolumeny wskazane przez efektywny model. Zestaw celów
sprawdza się ponownie bezpośrednio przed skutkiem i przy każdym ponowieniu.
`exec` nie tworzy usług zależnych i nie usuwa osieroconych zasobów: kontroluje
wybrany istniejący kontener oraz jego zamontowane wolumeny. Operacje zmieniające
zasoby projektu sprawdzają pełne domknięcie swoich celów.

Sonda portu nie rezerwuje go. Dotyczy tylko portów aktywowanego rodzaju stosu;
wyłączenie własnego zajętego portu wymaga potwierdzenia aktualnej generacji.
Konflikt przy faktycznym bind daje `COMPOSE_PORT_CONFLICT` z pierwotnym błędem
w `cause`. Koordynator zachowuje checkpoint błędu i uzgadnia zasoby sprzed
próby oraz zasoby nowo utworzone. Może usuwać tylko potwierdzone, własne,
nowe i nieaktywne zasoby; zachowuje istniejące dane i obcych właścicieli.
Niepotwierdzone pozostałości są zapisane jawnie i blokują niebezpieczne
ponowienie. Ponowienie nie wymaga agresywnego rollbacku ani kasowania danych.

`assertActive()` zatrzymuje nowe skutki po anulowaniu lub utracie lease.
Porządkowanie po anulowaniu nadal wymaga ważnych lease i aktualnego dowodu
własności. Utrata lease nie daje prawa do dalszego sprzątania. Wyjątki zachowują
przyczynę; nie są zamieniane na puste wyniki, ukończone kroki lub gotowy stos.

## Fabryka silnika i zależności liściaste

`_shared/scripts/multienv/engine.mjs` eksportuje
`apiVersion = 1` oraz
`createEngine(adapter, {managementRoot, callerRoot, configuration})`.
Resolver konsumenta sprawdza eksport wersji przed ładowaniem fasad i mutacjami.
Oba katalogi są jawne;
fabryka potwierdza ich wspólny Git common-dir i rejestrację worktree przed
utworzeniem katalogów stanu. Położenie instalacji nie wyznacza konsumenta.
Do testów można przekazać opcjonalną funkcję procesu `execute` w opcjach fabryki.
Zastępuje ona wyłącznie uruchamianie procesu; kontrola własności i generacji
pozostaje w silniku. Domyślne wykonanie zachowuje blokady i obsługę sygnałów.
Wynik zawiera `apiVersion`, `configuration`, `paths`, `callerRoot`, `modules` i
`run(command, ...args)`. `modules.lifecycle` udostępnia te same operacje oraz
pomocnicze funkcje dla cienkich fasad konsumenta. Polecenia mają nazwy eksportów lifecycle, np.
`prepare`, `testStart`, `testStop`, `resolve`, `destroy` i `gc`.
`run("resolve")` oraz `run("resolve", null)` wykonują ten sam automatyczny
wybór. Odczyty `resolve` i `list` zwracają lokalny wynik także przy awarii
sprawdzania zdalnej gałęzi na potrzeby podpowiedzi GC; pole `warnings` opisuje
niepełną listę `cleanup_candidates`. Usuwanie nadal wymaga potwierdzonej
historii: lokalny HEAD musi być osiągalny z bieżącego SHA gałęzi uzyskanego
z serwera. Nieaktualny albo brakujący lokalny ref `origin` nie zastępuje dowodu.
Launcher i wybór instalacji należą do osobnego pakietu integracji.

Bezpośrednie CLI skilla przyjmuje `--adapter <module.mjs>` oraz
`--management-root <main-checkout>`. Moduł eksportuje opisany wyżej `adapter`.
`--caller-root` jest opcjonalny; bez niego root konsumenta pochodzi z najbliższego
`.git` względem katalogu procesu. Względną ścieżkę adaptera rozwiązuje się
w tym roocie. Pomoc działa poza repozytorium. Tłumaczenie nazw CLI na `run`
oraz format odpowiedzi są w `_shared/scripts/multienv/cli.mjs`; polecenia
specyficzne dla projektu pozostają we własnym launcherze konsumenta.

Konfiguracja API v1 zawiera także jawne `assertIssue`, `naming` (funkcje nazw,
adresów i polityki zmian migracji), `volumeNames` per DEV/TEST,
`indexStorageVersion`, `attemptEnvironment`, `templateVolumeName` oraz
`targetsTemplateProcess`. Przy `templates: true` fabryka wymaga funkcji
`naming.migrationChanges`, `templateVolumeName` i `targetsTemplateProcess`.
`attemptEnvironment` jest poprawną nazwą zmiennej środowiskowej, wspólną dla
uruchamiania i odnajdywania pomocników, także przy odzyskiwaniu uprawnień.
`requiredCapabilities` wymienia możliwości, których
konsument nie pozwala wyłączyć; Collecta wymienia tutaj `plans` i `github`.
`volumeNames` jest prywatną listą dopuszczonych nazw logicznych wolumenów,
nie uprawnieniem do zasobów obcego właściciela. Namespace etykiet i marker
pochodzą z istniejącej konfiguracji, bez zmiany formatu zachowanego stanu.

Przygotowanie workspace i plików środowiska oraz polecenia budowy obrazu,
cache, zależności i migracji należą do silnika. Projekt deklaruje je w
`workspace` i `commands`; kontrakt trybów `host`, `service` i `hook` oraz
publicznego kontekstu hooka opisuje sekcja „Polecenia projektu i hooki”
w `../SKILL.md`. Adapter nie dostarcza operacji `prepareWorkspace`,
`prepareFiles`, `environmentFiles`, `ensureImage`, `initializeCaches`,
`devDependencies`, `testDependencies`, `prepareDatabase` ani `migrateDatabase`.
Dla bazy bez szablonów `changed` i `files` wynikają z zadeklarowanych wzorców
zmian migracji; polecenia przygotowania danych nie ustalają tego wyniku.

Pełny `resetDb` obejmuje obie bazy i wymaga `templates`, DEV, TEST oraz
skonfigurowanego polecenia `migrateDatabase` dla DEV. Brak deklaracji jest
odrzucany przed skutkami resetu. Silnik pod blokadą issue ponownie sprawdza
tryb `full` i tożsamość zarejestrowanego worktree przed pierwszym skutkiem.
Wariant `incomplete` uzgadnia wyłącznie nieukończone kopie i nie wymaga
polecenia migracji ani obu stosów.

`integrations` dostarcza pozostałe liściaste moduły projektu. Docker i Compose
oraz obsługa baz i szablonów są modułami silnika. Adapter nie dostarcza
grup `docker`, `database`, `templates` ani operacji
`compose`, `supportVolumes`, `imageTag` i `readiness`. Nazwy funkcji wymagane
przez zadeklarowane możliwości definiuje
`_shared/scripts/multienv/bindings.mjs`; silnik sprawdza je przed mutacjami.
Grupy to `edge`, `plans`, `phpactor`,
`agent_runtime`, `index_control` i `teardown_runtime`. Brak opcjonalnej
możliwości nie wymaga jej modułów. Kod CMM, konfiguracja Phpactora,
oraz integracje indeksowania nadal należą do modułów projektu. Wzorce ścieżek
migracji i uporządkowana lista wejść zalążka szablonu pochodzą z deklaracji.
Polecenia zalążka są krokami `templateSeed` dostarczonymi przez projekt.

Wywołanie `engine.run("templateBuild", commit, kind)` buduje lub odczytuje
publikację bez przygotowania issue. `templates.kinds.<kind>.composeFile` wskazuje plik w
drzewie commita, w którym zadeklarowana usługa bazy ma literalny obraz
PostgreSQL w blokowym YAML lub JSON. Opcjonalny `seedComposeFile` dodaje
usługi zasiewające pod tymczasowym projektem Compose, w sieci `default`.
Deklarowane w nim nazwane wolumeny muszą być zewnętrzne. Projekt podaje
hasło szablonu w zmiennej wskazanej przez `database.kinds.<kind>.template.passwordEnvironment`.
Kroki `templateSeed` dostają ścieżkę tymczasowego worktree, nazwę projektu
Compose w `projectName` oraz identyfikator próby w `templateAttempt`.

Weryfikacja hasła używa klienta PostgreSQL 16 lub nowszego z obrazu
potwierdzonego kontenera bazy. Proces kliencki łączy się z jednym wspólnym
segmentem sieci aplikacji i bazy. Hasło aplikacji pochodzi ze zmiennej
środowiskowej zadeklarowanej dla usługi aplikacji w modelu Compose.

Moduły wspólne są fabrykami ze wstrzykiwanymi zależnościami; dwa silniki
w jednym procesie nie mają globalnego aktywnego adaptera. Procesowe narzędzia
sygnałów i blokad zachowują jeden kontekst sygnałów procesu oraz oddzielne
lease w AsyncLocalStorage. Proces adaptera musi używać przekazanych narzędzi
silnika przy uruchamianiu chronionych potomków, aby zachować barierę close
przed zwolnieniem lease.

## Deklaracje stosu wykonywane przez silnik

`stack.composeFiles[kind]` zawiera listy `local`, `ci` i `edge`; wariant edge
jest dołączany wyłącznie dla włączonego edge. `stack.environmentFiles[kind]`
wymienia pliki `--env-file` w kolejności nakładania. Nieistniejące pliki są
pomijane. `stack.unsetEnvironment` usuwa wskazane odziedziczone zmienne przed
wywołaniem Compose, a `stack.imageEnvironment[kind]` wskazuje zmienną obrazu.
Lista `stack.profiles[kind]` wybiera dodatkowe profile przy starcie usług.

`stack.imageTag[kind]` jest tagiem z opcjonalnymi zmiennymi `{kind}` i `{hash}`.
Hash pochodzi z zadeklarowanych plików lub drzew `stack.imageInputs[kind]`;
dla jednego drzewa zachowuje algorytm dotychczasowego obrazu Collecty.
Budowanie brakującego obrazu wykonują skonfigurowane polecenia `ensureImage`;
po ich zakończeniu silnik potwierdza istnienie obrazu.
`stack.readiness[kind]` określa adres HTTP z numerem issue, aliasem i portami,
sprawdzany przez silnik przed uznaniem DEV za gotowy.

`database.kinds[kind]` wiąże rolę bazy z kluczem wolumenu i punktem montowania.
Pominięty `mountPath` przyjmuje domyślny katalog danych sterownika PostgreSQL.
Model Compose musi zawierać dokładnie jedno odpowiadające montowanie, a nazwa
fizycznego wolumenu musi należeć do prywatnego projektu issue. Dodatkowe wolumeny
nie otrzymują roli danych bazy. Przed kopiowaniem silnik potwierdza publikację
źródła, generację celu i brak podłączeń; źródło montuje wyłącznie do odczytu.
Montowanie istniejącego kontenera sprawdza przed zmianami, a nowego po jego
utworzeniu i przed kontrolą poświadczeń.

`workspace.generatedDirectories` określa katalogi pomijane w dowodzie katalogu
przed usunięciem worktree. Silnik dodatkowo pomija własne `.git`, `var/agent`
i `.serena/cache`; inne katalogi projektu wymagają jawnej deklaracji.
