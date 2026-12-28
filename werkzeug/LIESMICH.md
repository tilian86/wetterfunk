# Warngebiete neu bauen

`regionen/*.json` enthält die Umrisse der Warngebiete für Österreich,
Slowenien, Kroatien und Italien. Daraus bestimmt die App, in welchem
Warngebiet ein Ort liegt — MeteoAlarm liefert nämlich nur Gebietsnamen,
keine Grenzen.

Die Dateien liegen fertig im Verzeichnis und ändern sich fast nie. Neu
bauen muss man sie nur, wenn ein Land seine Warngebiete umschneidet:

```bash
cd werkzeug
python3 meer.py     # Maske "nah an der Adria" (braucht numpy, shapely, matplotlib)
python3 bau.py      # Umrisse je Land -> ../regionen/*.json
```

`bau.py` erwartet `gebiete.json` daneben — die Liste der aktuellen
Warngebietsnamen je Land. Die zieht man sich aus den MeteoAlarm-Feeds:
`https://feeds.meteoalarm.org/api/v1/warnings/feeds-<land>`.

Grenzen: geoBoundaries (CC BY 4.0), auf 1/1000 Grad gerundet und
delta-kodiert. Die Zuordnung der kroatischen Gespanschaften auf die sieben
Vorhersageregionen des DHMZ und die slowenischen Landesviertel stehen als
Tabellen oben in `bau.py`.

## messung/ — Tagessymbol und Sonnenstunden nachmessen

Vergleicht die Vorhersage der letzten drei Jahre (Open-Meteo Historical
Forecast) mit den DWD-Messungen (Bright Sky). Daraus stammen die Schwellen
in `daySymbol()` und die Eichkurve `sonneGeeicht()` in `js/app.js`.

```bash
cd werkzeug/messung
python3 symbol_messung.py               # Regensymbol gegen gemessene Sonne
python3 symbol_messung.py --stuttgart   # Gegenprobe am Ort der Sonnen-Station
python3 sonne_eichung.py --stuttgart    # Fehler der Sonnenstunden, roh und geeicht
python3 trocken_klassen.py              # trockene Tage je Sonnenanteil
python3 regen_phasen.py                 # Regen-Rat und Regenphasen gegen den Regenmesser
python3 ortskorrektur_hoehe.py          # Ortskorrektur aus fremder Station: hilft sie? (--paare: jedes Paar)
python3 niesel_risiko.py                # „0,0 mm, aber Regenrisiko": wie oft ist es draußen doch nass?
python3 temperatur_mischung.py --jahr   # Temperatur: Mittelweg, feines Modell oder beide? (--tage3: drei Tage voraus)
python3 niesel_radar.py zwei            # Radar zeigt nur einen Hauch: ist es draußen nass? (ohne „zwei": letzte sechs Stunden)
python3 niesel_verlauf.py               # Niesel über Stunden: seit wann, wie sicher, geht es weiter? (gut 2 Min.; „--alt": gleiche Daten neu auswerten)
```

`niesel_radar.py` (28.12.2026) prüft Radarwerte unter der Regen-Schwelle gegen das
gemeldete Wetter. Zwei Tage, 189 Stationen, 31.700 Meldungen: Radar ab 0,2 mm/h ist
zu 84 % draußen nass, jedes Bild der letzten zehn Minuten ab 0,06 mm/h zu 71–74 %,
ganz leeres Radar zu 5 %. Daher `NIESEL_RADAR = 0.06` im Regen-Satz („nieselt es
wohl leicht"), nur Anzeige, keine Meldung. In sonst trockener Umgebung stimmt der
Hinweis nur gut jedes zweite Mal, Bewölkung als Zusatzbedingung bessert das nicht.
Winterwetter — im Sommer noch einmal laufen lassen.

`temperatur_mischung.py` (25.12.2026) prüft die Temperatur-Verfahren an zehn
Stationen bis 45 km um Tübingen, jede an ihrem eigenen Ort. Zwölf Monate, 82.000
Stunden, mittlerer Fehler einen Tag voraus: feines Modell 1,29 °C, Mittelweg aus
sechs Modellen 1,30 °C, beide zur Hälfte 1,25 °C — in jedem Monat besser als der
Mittelweg allein, auch drei Tage voraus und mit Ortskorrektur (1,14 → 1,11 °C).
In acht Städten von Hamburg bis Freiburg (92 Tage) unentschieden: 0,94 °C.
Daher `mitFeinem()` in `js/app.js` und `tempAppBei()` in `worker/pruefung.js`.

`niesel_verlauf.py` (28.12.2026) begründet die Sätze ab v253: „nieselt es seit etwa
11 Uhr" (ab zwei Stunden zu 86 % wirklich nass, deshalb ohne „wohl"), der eine
erlaubte Aussetzer (6 von 7 Bildern: 71 %), die Entwarnung ohne „Trocken" (Hauch nach
einem Regen: 84 % nass) — und was es bewusst NICHT gibt: ein „bis …" für Niesel (das
angesagte Ende stimmt nur in zwei von drei Fällen) und ein Regen-Symbol allein wegen
der Station. Zwei Wintertage, 190 Stationen; im Sommer wiederholen.

`niesel_risiko.py` (21.12.2026) prüft Stunden, für die weniger als 0,2 mm
gerechnet sind, gegen das gemeldete Wetter von 27 Stationen (nicht gegen den
Regenmesser — Niesel fängt der kaum). Ergebnis: Jeder sechste Tag, den die App
durchweg „trocken" zeigt, ist doch nass. Mit einem Hinweis ab 15 % Regenrisiko
sind Tage mit Hinweis zu 29 % nass, Tage ohne nur zu 11 %; höhere Schwellen
treffen nicht öfter, verpassen aber mehr. Das feinere Risiko von ICON-D2 hilft
nicht zusätzlich. Daher `NIESEL_AB = 15` im Regen-Satz der App („wohl trocken —
etwas Niesel ist möglich").

`ortskorrektur_hoehe.py` (15.12.2026) nimmt jede Temperatur-Station im Umkreis
einmal als „Ort" und lernt die Korrektur aus einer anderen. Ergebnis: Eine
fremde Station macht die Temperatur schlechter als gar keine Korrektur — daher
die Grenzen `VERSATZ_MAX_KM` und `VERSATZ_MAX_HOEHE` in der App und `ORT_MAX_…`
in `worker/pruefung.js`.

`regen_phasen.py` (17.11.2026) vergleicht die Viertelstundenwerte des
Modells mit den Zehn-Minuten-Werten des Regenmessers Rottenburg-Kiebingen.
Daraus stammen zwei Regeln: Eine einzelne trockene Viertelstunde trennt
keine Regenphasen (Worker, `regenLage`), und der Rat richtet sich auch nach
der Regensumme der Stunde ringsum (`stundenStaerke()` in `js/app.js`). Die
Messwerte muss man vorher von Hand holen — der Weg steht im Kopf der Datei.

Wichtig: Sonnenschein misst der DWD nur an wenigen Stationen. Für Tübingen
liefert Bright Sky die Werte von Stuttgart-Schnarrenberg (36 km). Deshalb
jede Schwelle auch mit `--stuttgart` prüfen — dort passen Vorhersage und
Messung zum selben Ort. Abrufe landen in `cache/` (nicht im Repo, ~35 MB).
