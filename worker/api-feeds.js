/* Wetterfunk-Worker — Routen zum Weiterreichen fremder Quellen:
   /rss (nur erlaubte Feeds), /dwdtext (DWD-Regionalbericht) und /wetter.
   Aus worker.js hierher verschoben. */

import { cors, json } from './grundlagen.js';

// Feeds, die abgerufen werden dürfen — verhindert, dass der Worker
// zum offenen Proxy für beliebige Adressen wird.
const ALLOWED_FEED_HOSTS = [
  'www.swr.de',
  'www.tagesschau.de',
  'www.deutschlandfunk.de',
  'newsfeed.zeit.de',
  'rss.sueddeutsche.de'
];

export async function handleFeedsApi(request, env, ctx, url, origin) {
  // ── RSS-Feed weiterreichen ───────────────────────────────
  if (url.pathname === '/rss') {
    const target = url.searchParams.get('url');
    if (!target) return json({ error: 'Parameter url fehlt' }, 400, origin);

    let t;
    try { t = new URL(target); } catch { return json({ error: 'Ungültige Adresse' }, 400, origin); }
    if (t.protocol !== 'https:' || !ALLOWED_FEED_HOSTS.includes(t.hostname)) {
      return json({ error: `Feed-Host nicht erlaubt: ${t.hostname}` }, 403, origin);
    }

    const res = await fetch(t.toString(), {
      headers: { 'user-agent': 'Wetterfunk/1.0 (privater Feed-Abruf)' },
      cf: { cacheTtl: 300, cacheEverything: true }
    });
    if (!res.ok) return json({ error: `Feed antwortet ${res.status}` }, 502, origin);

    return new Response(await res.text(), {
      headers: {
        ...cors(origin),
        'content-type': 'text/xml; charset=utf-8',
        'cache-control': 'public, max-age=300'
      }
    });
  }

  /* ── Amtlicher Regionalwetterbericht des DWD ──────────────
     Von Meteorologen geschriebene Texte, offene Daten. Der Server setzt
     keine CORS-Freigabe und liefert Latin-1, deshalb der Umweg hier. */
  if (url.pathname === '/dwdtext') {
    const kuerzel = (url.searchParams.get('region') || 'DWSG').toUpperCase();
    if (!/^DW[A-Z]{2}$/.test(kuerzel)) return json({ error: 'Ungültige Region' }, 400, origin);

    const BASIS = 'https://opendata.dwd.de/weather/text_forecasts/txt/';
    try {
      const liste = await fetch(BASIS, { cf: { cacheTtl: 900, cacheEverything: true } });
      if (!liste.ok) return json({ error: `DWD antwortet ${liste.status}` }, 502, origin);

      const namen = [...(await liste.text()).matchAll(/href="([^"]*VHDL13_[A-Z]{4}[^"]*ia5)"/g)]
        .map(m => m[1]).filter(n => n.includes(`VHDL13_${kuerzel}_`));
      if (!namen.length) return json({ error: 'Kein Bericht für diese Region' }, 404, origin);

      const datei = namen[namen.length - 1];
      const res = await fetch(BASIS + datei, { cf: { cacheTtl: 900, cacheEverything: true } });
      if (!res.ok) return json({ error: `DWD antwortet ${res.status}` }, 502, origin);

      const text = new TextDecoder('iso-8859-1').decode(await res.arrayBuffer());
      return json({ text, datei }, 200, origin, 'public, max-age=900');
    } catch (e) {
      return json({ error: `DWD nicht erreichbar: ${e.message}` }, 502, origin);
    }
  }

  /* ── Wetterdaten über den Worker holen ────────────────────
     Open-Meteo begrenzt die Abrufe pro IP. Sitzen mehrere Geräte hinter
     demselben Anschluss oder wurde viel getestet, greift das Limit für
     alle. Dieser Umweg zählt auf die Adresse von Cloudflare und wird nur
     genutzt, wenn der direkte Weg blockt. */
  if (url.pathname === '/wetter') {
    const ziel = url.searchParams.get('url');
    let t;
    try { t = new URL(ziel); } catch { return json({ error: 'Ungültige Adresse' }, 400, origin); }
    if (t.protocol !== 'https:' || !/(^|\.)open-meteo\.com$/.test(t.hostname)) {
      return json({ error: 'Nur Open-Meteo erlaubt' }, 403, origin);
    }

    /* Zwölf Minuten vorhalten: Das Punktraster ist der teuerste Abruf und
       zählt bei Open-Meteo je Messpunkt aufs Kontingent. Gepuffert teilen
       sich alle Geräte dieselbe Antwort, statt sie einzeln zu holen. */
    const res = await fetch(t.toString(), { cf: { cacheTtl: 720, cacheEverything: true } });
    return new Response(await res.text(), {
      status: res.status,
      headers: {
        ...cors(origin), 'content-type': 'application/json',
        'cache-control': 'public, max-age=720'
      }
    });
  }

  return null;
}
