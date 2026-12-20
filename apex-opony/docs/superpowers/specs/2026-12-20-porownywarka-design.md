# Porównywarka warsztatów APEX – projekt (zatwierdzony 20.12.2026)

**Cel:** jedna aplikacja dla klientów (nazwa platformy na razie: APEX). Klient wybiera usługę i auto, podaje lokalizację, widzi warsztaty w okolicy z ceną i najbliższym wolnym terminem, rezerwuje w wybranym. Każdy warsztat widzi tylko swoje rezerwacje, klientów i statystyki.

**Podejścia rozważone:** (A) porównywarka na stronie głównej, osobne strony warsztatów zostają pod /w/<adres> – wybrane; (B) osobna domena dla porównywarki – później, gdy będzie nazwa; (C) wyszukiwarka tylko w aplikacji APEX OPONY – odrzucone, bo myli warsztat z platformą.

**Ustalenia:**
- `/` = porównywarka APEX (film na wejście z nazwą APEX). Strona warsztatu APEX OPONY przechodzi pod `/w/apex-opony`, inne warsztaty jak dotąd `/w/<adres>`.
- Lokalizacja: „Użyj mojej lokalizacji” (GPS telefonu, zgoda przeglądarki) albo wybór miasta z listy. Pozycja nie jest zapisywana na serwerze.
- Wyniki: odległość, cena wybranej usługi z cennika warsztatu, najbliższy wolny termin (do 14 dni). Sortowanie: najbliżej / najtaniej / najszybciej. Mapa (OpenStreetMap). Bez płatnych wyróżnień.
- Warsztat sam włącza „Pokazuj mnie w porównywarce” i ustawia położenie w Ustawieniach. Zawieszone i niewłączone nie są pokazywane.
- Rezerwacja trafia tylko do wybranego warsztatu, ze źródłem „porównywarka”. Pulpit warsztatu pokazuje, ile wizyt przyszło z porównywarki.
- Administrator platformy nadal widzi tylko liczby.

**Dla wykonawcy:** wycena i wolne terminy liczone istniejącymi silnikami (quote, availability) dla każdego warsztatu osobno; limit 50 warsztatów i 100 km na jedno wyszukiwanie.
