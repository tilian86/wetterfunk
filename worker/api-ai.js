/* Wetterfunk-Worker — Route /ai: Text über die Mac-Bridge erzeugen
   (Ratenbremse, Zeitlimit). Aus worker.js hierher verschoben. */

import { json, withTimeout, zuVieleAnfragen } from './grundlagen.js';

export async function handleAiApi(request, env, ctx, url, origin) {
  // ── Text über die Mac-Bridge erzeugen ────────────────────
  if (url.pathname === '/ai' && request.method === 'POST') {
    if (!env.BRIDGE_URL || !env.BRIDGE_SECRET) {
      return json({ error: 'Bridge ist im Worker nicht konfiguriert' }, 500, origin);
    }

    // Der Mac ist privat und das Kontingent begrenzt: 30 Berichte je Stunde
    if (await zuVieleAnfragen(env, request, 'ai', 30, 3600)) {
      return json({ error: 'Zu viele Anfragen — später nochmal' }, 429, origin);
    }

    let req;
    try { req = await request.json(); } catch { return json({ error: 'Ungültige Anfrage' }, 400, origin); }
    if (!req?.system || !req?.user) {
      return json({ error: 'system und user werden gebraucht' }, 400, origin);
    }
    if (String(req.system).length + String(req.user).length > 30000) {
      return json({ error: 'Anfrage zu lang' }, 413, origin);
    }

    const base = env.BRIDGE_URL.replace(/\/+$/, '');
    const headers = { 'x-bridge-secret': env.BRIDGE_SECRET, 'content-type': 'application/json' };

    // Erst kurz anklopfen: ist der Mac wach und die CLI gesund?
    try {
      const ping = await withTimeout(fetch(base + '/ping', { headers }), 4000);
      if (!ping.ok) throw new Error('Bridge antwortet nicht');
      const pj = await ping.json().catch(() => ({}));
      if (pj.cli === false) {
        return json({ error: 'Claude-CLI auf dem Mac gerade nicht nutzbar (Login abgelaufen?)' }, 503, origin);
      }
    } catch {
      return json({ error: 'Mac nicht erreichbar — läuft er gerade?' }, 503, origin);
    }

    try {
      const res = await withTimeout(fetch(base + '/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: req.model || 'claude-opus-5-5',
          system: req.system,
          user: req.user,
          effort: req.effort || 'low'
        })
      }), 60000);

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.text) {
        return json({ error: data.error || 'Bridge lieferte keine Antwort' }, 502, origin);
      }
      return json({ text: data.text }, 200, origin);
    } catch {
      return json({ error: 'Zeitüberschreitung bei der Bridge' }, 504, origin);
    }
  }

  return null;
}
