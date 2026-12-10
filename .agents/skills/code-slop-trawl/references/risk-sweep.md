# Przeszukanie wzdłuż ryzyka

Odczytaj tę procedurę, gdy użytkownik zlecił przeszukanie określonej kategorii
ryzyka. Kategorię weź z polecenia albo z pozycji wskazanej przez użytkownika
wśród kandydatów zapisanych w pamięci. Przykładem są efekty uboczne przed
commitem transakcji, które mogą pozostać po jej wycofaniu.

1. Zapisz, jakiego zachowania szukasz, jaki może mieć skutek i który zakres
   obejmujesz. Domyślny zakres to analizowane repozytorium.
2. Wylicz trafienia w powtarzalny sposób. Użyj szerokiego zapytania `rg` albo
   parsera, gdy potrzebujesz rozpoznawać strukturę kodu lub konfiguracji.
   Zachowaj zapytanie, liczbę trafień i lokalizacje `ścieżka:linia`. Określ,
   co heurystyka może pominąć. Przy ponad około 40 trafieniach przedstaw
   podział na części albo zawężenie przed lekturą, jeśli użytkownik jeszcze
   tego nie rozstrzygnął.
3. Przeczytaj każde trafienie w kontekście i zastosuj zasady dowodowe z
   `SKILL.md`. Odnotuj poprawne użycia, powtórzenia, nowe typy i błędy.
   Dla każdego pominiętego zbioru wskaż lokalizacje lub granice oraz powód.
4. W sekcji „Zapytanie i trafienia” podaj zapytanie, liczbę trafień, liczbę
   przeczytanych i pominięcia z przyczynami. Podaj dokładne liczby
   potwierdzonych przypadków w zbiorze przeczytanym. Jeśli przeczytano
   wszystkie trafienia, liczby opisują cały wynik zapytania. Wskaż osobno
   ograniczenia metody wyliczenia. Twierdzenie o wszystkich przypadkach
   w repozytorium wymaga dowodu, że metoda je objęła.
5. Jeśli użytkownik zleci zapis, użyj oznaczenia `P<n>`. Zapisz zakres, datę,
   hash i dostępne odnośniki. Przy podziale zachowaj oznaczenie przeszukania
   i dopisz numer części oraz zakres do dalszej lektury. Oznacz przeszukanie
   jako wykonane po rozliczeniu uzgodnionego zakresu. Pokrycie aktualizuj
   tylko dla rzeczywiście przeczytanych obszarów.
