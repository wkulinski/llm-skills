---
name: multienv
description: >-
  Wybiera i obsługuje izolowane środowiska issue w Git worktree przez adapter
  projektu: przygotowanie plików, jawny start TEST lub DEV, zatrzymanie i sprzątanie.
  Użyj do operacji na środowiskach, nie zamiast implementacji ani QA aplikacji.
shared_files:
  - _shared/references/skill-structure-contract.md
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/multienv/commands.mjs
  - _shared/scripts/multienv/hooks.mjs
  - _shared/scripts/multienv/config.mjs
  - multienv/templates/multienv.dist.json
  - _shared/scripts/multienv/cli.mjs
  - _shared/scripts/multienv/docker.mjs
  - _shared/scripts/multienv/postgresql.mjs
  - _shared/scripts/multienv/database.mjs
  - _shared/scripts/multienv/templates.mjs
  - _shared/scripts/multienv/template-key.mjs
  - _shared/scripts/multienv/engine.mjs
  - _shared/scripts/multienv/adapter.mjs
  - _shared/scripts/multienv/activation.mjs
  - _shared/scripts/multienv/bindings.mjs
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
  - _shared/scripts/multienv/teardown.mjs
---

# $multienv

Skill dostarcza silnik i CLI. Konfigurację projektu wczytuje z
`./.agents/multienv.json` (format `version: 1`). Silnik wykonuje Docker i Compose;
polecenia projektu wykonuje z konfiguracji, a pozostałe grupy integracji
pozostają przejściowo w adapterze konsumenta. Wymaga Linux, Node.js, Git i `flock`; Docker Compose jest
potrzebny dla operacji zadeklarowanego stosu. Indeksowanie,
GitHub, plany, edge i narzędzia projektu są możliwościami opcjonalnymi.

Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`.
Przy konfiguracji lub diagnozie zgodności adaptera czytaj jedyny kanoniczny
kontrakt `<skill_dir>/references/adapter-contract.md`. Nie twórz lokalnej kopii
kontraktu ani nie instaluj kodu adaptera do skilla.

## Plik konfiguracji

Utwórz neutralny szablon na jawne polecenie:

```bash
node <skill_dir>/scripts/cli.mjs init-config
```

Polecenie zapisuje wyłącznie `./.agents/multienv.json`; istniejącego pliku nie
nadpisuje. Wszystkie funkcje w szablonie są wyłączone. Przed ich włączeniem
uzupełnij nazwy, porty, pliki Compose i wiązania bazy. CLI sprawdza konfigurację
przed załadowaniem adaptera i utworzeniem stanu. Domyślna ścieżka dotyczy
checkoutu zarządzającego; `--config <file.json>` wybiera inny plik względem
roota wywołującego worktree.

Pliki Compose, dodatkowe pliki edge, pliki środowiska, profile, zmienne obrazu,
tagi i adresy gotowości deklaruje `stack`. Wiązanie `database.kinds` wskazuje
usługę, klucz wolumenu i cel montowania. Silnik sprawdza model Compose oraz
montowania istniejących kontenerów przed zmianą danych. Minimalny przykład
PostgreSQL z usługą `database` znajduje się w `<skill_dir>/examples/project/`.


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
albo gdy któregokolwiek brakuje, silnik przygotowuje bazę pełną ścieżką. To tylko
kontrola gotowości plików; zapis dowodów ukończenia instalacji należy do WP6.

## Wybór projektu i środowiska

Odczytaj z dokumentacji i konfiguracji konsumenta jego launcher, adapter oraz
checkout zarządzający. Preferuj launcher projektu, jeśli jest skonfigurowany.
Bezpośrednie wejście wymaga jawnego adaptera i checkoutu zarządzającego:

```bash
node <skill_dir>/scripts/cli.mjs --help
node <skill_dir>/scripts/cli.mjs --adapter /absolute/consumer/adapter.mjs --management-root /absolute/main resolve 42
```

Uruchamiaj z katalogiem roboczym konsumenta. CLI wyznacza najbliższy root z
`.git`, także plikiem worktree; opcja `--caller-root` pozwala przekazać go jawnie.
Instalacja skilla może znajdować się poza projektem. Stan i konfiguracja zarządcy
pozostają we wspólnym checkoucie, a prywatne dane workflow we właściwym worktree.
Niezgodna para katalogów, brak zależności albo niezgodne API zatrzymują operację;
nie wybieraj po cichu innej instalacji i nie resetuj UUID ani rejestru.

Przed kontynuacją pracy nad issue wykonaj `resolve` z jego numerem. Gdy numer
nie wynika z polecenia, użyj `resolve`; dla kontynuacji planu `resolve --with-plan`.
Przy `ambiguous` przedstaw kandydatów i poproś o wybór, bez zgadywania. Kolejne
operacje wykonuj w zwróconym `worktree` i respektuj lokalną procedurę inicjalizacji
kontekstu. Samo rozstrzygnięcie katalogu nie uruchamia środowiska.

## Przygotowanie i aktywacja

- Praca bez infrastruktury oznacza `prepare <issue>` i stan `prepared`.
  Pozwala pracować nad plikami; nie aktywuje DEV ani TEST.
- `up <issue>` uruchamia wyłącznie DEV. Uruchomienie TEST wymaga
  jawnego `test-start <issue>`. `runtime_mode: test` uprawnia do użycia TEST;
  nie jest zgodą na DEV. Brak deklarowanej możliwości daje odmowę.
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

## Zatrzymanie i usuwanie

`down <issue>` zatrzymuje środowisko odwracalnie; `test-stop <issue>` zatrzymuje
TEST. Po zatrzymaniu wykonaj `resolve <issue>` i przekaż stan oraz pozostałości.
Gdy `resolve` lub `ls` podaje `cleanup_candidates`, poinformuj o nich raz i
zaproponuj `gc --apply`. Lista kandydatów nie zezwala na usuwanie.

`destroy <issue>`, `gc --apply` i usuwanie danych wymagają jawnego polecenia
użytkownika. `--force` wymaga osobnego, wyraźnego polecenia. Nie obchodź odmowy
ochrony pracy, niepotwierdzonego właściciela, generacji ani błędu inspekcji.
Silnik zachowuje blokady, rejestr, operacje Dockera i kontrolę skutków;
adapter dostarcza pozostałe operacje projektu.
