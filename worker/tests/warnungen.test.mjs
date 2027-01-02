// Amtliche Warnungen: Wann wird gemeldet, wann bleibt es still?
// Vorbild der ersten Fälle ist die Sturmnacht vom 1. auf den 2. Januar 2027.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { warnungBrauchtHoehe, warnungenMerken, warnungenStill, warnungMelden } from '../meldungen.js';

const H = 36e5, T0 = Date.parse('2027-01-01T15:00:00Z');
mock.timers.enable({ apis: ['Date'], now: T0 });

const warn = (type, level, event, von, bis, mehr = {}) => ({
  regionName: 'Kreis Tübingen', type, level, event, description: `Text ${event}`,
  headline: `Amtliche ${level >= 4 ? 'UNWETTERWARNUNG' : 'WARNUNG'} vor ${event}`,
  start: T0 + von * H, end: bis === null ? null : T0 + bis * H, ...mehr });
const daten = (...w) => ({ warnings: { a: w }, vorabInformation: {} });

/** Spielt die Wache im Fünf-Minuten-Takt nach; `lage(h)` liefert die Warnungen. */
function nacht(von, bis, lage, hoehe = null, eintrag = { ort: 'Tübingen', kreis: 'Kreis Tübingen' }) {
  const raus = []; let nachtraege = 0;
  for (let i = Math.round(von * 12); i <= Math.round(bis * 12); i++) {
    const h = i / 12;
    mock.timers.setTime(T0 + i * 300000);
    const d = daten(...lage(h));
    const m = warnungMelden(d, eintrag, hoehe);
    const still = warnungenStill(d, eintrag, hoehe);
    if (still.length) { eintrag.warnGemeldet = warnungenMerken(eintrag.warnGemeldet, still); nachtraege++; }
    if (m) {
      raus.push(`${Math.round(h * 10) / 10} ${m.titel.replace(/^⚠️ /, '')}`);
      eintrag.warnGemeldet = warnungenMerken(eintrag.warnGemeldet, m.kennungen);
    }
  }
  return { raus, nachtraege, eintrag };
}

test('eine laufende Warnung kommt nur einmal', () => {
  const r = nacht(0, 19, () => [warn(6, 2, 'GLÄTTE', -1, 19)]);
  assert.deepEqual(r.raus, ['0 Warnung: Glätte']);
  assert.equal(r.nachtraege, 0);
});

test('auch nicht, wenn der DWD Beginn und Ende laufend neu setzt', () => {
  const r = nacht(0, 30, h => [warn(6, 2, 'GLÄTTE', Math.floor(h), Math.floor(h) + 3)]);
  assert.deepEqual(r.raus, ['0 Warnung: Glätte']);
  assert.ok(r.nachtraege <= 31, `zu viele Schreibvorgänge: ${r.nachtraege}`);
});

test('ohne Endzeit ebenfalls nur einmal, mit wenigen Nachträgen', () => {
  const r = nacht(0, 24, () => [warn(4, 2, 'NEBEL', -1, null)]);
  assert.deepEqual(r.raus, ['0 Warnung: Nebel']);
  assert.ok(r.nachtraege <= 42, `zu viele Schreibvorgänge: ${r.nachtraege}`);
});

test('Sturm: jede Verschärfung meldet, das Nachlassen bleibt still', () => {
  const r = nacht(0, 16, h =>
    h < 3 ? [warn(1, 2, 'WINDBÖEN', 0, 15)]
    : h < 5 ? [warn(1, 2, 'WINDBÖEN', 0, 15), warn(1, 3, 'STURMBÖEN', 3, 12)]
    : h < 6 ? [warn(1, 3, 'SCHWERE STURMBÖEN', 5, 12)]
    : h < 9 ? [warn(1, 4, 'ORKANARTIGE BÖEN', 6, 9), warn(1, 3, 'STURMBÖEN', 3, 14)]
    : h < 14 ? [warn(1, 3, 'STURMBÖEN', 9, 14)] : [warn(1, 2, 'WINDBÖEN', 14, 16)]);
  assert.deepEqual(r.raus, ['0 Warnung: Windböen', '3 Warnung: Sturmböen',
    '5 Warnung: Schwere Sturmböen', '6 Unwetterwarnung: Orkanartige Böen']);
});

test('nimmt der Sturm nach ruhigen Stunden wieder zu, wird erneut gewarnt', () => {
  const r = nacht(0, 20, h => h < 3 ? [warn(1, 4, 'ORKANARTIGE BÖEN', 0, 3)]
    : h < 12 ? [warn(1, 2, 'WINDBÖEN', 3, 20)] : [warn(1, 4, 'ORKANARTIGE BÖEN', 12, 15)]);
  assert.deepEqual(r.raus, ['0 Unwetterwarnung: Orkanartige Böen', '12 Unwetterwarnung: Orkanartige Böen']);
});

test('eine andere Gefahr meldet sich trotz laufender Warnung', () => {
  const r = nacht(0, 8, h => [warn(1, 4, 'ORKANARTIGE BÖEN', 0, 9),
    ...(h >= 2 ? [warn(6, 2, 'GLÄTTE', 2, 9)] : []),
    ...(h >= 4 ? [warn(3, 3, 'SCHNEEFALL', 4, 9)] : []),
    ...(h >= 6 ? [warn(3, 3, 'SCHNEEVERWEHUNG', 6, 9)] : [])]);
  assert.deepEqual(r.raus, ['0 Unwetterwarnung: Orkanartige Böen', '2 Warnung: Glätte',
    '4 Warnung: Schneefall', '6 Warnung: Schneeverwehung']);
});

test('Gewitter: fünf Aktualisierungen in einer Stunde, eine Meldung', () => {
  const art = ['STARKES GEWITTER', 'STARKES GEWITTER mit STURMBÖEN', 'STARKES GEWITTER mit STARKREGEN'];
  const r = nacht(0, 1, h => [warn(0, 3, art[Math.round(h * 12) % 3], h, h + 0.75)]);
  assert.equal(r.raus.length, 1);
});

test('das nächste Gewitter Stunden später ist ein neues', () => {
  const r = nacht(0, 8, h => h < 1 ? [warn(0, 3, 'STARKES GEWITTER', 0, 1)]
    : h >= 5 && h < 6 ? [warn(0, 3, 'STARKES GEWITTER', 5, 6)] : []);
  assert.deepEqual(r.raus.map(x => x.split(' ')[0]), ['0', '5']);
});

test('Frost in zwei Nächten meldet zweimal', () => {
  const r = nacht(0, 40, h => h >= 3 && h < 16 ? [warn(5, 2, 'FROST', 5, 16)]
    : h >= 27 ? [warn(5, 2, 'FROST', 29, 40)] : []);
  assert.deepEqual(r.raus.map(x => x.split(' ')[0]), ['3', '27']);
});

test('eine Vorabinformation geht nicht hinter einer laufenden Warnung verloren', () => {
  const vorab = warn(1, 1, 'ORKANBÖEN', 10, 20, { headline: 'VORABINFORMATION UNWETTER vor ORKANBÖEN' });
  const r = nacht(0, 11, h => [warn(1, 2, 'WINDBÖEN', 0, 9), ...(h >= 2 && h < 9 ? [vorab] : []),
    ...(h >= 9 ? [warn(1, 4, 'ORKANBÖEN', 10, 20)] : [])]);
  assert.deepEqual(r.raus.map(x => x.split(' ')[0]), ['0', '2', '9']);
});

test('Warnungen nur für Höhenlagen: unten still, oben und bei unbekannter Höhe nicht', () => {
  const hoch = () => [warn(3, 3, 'SCHNEEVERWEHUNG', 0, 5, { altitudeStart: 800 })];
  assert.deepEqual(nacht(0, 5, hoch, 330).raus, []);
  assert.equal(nacht(0, 5, hoch, 760).raus.length, 1);
  assert.equal(nacht(0, 5, hoch, null).raus.length, 1);
  const e = { ort: 'Tübingen', kreis: 'Kreis Tübingen' };
  assert.equal(warnungBrauchtHoehe(daten(...hoch()), e), true);
  assert.equal(warnungBrauchtHoehe(daten(warn(6, 2, 'GLÄTTE', 0, 5)), e), false);
  // Fährt man während der Warnung hinauf, kommt sie
  const r = nacht(0, 1, hoch, 330);
  assert.equal(nacht(1.1, 2, hoch, 800, r.eintrag).raus.length, 1);
});

test('alte Merkliste ohne Ende: keine Zusatzmeldung bei laufender Warnung', () => {
  const r = nacht(0, 10, () => [warn(6, 2, 'GLÄTTE', -10, 10)], null,
    { ort: 'Tübingen', kreis: 'Kreis Tübingen', warnGemeldet: [{ k: '6|glätte', level: 2, wann: T0 - 2 * H }] });
  assert.deepEqual(r.raus, []);
  assert.equal(r.nachtraege, 1);
});

test('hält die Nachtruhe eine Meldung zurück, kommt sie am Morgen noch', () => {
  // Nur mitschreiben, nicht senden — so wie es die Wache in der Nachtruhe tut
  const e = { ort: 'Tübingen', kreis: 'Kreis Tübingen' };
  const lage = daten(warn(1, 3, 'STURMBÖEN', 0, 9), warn(1, 2, 'WINDBÖEN', 0, 12));
  mock.timers.setTime(T0);
  assert.deepEqual(warnungenStill(lage, e), []);
  mock.timers.setTime(T0 + 8 * H);
  assert.match(warnungMelden(lage, e).titel, /Sturmböen/);
});
