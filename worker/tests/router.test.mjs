// Router: Anfrage rein, Antwort + Bindings + Netzaufrufe festhalten — mit
// nachgebauten KV/R2/Cache, festen Netzantworten (kein echter Dienst, keine KI)
// und festgehaltener Zeit. Der Schnappschuss (router-schnappschuss.json) hält
// fest, was jede Route heute antwortet; neu schreiben nur bewusst mit
// SCHNAPPSCHUSS_NEU=1.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envNachbau, ctxNachbau, cacheNachbau, netzFest, netzLog, netzSonder, zustand, testSchluessel, TEST_GEHEIM, ZEIT } from './hilfen.mjs';

mock.timers.enable({ apis: ['Date'], now: ZEIT });
netzFest();
const worker = (await import('../worker.js')).default;
const schluessel = await testSchluessel();

const O = 'https://tilian86.github.io';
const DATEI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'router-schnappschuss.json');

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '.000Z');
const takt = Math.floor(ZEIT / 300000) * 300000;

async function anfrage(pfad, { methode = 'GET', herkunft = O, body, kopf = {}, env, cache, sonder } = {}) {
  env = env || envNachbau({ schluessel });
  if (!cache) cacheNachbau();
  netzLog.length = 0;
  netzSonder.fn = sonder || null;
  const headers = { 'cf-connecting-ip': '203.0.113.9', ...kopf };
  if (herkunft) headers.Origin = herkunft;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request('https://wetterfunk.test' + pfad, { method: methode, headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const ctx = ctxNachbau();
  let res;
  try { res = await worker.fetch(req, env, ctx); } catch (e) { res = { geworfen: String(e && e.message) }; }
  await Promise.all(ctx.offen);
  netzSonder.fn = null;
  if (res.geworfen) return { geworfen: res.geworfen, netz: [...netzLog], ...(await zustand(env)) };
  const typ = res.headers.get('content-type') || '';
  const roh = new Uint8Array(await res.arrayBuffer());
  const text = /json|text|xml|html/.test(typ) ? new TextDecoder().decode(roh) : `bytes:${roh.length}`;
  const kopfWahl = {};
  for (const k of ['content-type', 'cache-control', 'access-control-allow-origin', 'access-control-allow-methods', 'vary', 'x-wf-cache']) {
    if (res.headers.has(k)) kopfWahl[k] = res.headers.get(k);
  }
  return { status: res.status, kopf: kopfWahl, antwort: text, netz: [...netzLog], ...(await zustand(env)) };
}

const ergebnisse = {};
// Die Testschlüssel entstehen bei jedem Lauf neu — im Vergleich durch Platzhalter ersetzen
const glatt = (e) => JSON.parse(JSON.stringify(e)
  .replaceAll(schluessel.VAPID_PUBLIC, 'TEST-VAPID-PUBLIC').replaceAll(schluessel.p256dh, 'TEST-P256DH'));
async function fall(name, pfad, opt) { ergebnisse[name] = glatt(await anfrage(pfad, opt)); return ergebnisse[name]; }

test('Router-Schnappschuss über alle Routen', async () => {
  // Grundlegendes
  await fall('OPTIONS', '/rss', { methode: 'OPTIONS' });
  await fall('OPTIONS fremd', '/rss', { methode: 'OPTIONS', herkunft: 'https://fremd.test' });
  await fall('ohne Absender', '/rss?url=https://www.tagesschau.de/x', { herkunft: '' });
  await fall('fremder Absender', '/push/key', { herkunft: 'https://fremd.test' });
  await fall('localhost', '/push/key', { herkunft: 'http://localhost:8099' });
  await fall('unbekannt', '/gibtsnicht');
  await fall('GET auf POST-Route', '/ai');

  // RSS
  await fall('rss ohne url', '/rss');
  await fall('rss kaputt', '/rss?url=%%%');
  await fall('rss http', '/rss?url=' + encodeURIComponent('http://www.tagesschau.de/x'));
  await fall('rss fremder Host', '/rss?url=' + encodeURIComponent('https://boese.test/x'));
  await fall('rss ok', '/rss?url=' + encodeURIComponent('https://www.tagesschau.de/xml/rss2'));
  await fall('rss Fehler', '/rss?url=' + encodeURIComponent('https://www.tagesschau.de/xml/rss2'),
    { sonder: () => new Response('weg', { status: 503 }) });

  // Vorlesen
  await fall('tts nicht eingerichtet', '/tts', { methode: 'POST', body: { text: 'Hallo', passwort: 'x' }, env: envNachbau({ ohne: ['XAI_API_KEY'] }) });
  await fall('tts kaputt', '/tts', { methode: 'POST', body: '{' });
  await fall('tts falsches Kennwort', '/tts', { methode: 'POST', body: { text: 'Hallo', passwort: 'falsch' } });
  await fall('tts ohne Text', '/tts', { methode: 'POST', body: { passwort: TEST_GEHEIM.TTS_PASSWORT } });
  await fall('tts zu lang', '/tts', { methode: 'POST', body: { text: 'x'.repeat(6001), passwort: TEST_GEHEIM.TTS_PASSWORT } });
  cacheNachbau();
  await fall('tts ok', '/tts', { methode: 'POST', cache: true, body: { text: 'Hallo Welt', stimme: 'leo', tempo: 3, passwort: TEST_GEHEIM.TTS_PASSWORT } });
  await fall('tts aus Zwischenspeicher', '/tts', { methode: 'POST', cache: true, body: { text: 'Hallo Welt', stimme: 'leo', tempo: 3, passwort: TEST_GEHEIM.TTS_PASSWORT } });
  await fall('tts json-Audio', '/tts', { methode: 'POST', body: { text: 'Base64', passwort: TEST_GEHEIM.TTS_PASSWORT },
    sonder: (u) => u.hostname === 'api.x.ai' ? Response.json({ audio: btoa('ID3xyz') }) : undefined });
  await fall('tts Dienstfehler', '/tts', { methode: 'POST', body: { text: 'Fehler', passwort: TEST_GEHEIM.TTS_PASSWORT },
    sonder: (u) => u.hostname === 'api.x.ai' ? new Response('nein', { status: 401 }) : undefined });
  await fall('tts Netzfehler', '/tts', { methode: 'POST', body: { text: 'Netz', passwort: TEST_GEHEIM.TTS_PASSWORT },
    sonder: (u) => { if (u.hostname === 'api.x.ai') throw new Error('weg'); } });
  {
    const c = cacheNachbau();
    for (let i = 0; i < 41; i++) await anfrage('/tts', { methode: 'POST', cache: true, body: { passwort: 'falsch' } });
    ergebnisse['tts Ratenbremse'] = await anfrage('/tts', { methode: 'POST', cache: true, body: { text: 'x', passwort: TEST_GEHEIM.TTS_PASSWORT } });
    ergebnisse['tts Ratenbremse'].zaehler = [...c.ablage.keys()];
  }

  // Radarbild
  await fall('dwdbild ohne time', '/dwdbild');
  await fall('dwdbild zu weit voraus', '/dwdbild?time=' + iso(takt + 3 * 36e5));
  const vergangen = iso(takt - 3600e3), zukunft = iso(takt + 1800e3);
  await fall('dwdbild vergangen aus R2', '/dwdbild?time=' + vergangen,
    { env: envNachbau({ r2: { ['bild/' + vergangen]: 'BILD' }, kv: { 'radar:aktiv': String(ZEIT - 10 * 60000), 'radar:warm': String(ZEIT - 60000) } }) });
  await fall('dwdbild vergangen neu', '/dwdbild?time=' + vergangen);
  await fall('dwdbild Vorhersage frisch', '/dwdbild?time=' + zukunft,
    { env: envNachbau({ r2: { ['fc/' + zukunft]: { daten: 'FC', uploaded: ZEIT - 2 * 60000 } } }) });
  await fall('dwdbild Vorhersage etwas alt', '/dwdbild?time=' + zukunft,
    { env: envNachbau({ r2: { ['fc/' + zukunft]: { daten: 'FC', uploaded: ZEIT - 10 * 60000 } } }) });
  await fall('dwdbild Vorhersage zu alt', '/dwdbild?time=' + zukunft,
    { env: envNachbau({ r2: { ['fc/' + zukunft]: { daten: 'FC', uploaded: ZEIT - 30 * 60000 } } }) });
  await fall('dwdbild DWD liefert nicht', '/dwdbild?time=' + iso(takt - 7200e3),
    { sonder: (u) => u.searchParams.get('time') === iso(takt - 7200e3) ? new Response('x', { status: 500 }) : undefined });

  // Radarkacheln
  const bbox = '1000000,6000000,1100000,6100000';
  await fall('dwdradar ohne bbox', '/dwdradar');
  await fall('dwdradar jetzt', `/dwdradar?bbox=${bbox}&px=30`);
  await fall('dwdradar mit Zeit', `/dwdradar?bbox=${bbox}&px=4000&time=${iso(takt - 3600e3)}`);
  await fall('dwdradar Zeit kaputt', `/dwdradar?bbox=${bbox}&time=gestern`);
  await fall('dwdradar Messbild fällt aus', `/dwdradar?bbox=${bbox}`,
    { sonder: (u) => /Niederschlagsradar/.test(u.search) ? new Response('x', { status: 500 }) : undefined });
  await fall('dwdradar alles fällt aus', `/dwdradar?bbox=${bbox}`,
    { sonder: (u) => u.hostname === 'maps.dwd.de' ? new Response('x', { status: 500, headers: { 'content-type': 'text/plain' } }) : undefined });

  // Regenverlauf
  await fall('dwdverlauf ohne Ort', '/dwdverlauf');
  await fall('dwdverlauf außerhalb', '/dwdverlauf?lat=40&lon=10');
  await fall('dwdverlauf aus R2', '/dwdverlauf?lat=52.52&lon=13.405',
    { env: envNachbau({ r2: { 'verlauf/52.520,13.405': { daten: '{"punkte":[]}', uploaded: ZEIT - 60000 } } }) });
  await fall('dwdverlauf neu', '/dwdverlauf?lat=52.52&lon=13.405');
  await fall('dwdverlauf nur Ersatz', '/dwdverlauf?lat=52.52&lon=13.405&quelle=brightsky');
  await fall('dwdverlauf Ersatz springt ein', '/dwdverlauf?lat=53.55&lon=10',
    { sonder: (u) => {
      if (u.hostname === 'maps.dwd.de' && Date.parse(u.searchParams.get('time')) > ZEIT + 20 * 60000) return new Response('x', { status: 500 });
      if (u.hostname === 'api.brightsky.dev') {
        const radar = [];
        for (let m = -10; m <= 90; m += 5) {
          const g = Array.from({ length: 10 }, () => Array(10).fill(m > 30 ? 40 : 0));
          radar.push({ timestamp: new Date(takt + m * 60000).toISOString(), precipitation_5: g });
        }
        return Response.json({ latlon_position: { x: 5, y: 5 }, radar });
      }
    } });

  // Rückblick: sechs Stunden vor dem ersten Schritt, die Punkte selbst unverändert
  await fall('dwdverlauf mit Rückblick', '/dwdverlauf?lat=48.1&lon=9.1',
    { sonder: (u) => {
      if (u.hostname !== 'api.brightsky.dev') return undefined;
      const radar = [];
      for (let m = -60; m <= 90; m += 5) {
        radar.push({ timestamp: new Date(takt + m * 60000).toISOString(),
          precipitation_5: Array.from({ length: 10 }, () => Array(10).fill(m < -30 ? 0 : 1)) });
      }
      return Response.json({ latlon_position: { x: 5, y: 5 }, radar });
    } });

  // Textbericht
  await fall('dwdtext Standard', '/dwdtext');
  await fall('dwdtext Region fehlt', '/dwdtext?region=DWXX');
  await fall('dwdtext kaputt', '/dwdtext?region=abc');
  await fall('dwdtext Netzfehler', '/dwdtext?region=DWSG', { sonder: (u) => { if (u.hostname === 'opendata.dwd.de') throw new Error('weg'); } });

  // Auslandswarnungen
  await fall('ausland ohne Land', '/auslandswarnungen');
  await fall('ausland Deutschland', '/auslandswarnungen?land=DE');
  await fall('ausland AT Wien', '/auslandswarnungen?land=at&gebiete=' + encodeURIComponent('Wien|Graz'));
  await fall('ausland AT alle', '/auslandswarnungen?land=AT');
  await fall('ausland Fehler', '/auslandswarnungen?land=HR', { sonder: (u) => u.hostname === 'feeds.meteoalarm.org' ? new Response('x', { status: 500 }) : undefined });

  // Wetterdaten
  await fall('wetter kaputt', '/wetter?url=nix');
  await fall('wetter fremd', '/wetter?url=' + encodeURIComponent('https://boese.test/v1/forecast'));
  await fall('wetter ok', '/wetter?url=' + encodeURIComponent('https://api.open-meteo.com/v1/dwd-icon?latitude=48.5'));

  // Push an/aus/test
  await fall('push key', '/push/key');
  await fall('push an kaputt', '/push/an', { methode: 'POST', body: '{' });
  await fall('push an ohne Abo', '/push/an', { methode: 'POST', body: { lat: 48.5, lon: 9.05 } });
  await fall('push an fremder Dienst', '/push/an', { methode: 'POST', body: { lat: 48.5, lon: 9.05,
    abo: { endpoint: 'https://boese.test/x', keys: { p256dh: 'a', auth: 'b' } } } });
  await fall('push an ohne Ort', '/push/an', { methode: 'POST', body: {
    abo: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'a', auth: 'b' } } } });
  await fall('push an apns kaputt', '/push/an', { methode: 'POST', body: { lat: 48.5, lon: 9.05, abo: { apns: 'xyz', thema: 'de.florianthiel.wetterfunk' } } });
  await fall('push an apns ohne Schlüssel', '/push/an', { methode: 'POST', env: envNachbau(), body: { lat: 48.5, lon: 9.05,
    abo: { apns: 'ab'.repeat(32), thema: 'de.florianthiel.wetterfunk', umgebung: 'production' }, tz: 'Europe/Vienna', ort: 'Wien' } });
  const envPush = envNachbau({ schluessel });
  const anmeldung = { lat: 48.52, lon: 9.06, ort: 'Tübingen', kreis: 'Kreis Tübingen', tz: 'Europe/Berlin', geraet: 'Florians\u0007 Telefon',
    arten: { regen: true, warnungen: false, aufgang: true }, nachtruhe: true,
    abo: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: schluessel.p256dh, auth: schluessel.auth } } };
  await fall('push an neu', '/push/an', { methode: 'POST', env: envPush, body: anmeldung });
  await fall('push an unverändert', '/push/an', { methode: 'POST', env: envPush, body: anmeldung });
  await fall('push an Ortswechsel', '/push/an', { methode: 'POST', env: envPush, body: { ...anmeldung, lat: 52.52, lon: 13.4, ort: 'Berlin', tz: 'Kaputt' } });
  await fall('push test unbekannt', '/push/test', { methode: 'POST', env: envPush, body: { endpoint: 'https://fcm.googleapis.com/fcm/send/zzz' } });
  await fall('push test ok', '/push/test', { methode: 'POST', env: envPush, body: { endpoint: anmeldung.abo.endpoint } });
  await fall('push test kaputt', '/push/test', { methode: 'POST', body: '{' });
  await fall('push aus ohne endpoint', '/push/aus', { methode: 'POST', env: envPush, body: {} });
  await fall('push aus', '/push/aus', { methode: 'POST', env: envPush, body: { endpoint: anmeldung.abo.endpoint } });

  // Meldung eines eigenen Dienstes
  await fall('melden ohne Geheimnis', '/push/melden', { methode: 'POST', herkunft: '', body: { text: 'x' } });
  await fall('melden ohne eigene', '/push/melden', { methode: 'POST', herkunft: '', kopf: { 'x-bridge-secret': TEST_GEHEIM.BRIDGE_SECRET }, body: { text: 'Limit bei 80 %' } });
  await fall('melden ohne Text', '/push/melden', { methode: 'POST', herkunft: '', kopf: { 'x-bridge-secret': TEST_GEHEIM.BRIDGE_SECRET }, body: { titel: 'x' } });
  await fall('melden an eigene', '/push/melden', { methode: 'POST', herkunft: '', kopf: { 'x-bridge-secret': TEST_GEHEIM.BRIDGE_SECRET },
    body: { titel: 'Limit', text: 'Limit bei 80 %', art: 'limit' },
    env: envNachbau({ schluessel, kv: {
      'dienst:eigene': ['Florian'],
      'abo:1:eigen': { abo: { endpoint: 'https://fcm.googleapis.com/fcm/send/eigen', keys: { p256dh: schluessel.p256dh, auth: schluessel.auth } }, geraet: 'Florians iPhone' },
      'abo:2:fremd': { abo: { endpoint: 'https://fcm.googleapis.com/fcm/send/fremd', keys: { p256dh: schluessel.p256dh, auth: schluessel.auth } }, geraet: 'Anna' },
      'abo:3:weg': { abo: { endpoint: 'https://web.push.apple.com/weg', keys: { p256dh: schluessel.p256dh, auth: schluessel.auth } }, geraet: 'florian alt' },
    } }),
    sonder: (u) => u.pathname === '/weg' ? new Response('', { status: 410 }) : undefined });

  // KI über die Brücke
  await fall('ai ohne Brücke', '/ai', { methode: 'POST', body: { system: 's', user: 'u' }, env: envNachbau({ ohne: ['BRIDGE_URL'] }) });
  await fall('ai kaputt', '/ai', { methode: 'POST', body: '{' });
  await fall('ai unvollständig', '/ai', { methode: 'POST', body: { system: 's' } });
  await fall('ai zu lang', '/ai', { methode: 'POST', body: { system: 's', user: 'u'.repeat(30000) } });
  await fall('ai ok', '/ai', { methode: 'POST', body: { system: 'Sei kurz.', user: 'Wetter?', effort: 'medium' } });
  await fall('ai CLI weg', '/ai', { methode: 'POST', body: { system: 's', user: 'u' },
    sonder: (u) => u.pathname === '/ping' ? Response.json({ cli: false }) : undefined });
  await fall('ai Mac aus', '/ai', { methode: 'POST', body: { system: 's', user: 'u' },
    sonder: (u) => { if (u.pathname === '/ping') throw new Error('weg'); } });
  await fall('ai keine Antwort', '/ai', { methode: 'POST', body: { system: 's', user: 'u' },
    sonder: (u) => u.pathname === '/generate' ? Response.json({ error: 'leer' }, { status: 500 }) : undefined });

  // Übersicht (eigene Datei, nur der Einstieg wird geprüft)
  await fall('uebersicht ohne Kennwort', '/uebersicht', { herkunft: '', env: envNachbau({ ohne: ['ADMIN_PASSWORT'] }) });
  await fall('uebersicht Anmeldeseite', '/uebersicht', { herkunft: '' });

  const vorhanden = fs.existsSync(DATEI) ? JSON.parse(fs.readFileSync(DATEI, 'utf8')) : null;
  if (process.env.SCHNAPPSCHUSS_NEU === '1' || !vorhanden) {
    fs.writeFileSync(DATEI, JSON.stringify(ergebnisse, null, 1) + '\n');
    return;
  }
  for (const k of Object.keys({ ...vorhanden, ...ergebnisse })) {
    assert.deepEqual(ergebnisse[k], vorhanden[k], 'Abweichung bei: ' + k);
  }
});
