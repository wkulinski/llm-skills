---
name: multienv
description: >-
  Wybiera i obsługuje izolowane środowiska issue w Git worktree z konfiguracji
  projektu. Przygotowuje pliki, uruchamia TEST lub DEV i sprząta środowiska.
  Użyj do operacji na środowiskach, nie zamiast implementacji ani QA aplikacji.
shared_files:
  - _shared/references/skill-structure-contract.md
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/multienv/commands.mjs
  - _shared/scripts/multienv/evidence.mjs
  - multienv/assets/dependency-writer.sh
  - _shared/scripts/multienv/hooks.mjs
  - _shared/scripts/multienv/config.mjs
  - multienv/templates/multienv.dist.json
  - _shared/scripts/multienv/cli.mjs
  - _shared/scripts/multienv/check-config.mjs
  - _shared/scripts/multienv/docker.mjs
  - _shared/scripts/multienv/postgresql.mjs
  - _shared/scripts/multienv/database.mjs
  - _shared/scripts/multienv/templates.mjs
  - _shared/scripts/multienv/template-key.mjs
  - _shared/scripts/multienv/engine.mjs
  - _shared/scripts/multienv/activation.mjs
  - _shared/scripts/multienv/checkpoints.mjs
  - _shared/scripts/multienv/compose.mjs
  - _shared/scripts/multienv/exec.mjs
  - _shared/scripts/multienv/git.mjs
  - _shared/scripts/multienv/initialization.mjs
  - _shared/scripts/multienv/lifecycle.mjs
  - _shared/scripts/multienv/lock.mjs
  - _shared/scripts/multienv/naming.mjs
  - _shared/scripts/multienv/ports.mjs
  - _shared/scripts/multienv/progress.mjs
  - _shared/scripts/multienv/registry.mjs
  - _shared/scripts/multienv/resource-attempts.mjs
  - _shared/scripts/multienv/resources.mjs
  - _shared/scripts/multienv/signals.mjs
  - _shared/scripts/multienv/github.mjs
  - _shared/scripts/multienv/plans.mjs
  - _shared/scripts/multienv/edge.mjs
  - _shared/scripts/multienv/agent-runtime.mjs
  - _shared/scripts/multienv/index-control.mjs
  - _shared/scripts/multienv/cmm.mjs
  - _shared/scripts/multienv/serena.mjs
  - _shared/scripts/multienv/phpactor.mjs
  - _shared/scripts/multienv/phpactor-cli.mjs
  - _shared/scripts/multienv/teardown-runtime.mjs
  - _shared/scripts/env-load.sh
  - _shared/scripts/task-plan/validate.mjs
  - _shared/scripts/task-plan/difficulty.mjs
  - _shared/scripts/artifact-path.mjs
  - _shared/scripts/file-process.mjs
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/model-hierarchy.mjs
  - _shared/scripts/multienv/teardown.mjs
---

# $multienv

Skill dostarcza silnik i CLI. Konfigurację projektu wczytuje z
`./.agents/config/multienv.json` (format `version: 1`). Silnik wykonuje Docker i Compose;
polecenia projektu wykonuje z konfiguracji. Wymaga Linuksa, Node.js, Gita,
`flock` oraz zalogowanego `gh`. Docker Compose obsługuje zadeklarowany stos.
Odczyt planów, Tailscale, Codebase Memory, Serena i Phpactor są wbudowanymi
integracjami włączanymi w konfiguracji.

Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`.

## Plik konfiguracji

Utwórz neutralny szablon na jawne polecenie:

```bash
node <skill_dir>/scripts/cli.mjs init-config
```

Polecenie zapisuje wyłącznie `./.agents/config/multienv.json`; istniejącego pliku nie
nadpisuje. Wszystkie funkcje w szablonie są wyłączone. Przed ich włączeniem
uzupełnij nazwy, porty, pliki Compose i wiązania bazy. CLI sprawdza konfigurację
przed załadowaniem hooków i utworzeniem stanu. Domyślna ścieżka dotyczy
checkoutu zarządzającego; `--config <file.json>` wybiera inny plik względem
roota wywołującego worktree.

Przed pierwszym uruchomieniem sprawdź konfigurację i dostępność narzędzi:

```bash
node <skill_dir>/scripts/cli.mjs check-config
```

Polecenie odczytuje JSON i modele Compose oraz sprawdza Docker, Git, `flock`
i narzędzia włączonych integracji. Renderuje deklarowane pliki środowiska
w katalogu tymczasowym. Nie uruchamia usług i nie tworzy stanu multienv.

Pliki Compose, dodatkowe pliki edge, pliki środowiska, profile, zmienne obrazu,
tagi i adresy gotowości deklaruje `stack`. Wiązanie `database.kinds` wskazuje
usługę, klucz wolumenu i cel montowania. Silnik sprawdza model Compose oraz
montowania istniejących kontenerów przed zmianą danych. Działający projekt
przykładowy z PostgreSQL, HTTP oraz konfiguracją DEV i TEST znajduje się
w `<skill_dir>/examples/project/`. [Pełna referencja konfiguracji](references/configuration.md).


### Integracje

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
Argumenty globalne CLI podaj przed `--`.

## Polecenia projektu i hooki

`commands` to uporządkowana lista kroków. Każdy krok ma `id`, `operation`,
`mode`, `completion` i `resume`. `operation` wybiera wywołanie:
`prepareWorkspace`, `prepareFiles`, `environmentFiles`, `ensureImage`,
`initializeCaches`, `devDependencies`, `testDependencies`, `migrateDatabase`,
`prepareDatabase` albo `templateSeed`. Opcjonalne `kind` ogranicza krok do
`dev` lub `test`; `when: "cold"` ogranicza polecenie zależności albo przygotowania
bazy do zimnej zmiany. Kroki danego wywołania zachowują kolejność z listy.
Podczas inicjalizacji rejestr zapisuje identyfikator przed wykonaniem kroku;
błąd zatrzymuje dalsze kroki i zapisuje `lastFailedStage`.

- `mode: "host"`: `args` zawiera program i argumenty, wykonywane w worktree.
- `mode: "service"`: `service` i `args` wskazują usługę i jej program;
  `action` wybiera `exec` (domyślnie) albo jednorazowe `run`. Opcjonalne `user`
  i `env` trafiają do kontenera. Silnik stosuje kontrolę własności Compose.
- `mode: "hook"`: `hook` wskazuje eksport funkcji z `hooks.module`.
  Silnik importuje wyłącznie jawnie wskazany moduł, którego rzeczywista ścieżka
  znajduje się w checkoucie zarządzającym. Brak eksportu zatrzymuje polecenie
  przed utworzeniem stanu lub zasobów. Moduł jest zaufanym kodem Node.js,
  uruchamianym z uprawnieniami procesu silnika.

Przykład deklaracji polecenia (wewnątrz `commands`):

```json
{
  "id": "prepare-local",
  "operation": "prepareFiles",
  "mode": "host",
  "args": ["make", "init.local"],
  "completion": "Local project files have been prepared.",
  "resume": "Run the command again."
}
```

W `args`, `env` i `user` można używać wartości `{issue}`, `{kind}`, `{alias}`,
`{projectBase}`, `{projectName}`, `{worktree}`, `{managementRoot}`, `{image}`,
`{appImage}`, `{appImageTest}`, `{defaultUri}` i `{port.<nazwa>}`. Zmienna musi
być dostępna w wywołującym kroku; argumenty trafiają bezpośrednio do procesu.

Hook ma sygnaturę `async function nazwa(context)`. `context` zawiera dokładnie
`issue`, `kind`, `step`, `worktree`, `managementRoot`, `log`, `variables`,
`run(command, args, options)`, `compose(args, options)` i `assertActive()`.
`run` zwraca `{code, stdout, stderr}`; `compose` korzysta ze strzeżonego stosu
wywołującego. Dla budowy współdzielonego szablonu `issue` wynosi `null`, a rodzaj
może wynosić `null`; właściciel budowy dostarcza tymczasowy stos, worktree i log.
Hook podczas inicjalizacji działa pod blokadą issue i po zapisie zamiaru kroku.
Powinien oczekiwać na uruchomione zadania; silnik czeka na nie również po błędzie
hooka. Zwracana wartość hooka jest ignorowana, wyjątek oznacza błąd kroku.
Po zakończeniu hooka jego kontekst nie przyjmuje nowych zadań.

`workspace.copy` kopiuje wskazane pliki lub katalogi z checkoutu zarządzającego,
`copyIfMissing` zachowuje istniejące pliki, a `links` tworzy brakujące dowiązania.
`workspace.environmentFiles` opisuje szablony wierszy `KLUCZ=wartość`;
zapis aktualizuje tylko zadeklarowane klucze i zachowuje pozostałe wpisy użytkownika.
Polecenie `prepareFiles` musi zapisać lokalne nakładki atomowo przed pierwszą
inspekcją Compose, również przy bezpośrednim `up`. Ich kolejność określa jedna
lista `stack.composeFiles[kind]`, wspólna dla inspekcji i uruchomień.

Szybka ścieżka TEST wymaga wszystkich plików `readyFiles` z deklaracji `evidence`
poleceń `testDependencies` oraz działających usług. Bez deklarowanych plików
albo gdy któregokolwiek brakuje, silnik przygotowuje bazę pełną ścieżką.
`dependency-invalidate <krok>` unieważnia dowody kroku i zadeklarowanych kroków
następujących po nim w bieżącym checkoucie. Polecenia instalacyjne w usłudze
korzystają z writera dostarczonego z wybraną instalacją skilla.

## Wybór projektu i środowiska

Użyj launchera projektu, jeśli konfiguracja deklaruje `launcherName`.
CLI skilla można też uruchomić bezpośrednio:

```bash
node <skill_dir>/scripts/cli.mjs --help
node <skill_dir>/scripts/cli.mjs resolve 42
```

Uruchamiaj z katalogiem roboczym konsumenta. CLI znajduje checkout wywołujący po
najbliższym `.git`, a checkout zarządzający po wspólnym katalogu Gita.
`--caller-root` wybiera checkout wywołujący, a `--management-root` pozwala
jawnie wskazać i sprawdzić checkout zarządzający. Instalacja skilla może
znajdować się poza projektem. Stan i konfiguracja zarządcy pozostają we wspólnym
checkoucie, a prywatne dane workflow we właściwym worktree.

Przed kontynuacją pracy nad issue wykonaj `resolve` z jego numerem. Gdy numer
nie wynika z polecenia, użyj `resolve`; dla kontynuacji planu `resolve --with-plan`.
Przy `ambiguous` przedstaw kandydatów i poproś o wybór, bez zgadywania. Kolejne
operacje wykonuj w zwróconym `worktree` i respektuj lokalną procedurę inicjalizacji
kontekstu. Samo rozstrzygnięcie katalogu nie uruchamia środowiska.

## Przygotowanie i aktywacja

- Praca bez infrastruktury oznacza `prepare <issue>` i stan `prepared`.
  Pozwala pracować nad plikami; nie aktywuje DEV ani TEST.
- `test-start <issue>` po przygotowaniu worktree uruchamia tylko TEST i ustawia tryb
  `test`. Polecenie `test-readiness <issue>` odczytuje bieżącą gotowość. Gdy
  konfiguracja lub usługi się zmieniły, zwraca `stale`.
- `up <issue>` uruchamia DEV i ustawia tryb `full`. TEST zaczyna pracę po
  `test-start` albo przy pierwszym dopuszczonym wejściu proxy na żądanie.
  Przejście do `full` zachowuje działający TEST. `down` zatrzymuje usługi,
  zachowując konfigurację trybu oraz wolumeny. `test-stop` zatrzymuje TEST.
- Przy niepustym `main_dirty` przed `prepare` lub `up` pokaż listę plików i zapytaj,
  czy zostawić zmiany w głównym checkoucie, czy przenieść do worktree issue.
  `--move-changes` użyj dopiero po wyborze przeniesienia. Nie przenoś zmian
  automatycznie i nie nadpisuj istniejącej pracy.
- Po każdym `prepare` i `up` przekaż wynik `git_update`: rezultat pobrania,
  synchronizacji gałęzi, ostrzeżenia i powód zatrzymania. Raportuj go także, gdy
  późniejszy etap zakończył się błędem. Nie przedstawiaj błędu pobrania jako
  aktualnej gałęzi ani nie zastępuj synchronizacji własnym rebase.
- Gotowość raportuj z faktycznego wyniku i stanu inicjalizacji; istnienie plików
  lub kontenerów nie dowodzi ukończenia. Wznawiaj przez ten sam silnik, który
  uzgadnia checkpointy i generację zasobów.

## Dostęp do DEV i TEST

Przed wejściem do kontenera launcher uruchamia z właściwego checkoutu
`guard-runtime dev` lub `guard-runtime test`. Polecenie sprawdza tożsamość
worktree i stan w rejestrze. Zwykły checkout jest dopuszczany, a worktree
wymaga aktywacji odpowiedniego środowiska. Wewnętrzny krok inicjalizacji TEST
może użyć `guard-runtime test --resume-pending-test` dla zapisanego zamiaru
uruchomienia TEST. Trwające usuwanie blokuje dostęp.

Proxy TEST na żądanie wykonuje `test-start <issue> --if-needed --on-demand`,
następnie `guard-runtime test`. Pierwszy krok uruchamia TEST po aktywacji DEV,
wznawia zapisaną próbę lub korzysta z gotowego TEST. Samo `prepare` wymaga
jeszcze jawnego `up` lub `test-start`. W trybie dry-run proxy pomija start.

## Szablony bazy

`template build <issue>` wybiera commit dla gałęzi issue i publikuje szablony
DEV oraz TEST. `template ls` odczytuje metadane. `template gc` usuwa przestarzałe
szablony według retencji i zachowuje zasoby issue.

## Zatrzymanie i usuwanie

`down <issue>` zatrzymuje środowisko odwracalnie; `test-stop <issue>` zatrzymuje
TEST. Po zatrzymaniu wykonaj `resolve <issue>` i przekaż stan oraz pozostałości.
Gdy `resolve` lub `ls` podaje `cleanup_candidates`, poinformuj o nich raz i
zaproponuj `gc --apply`. Lista kandydatów nie zezwala na usuwanie.

`destroy <issue>`, `gc --apply`, `template gc` i usuwanie danych wymagają jawnego polecenia
użytkownika. `--force` wymaga osobnego, wyraźnego polecenia. Nie obchodź odmowy
ochrony pracy, niepotwierdzonego właściciela, generacji ani błędu inspekcji.
Silnik zarządza blokadami, rejestrem i operacjami Dockera. Projekt deklaruje
swoje polecenia i opcjonalne hooki w konfiguracji.
