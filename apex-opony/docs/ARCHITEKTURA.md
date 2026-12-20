# APEX OPONY – audyt i architektura (etap 1)

Stan na 20.12.2026.

## 1. Audyt istniejącej aplikacji

Obecna wersja testowa („Wulkanizacja – wersja testowa”) to **jeden plik HTML** opublikowany jako artefakt Claude, z bazą dokumentów artefaktu.

| Obszar | Stan | Ocena |
|---|---|---|
| Wygląd | Styl E: grafit + pomarańcz, zdjęcie opony, animacja odjazdu, panel na komputer | Zostaje bez zmian (decyzja właściciela). Dochodzi przełącznik jasny/ciemny |
| Wycena | Liczona w przeglądarce, ceny w złotówkach (liczby zmiennoprzecinkowe) | Do zastąpienia: wycena tylko na serwerze, w groszach |
| Rezerwacje | Dokumenty w bazie artefaktu, sprawdzenie zajętości w przeglądarce | Brak ochrony przed jednoczesną rezerwacją; brak numerów i linku do zmiany |
| Dane | Wszystko w jednej kolekcji, jedna firma | Brak izolacji firm, brak ról |
| Panel | Brak logowania | Krytyczne przed użyciem z prawdziwymi danymi |
| Powiadomienia | Symulacja w aplikacji | Do zrobienia w etapie 7 |

**Kopia bezpieczeństwa** (przed zmianami): `backup/` – plik aplikacji, zdjęcia i eksport 22 rezerwacji z bazy. Wersja testowa nie została zmieniona.

## 2. Decyzja technologiczna

Specyfikacja wskazuje Next.js + Prisma + PostgreSQL. W środowisku, w którym powstaje ten etap, **instalowanie pakietów jest zablokowane** (brak dostępu do internetu), więc rdzeń zbudowano wyłącznie na tym, co wbudowane w Node.js 22:

- **TypeScript** uruchamiany bezpośrednio przez Node 22 (bez kroku budowania),
- **SQLite** (`node:sqlite`) jako baza – jeden plik, transakcje, ograniczenia unikalności,
- **`node:http`** jako serwer REST API,
- **`node:crypto`** – hasła scrypt, tokeny, TOTP,
- **`node:test`** – testy.

Zero zależności zewnętrznych = zero podatności w paczkach i prosta instalacja na VPS.

Silniki (wycena, dostępność, rezerwacje) są czystymi modułami bez zależności od frameworka. Przejście na **PostgreSQL** (gdy wzrośnie liczba firm) oznacza: przeniesienie schematu z `src/db.ts` 1:1, włączenie Row Level Security po `tenant_id` i podmianę warstwy `TenantScope`. Interfejs (Next.js lub obecny HTML) korzysta z tego samego API.

## 3. Model multi-tenant

```
Platforma (SuperAdmin)
 └── Warsztat (tenant) – slug w adresie, np. /api/public/apex-opony/...
      ├── stanowiska, godziny otwarcia, przerwy, blokady/dni wolne
      ├── usługi, cennik felg 12–24″, typy pojazdów, dopłaty, rabaty
      ├── klienci (unikalni po telefonie), pojazdy (unikalne po rejestracji)
      ├── rezerwacje + zajęte kawałki czasu stanowisk
      ├── pracownicy z rolami
      └── dziennik zdarzeń
```

Zasady izolacji:

1. Każda tabela z danymi firmy ma `tenant_id`.
2. Jedyny dostęp do danych firmy to klasa `TenantScope`, która wpisuje `tenant_id` do każdego zapytania. Identyfikator firmy pochodzi z sesji pracownika albo z adresu publicznego – nigdy z treści żądania.
3. Link klienta (token) działa tylko pod adresem swojego warsztatu.
4. SuperAdmin widzi liczby (klienci, pojazdy, wizyty), nie dane osobowe.
5. Testy automatyczne sprawdzają, że firma B nie odczyta ani nie zmieni rezerwacji firmy A.

## 4. Silniki biznesowe

**Wycena** (`src/pricing.ts`) – zawsze na serwerze, w groszach brutto:
cena za komplet wg felgi (stal/alu, 12–24″) albo za koło albo stała → dopłata za typ pojazdu (%) → opcje (Run Flat, TPMS, niskoprofilowe) za koło → dodatki → rabat (procentowy/kwotowy, z datą ważności) → VAT zawarty → czas realizacji. Każda firma ma własny cennik.

**Dostępność** (`src/availability.ts`) – godziny otwarcia, przerwa, liczba stanowisk, blokady całego warsztatu lub stanowiska (urlopy, dni wolne), czas usługi zaokrąglany do siatki 15 min, wyprzedzenie dla dzisiejszych rezerwacji, dodatkowy czas na przygotowanie opon z przechowalni.

**Rezerwacja** (`src/booking.ts`) – jedna transakcja `BEGIN IMMEDIATE`: ponowna wycena, sprawdzenie dostępności, wybór stanowiska, zapis klienta/pojazdu, numer `AP-2612-0001`, zajęcie kawałków czasu w tabeli `booking_slots`, której klucz główny `(firma, stanowisko, data, minuta)` **fizycznie uniemożliwia** podwójną rezerwację, nawet przy dwóch równoczesnych zapisach. Klient dostaje jednorazowy link (w bazie tylko skrót SHA-256) do podglądu, zmiany i anulowania.

## 5. Bezpieczeństwo (zrobione w etapie 2)

- hasła: scrypt + sól, porównanie w stałym czasie, ten sam czas odpowiedzi dla nieistniejącego konta,
- sesje: losowy token w ciasteczku HttpOnly + SameSite, w bazie tylko skrót, wygasanie po 12 h, wylogowanie,
- dwuskładnikowe logowanie (TOTP, zgodne z Google Authenticator) dla SuperAdmina i właściciela,
- role i uprawnienia sprawdzane na serwerze (mechanik może tylko prowadzić wizytę, recepcja nie widzi panelu platformy itd.),
- limity zapytań (ogólny, zapisy, logowanie, link klienta),
- blokada żądań z obcych stron (sprawdzenie nagłówka Origin), tylko JSON, limit rozmiaru,
- walidacja i czyszczenie danych wejściowych, cena nigdy nie pochodzi od klienta,
- dziennik zdarzeń (logowania, rezerwacje, zmiany statusów),
- sekrety wyłącznie w zmiennych środowiskowych (`.env.example`), brak haseł w kodzie.

## 6. Plan dalszych etapów

| Etap | Zakres | Stan |
|---|---|---|
| 1 | Audyt, kopia, architektura | ✅ |
| 2 | Baza, backend, logowanie, izolacja firm | ✅ rdzeń |
| 3 | Silnik rezerwacji, dostępność, wycena | ✅ rdzeń |
| 4 | Panel właściciela i kalendarz (dzień/tydzień/miesiąc, przeciąganie, statusy w kolorach, lista rezerwowa) | ✅ |
| 5 | Przechowalnia opon i magazyn (karty kompletów, lokalizacje M1-A-03-02-04, wizualizacja, QR, PDF, podpis) | |
| 6 | Panel klienta (logowanie linkiem e-mail/kodem SMS) | |
| 7 | Powiadomienia (web push, SMS, e-mail – tryb demo) i marketing | |
| 8 | Finanse i statystyki, eksport PDF/CSV/Excel | |
| 9 | SuperAdmin i abonamenty (Przelewy24/Stripe – tryb demo) | |
| 10 | Strona warsztatu w obecnym stylu + przełącznik jasny/ciemny, wersja mobilna | |
| 11 | Testy, optymalizacja, wdrożenie na VPS | |

Funkcje wymagające płatnych usług (SMS, płatności, reklamy) będą gotowe w kodzie, ale wyłączone do czasu podania danych dostępowych i zgody właściciela.

## 7. Etap 4 – panel warsztatu (20.12.2026)

Adres: `/panel.html`. Jeden plik, bez bibliotek, działa na komputerze i telefonie (na telefonie dolne menu). Przełącznik **jasny / ciemny** zapamiętywany w przeglądarce.

- **Pulpit**: dzisiejsze wizyty, nowe i oczekujące zgłoszenia, auta w warsztacie, do odbioru, zakończone, wolne godziny, obłożenie stanowisk, przychód dziś i w miesiącu (tylko zakończone wizyty), zarezerwowane w miesiącu, liczba klientów, lista rezerwowa; wykres przychodu z 30 dni i najpopularniejsze usługi.
- **Kalendarz**: widok dnia (kolumna na stanowisko), tygodnia i miesiąca. Przeciąganie wizyt myszką; na telefonie przytrzymanie karty, potem przesunięcie (zapasowo formularz „Przenieś wizytę”). Zmiana godziny, dnia, stanowiska i pracownika. Godziny otwarcia, przerwy i blokady widoczne w siatce, linia „teraz”.
- **Statusy z kolorami**: nowe, oczekujące, potwierdzone, klient przyjechał, w realizacji, do odbioru, zakończone, anulowane, nie przyjechał. Mechanik może zmieniać tylko statusy prowadzenia wizyty.
- **Dodawanie wizyty**: klient telefoniczny (dowolny wolny termin) albo bez rezerwacji (najbliższe wolne godziny dziś, od razu status „klient przyjechał”). Wycena liczona na żywo przez serwer.
- **Blokady**: cały warsztat lub stanowisko, cały dzień lub godziny, z powodem; nie da się przykryć istniejącej wizyty.
- **Zgłoszenia**: nowe i oczekujące rezerwacje z przyciskami Potwierdź / Oczekuje / Odwołaj.
- **Lista rezerwowa**: po anulowaniu, „nie przyjechał” albo przeniesieniu wizyty panel pokazuje osoby czekające na ten dzień; „Powiadom” zapisuje wiadomość w trybie demo (nic nie jest wysyłane).

Nowe tabele (migracja 2): `waitlist`, `notifications`, kolumna `bookings.employee_id`.

Testy: 22 automatyczne (w tym izolacja firm dla kalendarza, listy rezerwowej i blokad) + przeklikanie panelu w przeglądarce na laptopie i telefonie.

## 8. Etap 5 – przechowalnia opon (20.12.2026)

- **Baza (migracja 3):** `storage_locations` (regał / półka / miejsce, kod np. `A-2-3`), `tire_sets` (komplet: klient, auto, sezon, rozmiar, marka, DOT, bieżnik, ilość, felgi, stan, opłata, opłacone do, status), `storage_events` (historia: przyjęcie, przeniesienie, wyjęcie przed wizytą, wydanie, opłata, przypomnienie).
- **Jedno miejsce = jeden komplet** pilnuje indeks unikalny w bazie, nie tylko kod aplikacji.
- **Kod QR:** każdy komplet ma losowy kod (`qr_token`). QR zawiera adres `…/panel.html#s=<kod>`. Zeskanowany zwykłym aparatem telefonu otwiera kartę kompletu w panelu; bez zalogowania nic nie pokazuje. Generator QR jest w `public/qr.js` (bez bibliotek), sprawdzony dekoderem OpenCV.
- **Etykiety do druku:** miejsce, rejestracja, numer, rozmiar, sezon, felgi i samo nazwisko. Bez telefonu klienta.
- **Powiązanie z kalendarzem:** zakładka „Do przygotowania” pokazuje wizyty „odbiór z przechowalni” na 7 dni i komplety tych klientów z miejscem w magazynie. Z karty wizyty można przejść do opon klienta albo przyjąć opony do przechowalni.
- **Przypomnienia** o kończącym się okresie: tylko zapis w tabeli `notifications` ze statusem `demo`, bez wysyłki.
- **Uprawnienia:** podgląd – wszyscy pracownicy (mechanik tylko czyta); przyjęcie, przeniesienie, wydanie – właściciel, kierownik, recepcja, magazynier; dodawanie regałów – właściciel i kierownik.
- **Dane demo:** `node src/main.ts seed-storage` dokłada magazyn do istniejącej bazy demo (pomija firmy, które już mają regały).
- **Jeszcze nie ma:** zdjęć opon (potrzebny magazyn plików), płatności online, prawdziwej wysyłki SMS.

## 9. Wiele warsztatów (20.12.2026)

- **Ustawienia warsztatu** (tylko właściciel, zakładka „Ustawienia”): dane firmy, godziny otwarcia z przerwą, stanowiska (dodawanie, zmiana nazwy, wyłączanie – zablokowane, jeśli są zaplanowane wizyty), cennik usług, ceny wg rozmiaru i rodzaju felgi, mnożniki dla rodzajów pojazdów, dopłaty. Zmiany od razu działają w wycenie i wolnych terminach. Każda zmiana w dzienniku zdarzeń.
- **Strona dla klientów każdego warsztatu:** `/w/<adres-warsztatu>`, np. `/w/oponex-rybnik`. Nazwa w intro i tytule z bazy, kolor akcentu z motywu warsztatu. Strona główna `/` to APEX OPONY.
- **Panel administratora platformy** (konto `superadmin`): lista warsztatów z liczbami (bez danych osobowych klientów), zakładanie warsztatu ze startowym cennikiem i kontem właściciela (hasło startowe pokazywane raz), zmiana abonamentu i statusu. Zawieszenie wylogowuje pracowników i wyłącza stronę klienta.
- **Zmiana hasła** dla każdego pracownika; wylogowuje inne urządzenia.
- **Jeszcze nie ma:** płatności za abonament, własne zdjęcia/logo warsztatu, własna domena dla warsztatu, prawdziwe SMS/e-mail.
