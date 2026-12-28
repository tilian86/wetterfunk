#!/usr/bin/env python3
"""Niesel im Verlauf: nach dem Regen, mit Lücken, mit Nachbarstation, und sein Ende.

Anlass (28.12.2026): Um 15:01 Uhr ging „Von oben kommt nichts mehr · Trocken"
hinaus, während das Radar am Ort noch 0,12 mm/h zeigte und es weiter nieselte.

Fragen, über zwei Tage und alle Stationen mit Wettermeldung:
  1. Regen ist vorbei (unter 0,2 mm/h, vorher darüber): Wie oft ist es noch nass,
     wenn das Radar einen Hauch zeigt — und wie oft, wenn es leer ist?
  2. Der Hauch flackert: Taugt auch „in den meisten Bildern der letzten halben
     Stunde" oder „Radar zeigt etwas UND die Nachbarstation meldet Regen"?
  3. Wie lange nieselt es schon: Stimmt „seit mindestens zwei Stunden"?
  4. Sagt die Radarvorhersage das Ende eines Niesels richtig voraus?

Radar: RV-Dateien des DWD wie in niesel_radar.py. Aufruf: python3 niesel_verlauf.py
(rund 250 MB, zwei Minuten; mit --alt aus dem letzten Lauf neu auswerten)
"""
import array, datetime as dt, json, math, os, re, sys, time, urllib.request, zlib
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
import niesel_radar as N

DATEI = os.path.join(N.CACHE, 'niesel_verlauf.json')
RASTER = 20                       # jede 20. Zelle für Frage 4
LAEUFE = 24                       # Vorhersageläufe für Frage 4
SCHRITTE = (3, 6, 9, 12)          # +15, +30, +45, +60 Minuten
zeit = lambda n: dt.datetime.strptime(n[13:26], '%Y%m%d_%H%M').replace(tzinfo=N.UTC).timestamp()


def bilder(name, anzahl, byte):
    """Die ersten `anzahl` Bilder einer RV-Datei als uint32-Felder (0,001 mm je 5 Min.)."""
    kopf = {'User-Agent': 'wetter-messung', 'Range': f'bytes=0-{byte}'}
    for versuch in range(3):
        try:
            b = urllib.request.urlopen(urllib.request.Request(N.RV + name, headers=kopf), timeout=60).read()
            break
        except Exception:
            time.sleep(1 + versuch)
    else:
        return []
    aus, ab = [], 0
    while len(aus) < anzahl:
        m = re.compile(rb'\x78[\x01\x5e\x9c\xda]').search(b, ab)
        if not m:
            break
        o = zlib.decompressobj()
        try:
            roh = o.decompress(b[m.start():])
        except zlib.error:
            ab = m.start() + 1
            continue
        if len(roh) == 1200 * 1100 * 4 and o.eof:
            g = array.array('I'); g.frombytes(roh); aus.append(g)
            ab = len(b) - len(o.unused_data)
        else:
            ab = m.start() + 1
    return aus


wert = lambda v: round(v * N.TEILER, 1) if v < 10 ** 6 else None
gitter = lambda g: [wert(v) for y in range(0, 1200, RASTER) for v in g[y * 1100:(y + 1) * 1100:RASTER]]


def analyse(auftrag):
    name, orte = auftrag
    b = bilder(name, 1, 499999)
    if not b:
        return None
    g = b[0]
    def z(y, x):
        y, x = round(y), round(x)
        return wert(g[y * 1100 + x]) if 0 <= y < 1200 and 0 <= x < 1100 else None
    ring = lambda y, x: [v for v in (z(y + 2.5, x), z(y - 2.5, x), z(y, x + 2.5), z(y, x - 2.5)) if v is not None]
    return {i: (z(y, x), max(ring(y, x), default=0)) for i, (y, x) in orte.items()}, gitter(g)


def vorhersage(name):
    b = bilder(name, max(SCHRITTE) + 1, 5_500_000)
    return [gitter(b[k]) if k < len(b) else None for k in SCHRITTE]


def sammeln():
    st = N.stationen()
    bis = dt.datetime.now(N.UTC)
    iso = lambda t: t.strftime('%Y-%m-%dT%H:%MZ')
    with ThreadPoolExecutor(12) as ex:
        S = dict(zip(st, ex.map(lambda i: [(dt.datetime.fromisoformat(w['timestamp']).timestamp(), w['condition'])
                 for w in (N.hol_still('synop', dwd_station_id=i, date=iso(bis - dt.timedelta(hours=47)),
                 last_date=iso(bis)) or {}).get('weather', []) if w.get('condition')], st)))
    orte = {i: N.zelle(*st[i]) for i in st if S[i]}
    namen = sorted(set(re.findall(r'composite_rv_\d{8}_\d{4}\.tar',
                                  urllib.request.urlopen(N.RV, timeout=40).read().decode())))
    laeufe = namen[6:-14:max(1, (len(namen) - 20) // LAEUFE)]
    with ProcessPoolExecutor(6) as ex:
        A = ex.map(analyse, [(n, orte) for n in namen], chunksize=4)
        V = ex.map(vorhersage, laeufe)
        A = {int(zeit(n)): a for n, a in zip(namen, A) if a}
        V = {int(zeit(n)): v for n, v in zip(laeufe, V)}
    D = dict(st={i: st[i] for i in orte}, S={i: S[i] for i in orte},
             R={t: a[0] for t, a in A.items()}, G={t: a[1] for t, a in A.items()}, V=V)
    with open(DATEI, 'w') as f:
        json.dump(D, f)
    return D


def km(a, b):
    return math.hypot((a[0] - b[0]) * 111, (a[1] - b[1]) * 111 * math.cos(math.radians(a[0])))


def zeile(name, T, alle):
    n = sum(f['nass'] for f in T)
    print(f"{name:<62}{len(T):>7}{(f'{100 * n / len(T):.0f} %' if T else '–'):>8}"
          f"{f'{100 * n / alle:.0f} %':>9}{len({f['s'] for f in T}):>7}")


def auswerten(D):
    R = {int(t): r for t, r in D['R'].items()}
    st, S = D['st'], D['S']
    nachbar = {i: sorted((km(st[i], st[j]), j) for j in st if j != i and km(st[i], st[j]) <= 30)[:1] for i in st}
    F = []
    for i in st:
        for t, c in S[i]:
            t0 = int(t // 300 * 300)
            v = [R.get(t0 - 300 * k, {}).get(i) for k in range(25)]       # jetzt, −5, … −120 Min.
            if any(x is None or x[0] is None for x in v[:7]):
                continue
            nb = None
            for d, j in nachbar[i]:
                vor = [cc for tt, cc in S[j] if t - 3600 <= tt <= t]
                if vor:
                    nb = vor[-1] in N.NASS
            F.append(dict(s=i, nass=c in N.NASS, e=[x and x[0] for x in v], r=[x and x[1] for x in v], nb=nb))
    alle = sum(f['nass'] for f in F)
    print(f'{len(F)} Meldungen, {len({f["s"] for f in F})} Stationen, nass {100 * alle / len(F):.0f} %, {len(R)} Bilder')
    kopf = lambda t: print(f"\n{t:<62}{'Fälle':>7}{'nass':>8}{'v. allen':>9}{'Stat.':>7}")
    NASS, HAUCH = .2 / .12, .5
    trocken = lambda f: f['e'][0] < NASS and f['r'][0] < .5 / .12
    vorher = lambda f: max(f['e'][1:7]) >= .6 / .12
    app = lambda f: max(f['e'][:3]) < NASS and min(f['e'][:3]) >= HAUCH
    kopf('1 · Regen (ab 0,6 mm/h in der letzten halben Stunde) ist vorbei')
    zeile('Radar jetzt ab 0,06 mm/h', [f for f in F if trocken(f) and vorher(f) and f['e'][0] >= HAUCH], alle)
    zeile('  davon auch vor 5 Min. unter 0,2', [f for f in F if trocken(f) and vorher(f) and HAUCH <= f['e'][0] and HAUCH <= f['e'][1] < NASS], alle)
    zeile('Radar jetzt unter 0,06 mm/h', [f for f in F if trocken(f) and vorher(f) and f['e'][0] < HAUCH], alle)
    zeile('Radar jetzt ganz leer (Zelle und Ring)', [f for f in F if trocken(f) and vorher(f) and f['e'][0] == 0 == f['r'][0]], alle)
    kopf('2 · Hauch mit Lücken (kein Bild der letzten 10 Min. ab 0,2)')
    leise = [f for f in F if max(f['e'][:3]) < NASS and max(f['r'][:2]) < .5 / .12]
    zahl = lambda f, n=7: sum(x >= HAUCH for x in f['e'][:n])
    zeile('In der App (v252): alle 3 letzten Bilder', [f for f in leise if app(f)], alle)
    for k in (6, 5, 4, 3, 2):
        zeile(f'neu dazu: {k}+ von 7 Bildern (30 Min.), nicht alle 3 letzten', [f for f in leise if not app(f) and zahl(f) >= k], alle)
    for lab, w in (('Nachbar meldet Regen', True), ('Nachbar meldet trocken', False)):
        N3 = [f for f in leise if f['nb'] is w]
        zeile(f'{lab}: alle 3 letzten Bilder', [f for f in N3 if app(f)], alle)
        for k in (4, 3, 2, 1):
            zeile(f'{lab}: neu dazu, {k}+ von 7 Bildern', [f for f in N3 if not app(f) and zahl(f) >= k], alle)
        zeile(f'{lab}: Radar 30 Min. unter 0,06', [f for f in N3 if zahl(f) == 0], alle)
    kopf('3 · Niesel jetzt nach Dauer (Lücken bis 15 Min. erlaubt)')
    def dauer(f):
        n, luecke = 0, 0
        for k, x in enumerate(f['e']):
            if x is None: break
            luecke = 0 if x >= HAUCH else luecke + 1
            if luecke > 3: break
            if not luecke: n = k
        return n * 5
    neu = lambda f: app(f) or zahl(f) >= 6                       # gilt seit v253 in der App
    for name, N3 in (('v252', [f for f in leise if app(f)]), ('v253', [f for f in leise if neu(f)])):
        zeile(f'{name}: alle', N3, alle)
        for a, b in ((0, 60), (60, 115), (115, 999)):
            zeile(f'{name}: seit {a} bis {b} Min.' if b < 900 else f'{name}: seit zwei Stunden oder länger',
                  [f for f in N3 if a <= dauer(f) < b], alle)
        zeile(f'{name}: Nachbar meldet Regen', [f for f in N3 if f['nb'] is True], alle)
        zeile(f'{name}: in der letzten halben Stunde Regen ab 0,6', [f for f in N3 if vorher(f)], alle)
        sicher = lambda f: dauer(f) >= 115 or f['nb'] is True or vorher(f)
        zeile(f'{name}: eins davon → ohne „wohl“', [f for f in N3 if sicher(f)], alle)
        zeile(f'{name}: keins davon → „wohl“', [f for f in N3 if not sicher(f)], alle)
    print('\n4 · Es nieselt (0,06 bis 0,2 mm/h): Vorhersage gegen spätere Messung, Zellen in ganz Deutschland')
    G = {int(t): g for t, g in D['G'].items()}
    for idx, s in enumerate(SCHRITTE):
        T = {True: [0, 0], False: [0, 0]}
        for t, v in D['V'].items():
            t = int(t); drei = [G.get(t - 300 * k) for k in range(3)]; spaeter = G.get(t + 300 * s)
            if None in drei or not spaeter or not v[idx]: continue
            for a, b, c, vv, w in zip(*drei, v[idx], spaeter):
                if None in (a, b, c, vv, w) or min(a, b, c) < HAUCH or max(a, b, c) >= NASS: continue
                T[vv >= HAUCH][0] += 1; T[vv >= HAUCH][1] += w >= HAUCH
        print(f"  +{s * 5} Min.: Vorhersage „nieselt noch“ {T[True][0]:>5} Fälle, stimmt {100 * T[True][1] / max(1, T[True][0]):.0f} %"
              f"  |  Vorhersage „vorbei“ {T[False][0]:>5} Fälle, stimmt {100 - 100 * T[False][1] / max(1, T[False][0]):.0f} %")


if __name__ == '__main__':
    os.makedirs(N.CACHE, exist_ok=True)
    auswerten(json.load(open(DATEI)) if '--alt' in sys.argv else json.loads(json.dumps(sammeln())))
