#!/usr/bin/env python3
"""Ortskorrektur der Temperatur: Schadet es, wenn die Lern-Station woanders
und auf anderer Höhe steht?

Anlass (15.12.2026): Für Tübingen (ca. 340 m) liefert Bright Sky die Temperatur
nicht aus Kiebingen (misst nur Regen), sondern aus HECHINGEN — 17 km weit und
auf 517 m. Die App lernt daraus „Modelle sind 1 °C zu warm" und zieht das ab.
Ob das eine echte Ortskorrektur ist oder nur der Höhenunterschied, lässt sich
in Tübingen nicht prüfen (keine Temperatur-Station). Also dort prüfen, wo es
eine Wahrheit gibt: Jede Station der Umgebung ist einmal der ORT (Vorhersage
für ihre Koordinaten, Wahrheit = ihre eigene Messung), und gelernt wird aus
einer ANDEREN Station — so wie die App es für Tübingen aus Hechingen tut.

Verglichen wird je Paar, walk-forward (40 Tage lernen, Folgetag prüfen):
  roh      Mittelweg der sechs Modelle, ohne Korrektur
  eigen    Korrektur aus der Station am Ort selbst (Bestfall)
  fremd    Korrektur aus der fremden Station, wie sie ist (heutiges Verfahren)
  höhe     fremde Messung vorher auf die Ortshöhe umgerechnet (0,65 K je 100 m)

Aufruf:  python3 ortskorrektur_hoehe.py            (Umkreis 45 km um Tübingen)
         python3 ortskorrektur_hoehe.py --paare    (jedes Paar einzeln)
Daten: Open-Meteo previous-runs (Vorhersage vom Vortag) und Bright Sky (DWD).
"""
import datetime as dt, hashlib, json, os, statistics as st, sys, urllib.parse, urllib.request

HIER = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HIER, 'cache')
MODELLE = ['icon_d2', 'icon_eu', 'ecmwf_ifs025', 'gfs_seamless', 'ukmo_seamless', 'meteofrance_seamless']
TUE = (48.5216, 9.0576)
LERN_TAGE, RUECK = 40, 92
GRADIENT = 0.0065                      # K je Meter, Standardatmosphäre


def hol(url):
    os.makedirs(CACHE, exist_ok=True)
    pfad = os.path.join(CACHE, 'ok_' + dt.date.today().isoformat() + '_'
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


def vorhersage(lat, lon):
    """Stunde → Mittelweg (Median) der Vortags-Vorhersagen; dazu die Modellhöhe des Punkts."""
    d = hol('https://previous-runs-api.open-meteo.com/v1/forecast?' + urllib.parse.urlencode(dict(
        latitude=lat, longitude=lon, timezone='Europe/Berlin', hourly='temperature_2m_previous_day1',
        models=','.join(MODELLE), past_days=RUECK, forecast_days=1)))
    H, aus = d['hourly'], {}
    for i, t in enumerate(H['time']):
        w = sorted(v for v in (H.get(f'temperature_2m_previous_day1_{m}', [None] * (i + 1))[i] for m in MODELLE)
                   if v is not None)
        if len(w) >= 3:
            aus[t[:13]] = st.median(w)
    return aus, d.get('elevation')


def messung(dwd_id):
    heute = dt.date.today()
    d = hol(f'https://api.brightsky.dev/weather?dwd_station_id={dwd_id}'
            f'&date={heute - dt.timedelta(days=RUECK)}&last_date={heute}&tz=Europe/Berlin')
    return {w['timestamp'][:13]: w['temperature'] for w in d.get('weather') or [] if w.get('temperature') is not None}


def stationen():
    """Stationen im Umkreis, die die Temperatur wirklich selbst messen."""
    d = hol(f'https://api.brightsky.dev/sources?lat={TUE[0]}&lon={TUE[1]}&max_dist=45000')
    gesehen, aus = set(), []
    for s in sorted(d['sources'], key=lambda s: s['distance']):
        i = s.get('dwd_station_id')
        if not i or i in gesehen or s['observation_type'] != 'historical':
            continue
        if s['last_record'][:10] < (dt.date.today() - dt.timedelta(days=5)).isoformat():
            continue
        gesehen.add(i)
        m = messung(i)
        if len(m) < RUECK * 24 * 0.8:
            continue
        f, hoehe_modell = vorhersage(s['lat'], s['lon'])
        aus.append(dict(id=i, name=s['station_name'], km=s['distance'] / 1000, hoehe=s['height'],
                        lat=s['lat'], lon=s['lon'],
                        hoehe_modell=hoehe_modell, mess=m, vor=f))
    return aus


def lerne(vor, mess, tag, zuschlag=0.0):
    """Versatz je 4-Stunden-Block aus den 40 Tagen VOR dem Prüftag — wie in der App."""
    von = (dt.date.fromisoformat(tag) - dt.timedelta(days=LERN_TAGE)).isoformat()
    e = [[] for _ in range(6)]
    for k, v in vor.items():
        if von <= k[:10] < tag and k in mess:
            e[int(k[11:13]) // 4].append(v - (mess[k] + zuschlag))
    if sum(map(len, e)) < 60:
        return None
    return [st.median(a) if len(a) >= 8 else 0 for a in e]


def pruefe(ort, quelle):
    """Tagesfehler am Ort für die vier Verfahren; Quelle = Station, aus der gelernt wird."""
    tage = sorted({k[:10] for k in ort['vor']})[LERN_TAGE:]      # nur Tage mit vollem Lernfenster
    zuschlag = GRADIENT * (quelle['hoehe'] - ort['hoehe'])     # fremde Messung → Ortshöhe
    aus = []
    for tag in tage:
        o_eigen = lerne(ort['vor'], ort['mess'], tag)
        o_fremd = lerne(ort['vor'], quelle['mess'], tag)
        o_hoehe = lerne(ort['vor'], quelle['mess'], tag, zuschlag)
        if not (o_eigen and o_fremd and o_hoehe):
            continue
        f = dict(roh=[], eigen=[], fremd=[], hoehe=[])
        for k, v in ort['vor'].items():
            if k[:10] != tag or k not in ort['mess']:
                continue
            b, w = int(k[11:13]) // 4, ort['mess'][k]
            f['roh'].append(abs(v - w))
            f['eigen'].append(abs(v - o_eigen[b] - w))
            f['fremd'].append(abs(v - o_fremd[b] - w))
            f['hoehe'].append(abs(v - o_hoehe[b] - w))
        if len(f['roh']) >= 20:
            aus.append({a: st.mean(x) for a, x in f.items()})
    return aus


def abstand_km(a, b):
    import math
    dx = (a['lon'] - b['lon']) * 111.32 * math.cos(math.radians((a['lat'] + b['lat']) / 2))
    dy = (a['lat'] - b['lat']) * 111.32
    return math.hypot(dx, dy)


def z_wert(d):
    return st.mean(d) / (st.stdev(d) / len(d) ** 0.5) if len(d) > 2 and st.stdev(d) > 0 else 0.0


def main():
    S = stationen()
    print(f'{len(S)} Stationen mit eigener Temperatur im Umkreis von 45 km um Tübingen:')
    for s in S:
        print(f"  {s['name']:28} {s['km']:5.1f} km  {s['hoehe']:6.1f} m  (Modellhöhe {s['hoehe_modell']} m)")

    print('\nOrt ← Lern-Station          Δh [m]  Tage |  roh  eigen  fremd  höhe | fremd−roh (z)   höhe−roh (z)')
    gruppen = {'Δh < 60 m': [], '60–150 m': [], '> 150 m': []}
    nah = {'< 15 km': [], '15–25 km': [], '25–40 km': [], '> 40 km': []}
    nah_gleich = {'< 25 km und Δh < 60 m': [], '< 25 km und Δh ≥ 60 m': []}
    for ort in S:
        for q in S:
            if q is ort:
                continue
            t = pruefe(ort, q)
            if len(t) < 20:
                continue
            dh = q['hoehe'] - ort['hoehe']
            m = {a: st.mean(x[a] for x in t) for a in ('roh', 'eigen', 'fremd', 'hoehe')}
            df = [x['fremd'] - x['roh'] for x in t]
            dho = [x['hoehe'] - x['roh'] for x in t]
            g = 'Δh < 60 m' if abs(dh) < 60 else '60–150 m' if abs(dh) <= 150 else '> 150 m'
            gruppen[g].append((m, len(t)))
            km = abstand_km(ort, q)
            nah['< 15 km' if km < 15 else '15–25 km' if km < 25 else '25–40 km' if km < 40 else '> 40 km'].append((m, len(t)))
            if km < 25:
                nah_gleich['< 25 km und Δh < 60 m' if abs(dh) < 60 else '< 25 km und Δh ≥ 60 m'].append((m, len(t)))
            if '--paare' in sys.argv or (ort['name'], q['name']) in (('Metzingen', 'Hechingen'),
                                                                     ('Metzingen', 'Stuttgart-Echterdingen'),
                                                                     ('Hechingen', 'Metzingen')):
                print(f"{(ort['name'][:12] + ' ← ' + q['name'][:12]):27} {km:4.0f} km {dh:+7.0f} {len(t):5} | "
                      f"{m['roh']:.2f}  {m['eigen']:.2f}   {m['fremd']:.2f}  {m['hoehe']:.2f} | "
                      f"{st.mean(df):+.2f} ({z_wert(df):+.1f})   {st.mean(dho):+.2f} ({z_wert(dho):+.1f})")

    print('\nMittel über alle Paare, nach Höhenunterschied der Lern-Station:')
    print('  Gruppe      Paare |  roh  eigen  fremd  höhe')
    for g, lst in list(gruppen.items()) + list(nah.items()) + list(nah_gleich.items()):
        if lst:
            print(f"  {g:22} {len(lst):5} | " + '  '.join(
                f"{st.mean(m[a] for m, _ in lst):.2f}" for a in ('roh', 'eigen', 'fremd', 'hoehe')))

    # Was heißt das für Tübingen? Gelernter Versatz heute, je Verfahren.
    vor, hoehe = vorhersage(*TUE)
    heute = dt.date.today().isoformat()
    print(f'\nTübingen (Modellhöhe {hoehe} m) — heute gelernter Versatz je 4-Stunden-Block:')
    for s in S:
        if s['name'] in ('Hechingen', 'Metzingen'):
            roh = lerne(vor, s['mess'], heute)
            um = lerne(vor, s['mess'], heute, GRADIENT * (s['hoehe'] - hoehe))
            print(f"  aus {s['name']:10} wie sie ist : " + ' '.join(f'{x:+.2f}' for x in roh))
            print(f"  aus {s['name']:10} auf Ortshöhe: " + ' '.join(f'{x:+.2f}' for x in um))


if __name__ == '__main__':
    main()
