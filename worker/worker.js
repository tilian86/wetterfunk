/* Wetterfunk — Cloudflare Worker
   Aufgaben:
     1. /rss?url=…  holt RSS-Feeds (der Browser darf das wegen CORS nicht selbst)
     2. /ai         reicht Textanfragen an die Mac-Bridge weiter, die sie über
                    die Claude-CLI beantwortet — läuft damit über das Max-Abo
                    statt über bezahlte API-Tokens. Kein API-Schlüssel nötig.
     3. /dwdtext    amtlicher Regionalwetterbericht des DWD
     4. /push/*     Abos für Regenwarnungen; ein Zeitplan prüft alle 15 Minuten,
                    ob bei einem Abonnenten Regen aufzieht, und schickt eine
                    Benachrichtigung aufs Gerät.
     5. /tts        spricht Text mit einer KI-Stimme (xAI). Der Schlüssel bleibt
                    hier, der Browser sieht ihn nie; freigeschaltet wird mit
                    einem Kennwort. Erzeugte Audios liegen im Cache.

   Ist der Mac aus, meldet /ai das ehrlich zurück; es gibt bewusst keinen
   kostenpflichtigen Ausweichweg.

   Einrichten:
     wrangler deploy
     wrangler secret put BRIDGE_URL      # https://…ts.net
     wrangler secret put BRIDGE_SECRET   # gleiches Geheimnis wie in der Bridge
     wrangler secret put VAPID_PRIVATE   # privater Schlüssel für Web Push
     wrangler secret put APNS_KEY        # Apple-Push für die iPhone-App (.p8-Inhalt)
     wrangler secret put APNS_KEY_ID     # zehn Zeichen aus dem Dateinamen AuthKey_….p8
     wrangler secret put XAI_API_KEY     # für die KI-Stimme (xAI/Grok)
     wrangler secret put TTS_PASSWORT    # schützt die Stimme vor fremder Nutzung
*/

import { aboIndexAbgleich } from './abos.js';
import { handleFeedsApi } from './api-feeds.js';
import { handlePushApi, handlePushMeldenApi } from './api-push.js';
import { handleRadarApi } from './api-radar.js';
import { handleTtsApi } from './api-tts.js';
import { handleWarnungenApi } from './api-warnungen.js';
import { ALLOWED_ORIGINS, cors, gleich, json, withTimeout, zuVieleAnfragen } from './grundlagen.js';
import { pruefeOrt, pruefVerlauf, taeglichePruefung } from './pruefung.js';
import { sendPush } from './push.js';
import { radarBilderPutzen, radarBildVorwaermen, verlaufVorwaermen } from './radar-bild.js';
import { regenPruefen } from './regenwache.js';
import { uebersicht } from './uebersicht.js';

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    /* ── Übersicht der angemeldeten Geräte ────────────────────
       Eigene Adresse, nirgends verlinkt, hinter einem Kennwort. Bewusst
       NICHT in der App: Wer Regenmeldungen einschaltet, soll nicht das
       Gefühl haben, beobachtet zu werden. Hier steht nichts, was der
       Worker nicht ohnehin braucht, um die Meldung zu verschicken.

       Diese Seite läuft vor der Absenderprüfung, weil sie als eigene Seite
       aufgerufen wird und nicht aus der App heraus. Ihr Schutz ist das
       Kennwort, nicht die Herkunft. */
    if (url.pathname.startsWith('/uebersicht')) {
      return uebersicht(url, request, env, { gleich, zuVieleAnfragen, sendPush,
                                            pruefung: { pruefeOrt, pruefVerlauf } });
    }

    { const antwort = await handlePushMeldenApi(request, env, ctx, url, origin); if (antwort) return antwort; }

    /* Absender MUSS bekannt sein — auch wenn gar keiner mitgeschickt wird.
       Vorher stand hier `if (origin && …)`: Fehlt der Kopf ganz, griff die
       Prüfung nicht. Browser senden ihn immer, Skripte und curl nicht — damit
       standen alle Endpunkte offen, auch die kostenpflichtigen. */
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: 'Nicht erlaubt' }, 403, origin);
    }

    { const antwort = await handleFeedsApi(request, env, ctx, url, origin); if (antwort) return antwort; }

    { const antwort = await handleTtsApi(request, env, ctx, url, origin); if (antwort) return antwort; }

    { const antwort = await handleRadarApi(request, env, ctx, url, origin); if (antwort) return antwort; }

    { const antwort = await handleWarnungenApi(request, env, ctx, url, origin); if (antwort) return antwort; }

    { const antwort = await handlePushApi(request, env, ctx, url, origin); if (antwort) return antwort; }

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

    return json({ error: 'Unbekannter Pfad',
      paths: ['/rss?url=…', '/ai', '/dwdtext?region=…', '/push/an', '/push/aus', '/push/test'] },
      404, origin);
  },

  /* ── Zeitplan: zieht bei jemandem Regen auf? ───────────────
     Läuft alle 15 Minuten über alle Abos. Gemeldet wird nur, wenn in den
     nächsten zwei Stunden Regen beginnt und die letzte Meldung für diesen
     Ort mindestens drei Stunden her ist — sonst wird es zur Belästigung. */
  async scheduled(event, env, ctx) {
    /* Zwei Zeitpläne: alle fünf Minuten die Regenwache, einmal am Tag der
       Prüflauf. Der Prüflauf liegt um 03:20, wenn die Reanalyse für den
       Vortag steht und niemand die App benutzt. */
    if (event.cron === '20 3 * * *') {
      ctx.waitUntil(taeglichePruefung(env));
      ctx.waitUntil(aboIndexAbgleich(env).catch(() => {}));
      ctx.waitUntil(radarBilderPutzen(env));
      return;
    }
    ctx.waitUntil(regenPruefen(env));
    ctx.waitUntil(verlaufVorwaermen(env).catch(() => {}));
    ctx.waitUntil(radarBildVorwaermen(env).catch(() => {}));

    /* Nachzügler: Der Prüflauf hatte genau EINEN Versuch um 03:20. Blieb
       Open-Meteo oder Bright Sky einmal stumm, war der Tag für immer weg —
       nachgezählt fehlten so der 29. und 30. August und der 2. September,
       obwohl die Daten längst dalagen (von Hand angestoßen lief jeder
       dieser Tage anstandslos durch). Deshalb bis zum Mittag stündlich ein
       weiterer Anlauf. Er kostet fast nichts: Liegt das Ergebnis schon vor,
       steigt taeglichePruefung() nach einem einzigen KV-Lesevorgang aus. */
    const jetzt = new Date();
    if (jetzt.getUTCMinutes() < 5 && jetzt.getUTCHours() >= 4 && jetzt.getUTCHours() <= 11) {
      ctx.waitUntil(taeglichePruefung(env).catch(() => {}));
    }
    // Halbstündlich prüfen, ob das Abo-Verzeichnis noch der Wirklichkeit entspricht.
    const min = jetzt.getUTCMinutes();
    if (min < 5 || (min >= 30 && min < 35)) {
      ctx.waitUntil(aboIndexAbgleich(env).catch(() => {}));
    }
  }
};