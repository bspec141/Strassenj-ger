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
9. Empfohlen: In den Optionen bei „Overland-Token“ auf **Neu** tippen, im Worker ein zweites Secret
   `INGEST_TOKEN` mit diesem Wert anlegen. Die Overland-Adresse enthält dann nur noch diesen Token,
   der Punkte **senden, aber nicht lesen** kann. Wer ihn in die Finger bekommt, sieht deine Spuren nicht.

### 3. Overland (GPS-Aufzeichnung)
1. **Overland GPS Tracker** aus dem App Store installieren (gratis).
2. Die „Adresse für Overland“ aus den Optionen der Web-App kopieren und in Overland als
   **Receiver Endpoint** eintragen.
3. Standortzugriff **„Immer“** erlauben, Tracking einschalten.
4. Empfohlen: Desired Accuracy *Best/10 m*, Activity Type *Other* (damit auch Spaziergänge aufgezeichnet werden),
   Pause Updates Automatically *aus*, Continuous Tracking Mode *Both*, Visit Tracking *an*.

Fertig: Overland schickt die Punkte automatisch, die Web-App holt sie beim Öffnen ab.

## Funktionen
- **Welt-HUD**: erkundete km weltweit (jede Strecke zählt nur beim ersten Mal), Level, Länder,
  gefahren 🚗 / gelaufen 🚶 – antippen öffnet die Statistik
- Erkundete Strassen leuchten blau (gefahren) bzw. grün (nur zu Fuss), die Hintergrundkarte zeigt alle anderen grau
- **Erkunden – weltweit**: schlägt die nächste unerkundete Strasse vor → „Navigieren mit Google Maps“.
  Ausserhalb von Zürich lädt die App das Strassennetz rund um dich live aus OpenStreetMap (Overpass,
  ~10×10 km-Kacheln, 120 Tage auf dem Handy zwischengespeichert)
- **Route planen – weltweit**: Tour durch unerkundete Strassen nach Zeit (15 Min–2 h) oder Umkreis, optional zurück
  zum Start; beachtet Einbahnstrassen; Navigation in Etappen à 9 Stopps über Google Maps oder im Fahrmodus
- **Level & Abzeichen**: Level L braucht 25·(L−1)² km – Level 30 ≈ 21'000 km, **Endboss (Level 100) ≈ 245'000 km**.
  18 Abzeichen mit Stufen (km, Länder, Kontinente, Städte, Spaziergänge, Roadtrip, Wochen-Rekord, Serie,
  3 Länder an einem Tag, Nachtfahrten, Wendekreis, Äquator, Polarkreis, Nullmeridian …)
- **Karten-Ebenen** (◐): Normal, **Nebel** (die Welt ist dunkel, nur wo du warst ist sie aufgedeckt),
  **Länder & Städte** (bereiste Länder eingefärbt, besuchte Städte als Punkte, antippen für Details)
- **Zeitreise**: deine Spuren nach Datum abspielen, ganze Geschichte oder eine einzelne Tour
- **Tour-Details**: Tour antippen → Karte, Tempo-Verlauf, Pausen, neu erkundet; Fahrzeug umschalten,
  ergänzte (rekonstruierte) Teile entfernen oder die Tour ganz ausblenden (rückgängig in ⚙ Optionen)
- **Tempo vs. Limit** (in den Tour-Details): holt die Tempolimits entlang der Strecke aus OpenStreetMap (`maxspeed`,
  sonst Landes-Standard nach Strassentyp, als „geschätzt“ markiert), vergleicht mit dem GPS-Tempo, färbt die Spur
  (grün im Limit → rot über +20), zeigt die schlimmsten Stellen mit Tempo-Schild und eine Spass-Rechnung nach dem
  Bussgeldkatalog des Landes, in dem du gefahren bist (CH, DE, AT, FR, IT, ES, PT, MA, PL, CZ, HU, SI, HR, RS, LI; ca.). Nur für Touren mit echtem GPS-Tempo; Ergebnis wird auf dem Handy gespeichert
- **Jahresrückblick**: km, Länder, Entdeckertage, Monate, Rekorde – als Bild teilbar
- **Story**: Jahr, Monat, Woche oder eine Tour als animierte Karte abspielen (Satellit, Farbe pro Monat/Woche/Tag) und als Video teilen
- **Orte**: Länder mit Fortschritt, Kontinente, besuchte Städte ab 15'000 Einw. (Natural Earth),
  pro Stadt „% der Strassen erkundet“
- **Live-Modus**: Bildschirm bleibt an, Karte folgt dir, Strassen leuchten live auf, Tempo + neue km
  (erkennt automatisch, ob du gehst oder fährst)
- Antippen einer beliebigen Strasse: Status + „Hierhin navigieren“
- Statistik: neue km pro Woche, nach Strassentyp, Fahrten, Fahrzeit,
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
- Alles, was nur auf dem Handy entsteht (Live-Touren, GPX-/Foto-Import, gefüllte Lücken), landet in einer
  Upload-Warteschlange und wird beim nächsten Sync auf den Server geschoben – so sehen alle Geräte dasselbe.
- Ausgeblendete Touren werden als Markierung auf dem Server gespeichert, nicht gelöscht.
- Kanton-Zürich-Fortschritt ist optional (⚙ Optionen).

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
