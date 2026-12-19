/* Wetterfunk-Worker — Grundlagen für alle Routen: erlaubte Absender,
   CORS-Köpfe, JSON-Antworten, Ratenbremse, Vergleich in fester Zeit,
   Prüfsumme und Zeitlimit. Aus worker.js hierher verschoben. */

// Nur diese Absender dürfen den Worker nutzen.
export const ALLOWED_ORIGINS = [
  'https://tilian86.github.io',
  'http://localhost:8099'
];

export const cors = (origin) => ({
  'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '86400',
  /* Ohne Vary legt der Browser die Antwort samt Absenderfreigabe im Cache ab.
     Ruft dann eine andere Adresse denselben Pfad auf, prüft er die alte
     Freigabe gegen den neuen Absender — und bricht mit "Failed to fetch" ab.
     Betrifft alles, was ein cache-control mitgibt. */
  'Vary': 'Origin'
});

export function json(obj, status, origin, cache) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      ...cors(origin), 'content-type': 'application/json',
      ...(cache ? { 'cache-control': cache } : {})
    }
  });
}

/* ── Ratenbegrenzung ────────────────────────────────────────
   Für alles, was Geld kostet oder den privaten Mac belastet. Gezählt wird je
   Absenderadresse in Zeitfenstern; ohne das könnte ein Skript in Minuten das
   Guthaben leerlaufen lassen oder Kennwörter durchprobieren. */
/* Der Zähler lag früher im Schlüsselspeicher. Damit war JEDE gezählte
   Anfrage ein Schreibvorgang — und davon erlaubt der kostenlose Tarif nur
   tausend am Tag. Ein einziger Nachmittag Ausprobieren brachte die Hälfte
   davon zusammen und hätte am Abend die Regenmeldungen lahmgelegt.

   Der Zwischenspeicher von Cloudflare zählt genauso gut und zählt gegen
   kein Kontingent. Er wird je Rechenzentrum getrennt gehalten, die Grenze
   wirkt also etwas großzügiger als angegeben. Für den Zweck — Missbrauch
   bremsen, nicht exakt abrechnen — genügt das. */
export async function zuVieleAnfragen(env, request, bereich, grenze, fensterSek) {
  const ip = request.headers.get('cf-connecting-ip') || 'unbekannt';
  const fenster = Math.floor(Date.now() / (fensterSek * 1000));
  const key = new Request(
    `https://zaehler.wetterfunk/${bereich}/${fenster}/${encodeURIComponent(ip)}`);
  try {
    const cache = caches.default;
    const alt = await cache.match(key);
    const stand = alt ? (Number(await alt.text()) || 0) : 0;
    if (stand >= grenze) return true;
    await cache.put(key, new Response(String(stand + 1), {
      headers: { 'cache-control': `max-age=${Math.max(60, fensterSek)}` }
    }));
    return false;
  } catch {
    return false;        // Zähler kaputt? Dann lieber durchlassen als sperren
  }
}

/** Vergleich in gleichbleibender Zeit — erschwert das Erraten Zeichen für Zeichen. */
export function gleich(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** Kurzer Inhaltsschlüssel für den Audio-Zwischenspeicher. */
export async function hashText(s) {
  const bytes = new TextEncoder().encode(s);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].slice(0, 16)
    .map(b => b.toString(16).padStart(2, "0")).join("");
}

export function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))
  ]);
}
