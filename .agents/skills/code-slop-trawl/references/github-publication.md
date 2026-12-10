# Powiązania z GitHubem i publikacja

Odczytaj, gdy pamięć lub polecenie wskazuje powiązanie z GitHubem albo
użytkownik zleca publikację. Ustal repozytorium docelowe z jawnego wskazania
lub zweryfikuj je na podstawie adresów zapisanych w pamięci i konfiguracji
analizowanego repozytorium. Same numery issues rozstrzygaj w tym repozytorium.
Jeśli używasz GitHub CLI, rozwiąż jego entrypoint przez `resolve_tool_cmd gh`
z `<skills_root>/_shared/scripts/env-load.sh` uruchomionego w projekcie.

## Odczyty

Sprawdź stan i nowe komentarze w powiązanych zgłoszeniach oraz w aktualnym
issue zbiorczym, jeśli zostało wskazane. Sprawdź, czy do zbiorczego nie
dołączyły nowe powiązane zgłoszenia. Zgłoś rozbieżności względem zapisanej
historii i odczyty, których nie dało się wykonać. Zamknięte issue zbiorcze
odnotuj w raporcie i kontynuuj rundę. Bez powiązań i polecenia publikacji
runda może przebiec w całości lokalnie.

## Decyzje użytkownika

- Zapis rundy w pamięci, komentowanie aktualnego issue zbiorczego, tworzenie
  osobnych zgłoszeń i tworzenie nowego issue zbiorczego to niezależne akcje.
  Wykonaj tylko akcje wskazane przez użytkownika w bieżącej rozmowie.
- Przed komentarzem zbiorczym potwierdź, że issue jest otwarte. Gdy adresu
  brakuje lub issue zamknięto, poproś o wskazanie innego otwartego issue
  albo zlecenie utworzenia nowego. Oddzielny zapis pamięci i osobne
  zgłoszenia mogą być w tym czasie wykonane, jeśli zostały zlecone.
- Użyj wskazanego issue zbiorczego dla zatwierdzonej publikacji. Jeśli
  użytkownik polecił ustawić je jako aktualne, zapisz adres URL. Traktuj
  jednorazowe wskazanie adresata jako decyzję dotyczącą tej publikacji.

## Etykieta `trawl`

Sprawdź, czy repozytorium docelowe ma tę etykietę. Jeśli istnieje, dodaj ją
do każdego nowo tworzonego zgłoszenia z rundy, również do nowego issue
zbiorczego. Dobierz też odpowiednie, istniejące etykiety typu pracy zgodnie
z zasadami projektu. Wskazanie istniejącego issue jako zbiorczego i dodanie
komentarza do istniejącego issue pozostawiają jego etykiety bez zmian.

Gdy `trawl` brakuje, przy pierwszej takiej publikacji zaproponuj utworzenie
etykiety. Publikacja może odbyć się bez niej. Etykietę utwórz tylko po
wyraźnym poleceniu. Przy zaakceptowanym zapisie pamięci odnotuj decyzję
dla tego repozytorium, aby nie ponawiać propozycji w kolejnych rundach.
Jeśli etykieta powstanie później, stosuj ją do nowo tworzonych zgłoszeń.

## Wykonanie i rozliczenie

1. Przed założeniem każdego zgłoszenia sprawdź, czy istnieje podobne.
   Jeśli istnieje, przedstaw odnośnik i zaproponuj komentarz. Zgoda na
   założenie zgłoszenia sama w sobie nie upoważnia do komentowania w innym.
2. Przygotuj treść zgodnie z szablonem i językiem projektu.
   - W osobnym zgłoszeniu opisz motywację lub błąd, stan obecny z fragmentem
     kodu i lokalizacjami `ścieżka:linia` na analizowanej rewizji, skutki,
     proponowane rozwiązanie z oznaczonym szkicem kodu i krokami wdrożenia,
     otwarte decyzje, kryteria odbioru i granice zakresu. Dołącz linki do
     powiązanych zgłoszeń i do issue zbiorczego, jeśli zostało wskazane.
   - W komentarzu zbiorczym podaj listę przejrzanych plików, tabele nowych
     typów z raportu, proponowane reguły i zalecenia do review oraz linki do
     powiązanych zgłoszeń. Jeśli istnieją poziomy narzędzi, pogrupuj według
     nich reguły. Podaj aktualną kolejność wdrażania proponowanych zmian.
3. Jeśli zatwierdzono obie publikacje, utwórz osobne zgłoszenia przed
   komentarzem zbiorczym. Jeśli równocześnie tworzysz nowe issue zbiorcze,
   uzyskaj jego URL przed utworzeniem osobnych zgłoszeń, by mogły do niego
   odsyłać. Przy GitHub CLI użyj `--body-file` i pliku poza drzewem roboczym.
   Przypisania i zmiany w GitHub Projects wymagają osobnego polecenia.
4. Sprawdź wyniki i podaj bezpośrednie adresy opublikowanych issues i
   komentarzy. Po częściowym wykonaniu lub niepewnym wyniku ponowną próbę
   zacznij od sprawdzenia, co rzeczywiście istnieje. Ponów wyłącznie
   brakujące, zaakceptowane akcje. Gdy użytkownik zlecił również zapis
   pamięci, utrwal potwierdzone linki i odnotuj pozostałe czynności.
