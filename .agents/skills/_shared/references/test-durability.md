# Trwałe testy a jednorazowa weryfikacja zmiany

Dla każdego proponowanego lub dodanego testu wskaż regułę docelowego systemu
i jej podstawę. **Czy potrzebowalibyśmy tego scenariusza, gdyby system od
początku spełniał docelowe wymagania?** Oceń osobno scenariusz, szczególne
wartości wejściowe i asercje.

- Jeśli istotna jest tylko historia zmiany, potwierdź jej wykonanie jednorazowo.
  To, że test wykrywa różnicę między wersjami, samo nie uzasadnia jego utrzymania.
- Gdy istniejący test chroni tę samą regułę, najpierw rozważ jego aktualizację.
  Osobny trwały scenariusz wymaga odrębnego przypadku wynikającego z wymagań.
  Dotyczy to również asercji sprawdzających brak zachowania.
- Zachowaj testy potwierdzonych gwarancji zgodności, migracji i ochrony danych.
  Wskaż odbiorcę lub chronione dane oraz skutek utraty gwarancji. Przy wsparciu
  przejściowym ustal, do kiedy obowiązuje i kiedy ponownie ocenić potrzebę testu.
  Brak informacji o podstawie istniejącej ochrony wymaga sprawdzenia przed jej
  usunięciem.

Po zniesieniu limitu 10 rekordów można raz sprawdzić wyświetlenie 11.
Jeżeli wymaganiem jest kompletność listy, trwały test powinien porównać
wynik z pełnym zbiorem pasujących rekordów. Może używać 11 rekordów.
Sama zmiana ich liczby lub nazwy testu nie uzasadnia osobnego scenariusza.
