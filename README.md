# Strassenjäger

Forza-artige Erkundungskarte – weltweit, zu Fuss und im Fahrzeug: Alles, wo du schon warst, leuchtet
(gefahren blau, gelaufen grün). Oben steht, wie viele km der Welt du erkundet hast, mit Level und Ländern
(Kanton-Zürich-Fortschritt optional unter ⚙ Optionen). Mit Statistiken, „Erkunden“-Vorschlägen und Navigation über Google Maps.

```
iPhone (Overland, Hintergrund-GPS) ──► Cloudflare Worker + D1 ──► Web-App (GitHub Pages)
```

Alles kostenlos: GitHub Pages, Cloudflare (Gratis-Tarif, keine Kreditkarte), OpenStreetMap, OpenFreeMap.

## Einrichtung

### 1. Web-App (GitHub Pages)
1. Repository → **Settings → Pages → Source: „GitHub Actions“**.
2. Tab **Actions** → „Bauen & veröffentlichen“ → **Run workflow** (oder einfach pushen).
   Lädt das Strassennetz aus OpenStreetMap (dauert ein paar Minuten) und veröffentlicht die App.
3. App öffnen: `https://bspec141.github.io/Strassenj-ger/`
4. In Safari: **Teilen → Zum Home-Bildschirm**.

Die Strassendaten werden monatlich automatisch aktualisiert.

### 2. Empfänger (Cloudflare Worker)
1. Konto auf <https://dash.cloudflare.com> erstellen (gratis).
2. **Storage & Databases → D1 → Create** → Name `strassenjaeger`.
3. **Workers & Pages → Create → Worker** („Hello World“) → Name `strassenjaeger` → **Deploy**.
4. **Edit code** → Inhalt von [`worker/worker.js`](worker/worker.js) komplett einfügen → **Deploy**.
5. Worker → **Settings → Bindings → Add → D1 database** → Variablenname `DB`, Datenbank `strassenjaeger`.
6. In der Web-App unter ⚙ Optionen bei „Token“ auf **Neu** tippen und den Token kopieren.
7. Worker → **Settings → Variables and Secrets → Add** → Typ *Secret*, Name `TOKEN`, Wert = dein Token.
8. In der Web-App die Worker-URL (`https://strassenjaeger.DEINNAME.workers.dev`) eintragen → **Speichern & testen**.

### 3. Overland (GPS-Aufzeichnung)
1. **Overland GPS Tracker** aus dem App Store installieren (gratis).
2. Die „Adresse für Overland“ aus den Optionen der Web-App kopieren und in Overland als
   **Receiver Endpoint** eintragen.
3. Standortzugriff **„Immer“** erlauben, Tracking einschalten.
4. Empfohlen: Desired Accuracy *Best/10 m*, Activity Type *Other* (damit auch Spaziergänge aufgezeichnet werden),
   Pause Updates Automatically *an*, Resume with Geofence *an*.

Fertig: Overland schickt die Punkte automatisch, die Web-App holt sie beim Öffnen ab.

## Funktionen
- **Welt-HUD**: erkundete km weltweit (jede Strecke zählt nur beim ersten Mal), Level, Länder,
  gefahren 🚗 / gelaufen 🚶 – antippen öffnet die Statistik
- Erkundete Strassen leuchten blau (gefahren) bzw. grün (nur zu Fuss), die Hintergrundkarte zeigt alle anderen grau
- **Erkunden**: schlägt die nächste unerkundete Strasse vor → „Navigieren mit Google Maps“
- **Route planen**: Tour durch unerkundete Strassen nach Zeit (15 Min–2 h) oder Umkreis, optional zurück
  zum Start; beachtet Einbahnstrassen; Navigation in Etappen à 9 Stopps über Google Maps oder im Fahrmodus
- **Live-Modus**: Bildschirm bleibt an, Karte folgt dir, Strassen leuchten live auf, Tempo + neue km
  (erkennt automatisch, ob du gehst oder fährst)
- Antippen einer beliebigen Strasse: Status + „Hierhin navigieren“
- Statistik: % des Kantons, neue km pro Woche, nach Strassentyp, Fahrten, Fahrzeit,
  Höchstgeschwindigkeit, Auto/Motorrad (in der Fahrtenliste auf 🚗 tippen zum Umschalten)
- **Weltweit**: Fahrten ausserhalb von Zürich und alle Spaziergänge leuchten als GPS-Spur,
  erkundete km pro Land, „Alles auf der Karte zeigen“ (Ländergrenzen: Natural Earth, Public Domain)
- **Lücken füllen**: Drosselt iOS die Aufzeichnung (Stromsparmodus, wenig Akku) und kommt nur alle paar Minuten
  ein Punkt, ergänzt die App die Strecke automatisch mit der Strassenroute (OSRM) – nur wenn Zeit und Tempo
  zu einer Autofahrt passen (20–150 km/h, kein grosser Umweg)
- **Foto-Import**: rekonstruiert Autofahrten aus Datum + Ort deiner Fotos (Routen: OSRM)
- GPX-Import (z. B. alte Aufzeichnungen)

## Daten & Backup
- Deine Punkte liegen an zwei Orten: in **deiner Cloudflare-Datenbank (D1)** und lokal auf dem Handy.
  Es gibt kein Strassenjäger-Konto – dein Cloudflare-Konto ist das Konto.
- **⚙ Optionen → 💾 Backup speichern** erstellt eine Datei mit allen Punkten (gzip). Am iPhone
  „In Dateien sichern“ → iCloud Drive. Nach 30 Tagen ohne Backup erinnert die App daran.
- **Backup laden** stellt alles wieder her und lädt es auf Wunsch auf einen leeren Server hoch.
- Zusätzlich hat Cloudflare D1 „Time Travel“: Dashboard → D1 → Datenbank → Time Travel,
  damit lässt sich die Datenbank auf einen Zeitpunkt der letzten Tage zurücksetzen.
- Das Repository ist öffentlich – Backups deshalb **nie** ins Repo legen.

## Wie „erkundet“ berechnet wird
- Strassen werden in ~50 m-Stücke geteilt. Ein Stück gilt als erkundet, wenn die GPS-Spur
  höchstens 20 m daneben und in Fahrtrichtung der Strasse verläuft.
- **Zu Fuss oder Fahrzeug**: über ~30 s gemittelt schneller als ~14 km/h = Fahrzeug (Auto, Töff, Velo),
  langsamer = zu Fuss. Kurze langsame Stücke mitten in einer Fahrt (Stau, Rangieren) zählen zur Fahrt.
  Beim Gehen zählen nur Punkte mit ≥ 20 m Abstand, damit GPS-Zittern im Stillstand nicht als Spaziergang gilt.
- **Welt-km**: Die Erde ist in ~50 m-Zellen eingeteilt. Gezählt wird nur die Strecke in Zellen, in denen du
  noch nie warst – dieselbe Strasse zweimal bringt also nichts.
- Gezählt werden befahrbare Strassen (Autobahn bis Quartierstrasse); Feldwege, Parkplätze
  und private Strassen nicht.

## Lokal testen
```bash
cd public && python3 -m http.server 8000
```
`public/data/roads.json` wird von `scripts/build-roads.mjs` erzeugt (braucht Internet).
