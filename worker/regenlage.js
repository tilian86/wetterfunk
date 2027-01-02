/* Wetterfunk-Worker — Regenlage aus der Vorhersage (Open-Meteo,
   15-Minuten-Werte): läuft gerade Regen, wann kommt der nächste?
   Aus worker.js hierher verschoben; Schwellen unverändert. */

/* Die Regenlage der nächsten Stunden in einzelne Phasen zerlegt: wann jede
   beginnt, wann sie endet, wie stark und wie viel. Grundlage sind die
   Viertelstundenwerte — feiner geht es bei Open-Meteo nicht. */
/** Höhe des Ortes in Metern; null, wenn der Dienst nicht antwortet. */
export async function ortsHoehe(lat, lon) {
  try {
    const res = await fetch(
      `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`,
      { cf: { cacheTtl: 30 * 86400, cacheEverything: true } });
    if (!res.ok) return null;
    const m = (await res.json())?.elevation?.[0];
    return typeof m === 'number' && Number.isFinite(m) ? Math.round(m) : null;
  } catch (e) {
    console.log('Ortshöhe:', e.message);
    return null;
  }
}

export async function regenLage(lat, lon) {
  const p = new URLSearchParams({
    latitude: String(lat), longitude: String(lon), timezone: 'auto',
    minutely_15: 'precipitation', hourly: 'precipitation_probability',
    forecast_days: '2'
  });
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${p}`);
  if (!res.ok) return null;
  const d = await res.json();

  const zeiten = d.minutely_15?.time || [];
  const werte = d.minutely_15?.precipitation || [];
  const jetzt = Date.now();

  /* Open-Meteo liefert Ortszeit ohne Zeitzonenkürzel ("2026-07-28T05:15").
     Der Worker läuft in UTC — ohne Umrechnung läge alles um den Zeitversatz
     daneben. Deshalb als UTC lesen und den Versatz abziehen. */
  const versatz = (d.utc_offset_seconds ?? 0) * 1000;
  const alsZeit = (t) => Date.parse(t + 'Z') - versatz;
  const uhr = (i) => zeiten[i].slice(11, 16);          // steht schon in Ortszeit da

  /* Regenrisiko der nächsten zwei Stunden — die Bremse für den Radarabruf.
     Sieht das Modell überhaupt keine Möglichkeit von Regen, braucht auch
     das Radar nicht befragt zu werden. */
  const hZeiten = d.hourly?.time || [];
  const hProb = d.hourly?.precipitation_probability || [];
  let risiko = 0;
  for (let k = 0; k < hZeiten.length; k++) {
    const t = Date.parse(hZeiten[k] + 'Z') - (d.utc_offset_seconds ?? 0) * 1000;
    if (t + 36e5 > jetzt && t < jetzt + 2 * 36e5) risiko = Math.max(risiko, hProb[k] ?? 0);
  }

  const ab = zeiten.findIndex(t => alsZeit(t) + 9e5 > jetzt);
  if (ab < 0) return null;
  const horizont = Math.min(zeiten.length, ab + 24);   // sechs Stunden voraus

  /* Empfindlich wie ein Regenalarm: Sobald von oben etwas kommt, wird es
     gemeldet. Die Schwelle liegt deshalb an der Nachweisgrenze der Modelle.

     Der Fehler in der Nacht zum 1. August war nicht die Empfindlichkeit,
     sondern die Wortwahl: Bei 0,1 mm hieß es „Regen hört gegen 05:00 auf" —
     das klingt nach Schütten, draußen waren es ein paar Tropfen. Gemeldet
     wird jetzt alles, aber mit dem Wort, das zur Menge passt. Wer „ein paar
     Tropfen" liest, weiß, dass die Jacke reicht; wer „Regen" liest, nimmt
     den Schirm. */
  const NASS = 0.05;               // je Viertelstunde = 0,2 mm/h, Nachweisgrenze
  const MELDE_SUMME = 0.05;        // ein einzelner nasser Abschnitt genügt
  /* Eine einzelne trockene Viertelstunde zwischen zwei nassen trennt keine
     Phasen. Das Modell liefert auf 0,1 mm gerundet — bei Dauerregen steht
     deshalb immer wieder eine „0,00" in der Reihe, und jede davon zerlegte
     den Regen in zwei: Am 17.11.2026 wurden aus einem Regen von 4 bis
     12:30 Uhr fünf Phasen, mit „Regen bis etwa 04:45" (er lief weiter) und
     neuen Ankündigungen mittendrin.
     Nachgemessen an 69 Tagen gegen den Regenmesser Rottenburg-Kiebingen
     (werkzeug/messung/regen_phasen.py): In 7 von 12 solcher Lücken (58 %)
     fiel am Messer Regen — fern von Modellregen sind es 0,8 %. Bei 30
     Minuten waren es noch 3 von 9; deshalb bleibt es bei EINER
     Viertelstunde. Echte Pausen ab einer halben Stunde trennen weiter,
     jede Phase wird wie bisher einzeln gemeldet (79 → 67 Phasen). */
  const nass = (k) => (werte[k] ?? 0) >= NASS
    || (k > 0 && k + 1 < zeiten.length
        && (werte[k - 1] ?? 0) >= NASS && (werte[k + 1] ?? 0) >= NASS);
  const phasen = [];
  let i = ab;
  while (i < horizont) {
    if (!nass(i)) { i++; continue; }
    let j = i, summe = 0, spitze = 0;
    while (j < zeiten.length && nass(j)) {
      summe += werte[j] ?? 0; spitze = Math.max(spitze, werte[j] ?? 0); j++;
    }
    phasen.push({
      start: alsZeit(zeiten[i]),
      ende: j < zeiten.length ? alsZeit(zeiten[j]) : alsZeit(zeiten[j - 1]) + 9e5,
      startUhr: uhr(i),
      endeUhr: uhr(Math.min(j, zeiten.length - 1)),
      summe, spitze,
      /* Vier Stufen statt drei, und die unterste heißt nicht „Regen".
         Bezug ist die Spitze je Viertelstunde: 0,15 entspricht 0,6 mm/h. */
      staerke: spitze >= 2.5 ? 'kräftiger Regen'
             : spitze >= 0.8 ? 'Regen'
             : spitze >= 0.15 ? 'leichter Regen'
             : 'ein paar Tropfen',
      /* Was das im Alltag heißt — dieselben Stufen wie in der App. Eine
         Meldung ohne Handlungshinweis zwingt zum Nachschauen. */
      rat: spitze >= 2.5 ? 'ohne Schirm sofort nass'
         : spitze >= 0.8 ? 'Schirm mitnehmen'
         : spitze >= 0.15 ? 'kleiner Schirm genügt'
         : 'Kapuze reicht',
      leicht: spitze < 0.15
    });
    i = j + 1;
  }
  /* Phasen, die insgesamt zu wenig bringen, werden verworfen — sie stehen
     in der App weiterhin als „ein paar Tropfen", lösen aber nichts aus. */
  const echte = phasen.filter(p => p.summe >= MELDE_SUMME);
  if (!echte.length) return { laeuft: null, naechste: null, risiko };
  phasen.length = 0;
  phasen.push(...echte);
  if (!phasen.length) return { laeuft: null, naechste: null, risiko };

  // Regnet es jetzt schon, ist die erste Phase die laufende
  const esRegnet = nass(ab) && phasen[0].start <= jetzt + 9e5;
  const laeuft = esRegnet ? phasen[0] : null;
  const rest = esRegnet ? phasen.slice(1) : phasen;
  const naechste = rest[0] || null;

  // Nur ankündigen, was in den nächsten zwei Stunden anfängt
  if (naechste && naechste.start - jetzt > 2 * 36e5 && !laeuft) return { laeuft: null, naechste: null, risiko };

  if (naechste && rest[1]) naechste.danachPause = rest[1].startUhr;
  return { laeuft, naechste, risiko };
}
