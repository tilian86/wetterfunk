/* Wetterfunk-Worker — Push-Abos: Abo-Verzeichnis in KV (ABO_INDEX),
   Schlüssel je Abo und die Prüfung, ob eine Adresse ein echter
   Push-Dienst ist. Aus worker.js hierher verschoben. */

import { gleich } from './grundlagen.js';

/* ── Verzeichnis der Abos ─────────────────────────────────
   Die Regenwache lief alle fünf Minuten und listete jedes Mal alle Abos
   auf — zweimal sogar, einmal für die Wache und einmal fürs Vorwärmen.
   Macht 576 Auflistungen am Tag, erlaubt sind 1.000. Cloudflare hat
   deshalb gewarnt, dass die Hälfte des Tageskontingents weg ist.

   Auflisten ist die knappste Währung im kostenlosen Tarif; Lesen gibt es
   hundertmal so oft. Also steht die Namensliste jetzt in einem einzigen
   Eintrag, und die Wache liest den. Aufgelistet wird nur noch, wenn das
   Verzeichnis fehlt — also nach einer An- oder Abmeldung und einmal
   nachts zur Sicherheit, falls es je auseinanderläuft.

   Der Schlüssel heißt bewusst NICHT `abo:…`: Sonst fiele er den anderen
   Stellen, die nach `abo:` auflisten, als vermeintliches Gerät in die Hand. */
export const ABO_INDEX = 'index:abos';

export async function aboEintraege(env) {
  try {
    const namen = await env.WF_PUSH.get(ABO_INDEX, 'json');
    if (Array.isArray(namen)) return namen.map((name) => ({ name }));
  } catch {}
  return aboIndexNeu(env);
}

async function aboIndexNeu(env) {
  const liste = await env.WF_PUSH.list({ prefix: 'abo:' });
  const namen = liste.keys.map((k) => k.name);
  try { await env.WF_PUSH.put(ABO_INDEX, JSON.stringify(namen)); } catch {}
  return namen.map((name) => ({ name }));
}

/* Nach jeder Änderung an den Abos wegwerfen — dann baut der nächste
   Durchgang es neu. Ein neues Gerät wartet so nie auf seine erste Meldung. */
export async function aboIndexVerwerfen(env) {
  try { await env.WF_PUSH.delete(ABO_INDEX); } catch {}
}

/* Das Netz unter dem Verzeichnis: alle halbe Stunde wirklich nachschauen,
   ob es noch stimmt. Sollte je eine Stelle das Wegwerfen vergessen, bekäme
   ein neues Gerät sonst still keine Meldungen. Kostet 48 Auflistungen am
   Tag — Cloudflare erlaubt 1000. Geschrieben wird nur bei Abweichung,
   damit der Abgleich selbst keine Schreibvorgänge verbraucht. */
export async function aboIndexAbgleich(env) {
  const vorher = await env.WF_PUSH.get(ABO_INDEX, 'json');
  const liste = await env.WF_PUSH.list({ prefix: 'abo:' });
  const namen = liste.keys.map((k) => k.name);
  const gleich = Array.isArray(vorher)
    && vorher.length === namen.length
    && vorher.every((n, i) => n === namen[i]);
  if (gleich) return false;
  await env.WF_PUSH.put(ABO_INDEX, JSON.stringify(namen));
  /* Festhalten, damit man sieht, ob so etwas je vorkommt — und wo.
     Fehlte das Verzeichnis nur (nach einer Ab-/Anmeldung), ist das
     der Normalfall und keine Meldung wert. */
  if (vorher !== null) {
    await env.WF_PUSH.put('index:abweichung', JSON.stringify({
      wann: new Date().toISOString(), vorher, nachher: namen,
    }));
  }
  return true;
}

/** KV-Schlüssel aus der Abo-Adresse — die ist je Gerät eindeutig. */
export function aboSchluessel(endpoint) {
  let h = 0;
  for (let i = 0; i < endpoint.length; i++) h = (h * 31 + endpoint.charCodeAt(i)) | 0;
  return `abo:${(h >>> 0).toString(36)}:${endpoint.slice(-24).replace(/[^\w-]/g, '')}`;
}

/** Bundle-IDs der eigenen Apps, die Apple-Push bekommen dürfen. */
export const APNS_THEMEN = ['de.florianthiel.wetterfunk'];

/** Nur die echten Push-Dienste der Hersteller. */
export function istPushDienst(endpoint) {
  try {
    const h = new URL(endpoint).hostname;
    return /(^|\.)(push\.apple\.com|googleapis\.com|mozilla\.com|windows\.com|microsoft\.com)$/.test(h);
  } catch { return false; }
}
