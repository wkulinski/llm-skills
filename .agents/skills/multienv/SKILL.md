---
name: multienv
description: >-
  Wybiera i obsługuje izolowane środowiska issue w Git worktree z konfiguracji
  projektu. Przygotowuje pliki, uruchamia TEST lub DEV i sprząta środowiska.
  Użyj, gdy wybierasz worktree issue, przygotowujesz, uruchamiasz lub zatrzymujesz
  DEV albo TEST, diagnozujesz gotowość lub usuwasz środowisko.
shared_files:
  - multienv/scripts/adapter.mjs
  - _shared/references/runtime-core.md
  - _shared/references/skill-routing-policy.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/references/skill-structure-contract.md
  - _shared/scripts/repo-root.mjs
  - _shared/scripts/multienv/commands.mjs
  - _shared/scripts/multienv/evidence.mjs
  - multienv/assets/dependency-writer.sh
  - _shared/scripts/multienv/hooks.mjs
  - _shared/scripts/multienv/installation.mjs
  - _shared/scripts/multienv/config.mjs
  - _shared/scripts/multienv/config-v2.mjs
  - _shared/scripts/multienv/installers.mjs
  - multienv/scripts/installers.mjs
  - multienv/scripts/phpactor.mjs
  - multienv/templates/multienv.dist.json
  - _shared/scripts/multienv/cli.mjs
  - _shared/scripts/multienv/check-config.mjs
  - _shared/scripts/multienv/compose-invocation.mjs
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
  - _shared/scripts/multienv/project-runtime.mjs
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
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/task-plan/document.mjs
  - _shared/scripts/artifact-path.mjs
  - _shared/scripts/file-process.mjs
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/multienv/teardown.mjs
---

# $multienv

Skill dostarcza silnik i CLI. Domyślnie konfigurację projektu wczytuje z
`./.agents/config/multienv.json` i opcjonalnego, ignorowanego i nieśledzonego
`./.agents/config/multienv.local.json` w kopii zarządzającej. Sam kompletny plik
lokalny wystarcza. Jawny `--config` wybiera jeden plik względem katalogu
wywołania. Rejestr, identyfikator instalacji i blokady pozostają w kopii
zarządzającej. Format `version: 2`
obsługuje zarówno worktree bez stosu, jak i aktywne stosy DEV i TEST.
Silnik nadal obsługuje konfiguracje `version: 1`. Silnik wykonuje Docker i Compose;
polecenia projektu wykonuje z konfiguracji. Wymaga Linuksa, Node.js, Gita,
`flock` oraz zalogowanego `gh`. Docker Compose obsługuje zadeklarowany stos.
Odczyt planów, Tailscale, Codebase Memory, Serena i Phpactor są wbudowanymi
integracjami włączanymi w konfiguracji.

Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`.

Launcher projektu sprawdza położenie `<skill_dir>/scripts/adapter.mjs`,
a po imporcie weryfikuje `adapterVersion === 1` i funkcję `ready`.
Opcja `--adapter-root` lub pole `adapterRoot` wybiera checkout z obiema
warstwami konfiguracji, modułem i plikami zasiewania adaptera. Zasady dla jawnych źródeł i kontroli
instalacji opisuje [kontrakt adaptera](references/configuration.md#wejście-adaptera).

## Pierwsze użycie

Na polecenie użytkownika utwórz konfigurację w checkoucie zarządzającym:

```bash
node <skill_dir>/scripts/cli.mjs init-config --namespace example
```

Podaj przestrzeń nazw projektu i ustaw `git.baseRef` w wygenerowanym pliku. Taki manifest wystarcza do
`prepare` oraz `resolve`. Po zmianie konfiguracji wykonaj:

```bash
node <skill_dir>/scripts/cli.mjs check-config
```

| Zadanie | Gdzie znaleźć szczegóły |
| --- | --- |
| Włączenie TEST, DEV albo dodanie plików Compose | [Konfiguracja stosu v2](references/configuration.md#statyczny-kontrakt-wersji-2) |
| Konfiguracja bazy PostgreSQL lub publikacji szablonu | [Bazy, publikacje i edge v2](references/configuration.md#statyczny-kontrakt-wersji-2) |
| Dostęp narzędzi projektu do issue | [Operacje projektu](references/configuration.md#operacje-projektu) przez `<skill_dir>/scripts/project-runtime.mjs` |
| Dodanie polecenia, hooka lub instalatora | [Adapter v2](references/configuration.md#adapter-v2-kolejność-i-pliki-środowiska) oraz [polecenia i dowody instalatorów (wspólne dla v1 i v2)](references/configuration.md#polecenia-i-dowody-instalatorów) |
| Włączenie planów, edge lub prywatnych narzędzi | [Integracje v2](references/configuration.md#statyczny-kontrakt-wersji-2) |
| Uruchomienie przykładowego projektu z PostgreSQL i HTTP | [Instrukcja przykładu](examples/project/README.md) |
| Interpretacja wyniku CLI i logu | [Stan środowiska i wynik polecenia](references/configuration.md#stan-środowiska-i-wynik-polecenia) |
| Diagnoza ponownej instalacji lub oczekiwania na indeks | [Ponowne użycie zależności](references/configuration.md#ponowne-użycie-zależności) i [sesje narzędzi](references/configuration.md#indeks-i-sesje-narzędzi) |
| Wznowienie po błędzie | [Bezpieczne ponowienie operacji](references/configuration.md#bezpieczne-ponowienie-operacji) |

Dla istniejącego manifestu v1 zobacz [stos i workspace v1](references/configuration.md#stos-compose-i-workspace),
[bazy, publikacje i edge v1](references/configuration.md#bazy-publikacje-i-edge) oraz [integracje v1](references/configuration.md#integracje).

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

## Powiązanie issue z gałęzią

Każde issue ma jedno zarządzane worktree i jedną przypisaną gałąź.
Katalog i gałąź muszą odpowiadać temu samemu numerowi issue według
`names.envAlias` i `git.branchName`. Przy pierwszym `prepare` lub `up` można
zarejestrować istniejące worktree utworzone ręcznie w Git. Jeśli worktree
jeszcze nie istnieje i pasuje kilka gałęzi, wybierz jedną przez `--branch`.

Po rejestracji samo istnienie innych gałęzi nie przeszkadza w pracy.
Przełączenie na inną gałąź, nawet tego samego issue, zatrzymuje wybór
worktree przez `resolve` i aktywację. `--branch` nie zmienia przypisania.
Wskaż użytkownikowi katalog i przypisaną gałąź, aby mógł na nią wrócić.
Nie przełączaj ani nie zmieniaj nazw gałęzi automatycznie.
Do diagnostyki użyj `ls`, które pokazuje aktualną gałąź.

## Przygotowanie i aktywacja

- Praca bez infrastruktury oznacza `prepare <issue>` i stan `prepared`.
  Pozwala pracować nad plikami; nie aktywuje DEV ani TEST.
- `test-start <issue>` po przygotowaniu worktree uruchamia tylko TEST i ustawia tryb
  `test`. Polecenie `test-readiness <issue>` odczytuje bieżącą gotowość. Wynik
  `ready` oznacza ukończoną inicjalizację, zgodność zapisanej tożsamości zasobów
  i działające usługi aplikacji oraz bazy. Sprawdzanie HTTP dotyczy DEV.
  Zatrzymanie bazy daje `stale`.
  Po zmianie tagu obrazu lub wartości zmiennych wykonaj jawne `test-start <issue>`.
  Przy tych zmianach `--if-needed` może ponownie użyć działającego stosu.
- `up <issue>` uruchamia DEV i ustawia tryb `full`. TEST zaczyna pracę po
  `test-start` albo przy pierwszym dopuszczonym wejściu proxy na żądanie.
  Przejście do `full` zachowuje działający TEST. `down` zatrzymuje usługi,
  zachowując konfigurację trybu oraz wolumeny. `test-stop` zatrzymuje TEST.
- `edge enable` i `edge disable` ponawiają aktywację DEV dla wpisów `full`
  i starszych wpisów bez trybu. Może to wznowić DEV zatrzymane przez `down`.
- Przy niepustym `main_dirty` przed `prepare` lub `up` pokaż listę plików i zapytaj,
  czy zostawić zmiany w głównym checkoucie, czy przenieść do worktree issue.
  `--move-changes` użyj dopiero po wyborze przeniesienia. Nie przenoś zmian
  automatycznie i nie nadpisuj istniejącej pracy.
- Przy czystym worktree `prepare` i `up` mogą przesunąć lokalną gałąź do
  zdalnej i wykonać rebase na `git.baseRef`. Rebase może zmienić historię
  wypchniętej gałęzi. Pole `git_update.force_with_lease_may_be_needed`
  sygnalizuje możliwą potrzebę późniejszego `push --force-with-lease`.
- W istniejącym worktree `prepare` i `up` pomijają synchronizację i rebase,
  gdy są lokalne zmiany, historie gałęzi się rozeszły (`remote_diverged`)
  lub pobranie z `origin` się nie powiodło (`fetch_failed`). W dwóch ostatnich
  przypadkach zwracają ostrzeżenie i kontynuują pracę na przypisanej gałęzi.
  Utworzenie worktree wymaga udanego pobrania. Przygotowanie bazy DEV wymaga
  lokalnej referencji `git.baseRef`. Nierozwiązane konflikty i trwające
  operacje Git zatrzymują pracę.
- Po każdym `prepare` i `up` przekaż wynik `git_update`: rezultat pobrania,
  synchronizacji gałęzi, ostrzeżenia i powód zatrzymania. Raportuj go także, gdy
  późniejszy etap zakończył się błędem. Nie przedstawiaj błędu pobrania jako
  aktualnej gałęzi ani nie zastępuj synchronizacji własnym rebase.
- Gotowość raportuj z faktycznego wyniku i stanu inicjalizacji; istnienie plików
  lub kontenerów nie dowodzi ukończenia. Wznawiaj przez ten sam silnik, który
  uzgadnia checkpointy i generację zasobów.

## Dostęp do DEV i TEST

Publiczne `compose --env <dev|test> [--dry-run] [--ci] [--variant <nazwa>]
[--env-file <plik>] -- <argumenty>` samodzielnie kontroluje dostęp i obsługuje TEST
na żądanie. Opcja `--dry-run` przed `--` pokazuje wybór plików, projektu
i profili z zamaskowanymi wartościami, bez uruchamiania Dockera ani TEST.
Przy wykonaniu narzędzie utrzymuje dzierżawę issue do zakończenia procesu i przekazuje
strumienie, terminal, sygnały oraz kod zakończenia. Szczegóły wyboru modelu
i nazw głównego projektu: `<skill_dir>/references/configuration.md`, sekcja
„Wspólne uruchomienie Compose”.

Do ręcznej instalacji w worktree v2 użyj [chronionego zapisu zależności](references/configuration.md#ręczny-zapis-zależności) przez `compose --dependency-write`.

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
zadeklarowanych rodzajów. Dla zarejestrowanego środowiska obowiązuje przypisana
gałąź. Przed rejestracją przy kilku pasujących gałęziach użyj
`template build <issue> --branch <name>`. Obraz PostgreSQL, kod i dane pochodzą
ze wspólnego przodka wybranej gałęzi i bazy. Bez `seedComposeFile` Compose
używa tylko generowanego modelu bazy. Ścieżka tekstowa wskazuje dodatkowy plik
w tym historycznym drzewie. W v2 obiekt z `source: "adapter"` wskazuje przez
`path` plik względem wybranego adaptera, domyślnie katalogu zarządzającego. Montowania względne nadal
odnoszą się do historycznego drzewa.

`template ls` odczytuje metadane. `template gc` usuwa przestarzałe
szablony według retencji i zachowuje zasoby issue.

## Zatrzymanie i usuwanie

`down <issue>` zatrzymuje środowisko odwracalnie; `test-stop <issue>` zatrzymuje
TEST. Po zatrzymaniu wykonaj `resolve <issue>` i przekaż stan oraz pozostałości.
Gdy `resolve` lub `ls` podaje `cleanup_candidates`, poinformuj o nich raz i
zaproponuj `gc --apply`. Lista kandydatów nie zezwala na usuwanie. Gdy jedyną
przesłanką usunięcia jest zamknięte issue, `gc --apply` odświeża jego stan przed
zatwierdzeniem usunięcia. Otwarte issue lub błąd odczytu zachowuje środowisko.

`destroy <issue>`, `gc --apply`, `template gc`, pełne `reset-db <issue>`
i usuwanie danych wymagają jawnego polecenia użytkownika. Pełny reset usuwa
wolumeny PostgreSQL DEV i TEST i przygotowuje je od nowa.
`reset-db --incomplete` uzgadnia niedokończoną kopię bazy. `--force` wymaga osobnego, wyraźnego polecenia. Nie obchodź odmowy
ochrony pracy, niepotwierdzonego właściciela, generacji ani błędu inspekcji.
`destroy` i `gc --apply` mogą usunąć potwierdzone wolumeny, także bazę,
gdy katalog worktree już nie istnieje. W v2 wymaga to zapisanego podczas
aktywacji wykazu prywatnych zasobów powiązanego z tożsamością środowiska
oraz bieżącego potwierdzenia ich generacji. Starszy wpis v2 bez tego wykazu
wymaga przywrócenia worktree; silnik odmawia usunięcia przy niepełnym dowodzie.
Przy istniejącym czystym worktree
potwierdzenie obecności HEAD na zdalnej gałęzi może spełnić kontrolę historii Git.
Kandydat bez wpisu rejestru wymaga dowodu generacji. Etykieta issue sama go
nie dostarcza. Przed usunięciem jakichkolwiek zasobów silnik odmawia, gdy nie
potwierdzi własności jednego z nich.
Przy włączonej obsłudze planów otwarty pakiet pracy chroni worktree przed usunięciem.
Silnik zarządza blokadami, rejestrem i operacjami Dockera. Projekt deklaruje
swoje polecenia i opcjonalne hooki w konfiguracji.

Długie operacje zapisują fazy do prywatnych plików `var/agent/logs/env-*.log`
w checkoucie zarządzającym i wypisują je na stderr.
`MULTIENV_QUIET=1` wycisza wypisywanie faz. Log i komunikaty błędów są nadal
dostępne.
