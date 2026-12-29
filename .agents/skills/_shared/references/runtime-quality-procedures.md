# QUALITY-PROCEDURES

## Zasada ogólna
Kroki poniżej wykonuj zawsze w odpowiednim momencie.
Jeśli krok odwołuje się do skilla (`$...`), to skill jest źródłem prawdy dla procedury operacyjnej.

## 1. Przed rozpoczęciem pracy
### Decyzja agenta głównego

1. Stosuj `./runtime-core.md`. Samo rozpoczęcie komunikacji i odpowiedź
   niewymagająca wiedzy o repozytorium nie wywołują odświeżenia.
2. Przy pracy z projektem przed zależną decyzją przeczytaj `AGENTS.md`
   konsumenta B i lokalne reguły startowe. Według `./skill-structure-contract.md`
   pobierz osobno `documentation.AGENT_RULES_DOC` i `documentation.QUALITY_PROCEDURES_DOC`
   przez `../scripts/shared-settings.mjs` w B. Przeczytaj skonfigurowane dokumenty.
   Obowiązki z osobnych plików stosuj od razu, także przy ponownym użyciu
   kontekstu. Brak wymaganego klucza blokuje korzystający z niego skill.
3. Przed wyborem procedury zastosuj `./skill-routing-policy.md`. Agent główny
   sam wykonuje `$context-refresh` na jawne żądanie, a przy pracy z projektem
   także wtedy, gdy brakuje aktualnego kontekstu lub ważnego manifestu albo
   zadanie jest nieznane lub przekrojowe. Użyj `Quick` domyślnie i przy
   automatycznym odświeżeniu. `Full` wymaga wyraźnego żądania użytkownika.
4. W pozostałych przypadkach korzystaj z aktualnego kontekstu i doczytuj
   punktowo. Przed ponownym użyciem sprawdź manifest przez
   `<skills_root>/_shared/scripts/context-manifest.mjs verify <manifest>`
   w B, aktualność konfiguracji i dostępność wymaganych treści w swojej sesji.
   Używaj wyłącznie manifestu w wersji 2. Samodzielnie sprawdź obowiązkowe instrukcje, także przy cudzym
   wpisie `full`. Przy zmianie instalacji lub wątpliwości pobierz aktualny tekst.
5. Przy większym rozpoznaniu stosuj kryteria z `./repository-context.md`.
   Delegowane role działają według swoich poleceń i nie odświeżają kontekstu.

### Przed pracą techniczną

1. Ustal cel i kryteria akceptacji. Przeczytaj całość tych procedur jakości.
   Przed zależną czynnością zastosuj odpowiednie wytyczne z
   `./runtime-collaboration-guidelines.md`, w tym zasady konsultacji,
   bezpiecznej edycji i weryfikacji. Przed pracą z kodem zastosuj
   `./symbolic-navigation-and-editing-policy.md`.
2. Rozstrzygnij profil i zastosuj aktywne standardy w terminach określonych
   przez `./project-profiles.md`. Błąd konfiguracji zatrzymuje procedurę.
3. Zweryfikuj entrypointy narzędzi projektu **wyłącznie** przez helper `.agents/skills/_shared/scripts/env-load.sh`:
   - wyznacz przez `resolve_tool_cmd` wyłącznie narzędzia potrzebne w wykonywanym kroku; nie wymagaj zestawu narzędzi PHP z samego wyboru workflow lub profilu,
   - nie wyprowadzaj ścieżek ręcznie z `tools.binPath` i nie stosuj dodatkowych heurystyk,
   - `resolve_tool_cmd` ładuje aktywne pliki env repo automatycznie.
   - wyjątek: `$qa-run` w trybie macierzy JSON uruchamia komendy 1:1 z macierzy `.agents/config/qa-run.matrix.json` po uwzględnieniu opcjonalnego `.agents/config/qa-run.matrix.local.json` (bez discovery entrypointów).
   - punktowe testy i komendy diagnostyczne uruchamiaj wyłącznie przez kanoniczny entrypoint repozytorium; nie składaj równoległych komend, które tworzą inne środowisko niż kanoniczne, w tym inną tożsamość projektu Compose.

## 2. Po utworzeniu nowego pliku
1. Podejrzyj zawartość pliku i sprawdź, czy powstał poprawnie.
2. Sprawdź `git status`, aby potwierdzić pojawienie się zmiany.
3. Dla nowych plików PHP uruchom `<COMPOSER_CMD> dump-autoload --no-scripts`, gdzie `<COMPOSER_CMD>` pochodzi z preflightu opartego o `resolve_tool_cmd`.

## 3. W trakcie implementacji
1. Implementuj zgodnie z `./runtime-collaboration-guidelines.md` oraz aktywnym baseline/override.
2. Utrzymuj zasadę evidence-based: decyzje i raportowanie opieraj na realnych odczytach/komendach.
3. Rytm i dopuszczalność kontroli (rozpoznanie konsumentów, odbiór nazwanego przyrostu, ponowienia, pełna bramka) określa wyłącznie `./runtime-collaboration-guidelines.md` §5; wykonanie i raport — `$qa-run`.
4. Nie rozszerzaj zakresu bez decyzji użytkownika, zwłaszcza dla zmian high-risk. Operacje usuwające wolumeny lub dane wymagają jawnej zgody użytkownika, chyba że zostały wprost zlecone.
5. Przed wyborem końcowego testu/lintu uruchom `node <skills_root>/_shared/scripts/targeted-check-decision.mjs` z parametrami wynikającymi z kryteriów, feedbacku i matrixa. Znaczenie wyników `RUN_TARGETED_TEST`, `RUN_MATRIX_CHECK`, `REVIEW_ONLY` i `ENV_BLOCKER` oraz ich limity określa `./runtime-collaboration-guidelines.md` §5.
   - niepowodzenie narzędzia raportuj na etapie, na którym wystąpiło (np. brak CLI, uruchomienie, połączenie, wykonanie komendy), i nie uogólniaj pojedynczego błędu do niedostępności środowiska.

## 4. Przed zakończeniem zadania
1. Jeśli zadanie dotyczy istniejącego planu albo work package, zastosuj
   `$plan-execute`; dla bezpośredniej implementacji bez planu zastosuj
   `$code-implement`, zgodnie z `./skill-routing-policy.md`. Jawne polecenie
   użytkownika konkretnego skilla (np. `$code-implement`) ma pierwszeństwo nad
   tym rozpoznaniem intencji.
2. Jeśli potrzebujesz szybkiej auto-weryfikacji: uruchom `$review-quick`.
3. Jeśli przygotowujesz commit: uruchom `$git-commit` (zawiera QA, commit-message i commit flow).
4. Jeśli trzeba uporządkować dokumentację: uruchom `$docs-sync`.

## 5. Po commicie / finalna kontrola
1. Potwierdź wynik procedury (np. czysty `git status`) i jawnie zgłoś ewentualne celowo pozostawione zmiany.
2. W podsumowaniu wskaż wykonane kroki jakości oraz ograniczenia/ryzyka.

## 6. Zasada skills-first
- Procedury QA/commit/commit-message/review utrzymuj w skillach, nie w dokumentach projektu.
- Jeśli znajdziesz rozbieżność: popraw odpowiedni skill, a nie dubluj kroków w wielu miejscach.
