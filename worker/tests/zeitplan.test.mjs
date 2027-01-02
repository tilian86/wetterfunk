// Zeitplan (scheduled): Regenwache, Vorwärmen, Nachtlauf — mit nachgebauten
// Bindings, festen Netzantworten und festgehaltener Zeit. Festgehalten werden
// die Bindings danach und alle Netzaufrufe (bei Apple-Push samt Meldungstext).
// Neu schreiben nur bewusst mit SCHNAPPSCHUSS_NEU=1.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envNachbau, ctxNachbau, cacheNachbau, netzFest, netzLog, netzSonder, zustand, testSchluessel, ZEIT } from './hilfen.mjs';

mock.timers.enable({ apis: ['Date'], now: ZEIT });
netzFest();
cacheNachbau();
const worker = (await import('../worker.js')).default;
const schluessel = await testSchluessel();
const DATEI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'zeitplan-schnappschuss.json');

const web = (id) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: schluessel.p256dh, auth: schluessel.auth } });
const apns = (hex) => ({ endpoint: `apns:${hex}`, apns: hex, thema: 'de.florianthiel.wetterfunk', umgebung: 'development' });

const ABOS = () => ({
  'abo:a:tuebingen': { abo: web('tue'), lat: 48.52, lon: 9.06, ort: 'Tübingen', kreis: 'Kreis Tübingen', tz: 'Europe/Berlin' },
  'abo:b:berlin': { abo: apns('ab'.repeat(32)), lat: 52.52, lon: 13.4, ort: 'Berlin', tz: 'Europe/Berlin', arten: { regen: true, warnungen: false } },
  'abo:c:hamburg': { abo: web('ham'), lat: 53.55, lon: 10.0, ort: 'Hamburg', tz: 'Europe/Berlin', arten: { regen: true, warnungen: true } },
  'abo:d:nacht': { abo: web('nacht'), lat: 48.52, lon: 9.06, ort: 'Tübingen', tz: 'Pacific/Auckland', nachtruhe: true, arten: { regen: true } },
  'abo:e:kuerzlich': { abo: web('kurz'), lat: 48.51, lon: 9.05, ort: 'Rottenburg', tz: 'Europe/Berlin', arten: { regen: true }, zuletzt: ZEIT - 5 * 60000 },
  'abo:f:weg': { abo: web('weg'), lat: 48.49, lon: 9.2, ort: 'Reutlingen', tz: 'Europe/Berlin', arten: { regen: true } },
  'abo:g:himmel': { abo: web('himmel'), lat: 48.52, lon: 9.06, ort: 'Tübingen', tz: 'Europe/Berlin',
    arten: { regen: false, warnungen: false, aufgang: true, hoechststand: true, untergang: true, mondaufgang: true } },
  'abo:h:alt': { abo: web('alt'), lat: 52.5, lon: 13.3, ort: 'Berlin', tz: 'Europe/Berlin', arten: { regen: true },
    gemeldet: { art: 'ende', start: ZEIT - 3600e3, ende: ZEIT + 1500e3, wann: ZEIT - 30 * 60000 } },
});

const glatt = (e) => JSON.parse(JSON.stringify(e)
  .replaceAll(schluessel.VAPID_PUBLIC, 'TEST-VAPID-PUBLIC').replaceAll(schluessel.p256dh, 'TEST-P256DH'));

async function lauf(cron, zeit, env, sonder) {
  mock.timers.setTime(zeit);
  netzLog.length = 0;
  netzSonder.fn = sonder || null;
  const ctx = ctxNachbau();
  await worker.scheduled({ cron, scheduledTime: zeit }, env, ctx);
  await Promise.all(ctx.offen);
  netzSonder.fn = null;
  // Mehrere Aufgaben laufen nebeneinander — die Reihenfolge der Aufrufe ist kein Verhalten
  return glatt({ netz: [...netzLog].sort(), ...(await zustand(env)) });
}

const wegSonder = (u) => u.pathname.endsWith('/weg') ? new Response('', { status: 410 }) : undefined;

test('Zeitplan-Schnappschuss', async () => {
  const ergebnisse = {};
  const env = envNachbau({ schluessel, kv: { ...ABOS(), 'radar:aktiv': String(ZEIT - 30 * 60000) } });
  ergebnisse['Wache mittags'] = await lauf('*/5 * * * *', ZEIT, env, wegSonder);
  ergebnisse['Wache 25 Min später'] = await lauf('*/5 * * * *', ZEIT + 25 * 60000, env, wegSonder);

  const abends = Date.parse('2026-07-15T18:31:00Z');
  ergebnisse['Wache abends'] = await lauf('*/5 * * * *', abends, envNachbau({ schluessel, kv: ABOS() }));
  const morgens = Date.parse('2026-07-15T03:17:00Z');
  ergebnisse['Wache morgens'] = await lauf('*/5 * * * *', morgens, envNachbau({ schluessel, kv: ABOS() }));
  ergebnisse['Wache ohne Apple-Schlüssel'] = await lauf('*/5 * * * *', ZEIT,
    envNachbau({ kv: { 'abo:b:berlin': ABOS()['abo:b:berlin'] } }));
  ergebnisse['Wache ohne Abos'] = await lauf('*/5 * * * *', ZEIT, envNachbau({ schluessel }));
  ergebnisse['Wache Warnungen weg'] = await lauf('*/5 * * * *', ZEIT,
    envNachbau({ schluessel, kv: { 'abo:a:tuebingen': ABOS()['abo:a:tuebingen'] } }),
    (u) => u.hostname === 'www.dwd.de' ? new Response('nix', { status: 500 }) : undefined);

  const nachts = Date.parse('2026-07-15T03:20:00Z');
  const alt = new Date(nachts - 4 * 86400e3).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const neu = new Date(nachts - 3600e3).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  ergebnisse['Nachtlauf'] = await lauf('20 3 * * *', nachts, envNachbau({ schluessel,
    kv: { ...ABOS(), 'index:abos': ['abo:a:tuebingen'] },
    r2: { ['bild/' + alt]: 'ALT', ['fc/' + alt]: 'ALT', ['bild/' + neu]: 'NEU', 'bild/kaputt': 'X' } }));
  ergebnisse['Nachzügler 04:00'] = await lauf('*/5 * * * *', Date.parse('2026-07-15T04:01:00Z'),
    envNachbau({ schluessel, kv: { 'index:abos': ['abo:x'] } }));
  ergebnisse['Abgleich 12:31'] = await lauf('*/5 * * * *', Date.parse('2026-07-15T12:31:00Z'),
    envNachbau({ schluessel, kv: { 'index:abos': ['abo:x'], 'abo:y': { lat: 1 } } }));

  const vorhanden = fs.existsSync(DATEI) ? JSON.parse(fs.readFileSync(DATEI, 'utf8')) : null;
  if (process.env.SCHNAPPSCHUSS_NEU === '1' || !vorhanden) {
    fs.writeFileSync(DATEI, JSON.stringify(ergebnisse, null, 1) + '\n');
    return;
  }
  for (const k of Object.keys({ ...vorhanden, ...ergebnisse })) {
    assert.deepEqual(ergebnisse[k], vorhanden[k], 'Abweichung bei: ' + k);
  }
});

/* Laufende Warnungen über mehrere Durchgänge: Gezählt werden die Meldungen an
   das Gerät, die Höhenabfragen und die Schreibvorgänge am Abo. */
test('Wache: laufende Warnung einmal, Höhenlage still, Höhe nur einmal geholt', async () => {
  const warnung = (mehr) => ({ regionName: 'Kreis Tübingen', headline: 'Amtliche WARNUNG vor GLÄTTE', event: 'GLÄTTE',
    type: 6, level: 2, start: ZEIT - 3600e3, end: ZEIT + 5 * 3600e3, description: 'Es wird glatt.', ...mehr });
  const env = envNachbau({ schluessel, kv: { 'abo:a:tuebingen': { ...ABOS()['abo:a:tuebingen'], arten: { regen: false, warnungen: true } } } });
  let schreiben = 0;
  const put = env.WF_PUSH.put.bind(env.WF_PUSH);
  env.WF_PUSH.put = (k, ...r) => { if (k.startsWith('abo:')) schreiben++; return put(k, ...r); };
  const gezaehlt = async (min, liste, hoehe = 368) => {
    schreiben = 0;
    const r = await lauf('*/5 * * * *', ZEIT + min * 60000, env, (u) => {
      if (u.hostname === 'www.dwd.de') return new Response('warnWetter.loadWarnings(' + JSON.stringify({ warnings: { a: liste }, vorabInformation: {} }) + ');');
      if (u.pathname === '/v1/elevation') return hoehe === null ? new Response('', { status: 500 }) : Response.json({ elevation: [hoehe] });
    });
    return [r.netz.filter(x => x.startsWith('POST') && x.includes('/tue')).length,
            r.netz.filter(x => x.includes('/v1/elevation')).length, schreiben];
  };
  const hoch = warnung({ event: 'SCHNEEVERWEHUNG', type: 3, level: 3, altitudeStart: 800 });

  assert.deepEqual(await gezaehlt(0, [warnung()]), [1, 0, 1], 'neue Warnung');
  assert.deepEqual(await gezaehlt(5, [warnung()]), [0, 0, 0], 'läuft weiter');
  assert.deepEqual(await gezaehlt(200, [warnung()]), [0, 0, 0], 'nach gut drei Stunden immer noch still');
  assert.deepEqual(await gezaehlt(205, [warnung({ end: ZEIT + 9 * 3600e3 })]), [0, 0, 1], 'verlängert: nur mitschreiben');
  assert.deepEqual(await gezaehlt(210, [warnung({ end: ZEIT + 9 * 3600e3 }), hoch]), [0, 1, 1], 'Höhenlage: Ortshöhe holen und merken');
  assert.deepEqual(await gezaehlt(215, [warnung({ end: ZEIT + 9 * 3600e3 }), hoch]), [0, 0, 0], 'Ortshöhe bekannt');
  assert.deepEqual(await gezaehlt(220, [warnung({ end: ZEIT + 9 * 3600e3, level: 3 }), hoch]), [1, 0, 1], 'schlimmer: melden');
});
