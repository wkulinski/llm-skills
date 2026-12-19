# Kontrakt review w osobnej sesji agenta

Ten plik jest właścicielem formatu zlecenia, koperty wyniku i decyzji helpera
`<skills_root>/_shared/scripts/review-session-job.mjs`. Metodyka review należy
do skilla wykonującego review (np. `$code-review`), a procedura ownera do skilla
zlecającego (np. `$task-plan`).

## Zasada

Jedno zlecenie (`job.json`) to jedna runda review z najwyżej trzema próbami:
profile `1`, `2`, `3` w kolejności preferencji. Helper nie uruchamia agentów i nie czeka na wynik. Koordynator wywołuje
`<skills_root>/_shared/scripts/review-session-run.mjs --job <job.json>`, który
uruchamia bezpośrednie CLI i przekazuje helperowi tożsamość uruchomienia.
Paseo nie jest wymagane ani używane. Każda
operacja zwraca pole `next`:

| `next.action` | Działanie koordynatora |
| --- | --- |
| `launch` | Uruchom jedną próbę przez `review-session-run.mjs --job`; parametry pochodzą z joba. |
| `wait` | Wewnętrzny stan po `bind-session`; runner czeka na zakończenie procesu. |
| `accept` | Wynik runnera: przekaż `response_path` i `inspect_path` do walidatora konsumenta. |
| `repair` | Uruchom ten sam runner ponownie: jedna korekta odpowiedzi w tym samym profilu. |
| `evaluate` | Raport przyjęty; oceń go według procedury skilla zlecającego. |
| `self` | Zewnętrzne review nie dało wyniku; wykonaj review samodzielnie, jak bez tego mechanizmu. |

Brak konfiguracji, brak CLI harnessu, błąd providera, wyczerpanie limitu, timeout,
niezgodna sesja i niepoprawny raport nigdy nie blokują workflow: kończą się
kolejnym skonfigurowanym profilem, a po wyczerpaniu profili `self`.

## Pamięć profili w cyklu

Pierwsza runda nowego cyklu wywołuje `prepare` bez `--previous-job` i otrzymuje
nowy `cycle_id`. Każda kolejna runda tego cyklu, pełna albo delta, przekazuje
`--previous-job <ostatnie_zakończone_job.json>`. Nowy job dziedziczy wyłączenia
profili, bez globalnego rejestru, timerów ani zależności między planami.
Helper sprawdza ten sam korzeń repo, prefix, kind i pierwszy powiązany plik
(w task-plan jest nim kanoniczny plan). Poprzedni job musi być zakończony.

Błąd uruchomienia/providera, timeout, niezgodna sesja, oczekujące uprawnienie,
nieukończony raport wyłącza profil do końca cyklu. Błędy formatu/schema raportu
dopuszczają najpierw jedną korektę; dopiero jej niepowodzenie wyłącza profil. Job zapisuje
`disabled_profiles`: numer profilu, hash jego HARNESS/MODEL/THINKING/MODE i powód.
Zmiana tych ustawień ponownie dopuszcza profil, według zwykłej kolejności.
Poprawny raport wymagający naprawy jest sukcesem i nie wyłącza reviewera.
`INPUT_CHANGED` oraz `EXECUTOR_REPORTED_STALE` nie wyłączają bieżącego profilu.

Przykład: profil 1 zawiódł, 2 dostarczył raport → następne review próbuje 2,
potem 3. `prepare.skipped_profiles` zawiera krótką listę pominiętych profili i
powodów do komunikatu postępu; nie powtarzaj pełnego ostrzeżenia. Niezmienione
ostrzeżenia konfiguracji z poprzedniego joba nie są ponownie emitowane.
Gdy żaden profil nie pozostał, `self` z powodem `CYCLE_PROFILES_EXHAUSTED`
kończy tylko mechanizm zewnętrzny. Jeśli `job_path` jest `null`, owner zachowuje
ostatni zakończony job jako bazę kolejnej rundy po self-review.

Po końcowym `ready`/`blocked` następny nowy cykl zaczyna bez `--previous-job`.
Pełne review w trwającym cyklu nie jest nowym cyklem i nie resetuje pamięci.
Brak lub niezgodność wymaganego poprzednika to błąd stanu: zgłoś go przy okazji
i użyj self-review dla tej rundy; nie pomijaj flagi, aby potajemnie ponowić
wcześniej wyłączone profile.

## Konfiguracja

Wartości pochodzą z env projektu B (pliki ładowane przez
`<skills_root>/_shared/scripts/env-load.sh`). `<PREFIX>` wybiera skill
zlecający, np. `PLAN_REVIEW`.

| Klucz | Znaczenie |
| --- | --- |
| `<PREFIX>_<N>_HARNESS`, `_<N>_MODEL`, `_<N>_THINKING` | Profil review, gdzie `N` to `1`, `2` albo `3`. Niższy numer oznacza wyższą preferencję; puste profile są pomijane. Bez żadnego profilu `prepare` zwraca `self` (`NOT_CONFIGURED`). |
| `<PREFIX>_<N>_MODE` | Wymagany tryb uprawnień harnessu (mapowanie na CLI opisane poniżej), dobrany do sesji bez nadzoru. |
| `<PREFIX>_TIMEOUT_SECONDS` | Limit oczekiwania na jedną próbę; domyślnie 1200. |

Profil z wszystkimi czterema polami pustymi jest nieobecny: pomiń go bez
ostrzeżenia. Profil częściowy, także z samym `MODE`, jest pomijany z ostrzeżeniem
`PROFILE_CONFIG_INVALID`; pozostałe kompletne profile nadal są próbowane w
kolejności. `prepare.warnings` zawiera numer profilu, brakujące klucze i krótki
komunikat, bez wartości env. Ostrzeżenia są zachowane w `job.config_warnings`.
Jeśli nie ma poprawnego profilu, wynik to `self` (`NO_VALID_PROFILES`), a brak
jakichkolwiek profili nadal daje `NOT_CONFIGURED`.

Koordynator pokazuje ostrzeżenia użytkownikowi przy okazji najbliższego komunikatu
postępu lub wyniku, bez pytania i bez zatrzymywania workflow. Także odrzucenie
parametrów przez CLI (np. nieznany model albo tryb) zgłoś krótko przy okazji,
zapisz porażkę próby i przejdź według `next`. Helper sprawdza kompletność profilu;
Runner sprawdza obsługiwany harness i mode; CLI sprawdza model i thinking przy
uruchomieniu. Nie uruchamiaj profilu bez jawnego `MODE`.

Niepoprawny wspólny timeout nadal daje `self` (`CONFIG_INVALID`) z listą
problemów, ponieważ dotyczy wszystkich prób.

`HARNESS` wybiera bezpośrednie CLI: `claude`, `codex` albo `opencode`.
Entrypoint jest ustalany przez `resolve_tool_cmd` z env projektu B (w tym
`BIN_PATH`). `MODEL` i `THINKING` to natywne identyfikatory harnessu; dostępność
modelu i wariantu zależy od konfiguracji providera. Runner nie wybiera zamiennika.

| Harness | Model / thinking | MODE |
| --- | --- | --- |
| `claude` | `--model` / `--effort` | `auto`, `acceptEdits`, `bypassPermissions`, `dontAsk`, `plan` → `--permission-mode` |
| `codex` | `--model` / `model_reasoning_effort` | `read-only` → sandbox `read-only`; `auto-review` → `workspace-write`; `full-access` → `danger-full-access`; zawsze `approval_policy=never` dla pracy bez pytań |
| `opencode` | `--model` / `--variant` | `build` albo `plan` → `--agent`; uprawnienia wynikają z konfiguracji OpenCode |

`MODE` nie ma wspólnej semantyki między harnessami. Przy migracji z Paseo
sprawdź powyższe mapowanie: Codex `auto-review` nie korzysta z automatycznego
recenzenta uprawnień Paseo, a polecenia wymagające zgody są odrzucane.
Nieobsługiwany tryb kończy próbę; runner nie rozszerza uprawnień automatycznie.
Runner obsługuje tylko wbudowane tryby OpenCode `build` i `plan`; inne nazwy
odrzuca, aby nie dopuścić cichego wyboru agenta domyślnego przez CLI.
OpenCode nie dostaje `--auto`. Żaden harness nie dostaje flagi kontynuacji sesji.

Runner wykonuje jedną próbę na POSIX (Windows: WSL), zapisuje prywatne logi
w katalogu joba i zatrzymuje grupę procesów po timeout lub przerwaniu
SIGINT/SIGTERM/SIGHUP. Env projektu B służy wyłącznie do ustalenia entrypointu
CLI (`resolve_tool_cmd`, `BIN_PATH`); CLI działa ze środowiskiem koordynatora,
więc zmienne z plików env aplikacji (np. klucze API) do niego nie trafiają.
PID i czas startu grupy procesów runner zapisuje w katalogu joba zaraz po
uruchomieniu (`running-<id>.json`).
Przerwanie runnera nie jest awarią providera: próba kończy się wynikiem
`INTERRUPTED`, profil nie trafia do `disabled_profiles`, a `next` to `self`.
Gdy runner zginął bez obsługi (SIGKILL, zamknięty terminal), ponowne
`review-session-run.mjs --job` zatrzymuje pozostawioną grupę (po zgodności czasu
startu, by nie ruszyć obcego procesu o tym samym PID) i zwraca to samo `self`;
niepotwierdzone zatrzymanie oznacza `RUNNER_INTERRUPTED_STOP_UNCONFIRMED`.
Kod wyjścia różny od zera oznacza porażkę nawet przy obecności raportu.
Runner weryfikuje zakończenie harnessu: Codex przez `--output-last-message`,
Claude przez wynik JSON `--print`, a OpenCode przez zdarzenia JSON zakończone
`step_finish` z powodem `stop`. Tekst końcowej wiadomości jest wyłącznie
potwierdzeniem zakończenia, nie transportem recenzji. Odrzucone uprawnienia Claude albo zdarzenie błędu OpenCode
kończą próbę jako błąd providera. Wynik runnera `next.action: accept` zawiera
`response_path` i `inspect_path` do walidacji przez konsumenta; nie jest `ACCEPTED`.
Profil musi pozwalać na zapis przypisanego pliku w cache. Runner nie rozszerza
uprawnień MODE; błąd procesu pozostaje porażką także przy obecności pliku.
Nowe zlecenia pomijają Codex `read-only` przed uruchomieniem z ostrzeżeniem
`PROFILE_RESPONSE_UNWRITABLE` i wpisem w `skipped_profiles`; pozostałe profile
są nadal próbowane. Wcześniejsze zlecenia z wynikiem tekstowym zachowują obsługę
tego trybu.

Stare klucze env `MAIN_*` i `FALLBACK_*` zastąp odpowiednio `1_*` i `2_*`.
Helper nie odczytuje starych nazw. Istniejące zlecenia i wpisy review planów
z nazwami prób `main` i `fallback` pozostają czytelne.

Kompletny, przyjęty raport kończy próby także wtedy, gdy żąda zmian w planie.
Nie uruchamiaj kolejnego profilu w poszukiwaniu korzystniejszego werdyktu.

## Zlecenie (`job.json`, `version: 1`)

`prepare` zapisuje zlecenie w `<CACHE_PATH>/review-session/<job_id>/`:

| Pole | Znaczenie |
| --- | --- |
| `job_id` | UUID wygenerowany przez koordynatora; jeden `job_id` to jedna runda. |
| `cycle_id`, `previous_job` | Identyfikator cyklu i ścieżka poprzedniego zakończonego joba; nowy cykl ma `previous_job: null`. |
| `prefix`, `disabled_profiles`, `config_warnings` | Przestrzeń konfiguracji, wyłączenia profili dziedziczone w cyklu i pełna lista ostrzeżeń konfiguracji tej rundy. |
| `kind` | Etykieta zlecenia, np. `plan-review`; trafia do tytułu sesji. |
| `context_refs` | Ścieżki i SHA-256 powiązanych wejść (pliki w repozytorium albo w cache). |
| `binding_sha256` | Hash listy `context_refs`; reviewer odsyła go w kopercie. |
| `prompt_sha256` | Hash `prompt.md`, wyrenderowanego z pliku zadania (`--task`). |
| `attempts` | Próby skonfigurowanych profili `1`, `2`, `3`: parametry, powiązana sesja, wynik i opcjonalna `response_repair`. |
| `response_mode` | Nowe joby: `file`; owner odbiera przypisany plik zamiast tekstu sesji. |
| `response_instructions`, `response_context_refs` | Instrukcje wyniku i wyłącznie żądanie delta potrzebne do korekty formatu; pełne review nie przekazuje historii ownera. |
| `rejected_reports` | Kopie odrzuconych odpowiedzi: ścieżka, SHA-256, profil, powód i dostępne ID uwag; wymagają rozliczenia przez ownera. |
| `result` | Wynik rundy: `ACCEPTED` z tożsamością reviewera albo `SELF` z powodem. |

Plik zadania może używać `<skills_root>`; helper zastępuje go absolutną ścieżką
instalacji skilli, bo sesja reviewera nie zna kontekstu koordynatora. Prompt
nadaje sesji rolę delegowanego reviewera: bez `$context-refresh`, bez
repository-context, bez procedury startowej `AGENTS.md`, bez pytań do
użytkownika, bez delegowania i bez zmian plików repozytorium.

## Koperta wyniku

Reviewer zapisuje jeden obiekt JSON pod dokładną ścieżką `Response file`
z promptu. To `response-<profil>.json` w katalogu joba, a przy korekcie
`response-<profil>-repair.json`. Końcowa wiadomość zawiera krótkie potwierdzenie.
Runner nie próbuje z niej odtwarzać recenzji. Schemat pliku:

```json
{"version":1,"job_id":"<uuid>","binding_sha256":"<sha256>","status":"COMPLETE","report_markdown":"...","payload":{}}
```

`status` opisuje ukończenie pracy (`COMPLETE`, `INCOMPLETE`, `BLOCKED`,
`STALE`), nie werdykt. `payload` jest obiektem wymaganym przy `COMPLETE`; jego
schemat określa plik zadania skilla zlecającego.

## Decyzje

`bind-session` porównuje tożsamość lokalnego uruchomienia z bieżącą próbą:
`id`, `provider`, `cwd`, oraz `model` i `thinking`, gdy są raportowane.
Runner tworzy nowy UUID dla każdej próby i zapisuje go razem z PID i wynikiem
procesu. Tożsamość ma pola `id`, `provider`, `model`, `thinking`, `cwd`,
`pending_permissions`; nie wymaga formatu ani relacji rodzica Paseo.
Dowodzi parametrów wywołania, nie faktycznego wyboru modelu przez provider.
Starsze tożsamości `Id`/`Provider`/`Cwd` pozostają czytelne dla istniejących jobów.
Niezgodność kończy próbę wynikiem `SESSION_MISMATCH`.

`accept` sprawdza warunki w tej kolejności:

| Warunek | Wynik próby | `next` |
| --- | --- | --- |
| zmienione powiązane wejście albo prompt | `STALE` (`INPUT_CHANGED`) | `self` dla bieżącego stanu |
| inna sesja niż powiązana | `REJECTED` (`SESSION_MISMATCH`) | kolejna próba albo `self` |
| oczekujące uprawnienie w sesji | `BLOCKED` (`PERMISSION_PENDING`) | kolejna próba albo `self` |
| niebezpieczny artefakt pod przypisaną ścieżką (np. katalog, symlink, ponad 16 MiB) | `REJECTED` (`UNSAFE_RESPONSE_FILE`) bez odczytu | kolejny profil albo `self` |
| brak pliku, pusty lub nieczytelny oryginał albo brak pierwotnych ocen | `REJECTED` (`REPORT_INVALID` lub `REPORT_PAYLOAD_INVALID`) | kolejny profil albo `self` |
| błąd formatu czytelnego oryginału z pierwotnymi ocenami | `REPAIR`, po wykorzystaniu korekty `REJECTED` | `repair`, następnie kolejny profil albo `self` |
| inny `job_id` albo `binding_sha256` | `REJECTED` (`JOB_MISMATCH`, `BINDING_MISMATCH`) | kolejna próba albo `self` |
| reviewer zgłosił `STALE` | `STALE` (`EXECUTOR_REPORTED_STALE`) | `self` |
| reviewer zgłosił `INCOMPLETE` albo `BLOCKED` | `REJECTED` (`EXECUTOR_<status>`) | kolejna próba albo `self` |
| wszystkie powyższe spełnione | `ACCEPTED` | `evaluate` |

`record-failure --reason` zapisuje porażkę bez koperty: `LAUNCH_FAILED` (brak
CLI, odrzucone uruchomienie), `PROVIDER_ERROR` (sesja zakończona błędem, np.
wyczerpanym limitem), `TIMEOUT_STOPPED` i `TIMEOUT_STOP_UNCONFIRMED`. Przy
niepotwierdzonym zatrzymaniu zgłoś użytkownikowi identyfikator sesji; runda i tak
przechodzi dalej.

`ACCEPTED` oznacza tylko, że raport należy do tej rundy, sesji i wejść.
Wynik (`result.json` w katalogu zlecenia) zawiera `reviewer` (`attempt`,
`provider`, `model`, `thinking`, `session_id`), `context_refs`, `report_markdown`
i `payload`. Ocena raportu należy do skilla zlecającego.

Konsument może przekazać do API `acceptResponse` lub `acceptResult` funkcję
`validateReport`. Jest wykonywana przed finalizacją `ACCEPTED`. W obiegu plikowym
`ok: false` daje `REPORT_PAYLOAD_INVALID` i, gdy istnieją czytelne pierwotne
oceny, jedną korektę odpowiedzi; bez nich albo po wykorzystaniu korekty następuje
kolejny profil albo `self`. Starszy obieg koperty w pamięci
zachowuje natychmiastowy fallback. Task-plan używa
`review-cycle.mjs accept-session`, który sprawdza kompletny protokół `decide`.
Ważny werdykt blokujący (`ok: true`, `action: blocked`) kończy próby normalnie.

## Jedna korekta odpowiedzi

`acceptResponse` odczytuje wyłącznie przypisany regularny plik (maksymalnie
16 MiB), zachowuje jego kopię `submitted-<profil>[-repair].json` i uruchamia te
same kontrole tożsamości co `acceptResult`. Plik musi w całości stanowić jeden
obiekt JSON; odczyt ostatniej linii JSON pozostaje wyłącznie w historycznym
transporcie wiadomości. Konsument waliduje oryginalny payload przed wyborem pól.
Obca ścieżka jest błędem wywołania. Niebezpieczny artefakt pod właściwą ścieżką
kończy próbę z `UNSAFE_RESPONSE_FILE` i zwykłym `next`, bez odczytu zawartości.
Kopia zachowuje surowe bajty; SHA-256 dotyczy tych samych bajtów, także przy
błędnym UTF-8. Jest tworzona wyłącznie jako nowy plik. Przy ponowieniu helper
sprawdza typ i hash istniejącej kopii, bez ponownego zapisu i bez podążania za
dowiązaniem. Tożsamość sesji, binding i aktualność wejść nadal muszą się zgadzać.
Błędnego `job_id`/hasha nie poprawia się przez korektę formatu.

Korekta wymaga czytelnego JSON-a z `status: COMPLETE`, niepustym Markdownem i
werdyktem oraz listami findings i rozstrzygnięć. Pusty lub nieczytelny oryginał
nie uruchamia korekty, ponieważ nie ma ocen do zachowania; próba przechodzi
do następnego profilu albo `self` z zachowaniem surowej kopii.
Niezależne pełne review wymaga też istniejącej listy ocen `coverage`; korekta
może uzupełnić strukturę, ale nie może wymyślać tych ocen od początku.
Przy pierwszym błędzie formatu spełniającym te warunki helper zapisuje
w próbie `response_repair` z oryginałem i diagnostyką oraz zwraca `next: repair`.
Profil pozostaje aktywny. Ponowne wywołanie runnera uruchamia ten sam profil
w nowym lokalnym procesie, wyłącznie do korekty odpowiedzi. Jest to osobne
wywołanie, nie wznowienie rozmowy i nie nowa runda recenzowania planu.
Korekta dostaje oryginalną odpowiedź, błędy i instrukcje wyniku; tylko delta
może dodatkowo czytać powiązane żądanie ownera. Nie analizuje ponownie planu,
źródeł ani kodu. Nie może usuwać uwag ani zmieniać już podanego werdyktu,
pól findings i rozstrzygnięć; dozwolone jest uzupełnienie brakującej struktury.
Helper porównuje pola ocen w obu kierunkach. Dopuszcza uzupełnienie pustego
`evidence: []` przy `NOT_RELEVANT` i `NOT_COVERED` oraz pustej listy coverage
w protokole, który jej nie wymaga. Dopisanie flag wpływających na decyzję,
np. `requires_user_decision` lub `accepted_decision_ref`, kończy korektę
z `REPAIR_CHANGED_JUDGMENTS`.
Jeśli brakuje oceny lub dowodu, zwraca `INCOMPLETE` zamiast je wymyślać.

Nowa sesja jest wiązana z tą samą próbą; tożsamość pierwszej pozostaje
w `response_repair.original_session`. Hash oryginału i promptu korekty jest
kontrolowany przy odbiorze. Drugi błąd kończy próbę zwykłym fallbackiem;
nie ma trzeciego podejścia. Budżet rund i liczniki napraw findings się nie zmieniają.
`rejected_reports` przechodzi do następnego profilu, `ACCEPTED` albo wyniku
fallbacku. Konsument określa sposób jawnego rozliczenia tych uwag przez ownera.
Lista `finding_ids` łączy ID z payloadu i czytelnych nagłówków Markdown.
`requires_report_resolution: true` wymaga również rozliczenia surowej części
raportu, nawet jeśli pozostałe ID są czytelne. Dla starszych wpisów helper
odtwarza tę informację z archiwalnych bajtów po sprawdzeniu SHA-256; przy braku
kopii wymaga rozliczenia całego raportu.
Obie ścieżki `STALE` również zwracają tę listę z
`rejected_reports_require_reassessment: true`: owner musi ponownie sprawdzić
aktualność wcześniejszych uwag względem bieżących wejść.

Joby przygotowane wcześniej, bez `response_mode: file`, zachowują swój
niezmienny prompt i odbiór ostatniej wiadomości przez `--envelope`. Nowe joby
CLI wymagają `--response`. API `acceptResult` pozostaje walidatorem koperty
w pamięci; nowy obieg plikowy i korektę realizuje `acceptResponse`.

## Granice

Sesja działa w skonfigurowanym trybie uprawnień harnessu (`MODE`), bez
dodatkowych ograniczeń narzędzi nakładanych przez mechanizm review.
Granicę „tylko odczyt plików repozytorium” wyznacza prompt; zmiana powiązanego
wejścia jest wykrywana przy `accept`, ale nie jest cofana. Konsekwencje opisuje
`SECURITY.md`.

## Obowiązkowe wejścia recenzenta

Plik zadania wskazuje cały rdzeń i aktywny `SKILL.md` przez `<skills_root>`
instalacji A. Polecenie wymaga odzyskania braków przed oceną, także w rdzeniu.
Nieodzyskany niezbędny tekst oznacza `INCOMPLETE`. Recenzent stosuje właściwe
reguły projektu B bez uruchamiania procedury startowej ani odświeżania
kontekstu. Nie kontaktuje się z użytkownikiem i nie deleguje pracy.

## Widok niezależnego plan-review

Dla `kind: plan-review` z żądaniem `review_scope: full` helper zachowuje
`context_refs` jako prywatne wejścia ownera i generuje `reviewer_context_refs`.
Prompt wskazuje wyłącznie te drugie. Oba zestawy są sprawdzane pod kątem zmiany
bajtów przed przyjęciem wyniku. Wynik zawiera `independent_full_review: true`;
metodyka i rozliczenie wcześniejszych findings należą do task-plan.
Pełny reviewer nie odczytuje joba ani kanonicznego planu. Nie jest to izolacja
systemu plików: dostęp pozostaje ograniczony instrukcjami sesji.
