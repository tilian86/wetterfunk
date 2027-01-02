/* Wetterfunk-Worker — Was wird gemeldet? Amtliche Warnungen (DWD),
   Sonne/Mond-Termine, Nachtruhe und die Entscheidung, ob Regenbeginn,
   -ende oder -pause eine Meldung wert ist. Aus worker.js hierher
   verschoben; Schwellen und Zeiten unverändert. */

import { mondPhase, mondTermine, sonnenTermine } from './himmel.js';

/* Eine feste Ruhezeit von drei Stunden wäre zu grob: Hört Regen auf und fängt
   eine Stunde später wieder an, will man das wissen. Gemeldet wird deshalb
   jede neue Regenphase — erkannt an ihrem Startzeitpunkt — und zusätzlich das
   Ende der laufenden. Wiederholungen derselben Phase unterbleiben, solange
   sich der Startzeitpunkt nicht wesentlich verschiebt. */
const START_TOLERANZ = 25 * 60000;   // Verschiebt sich der Beginn stärker, ist es eine neue Lage

/* ── Amtliche Warnungen des DWD ─────────────────────────────
   Die Datei ist als JSONP verpackt: warnWetter.loadWarnings({...}). */
export async function ladeWarnungen() {
  try {
    const res = await fetch('https://www.dwd.de/DWD/warnungen/warnapp/json/warnings.json',
      { cf: { cacheTtl: 240, cacheEverything: true } });
    if (!res.ok) return null;
    const txt = await res.text();
    const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
    if (a < 0 || b < 0) return null;
    return JSON.parse(txt.slice(a, b + 1));
  } catch (e) {
    console.log('DWD-Warnungen:', e.message);
    return null;
  }
}

/* Die Stufe steckt nicht verlässlich im `level`: Für Hitze verwendet der DWD
   eine eigene Skala (50 und höher), für Wetterwarnungen 1 bis 4. Die
   Überschrift ist dagegen immer eindeutig formuliert. */
function stufeVon(w) {
  const h = String(w.headline || '').toUpperCase();
  if (h.includes('EXTREME')) return { wort: 'Extremes Unwetter', dringend: true };
  if (h.includes('UNWETTER')) return { wort: 'Unwetterwarnung', dringend: true };
  if (h.includes('VORABINFORMATION')) return { wort: 'Vorabinformation', dringend: false };
  if (w.level >= 4 && w.level < 10) return { wort: 'Unwetterwarnung', dringend: true };
  return { wort: 'Warnung', dringend: false };
}

/** Ortsnamen vergleichbar machen — der DWD schreibt "Kreis und Stadt Tübingen". */
const glatt = (s) => String(s || '').toLowerCase()
  .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
  .replace(/\b(stadt|kreis|landkreis|und|die|der)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim();

/* ── Sonne und Mond ────────────────────────────────────────
   Der Zeitplan läuft alle 15 Minuten. Gemeldet wird deshalb nicht der
   Augenblick selbst, sondern ein kurzer Vorlauf: Wer weiß, dass die Sonne
   in einer Viertelstunde untergeht, kann noch losgehen. Wer es im selben
   Moment erfährt, hat nichts davon.

   Jeder Termin wird höchstens einmal gemeldet — gemerkt wird er über
   Datum und Art, nicht über die Uhrzeit. So bleibt die Sperre bestehen,
   auch wenn die Rechnung beim nächsten Lauf eine Minute anders ausfällt. */
const VORLAUF_MIN = 5;      // näher dran lohnt die Meldung nicht mehr
const VORLAUF_MAX = 22;     // ein Lauf mehr als der Abstand des Zeitplans

export function himmelMelden(eintrag) {
  const arten = eintrag.arten || {};
  if (!arten.aufgang && !arten.hoechststand && !arten.untergang && !arten.mondaufgang) {
    return null;
  }
  const jetzt = new Date();
  const von = new Date(jetzt.getTime() - 5 * 60000);
  const tz = eintrag.tz || 'Europe/Berlin';

  const sonne = sonnenTermine(von, eintrag.lat, eintrag.lon, 3);
  const mond = arten.mondaufgang ? mondTermine(von, eintrag.lat, eintrag.lon, 3) : [];
  const untergang = sonne.find(e => e.art === 'untergang');

  /* Die goldene Stunde vertritt den Sonnenuntergang: Ab da fällt das Licht
     flach ein — das ist der Zeitpunkt, zu dem man draußen sein will, nicht
     der Untergang selbst. Fehlt sie (Polartag), tut es der Untergang. */
  const kandidaten = [];
  for (const e of sonne) {
    if (e.art === 'aufgang' && arten.aufgang) {
      kandidaten.push({ ...e, titel: 'Sonnenaufgang',
        text: (t) => `Um ${t} geht die Sonne auf${eintrag.ort ? ` in ${eintrag.ort}` : ''}.` });
    }
    if (e.art === 'hoechststand' && arten.hoechststand) {
      kandidaten.push({ ...e, titel: 'Sonnenhöchststand',
        text: (t) => `Um ${t} steht die Sonne mit ${Math.round(e.hoehe)}° am höchsten — `
          + `kürzeste Schatten und stärkste UV-Strahlung des Tages.` });
    }
    if (e.art === 'gold' && arten.untergang) {
      kandidaten.push({ ...e, art: 'abend', titel: 'Goldene Stunde',
        text: (t) => `Ab ${t} fällt das Licht flach ein`
          + (untergang ? `, Sonnenuntergang um ${uhrzeit(untergang.t, tz)}.` : '.') });
    }
  }
  /* Der Untergang trägt dieselbe Kennung wie die goldene Stunde und belegt
     damit denselben Tagesplatz. Sonst käme abends beides — erst um 20:00
     das Licht, dann um 20:45 noch einmal der Untergang. Gemeldet wird der
     frühere Termin; fehlt die goldene Stunde (Polartag), bleibt dieser. */
  if (arten.untergang && untergang) {
    kandidaten.push({ ...untergang, art: 'abend', titel: 'Sonnenuntergang',
      text: (t) => `Um ${t} geht die Sonne unter.` });
  }
  for (const e of mond) {
    const p = mondPhase(e.t);
    kandidaten.push({ ...e, titel: 'Mondaufgang',
      text: (t) => `Um ${t} geht der Mond auf — ${p.name}, `
        + `${Math.round(p.beleuchtet * 100)} % beleuchtet.` });
  }

  const gemeldet = eintrag.himmelGemeldet || [];
  for (const k of kandidaten.sort((a, b) => a.t - b.t)) {
    const min = (k.t - jetzt) / 60000;
    if (min < VORLAUF_MIN || min > VORLAUF_MAX) continue;
    const merker = `${tagSchluessel(k.t, tz)}:${k.art}`;
    if (gemeldet.includes(merker)) continue;
    return { art: 'himmel', merker, tag: `wf-${k.art}`,
             titel: k.titel, text: k.text(uhrzeit(k.t, tz)) };
  }
  return null;
}

export const uhrzeit = (d, tz) => new Intl.DateTimeFormat('de-DE',
  { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(d);

/** Datum am Ort des Empfängers — Grundlage für „einmal am Tag". */
const tagSchluessel = (d, tz) => new Intl.DateTimeFormat('sv-SE',
  { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: tz }).format(d);

/* ── Wann ist eine Warnung neu? ─────────────────────────────
   Am 1./2. Januar 2027 (Sturmnacht) kamen gut ein Dutzend Warnungen an.
   Zwei Gründe: Eine Warnung, die einfach weiterlief, ging nach drei Stunden
   erneut hinaus, und jede Abstufung zählte als eigene Lage — auch beim
   Nachlassen („orkanartige Böen" → „schwere Sturmböen").

   Jetzt gilt: Eine laufende Warnung kommt einmal. Wieder gemeldet wird nur,
   wenn es schlimmer wird, wenn eine andere Gefahr dazukommt oder wenn die
   alte Warnung vorbei war und später eine neue beginnt. Dafür merkt sich
   der Eintrag je Ereignis, bis wann es gilt (`bis`); verlängert der DWD,
   wandert diese Zeit still mit. */
const WARN_RUHE  = 3 * 36e5;     // so lange nach einer Meldung nichts Gleiches oder Schwächeres
const WARN_LUECKE = 36e5;        // kürzere Lücken gehören noch zur selben Lage
const WARN_OHNE_ENDE = 6 * 36e5; // nennt der DWD kein Ende, so weit im Voraus denken
const WARN_NACHTRAG = 30 * 60000; // erst ab dieser Verlängerung neu speichern
const HOEHE_SPIELRAUM = 50;      // Meter: knapp unter der Grenze zählt noch mit

const istVorab = (w) => String(w.headline || '').toUpperCase().includes('VORABINFORMATION');
const warnKennung = (w) => `${istVorab(w) ? 'v' : ''}${w.type}|${String(w.event || '').toLowerCase()}`;

/* Die Stufe des DWD ist beim Wind zu grob: Sturmböen und schwere Sturmböen
   stehen beide auf 3. Ohne Zwischenstufe bliebe die Verschärfung still. */
const WIND_ZUSCHLAG = [[/extreme/, 0.9], [/orkanartig/, 0], [/orkanb/, 0.5], [/schwere sturmb/, 0.5]];
function staerke(art, ereignis, level) {
  const z = art === '1' ? WIND_ZUSCHLAG.find(([m]) => m.test(ereignis)) : null;
  return (Number(level) || 0) + (z ? z[1] : 0);
}

/** Gespeicherte Warnungen einheitlich lesen. Einträge von vor dem Umbau haben
    kein `bis`; für sie gilt wie früher: drei Stunden ab der Meldung. */
function warnGedaechtnis(eintrag) {
  return (eintrag.warnGemeldet || []).filter(x => x && typeof x === 'object' && x.k)
    .map(x => {
      const [art, ereignis = ''] = String(x.k).split('|');
      return { ...x, art, ereignis, staerke: staerke(art, ereignis, x.level),
               bis: x.bis ?? (x.wann || 0) + WARN_RUHE - WARN_LUECKE };
    });
}

/** Alle Warnungen, die den Ort des Eintrags betreffen. */
function warnungenAmOrt(daten, eintrag) {
  const ziele = [glatt(eintrag.ort), glatt(eintrag.kreis)].filter(Boolean);
  if (!ziele.length) return [];
  const passt = (regionName) => {
    const r = glatt(regionName);
    if (!r) return false;
    return ziele.some(z => z && (r === z || r.includes(z) || z.includes(r)));
  };
  const gefunden = [];
  for (const gruppe of [daten.warnings, daten.vorabInformation]) {
    for (const id in (gruppe || {})) {
      for (const w of gruppe[id]) {
        if (passt(w.regionName)) gefunden.push(w);
      }
    }
  }
  return gefunden;
}

/** Muss die Höhe des Ortes bekannt sein, um zu entscheiden? */
export const warnungBrauchtHoehe = (daten, eintrag) =>
  warnungenAmOrt(daten, eintrag).some(w => w.altitudeStart != null || w.altitudeEnd != null);

/* „Oberhalb 600 m" geht im Neckartal niemanden etwas an. Ist die Höhe
   unbekannt, wird gemeldet — lieber eine Warnung zu viel. */
const trifftHoehe = (w, hoehe) => typeof hoehe !== 'number'
  || ((w.altitudeStart == null || hoehe >= w.altitudeStart - HOEHE_SPIELRAUM)
      && (w.altitudeEnd == null || hoehe <= w.altitudeEnd + HOEHE_SPIELRAUM));

/** Teilt die Warnungen am Ort in `neu` (melden) und `still` (nur mitschreiben). */
function warnungenSichten(daten, eintrag, hoehe) {
  const jetzt = Date.now();
  const gedaechtnis = warnGedaechtnis(eintrag);
  const liste = warnungenAmOrt(daten, eintrag)
    .filter(w => trifftHoehe(w, hoehe) && !(w.end && w.end <= jetzt))   // abgelaufen zählt nicht
    .map(w => {
      const [art, ereignis] = warnKennung(w).split('|');
      return { w, art, ereignis, k: warnKennung(w), level: Number(w.level) || 0,
               staerke: staerke(art, ereignis, w.level),
               start: Number(w.start) || jetzt,
               bis: Number(w.end) || jetzt + WARN_OHNE_ENDE };
    })
    // Das Stärkste zuerst: Es deckt die schwächeren Stufen gleich mit ab
    .sort((a, b) => b.staerke - a.staerke || a.start - b.start);

  /* Deckt `alt` die Warnung `x` ab? Gleiche Gefahrenart und mindestens so
     stark. Bei gleicher Stärke muss es dasselbe Ereignis sein — außer bei
     Gewitter und Wind, wo die Zusätze laufend wechseln. */
  const deckt = (alt, x) => alt.art === x.art && (alt.staerke > x.staerke
    || (alt.staerke === x.staerke
        && (alt.ereignis === x.ereignis || /^v?[01]$/.test(x.art))));
  const laeuftNoch = (alt, x) => jetzt <= alt.bis + WARN_LUECKE && x.start <= alt.bis + WARN_LUECKE;

  const neu = [], still = new Map();
  for (const x of liste) {
    const decken = gedaechtnis.filter(alt => deckt(alt, x));
    if (decken.some(alt => laeuftNoch(alt, x))) {
      const eigen = gedaechtnis.find(alt => alt.k === x.k);
      if (!eigen || x.bis > eigen.bis + WARN_NACHTRAG) {
        const merk = { k: x.k, level: Math.max(x.level, eigen?.level || 0), bis: x.bis,
                       ...(eigen?.wann ? { wann: eigen.wann } : {}) };
        still.set(x.k, merk);
        if (eigen) eigen.bis = x.bis;
        else gedaechtnis.push({ ...merk, art: x.art, ereignis: x.ereignis, staerke: x.staerke });
      }
    } else if (!decken.some(alt => jetzt - (alt.wann || 0) <= WARN_RUHE)) {
      neu.push(x);
      const eigen = gedaechtnis.findIndex(alt => alt.k === x.k);
      if (eigen >= 0) gedaechtnis.splice(eigen, 1);
      gedaechtnis.push({ k: x.k, level: x.level, wann: jetzt, bis: x.bis,
                         art: x.art, ereignis: x.ereignis, staerke: x.staerke });
    }
  }
  return { neu, still: [...still.values()] };
}

/** Was ohne Meldung mitzuschreiben ist: verlängerte und schwächere Warnungen
    einer Lage, die schon gemeldet wurde. */
export function warnungenStill(daten, eintrag, hoehe = null) {
  const { neu, still } = warnungenSichten(daten, eintrag, hoehe);
  const offen = new Set(neu.map(x => x.art));
  /* Hängt etwas an einer noch nicht verschickten Meldung, wartet es auf sie:
     Sonst gälte nach der Nachtruhe als gemeldet, was nie ankam. */
  return still.filter(x => !offen.has(x.k.split('|')[0]));
}

/** Merkliste ergänzen: je Ereignis ein Eintrag, höchstens 40. */
export function warnungenMerken(liste, neue) {
  const gemischt = new Map((liste || [])
    .filter(x => x && typeof x === 'object').map(x => [x.k, x]));
  // Erst löschen, dann setzen: So steht das Jüngste hinten und fällt zuletzt heraus
  for (const x of neue) { gemischt.delete(x.k); gemischt.set(x.k, x); }
  return [...gemischt.values()].slice(-40);
}

/** Gibt es eine neue Warnung für diesen Ort? */
export function warnungMelden(daten, eintrag, hoehe = null) {
  const { neu: treffer, still } = warnungenSichten(daten, eintrag, hoehe);
  if (!treffer.length) return null;
  // Dringendes nach vorn, darunter bleibt das Stärkste zuerst
  const neu = treffer.map(x => x.w)
    .sort((a, b) => (stufeVon(b).dringend ? 1 : 0) - (stufeVon(a).dringend ? 1 : 0));

  const w = neu[0];
  const stufe = stufeVon(w);
  const bis = w.end ? new Date(w.end).toLocaleTimeString('de-DE',
    { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' }) : null;
  const weitere = neu.length > 1 ? ` Dazu ${neu.length - 1} weitere Warnung${neu.length > 2 ? 'en' : ''}.` : '';

  // Der Ereignisname des DWD steht in Großbuchstaben — das schreit in einer Meldung
  const ereignis = String(w.event || '').replace(/\b[A-ZÄÖÜ]{2,}\b/g,
    m => m.charAt(0) + m.slice(1).toLowerCase());

  return {
    art: 'warnung',
    dringend: stufe.dringend,
    titel: `${stufe.dringend ? '⚠️ ' : ''}${stufe.wort}: ${ereignis}`,
    text: `${w.regionName}${bis ? `, bis ${bis} Uhr` : ''}.${weitere} ` +
          `${String(w.description || '').slice(0, 150)}`.trim().slice(0, 180),
    kennungen: [...still, ...treffer.map(x => (
      { k: x.k, level: x.level, wann: Date.now(), bis: x.bis }))]
  };
}

/* Nachtruhe war einmal eine feste Regel des Worker: nachts keine Tropfen.
   Das war anmaßend — wer um zwei noch unterwegs ist, will es wissen, und wer
   schläft, stellt das Telefon leise. Jetzt ist es eine Einstellung im Gerät,
   die AUS ist, solange sie niemand einschaltet. Wer sie einschaltet, hat
   zwischen 23 und 6 Uhr Ruhe — bis auf amtliche Unwetterwarnungen; das steht
   so auch im Schalter. */
const NACHT_VON = 23, NACHT_BIS = 6;
function stundeIn(tz) {
  try {
    /* Auf Deutsch liefert Intl „00 Uhr" statt „00" — `+"00 Uhr"` ist NaN,
       und mit NaN wäre jeder Vergleich stillschweigend falsch. */
    const txt = new Intl.DateTimeFormat('de-DE',
      { hour: '2-digit', hour12: false, timeZone: tz || 'Europe/Berlin' }).format(new Date());
    const h = Number((txt.match(/\d+/) || [])[0]);
    return Number.isFinite(h) ? h : null;
  } catch { return null; }
}
export function nachtruheAktiv(eintrag) {
  if (!eintrag?.nachtruhe) return false;
  const h = stundeIn(eintrag.tz);
  return h != null && (h >= NACHT_VON || h < NACHT_BIS);
}

/* Ab diesem Hauch über der eigenen Zelle nieselt es wohl (mm/h) — derselbe
   Wert wie in der App. Er ändert nur den Text der Entwarnung, nie, ob
   überhaupt gemeldet wird. */
const NIESEL_RADAR = 0.06;

/** Aus der Lage und dem zuletzt Gemeldeten ableiten, ob etwas zu sagen ist. */

export function entscheide(lage, eintrag) {
  const alt = eintrag.gemeldet || {};

  /* Solange es regnet, ist die Vorhersage vom Ende die eine Zahl, die zählt —
     und sie verschiebt sich. Deshalb wird nachgemeldet, wenn sie sich um mehr
     als eine Viertelstunde bewegt hat, und sonst spätestens nach 45 Minuten
     mit dem dann gültigen Stand. Wer im Regen steht, will nicht dreimal
     dasselbe hören, aber auch nicht mit einer Zahl von vor zwei Stunden
     dastehen. */
  const NACHFASSEN_MS = 45 * 60000;
  const ENDE_TOLERANZ = 15 * 60000;

  // Fall 1: Es regnet gerade — melden, wann es aufhört
  if (lage.laeuft) {
    const minuten = Math.round((lage.laeuft.ende - Date.now()) / 60000);

    /* Beim Radar reicht der Blick nur eine halbe Stunde voraus. Regnet es
       am Ende noch, ist das Ende schlicht unbekannt — dann eine Restdauer
       zu nennen wäre erfunden. */
    if (lage.laeuft.offen) {
      /* Auch hier gilt: Tröpfeln ist keine Nachricht wert. Diese Lücke
         blieb bei der ersten Entschlackung offen — anhaltender Niesel über
         das Radarfenster hinaus hätte weiter gemeldet. */
      if (lage.laeuft.leicht) return null;
      const gleicheLage = alt.art === 'haelt' && Date.now() - (alt.wann || 0) < NACHFASSEN_MS;
      if (gleicheLage) return null;
      return {
        art: 'ende',
        titel: 'Es regnet',
        text: `Hält mindestens die nächste halbe Stunde an · ${lage.laeuft.rat}`,
        merker: { art: 'haelt', ende: lage.laeuft.ende, wann: Date.now(),
                  regnete: true, leicht: !!lage.laeuft.leicht }
      };
    }

    // Nur ansagen, wenn das Ende absehbar ist und nicht in zwei Minuten eintritt
    if (minuten < 10 || minuten > 180) return null;

    /* „Tropfen bis etwa 00:20 — noch 10 Minuten" ist keine Nachricht wert.
       Wer ein paar Tropfen abbekommt, merkt es selbst, und wann sie
       aufhören, ändert keine Entscheidung. */
    if (lage.laeuft.leicht) return null;

    const gleichesEnde = alt.art === 'ende'
      && Math.abs((alt.ende || 0) - lage.laeuft.ende) < ENDE_TOLERANZ;
    const frischGemeldet = Date.now() - (alt.wann || 0) < NACHFASSEN_MS;
    if (gleichesEnde && frischGemeldet) return null;

    /* Kurz halten: Der Sperrbildschirm des iPhones zeigt rund zwei Zeilen,
       alles Weitere wird abgeschnitten. Das Wichtigste gehört nach vorn. */
    const was = lage.laeuft.leicht ? 'Tropfen' : 'Regen';
    return {
      art: 'ende',
      titel: `${was} bis etwa ${lage.laeuft.endeUhr}`,
      text: `Noch ${minuten} Min.${lage.laeuft.leicht ? ' · nur ein paar Tropfen' : ''}${
        lage.naechste ? ` · ab ${lage.naechste.startUhr} wieder` : ''}`,
      merker: { art: 'ende', ende: lage.laeuft.ende, wann: Date.now(),
                regnete: true, leicht: !!lage.laeuft.leicht }
    };
  }

  /* Fall 1b: Es hat aufgehört. Beim letzten Durchgang lief noch Regen —
     dann gehört die Entwarnung dazu, sonst wartet man weiter im Trockenen
     auf ein Ende, das längst eingetreten ist. */
  /* Entwarnung nur, wenn vorher wirklich Regen gemeldet wurde. Nach ein
     paar Tropfen ist „es hat aufgehört" eine Meldung über nichts.

     „Trocken" steht hier nicht mehr. Am 28.12.2026 kam um 15:01 Uhr „Von oben
     kommt nichts mehr · Trocken", während das Radar am Ort noch 0,12 mm/h
     zeigte — es nieselte weiter. Nachgemessen (werkzeug/messung/
     niesel_verlauf.py, zwei Tage, 190 Stationen, 1 561 Fälle kurz nach einem
     Regen): Zeigt das Radar noch einen Hauch ab 0,06 mm/h, ist es draußen zu
     84 % nass; darunter immer noch zu 37 %. Gleicher Zeitpunkt, keine
     zusätzliche Meldung — nur der Text stimmt jetzt. */
  if (alt.regnete && !alt.leicht) {
    const niesel = (lage.radarJetzt ?? 0) >= NIESEL_RADAR;
    return {
      art: 'vorbei',
      titel: niesel ? 'Der Regen lässt nach' : 'Der Regen ist vorbei',
      text: (niesel ? 'Es nieselt noch leicht' : 'Höchstens noch ein paar Tropfen')
        + (lage.naechste && !lage.naechste.leicht      // „ein paar Tropfen · ab 17:00 ein paar Tropfen" sagt nichts
          ? ` · ab ${lage.naechste.startUhr} ${lage.naechste.staerke}` : ''),
      merker: { art: 'vorbei', wann: Date.now(), regnete: false }
    };
  }

  // Fall 2: Es ist trocken und Regen zieht auf
  if (!lage.naechste) return null;
  const p = lage.naechste;
  const minuten = Math.round((p.start - Date.now()) / 60000);

  /* Zwei Meldungen je Phase, nicht eine:
     1. Die Ankündigung, sobald der Beginn in Reichweite rückt (bis 150
        Minuten) — zum Planen.
     2. Die Erinnerung kurz vor dem Beginn (unter 25 Minuten) — zum
        Handeln: Fenster zu, Wäsche rein, jetzt losfahren oder nicht.

     Vorher gab es nur die erste. Eine Phase, die früh im Blick war, wurde
     angekündigt und dann nie wieder erwähnt — wer die Meldung um 14 Uhr
     las, stand um 17 Uhr trotzdem überrascht im Regen. Weiter als 150
     Minuten voraus wird geschwiegen: Dafür gibt es die Tagesübersicht. */
  if (minuten > 150) return null;

  const gleichePhase = alt.art === 'start' && Math.abs((alt.start || 0) - p.start) < START_TOLERANZ;
  if (gleichePhase) {
    const schonKurzfristig = (alt.vorlauf ?? 999) <= 40;
    const erinnerungFaellig = minuten <= 25 && !schonKurzfristig;
    if (!erinnerungFaellig) return null;
  }

  /* Großschreibung am Satzanfang: „Gleich ein paar Tropfen" liest sich
     richtig, „In 20 Min. Ein paar Tropfen" nicht. */
  const wort = minuten <= 20 ? p.staerke
             : p.staerke.charAt(0).toUpperCase() + p.staerke.slice(1);
  return {
    art: 'start',
    titel: minuten <= 20 ? `Gleich ${wort}` : `${wort} in ${minuten} Min.`,
    text: `${p.startUhr}–${p.endeUhr} · ${p.summe < 0.3
      ? 'kaum messbar' : `${p.summe.toFixed(1)} mm`} · ${p.rat}`,
    merker: { art: 'start', start: p.start, vorlauf: minuten, wann: Date.now(), regnete: false }
  };
}
