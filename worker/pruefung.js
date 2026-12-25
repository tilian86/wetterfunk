/* Wetterfunk — täglicher Prüflauf
   Wie gut war die Vorhersage von gestern? Einmal am Tag gemessen, in den
   Speicher gelegt, in der Funkzentrale sichtbar.

   Warum das MISST und nicht STELLT: In diesem Projekt gab es schon einmal
   eine Automatik, die sich selbst umstellte — sie wechselte täglich zum
   Modell, das zuletzt am besten lag. Nachgeprüft über 23 Tage war sie
   13 Prozent SCHLECHTER als das feste Modell. Sie sah klug aus und war es
   nicht; sie flog wieder raus.

   Was seitdem gilt: Zahlen sammeln sich von selbst an, geändert wird erst,
   wenn ein Vergleich über Wochen sagt, dass es besser wird. Eine Automatik,
   die sich ohne Nachweis nachjustiert, verschlechtert sich unbemerkt — und
   niemand merkt es, weil sie ja „lernt".

   Gemessen wird gegen das, was wirklich passiert ist:
   · Temperatur und Regen  → Messung der nächsten DWD-Station
   · Bewölkung             → Reanalyse (keine Station hier misst Wolken)

   15.12.2026 — die Temperatur-Wahrheit steht nicht immer am Ort. Für Tübingen
   kommt sie aus Hechingen (17 km, 178 m höher), am Vortag zeitweise aus
   Metzingen. Bis dahin wurde die Tübinger Vorhersage gegen die Hechinger
   Höhe geprüft — die Ortskorrektur sah dadurch gut aus, weil sie genau diesen
   Höhenunterschied abzog. Seitdem: Steht das Thermometer nicht am Ort (über
   8 km oder über 60 m Höhenunterschied), wird jede Messung auf die Höhe des
   Orts umgerechnet (0,65 K je 100 m), und die App korrigiert dort nicht mehr
   — `temp.app` ist dann der reine Mittelweg. Nachmessung dazu:
   werkzeug/messung/ortskorrektur_hoehe.py. Tage vor dem 15.12. sind noch nach
   dem alten Maß abgelegt. */

const TAG = 86400000;
const HALTBAR = 90 * 86400;          // Sekunden: drei Monate Verlauf genügen

const iso = (d) => new Date(d).toISOString().slice(0, 10);

async function holJson(url, ms = 20000) {
  const ab = new AbortController();
  const t = setTimeout(() => ab.abort(), ms);
  try {
    const r = await fetch(url, { signal: ab.signal });
    return r.ok ? await r.json() : null;
  } catch { return null; } finally { clearTimeout(t); }
}

/* Die nächste Station, die gestern wirklich gemeldet hat. Ohne Messung
   keine Prüfung — dann fehlt der Tag lieber, als dass er geraten wird. */
async function messung(lat, lon, tag) {
  /* Geholt wird nicht nur der Prüftag, sondern auch die 41 Tage davor:
     Daraus lernt die Prüfung dieselbe Ortskorrektur, die auch die App
     benutzt — seit dem Umstieg auf 40 Tage entsprechend länger — sonst prüfte sie ein Verfahren, das niemand mehr sieht.
     `last_date` muss dabei der FOLGETAG sein; mit demselben Datum in
     beiden Feldern liefert Bright Sky genau eine Stunde. */
  const von = iso(Date.parse(tag) - 41 * TAG);
  const bis = iso(Date.parse(tag) + TAG);
  const d = await holJson(`https://api.brightsky.dev/weather?lat=${lat}&lon=${lon}`
    + `&date=${von}&last_date=${bis}&tz=Europe/Berlin`, 30000);
  const alle = (d?.weather || []).filter(x => x.temperature != null);
  if (alle.filter(x => x.timestamp.startsWith(tag)).length < 12) return null;
  const karte = new Map();
  for (const x of alle) karte.set(x.timestamp.slice(0, 13), x);
  // Die Stationen dazu — gebraucht, um zu sehen, woher die Temperatur wirklich kommt
  karte.quellen = new Map((d?.sources || []).map(q => [q.id, q]));
  return karte;
}

const wolkenWort = (c) => (c < 25 ? 'sonnig' : c < 55 ? 'heiter' : c < 80 ? 'wolkig' : 'bedeckt');
const mittelwert = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const MODELLE = ['icon_d2', 'icon_eu', 'ecmwf_ifs025', 'gfs_seamless',
                 'ukmo_seamless', 'meteofrance_seamless'];

/* Dieselben Grenzen wie in der App (js/app.js, VERSATZ_MAX_…). */
const ORT_MAX_KM = 8, ORT_MAX_HOEHE = 60, HOEHEN_GRADIENT = 0.0065;

/** Wie die Temperatur einer Messung zu lesen ist: von welcher Station sie
    stammt, ob die am Ort steht — und was sie auf der Höhe des Orts hieße. */
export function temperaturLeser(quellen, ortHoehe) {
  const quelleVon = (x) => quellen?.get(x.fallback_source_ids?.temperature ?? x.source_id) || null;
  const fern = (q) => !q || ortHoehe == null || q.distance == null || q.height == null
    || q.distance > ORT_MAX_KM * 1000 || Math.abs(q.height - ortHoehe) > ORT_MAX_HOEHE;
  const wahr = (x) => {
    const q = quelleVon(x);
    return q && ortHoehe != null && q.height != null && fern(q)
      ? x.temperature + HOEHEN_GRADIENT * (q.height - ortHoehe) : x.temperature;
  };
  return { quelleVon, fern, wahr };
}

/** Ein Ort, ein Tag: Was war angesagt, was kam wirklich? */
export async function pruefeOrt(lat, lon, tag) {
  /* Wie weit muss der Rückblick reichen? Bis zum Prüftag, plus zwei Tage
     Luft. Mit fest eingetragenen zwei Tagen fehlte jeder Prüftag, der
     länger als gestern zurücklag — das Fenster reichte gar nicht dorthin. */
  const zurueck = Math.min(90, Math.max(2,
    Math.ceil((Date.now() - Date.parse(tag)) / TAG) + 42));
  const [vh, mess, wolken] = await Promise.all([
    holJson('https://previous-runs-api.open-meteo.com/v1/forecast?'
      + new URLSearchParams({
          latitude: String(lat), longitude: String(lon), timezone: 'Europe/Berlin',
          hourly: 'temperature_2m_previous_day1,precipitation_previous_day1,'
                  + 'cloud_cover_previous_day1,sunshine_duration_previous_day1',
          models: [...MODELLE, 'best_match'].join(','), past_days: String(zurueck), forecast_days: '1'
        }), 25000),
    messung(lat, lon, tag),
    holJson('https://archive-api.open-meteo.com/v1/archive?'
      + new URLSearchParams({
          latitude: String(lat), longitude: String(lon), timezone: 'Europe/Berlin',
          hourly: 'cloud_cover,is_day', start_date: tag, end_date: tag
        }), 25000)
  ]);
  if (!vh?.hourly?.time) return null;

  const H = vh.hourly;
  const feld = (art, m) => H[`${art}_previous_day1_${m}`] || [];
  const tempMittelBei = (i) => {
    const w = MODELLE.map(x => feld('temperature_2m', x)[i]).filter(v => v != null)
      .sort((a, b) => a - b);
    if (w.length < 3) return null;
    return w.length % 2 ? w[(w.length - 1) / 2] : (w[w.length / 2 - 1] + w[w.length / 2]) / 2;
  };

  /* Was die App seit dem 25.12.2026 zeigt: Mittelweg und feines Modell der
     Datenquelle zu gleichen Teilen (mitFeinem in js/app.js). Der reine
     Mittelweg wird weiter mitgeführt, damit der Vergleich bleibt. */
  const tempAppBei = (i) => {
    const mittel = tempMittelBei(i), fein = feld('temperature_2m', 'best_match')[i];
    return mittel == null || fein == null ? mittel : (mittel + fein) / 2;
  };

  /* Ortskorrektur wie in der App: je Tageszeit-Block der mittlere Fehler
     der 25 Tage VOR dem Prüftag — die Korrektur kennt nur Vergangenheit,
     sonst prüfte sie sich selbst. Für beide Grundlagen getrennt gelernt. */
  const block = (h) => Math.floor(h / 4);
  const leser = temperaturLeser(mess?.quellen, vh.elevation ?? null);
  /* Median statt Mittelwert und 40 statt 25 Tage — genau wie in der App.
     Nachgerechnet über 1513 Stunden je Ort: 1,271 → 1,228 K in Hirschau,
     1,285 → 1,240 K in Tübingen, z = −5,50 bzw. −5,95. Eine Handvoll
     Inversionsnächte zieht den Mittelwert weg, den Median nicht. */
  const LERN_TAGE = 40;
  const lernVon = iso(Date.parse(tag) - LERN_TAGE * TAG);
  const lernQuellen = new Map();                        // Station → Stunden im Lernfenster
  const lerne = (wertBei, zaehlen = false) => {
    const e = Array.from({ length: 6 }, () => []);
    for (let i = 0; i < H.time.length; i++) {
      const t = H.time[i];
      const d = t.slice(0, 10);
      if (d >= tag || d < lernVon) continue;            // nur das Lernfenster
      const m = mess?.get(t.slice(0, 13));
      const v = wertBei(i);
      if (!m || v == null) continue;
      e[block(+t.slice(11, 13))].push(v - leser.wahr(m));
      if (zaehlen) {
        const q = leser.quelleVon(m);
        if (q) lernQuellen.set(q, (lernQuellen.get(q) || 0) + 1);
      }
    }
    if (e.reduce((a, x) => a + x.length, 0) < 60) return null;
    return e.map(a => (a.length >= 8 ? median(a) : 0));
  };
  const offsIcon = lerne((i) => feld('temperature_2m', 'icon_d2')[i]);
  const offsMittel = lerne(tempMittelBei, true);
  const offsApp = lerne(tempAppBei);
  /* Korrigiert die App an diesem Ort überhaupt? Nur wenn die Station, aus
     der sie lernt, am Ort steht — sonst zeigt sie den reinen Mittelweg. */
  const lernStation = [...lernQuellen].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const appKorrigiert = !!offsApp && !leser.fern(lernStation);

  const tempFehler = [], tempFehlerMittel = [];
  const tempFehlerKorr = [], tempFehlerMittelKorr = [], tempFehlerApp = [];
  let regenRichtig = 0, regenGesamt = 0, regenVerpasst = 0, regenFehlalarm = 0;
  const himmelEinzel = [], himmelMittel = [];
  const symbolTreffer = [];

  const wahrWolken = new Map();
  const istTag = new Map();
  if (wolken?.hourly?.time) {
    wolken.hourly.time.forEach((t, i) => {
      const c = wolken.hourly.cloud_cover[i];
      if (c != null) wahrWolken.set(t.slice(0, 13), c);
      const d = wolken.hourly.is_day?.[i];
      if (d != null) istTag.set(t.slice(0, 13), d === 1);
    });
  }

  for (let i = 0; i < H.time.length; i++) {
    const t = H.time[i];
    if (!t.startsWith(tag)) continue;
    const k = t.slice(0, 13);

    // ── Temperatur und Regen gegen die Station
    const m = mess?.get(k);
    if (m) {
      const einzel = feld('temperature_2m', 'icon_d2')[i];
      const mittel = tempMittelBei(i);
      const b = block(+t.slice(11, 13));
      const wahr = leser.wahr(m);                       // auf der Höhe des Orts
      if (einzel != null) {
        tempFehler.push(Math.abs(einzel - wahr));
        if (offsIcon) tempFehlerKorr.push(Math.abs(einzel - offsIcon[b] - wahr));
      }
      if (mittel != null) {
        tempFehlerMittel.push(Math.abs(mittel - wahr));
        if (offsMittel) tempFehlerMittelKorr.push(Math.abs(mittel - offsMittel[b] - wahr));
        // Was die App wirklich zeigt: korrigiert nur mit Station am Ort
        tempFehlerApp.push(Math.abs(tempAppBei(i) - (appKorrigiert ? offsApp[b] : 0) - wahr));
      }

      const vorhergesagt = feld('precipitation', 'icon_d2')[i];
      if (vorhergesagt != null && m.precipitation != null) {
        const angesagt = vorhergesagt >= 0.15;
        const gefallen = m.precipitation >= 0.1;
        regenGesamt++;
        if (angesagt === gefallen) regenRichtig++;
        else if (gefallen) regenVerpasst++;
        else regenFehlalarm++;
      }
    }

    /* ── Bewölkung: zuerst gegen die STATION, sonst gegen die Reanalyse.
       Vorher wurde nur gegen ERA5 geprüft. Nachgemessen über 697 Stunden
       in Tübingen weichen beide Wahrheiten stark voneinander ab: ERA5
       32,1 % mittlere Bewölkung, Station 45,1 %, im Betrag 24,2 Punkte
       Unterschied — in nur 55 % der Stunden dieselbe Kategorie. Eine
       Trefferquote gegen ERA5 misst damit vor allem, wie gut die Modelle
       zu ERA5 passen, nicht wie gut sie zu dem passen, was man draußen
       sieht. Temperatur und Regen werden längst an der Station geprüft;
       der Himmel gehört auf dieselbe Grundlage.

       Belegt wurde das beim Versuch einer Ortskorrektur für die Bewölkung:
       Gegen ERA5 hob sie die Quote um 5,0 Punkte (z = 4,50), gegen die
       Station bewirkte sie nichts (z = 0,00, repariert 3 Stunden, verdirbt
       4). Der scheinbare Modellversatz war ein ERA5-Versatz. */
    /* ── Das ANGEZEIGTE Symbol prüfen, nicht die Bewölkung ──────
       Die App entscheidet den Himmel längst über die Sonnenscheindauer.
       Geprüft wurde aber weiter die Bewölkungs-Kategorie — also etwas,
       das gar nicht mehr auf dem Bildschirm steht. Hier steht jetzt
       dasselbe Verfahren wie in app.js (Mittelwert der Modelle, Schwellen
       1,00/0,76/0,56) gegen die GEMESSENE Sonnenscheindauer der Station.
       Die Wahrheitsschwellen sind bewusst fest und sachlich: sonnig =
       Sonne fast durchgehend, heiter = mehr Sonne als nicht, wolkig =
       zeitweise. Sie wandern nicht mit, sonst prüfte sich das Verfahren
       an sich selbst. Nur Tagstunden — nachts wäre jede Antwort richtig. */
    const sonneMin = mess?.get(k)?.sunshine;
    if (sonneMin != null && istTag.get(k) !== false) {
      const alleS = MODELLE.map(x => feld('sunshine_duration', x)[i]).filter(v => v != null);
      if (alleS.length >= 3) {
        const anteil = (alleS.reduce((a, b) => a + b, 0) / alleS.length) / 3600;
        const gezeigt = anteil >= 0.995 ? 0 : anteil >= 0.76 ? 1 : anteil >= 0.56 ? 2 : 3;
        const w = sonneMin / 60;
        const echt = w >= 0.80 ? 0 : w >= 0.50 ? 1 : w >= 0.15 ? 2 : 3;
        symbolTreffer.push(gezeigt === echt ? 1 : 0);
      }
    }

    const wahr = mess?.get(k)?.cloud_cover ?? wahrWolken.get(k);
    if (wahr != null) {
      const einzel = feld('cloud_cover', 'icon_d2')[i];
      const alle = MODELLE.map(x => feld('cloud_cover', x)[i]).filter(v => v != null);
      if (einzel != null) himmelEinzel.push(wolkenWort(einzel) === wolkenWort(wahr) ? 1 : 0);
      if (alle.length >= 3) himmelMittel.push(wolkenWort(median(alle)) === wolkenWort(wahr) ? 1 : 0);
    }
  }

  if (!tempFehler.length && !himmelEinzel.length) return null;

  const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
  // Woran wurde die Temperatur am Prüftag gemessen? Steht mit im Eintrag.
  const tagQuellen = new Map();
  for (const [k, x] of mess || []) {
    const q = k.startsWith(tag) ? leser.quelleVon(x) : null;
    if (q) tagQuellen.set(q, (tagQuellen.get(q) || 0) + 1);
  }
  const tagStation = [...tagQuellen].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  return {
    tag, lat, lon,
    station: mess ? mess.size : 0,
    temp:   { einzel: r2(mittelwert(tempFehler)), mittelweg: r2(mittelwert(tempFehlerMittel)),
              einzelKorr: r2(mittelwert(tempFehlerKorr)),
              mittelwegKorr: r2(mittelwert(tempFehlerMittelKorr)),
              app: r2(mittelwert(tempFehlerApp)), appKorrigiert,
              stunden: tempFehler.length },
    wahrheit: tagStation ? {
      station: tagStation.station_name, km: Math.round(tagStation.distance / 100) / 10,
      hoeher: vh.elevation != null && tagStation.height != null
        ? Math.round(tagStation.height - vh.elevation) : null,
      umgerechnet: leser.fern(tagStation)
    } : null,
    regen:  regenGesamt ? { quote: r2(regenRichtig / regenGesamt), stunden: regenGesamt,
                            verpasst: regenVerpasst, fehlalarm: regenFehlalarm } : null,
    himmel: himmelEinzel.length ? { einzel: r2(mittelwert(himmelEinzel)),
                                    mittelweg: r2(mittelwert(himmelMittel)),
                                    stunden: himmelEinzel.length } : null,
    /* Das ist die Zahl, die zählt: Wie oft stimmte das Symbol, das der
       Nutzer wirklich gesehen hat? */
    symbol: symbolTreffer.length ? { quote: r2(mittelwert(symbolTreffer)),
                                     stunden: symbolTreffer.length } : null
  };
}

/* ── Meldungs-Bilanz ─────────────────────────────────────────
   Der Prüflauf oben misst das MODELL. Für den Nutzer zählt aber etwas
   anderes: Kam eine Meldung, als es regnete — und regnete es, als eine kam?
   Der 5. August (1,5 mm über Tübingen, keine Meldung) wäre oben unsichtbar
   geblieben. Der Wächter schreibt deshalb ein Tages-Journal (wach:<tag>):
   Radar-Beobachtungen am Ort (nur Übergänge nass/trocken), gesendete
   Regenmeldungen, unterdrückte Meldungen. Hieraus entsteht die Bilanz.

   Ehrlichkeit über die Grenzen: Bis zum 4. Oktober wurde nur beobachtet,
   wenn der Wächter ohnehin aufs Radar schaute — bei angekündigtem Regen
   ohne fällige Meldung entstanden Lücken. Seitdem schaut der Vorposten in
   jedem Durchgang, und das Journal kennt den Zustand lückenlos (außer der
   DWD schweigt oder das Anfragebudget ist erschöpft). Außerhalb des
   Radargebiets gibt es keine Beobachtung, dort bleibt alles unbewertet.
   Eine Phase ohne Gegenstimme wird nach einer Stunde geschlossen. */
export function meldungsBilanz(journal, folge = null, bis = null) {
  /* `folge` ist das Journal des nächsten Tages, `bis` der Zeitpunkt, bis zu
     dem es fortgeschrieben ist. Eine Ankündigung um 23:36 Uhr hat ihren
     Regen erst nach Mitternacht — im eigenen Journal stand danach nichts,
     sie blieb „unbewertet" (so am 9. Oktober). Aus dem Folgetag kommen nur
     die Beobachtungen: Phasen und Meldungen gehören dem Tag, an dem sie
     stattfanden. */
  const je = new Map();
  const fach = (o) => {
    if (!je.has(o)) je.set(o, { evs: [], spaeter: [] });
    return je.get(o);
  };
  for (const e of journal?.eintraege || []) fach(e.o).evs.push(e);
  for (const e of folge?.eintraege || []) if (e.art === 'obs') fach(e.o).spaeter.push(e);
  const ende = bis ?? Math.max(0, ...(journal?.eintraege || []).map(e => e.t),
                                  ...(folge?.eintraege || []).map(e => e.t));

  const b = { phasen: 0, gemeldet: 0, verpasst: 0, leise: 0, ankuendigungen: 0,
              treffer: 0, fehlalarm: 0, unbewertet: 0, waehrendRegen: 0, ketten: 0,
              unterdrueckt: 0, unterdruecktFalsch: 0 };
  for (const { evs, spaeter } of je.values()) {
    evs.sort((a, x) => a.t - x.t);
    const obs = evs.filter(e => e.art === 'obs');
    const obsAlle = [...obs, ...spaeter.sort((a, x) => a.t - x.t)];
    // „vorbei" (Entwarnung, seit 17.11.2026 im Journal) ist keine Regenmeldung
    const meld = evs.filter(e => e.art === 'meldung' && e.typ !== 'vorbei');
    const still = evs.filter(e => e.art === 'unterdrueckt');

    // Regenphasen aus den Übergängen
    const phasen = [];
    let beginn = null;
    for (const x of obs) {
      if (x.nass && beginn == null) beginn = x.t;
      if (!x.nass && beginn != null) { phasen.push({ von: beginn, bis: x.t }); beginn = null; }
    }
    if (beginn != null) phasen.push({ von: beginn, bis: beginn + 36e5 });

    b.phasen += phasen.length;
    for (const ph of phasen) {
      // Ankündigung bis 150 Min vorher oder Meldung während der Phase
      const ok = meld.some(m => m.t >= ph.von - 150 * 60000 && m.t <= ph.bis);
      if (ok) { b.gemeldet++; continue; }
      /* Absichtliche Stille ist kein Versäumnis: Tropfen unter 0,6 mm/h
         werden bewusst nicht gemeldet. Seit die Beobachtungen die Menge
         tragen, lässt sich das unterscheiden — Phasen, deren stärkste
         gemessene Beobachtung Tropfen war, zählen als „leise", nicht als
         verpasst. Ohne Mengenangabe (ältere Einträge) bleibt es beim
         strengeren Urteil. */
      const mengen = obs.filter(x => x.nass && x.t >= ph.von && x.t <= ph.bis
                                     && typeof x.mm === 'number').map(x => x.mm);
      if (mengen.length && Math.max(...mengen) < 0.6) b.leise++;
      else b.verpasst++;
    }

    /* Ankündigungen nach dem ZUSTAND bewerten, nicht nur nach Übergängen.
       Seit dem 4. Oktober schaut der Vorposten bei jedem Durchgang aufs
       Radar und schreibt jeden Wechsel nass/trocken mit — wer den letzten
       Eintrag vor einem Zeitpunkt kennt, kennt den Zustand. Vorher wurde
       nur nach einer nassen Beobachtung NACH der Meldung gesucht. Am
       9. Oktober regnete es von 14:30 bis 18:25 Uhr durchgehend; die
       Ankündigung um 16:41 Uhr fand danach nur noch „trocken" (18:36) und
       galt als Fehlalarm. Dabei war sie das Gegenteil: eine Ankündigung
       mitten im Regen. Solche zählen jetzt eigens (waehrendRegen). Und wer
       drei Stunden lang trockenen Zustand kennt, kann auch einen echten
       Fehlalarm erkennen, statt die Meldung als „unbewertet" abzulegen. */
    const zustand = (t) => {
      let z;
      for (const x of obsAlle) { if (x.t > t) break; z = x.nass; }
      return z;
    };
    const fenster = 3 * 36e5;
    const starts = meld.filter(x => x.typ === 'start');
    const imRegen = new Set();
    for (const m of starts) {
      b.ankuendigungen++;
      if (!obsAlle.length) { b.unbewertet++; continue; }
      const jetzt = zustand(m.t);
      // Zehn Minuten Vorlauf: „Gleich Regen" im Durchgang, in dem es nass wird, ist richtig
      if (jetzt === true && zustand(m.t - 10 * 60000) === true) {
        b.waehrendRegen++; imRegen.add(m); continue;
      }
      const nass = jetzt === true
        || obsAlle.some(x => x.nass && x.t > m.t && x.t <= m.t + fenster);
      if (nass) b.treffer++;
      else if (jetzt === false && m.t + fenster <= ende) b.fehlalarm++;
      else b.unbewertet++;
    }

    /* Ketten: Gedacht sind zwei Meldungen je Phase — Ankündigung und
       Erinnerung. Verschiebt das Modell den Beginn, kommt beides neu; am
       8. Oktober waren es vier für einen Schauer (07:46, 08:36, 09:02,
       09:26 — nass um 09:40). Gezählt wird je Phase einmal, nicht je
       Gerät: Jede Ankündigung gehört zur nächsten Phase, die nach ihr
       beginnt, und Meldungen desselben Durchgangs (beide Geräte) zählen
       als eine. Drei und mehr ist eine Kette. */
    for (const ph of phasen) {
      const laeufe = [];
      for (const m of starts) {
        // Bis zwei Minuten nach Beginn: Beobachtung und Meldung fallen in denselben Durchgang
        if (imRegen.has(m) || m.t > ph.von + 2 * 60000 || m.t < ph.von - 150 * 60000) continue;
        if (phasen.some(q => q.von > m.t && q.von < ph.von)) continue;
        if (!laeufe.some(t => Math.abs(t - m.t) < 2 * 60000)) laeufe.push(m.t);
      }
      if (laeufe.length >= 3) b.ketten++;
    }

    for (const u of still) {
      b.unterdrueckt++;
      /* Falsch ist eine Unterdrückung erst, wenn sie etwas gekostet hat:
         Es wurde binnen 45 Minuten nass, und bis dahin kam KEINE Meldung.
         Vorher zählte jede nasse Beobachtung im Umkreis von 45 Minuten —
         auch die Fälle, in denen die Gegenprobe genau richtig lag. Am
         2. Oktober sagte das Modell um 00:10 „es regnet", das Radar war
         trocken; um 00:30 wurde es nass, und in derselben Minute ging die
         Meldung raus. Sechs Unterdrückungen, alle als „falsch" gezählt —
         dabei hatte die Gegenprobe die Meldung nur auf den Moment
         verschoben, in dem sie stimmte. So kam die alte Zählung im
         September auf 52 % „falsch", ohne eine einzige verpasste Phase.
         Seit dem 4. Oktober gilt die neue Zählung. */
      const nassDanach = obsAlle.find(x => x.nass && x.t >= u.t && x.t - u.t <= 45 * 60000);
      if (nassDanach && !meld.some(m => m.t > u.t && m.t <= nassDanach.t)) b.unterdruecktFalsch++;
    }
  }
  return b;
}

/** Der tägliche Lauf: gestern prüfen, Ergebnis ablegen. */
export async function taeglichePruefung(env) {
  const tag = iso(Date.now() - TAG);
  /* „Schon gelaufen" heißt: alle erwarteten Orte sind drin. Vorher genügte
     irgendein Eintrag — ein Lauf, der nur einen von zwei Orten schaffte
     oder bloß die Meldungs-Bilanz hatte (so am 18.09.: null Orte), setzte
     damit den Merker, und die stündlichen Nachzügler bis Mittag stiegen
     sofort aus. Genau die sollten solche Lücken aber schließen. Einträge
     ohne `erwartet` stammen von vorher und gelten als fertig. */
  const vorhanden = await env.WF_PUSH.get(`pruef:${tag}`, 'json');
  if (vorhanden && (vorhanden.erwartet == null
                    || (vorhanden.orte || []).length >= vorhanden.erwartet)) return;

  /* Geprüft wird dort, wo jemand die App benutzt — auf zwei Kilometer
     gerundet, damit derselbe Ort nicht mehrfach zählt. Höchstens zwei
     Orte: Der Lauf soll nicht mehr Arbeit machen als der Zweck hergibt. */
  const liste = await env.WF_PUSH.list({ prefix: 'abo:' });
  const orte = new Map();
  for (const k of liste.keys) {
    const e = await env.WF_PUSH.get(k.name, 'json');
    if (!e || typeof e.lat !== 'number') continue;
    orte.set(`${e.lat.toFixed(2)},${e.lon.toFixed(2)}`,
             { lat: e.lat, lon: e.lon, ort: e.ort || '' });
    if (orte.size >= 2) break;
  }
  if (!orte.size) orte.set('tübingen', { lat: 48.5216, lon: 9.0576, ort: 'Tübingen' });

  // Nur nachholen, was fehlt — ein gelungener Ort wird nicht neu gerechnet
  const stelle = (o) => `${o.lat.toFixed(2)},${o.lon.toFixed(2)}`;
  const bisher = vorhanden?.orte || [];
  const erledigt = new Set(bisher.map(stelle));
  const ergebnisse = [...bisher];
  for (const o of orte.values()) {
    if (ergebnisse.length >= orte.size) break;
    if (erledigt.has(stelle(o))) continue;
    const r = await pruefeOrt(o.lat, o.lon, tag);
    if (r) ergebnisse.push({ ...r, ort: o.ort });
  }
  // Nachzügler ohne neuen Ort: nichts schreiben, das Kontingent ist knapp
  if (vorhanden && ergebnisse.length === bisher.length) return;

  // Auch wenn die Station schweigt: Die Meldungs-Bilanz gibt es trotzdem
  let meldungen = vorhanden?.meldungen ?? null;
  if (!meldungen) {
    const journal = await env.WF_PUSH.get(`wach:${tag}`, 'json');
    // Der Folgetag ist heute — sein Journal läuft seit Mitternacht mit
    const folge = await env.WF_PUSH.get(`wach:${iso(Date.parse(tag) + TAG)}`, 'json');
    meldungen = journal ? meldungsBilanz(journal, folge, folge ? Date.now() : null) : null;
  }
  if (!ergebnisse.length && !meldungen) return;

  await env.WF_PUSH.put(`pruef:${tag}`,
                        JSON.stringify({ tag, orte: ergebnisse, meldungen, erwartet: orte.size,
                                         stand: Date.now() }),
                        { expirationTtl: HALTBAR });
}

/** Der gesammelte Verlauf für die Funkzentrale. */
export async function pruefVerlauf(env, tage = 30) {
  const liste = await env.WF_PUSH.list({ prefix: 'pruef:' });
  const namen = liste.keys.map(k => k.name).sort().slice(-tage);
  const eintraege = [];
  for (const n of namen) {
    const e = await env.WF_PUSH.get(n, 'json');
    if (e) eintraege.push(e);
  }

  /* Ein einzelner Tag schwankt stark — eine Woche Nebel verdirbt jede
     Kennzahl. Der Schnitt über alle vorliegenden Tage sagt mehr. */
  const alle = eintraege.flatMap(e => e.orte || []);
  const mit = (f) => alle.map(f).filter(v => v != null);
  const schnitt = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 100) / 100 : null);

  return {
    tage: eintraege.length,
    verlauf: eintraege,
    schnitt: {
      tempEinzel:     schnitt(mit(o => o.temp?.einzel)),
      tempMittelweg:  schnitt(mit(o => o.temp?.mittelweg)),
      tempEinzelKorr: schnitt(mit(o => o.temp?.einzelKorr)),
      // Einträge vor dem 15.12.2026 kennen `app` noch nicht — dort galt die Korrektur
      tempAppVerfahren: schnitt(mit(o => o.temp?.app ?? o.temp?.mittelwegKorr)),
      regenQuote:     schnitt(mit(o => o.regen?.quote)),
      regenVerpasst:  mit(o => o.regen?.verpasst).reduce((a, b) => a + b, 0),
      regenFehlalarm: mit(o => o.regen?.fehlalarm).reduce((a, b) => a + b, 0),
      himmelEinzel:   schnitt(mit(o => o.himmel?.einzel)),
      himmelMittelweg: schnitt(mit(o => o.himmel?.mittelweg)),
      symbolQuote:     schnitt(mit(o => o.symbol?.quote))
    },
    /* Summen statt Schnitt: „3 verpasste Phasen in 30 Tagen" ist die
       Aussage, nicht „0,1 pro Tag". */
    meldungen: (() => {
      const m = eintraege.map(e => e.meldungen).filter(Boolean);
      if (!m.length) return null;
      const summe = (f) => m.reduce((a, x) => a + (x[f] || 0), 0);
      return { tage: m.length, phasen: summe('phasen'), gemeldet: summe('gemeldet'),
               verpasst: summe('verpasst'), leise: summe('leise'),
               ankuendigungen: summe('ankuendigungen'),
               treffer: summe('treffer'), fehlalarm: summe('fehlalarm'),
               unbewertet: summe('unbewertet'), waehrendRegen: summe('waehrendRegen'),
               ketten: summe('ketten'), unterdrueckt: summe('unterdrueckt'),
               unterdruecktFalsch: summe('unterdruecktFalsch') };
    })()
  };
}
