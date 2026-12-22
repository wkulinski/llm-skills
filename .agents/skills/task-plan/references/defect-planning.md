# Ocena zgłoszonego błędu

Czytaj przy naprawie naruszenia niezmiennika lub kontroli dostępu, gdy źródło opisuje błąd wymagający diagnozy albo przed wnioskiem,
że błędu nie ma lub istniejący mechanizm już spełnia wymaganie.

Przyczynę uznaj za potwierdzoną dopiero wtedy, gdy wyjaśnia objaw w brzmieniu
zgłoszenia: od czynności lub warunków opisanych przez zgłaszającego, przez
mechanizm w kodzie, do obserwowanego komunikatu, stanu albo wyglądu. Odtworzenie
tego samego komunikatu inną drogą potwierdza mechanizm, ale nie scenariusz
zgłoszenia. Związek między nimi zapisz jako fakt z dowodem albo jako hipotezę w
`Claims corrected or still unverified`.

Zanim zapiszesz wniosek, że błędu nie da się odtworzyć albo że istniejący
mechanizm już spełnia wymaganie:

- prześledź w kodzie warunki, w których powstaje zgłoszony komunikat, stan lub
  wygląd, i sprawdź te warunki, a nie tylko powtórzone kroki zgłaszającego;
- porównaj własne dowody (zrzuty, pomiary, odpowiedzi) z dowodami dołączonymi
  do zgłoszenia; jeżeli własny dowód pokazuje ten sam obraz, który zgłaszający
  uznał za błędny, wniosek o poprawnym działaniu jest nieuprawniony;
- nie zastępuj objawu własnym kryterium poprawności; jeżeli źródło nie określa,
  na czym polega błąd, zadaj pytanie `[open]`.

## Inne operacje objęte tą samą regułą

Przy naruszeniu niezmiennika lub kontroli dostępu ustal z treści reguły,
które operacje w module właściciela muszą jej przestrzegać. Uwzględnij też
inne sposoby pobierania zasobu. Dla każdej operacji prześledź warunek wejścia,
miejsce egzekwowania reguły i rzeczywisty skutek zapisu. Inny odczyt może już
zapewniać ochronę. Dodatkowe naruszenie pokaż na konkretnym przebiegu z dowodem
w kodzie i skutkiem dla użytkownika. Jeśli naprawa wykracza poza zlecenie,
zgłoś ją użytkownikowi osobno lub zapytaj o rozszerzenie. Bez zgody pozostaw
ją poza WP.
