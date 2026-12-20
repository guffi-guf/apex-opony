# APEX OPONY – system dla warsztatów wulkanizacyjnych

Wielofirmowy system rezerwacji i zarządzania warsztatem. Etapy 1–4: backend, logowanie, izolacja firm, wycena, dostępność, rezerwacje, panel warsztatu z kalendarzem (`/panel.html`).

## Wymagania

- Node.js **22.18 lub nowszy** (uruchamia TypeScript i SQLite bez dodatkowych pakietów)
- albo Docker + Docker Compose

## Uruchomienie lokalne

```bash
cp .env.example .env          # ustaw COOKIE_SECURE=0 lokalnie
npm run seed                  # dane demo: APEX OPONY + OPONEX Rybnik (fikcyjne)
node src/main.ts seed-storage # dołóż przechowalnię do starszej bazy demo
npm start                     # http://localhost:3000
npm test                      # 22 testy: wycena, dostępność, podwójne rezerwacje, kalendarz, izolacja firm, logowanie
```

`npm run seed` wypisze loginy kont demo i hasło (albo użyje `SEED_PASSWORD` z `.env`).

## Najważniejsze adresy API

| Metoda | Adres | Kto |
|---|---|---|
| GET | `/api/public/{warsztat}/config` | klient |
| POST | `/api/public/{warsztat}/quote` | klient – wycena |
| POST | `/api/public/{warsztat}/availability` | klient – wolne godziny |
| POST | `/api/public/{warsztat}/bookings` | klient – rezerwacja bez konta |
| GET/POST | `/api/public/{warsztat}/manage/{token}` (`/cancel`, `/reschedule`) | klient – link do rezerwacji |
| POST | `/api/auth/login`, `/api/auth/logout`, GET `/api/auth/me` | pracownicy |
| GET | `/api/staff/bookings?date=RRRR-MM-DD` | pracownicy |
| POST | `/api/staff/bookings`, `/api/staff/bookings/{id}/status` | recepcja, kierownik, właściciel, mechanik (statusy) |
| GET | `/api/staff/customers?q=` | recepcja, kierownik, właściciel |
| GET | `/api/staff/calendar?from=&to=`, `/api/staff/dashboard`, `/api/staff/requests` | pracownicy |
| POST | `/api/staff/bookings/{id}/move`, `/employee` | recepcja, kierownik, właściciel |
| POST/DELETE | `/api/staff/closures` | recepcja, kierownik, właściciel |
| GET/POST | `/api/staff/waitlist`, `/waitlist/{id}/status`, `/waitlist/{id}/notify` | recepcja, kierownik, właściciel |
| GET | `/api/admin/tenants` | SuperAdmin (bez danych osobowych) |

## Wdrożenie na VPS Hostinger (skrót)

1. Na serwerze: `git clone` repozytorium, `cp .env.example .env`, uzupełnij (`COOKIE_SECURE=1`).
2. `docker compose up -d --build` – aplikacja słucha tylko na `127.0.0.1:3000`.
3. W Caddy dodaj domenę: `apex.twojadomena.pl { reverse_proxy 127.0.0.1:3000 }` (HTTPS automatycznie).
4. Dane demo: `docker compose exec apex node src/main.ts seed`.
5. Kopie zapasowe: plik bazy w wolumenie `apex-data` (`/app/data/apex.db`) – kopiować codziennie poza serwer.

Żadna zmiana na serwerze produkcyjnym nie jest wykonywana bez zgody właściciela.

Szczegóły: `docs/ARCHITEKTURA.md`.
