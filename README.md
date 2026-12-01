# Mötesuppföljning på LinkedIn

En liten webbapp för mötesbokare. När ett möte bokats söker bokaren upp personen, ser direkt om ni är
connectade på LinkedIn, väljer ett mallmeddelande, redigerar det och skickar. Integrationen mot LinkedIn
går via [LinkupAPI](https://linkupapi.com).

## Så fungerar det

1. **Importera ringlistan** (fliken *Importera*): CSV-fil från Excel eller inklistrad text. Kolumner som
   känns igen: `Förnamn`, `Efternamn` (eller `Namn`), `Företag`, `Titel`, `LinkedIn`, `E-post`, `Telefon`.
   Semikolon (svensk Excel), komma och tab fungerar. Personer med samma LinkedIn-URL uppdateras i stället
   för att dubbleras.
2. **Sök på namn** (fliken *Skicka*): träfflistan visar status för varje person:
   - 🟢 **Connectade**: meddelandet skickas direkt.
   - 🔴 **Ej connectade**: en connect-förfrågan skickas först (med valfri notis, max 300 tecken), och
     meddelandet köas.
   - 🔵 **Inbjudan skickad**: meddelandet köas, ingen ny förfrågan skickas.
   - 🟡 **Har bjudit in dig**: acceptera inbjudan på LinkedIn, så skickas meddelandet automatiskt.

   Statusen kontrolleras mot LinkedIn när en person öppnas (om den är äldre än 12 timmar) och alltid
   precis innan något skickas.
3. **Välj mall och redigera**: mallen fylls i med personens namn, företag, mötesdatum och mötestid.
   Texten kan sedan ändras fritt innan den skickas.
4. **Uppföljning**: ett bakgrundsjobb kontrollerar köade meddelanden (var 30:e minut som standard). När
   personen accepterat skickas meddelandet. Fliken *Logg* visar alla utskick, och där kan väntande utskick
   avbrytas. En förfrågan som inte accepterats inom 30 dagar markeras som utgången.

Personer som saknar LinkedIn-URL kan kopplas med knappen **Hitta på LinkedIn**, som söker på namn och
företag. Det går också att klistra in URL:en.

### Mallar

Under fliken *Mallar* skapar och redigerar du mallar. Platshållare:

| Platshållare | Blir |
|---|---|
| `{förnamn}` `{efternamn}` `{namn}` | Personens namn |
| `{företag}` `{titel}` | Från ringlistan |
| `{mötesdatum}` | t.ex. "tisdag 8 december" |
| `{mötestid}` | t.ex. "10:00" |
| `{bokare}` | Namnet bokaren loggade in med |

Varje mall har en meddelandetext och en valfri notis till connect-förfrågan. Om en platshållare inte
fyllts i varnar appen innan något skickas.

## Kom igång

Kräver Node.js 22.5 eller senare (appen använder Nodes inbyggda SQLite).

```bash
npm install
```

```bash
cp .env.example .env
```

Fyll sedan i `.env`:

- `LINKUP_API_KEY`: API-nyckeln från LinkupAPI:s dashboard.
- `LINKUP_ACCOUNT_ID`: id:t för **ditt** LinkedIn-konto i LinkupAPI. Du får det när kontot kopplas,
  antingen i LinkupAPI:s dashboard eller med anropet nedan, där `li_at` är din LinkedIn-sessionscookie.
  Om LinkedIn kräver tvåstegsverifiering svarar API:t med `checkpoint_required`; se LinkupAPI:s
  dokumentation för checkpoint-steget.

  ```bash
  curl -X POST https://api.linkupapi.com/v2/login -H "x-api-key: DIN_NYCKEL" -H "content-type: application/json" -d '{"platform":"linkedin","login_token":"DIN_LI_AT_COOKIE","country":"SE"}'
  ```
- `APP_USERS`: vilka som får logga in, som `namn:lösenord` separerade med semikolon, t.ex.
  `APP_USERS=Niklas:hemligt1;Lisa:hemligt2`. Namnet loggas på varje utskick och kan användas i
  mallarna som `{bokare}`. (Alternativt `APP_PASSWORD`: ett gemensamt lösenord där valfritt namn anges.)
- `SESSION_SECRET`: en lång slumpsträng, t.ex. från `openssl rand -hex 32`.

Starta sedan:

```bash
npm start
```

Öppna http://localhost:3000.

### Testläge

Sätt `LINKUP_MOCK=1` för att prova allt utan att något skickas till LinkedIn. Status härleds då från
URL:en: innehåller den `connected` räknas ni som connectade, innehåller den `pending` finns en väntande
inbjudan, och annars är ni inte connectade. En skickad connect-förfrågan "accepteras" vid nästa kontroll.

### Tester

```bash
npm test
```

## Drift

Appen måste köras som en **server som alltid är igång**, eftersom bakgrundsjobbet följer upp
connect-förfrågningar och databasen är en fil (`data/app.db`). Passar t.ex. Railway, Render, Fly.io eller
en egen VPS med en beständig disk. Serverless-plattformar som Vercel passar inte.

- Kör bakom HTTPS. Sätt `TRUST_PROXY=1` om appen ligger bakom en proxy/lastbalanserare.
- Säkerhetskopiera `data/app.db`.

## Kostnad och LinkedIn-gränser

- I LinkupAPI kostar varje statuskontroll, connect-förfrågan och meddelande 1 credit (obegränsat på
  per-seat-pris). Bakgrundsjobbet gör en statuskontroll per väntande utskick och körning, så med 20
  väntande utskick och 30 minuters intervall blir det cirka 960 credits per dygn. Höj
  `POLL_INTERVAL_MINUTES` (t.ex. till 120) om det blir dyrt.
- LinkedIn begränsar antalet connect-förfrågningar per vecka (ungefär 100–200 beroende på konto).
- Har en connect-förfrågan nyligen dragits tillbaka kan LinkedIn vägra en ny i cirka 3 veckor. Appen
  säger då till.

## Struktur

```
src/server.js     Express-server, API, inloggning och bakgrundsjobb
src/outreach.js   Flödet: kolla status → skicka direkt eller connect-förfrågan + kö
src/linkup.js     LinkupAPI-klient (check_invitation, invite, send, search_people) och testläge
src/csv.js        CSV-import och normalisering av LinkedIn-URL:er
src/db.js         SQLite-schema och förinlagda mallar
public/           Gränssnittet (HTML/CSS/JS utan byggsteg)
test/             Enhetstester
```
