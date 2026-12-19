// Hilfen für die Tests: Funktionen aus worker/ holen (egal, in welcher Datei sie
// gerade liegen), KV/R2/Cache im Speicher nachbauen, das Netz durch feste
// Antworten ersetzen und die Zeit festhalten. Kein echter Dienst, keine echten Daten.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const DECL = (name) => new RegExp(`^(export\\s+)?(async\\s+)?(function\\s*\\*?\\s*${name}\\b|(const|let|var|class)\\s+${name}\\b)`, 'm');

// Holt eine Top-Level-Funktion/Konstante. Ist sie (noch) nicht exportiert, wird
// die Datei als Kopie mit zusätzlichem Export geladen — so laufen dieselben
// Tests vor und nach dem Verschieben.
export async function holen(name) {
  for (const f of fs.readdirSync(SRC).filter((f) => f.endsWith('.js')).sort()) {
    const datei = path.join(SRC, f);
    const text = fs.readFileSync(datei, 'utf8');
    const m = text.match(DECL(name));
    if (!m) continue;
    if (m[1]) return (await import(pathToFileURL(datei).href))[name];
    const umgebaut = text.replace(/from '\.\/([\w-]+\.js)'/g, (_, d) => `from '${pathToFileURL(path.join(SRC, d)).href}'`)
      + `\nexport { ${name} as __gesucht };\n`;
    return (await import('data:text/javascript;base64,' + Buffer.from(umgebaut).toString('base64'))).__gesucht;
  }
  throw new Error('nicht gefunden: ' + name);
}

// ---- Zeit: Die langen Notbremsen (withTimeout ab 4 s) greifen hier nie, weil
// das Netz sofort antwortet — sie sollen den Testlauf nicht am Beenden hindern.
const echtesSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => { const t = echtesSetTimeout(fn, ms, ...a); if (ms >= 4000) t?.unref?.(); return t; };

// ---- Nachbauten der Bindings

export function kvNachbau(start = {}) {
  const daten = new Map(Object.entries(start).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    daten,
    async get(key, art) {
      const v = daten.has(key) ? daten.get(key) : null;
      if (v === null) return null;
      return art === 'json' || art?.type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, val) { daten.set(key, String(val)); },
    async delete(key) { daten.delete(key); },
    async list({ prefix = '' } = {}) {
      return { keys: [...daten.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
    },
  };
}

function r2Objekt(key, e) {
  const bytes = typeof e.daten === 'string' ? new TextEncoder().encode(e.daten) : new Uint8Array(e.daten);
  return {
    key, size: bytes.byteLength, uploaded: new Date(e.uploaded),
    get body() { return new Response(bytes).body; },
    async text() { return new TextDecoder().decode(bytes); },
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
  };
}

export function r2Nachbau(start = {}) {
  const daten = new Map(Object.entries(start).map(([k, v]) => [k, { daten: v.daten ?? v, uploaded: v.uploaded ?? Date.now() }]));
  return {
    daten,
    async get(key) { const e = daten.get(key); return e ? r2Objekt(key, e) : null; },
    async head(key) { const e = daten.get(key); return e ? r2Objekt(key, e) : null; },
    async put(key, val) {
      const d = typeof val === 'string' ? val : val instanceof ArrayBuffer ? val.slice(0) : await new Response(val).arrayBuffer();
      daten.set(key, { daten: d, uploaded: Date.now() });
    },
    async delete(keys) { for (const k of [].concat(keys)) daten.delete(k); },
    async list({ prefix = '' } = {}) {
      return { objects: [...daten.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })), truncated: false };
    },
  };
}

// caches.default von Cloudflare (Zähler der Ratenbremse, TTS-Ablage)
export function cacheNachbau() {
  const ablage = new Map();
  globalThis.caches = {
    default: {
      ablage,
      async match(req) {
        const e = ablage.get(typeof req === 'string' ? req : req.url);
        return e ? new Response(e.body.slice(0), { status: e.status, headers: e.headers }) : undefined;
      },
      async put(req, res) {
        ablage.set(typeof req === 'string' ? req : req.url,
          { status: res.status, headers: [...res.headers], body: await res.arrayBuffer() });
      },
    },
  };
  return globalThis.caches.default;
}

// ---- Schlüssel NUR für die Tests, bei jedem Lauf frisch erzeugt
const b64u = (buf) => Buffer.from(buf).toString('base64url');
export async function testSchluessel() {
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const vjwk = await crypto.subtle.exportKey('jwk', vapid.privateKey);
  const vroh = await crypto.subtle.exportKey('raw', vapid.publicKey);
  const apns = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', apns.privateKey);
  const empf = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const eroh = await crypto.subtle.exportKey('raw', empf.publicKey);
  return {
    VAPID_PRIVATE: vjwk.d,
    VAPID_PUBLIC: b64u(vroh),
    APNS_KEY: '-----BEGIN PRIVATE KEY-----\n' + Buffer.from(pkcs8).toString('base64') + '\n-----END PRIVATE KEY-----',
    p256dh: b64u(eroh),
    auth: b64u(new Uint8Array(16).fill(7)),
  };
}

export const TEST_GEHEIM = {
  BRIDGE_URL: 'https://bruecke.test',
  BRIDGE_SECRET: 'test-bruecke-nur-fuer-tests',
  XAI_API_KEY: 'test-xai-nur-fuer-tests',
  TTS_PASSWORT: 'test-tts-nur-fuer-tests',
  ADMIN_PASSWORT: 'test-admin-nur-fuer-tests',
};

export function envNachbau({ kv = {}, r2 = {}, schluessel = null, ohne = [] } = {}) {
  const env = {
    WF_PUSH: kvNachbau(kv),
    RADAR_BILDER: r2Nachbau(r2),
    VAPID_SUBJECT: 'mailto:test@beispiel.test',
    APNS_TEAM_ID: 'TESTTEAM00',
    APNS_KEY_ID: 'TESTKEY000',
    ...TEST_GEHEIM,
  };
  if (schluessel) {
    env.VAPID_PRIVATE = schluessel.VAPID_PRIVATE;
    env.VAPID_PUBLIC = schluessel.VAPID_PUBLIC;
    env.APNS_KEY = schluessel.APNS_KEY;
  } else {
    env.VAPID_PUBLIC = 'TEST-VAPID-PUBLIC';
  }
  for (const k of ohne) delete env[k];
  return env;
}

export function ctxNachbau() {
  const offen = [];
  return { offen, waitUntil(p) { offen.push(Promise.resolve(p).catch(() => {})); }, passThroughOnException() {} };
}

// Bindings in eine vergleichbare Form bringen
export async function zustand(env) {
  const kv = {};
  for (const [k, v] of [...env.WF_PUSH.daten.entries()].sort()) kv[k] = k === 'apns:jwt' ? 'JWT' : v;
  const r2 = {};
  for (const [k, e] of [...env.RADAR_BILDER.daten.entries()].sort()) {
    r2[k] = typeof e.daten === 'string' ? e.daten : `bytes:${e.daten.byteLength}`;
  }
  return { kv, r2 };
}

// ---- Netz: feste Antworten statt echter Dienste

export const netzLog = [];
const MIN15 = 15 * 60000;

// Lokale Zeit wie bei Open-Meteo: "2026-07-15T14:15" ohne Zone
const ortszeit = (t, versatz) => new Date(t + versatz * 1000).toISOString().slice(0, 16);

/* Szenario je Breitengrad (gerundet auf ganze Grad):
   48 (Tübingen) → Regen beginnt in ~30 Min, Radar trocken
   52 (Berlin)   → Regen läuft gerade, Radar nass
   53 (Hamburg)  → trocken, Risiko 5 %, Radar trocken
   sonst         → trocken */
function modellRegen(lat, k) {
  const g = Math.round(lat);
  if (g === 48 || g === 49) return k >= 2 && k <= 6 ? 0.3 : (k === 7 ? 0 : (k >= 8 && k <= 9 ? 0.1 : 0));
  if (g === 52) return k >= -2 && k <= 4 ? 0.4 : 0;
  return 0;
}
function modellRisiko(lat) {
  const g = Math.round(lat);
  return g === 48 || g === 49 ? 70 : g === 52 ? 90 : g === 53 ? 5 : 0;
}

function openMeteo(u) {
  const lat = +u.searchParams.get('latitude');
  const versatz = 7200;
  const basis = Math.floor(Date.now() / MIN15) * MIN15;
  const time = [], precipitation = [];
  for (let k = -8; k <= 100; k++) { time.push(ortszeit(basis + k * MIN15, versatz)); precipitation.push(modellRegen(lat, k)); }
  const htime = [], hprob = [];
  const hbasis = Math.floor(Date.now() / 36e5) * 36e5;
  for (let k = -2; k <= 30; k++) { htime.push(ortszeit(hbasis + k * 36e5, versatz)); hprob.push(modellRisiko(lat)); }
  return Response.json({ utc_offset_seconds: versatz, minutely_15: { time, precipitation },
    hourly: { time: htime, precipitation_probability: hprob } });
}

function dwdPunkt(u) {
  const bb = (u.searchParams.get('bbox') || '').split(',').map(Number);
  const lat = (bb[1] + bb[3]) / 2;
  const t = Date.parse(u.searchParams.get('time'));
  const k = Math.round((t - Date.now()) / 300000);
  let v = 0;
  if (Math.round(lat) === 52) v = k <= 4 ? 0.1 : 0;          // Berlin: 1,2 mm/h, endet in ~25 Min
  if (Math.round(lat) === 53) v = k >= 3 && k <= 8 ? 0.06 : -0.001;
  return Response.json({ features: [{ properties: { RV_ANALYSIS: v } }] });
}

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

export const DWD_WARNUNGEN = {
  time: 0,
  warnings: {
    '108416000': [{ regionName: 'Kreis Tübingen', headline: 'Amtliche UNWETTERWARNUNG vor HEFTIGEM STARKREGEN',
      event: 'HEFTIGER STARKREGEN', type: 1, level: 3, start: 0, end: Date.parse('2026-07-15T16:00:00Z'),
      description: 'Es tritt heftiger Starkregen mit Niederschlagsmengen zwischen 25 l/m² und 40 l/m² pro Stunde auf.' }],
    '111000000': [{ regionName: 'Berlin', headline: 'Amtliche WARNUNG vor STURMBÖEN', event: 'STURMBÖEN', type: 1, level: 2,
      start: 0, end: null, description: 'Es treten Sturmböen auf.' }],
  },
  vorabInformation: {},
};

const METEOALARM = {
  warnings: [
    { alert: { status: 'Actual', msgType: 'Alert', sent: '2026-07-15T08:00:00Z', info: [
      { language: 'de-AT', event: 'Gewitter', headline: 'Gewitterwarnung', description: 'Gewitter mit Hagel', instruction: '',
        onset: '2026-07-15T10:00:00Z', expires: '2026-07-15T20:00:00Z', senderName: 'GeoSphere Austria',
        parameter: [{ valueName: 'awareness_level', value: '3; orange; Severe' }, { valueName: 'awareness_type', value: '3; thunderstorm' }],
        area: [{ areaDesc: 'Wien' }, { areaDesc: 'Niederösterreich Süd' }] },
      { language: 'en-GB', event: 'Thunderstorm', parameter: [], area: [] }] } },
    { alert: { status: 'Actual', msgType: 'Alert', info: [
      { language: 'de-AT', event: 'Gewitter', headline: 'Gewitterwarnung', onset: '2026-07-15T10:00:00Z', expires: '2026-07-15T20:00:00Z',
        parameter: [{ valueName: 'awareness_level', value: '3' }, { valueName: 'awareness_type', value: '3' }],
        area: [{ areaDesc: 'Graz' }] }] } },
    { alert: { status: 'Actual', msgType: 'Cancel', info: [{ language: 'de', parameter: [], area: [{ areaDesc: 'Wien' }] }] } },
    { alert: { status: 'Actual', info: [{ language: 'de', event: 'Hitze', onset: '2026-07-14T10:00:00Z', expires: '2026-07-14T20:00:00Z',
      parameter: [{ valueName: 'awareness_level', value: '2' }, { valueName: 'awareness_type', value: '5' }], area: [{ areaDesc: 'Wien' }] }] } },
    { alert: { status: 'Actual', info: [{ language: 'de', event: 'Wind', onset: '2026-07-15T10:00:00Z',
      parameter: [{ valueName: 'awareness_level', value: '1' }, { valueName: 'awareness_type', value: '1' }], area: [{ areaDesc: 'Wien' }] }] } },
  ],
};

// Zusätzliche Antworten je Testfall (z. B. Fehler simulieren): Funktion (url, init) → Response | undefined
export const netzSonder = { fn: null };

async function antwort(url, init = {}) {
  const u = new URL(url);
  const h = u.hostname;
  if (netzSonder.fn) { const r = await netzSonder.fn(u, init); if (r !== undefined) return r; }
  if (h === 'api.open-meteo.com' && u.pathname === '/v1/forecast') return openMeteo(u);
  if (h === 'www.dwd.de') return new Response('warnWetter.loadWarnings(' + JSON.stringify(DWD_WARNUNGEN) + ');');
  if (h === 'maps.dwd.de' && /GetFeatureInfo/.test(u.search)) return dwdPunkt(u);
  if (h === 'maps.dwd.de' && /GetMap/.test(u.search)) return new Response(PNG, { headers: { 'content-type': 'image/png' } });
  if (h === 'api.brightsky.dev') return new Response('kaputt', { status: 500 });
  if (h === 'opendata.dwd.de' && u.pathname.endsWith('/txt/')) {
    return new Response('<a href="VHDL13_DWSG_150600_ia5">x</a> <a href="VHDL13_DWSG_151200_ia5">y</a> <a href="VHDL13_DWMV_151200_ia5">z</a>');
  }
  if (h === 'opendata.dwd.de') return new Response(new Uint8Array([0x47, 0x72, 0xfc, 0xdf, 0x65, 0x20, 0x61, 0x75, 0x73, 0x20, 0x53, 0xfc, 0x64]));
  if (h === 'feeds.meteoalarm.org') return Response.json(METEOALARM);
  if (h === 'www.tagesschau.de') return new Response('<rss>tagesschau</rss>', { headers: { 'content-type': 'application/rss+xml' } });
  if (h === 'api.open-meteo.com' || h === 'ensemble-api.open-meteo.com') return Response.json({ stellvertreter: u.pathname });
  if (h === 'api.x.ai') return new Response(new Uint8Array([73, 68, 51, 4, 0]), { headers: { 'content-type': 'audio/mpeg' } });
  if (h === 'bruecke.test' && u.pathname === '/ping') return Response.json({ ok: true, cli: true });
  if (h === 'bruecke.test' && u.pathname === '/generate') return Response.json({ text: 'Bericht aus der Testbrücke' });
  if (h === 'fcm.googleapis.com' || h === 'web.push.apple.com') return new Response('', { status: 201 });
  if (/push\.apple\.com$/.test(h)) return new Response('', { status: 200 });
  if (h === 'wetterfunk.florian-s-thiel.workers.dev') return new Response('{}');
  throw new Error('Netz in Tests gesperrt: ' + h);
}

export function netzFest() {
  globalThis.fetch = async (url, init = {}) => {
    const s = typeof url === 'string' ? url : url.url;
    const u = new URL(s);
    let eintrag = `${init.method || 'GET'} ${s}`;
    // Apple-Push trägt Klartext — der Inhalt der Meldung gehört zum Verhalten
    if (/push\.apple\.com$/.test(u.hostname) && typeof init.body === 'string') eintrag += ' ' + init.body;
    if (u.hostname === 'bruecke.test' || u.hostname === 'api.x.ai') eintrag += init.body ? ' ' + init.body : '';
    netzLog.push(eintrag);
    return antwort(s, init);
  };
}

export const ZEIT = Date.parse('2026-07-15T12:02:30Z');
