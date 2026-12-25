# Setup & Deployment Guide

## Lokale Entwicklung

```bash
# Dependencies installieren
npm install

# Server starten (Port 3000)
node server-v2.js

# Oder mit Auto-Reload
npx nodemon server-v2.js
```

**URLs:**
- Buchungsformular: http://localhost:3000/booking
- Admin-Panel: http://localhost:3000/admin
- AGB: http://localhost:3000/agb
- Datenschutz: http://localhost:3000/datenschutz
- Deeplink-Beispiel: http://localhost:3000/booking?location=1

## Projektstruktur

```
rent-it-digital/
├── server-v2.js          # Express Backend (alle API-Routes, PDF-Generierung)
├── database-v2.js        # SQLite Schema, Migrationen, Default-Template
├── pricing.js            # Preisformel, Template-Engine, Rabatte, Kaution
├── validation.js         # Express-Validator Middleware
├── auth.js               # JWT Auth, Audit-Logging, 30-Tage-Löschfrist für IPs im Audit-Log
├── client-ip.js          # Besucher-IP ohne Port (req.ip)
├── html-escape.js        # Werte für HTML-Ausgaben maskieren, Unterschrift als Bild
├── email.js              # E-Mail-Versand via Resend (Bestätigung, Admin, Vertrag-PDF)
├── config.js             # Fahrzeugtypen-Konfiguration
├── .env                  # Umgebungsvariablen (RESEND_API_KEY, JWT_SECRET)
├── stellplatz.db         # SQLite Datenbank (wird automatisch erstellt)
├── public/
│   ├── admin.html        # Admin-Dashboard (Tabs: Dashboard, Firmen, Standorte, Preise)
│   ├── booking-v2.html   # Buchungsformular
│   ├── booking-v2.js     # Buchungsformular JS
│   ├── agb.html          # Allgemeine Geschäftsbedingungen
│   ├── datenschutz.html  # Datenschutzerklärung (DSGVO)
│   └── index.html        # Landing Page
└── SETUP-GUIDE.md        # Diese Datei
```

## Umgebungsvariablen (.env)

```
RESEND_API_KEY=re_xxx          # Resend API Key für E-Mail-Versand
JWT_SECRET=xxx                 # JWT Secret (optional, wird sonst zufällig generiert)
EMAIL_FROM=Name <x@domain.com> # Absender-Adresse (optional)
PORT=3007                      # Server-Port (default: 3000)
BASE_URL=https://str...        # Basis-URL für Links in E-Mails
```

## E-Mail-Versand

E-Mails werden über [Resend](https://resend.com) versendet. Drei Trigger:

| Trigger | Empfänger | Inhalt |
|---|---|---|
| Neue Buchung | Kunde | Buchungsbestätigung mit Zusammenfassung |
| Neue Buchung | Vermieter (Firma-Email) | Benachrichtigung + Deeplink zum Admin-Panel |
| Vertrag abgeschlossen | Kunde + Vermieter | Vollständiger Vertrag als PDF-Anhang |

Die Absender-Adresse kann pro Firma im Admin-Panel unter "Firmen → E-Mail" konfiguriert werden.
Im Vertrag wird die dort hinterlegte E-Mail als Kontaktadresse verwendet.

## Preisformel

Alle Preise werden aus **einem einzigen Grundpreis** berechnet (editierbar im Admin unter "Preise"):

```
Preis = (Grundpreis + Längenzuschlag) × Kategoriefaktor
```

| Parameter | Wert |
|---|---|
| Grundpreis | 100€ netto (für Halle, bis 5m) |
| Längenzuschlag | ab >5m: +10€ pro 0,5m Schritt |
| Halle | ×1,00 |
| Überdacht | ×0,75 |
| Außenstellplatz | ×0,50 |

**Kaution:** 1 Monatsmiete (brutto)

Der Grundpreis wird in der `settings`-Tabelle gespeichert und über `Admin → Preise` geändert.

## Vertragstemplate

Das Vertragstemplate ist in der Datenbank gespeichert (`contract_templates`-Tabelle) und verwendet eine Handlebars-ähnliche Syntax:

- `{{variable}}` — Variablen-Ersetzung
- `{{#if variable}}...{{/if}}` — Bedingte Anzeige
- `{{#unless variable}}...{{/unless}}` — Anzeige wenn Variable nicht gesetzt

Wichtige Template-Variablen:
- `access_code` — Schlüsseltresor-Code (aus Location, wenn vorhanden)
- `company_email` — E-Mail der Firma (aus Company)
- `base_url` — Basis-URL für Links zu AGB/Datenschutz im Vertrag
- `discount_code` / `discount_amount` — nur angezeigt wenn Rabatt > 0

## Datenbank

SQLite-Datei `stellplatz.db` wird beim ersten Start automatisch erstellt mit:
- Alle Tabellen (companies, locations, vehicle_types, bookings, etc.)
- Default Contract Template
- Default Grundpreis (100€)
- Migrationen für neue Spalten (access_code, email, etc.)

**Backup:**
```bash
cp stellplatz.db stellplatz_backup_$(date +%Y%m%d).db
```

**Hinweis:** Beim Löschen von Standorten/Firmen werden alle abhängigen Datensätze (Buchungen, Invite-Tokens, Blackouts, Pricing-Rules, Rabatte) automatisch mit gelöscht (nach Bestätigung).

## Production Server

### Zugangsdaten

| | |
|---|---|
| **Host** | labs.remoterepublic.com |
| **User** | deploy |
| **App-Pfad** | /opt/str |
| **Dienst** | systemd-Unit `str` |
| **Port** | 3007 |
| **URL** | https://str.remoterepublic.com |
| **Git Remote** | github.com:karlgrey/digital-contracts.git |
| **Reverse Proxy** | Caddy (auto-HTTPS) |

### Deployment

`npm ci` statt `npm install` (Fix 07.08.2026 — `npm install` schrieb bei jedem
Deploy Formatrauschen ins Lockfile, weil es Änderungen jenseits des reinen
Installierens zulässt; `npm ci` installiert exakt nach Lockfile und lässt es
unangetastet). Node-Version explizit gepinnt (v22.20.0 via nvm), nicht über
den `default`-Alias, damit ein späteres `nvm alias default` auf eine andere
Version den Deploy nicht stillschweigend umstellt.

```bash
# 1-Liner: Pull + Restart
ssh deploy@labs.remoterepublic.com 'export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && nvm use 22.20.0 && cd /opt/str && git pull origin main && npm ci && sudo -n systemctl restart str'
```

### Einzelschritte (bei Problemen)

```bash
# Verbinden
ssh deploy@labs.remoterepublic.com

# NVM laden (nötig für node/npm) und Version pinnen
export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && nvm use 22.20.0

# In App-Verzeichnis
cd /opt/str

# Lock-File zurücksetzen (nur falls der Server-Stand vom Repo abweicht,
# z. B. nach einem manuellen npm install auf dem Server — vorher per
# `git diff package-lock.json` prüfen, ob das wirklich unschädlich ist)
git checkout -- package-lock.json

# Code aktualisieren
git pull origin main

# Dependencies exakt nach Lockfile installieren (schreibt das Lockfile
# NICHT um — bei neuen Dependencies lokal package-lock.json committen)
npm ci

# Neustart
sudo -n systemctl restart str

# Status prüfen
systemctl status str
journalctl -u str -n 20 --no-pager
```

### Dienst-Befehle (systemd)

```bash
systemctl status str              # Zustand, PID, Laufzeit
journalctl -u str -n 50           # Letzte Log-Zeilen
journalctl -u str -f              # Live-Logs
sudo -n systemctl restart str     # Neustart
```

### Datenbank-Backup (Server)

```bash
ssh deploy@labs.remoterepublic.com 'cp /opt/str/stellplatz.db /opt/str/stellplatz_backup_$(date +%Y%m%d).db'
```

### Template in Production-DB aktualisieren

Das Default-Template in `database-v2.js` wird nur bei einer neuen DB angewendet. Um das Template in einer bestehenden DB zu aktualisieren:

```bash
ssh deploy@labs.remoterepublic.com 'export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && cd /opt/str && node -e "
const db = require(\"./database-v2\");
db.prepare(\"UPDATE contract_templates SET body_md = ? WHERE is_active = 1\").run(NEUER_TEMPLATE_TEXT);
"'
```

Oder im Admin-Panel unter Vertragsvorlagen bearbeiten.

**Hinweis Kündigungsklausel (§2):** Das Default-Template enthält bereits eine Kündigungsklausel in §2 (Frist von einem Monat zum Monatsende). Bei **bestehenden** Production-DBs greift dieses Default nicht automatisch — die §2-Klausel muss manuell in das aktive Template übernommen werden (z. B. über das Admin-Panel unter Vertragsvorlagen). Der Kündigungs-Deeplink im PDF wird hingegen automatisch beim PDF-Bau aus `BASE_URL` und dem Buchungs-Token zusammengesetzt und erfordert **keine** Änderung am Template.

## API-Übersicht

### Public
| Methode | Endpoint | Beschreibung |
|---|---|---|
| GET | /api/locations | Alle Standorte (ohne Zugangscode, der steht nur im Admin und im Vertrag) |
| GET | /api/pricing/:locationId | Preise für Standort |
| GET | /api/availability | Verfügbarkeit prüfen |
| POST | /api/bookings | Neue Buchung erstellen |
| GET | /api/contract-preview/t/:token | Vertragsvorschau (HTML) über Zufallscode (`bookings.contract_token`) |
| GET | /api/contract/t/:token | Vertrag als PDF über Zufallscode |
| GET | /api/invite/:token | Invite-Token einlösen |
| POST | /api/cancellation/:token/verify | Kündigung: Token prüfen, Buchungsdetails zurückgeben |
| POST | /api/cancellation/:token/submit | Kündigung einreichen und Bestätigungsmail versenden |
| GET | /healthz | Health-Check |

### Admin (Bearer Token Auth)
| Methode | Endpoint | Beschreibung |
|---|---|---|
| POST | /api/admin/auth/login | Login |
| POST | /api/admin/auth/logout | Logout |
| GET | /api/contract-preview/:bookingId | Vertragsvorschau (HTML) über Buchungsnummer |
| GET | /api/contract/:bookingId | Vertrag als PDF über Buchungsnummer |
| GET | /api/admin/dashboard | Dashboard-Stats |
| GET | /api/admin/bookings | Buchungen (mit Filtern) |
| GET | /api/admin/bookings/export.csv | CSV-Export |
| POST | /api/admin/bookings/:id/sign-owner | Vermieter-Unterschrift |
| POST | /api/admin/bookings/:bookingId/cancel | Buchung als gekündigt markieren (`terminated`) |
| DELETE | /api/admin/bookings/:id | Buchung löschen |
| GET/POST/PUT/DELETE | /api/admin/companies/* | Firmen CRUD |
| GET/POST/PUT/DELETE | /api/admin/locations/* | Standorte CRUD |
| GET/PUT | /api/admin/pricing/config | Grundpreis lesen/ändern |
| GET/POST/DELETE | /api/admin/pricing/overrides | Preis-Overrides |
| GET/POST/DELETE | /api/admin/discounts/* | Rabatte CRUD |
| PUT | /api/admin/discounts/:id/toggle | Rabatt aktiv/inaktiv |
| GET/POST/DELETE | /api/admin/blackouts/* | Sperrzeiten CRUD |
| GET/POST | /api/admin/templates/* | Vertragsvorlagen |
| POST | /api/admin/invite-tokens | Einladungslink erstellen |
| GET | /api/admin/audit-log | Audit-Log |

### Seiten (Clean URLs)
| URL | Beschreibung |
|---|---|
| /booking | Buchungsformular |
| /booking?location=1 | Buchungsformular mit vorausgewähltem Standort |
| /booking?invite=TOKEN | Buchungsformular mit Invite-Token |
| /admin | Admin-Panel (Login erforderlich) |
| /agb | Allgemeine Geschäftsbedingungen |
| /datenschutz | Datenschutzerklärung |
| /kuendigung | Kündigungsformular (Token-basiert, aus PDF-Deeplink) |

## Buchungsformular-Validierung

Das Buchungsformular validiert in jedem Schritt:

**Step 1 — Stellplatz & Zeitraum:**
- Standort muss ausgewählt sein
- Fahrzeuggröße muss ausgewählt sein
- Start- und Enddatum müssen gesetzt sein
- Enddatum muss nach Startdatum liegen
- Mindestmietdauer: 1 Monat

**Step 2 — Persönliche Daten:**
- Vorname, Nachname, Adresse sind Pflichtfelder
- E-Mail-Adresse muss gültig sein
- AGB und Datenschutzerklärung müssen akzeptiert werden

**Step 3 — Vertragsvorschau**

**Step 4 — Unterschrift und Absenden**

## Buchungs-Status

| Status | Beschreibung |
|---|---|
| `pending` | Buchung eingegangen, noch keine Unterschriften |
| `tenant_signed` | Mieter hat unterschrieben |
| `active` | Beide Parteien haben unterschrieben, Vertrag aktiv |
| `terminated` | Vertrag wurde gekündigt (durch Mieter über Deeplink oder durch Admin) |
