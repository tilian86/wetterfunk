// Reine Funktionen des Workers — gleich, in welcher Datei sie gerade liegen
// (holen() sucht sie). Feste Erwartungen, wo sie von Hand nachprüfbar sind,
// dazu ein Schnappschuss (funktionen-schnappschuss.json) über viele Eingaben.
// Neu schreiben nur bewusst mit SCHNAPPSCHUSS_NEU=1.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { holen, netzFest, netzLog, DWD_WARNUNGEN, ZEIT } from './hilfen.mjs';

mock.timers.enable({ apis: ['Date'], now: ZEIT });
netzFest();
const DATEI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'funktionen-schnappschuss.json');
const schnapp = {};

test('Schwellen und Grenzen sind unverändert', async () => {
  assert.equal(await holen('RADAR_AB_RISIKO'), 10);
  assert.equal(await holen('RADAR_PRO_LAUF'), 2);
  assert.equal(await holen('RADAR_NASS'), 0.2);
  assert.equal(await holen('RADAR_NAHE'), 0.5);
  assert.equal(await holen('START_TOLERANZ'), 25 * 60000);
  assert.equal(await holen('MIN_ABSTAND'), 20 * 60000);
  assert.equal(await holen('VORLAUF_MIN'), 5);
  assert.equal(await holen('VORLAUF_MAX'), 22);
  assert.equal(await holen('NACHT_VON'), 23);
  assert.equal(await holen('ABO_INDEX'), 'index:abos');
  assert.equal(await holen('DE_BBOX'), '612257,5942074,1725452,7459517');
  assert.deepEqual(await holen('APNS_THEMEN'), ['de.florianthiel.wetterfunk']);
  assert.deepEqual(await holen('ALLOWED_ORIGINS'), ['https://tilian86.github.io', 'http://localhost:8099']);
  assert.deepEqual(await holen('ALLOWED_FEED_HOSTS'),
    ['www.swr.de', 'www.tagesschau.de', 'www.deutschlandfunk.de', 'newsfeed.zeit.de', 'rss.sueddeutsche.de']);
});

test('radarStufe', async () => {
  const radarStufe = await holen('radarStufe');
  assert.equal(radarStufe(10).staerke, 'kräftiger Regen');
  assert.equal(radarStufe(9.99).staerke, 'Regen');
  assert.equal(radarStufe(3.2).staerke, 'Regen');
  assert.equal(radarStufe(0.6).staerke, 'leichter Regen');
  assert.equal(radarStufe(0.59).leicht, true);
  schnapp.radarStufe = [0, 0.2, 0.6, 1, 3.2, 5, 10, 50].map(radarStufe);
});

test('imRadargebiet, istPushDienst, gleich, aboSchluessel, glatt, stufeVon', async () => {
  const imRadargebiet = await holen('imRadargebiet');
  assert.equal(imRadargebiet(48.5, 9), true);
  assert.equal(imRadargebiet(46.5, 9), false);
  assert.equal(imRadargebiet(50, 16.5), false);
  const istPushDienst = await holen('istPushDienst');
  assert.equal(istPushDienst('https://fcm.googleapis.com/x'), true);
  assert.equal(istPushDienst('https://web.push.apple.com/x'), true);
  assert.equal(istPushDienst('https://googleapis.com.boese.test/x'), false);
  assert.equal(istPushDienst('kaputt'), false);
  const gleich = await holen('gleich');
  assert.equal(gleich('abc', 'abc'), true);
  assert.equal(gleich('abc', 'abd'), false);
  assert.equal(gleich('', undefined), true);
  const aboSchluessel = await holen('aboSchluessel');
  schnapp.aboSchluessel = ['https://fcm.googleapis.com/fcm/send/abc:def', 'apns:' + 'ab'.repeat(32), 'x'].map(aboSchluessel);
  const glatt = await holen('glatt');
  assert.equal(glatt('Kreis und Stadt Tübingen'), 'tubingen');
  schnapp.glatt = ['Landkreis Reutlingen', 'Stadt Weißenburg', 'Die Ößtal-Gemeinde', '', null].map(glatt);
  const stufeVon = await holen('stufeVon');
  schnapp.stufeVon = [{ headline: 'Amtliche EXTREME Unwetter' }, { headline: 'UNWETTERWARNUNG' }, { headline: 'VORABINFORMATION' },
    { level: 4 }, { level: 50 }, { level: 2 }].map(stufeVon);
});

test('cors, json, hashText, withTimeout', async () => {
  const cors = await holen('cors');
  schnapp.cors = [cors('http://localhost:8099'), cors('https://fremd.test'), cors('')];
  const json = await holen('json');
  const r = json({ a: 1 }, 418, 'https://tilian86.github.io', 'public, max-age=5');
  schnapp.json = { status: r.status, kopf: [...r.headers], text: await r.text() };
  const hashText = await holen('hashText');
  schnapp.hashText = await hashText('eve|1|Hallo');
  const withTimeout = await holen('withTimeout');
  assert.equal(await withTimeout(Promise.resolve(5), 10), 5);
  await assert.rejects(withTimeout(new Promise(() => {}), 5), /timeout/);
});

test('Nachtruhe', async () => {
  const nachtruheAktiv = await holen('nachtruheAktiv');
  const stundeIn = await holen('stundeIn');
  assert.equal(stundeIn('Europe/Berlin'), 14);
  assert.equal(stundeIn('Pacific/Auckland'), 0);
  assert.equal(stundeIn('Kaputt/Zone'), null);
  assert.equal(nachtruheAktiv({ nachtruhe: false, tz: 'Pacific/Auckland' }), false);
  assert.equal(nachtruheAktiv({ nachtruhe: true, tz: 'Pacific/Auckland' }), true);
  assert.equal(nachtruheAktiv({ nachtruhe: true, tz: 'Europe/Berlin' }), false);
});

test('warnungMelden', async () => {
  const warnungMelden = await holen('warnungMelden');
  schnapp.warnungMelden = [
    warnungMelden(DWD_WARNUNGEN, { ort: 'Tübingen', kreis: 'Kreis Tübingen' }),
    warnungMelden(DWD_WARNUNGEN, { ort: 'Berlin' }),
    warnungMelden(DWD_WARNUNGEN, { ort: '' }),
    warnungMelden(DWD_WARNUNGEN, { ort: 'Tübingen', warnGemeldet: [{ k: '1|heftiger starkregen', level: 3, wann: ZEIT - 3600e3 }] }),
    warnungMelden(DWD_WARNUNGEN, { ort: 'Tübingen', warnGemeldet: [{ k: '1|heftiger starkregen', level: 2, wann: ZEIT - 3600e3 }] }),
    warnungMelden(DWD_WARNUNGEN, { ort: 'Tübingen', warnGemeldet: [{ k: '1|heftiger starkregen', level: 3, wann: ZEIT - 4 * 3600e3 }] }),
  ];
});

test('himmelMelden über einen Tag', async () => {
  const himmelMelden = await holen('himmelMelden');
  const eintrag = { lat: 48.52, lon: 9.06, ort: 'Tübingen', tz: 'Europe/Berlin',
    arten: { aufgang: true, hoechststand: true, untergang: true, mondaufgang: true } };
  const tag = Date.parse('2026-07-15T00:00:00Z');
  const treffer = [];
  for (let t = tag; t < tag + 86400e3; t += 5 * 60000) {
    mock.timers.setTime(t);
    const m = himmelMelden(eintrag);
    if (m) treffer.push([new Date(t).toISOString(), m]);
  }
  mock.timers.setTime(ZEIT);
  assert.equal(himmelMelden({ ...eintrag, arten: { regen: true } }), null);
  schnapp.himmelMelden = treffer;
});

test('entscheide', async () => {
  const entscheide = await holen('entscheide');
  const p = (startMin, endeMin, extra = {}) => ({ start: ZEIT + startMin * 60000, ende: ZEIT + endeMin * 60000,
    startUhr: 'S' + startMin, endeUhr: 'E' + endeMin, summe: 1.2, spitze: 0.4, staerke: 'Regen', rat: 'Schirm mitnehmen', leicht: false, ...extra });
  const lagen = [
    { laeuft: null, naechste: null },
    { laeuft: null, naechste: p(20, 80) },
    { laeuft: null, naechste: p(20, 80, { leicht: true, summe: 0.1, staerke: 'ein paar Tropfen' }) },
    { laeuft: p(-30, 40), naechste: null },
    { laeuft: p(-30, 40, { offen: true }), naechste: null },
    { laeuft: p(-30, 1), naechste: p(60, 90) },
    { laeuft: p(-30, 40, { leicht: true }), naechste: p(60, 90, { danachPause: 'S120' }) },
  ];
  const gemeldet = [
    {},
    { gemeldet: { art: 'start', start: ZEIT + 20 * 60000, wann: ZEIT - 10 * 60000 } },
    { gemeldet: { art: 'start', start: ZEIT + 60 * 60000, wann: ZEIT - 10 * 60000 } },
    { gemeldet: { art: 'ende', start: ZEIT - 30 * 60000, ende: ZEIT + 40 * 60000, wann: ZEIT - 10 * 60000 } },
    { gemeldet: { art: 'ende', start: ZEIT - 30 * 60000, ende: ZEIT + 10 * 60000, wann: ZEIT - 60 * 60000 } },
    { gemeldet: { art: 'haelt', start: ZEIT - 30 * 60000, wann: ZEIT - 50 * 60000, regnete: true } },
    { gemeldet: { regnete: true, leicht: false, start: ZEIT - 90 * 60000 } },
  ];
  schnapp.entscheide = [];
  for (const l of lagen) for (const g of gemeldet) {
    schnapp.entscheide.push(entscheide(structuredClone(l), structuredClone(g)));
  }

  /* 28.12.2026: „Von oben kommt nichts mehr · Trocken" ging hinaus, während es
     laut Radar weiter nieselte. Der Hauch ändert den Text — und nur den. */
  const vorbei = (radarJetzt, extra = {}) => entscheide({ laeuft: null, naechste: null, radarJetzt, ...extra },
    { gemeldet: { regnete: true, leicht: false } });
  assert.equal(vorbei(0.12).titel, 'Der Regen lässt nach');
  assert.equal(vorbei(0.12, { naechste: p(60, 90) }).text, 'Es nieselt noch leicht · ab S60 Regen');
  assert.equal(vorbei(0.05).text, 'Höchstens noch ein paar Tropfen');
  assert.equal(vorbei(undefined).titel, 'Der Regen ist vorbei');
  for (const r of [undefined, 0, 0.05, 0.12]) {
    assert.ok(!/trocken/i.test(JSON.stringify(vorbei(r))), 'verspricht nie „trocken"');
    assert.equal(vorbei(r).merker.regnete, false);
    // Ohne vorher gemeldeten Regen bleibt es still, auch wenn es nieselt
    assert.equal(entscheide({ laeuft: null, naechste: null, radarJetzt: r }, {}), null);
  }
});

test('regenLage und radarLage mit festen Netzantworten', async () => {
  const regenLage = await holen('regenLage');
  schnapp.regenLage = [];
  for (const [lat, lon] of [[48.52, 9.06], [52.52, 13.4], [53.55, 10], [60, 10]]) schnapp.regenLage.push(await regenLage(lat, lon));
  const radarLage = await holen('radarLage');
  netzLog.length = 0;
  schnapp.radarLage = [];
  for (const [lat, lon] of [[52.52, 13.4], [53.55, 10], [48.52, 9.06]]) schnapp.radarLage.push(await radarLage(lat, lon, 'Europe/Berlin'));
  schnapp.radarLageNetz = netzLog.length;
  const radarVorposten = await holen('radarVorposten');
  schnapp.radarVorposten = [await radarVorposten(52.52, 13.4), await radarVorposten(53.55, 10), await radarVorposten(53.55, 10, false), await radarVorposten(48.5, 9)];
});

test('Schnappschuss der Funktionen', () => {
  const vorhanden = fs.existsSync(DATEI) ? JSON.parse(fs.readFileSync(DATEI, 'utf8')) : null;
  const jetzt = JSON.parse(JSON.stringify(schnapp));
  if (process.env.SCHNAPPSCHUSS_NEU === '1' || !vorhanden) {
    fs.writeFileSync(DATEI, JSON.stringify(jetzt, null, 1) + '\n');
    return;
  }
  for (const k of Object.keys({ ...vorhanden, ...jetzt })) assert.deepEqual(jetzt[k], vorhanden[k], 'Abweichung bei: ' + k);
});
