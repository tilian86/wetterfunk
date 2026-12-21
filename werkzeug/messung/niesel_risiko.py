#!/usr/bin/env python3
"""Niesel: Wie oft ist es draußen nass, obwohl die Rechnung 0,0 mm sagt?

Anlass (21.12.2026): Über Tübingen fiel von 17:40 bis 18:30 flächig leichter
Regen (Radar: 0,1–0,6 mm/h, in Summe rund 0,3 mm). Gerechnet waren für jede
Stunde des Tages 0,0 mm. Die App zählt eine Stunde erst ab 0,2 mm als Regen
und schrieb deshalb „Die nächsten 24 Stunden bleiben trocken. Regenrisiko
max. 15 %". Das feine Modell ICON-D2 nannte für dieselben Stunden dagegen
40, 65 und 30 Prozent — die App fragt aber die Standardquelle von Open-Meteo
ab, und deren Risiko stammt aus einem gröberen Ensemble.

Zwei Fragen:
  1. Taugt die Regenwahrscheinlichkeit als Hinweis auf Niesel, wenn die Menge
     unter 0,2 mm bleibt — und ab welchem Wert?
  2. Welche der beiden Risikozahlen taugt dafür besser?

Wahrheit ist NICHT der Regenmesser (der zeigte am 21.12. 0,0 mm), sondern das
gemeldete Wetter der Station (`condition` bei Bright Sky: rain, sleet, snow …).
Geprüft wird an jeder Station der Umgebung, die das Wetter meldet; die
Vorhersage gilt für ihre Koordinaten. Die Menge kommt immer aus der
Standardquelle (wie in der App), nur das Risiko wechselt:

  Standard   Risiko der Standardquelle (bisher in der App)
  ICON-D2    Risiko des feinen Modells
  höheres    der größere der beiden Werte

Vorhersage: Open-Meteo historical-forecast (jeweils der letzte Lauf vor der
Stunde). Das ist der GÜNSTIGSTE Fall — morgens sieht man einen älteren Lauf.
Für die Wahrscheinlichkeit gibt es bei Open-Meteo keine Vortagsläufe.

Aufruf:  python3 niesel_risiko.py
"""
import datetime as dt, hashlib, json, os, sys, urllib.error, urllib.parse, urllib.request

HIER = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HIER, 'cache')
TUE = (48.5216, 9.0576)
RUECK = 92
NASS = {'rain', 'sleet', 'snow', 'hail', 'thunderstorm'}
STUFEN = [(0, 10), (10, 20), (20, 30), (30, 50), (50, 70), (70, 101)]
SCHWELLEN = [10, 15, 20, 30, 40, 50]


def hol(url):
    os.makedirs(CACHE, exist_ok=True)
    pfad = os.path.join(CACHE, 'nr_' + dt.date.today().isoformat() + '_'
                        + hashlib.sha1(url.encode()).hexdigest()[:16] + '.json')
    if os.path.exists(pfad):
        with open(pfad) as f:
            return json.load(f)
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'wetter-messung'}),
                                timeout=90) as r:
        d = json.load(r)
    with open(pfad, 'w') as f:
        json.dump(d, f)
    return d


def vorhersage(lat, lon, von, bis, modell=None):
    """Stunde → (Menge, Risiko). Ohne `modell` die Standardquelle wie in der App."""
    p = dict(latitude=lat, longitude=lon, timezone='Europe/Berlin',
             hourly='precipitation,precipitation_probability', start_date=von, end_date=bis)
    if modell:
        p['models'] = modell
    H = hol('https://historical-forecast-api.open-meteo.com/v1/forecast?' + urllib.parse.urlencode(p))['hourly']
    return {t[:13]: (H['precipitation'][i], H['precipitation_probability'][i]) for i, t in enumerate(H['time'])}


def messung(dwd_id, von, bis):
    try:
        d = hol(f'https://api.brightsky.dev/weather?dwd_station_id={dwd_id}&date={von}&last_date={bis}&tz=Europe/Berlin')
    except urllib.error.HTTPError:                      # Station ohne Daten im Zeitraum
        return {}
    return {w['timestamp'][:13]: w['condition'] for w in d.get('weather') or [] if w.get('condition') is not None}


def stationen():
    d = hol(f'https://api.brightsky.dev/sources?lat={TUE[0]}&lon={TUE[1]}&max_dist=45000')
    gesehen, aus = set(), []
    for s in sorted(d['sources'], key=lambda s: s['distance']):
        i = s.get('dwd_station_id')
        if not i or i in gesehen or s['observation_type'] != 'historical':
            continue
        gesehen.add(i)
        aus.append(dict(id=i, name=s['station_name'], lat=s['lat'], lon=s['lon'], km=s['distance'] / 1000))
    return aus


def main():
    heute = dt.date.today()
    von, bis = heute - dt.timedelta(days=RUECK), heute - dt.timedelta(days=1)
    arten = ['Standard', 'ICON-D2', 'höheres']
    stunden = {a: {s: [0, 0] for s in STUFEN} for a in arten}       # n, nass
    tage = {a: {s: [0, 0] for s in SCHWELLEN} for a in arten}       # gemeldet: n, davon nass
    trockenTage = nassTage = 0                                      # „trockene" Tage gesamt / davon doch nass
    regen = [0, 0]
    benutzt = 0
    for s in stationen():
        m = messung(s['id'], von, bis)
        if len(m) < 24 * 40:                            # meldet das Wetter nicht (nur Regenmesser)
            continue
        std = vorhersage(s['lat'], s['lon'], von, bis)
        d2 = vorhersage(s['lat'], s['lon'], von, bis, 'icon_d2')
        benutzt += 1
        jeTag = {}                                      # Tag → [trocken?, nass?, höchstes Risiko je Art]
        for t, (mm, pStd) in std.items():
            pD2 = d2.get(t, (None, None))[1]
            if t not in m or mm is None or pStd is None or pD2 is None:
                continue
            nass = m[t] in NASS
            tag = jeTag.setdefault(t[:10], [True, False, {a: 0 for a in arten}])
            if mm >= 0.2:
                regen[0] += 1; regen[1] += nass
                tag[0] = False
                continue
            tag[1] = tag[1] or nass
            for a, p in zip(arten, (pStd, pD2, max(pStd, pD2))):
                tag[2][a] = max(tag[2][a], p)
                for st in STUFEN:
                    if st[0] <= p < st[1]:
                        stunden[a][st][0] += 1; stunden[a][st][1] += nass
        for trocken, nass, hoechst in jeTag.values():
            if not trocken:
                continue
            trockenTage += 1; nassTage += nass
            for a in arten:
                for sw in SCHWELLEN:
                    if hoechst[a] >= sw:
                        tage[a][sw][0] += 1; tage[a][sw][1] += nass

    pz = lambda a, b: f'{100 * a / b:4.0f} %' if b else '   – '
    print(f'Zeitraum {von} bis {bis}, {benutzt} Stationen im Umkreis von 45 km um Tübingen')
    print(f'Zum Vergleich: Stunden mit >= 0,2 mm angesagt: {regen[0]}, davon draußen nass {pz(regen[1], regen[0])}')
    print('\nSTUNDEN unter 0,2 mm (die App sagt „trocken"): Anteil draußen nass, nach Regenrisiko')
    print('  Risiko      ' + ''.join(f'{a:>20}' for a in arten))
    for st in STUFEN:
        print(f'  {st[0]:>3}–{min(st[1], 100):<3} %  ' + ''.join(
            f'{stunden[a][st][0]:>11} · {pz(stunden[a][st][1], stunden[a][st][0])}' for a in arten))
    print(f'\nTAGE ohne eine Stunde >= 0,2 mm (die App zeigt durchweg „trocken"): {trockenTage},')
    print(f'davon mit mindestens einer nassen Stunde: {nassTage} ({pz(nassTage, trockenTage).strip()})')
    print('Würde die App ab einem Risiko von … „leichter Regen möglich" schreiben:')
    print('  ab          ' + ''.join(f'{a:>30}' for a in arten))
    print('              ' + ''.join(f'{"Hinweise · richtig · erwischt":>30}' for _ in arten))
    for sw in SCHWELLEN:
        print(f'  {sw:>3} %       ' + ''.join(
            f'{tage[a][sw][0]:>14} · {pz(tage[a][sw][1], tage[a][sw][0])} · {pz(tage[a][sw][1], nassTage)}' for a in arten))


if __name__ == '__main__':
    sys.exit(main())
