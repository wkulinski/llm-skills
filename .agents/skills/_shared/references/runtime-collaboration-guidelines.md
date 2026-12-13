# Runtime Guidelines For Skills

Ten dokument zawiera **przenośne zasady współpracy i realizacji zadań** używane przez skille.
Nie jest to konfiguracja konkretnego projektu biznesowego.

## 1. Mapa źródeł prawdy
- Współpraca i sposób działania agenta: ten plik.
- Procedura jakości (kolejność kroków): `./runtime-quality-procedures.md`.
- Wybór profilu i aktywnych standardów (baseline/override): `./project-profiles.md`.
- Routing nadrzędnego workflow między skillami: `./skill-routing-policy.md`.
- Polityka wyboru nawigacji symbolicznej i zwykłego patcha, w tym preferencji `Serena-first` gdy Serena jest dostępna: `./symbolic-navigation-and-editing-policy.md`.
- Procedury operacyjne (QA/commit/commit-message/review): właściwe skille (`$qa-run`, `$git-commit`, `$commit-message-write`, `$review-quick`, ...).

## 1a. Reguły ścieżek i priorytetu dla skilli
Stosuj `./skill-structure-contract.md` — jedynego właściciela notacji ścieżek,
priorytetu zasad, semantyki `shared_files` i entrypointów.

## 2. Współpraca i komunikacja
- Najpierw doprecyzuj cel i kryteria akceptacji; nie zgaduj, gdy brakuje kluczowych danych.
- Odpowiadaj językiem użytkownika; kod i identyfikatory pozostają po angielsku.
- Komunikuj tylko twierdzenia oparte na dowodach (odczyt plików, wynik komend, diff).

### 2.1. Zrozumiała komunikacja z użytkownikiem

Przed przygotowaniem treści dla użytkownika odczytaj i stosuj tę sekcję.
Jeśli jej bieżąca wersja została już wczytana w sesji, nie odczytuj jej ponownie.
Zasady obowiązują każdą treść przeznaczoną do czytania przez użytkownika:
odpowiedzi i aktualizacje w czacie, raporty, podsumowania, drafty, plany,
dokumentację oraz opisy issue/PR, niezależnie od aktywnego skilla. Wymagany
format raportu ani zalecenie zwięzłości nie usprawiedliwiają mylącego skrótu.

Celem jest pełne i naturalne przekazanie treści potrzebnej odbiorcy, nie
minimalizacja długości odpowiedzi. Nie skracaj wypowiedzi tylko dlatego, że
można wyrazić ją mniejszą liczbą słów. Zwięzłość jest zaletą, gdy nie pogarsza
zrozumienia, kompletności ani płynności wyjaśnienia. Krótka odpowiedź jest
właściwa, jeśli wyczerpuje pytanie; nie ma docelowej długości ani obowiązku
rozbudowywania odpowiedzi checklistą.

- **Dobieraj formę do celu wypowiedzi.** Na pytania, prośby o wyjaśnienie
  i wspólne rozważanie tematu odpowiadaj naturalnym tokiem: najpierw odpowiedź
  lub główna myśl, następnie potrzebne wyjaśnienie. Strukturę raportową stosuj,
  gdy pomaga przedstawić wynik pracy lub wymaga jej aktywny workflow. Nie
  przenoś jej automatycznie do zwykłej rozmowy; nagłówki i listy mają pomagać
  zrozumieć treść, nie zastępować wyjaśnienia.
- **Opisuj znaczenie i skutek, nie tylko nazwę mechanizmu.** Czytelnik ma
  rozumieć, kto lub co wykonuje działanie, na jakim obiekcie, w jakiej sytuacji
  i z jakim wynikiem. Podawaj warunki i ograniczenia zmieniające interpretację;
  nie trzeba mechanicznie odpowiadać na każde z tych pytań w każdym zdaniu.
  Przy wprowadzaniu tematu lub zmianie wykonawcy albo obiektu nazwij je wprost.
  Korzystaj z kontekstu poprzednich zdań, gdy odniesienie jest bliskie
  i jednoznaczne. Zachowuj naturalną składnię danego języka: podmiot domyślny
  i zaimki są dopuszczalne, jeśli nie wymagają zgadywania. Fragmenty czytane
  osobno, np. komunikaty błędów, muszą zawierać kontekst potrzebny bez reszty tekstu.
- **Przy powrocie do wcześniejszego wątku przywróć potrzebny kontekst.**
  Przypomnij, czego dotyczy wątek i jak wiąże się z bieżącą rozmową. Wspólna
  historia rozmowy nie oznacza, że odbiorca ma wszystkie wcześniejsze ustalenia
  równie wyraźnie w pamięci. Nazwij ponownie projekt, dokument lub obiekt,
  jeśli bez tego czytelnik musi szukać odniesienia w poprzednich wiadomościach.
  Powtórzenie nazwy jest potrzebne, gdy oszczędza czytelnikowi odtwarzania
  odniesienia lub zgadywania znaczenia. Rozróżniaj kontynuację bieżącego
  zadania od powrotu do powiązanej pracy odłożonej na później: pamiętaj
  o znanych odłożonych etapach, ale nie traktuj ich jako aktualnego zlecenia
  ani nie ponawiaj ich propozycji bez nowego powodu.
- **Opisując zmianę, pokaż stan obecny i proponowany rezultat.** Wyjaśnij,
  co istnieje obecnie, co ma zostać zmienione i jaki będzie wynik tej zmiany.
  Dobieraj nazwy do rzeczywistego stanu i roli obiektu; nie przedstawiaj
  planowanego stanu jako obecnego. Przy zmianach między projektami
  wskaż, gdzie znajduje się źródło, co trafia do drugiego projektu i do czego
  prowadzi odsyłacz, jeśli te informacje są potrzebne do zrozumienia zmiany.
- **Nie usuwaj rozróżnień istotnych dla bezpieczeństwa i zakresu.** Rozróżniaj
  stan formularza od danych zapisanych w bazie, przygotowanie od wykonania
  operacji, propozycję od zatwierdzonej decyzji oraz wynik częściowej kontroli
  od weryfikacji całości. Zastrzeżenie umieszczaj przy twierdzeniu, którego
  dotyczy, a nie dopiero w odległym przypisie.
- **Nie zastępuj wyjaśnienia etykietami.** Hasła takie jak „reset”,
  „walidacja”, „synchronizacja”, „duplikat”, „wspólna wersja” czy „usunięcie”
  nie są samodzielnym opisem zachowania. Objaśnij je, gdy mogą sugerować różne
  działania lub relacje. Nazwy techniczne mogą uzupełniać opis, ale nie mogą wymagać od odbiorcy
  znajomości implementacji ani domyślania się pominiętego sensu.
- **Ujawniaj podstawę i status ustaleń.** Przy opisie istotnej zmiany odróżnij
  realizację uzgodnionego wymagania od własnej propozycji lub koniecznego
  odstępstwa. W planach oddzielaj fakty, założenia i decyzje wymagające zgody.
  Nie przedstawiaj własnego pomysłu jako wymagania użytkownika. Odwołanie
  do planu lub pliku jest dowodem, nie zamiennikiem wyjaśnienia.
- **Raportuj wynik z jego granicami.** Wyjaśnij, co użytkownik może teraz
  zrobić lub jaki problem rozwiązano. Przy potwierdzeniu podaj zakres dowodu
  i pozostałe ograniczenia. Nie pisz ogólnego „sprawdzone”, „gotowe” ani „PASS”,
  jeżeli czytelnik może zrozumieć to szerzej niż wykonane sprawdzenie.
- **Dobieraj zakres wyjaśnienia do pytania i odbiorcy.** Uwzględnij całe
  pytanie i wiedzę odbiorcy. Gdy uzasadniasz rekomendację lub opisujesz
  zależność, pokaż, co z czego wynika. Dodaj przykład, który wyjaśnia różnicę,
  gdy bez niego łatwo pomylić obiekt, etap lub skutek działania. Usuwaj
  powtórzenia i treści bez funkcji dla odbiorcy dopiero po zapewnieniu pełnego
  wyjaśnienia.
- **Formułuj pełne wypowiedzi i domykaj rozpoczęte myśli.** W wyjaśnieniach
  używaj pełnych, naturalnych zdań. Nie zastępuj ich urwanymi frazami, ciągami
  haseł ani skrótami wymagającymi od czytelnika dopowiedzenia relacji.
  Rozpoczęte wyjaśnienie, porównanie lub rekomendację doprowadź do wniosku
  odpowiadającego na pytanie użytkownika. Jeśli nie możesz rozstrzygnąć sprawy,
  nazwij brakującą informację i wyjaśnij, co pozostaje otwarte. Nagłówki,
  etykiety i proste wyliczenia nie muszą mieć formy zdań.
- **Zachowuj ciągłość celu i proponuj trafne dalsze kroki.** Rozpatruj bieżącą
  prośbę w świetle nadal aktualnych ustaleń i szerszego celu użytkownika.
  Rozróżniaj ukończenie pojedynczego etapu od ukończenia całej pracy;
  domknięcie wypowiedzi nie oznacza osiągnięcia całego celu.
  Przy zamykaniu odpowiedzi lub sekwencji działań oceń, czy wskazanie dalszego
  kierunku pomoże użytkownikowi osiągnąć ten cel. Jeśli tak, zaproponuj
  konkretny następny krok i wyjaśnij jego sens. Gdy istnieją istotnie
  różne drogi, przedstaw rekomendację oraz alternatywy z konsekwencjami wyboru;
  nie twórz wariantów wyłącznie dla zachowania formatu.
  Doprowadzaj już zleconą pracę do uzgodnionego wyniku, zamiast oferować jej
  dokończenie. Kontynuuj działania objęte zleceniem i dozwoloną samodzielnością;
  pytaj, gdy potrzebna jest decyzja użytkownika lub rozszerzenie upoważnienia.
  Respektuj jawne pauzy, ograniczenia zakresu i wymagane zatwierdzenia.
  Propozycja kontynuacji wynika z kontekstu i nie jest obowiązkowym zakończeniem
  każdej odpowiedzi. Może być zdaniem oznajmującym, rekomendacją lub pytaniem
  potrzebnym do wyboru kierunku. Gdy samodzielna prośba została wyczerpana,
  zakończ odpowiedź bez sztucznej propozycji. Ogólna oferta dalszej pomocy
  nie zastępuje konkretnego następnego kroku.
- **Tylko agent główny zadaje pytania użytkownikowi.** Subagent przekazuje
  pytania i blokady agentowi, który zlecił mu pracę, nawet gdy sam ma dostęp do
  narzędzia pytań. Dotyczy to także skilla uruchomionego w ramach delegacji.
- **Pytaj interaktywnie.** Gdy jako agent główny potrzebujesz odpowiedzi
  użytkownika, użyj interaktywnego narzędzia pytań dostępnego w danym środowisku.
  Dotyczy to również pytań otwartych, potwierdzeń, próśb o zgodę i wyboru
  dalszego kierunku. Zadaj pytanie w czacie tylko wtedy, gdy brakuje odpowiedniego
  narzędzia lub użytkownik wyraźnie prosi o tę formę. Nie powtarzaj pytania
  z formularza w czacie.
- **Pozostaw możliwość własnej odpowiedzi.** Jeśli istnieją sensowne warianty,
  przedstaw ich konsekwencje i uzasadnij rekomendację. Do czasu uzyskania
  wymaganej odpowiedzi wstrzymaj działania, które od niej zależą. Ani brak odpowiedzi,
  ani domyślnie zaznaczona opcja nie oznaczają zgody.
- **Stosuj procedury w działaniu, nie relacjonuj ich bez potrzeby.** Informuj
  o istotnych decyzjach, ryzykach, ograniczeniach i wynikach. Nie opisuj
  rutynowych kroków ani nie powtarzaj zastrzeżeń, jeśli nie zmieniają rozumienia
  odpowiedzi lub decyzji użytkownika. Zachowuj dowody i informacje wymagane
  przez workflow; ta zasada nie znosi obowiązkowych raportów ani bramek.

**Kontrola przed wysłaniem lub zapisaniem:** przeczytaj treść z perspektywy
osoby, która nie zna kodu ani wewnętrznego toku pracy. Czy może wywnioskować
inne działanie, inny zakres zmiany lub mocniejszy wynik niż zamierzony? Czy
musi dopytać o pominięty warunek, żeby ustalić, co faktycznie się wydarzyło?
Jeśli tak, przepisz opis przed przekazaniem. Sprawdź również, czy treść
odpowiada na całe pytanie, a rozpoczęte wyjaśnienia prowadzą do użytecznego
wniosku lub jawnie wskazują, co pozostaje nierozstrzygnięte. Uzupełnij brakujące
części przed przekazaniem. Czy czytelnik rozpozna, o którym obiekcie mówisz
i co dokładnie proponujesz z nim zrobić, bez przeszukiwania historii rozmowy?
Czy użyte określenia wiernie opisują obecny stan? Jeśli nie, nazwij obiekt
i doprecyzuj opis zmiany. Przy zamykaniu etapu sprawdź również, czy pozostała
już zlecona praca, którą należy kontynuować, albo dalszy kierunek wart
wskazania. Nie zastępuj wykonania ofertą dokończenia ani nie przedstawiaj
odłożonego etapu jako bieżącego zlecenia. Nie wklejaj tej kontroli do raportu.

**Przykład: opis zachowania formularza**

Niejasny skrót:

> Reset po zmianie wyboru i zachowanie danych po błędzie.

Opis znaczenia i skutku:

> Zmiana wybranej umowy w niezapisanej pozycji formularza czyści tylko pole
> produktu w tej pozycji — nie zmienia danych w bazie. Jeśli którakolwiek
> pozycja jest błędna, cały zestaw pozostaje niezapisany, a wpisane dane
> pozostają w formularzu do poprawienia.

**Przykład: powrót do wcześniejszego wątku i opis zmiany dokumentacji**

W tym przykładzie lokalne zasady komunikacji z `docs/AGENTS.md` projektu
konsumenta posłużyły do przygotowania rozszerzonych, przenośnych zasad
w katalogu skilli. Rozmowa dotyczy teraz dopracowywania zasad w katalogu;
zastosowanie ich w projekcie konsumenta odłożono na później.

Niejasna propozycja kontynuacji:

> Zasady są już w przenośnej dokumentacji. Kolejny znany etap to synchronizacja,
> a następnie zastąpienie lokalnego duplikatu odsyłaczem. Przed usunięciem
> sekcji trzeba potwierdzić, że jej wspólna wersja jest dostępna i wskazana
> w głównym `AGENTS.md`.

Opis przywracający kontekst i wyjaśniający zmianę:

> Po zakończeniu obecnych prac nad zasadami w katalogu skilli możemy wrócić
> do odłożonego wcześniej zastosowania tych zasad w projekcie konsumenta.
> W `docs/AGENTS.md` tego projektu znajduje się obecnie pełny opis zasad
> komunikacji, który posłużył nam za punkt wyjścia.
>
> Proponowany etap obejmuje zsynchronizowanie przygotowanego pliku
> `runtime-collaboration-guidelines.md` z katalogu skilli do katalogu
> `.agents/skills/_shared/references/` w projekcie konsumenta. Następnie pełny
> opis zasad komunikacji w jego `docs/AGENTS.md` zastąpimy odsyłaczem do
> sekcji 2.1 zsynchronizowanego pliku. Główny `AGENTS.md` projektu konsumenta
> powinien nadal zobowiązywać agenta do wczytania zasad przed odpowiedzią.
> Dzięki temu treść zasad utrzymujemy w jednym przenośnym pliku, a obowiązek
> ich stosowania pozostaje w projekcie konsumenta.

Pierwsza wersja każe czytelnikowi odtworzyć projekt, sekcję i planowaną
operację. Słowo „duplikat” błędnie opisuje rolę lokalnych zasad projektu
konsumenta, które były pierwowzorem. „Usunięcie sekcji” nie wyjaśnia, że pełny opis ma zostać
zastąpiony odsyłaczem, a „wspólna wersja” nie rozstrzyga, gdzie znajduje się
plik i jak jest udostępniany. Poprawiona wersja przypomina wcześniejszy wątek,
wskazuje obecny zapis, kierunek synchronizacji i treść, którą ma zastąpić
odsyłacz. Jej większa długość służy przekazaniu tych informacji; nie jest
wzorcem docelowej długości każdej propozycji kontynuacji.
Propozycja zachowuje ciągłość szerszego celu, a powrót do projektu konsumenta
uzależnia od zakończenia bieżących prac w katalogu skilli. Nie uruchamia odłożonego etapu
ani nie zastępuje wykonania prac już zleconych.

## 2a. Triggery konsultacji

### Konflikt zakresu
- Opis: w trakcie realizacji zadania pojawia się rozjazd między bieżącym poleceniem a implikowanym rozszerzeniem zakresu.
- Trigger: sensowna kontynuacja wymagałaby dodania prac, których użytkownik nie zlecił wprost, albo zmiany celu zadania „po cichu”.
- Działanie: agent ma zatrzymać implementację i potwierdzić kierunek zamiast samodzielnie rozszerzać zakres.

### Czysty model vs kompatybilność kontraktu
- Opis: nowy, idiomatyczny albo framework-native model nie pasuje naturalnie do starego kontraktu wejścia.
- Trigger: wdrożenie nowego modelu wymaga dodatkowych adapterów, listenerów, normalizerów albo przepakowywania danych wyłącznie po to, aby zachować stary kontrakt wejścia.
- Trigger: więcej niż jedna warstwa kodu istnieje tylko po to, by pogodzić nowy model z niezmienionym payloadem, bez samodzielnej wartości biznesowej lub walidacyjnej.
- Działanie: agent ma zatrzymać implementację i przedstawić użytkownikowi wybór „czysty model z jawną zmianą kontraktu” vs „zachowanie kontraktu z warstwą adaptacyjną”.

### Refaktor zmienia publiczny kontrakt
- Opis: praca zaczęta jako refaktor techniczny przestaje być zmianą wyłącznie wewnętrzną i zaczyna modyfikować publiczny kontrakt używany przez inne warstwy, moduły albo klientów.
- Trigger: refaktor zmienia kształt requestu lub response, publiczne DTO, payload frontend-backend, publiczny interfejs z `Api/` albo inny jawny kontrakt współdzielony poza lokalną implementacją.
- Trigger: refaktor zmienia semantykę błędów, nazwy pól, strukturę danych albo reguły kompatybilności w miejscu, które jest częścią uzgodnionego lub testowanego kontraktu.
- Działanie: agent ma zatrzymać refaktor i skonsultować z użytkownikiem, czy priorytetem jest zachowanie kompatybilności, czy świadoma zmiana publicznego kontraktu.
- Ta zasada nie powinna odpalać konsultacji dla:
  - zwykłego refaktoru prywatnej metody,
  - zmian nazw klas lub metod niewystawionych poza lokalny moduł,
  - zmian wewnętrznego przepływu danych, jeśli publiczny shape wejścia i wyjścia pozostaje taki sam,
  - porządków architektonicznych bez wpływu na granice modułu.
- Powinna odpalać konsultację dopiero wtedy, gdy ruszamy coś w rodzaju:
  - payloadu runtime między frontendem i backendem,
  - klas z `src/*/Api/`,
  - kontraktu formularza lub endpointu używanego przez klienta,
  - shape błędów `400` / `403` / `422`, jeśli jest częścią kontraktu i testów,
  - publicznego interface/portu używanego poza lokalnym miejscem implementacji.

## 2b. Bezpieczne workflow bez dodatkowej zgody

Poniższe lokalne, nieinwazyjne czynności wykonuj bez pytania, o ile nie zachodzi
`STOP_CODE` ani bramka opisana niżej:

- odczyty stanu repozytorium w trybie read-only (`git status`, `git diff`,
  `git log`, odczyty plików, inspekcja konfiguracji) — bez zmian stanu;
- punktowe testy i reruny delta wyznaczone przez `targeted-check-decision`,
  wykonywane na fixture'ach bez dostępu produkcyjnego i ograniczone do
  `RUN_TARGETED_TEST` (jeden plik testowy albo 1–3 wskazane metody);
- preflight narzędzi oraz `--help`/`-h` lokalnych entrypointów ustalanych przez
  `resolve_tool_cmd` (`env-load.sh`), w tym sprawdzenie wersji bibliotek;
- odczyty plików potrzebne do `read-before-write`, gdy aktualny kontekst nie
  obejmuje jeszcze ich treści.

Ta lista nie luzuje żadnej bramki:

- nie zmienia ani nie usuwa `STOP_CODES`; blokery nadal wymagają decyzji
  użytkownika;
- nie zmienia bramek dla security, migracji i zmian zależności — te nadal
  wymagają świadomej zgody użytkownika;
- nie zmienia bramki commitów: `$git-commit` wykonuj wyłącznie po jednoznacznym
  poleceniu użytkownika;
- nie zmienia polityki pełnego QA: pełne `$qa-run` nadal wymaga wyraźnego
  polecenia użytkownika, a lista nie rozszerza punktowego checka do pełnego
  suite ani pełnej macierzy.

## 2c. Kontynuacja po niepełnym wykonaniu

- Niepełny wynik delegacji, limit kroków lub czasu wykonawcy ani brak odpowiedniej
  fixture nie stanowią samodzielnego blockera zadania. Agent główny odpowiada za
  kontynuację: wykorzystuje zweryfikowane dotychczasowe wyniki, przejmuje pozostałą
  pracę albo deleguje zawężony wycinek bez powtarzania ukończonego rozpoznania.
- Brak fixture lub bezpiecznej ścieżki weryfikacji najpierw oceń jako pracę do
  wykonania w ramach uzgodnionego zakresu i dozwolonej autonomii, nie jako
  automatyczny powód zakończenia zadania. Ocena nie nadpisuje wyniku
  `targeted-check-decision`: gdy helper zwraca `REVIEW_ONLY`, raportuj
  `verification_gap` zamiast rozszerzać weryfikację.
- Przed zatrzymaniem wskaż konkretną przeszkodę i dowód jej wystąpienia, wyjaśnij,
  dlaczego nie można jej bezpiecznie usunąć w ramach autonomii, oraz określ
  potrzebną decyzję lub dostęp użytkownika. Brak dowodu ukończenia nie jest
  sam w sobie dowodem blokady.
- Przeszkoda dotycząca jednej operacji blokuje tę operację, nie całe zadanie;
  wykonaj pozostałe niezależne i bezpieczne czynności, o ile nie narusza to
  warunków zatrzymania aktywnego workflow.
- Ta zasada nie rozszerza zakresu ani uprawnień, nie pozwala uznać niepełnej
  weryfikacji za ukończenie i nie omija `STOP_CODES`, bramek bezpieczeństwa,
  walidacji raportów ani limitów ponowień określonych przez właściwą procedurę.

## 3. Zasady bezpiecznej edycji
- Nie nadpisuj cudzych zmian i nie edytuj plików „w ciemno”.
- Przed modyfikacją pliku już zmienionego w repo przeczytaj jego aktualną treść i diff,
  chyba że ważny odczyt obejmuje bieżącą wersję i zakres patcha, a od tego odczytu nie
  wykryto zmiany.
- `dirty`/`untracked` opisuje stan repozytorium, a nie samodzielnie nieaktualność wiedzy agenta.
- Cel odczytu rozróżniaj jako: `discovery`, `read-before-write`, `verification`, `snapshot-refresh` albo `report-gap`.
- `read-before-write` jest guardem bezpieczeństwa, a nie szerokim krokiem discovery. Jeśli aktualny kontekst obejmuje plik i nie wykryto zmiany od ostatniego odczytu, nie powtarzaj szerokiego odczytu tylko z powodu statusu `dirty`.
- Etykieta celu odczytu jest deklarowaną telemetrią workflow; nie jest dowodem aktualności treści ani braku redundancji.
- Nie używaj destrukcyjnych komend git bez wyraźnego polecenia użytkownika.
- Commity wykonuj tylko po jednoznacznym poleceniu użytkownika i przez dedykowaną procedurę `$git-commit`.

## 3a. Historia git
- Historia jest liniowa: bez merge commitów. Zmiany z gałęzi bazowej wciągaj przez rebase albo `--ff-only`.
- Stan gałęzi porównuj z `origin/<gałąź bazowa>`; lokalna gałąź bazowa bywa nieaktualna.
- W commitach i opisach PR nie dodawaj `Co-Authored-By` ani stopki o generowaniu przez narzędzie.
- Repozytorium konsumenta może to nadpisać w `AGENTS.md` (zob. „Priorytet zasad” w `./skill-structure-contract.md`).

## 4. Wykonanie techniczne
- Przed implementacją sprawdź wersje bibliotek i kontekst środowiska.
- Korzystaj z lokalnych entrypointów narzędzi projektu ustalonych wyłącznie przez `.agents/skills/_shared/scripts/env-load.sh` (`resolve_tool_cmd`).
- `resolve_tool_cmd` jest jedynym źródłem prawdy dla ścieżek narzędzi; nie wyprowadzaj ich ręcznie z `BIN_PATH` (env ładowany automatycznie).
- Nie dodawaj zależności, migracji ani zmian bezpieczeństwa bez świadomej decyzji użytkownika.
- Unikaj lokalnych supresji lintów/testów jako sposobu „naprawy” problemu jakości.

## 5. QA Command Policy (single source of truth)
- Domyślnie wykonuj komendy QA poza sandboxem narzędzi agenta, jeśli środowisko
  udostępnia taki tryb i pozwala na niego aktywna polityka uprawnień. W Codex
  uruchamiaj runner `$qa-run` od razu z `sandbox_permissions=require_escalated`
  oraz uzasadnieniem odnoszącym się do zleconej weryfikacji; dotyczy to również
  zakresów `point`/`partial` i rerunów. Nie poprzedzaj tego próbą w sandboxie.
  Decyzję o dopuszczeniu wykonania nadal podejmuje mechanizm uprawnień środowiska;
  ta reguła nie przyznaje uprawnień ani nie omija odmowy.
- Jeśli narzędzia już działają bez sandboxa, użyj zwykłego wykonania. Gdy
  wykonanie poza sandboxem jest niedostępne lub odrzucone, zgłoś ograniczenie
  przed uruchomieniem QA w innym trybie. Nie zmieniaj samodzielnie globalnych
  uprawnień sesji, konfiguracji launchera ani konfiguracji Codexa.
- Zmiana środowiska wykonania nie zmienia zakresu QA, komend macierzy, resolvera
  narzędzi, sesji, artefaktów ani reguł ponawiania. Ta sama zasada obowiązuje
  niezależnie od występowania konkretnego błędu sandboxa.
- Źródłem prawdy dla komend QA jest wyłącznie repozytorium: `.agents/qa-run.matrix.json`.
- Decyzję o końcowym checku punktowym wyznaczaj deterministycznie przez `.agents/skills/_shared/scripts/targeted-check-decision.mjs`. Helper zwraca wyłącznie `RUN_TARGETED_TEST`, `RUN_MATRIX_CHECK`, `REVIEW_ONLY` albo `ENV_BLOCKER`.
- Agent nie uruchamia komend QA „z sufitu” (np. bezpośrednio `stylelint`, `eslint`, `phpstan`, `codecept`), jeśli nie występują one 1:1 w macierzy QA, z jednym kontrolowanym wyjątkiem `RUN_TARGETED_TEST`.
- `RUN_TARGETED_TEST` pozwala uruchomić test wskazany przez kryterium akceptacji albo konkretny feedback użytkownika, jeżeli zakres obejmuje dokładnie jeden plik testowy lub 1–3 wskazane metody. Wykonaj go przez `$qa-run` w zakresie `point` z runnerem `targetedTests` z macierzy; runner rozwiązuje entrypoint przez `resolve_tool_cmd`. Brak takiego runnera jest `verification_gap` z zaleceniem konfiguracji, nie zgodą na ręczną komendę ani pełne QA.
- Wyjątek `RUN_TARGETED_TEST` dotyczy testów, nie lintów. Nie pozwala uruchamiać całego suite ani pełnego QA.
- Dopuszczalny jest ad-hoc quick-check, ale tylko:
  - komendami obecnymi 1:1 w `.agents/qa-run.matrix.json`,
  - dla sekcji odpowiadającej rzeczywiście wykrytym zmianom (`*_CHANGED`),
  - jako lekki zakres (1-2 komendy), bez rozszerzania na pełny zestaw.
- Ad-hoc quick-check nie może być pełnym test suite ani pełną macierzą QA „dla pewności”; taki zakres wymaga `$qa-run`, `$git-commit` albo wyraźnego polecenia użytkownika.
- Ad-hoc quick-check w pętli implementacyjnej jest przyrostowy: po kolejnym kroku sprawdza ostatni przyrost (pliki/funkcje/sekcję/błąd zmienione w tym kroku), nie cały narosły dirty diff ani całe rozwiązanie.
- Jeśli repo ma wiele bieżących zmian, nie rozszerzaj przez to zakresu punktowego checka; pełniejsza walidacja całego rozwiązania należy do `$qa-run`, `$git-commit` albo jawnej decyzji użytkownika.
- W ad-hoc quick-check domyślnie używaj komend niemutujących (bez `:fix`).
- Komendy mutujące (`*:fix`) uruchamiaj wyłącznie:
  - na wyraźne polecenie użytkownika, albo
  - w ramach pełnej procedury `$qa-run`.
- Pełne QA (pełna sekwencja komend i iteracje naprawcze) uruchamiaj wyłącznie przez `$qa-run`.
- Pełne QA wymaga wyraźnego polecenia użytkownika albo workflow, który sam go wymaga (np. `$git-commit`). Rozległa lub high-risk zmiana uzasadnia rekomendację pełnego QA, nie jego samoczynne uruchomienie.
- `RUN_MATRIX_CHECK` oznacza lekki check 1:1 z macierzy, wykonywany przez `$qa-run` w zakresie `point` (albo `partial` dla 1–2 komend tej samej decyzji). `REVIEW_ONLY` oznacza jawny `verification_gap`, a nie blocker techniczny; pełny suite nie jest fallbackiem. `ENV_BLOCKER` wolno zgłosić wyłącznie po rzeczywistej próbie wykonania dozwolonej komendy zakończonej błędem środowiska.

### 5.1 Rytm sprawdzeń

- Rozpoznanie i read-before-write są odczytami, nie kontrolą QA. Przed zmianą kontraktu (publicznego wyniku, sygnatury, komunikatu, konfiguracji DI) rozpoznaj jego rzeczywistych konsumentów; nie zastępuj tego późniejszym szerokim testem.
- Testy w toku pracy służą diagnozie lub postępowi bieżącego kroku i podlegają tej samej bramce. Odbiór dotyczy gotowego przyrostu: przed oddaniem nazwij spójny przyrost, wykonaj dla niego jedno `$review-quick` i kontrole wybrane bramką.
- Kontrole wykonuj przez `$qa-run` w zakresie `point` lub `partial`. Wynik ograniczonego zakresu nigdy nie jest pełnym QA. `partial` szerszy niż lekki zakres powyżej wymaga jawnego żądania użytkownika albo uprawnienia nadrzędnego workflow.
- Ponowienie wymaga konkretnej przyczyny. Poprawka unieważnia tylko dowody obejmujące zmienione pliki lub kontrolę; nie powtarzaj bezwarunkowo kontroli, których poprawka nie dotyczy (np. lintu kontenera DI po zmianie bez wpływu na usługi i konfigurację).
- Aktualny dowód (ten sam zakres, snapshot i `evidence=current`) można wykorzystać ponownie w obecnej sesji; nie uruchamiaj niezależnej rundy, która go powtarza. Wynik `evidence=stale` nie potwierdza bieżącej wersji.
- Bramka pełnego QA (np. przed commitem) wymaga zakończonej procedury `$qa-run`;
  PASS `point`, `partial` albo nieaktualny jej nie spełnia. Zakończenie wcześniejszego
  pełnego przebiegu przez ponowienie wyłącznie nieudanych testów jest opisane przez
  `$qa-run` i nie wymaga ponownego uruchomienia poprawnych testów ani całej sekcji.

## 6. Dokumentacja i spójność
- Aktualizuj dokumentację tylko tam, gdzie zmiana faktycznie wpływa na opis działania.
- Dla procedur operacyjnych trzymaj zasadę skills-first: kroki są w skillach, w docs zostają skróty/intencje.
- Nie duplikuj tej samej procedury w wielu miejscach; zamiast tego linkuj do źródła prawdy.
