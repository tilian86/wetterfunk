/* Wetterfunk-Worker — Radar am Ort: DWD-Radarwerte für einen Punkt,
   Ersatzquelle Bright Sky, Vorposten in Zugrichtung und die Regenlage
   aus dem Radar. Aus worker.js hierher verschoben; Schwellen unverändert. */

import { withTimeout } from './grundlagen.js';
import { uhrzeit } from './meldungen.js';

/* ── Radar-Alarm: was das Gitter verpasst ───────────────────
   Das Rechenmodell arbeitet mit Maschen von zwei Kilometern. Ein Sommer-
   schauer ist oft kleiner und fällt damit zwischen die Zahlen. Nachgemessen
   am 1. August über Tübingen: Das Modell hatte für den Nachmittag nichts,
   das Radar zeigte von 13:35 bis 14:00 Regen über der Stadt — wer draußen
   war, wurde nass, und es kam keine Meldung.

   Deshalb schaut der Wächter bei Schauerlage zusätzlich aufs Radar. Nicht
   immer: Ein voller Abruf kostet zwanzig Anfragen an den DWD, und an einem
   wolkenlosen Tag wäre das reine Verschwendung. Höchstens zwei Orte je
   Durchgang, gleiche Orte werden zusammengefasst.

   Am 5. August fiel um 15:45 über Tübingen 1,5 mm Regen. ICON-D2 sagte für
   den ganzen Nachmittag 0,0 mm und höchstens 20 % Risiko — unter der
   damaligen Schwelle von 25 %. Das Radar wurde deshalb den ganzen
   Nachmittag NICHT befragt, und es kam keine Meldung. Die Bremse hat genau
   den Fall ausgebremst, für den die Einrichtung gebaut wurde.

   Nachgemessen an 57 Tagen gegen die Station Rottenburg-Kiebingen: 19 mal
   fiel Regen, den das Modell mit 0,0 mm gar nicht sah. Davon lagen über
   der Schwelle
       25 %:  5 von 19  (26 %)   ← alte Einstellung
       10 %: 10 von 19  (53 %)   ← beste Ausbeute je Abruf im ganzen Feld
        0 %: 19 von 19  (100 %), aber 24 statt 1,6 Abrufe am Tag

   Daraus zwei Auslöser statt einem:
   · RADAR_AB_RISIKO auf 10 — für Regen, der ERST KOMMT. Das Radar sieht
     nur 90 Minuten voraus, das Modell weiter; unter 10 % lohnt der Abruf
     nachweislich nicht mehr.
   · Ein Vorposten für Regen, der SCHON DA IST: ein einziger Abruf für die
     eigene Zelle, jetzt. Das kostet ein Zwanzigstel und läuft deshalb bei
     jedem Durchgang — auch wenn das Modell 0 % sagt. Nur wenn er nass
     meldet, folgt der volle Blick mit Umfeld und Zeitverlauf.
     Damit hängt „es regnet gerade auf dich" nicht mehr daran, ob das
     Modell den Schauer vorher geahnt hat. */
export const RADAR_AB_RISIKO = 10;          // Prozent Regenwahrscheinlichkeit
export const RADAR_PRO_LAUF  = 2;           // verschiedene Orte je Fünf-Minuten-Takt
export const RADAR_NASS      = 0.2;         // mm/h über der eigenen Zelle
export const RADAR_NAHE      = 0.5;         // mm/h im Umkreis von 2,5 km

export const imRadargebiet = (lat, lon) =>
  lat > 46.5 && lat < 56 && lon > 4.5 && lon < 16.5;

/* Ein Radarwert in Millimeter je Stunde — vom DWD, und wenn der trödelt, über
   Bright Sky (dasselbe RV-Raster, siehe brightSkyVerlauf).

   Am 17.11.2026 regnete es über Tübingen von 07:50 bis 09:05 Uhr mit 0,5 bis
   2 mm/h, im Wach-Journal steht für diese Zeit keine einzige Beobachtung.
   Der Kartendienst des DWD brauchte an dem Vormittag 6 bis 13 Sekunden je
   Abfrage; nach 8 Sekunden gibt der Wächter auf und ist dann blind — das
   Modell meldet allein, die Gegenprobe winkt alles durch. Derselbe Fehler
   wie am 09.11. in der App, dort schon behoben.

   Der DWD bleibt die erste Quelle (seine Werte sind feiner gestuft, daran
   sind die Schwellen gemessen). Antwortet er nicht binnen drei Sekunden,
   springt Bright Sky ein. */
const ersatzMerk = new Map();        // Ort → { geholt, werte: Promise<Map<t, mm/h>> }
async function radarErsatz(lat, lon, t) {
  const ort = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  let e = ersatzMerk.get(ort);
  if (!e || Date.now() - e.geholt > 120000) {
    const takt = Math.floor(Date.now() / 300000) * 300000;
    const schritte = [];
    for (let m = -15; m <= 100; m += 5) schritte.push(takt + m * 60000);
    e = { geholt: Date.now(),
          werte: brightSkyVerlauf(lat, lon, schritte, 0, 0)
            .then(v => v ? new Map(v.map(x => [x.t, x.mm])) : null) };
    if (ersatzMerk.size > 40) ersatzMerk.clear();
    ersatzMerk.set(ort, e);
  }
  const v = (await e.werte)?.get(Math.floor(t / 300000) * 300000);
  return typeof v === 'number' ? v : null;
}

export async function radarWert(lat, lon, t) {
  const dwd = radarWertDwd(lat, lon, t);
  const schnell = await Promise.race([dwd,
    new Promise(ok => setTimeout(() => ok(undefined), 3000))]);
  if (typeof schnell === 'number') return schnell;
  const ersatz = await radarErsatz(lat, lon, t);
  if (typeof ersatz === 'number') return ersatz;
  return schnell === undefined ? dwd : null;      // doch noch auf den DWD warten
}

async function radarWertDwd(lat, lon, t) {
  const zeit = new Date(t).toISOString().replace(/\.\d+Z$/, '.000Z');
  const bb = `${(lon - 0.05).toFixed(4)},${(lat - 0.05).toFixed(4)},`
           + `${(lon + 0.05).toFixed(4)},${(lat + 0.05).toFixed(4)}`;
  const u = 'https://maps.dwd.de/geoserver/dwd/wms?service=WMS&version=1.3.0'
    + '&request=GetFeatureInfo&layers=dwd:Radar_rv_product_1x1km_ger'
    + '&query_layers=dwd:Radar_rv_product_1x1km_ger&crs=CRS:84'
    + `&bbox=${bb}&width=101&height=101&i=50&j=50`
    + `&info_format=application/json&time=${encodeURIComponent(zeit)}`;
  try {
    const r = await withTimeout(fetch(u, { cf: { cacheTtl: 240, cacheEverything: true } }), 8000);
    if (!r.ok) return null;
    const d = await r.json();
    const v = d?.features?.[0]?.properties?.RV_ANALYSIS;
    return typeof v === 'number' && v >= 0 ? v * 12 : 0;
  } catch { return null; }
}

/** Vorposten: Regnet es GERADE über dieser Koordinate — oder in einer
    halben Stunde? Ein bis zwei Abrufe statt zwanzig, billig genug für jeden
    Durchgang. Der zweite Schritt schaut auf den Radar-Trend +30 Minuten und
    fängt damit Schauer, die anrollen, während das Modell noch 0 % sagt; er
    entfällt, wenn es schon jetzt nass ist. Für den Trend gilt die höhere
    Schwelle RADAR_NAHE — eine Vorhersage ist unsicherer als eine Messung.
    Fällt der DWD aus, kommt null zurück und es bleibt beim Modell; ein
    stiller Ausfall darf keine Meldung erfinden. */
export async function radarVorposten(lat, lon, mitTrend = true) {
  const takt = Math.floor(Date.now() / 300000) * 300000;
  const nun = await radarWert(lat, lon, takt);
  if (typeof nun !== 'number') return null;
  /* Ohne Trend bleibt es beim einen Abruf: Das ist die reine Beobachtung
     für das Wach-Journal, wenn das Modell ohnehin schon Regen im Blick hat. */
  if (nun >= RADAR_NASS || !mitTrend) return { nun, gleich: null };
  const gleich = await radarWert(lat, lon, takt + 30 * 60000);
  return { nun, gleich: typeof gleich === 'number' ? gleich : null };
}

/* Die Stufen wie in der App, hier aber aus dem Stundenwert gebildet. Die
   Modellphasen rechnen in Millimetern je Viertelstunde — deshalb steht
   `spitze` unten umgerechnet da, sonst gälten für Radar und Modell
   verschiedene Maßstäbe bei gleichem Wort. */
function radarStufe(mmH) {
  if (mmH >= 10) return { staerke: 'kräftiger Regen', rat: 'ohne Schirm sofort nass', leicht: false };
  if (mmH >= 3.2) return { staerke: 'Regen',          rat: 'Schirm mitnehmen',        leicht: false };
  if (mmH >= 0.6) return { staerke: 'leichter Regen', rat: 'kleiner Schirm genügt',   leicht: false };
  return             { staerke: 'ein paar Tropfen', rat: 'Kapuze reicht',           leicht: true };
}

/** Regenlage aus dem Radar, in derselben Form wie `regenLage()`. */
export async function radarLage(lat, lon, tz) {
  const jetzt = Math.floor(Date.now() / 300000) * 300000;
  const zeiten = [0, 10, 20, 30].map(m => jetzt + m * 60000);
  const dLat = 2.5 / 111;
  const dLon = 2.5 / (111 * Math.cos(lat * Math.PI / 180));
  // Mitte zuerst, dann der Ring — die Reihenfolge wird unten gebraucht
  const orte = [[lat, lon], [lat + dLat, lon], [lat - dLat, lon],
                [lat, lon + dLon], [lat, lon - dLon]];

  const reihe = [];
  for (const t of zeiten) {
    const werte = await Promise.all(orte.map(([a, b]) => radarWert(a, b, t)));
    if (typeof werte[0] !== 'number') return null;      // ohne den eigenen Wert keine Aussage
    const ring = werte.slice(1).filter(v => typeof v === 'number');
    reihe.push({ t, mm: werte[0], umfeld: ring.length ? Math.max(...ring) : 0 });
  }

  const nass = (x) => x.mm >= RADAR_NASS || x.umfeld >= RADAR_NAHE;
  const uhr = (t) => uhrzeit(new Date(t), tz || 'Europe/Berlin');

  /* Aus den Zehn-Minuten-Schritten eine Phase bauen. Feiner geht es nicht,
     ohne die Zahl der Abrufe zu verdoppeln — und für „gleich wird es nass"
     reichen zehn Minuten. */
  const bauePhase = (vonIdx) => {
    let bis = vonIdx, spitzeH = 0, summe = 0;
    while (bis < reihe.length && nass(reihe[bis])) {
      spitzeH = Math.max(spitzeH, reihe[bis].mm, reihe[bis].umfeld * 0.6);
      summe += Math.max(reihe[bis].mm, reihe[bis].umfeld * 0.6) / 6;   // zehn Minuten
      bis++;
    }
    const endeT = bis < reihe.length ? reihe[bis].t : reihe[reihe.length - 1].t + 6e5;
    const stufe = radarStufe(spitzeH);
    return {
      start: reihe[vonIdx].t, ende: endeT,
      startUhr: uhr(reihe[vonIdx].t), endeUhr: uhr(endeT),
      summe, spitze: spitzeH / 4,          // mm/h → mm je Viertelstunde
      ...stufe, offen: bis >= reihe.length
    };
  };

  /* Reicht der Regen über das Fenster hinaus, bleibt `offen` gesetzt — dann
     wird unten keine Restdauer behauptet, sondern „hält an". Diese Phase
     ganz zu verschweigen wäre der schlechteste Ausweg: Dauerregen ist genau
     der Fall, in dem eine Meldung zählt. */
  if (nass(reihe[0])) return { laeuft: bauePhase(0), naechste: null, quelle: 'radar' };
  const ab = reihe.findIndex(x => nass(x));
  if (ab < 0) return { laeuft: null, naechste: null, quelle: 'radar' };
  return { laeuft: null, naechste: bauePhase(ab), quelle: 'radar' };
}

/** Ersatz für /dwdverlauf: dasselbe DWD-RV-Raster (1 km, 5 Min., gemessen +
    Vorhersage) über api.brightsky.dev — eine Abfrage statt ~39. Einheit dort:
    0,01 mm je 5 Minuten. Eigene Zelle = gerundete `latlon_position` (gegen
    die DWD-Punktwerte geprüft: 0,13 mm ↔ 13), Umkreis = vier Zellen im
    Abstand `ringKm` wie beim DWD-Weg. */
export async function brightSkyVerlauf(lat, lon, schritte, ringBis, ringKm) {
  const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
  const u = `https://api.brightsky.dev/radar?lat=${lat}&lon=${lon}`
    + `&distance=${Math.ceil((ringKm + 1.5) * 1000)}&format=plain`
    + `&date=${encodeURIComponent(iso(schritte[0]))}`
    + `&last_date=${encodeURIComponent(iso(schritte[schritte.length - 1]))}`;
  try {
    const r = await withTimeout(fetch(u, {
      headers: { 'accept-encoding': 'gzip' },
      cf: { cacheTtl: 120, cacheEverything: true } }), 8000);
    if (!r.ok) { console.log('brightsky', r.status, (await r.text()).slice(0, 200)); return null; }
    const d = await r.json();
    const pos = d?.latlon_position;
    if (!pos || !Array.isArray(d?.radar)) return null;
    const nachZeit = new Map(d.radar.map(b => [new Date(b.timestamp).getTime(), b.precipitation_5]));
    const zelle = (g, y, x) => {
      const v = g?.[Math.round(y)]?.[Math.round(x)];
      return typeof v === 'number' && v >= 0 ? +(v / 100 * 12).toFixed(2) : null;   // → mm/h
    };
    const out = [];
    for (const t of schritte) {
      const g = nachZeit.get(t);
      const mm = zelle(g, pos.y, pos.x);
      if (mm == null) continue;
      if (t > ringBis) { out.push({ t, mm }); continue; }
      const rund = [[pos.y + ringKm, pos.x], [pos.y - ringKm, pos.x],
                    [pos.y, pos.x + ringKm], [pos.y, pos.x - ringKm]]
        .map(([y, x]) => zelle(g, y, x)).filter(v => v != null);
      out.push(rund.length ? { t, mm, umfeld: Math.max(...rund) } : { t, mm });
    }
    return out;
  } catch (e) { console.log('brightsky fehler', String(e)); return null; }
}
