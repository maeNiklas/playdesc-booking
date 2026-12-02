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
4. **Uppföljning**: när personen accepterar skickar LinkupAPI en webhook till appen och meddelandet
   går iväg direkt. Som reserv kontrolleras alla väntande utskick en gång per dygn (Vercel Cron), och
   knappen *Kolla väntande nu* under *Logg* gör samma sak direkt. Fliken *Logg* visar alla utskick, och
   där kan väntande utskick avbrytas. En förfrågan som inte accepterats inom 30 dagar markeras som utgången.

### Användare

Under **Användare** (syns bara för administratörer) lägger du till de som ska kunna logga in. Du anger
namn, lösenord (minst 8 tecken, eller låt appen skapa ett) och roll:

- **Användare**: kan importera, söka, skicka och redigera mallar.
- **Administratör**: kan dessutom lägga till, ändra och ta bort användare.

Var och en kan byta sitt eget lösenord via **Byt lösenord** i menyn. En borttagen användare loggas ut
direkt. Lösenorden sparas som scrypt-hash i databasen. Kontona i `APP_USERS` är fasta
administratörskonton som alltid fungerar, även om något gått fel med databasen. De ändras i Vercel.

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

## Version 2 (bara administratörer)

Administratörer väljer efter inloggning mellan **Meeting booked** (version 1, det användarna ser) och
**Version 2**. Allt i Version 2 kräver administratörsroll även i API:t.

- **New Contacts**: tidslinje med nya kontakter på de anslutna LinkedIn-kontona och kontakternas
  aktivitet (inlägg och delningar från flödet, samt inlägg, kommentarer och reaktioner för bevakade kontakter).
- **Bevakade**: kontakter vars aktivitet hämtas en gång per dygn (ca 3 credits per kontakt).
- **Företagsmatchning**: ta emot ett företag via webhook (`POST /api/inbound/company?token=…` med
  `company_name`, `domain` och/eller `linkedin_url`). Appen tar fram företagets LinkedIn-sida (verifierad mot
  domänen när det går) och söker förstagradskontakter som jobbar där för varje anslutet konto. Svaret
  innehåller kontakterna direkt, och allt sparas i appen. Adressen med nyckel finns på sidan.
- **Context**: upload or write markdown documents about what you do (offer, ideal customers, tone of
  voice). Active documents are given to the AI.
- **Prospects**: people at matched companies grouped per company, scored 0–100 by AI against the
  Context, the company's signal and the person's role. Per person you can generate a LinkedIn message
  (if a connected account is already connected to them) or a connection request note (max 300
  characters), edit it and send it from the chosen account.
- **Settings → AI providers**: Claude (`claude-opus-5-5`) is used first, ChatGPT (model configurable) as
  fallback. Keys are stored AES-256-GCM-encrypted with a key derived from `SESSION_SECRET` – if that
  secret changes, the keys have to be entered again.
- **LinkedIn Setup**: vilka konton som är kopplade till LinkupAPI.
- **Webhooks**: nya kontakter skickas som signerad JSON till valfria adresser.

## Driftsättning: Vercel + Supabase

1. **Supabase**: skapa ett projekt på [supabase.com](https://supabase.com). Gå till *Connect* (eller
   *Project Settings → Database*) och kopiera anslutningssträngen för **Transaction pooler** (port 6543).
   Byt `[YOUR-PASSWORD]` mot databaslösenordet du valde. Tabellerna skapas automatiskt första gången
   appen startar.
2. **Vercel → Settings → Environment Variables**: lägg in

   | Variabel | Värde |
   |---|---|
   | `DATABASE_URL` | Anslutningssträngen från Supabase |
   | `LINKUP_API_KEY` | API-nyckeln från LinkupAPI:s dashboard |
   | `LINKUP_ACCOUNT_ID` | id:t för ditt LinkedIn-konto i LinkupAPI (se nedan) |
   | `APP_USERS` | `namn:lösenord`, flera separerade med semikolon, t.ex. `Niklas:hemligt1;Lisa:hemligt2` |
   | `SESSION_SECRET` | Lång slumpsträng (`openssl rand -hex 32`) |
   | `CRON_SECRET` | Lång slumpsträng, skyddar den dagliga kontrollen |

   Vill du prova utan att något skickas till LinkedIn: sätt `LINKUP_MOCK=1` i stället för de två
   LinkupAPI-variablerna.
3. **Gör en ny deploy** (miljövariabler gäller först efter deploy).
4. **Släpp in bokaren och LinkupAPI**: om *Settings → Deployment Protection → Vercel Authentication* är
   påslaget måste man vara inloggad på Vercel för att nå appen. Stäng av det (appen har egen inloggning),
   annars kommer varken bokaren eller LinkupAPI:s webhook in.
5. **Aktivera automatisk uppföljning**: logga in, gå till *Logg* och klicka **Aktivera**. Appen
   registrerar då en webhook hos LinkupAPI för `accepted_invitation`, med signerade anrop.
   Signeringsnyckeln sparas i databasen.

### LinkedIn-kontot i LinkupAPI

`LINKUP_ACCOUNT_ID` får du när ditt LinkedIn-konto kopplas, antingen i LinkupAPI:s dashboard eller med
anropet nedan, där `li_at` är din LinkedIn-sessionscookie. Om LinkedIn kräver tvåstegsverifiering svarar
API:t med `checkpoint_required`; se LinkupAPI:s dokumentation för checkpoint-steget.

```bash
curl -X POST https://api.linkupapi.com/v2/login -H "x-api-key: DIN_NYCKEL" -H "content-type: application/json" -d '{"platform":"linkedin","login_token":"DIN_LI_AT_COOKIE","country":"SE"}'
```

## Köra lokalt

Kräver Node.js 22 eller senare. Utan `DATABASE_URL` används en inbyggd Postgres (PGlite) i `data/pglite`.

```bash
npm install
```

```bash
cp .env.example .env
```

Fyll i `APP_USERS` och sätt `LINKUP_MOCK=1` (eller LinkupAPI-nycklarna) i `.env`, och starta:

```bash
npm start
```

Öppna http://localhost:3000. Lokalt kontrolleras väntande utskick var 30:e minut (`POLL_INTERVAL_MINUTES`).

### Testläge

Med `LINKUP_MOCK=1` skickas inget till LinkedIn. Status härleds då från URL:en: innehåller den
`connected` räknas ni som connectade, innehåller den `pending` finns en väntande inbjudan, och annars
är ni inte connectade. En skickad connect-förfrågan "accepteras" vid nästa kontroll.

### Tester

```bash
npm test
```

## Kostnad och LinkedIn-gränser

- I LinkupAPI kostar varje statuskontroll, connect-förfrågan och meddelande 1 credit (obegränsat på
  per-seat-pris). Webhook-bevakningen kostar enligt LinkupAPI cirka 10 credits per dygn på
  credit-pris. Den dagliga reservkontrollen gör en statuskontroll per väntande utskick.
- LinkedIn begränsar antalet connect-förfrågningar per vecka (ungefär 100–200 beroende på konto).
- Har en connect-förfrågan nyligen dragits tillbaka kan LinkedIn vägra en ny i cirka 3 veckor. Appen
  säger då till.

## Struktur

```
api/index.js      Vercel-funktion: tar emot alla /api/*-anrop
src/app.js        API, inloggning, webhook och schemalagd kontroll
src/outreach.js   Flödet: kolla status → skicka direkt eller connect-förfrågan + kö → skicka vid accept
src/linkup.js     LinkupAPI-klient (check_invitation, invite, send, search_people, webhooks) och testläge
src/db.js         Postgres-schema (Supabase), förinlagda mallar
src/config.js     Inställningar från miljövariabler
src/server.js     Lokal körning med npm start
src/csv.js        CSV-import och normalisering av LinkedIn-URL:er
public/           Gränssnittet (HTML/CSS/JS utan byggsteg)
vercel.json       Routning till api/ och daglig Vercel Cron
test/             Tester
```
