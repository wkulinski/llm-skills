# Ponowne użycie istniejących rozwiązań

Stosuj tę regułę przed dodaniem lub rozszerzeniem implementacji oraz podczas
review takiego przyrostu oraz przy analizie odpowiedzialności w trałowaniu kodu.
Dotyczy realizowanej funkcji lub odpowiedzialności,
nie zamkniętego zbioru rodzajów rozwiązań. Parsowanie, komponent UI, adapter
czy obsługa konfiguracji to przykłady, nie granice zastosowania.

## Zastosowanie w analizie

W review i trałowaniu kroki wykonawcze tej reguły wyznaczają ocenę oraz
proponowane rozwiązanie. Nie uprawniają do edycji kodu, atlasu, zapisu historii
ani publikacji; te czynności pozostają przy właścicielach swoich workflow.

W trałowaniu próbka wybiera analizowane odpowiedzialności. Dla każdej z nich
systematycznie szukaj odpowiedników poza próbką w całym uzgodnionym zakresie
repozytorium, także bez wcześniejszego podejrzenia duplikacji. Grupuj powiązane
fragmenty według funkcji; wyniki tych poszukiwań wykorzystaj również przy
pomiarze skali, zamiast wykonywać drugi identyczny skan. Przy przeszukaniu
wzdłuż wskazanego ryzyka zachowaj zakres zleconej kategorii.

Oceń także kod istniejący przed zadaniem, nawet gdy nie dodano nowej kopii.
Ustalenie o jego duplikacji uzasadnij wspólną funkcją, porównaniem kontraktów
i konkretnym kosztem utrzymania. Sam fakt późniejszego wprowadzenia tej reguły
nie dowodzi, że autor wcześniejszego kodu naruszył obowiązujące go wymaganie.

## Poszukiwania w zastanym kodzie

Zakres poszukiwań wyznacza badana odpowiedzialność, a nie diff ani lista plików
przeznaczonych do zmiany. Przeszukaj kod źródłowy całego projektu pod kątem tej
funkcji, w tym kod istniejący przed rozpoczęciem zadania i miejsca poza
dotkniętym modułem. Przegląd wyłącznie własnych zmian nie spełnia tej reguły.
Zakres odczytu może być szerszy niż zakres dozwolonych edycji.

1. Nazwij funkcję, której szukasz, niezależnie od nazwy planowanego symbolu.
   Atlas, znany właściciel, katalog współdzielony i sąsiednie pliki są punktami
   wejścia do wyszukiwania, nie jego granicami. Nie zakładaj nazwy `Shared`.
2. Wyszukaj zarówno gotowy mechanizm o tym zastosowaniu, analogiczne wzorce,
   jak i lokalne implementacje tej samej lub bardzo podobnej funkcji. Połącz
   wyszukiwanie po pojęciach i nazwach, rolach plików oraz charakterystycznych
   operacjach. Na przykład filtr liczbowy może mieć odpowiedniki używające
   różnych sposobów parsowania; jeden literal nie pokrywa wszystkich wariantów.
3. Przeczytaj trafienia potrzebne do porównania funkcji i kontraktów. Sprawdź
   również analog dla innego typu lub przypadku. Znalezienie pierwszego helpera
   nie kończy wyszukiwania pozostałych wystąpień badanej odpowiedzialności.

Szeroko lokalizuj kandydatów, a szczegółowo czytaj trafienia dotyczące badanej
funkcji. Nie czytaj całego repozytorium i nie szukaj przy okazji niezależnych
problemów. Dobór narzędzi, rekonesansu i odczytów punktowych pozostaje przy ich
dotychczasowych właścicielach; ta reguła określa pytania do rozstrzygnięcia,
nie tworzy osobnego workflow scouta ani limitu liczby komend.

Aktualne dowody z wcześniejszych poszukiwań mogą pokryć te pytania. Nie powtarzaj
wyszukiwania bez potrzeby; uzupełnij brakujący zakres, gdy w implementacji
ujawni się nowa odpowiedzialność. Wynik negatywny oznacza „nie znaleziono
w sprawdzonym zakresie”, nie dowód braku odpowiednika w całym projekcie.

## Decyzja o implementacji

- Jeśli istnieje odpowiedni mechanizm, użyj go.
- Jeśli tę samą lub bardzo podobną funkcję realizują lokalne fragmenty kodu,
  domyślnie wydziel najmniejszą spójną odpowiedzialność i użyj jej w bieżącej
  implementacji. Istniejący fragment i właśnie dodawane rozwiązanie wystarczają;
  nie czekaj na określoną liczbę kopii.
- Analogia podpowiada wzorzec i miejsce rozwiązania. Porównanie kontraktów
  ustala, co można współdzielić i jakie zachowanie ma mieć wspólny kod.
  Umieść go u właściwego właściciela, zgodnie z granicami projektu.
- Pozostawienie osobnych implementacji wymaga konkretnej różnicy znaczenia lub
  ograniczenia, przez które współdzielenie byłoby błędne. Inna nazwa, plik lub
  moduł oraz drobna różnica wejścia same w sobie nie wystarczają. Nie dodawaj
  kolejnej kopii tylko dlatego, że wcześniejsze miejsca są poza zakresem edycji.
- Zachowaj prosty kontrakt. Różnice obsługuj poza wspólnym mechanizmem, jeśli
  pozwala to wydzielić wspólną funkcję bez mnożenia parametrów, flag i gałęzi.
  Jeśli odpowiednika nie znaleziono, wykonaj lokalne rozwiązanie bez tworzenia
  abstrakcji wyłącznie na hipotetyczne przyszłe potrzeby.

Na przykład analogiczny filtr identyfikatora może wskazać wzorzec filtra
liczbowego; sam nie rozstrzyga obsługi zera ani zakresu liczby. Różne dopuszczalne
zakresy mogą pozostać u wywołujących wspólne parsowanie, zamiast uzasadniać jego
kopiowanie.

## Wcześniejsze miejsca i atlas

Przy wykryciu powtórzeń obowiązkowo przedstaw użytkownikowi propozycję migracji
wcześniejszych miejsc: lokalizacje, docelowy mechanizm, proponowany zakres
i kolejność oraz różnice zachowania lub decyzje wymagające rozstrzygnięcia.
Brak zlecenia tej migracji nie pozwala jej przemilczeć. Wykonuj ją tylko
w uzgodnionym zakresie; jeśli nie jest nim objęta, przedstaw ją do decyzji
użytkownika. Sama propozycja nie oznacza utworzenia issue ani publikacji.

Jeśli projekt prowadzi atlas modułów, przy utworzeniu, zmianie lub usunięciu
mechanizmu do ponownego użycia zaktualizuj wpis właściciela według szablonu
`<skills_root>/module-atlas-sync/SKILL.md`. Brak atlasu lub wpisu nie zwalnia
z poszukiwań i nie wymaga tworzenia atlasu na potrzeby tej bramki.

## Dowody i review

Zapisz krótko: badaną odpowiedzialność, zakres i metody rzeczywistych poszukiwań,
trafienia (`ścieżka:linia`) lub wynik negatywny, porównanie kontraktów, decyzję
oraz propozycję migracji, gdy wykryto powtórzenia. W implementacji wykorzystaj
istniejące Dowody wymagania i Dziennik odczytów; w review istniejący raport
i jego coverage, a w trałowaniu tabelę ustaleń, skalę i propozycję eliminacji.
W propozycji wskaż właściciela wspólnego mechanizmu oraz potrzebną aktualizację
atlasu, jeśli projekt go prowadzi. Nie twórz nowego rejestru ani sidecara.

`review-quick` może wykorzystać aktualne wyniki poszukiwań i uzupełnić ich luki.
`code-review` niezależnie potwierdza zakres poszukiwań, znalezione odpowiedniki
w zastanym kodzie i zasadność decyzji. Deklaracja implementera ani sam diff
nie wystarczają. Finding o równoległym rozwiązaniu wymaga wskazania miejsc
realizujących tę samą lub bardzo podobną funkcję oraz kosztu duplikacji lub
naruszonej reguły; podobieństwo nazwy samo nie jest dowodem.
