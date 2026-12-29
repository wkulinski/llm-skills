---
name: module-atlas-sync
description: >-
  Utrzymuje atlas modułów wskazany przez `MODULE_INDEX_DOC` jako zwięzłą mapę
  ról, punktów wejścia, powiązań i API modułów oraz odnośników do `MAIN_DOC`.
  Użyj, gdy zmienia się struktura lub dokumentacja modułów.
shared_files:
  - _shared/references/runtime-core.md
  - _shared/references/skill-routing-policy.md
  - _shared/references/runtime-quality-procedures.md
  - _shared/references/skill-structure-contract.md
  - _shared/references/runtime-collaboration-guidelines.md
  - _shared/references/symbolic-navigation-and-editing-policy.md
  - _shared/scripts/env-load.sh
  - _shared/consumer.json
  - _shared/templates/_shared.dist.json
  - _shared/scripts/shared-settings.mjs
  - _shared/scripts/consumer-config.mjs
  - _shared/scripts/is-main-module.mjs
  - _shared/scripts/repo-root.mjs
---

# $module-atlas-sync

## Kontrakt struktury skilla
- Stosuj `<skills_root>/_shared/references/skill-structure-contract.md`: notacja
  ścieżek, priorytet zasad i semantyka `shared_files` (deklaracja dostępności
  i odczyt na żądanie).

## Cel
Utrzymuj i aktualizuj atlas modułów wskazany przez `MODULE_INDEX_DOC` tak, aby
był krótki, dokładny i łatwy do skanowania. Głównym wynikiem pracy skilla jest
zawsze zaktualizowany atlas modułów. Atlas jest warstwą orientacyjną, a nie
zamiennikiem pełnej dokumentacji modułów.

## Wymagane ustawienia ścieżek
Ścieżki dokumentów pobieraj osobno w B poleceniem
`node <skills_root>/_shared/scripts/shared-settings.mjs documentation.<KLUCZ>`.

- Wymagane:
  - `MAIN_DOC`: główny dokument projektu.
  - `MODULE_INDEX_DOC`: plik atlasu modułów do aktualizacji.
  - `MODULE_DOCS_GLOB`: glob dla README dokumentacji modułów.

## Kiedy używać
- Gdy moduł został dodany, usunięty, przemianowany albo zmienił zakres.
- Gdy zmieniła się struktura modułów, dokumentacja modułów, relacje między modułami, publiczne API albo punkty wejścia modułów.
- Gdy utworzono, zmieniono zastosowanie lub lokalizację albo usunięto mechanizm do ponownego użycia.
- Gdy atlas modułów wymaga sprawdzenia spójności względem `MAIN_DOC` i dokumentacji modułów.

## Przepływ
1. Odczytaj zasady z `./AGENTS.md` projektu B.
2. Odczytaj `MAIN_DOC`, `MODULE_INDEX_DOC` i `MODULE_DOCS_GLOB`.
3. Jeśli któregoś z wymaganych kluczy brakuje, zatrzymaj się i dopytaj użytkownika.
4. Przeczytaj `MAIN_DOC` i `MODULE_INDEX_DOC`.
5. Dla każdego dotkniętego modułu przeczytaj tylko odpowiedni README znaleziony przez `MODULE_DOCS_GLOB`.
6. Jeśli `MODULE_INDEX_DOC` nie istnieje, utwórz go razem z brakującymi katalogami nadrzędnymi.
7. Porównaj wpisy z poniższym szablonem i doprowadź atlas do zgodności.
8. Preferuj skracanie albo usuwanie treści zamiast dopisywania kolejnych akapitów.
9. Jeśli czegoś nie da się podeprzeć dokumentacją repo albo kodem, pomiń to i oznacz jako follow-up.

## Szablon wpisu
Każdy moduł w atlasie wskazanym przez `MODULE_INDEX_DOC` zapisuj w poniższym
układzie. Pole „Mechanizmy i wzorce” jest opcjonalne: pomiń je, jeśli nie ma
potwierdzonych pozycji. Pozostałe pola zachowują stały układ.

```md
- [Nazwa](../src/Nazwa/Docs/README.md) — <jednozdaniowa rola modułu>.
  - Punkty wejścia: <krótka lista lub `brak potwierdzonych`>
  - Mechanizmy i wzorce: <funkcja i zastosowanie; odsyłacz do punktu wejścia w kodzie; opcjonalny odsyłacz do opisu>
  - Powiązania: <krótka lista modułów lub `brak potwierdzonych`>
  - Czytać, gdy: <krótka lista sytuacji>
  - Nie czytać, gdy: <krótka lista sytuacji>
  - Główna dokumentacja: `<MAIN_DOC>`, `<README modułu>`
```

Zasady wpisów:
- Jeden wpis na jeden moduł.
- Opisy mają być krótkie i skanowalne.
- Nie duplikuj w atlasie pełnej dokumentacji modułu.
- Używaj atlasu do wyboru kolejnych dokumentów do czytania, nie jako zamiennika tych dokumentów.

Pole „Mechanizmy i wzorce” umieszczaj przy module będącym właścicielem danego
rozwiązania; nie zakładaj nazwy `Shared`. Jedna pozycja opisuje jeden spójny
mechanizm, nie każdą jego klasę lub funkcję. Wybieraj pozycje, które pomagają
znaleźć rozwiązanie do ponownego użycia albo analogiczny wzorzec, bez tworzenia
pełnego katalogu helperów i kopiowania kontraktów z kodu. Na przykład pozycja
„Filtrowanie identyfikatorów w gridach” może wskazywać istniejące filtry różnych
typów i sytuację ich zastosowania. Odsyłacze muszą prowadzić do rzeczywiście
istniejących plików; planowanego mechanizmu nie opisuj jako dostępnego.

Przy zmianie zastosowania lub lokalizacji popraw właściwą pozycję, a po
usunięciu mechanizmu usuń nieaktualny wpis lub wskaż istniejącego następcę.
Brak pozycji w atlasie nie jest dowodem braku rozwiązania w kodzie.

## Szybkie kontrole
- `rg -n "^-" <MODULE_INDEX_DOC>`
- `rg -n "README.md|src/.*/Docs/README.md" <MODULE_INDEX_DOC>`

## Oczekiwany wynik
Najpierw zapisz zaktualizowany plik wskazany przez `MODULE_INDEX_DOC`, a dopiero potem zwróć zwięzły raport o znalezionych uszkodzonych linkach, nieaktualnych opisach, brakujących modułach albo lukach w powiązaniach.
