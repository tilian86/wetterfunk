#!/usr/bin/env python3
"""Temperatur: Ist der Mittelweg der sechs Modelle noch die beste Wahl?

Anlass (25.12.2026): Im Prüflauf lag der Mittelweg in den letzten 30 Tagen
erstmals knapp HINTER dem Einzelmodell (1,32 gegen 1,24 °C). Dort zählt aber
nur ein Ort, und dessen Wahrheit kommt aus 16 km Entfernung. Hier deshalb alle
Temperatur-Stationen im Umkreis von 45 km um Tübingen, jede am eigenen Ort:
Vorhersage vom Vortag gegen die Messung, 92 Tage, stündlich, ohne Korrektur.

Aufruf:  python3 temperatur_mischung.py [--jahr] [--tage3]
Daten: Open-Meteo previous-runs und Bright Sky (DWD), Ablage in cache/.
"""
import collections, concurrent.futures as cf, datetime as dt, statistics as st, sys, time, urllib.parse
from ortskorrektur_hoehe import MODELLE, RUECK, hol, stationen

ALLE = MODELLE + ['best_match']


# --jahr: zwölf Monate statt 92 Tage · --tage3: Vorhersage drei Tage statt einen Tag vorher
JAHR, FELD = '--jahr' in sys.argv, 'temperature_2m_previous_day' + ('3' if '--tage3' in sys.argv else '1')
BIS = dt.date.today() - dt.timedelta(days=2)
VON = BIS - dt.timedelta(days=364)


def modelle_am_ort(lat, lon):
    zeit = dict(start_date=VON, end_date=BIS) if JAHR else dict(past_days=RUECK, forecast_days=1)
    H = hol('https://previous-runs-api.open-meteo.com/v1/forecast?' + urllib.parse.urlencode(dict(
        latitude=lat, longitude=lon, timezone='Europe/Berlin', hourly=FELD, models=','.join(ALLE), **zeit)))['hourly']
    return {t[:13]: {m: H[f'{FELD}_{m}'][i] for m in ALLE if (H.get(f'{FELD}_{m}') or {i: None})[i] is not None}
            for i, t in enumerate(H['time'])}


def messung_jahr(dwd_id):
    aus, a = {}, VON
    while a < BIS:
        b = min(a + dt.timedelta(days=92), BIS)
        for w in hol(f'https://api.brightsky.dev/weather?dwd_station_id={dwd_id}&date={a}&last_date={b}'
                     '&tz=Europe/Berlin').get('weather') or []:
            if w.get('temperature') is not None: aus[w['timestamp'][:13]] = w['temperature']
        a = b
    return aus


def mittel(w): return sum(w) / len(w)


def verfahren(w):
    """Alle Kandidaten aus den Werten einer Stunde."""
    if 'best_match' not in w: return {}
    sechs = [w[m] for m in MODELLE if m in w]     # ICON-D2 reicht nur zwei Tage weit
    med, bm = st.median(sechs), w['best_match']
    fein = [w[m] for m in ('icon_d2', 'icon_eu', 'meteofrance_seamless') if m in w] or [bm]
    s = sorted(sechs)
    return {'Einzelmodell': bm, 'Median 6 (App)': med, 'Schnitt 6': mittel(sechs),
            'Mitte 4 von 6': mittel(s[1:-1]), 'feine 3': mittel(fein),
            'Median + Einzel': (med + bm) / 2, 'Schnitt + Einzel': (mittel(sechs) + bm) / 2,
            'Schnitt + fein': (mittel(sechs) + mittel(fein)) / 2}


def eine(s):
    for warte in (5, 20, 0):                     # Open-Meteo bremst bei zu vielen Abrufen (429)
        try:
            if JAHR: s['mess'] = messung_jahr(s['id'])
            return s, modelle_am_ort(s['lat'], s['lon'])
        except Exception as e:
            fehler = str(e)[:70]; time.sleep(warte)
    print('  ohne', s['name'], fehler); return s, {}


if __name__ == '__main__':
    F = collections.defaultdict(lambda: collections.defaultdict(list))     # Verfahren → Gruppe → Fehler
    je_ort = {}
    with cf.ThreadPoolExecutor(2) as ex:
        for s, vh in ex.map(eine, stationen()):
            ms = s['mess']
            ort = collections.defaultdict(list)
            for t, w in vh.items():
                if t not in ms or len(w) < (len(ALLE) if FELD[-1] == '1' else 5): continue
                for k, v in verfahren(w).items():
                    f = abs(v - ms[t])
                    ort[k].append(f)
                    for g in ('alle', t[:7], 'Tag' if 9 <= int(t[11:13]) <= 17 else 'Nacht'): F[k][g].append(f)
            if ort: je_ort[s['name']] = {k: mittel(v) for k, v in ort.items()}
    gruppen = ['alle'] + sorted(g for g in F['Einzelmodell'] if g != 'alle')
    if not je_ort: raise SystemExit('keine Daten')
    print(f"{len(je_ort)} Stationen, {len(F['Einzelmodell']['alle'])} Stunden — mittlerer Fehler in °C")
    print(f"{'':18}" + ''.join(f'{g:>9}' for g in gruppen) + '   vorn an')
    for k in F:
        vorn = sum(o[k] < o['Median 6 (App)'] for o in je_ort.values())
        print(f'{k:18}' + ''.join(f'{mittel(F[k][g]):9.2f}' for g in gruppen) + f'   {vorn}/{len(je_ort)}')
