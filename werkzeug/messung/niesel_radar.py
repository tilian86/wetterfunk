#!/usr/bin/env python3
"""Niesel im Radar: Ist es draußen nass, wenn das Radar nur einen Hauch zeigt?

Anlass (28.12.2026): Über Tübingen nieselte es von 11 bis 14 Uhr. Das Radar
sah es die ganze Zeit (0,08–0,14 mm/h über der eigenen Zelle, ringsum alles
nass), die App zählt aber erst ab 0,2 mm/h als Regen und schrieb „trocken".

Frage: Wie oft meldet eine Wetterstation Niederschlag, wenn das Radar über ihr
  · mindestens 0,2 mm/h zeigt (gilt in der App schon als Regen),
  · nur einen Hauch zeigt (über 0, unter 0,2 mm/h) — mit verschiedenen
    Bedingungen, damit einzelne Störpunkte nicht zählen,
  · gar nichts zeigt?

Radar: RV-Raster des DWD über Bright Sky (reicht nur rund sechs Stunden
zurück, deshalb viele Stationen in ganz Deutschland statt vieler Tage).
Wahrheit: gemeldetes Wetter der Station (`condition`), nicht der Regenmesser —
der zeigte am 28.12. trotz Niesel 0,0 mm. Die Regeln sehen nur, was auch die
App hat: die Bilder von vor 10, 5 und 0 Minuten und vier Punkte in 2,5 km.

Gegenprobe über zwei volle Tage: Der DWD hält dasselbe Produkt (Komposit RV,
1-km-Gitter, 5 Minuten) 48 Stunden als Dateien vor. Jede ist ein tar, vorn das
gemessene Bild als HDF5 mit einem gepackten Block — dafür genügt zlib. Das
ähnlich klingende Produkt RY taugt NICHT: Es schneidet alles unter 0,14 mm/h
ab, also genau den Niesel.

Aufruf:  python3 niesel_radar.py          (letzte sechs Stunden, Bright Sky)
         python3 niesel_radar.py zwei     (letzte zwei Tage, DWD-Dateien, ~150 MB)
"""
import array, collections, datetime as dt, gzip, json, math, os, re, sys, urllib.parse, urllib.request, zlib
from concurrent.futures import ThreadPoolExecutor

HIER = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HIER, 'cache')
NASS = {'rain', 'sleet', 'snow', 'hail', 'thunderstorm'}
UTC = dt.timezone.utc


def hol(pfad, **p):
    u = f'https://api.brightsky.dev/{pfad}?' + urllib.parse.urlencode(p)
    r = urllib.request.Request(u, headers={'User-Agent': 'wetter-messung', 'Accept-Encoding': 'gzip'})
    with urllib.request.urlopen(r, timeout=40) as a:
        b = a.read()
    return json.loads(gzip.decompress(b) if b[:2] == b'\x1f\x8b' else b)


def stationen():
    """Stationen mit laufenden Wettermeldungen, über ein Raster aus Suchkreisen."""
    punkte = [(la / 10, lo / 10) for la in range(477, 548, 14) for lo in range(66, 148, 20)]
    aus = {}
    with ThreadPoolExecutor(8) as ex:
        for d in ex.map(lambda q: hol_still('sources', lat=q[0], lon=q[1], max_dist=100000), punkte):
            for s in (d or {}).get('sources', []):
                if s['observation_type'] == 'synop' and s.get('dwd_station_id'):
                    aus[s['dwd_station_id']] = (s['lat'], s['lon'])
    return aus


def hol_still(pfad, **p):
    try:
        return hol(pfad, **p)
    except Exception:
        return None


def faelle(eintrag):
    """Je Stationsmeldung: Radar der letzten Bilder (eigene Zelle, Umkreis) + Wahrheit."""
    sid, (lat, lon) = eintrag
    bis = dt.datetime.now(UTC).replace(second=0, microsecond=0)
    von = bis - dt.timedelta(hours=5, minutes=45)
    iso = lambda t: t.strftime('%Y-%m-%dT%H:%MZ')
    s = hol_still('synop', dwd_station_id=sid, date=iso(von + dt.timedelta(minutes=15)), last_date=iso(bis))
    s = [w for w in (s or {}).get('weather', []) if w.get('condition')]
    if not s:
        return []
    r = hol_still('radar', lat=lat, lon=lon, distance=4000, format='plain', date=iso(von), last_date=iso(bis))
    if not r or not r.get('latlon_position'):
        return []
    x, y = r['latlon_position']['x'], r['latlon_position']['y']
    bild = {}
    for f in r['radar']:
        g = f['precipitation_5']
        def z(yy, xx):
            yy, xx = round(yy), round(xx)
            return g[yy][xx] if 0 <= yy < len(g) and 0 <= xx < len(g[0]) and g[yy][xx] is not None else None
        ring = [v for v in (z(y + 2.5, x), z(y - 2.5, x), z(y, x + 2.5), z(y, x - 2.5)) if v is not None]
        if z(y, x) is not None and len(ring) >= 3:
            bild[dt.datetime.fromisoformat(f['timestamp']).timestamp()] = (z(y, x), ring)
    aus = []
    for w in s:
        t = dt.datetime.fromisoformat(w['timestamp']).timestamp() // 300 * 300
        reihe = [bild.get(t - m * 60) for m in (10, 5, 0)]
        if None in reihe:
            continue
        aus.append(dict(s=sid, t=int(t), c=w['condition'], temp=w.get('temperature'), wolken=w.get('cloud_cover'),
                        eigen=[b[0] for b in reihe], ring=[b[1] for b in reihe]))
    return aus


# ── Zwei Tage aus den RV-Dateien des DWD ────────────────────
RV = 'https://opendata.dwd.de/weather/radar/composite/rv/'


TEILER = 0.1        # RV-Dateien zählen in 0,001 mm, Bright Sky in 0,01 mm


def zelle(lat, lon):
    """Zeile/Spalte im DWD-Gitter DE1200 (polar-stereographisch, WGS84, 1 km)."""
    a, f = 6378137.0, 1 / 298.257223563
    e = math.sqrt(2 * f - f * f)
    t = lambda p: math.tan(math.pi / 4 - p / 2) / ((1 - e * math.sin(p)) / (1 + e * math.sin(p))) ** (e / 2)
    p, c = math.radians(lat), math.radians(60)
    rho = a * math.cos(c) / math.sqrt(1 - (e * math.sin(c)) ** 2) * t(p) / t(c)
    d = math.radians(lon - 10)
    return (-(3622588.8619 - rho * math.cos(d)) / 1000, (543196.8352 + rho * math.sin(d)) / 1000)


def rv_bild(name, orte):
    """Gemessenes Bild einer RV-Datei → {Station: (eigene Zelle, vier Ringpunkte)}, 0,01 mm je 5 Minuten."""
    try:
        kopf = {'User-Agent': 'wetter-messung', 'Range': 'bytes=0-499999'}      # das erste Bild steht vorn
        b = urllib.request.urlopen(urllib.request.Request(RV + name, headers=kopf), timeout=40).read()
    except Exception:
        return None
    for m in re.finditer(rb'\x78[\x01\x5e\x9c\xda]', b):
        try:
            o = zlib.decompressobj().decompress(b[m.start():])
        except zlib.error:
            continue
        if len(o) == 1200 * 1100 * 4:
            break
    else:
        return None
    g = array.array('I'); g.frombytes(o)
    def z(y, x):
        y, x = round(y), round(x)
        v = g[y * 1100 + x] if 0 <= y < 1200 and 0 <= x < 1100 else 2 ** 32 - 1
        return v * TEILER if v < 10 ** 6 else None
    aus = {}
    for sid, (y, x) in orte.items():
        ring = [v for v in (z(y + 2.5, x), z(y - 2.5, x), z(y, x + 2.5), z(y, x - 2.5)) if v is not None]
        if z(y, x) is not None and len(ring) >= 3:
            aus[sid] = (z(y, x), ring)
    return aus


def zwei_tage(st):
    bis = dt.datetime.now(UTC)
    iso = lambda t: t.strftime('%Y-%m-%dT%H:%MZ')
    with ThreadPoolExecutor(12) as ex:
        S = dict(zip(st, ex.map(lambda i: [w for w in (hol_still('synop', dwd_station_id=i,
                 date=iso(bis - dt.timedelta(hours=47)), last_date=iso(bis)) or {}).get('weather', [])
                 if w.get('condition')], st)))
    orte = {i: zelle(*st[i]) for i in st if S[i]}
    liste = urllib.request.urlopen(RV, timeout=40).read().decode()
    namen = sorted(set(re.findall(r'composite_rv_\d{8}_\d{4}\.tar', liste)))
    zeit = lambda n: dt.datetime.strptime(n[13:26], '%Y%m%d_%H%M').replace(tzinfo=UTC).timestamp()
    with ThreadPoolExecutor(12) as ex:
        B = {zeit(n): b for n, b in zip(namen, ex.map(lambda n: rv_bild(n, orte), namen)) if b}
    F = []
    for i in orte:
        for w in S[i]:
            t = dt.datetime.fromisoformat(w['timestamp']).timestamp() // 300 * 300
            reihe = [B.get(t - m * 60, {}).get(i) for m in (10, 5, 0)]
            if None not in reihe:
                F.append(dict(s=i, t=int(t), c=w['condition'], temp=w.get('temperature'), wolken=w.get('cloud_cover'),
                              eigen=[b[0] for b in reihe], ring=[b[1] for b in reihe]))
    return F


# Einheit: 1 = 0,01 mm je 5 Minuten = 0,12 mm/h. Schwellen wie in der App: 0,2 und 0,5 mm/h.
nass = lambda f: max(f['eigen']) >= .2 / .12
nahe = lambda f: not nass(f) and max(map(max, f['ring'][1:])) >= .5 / .12
hauch = lambda f: not nass(f) and not nahe(f)
ringNass = lambda f, i: sum(v >= 1 for v in f['ring'][i])
REGELN = [
    ('App heute: Regen (ab 0,2 mm/h)', nass),
    ('App heute: Schauer nebenan', nahe),
    ('Hauch: jetzt', lambda f: hauch(f) and f['eigen'][2] >= 1),
    ('Hauch: in 1+ von 3 Bildern', lambda f: hauch(f) and sum(v >= 1 for v in f['eigen']) >= 1),
    ('Hauch: in 2+ von 3 Bildern', lambda f: hauch(f) and sum(v >= 1 for v in f['eigen']) >= 2),
    ('Hauch: in allen 3 Bildern', lambda f: hauch(f) and min(f['eigen']) >= 1),
    ('Hauch 2+ und Umkreis nass (1+ von 4)', lambda f: hauch(f) and sum(v >= 1 for v in f['eigen']) >= 2 and ringNass(f, 2) >= 1),
    ('Hauch 3 und Umkreis nass (1+ von 4)', lambda f: hauch(f) and min(f['eigen']) >= 1 and ringNass(f, 2) >= 1),
    ('Hauch 3 und Umkreis nass (3+ von 4)', lambda f: hauch(f) and min(f['eigen']) >= 1 and ringNass(f, 2) >= 3),
    # Diese Regel gilt seit v252 in der App (NIESEL_RADAR). Nur im Lauf `zwei`
    # aussagekräftig: Bright Sky rundet auf 0,12 mm/h, die DWD-Dateien nicht.
    ('In der App: alle Bilder ab 0,06 mm/h', lambda f: hauch(f) and min(f['eigen']) >= .5),
    ('dito, nur die letzten 2 Bilder', lambda f: hauch(f) and min(f['eigen'][1:]) >= .5),
    ('Radar ganz leer', lambda f: max(f['eigen']) == 0 and max(map(max, f['ring'])) == 0),
]


def auswerten(F):
    alleNass = sum(f['c'] in NASS for f in F)
    print(f"{len(F)} Meldungen von {len({f['s'] for f in F})} Stationen, davon draußen nass: {alleNass}"
          f" ({100 * alleNass / len(F):.0f} %)")
    print('Wetter: ' + ', '.join(f'{k} {v}' for k, v in collections.Counter(f['c'] for f in F).most_common()))
    print(f"\n{'Regel':<40}{'Fälle':>7}{'draußen nass':>14}{'Anteil aller nassen':>21}{'Stationen':>11}")
    for name, regel in REGELN:
        T = [f for f in F if regel(f)]
        n = sum(f['c'] in NASS for f in T)
        print(f"{name:<40}{len(T):>7}{(f'{100 * n / len(T):.0f} %' if T else '–'):>14}"
              f"{(f'{100 * n / alleNass:.0f} %' if alleNass else '–'):>21}{len({f['s'] for f in T}):>11}")


def main():
    os.makedirs(CACHE, exist_ok=True)
    zwei = sys.argv[1:] == ['zwei']
    st = stationen()
    print(len(st), 'Stationen gefunden')
    if zwei:
        F = zwei_tage(st)
    else:
        with ThreadPoolExecutor(10) as ex:
            F = [f for liste in ex.map(faelle, sorted(st.items())) for f in liste]
    if not F:
        sys.exit('Keine Daten')
    with open(os.path.join(CACHE, f"niesel_radar_{'zwei' if zwei else 'sechs'}_{dt.date.today()}.json"), 'w') as f:
        json.dump(F, f)
    auswerten(F)


if __name__ == '__main__':
    main()
