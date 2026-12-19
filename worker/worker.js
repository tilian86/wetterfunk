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

import { aboEintraege, aboIndexAbgleich, aboIndexVerwerfen, aboSchluessel, APNS_THEMEN, istPushDienst } from './abos.js';
import { handleFeedsApi } from './api-feeds.js';
import { handleRadarApi } from './api-radar.js';
import { handleTtsApi } from './api-tts.js';
import { ALLOWED_ORIGINS, cors, gleich, hashText, json, withTimeout, zuVieleAnfragen } from './grundlagen.js';
import { mondPhase, mondTermine, sonnenTermine } from './himmel.js';
import { entscheide, himmelMelden, ladeWarnungen, nachtruheAktiv, uhrzeit, warnungMelden } from './meldungen.js';
import { pruefeOrt, pruefVerlauf, taeglichePruefung } from './pruefung.js';
import { apnsBereit, sendPush } from './push.js';
import { deutschlandBild, radarBilderPutzen, radarBildVorwaermen, verlaufVorwaermen } from './radar-bild.js';
import { brightSkyVerlauf, imRadargebiet, RADAR_AB_RISIKO, RADAR_NAHE, RADAR_NASS, RADAR_PRO_LAUF, radarLage, radarVorposten, radarWert } from './radar-punkt.js';
import { regenLage } from './regenlage.js';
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

    // ── Meldung von einem eigenen Dienst (z. B. Limit-Wächter) ──
    // Schickt eine freie Nachricht an ALLE Push-Abos dieses Geräts.
    // Geschützt mit demselben Geheimnis wie die Mac-Brücke.
    if (url.pathname === '/push/melden' && request.method === 'POST') {
      if (!env.BRIDGE_SECRET ||
          request.headers.get('x-bridge-secret') !== env.BRIDGE_SECRET) {
        return json({ error: 'Nicht erlaubt' }, 403, origin);
      }
      let req;
      try { req = await request.json(); } catch { return json({ error: 'Ungültige Anfrage' }, 400, origin); }
      const titel = String(req?.titel || 'Meldung').slice(0, 100);
      const text = String(req?.text || '').slice(0, 300);
      if (!text) return json({ error: 'text fehlt' }, 400, origin);
      const nutz = JSON.stringify({ titel, text, art: String(req?.art || 'dienst') });

      /* Dienst-Meldungen (Limit-Wächter & Co.) sind PRIVAT und gehen
         ausschließlich an die eigenen Geräte. Vorher ging jede an ALLE
         Wetterfunk-Abos — fremde Nutzer bekamen also Meldungen, die sie
         nichts angehen. Wer "eigen" ist, steht in KV unter 'dienst:eigene'
         als Liste von Namensteilen, z. B. ["Florian"]; verglichen wird mit
         dem Gerätenamen aus den Push-Einstellungen.
         Fehlt der Eintrag, wird NICHTS verschickt — lieber keine Meldung
         als eine an Fremde. */
      const eigene = await env.WF_PUSH.get('dienst:eigene', 'json');
      if (!Array.isArray(eigene) || !eigene.length) {
        return json({ error: 'Keine eigenen Geräte hinterlegt (dienst:eigene)' }, 409, origin);
      }
      const istEigen = (name) => {
        const n = String(name || '').toLowerCase();
        return !!n && eigene.some(t => n.includes(String(t).toLowerCase()));
      };

      // Über den Index statt list() – KV erlaubt nur 1000 list-Aufrufe am Tag.
      const liste = { keys: await aboEintraege(env) };
      let ok = 0, weg = 0, fremd = 0;
      for (const k of liste.keys) {
        const eintrag = await env.WF_PUSH.get(k.name, 'json');
        if (!eintrag?.abo) continue;
        if (!istEigen(eintrag.geraet)) { fremd++; continue; }
        try {
          const status = await sendPush(eintrag.abo, nutz, env);
          if (status === 404 || status === 410) { await env.WF_PUSH.delete(k.name); await aboIndexVerwerfen(env); weg++; }
          else if (status < 300) ok++;
        } catch { /* ein totes Abo darf den Rest nicht aufhalten */ }
      }
      return json({ ok, entfernt: weg, uebersprungen: fremd }, 200, origin);
    }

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

    /* ── Amtliche Warnungen im Ausland (MeteoAlarm) ───────────
       In Deutschland kommen die Warnungen vom DWD. Jenseits der Grenze
       schweigt der aber, und genau dort wird eine Wetter-App gebraucht.
       MeteoAlarm ist kein eigener Wetterdienst, sondern das gemeinsame
       Sprachrohr der nationalen Dienste: Was hier ankommt, hat GeoSphere
       Austria, ARSO oder das kroatische DHMZ selbst herausgegeben — die
       amtliche Warnung des jeweiligen Landes, nur in einem einheitlichen
       Format.

       Die App schickt mit, in welchen Warngebieten sie steht; gefiltert
       wird hier, damit aufs Handy nur das Nötige geht. Österreich hat
       gerade über 400 laufende Warnungen — ungefiltert wären das ein paar
       hundert Kilobyte für eine Handvoll Zeilen.

       Kosten: Der Feed-Abruf hängt im Randspeicher von Cloudflare
       (`cacheTtl`), also holt ihn ein Aufruf alle zehn Minuten wirklich.
       Kein einziger KV-Schreibvorgang — das Tageslimit bleibt unberührt. */
    if (url.pathname === '/auslandswarnungen') {
      const MA_LAENDER = {
        AT: 'austria', SI: 'slovenia', HR: 'croatia', IT: 'italy', HU: 'hungary',
        CH: 'switzerland', FR: 'france', ES: 'spain', NL: 'netherlands', BE: 'belgium',
        LU: 'luxembourg', CZ: 'czechia', PL: 'poland', SK: 'slovakia', DK: 'denmark',
        SE: 'sweden', NO: 'norway', FI: 'finland', GR: 'greece', PT: 'portugal',
        IE: 'ireland', RO: 'romania', BG: 'bulgaria', RS: 'serbia', ME: 'montenegro',
        BA: 'bosnia-herzegovina', EE: 'estonia', LV: 'latvia', LT: 'lithuania',
        IS: 'iceland', MT: 'malta', CY: 'cyprus', MD: 'moldova', UA: 'ukraine',
        GB: 'united-kingdom'
      };
      /* Deutschland fehlt mit Absicht: Dafür ist der DWD zuständig, und der
         deutsche MeteoAlarm-Feed ist über acht Megabyte groß. */

      const land = (url.searchParams.get('land') || '').toUpperCase();
      const feed = MA_LAENDER[land];
      if (!feed) return json({ error: 'Für dieses Land gibt es keinen Feed' }, 400, origin);

      /* Warnart und -stufe stecken bei MeteoAlarm nicht im Freitext, sondern
         in zwei festen Kennziffern. Die sind in allen Ländern gleich — also
         lässt sich das Wichtigste auf Deutsch anzeigen, auch wenn Kroatien
         seine Beschreibung nur auf Englisch mitschickt. */
      const ARTEN = {
        1: 'Sturm', 2: 'Schnee und Eis', 3: 'Gewitter', 4: 'Nebel', 5: 'Hitze',
        6: 'Kälte', 7: 'Küste', 8: 'Waldbrand', 9: 'Lawinen', 10: 'Regen',
        11: 'Hochwasser', 12: 'Überflutung', 13: 'Regen und Hochwasser'
      };
      const kenn = (info, name) => {
        const p = (info.parameter || []).find(x => x.valueName === name);
        return p ? String(p.value) : '';
      };

      const gebiete = new Set((url.searchParams.get('gebiete') || '')
        .split('|').map(s => s.trim()).filter(Boolean));

      try {
        const res = await withTimeout(fetch(
          `https://feeds.meteoalarm.org/api/v1/warnings/feeds-${feed}`,
          { headers: { 'Accept': '*/*' }, cf: { cacheTtl: 600, cacheEverything: true } }
        ), 12000);
        if (!res.ok) return json({ error: `MeteoAlarm antwortet ${res.status}` }, 502, origin);
        const daten = await res.json();

        const jetzt = Date.now();
        const gesammelt = new Map();

        for (const eintrag of (daten.warnings || [])) {
          const alarm = eintrag.alert || {};
          if (alarm.status && alarm.status !== 'Actual') continue;
          if (alarm.msgType === 'Cancel') continue;

          const bloecke = alarm.info || [];
          /* Deutsch, wenn das Land es liefert (Österreich, Schweiz), sonst
             Englisch. Die Landessprache hilft hier niemandem weiter. */
          const info = bloecke.find(i => (i.language || '').startsWith('de'))
                    || bloecke.find(i => (i.language || '').startsWith('en'))
                    || bloecke[0];
          if (!info) continue;

          const stufe = parseInt(kenn(info, 'awareness_level'), 10) || 0;
          if (stufe < 2) continue;          // grün heißt „keine Warnung“
          const art = parseInt(kenn(info, 'awareness_type'), 10) || 0;

          const von = Date.parse(info.onset || info.effective || alarm.sent || '') || null;
          const bis = Date.parse(info.expires || '') || null;
          if (bis && bis <= jetzt) continue;

          const treffer = (info.area || [])
            .filter(a => !gebiete.size || gebiete.has(a.areaDesc))
            .map(a => a.areaDesc);
          if (!treffer.length) continue;

          /* Dieselbe Warnung kommt für jedes Gebiet einzeln. Zusammenfassen,
             sonst steht in Wien dieselbe Meldung dreiundzwanzigmal. */
          const schluessel = `${art}|${stufe}|${von}|${bis}|${info.event || ''}`;
          const alt = gesammelt.get(schluessel);
          if (alt) { for (const t of treffer) alt.orte.add(t); continue; }

          gesammelt.set(schluessel, {
            orte: new Set(treffer),
            art, artName: ARTEN[art] || 'Wetterwarnung', stufe,
            event: info.event || ARTEN[art] || 'Wetterwarnung',
            headline: info.headline || '',
            description: info.description || '',
            instruction: info.instruction || '',
            start: von, end: bis,
            sprache: (info.language || '').slice(0, 2),
            sender: info.senderName || alarm.sender || ''
          });
        }

        const warnungen = [...gesammelt.values()]
          .map(w => ({ ...w, gebiete: [...w.orte].sort(), orte: undefined }))
          .sort((a, b) => b.stufe - a.stufe || (a.start || 0) - (b.start || 0))
          .slice(0, 40);

        return json({ land, stand: jetzt, warnungen }, 200, origin, 'public, max-age=600');
      } catch (e) {
        return json({ error: `MeteoAlarm nicht erreichbar: ${e.message}` }, 502, origin);
      }
    }

    // ── Regenwarnungen: an- und abmelden ─────────────────────
    if (url.pathname === '/push/key') {
      return json({ key: env.VAPID_PUBLIC }, 200, origin);
    }

    if (url.pathname === '/push/an' && request.method === 'POST') {
      let req;
      try { req = await request.json(); } catch { return json({ error: 'Ungültige Anfrage' }, 400, origin); }
      const { lat, lon, ort, kreis, arten, tz, geraet, nachtruhe } = req || {};
      let abo = req?.abo;
      /* Die eigene iPhone-App meldet sich mit dem Gerätetoken von Apple an
         statt mit einem Web-Push-Abo. Die Adresse baut der Worker selbst:
         Angefragt wird nur Apple, nie ein Server aus der Anfrage. */
      if (abo?.apns) {
        const token = String(abo.apns).toLowerCase();
        if (!/^[0-9a-f]{64,200}$/.test(token) || !APNS_THEMEN.includes(abo.thema)) {
          return json({ error: 'Unvollständiges Abo' }, 400, origin);
        }
        abo = { endpoint: `apns:${token}`, apns: token, thema: abo.thema,
                umgebung: abo.umgebung === 'production' ? 'production' : 'development' };
      } else if (!abo?.endpoint || !abo?.keys?.p256dh || !abo?.keys?.auth) {
        return json({ error: 'Unvollständiges Abo' }, 400, origin);
      }
      if (typeof lat !== 'number' || typeof lon !== 'number') {
        return json({ error: 'Standort fehlt' }, 400, origin);
      }
      /* Nur die echten Push-Dienste der Hersteller. Ohne diese Prüfung könnte
         jemand eine beliebige Adresse eintragen und den Worker Anfragen an
         fremde Server schicken lassen. */
      if (!abo.apns && !istPushDienst(abo.endpoint)) {
        return json({ error: 'Unbekannter Push-Dienst' }, 400, origin);
      }
      if (await zuVieleAnfragen(env, request, 'push', 20, 3600)) {
        return json({ error: 'Zu viele Anmeldungen' }, 429, origin);
      }

      // Beim Ortswechsel wird derselbe Eintrag überschrieben. Den Zeitpunkt
      // der letzten Meldung übernehmen, sonst käme sofort wieder eine.
      const key = aboSchluessel(abo.endpoint);
      const alt = await env.WF_PUSH.get(key, 'json');
      const neu = {
        abo, lat, lon,
        ort: String(ort || '').slice(0, 60),
        kreis: String(kreis || '').slice(0, 80),
        /* Zeitzone des Geräts — ohne sie stünde in der Meldung die
           Weltzeit. Nur ein Name aus der Zeitzonendatenbank ist erlaubt. */
        tz: /^[A-Za-z_+-]+\/[A-Za-z_+\-\/]+$/.test(String(tz || '')) ? tz : 'Europe/Berlin',
        // Was gemeldet werden soll. Regen und Warnungen sind voreingestellt,
        // die Himmelstermine nicht — die will nicht jeder täglich.
        arten: {
          regen: arten?.regen !== false,
          warnungen: arten?.warnungen !== false,
          aufgang: arten?.aufgang === true,
          hoechststand: arten?.hoechststand === true,
          untergang: arten?.untergang === true,
          mondaufgang: arten?.mondaufgang === true
        },
        /* Nachtruhe ist AUS, solange sie niemand einschaltet: Wer nachts
           unterwegs ist, will wissen, dass Regen kommt — und wer schlafen
           will, stellt das Telefon leise. Diese Entscheidung gehört dem
           Gerät, nicht dem Worker. */
        nachtruhe: nachtruhe === true,
        /* Freiwilliger Gerätename. Ein Browser gibt keine Gerätekennung
           heraus — ohne diesen Namen sind zwei iPhones am selben Ort in der
           Übersicht nicht auseinanderzuhalten. Steuerzeichen raus, damit die
           Übersicht lesbar bleibt. Ein leeres Feld löscht den alten Namen. */
        geraet: typeof geraet === 'string'
          ? geraet.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 30)
          : (alt?.geraet || ''),
        seit: alt?.seit || Date.now(),
        gesehen: alt?.gesehen || 0,
        zuletzt: alt?.zuletzt || 0,
        gemeldet: alt?.gemeldet || null,
        warnGemeldet: alt?.warnGemeldet || [],
        himmelGemeldet: alt?.himmelGemeldet || []
      };

      /* Die App meldet ihren Standort bei JEDEM Öffnen nach — damit ein
         Ortswechsel nicht erst beim nächsten Ein- und Ausschalten ankommt.
         Bis hierher wurde dabei jedes Mal geschrieben: Ein Blick in die App
         kostete einen Schreibvorgang, und davon gibt der kostenlose Tarif
         tausend am Tag her. Geschrieben wird deshalb nur noch, wenn sich
         wirklich etwas geändert hat. */
      const unveraendert = alt
        && alt.lat === neu.lat && alt.lon === neu.lon
        && alt.ort === neu.ort && alt.kreis === neu.kreis && alt.tz === neu.tz
        && (alt.geraet || '') === (neu.geraet || '')
        && alt.abo?.endpoint === abo.endpoint
        && !!alt.nachtruhe === neu.nachtruhe
        && JSON.stringify(alt.arten || {}) === JSON.stringify(neu.arten);

      /* „Wann war dieses Gerät zuletzt da?" — die Frage lag bisher offen.
         Angezeigt wurde nur, wann zuletzt eine MELDUNG hinausging; wer
         die App täglich öffnet, aber seit Tagen keinen Regen hatte, sah
         einen wochenalten Stempel und musste ihn zwangsläufig für ein
         Versäumnis der App halten. Der Standort hatte dasselbe Problem:
         Er wird nur bei Änderung geschrieben, also stand dort ein Wert
         ohne Datum — richtig oder Wochen alt, nicht unterscheidbar.

         Warum nicht bei jedem Öffnen stempeln: Genau das war der Grund
         für die Schreibsperre oben — der kostenlose Tarif gibt tausend
         Schreibvorgänge am Tag her. Ein Stempel alle sechs Stunden reicht
         für die Frage völlig und kostet je Gerät höchstens vier davon. */
      const GESEHEN_ABSTAND = 6 * 3600 * 1000;
      const stempelFaellig = Date.now() - (alt?.gesehen || 0) > GESEHEN_ABSTAND;
      if (stempelFaellig) neu.gesehen = Date.now();

      if (!unveraendert || stempelFaellig) {
        await env.WF_PUSH.put(key, JSON.stringify(neu));
        /* Nur wenn wirklich ein Gerät DAZUKOMMT. Die App meldet ihren
           Standort bei jedem Öffnen nach; würde das Verzeichnis dabei
           jedes Mal verworfen, listete die Wache gleich wieder auf — und
           genau die Auflistungen sollen ja weg. */
        if (!alt) await aboIndexVerwerfen(env);
      }
      /* Die App muss wissen, ob der Server wirklich zustellen kann. Solange
         der Apple-Schlüssel fehlt, meldet ihre eigene Wache weiter selbst. */
      return json({ ok: true, geschrieben: !unveraendert || stempelFaellig,
                    ...(abo.apns ? { apns: apnsBereit(env) } : {}) }, 200, origin);
    }

    if (url.pathname === '/push/aus' && request.method === 'POST') {
      let req;
      try { req = await request.json(); } catch { return json({ error: 'Ungültige Anfrage' }, 400, origin); }
      if (!req?.endpoint) return json({ error: 'endpoint fehlt' }, 400, origin);
      await env.WF_PUSH.delete(aboSchluessel(req.endpoint));
      await aboIndexVerwerfen(env);
      return json({ ok: true }, 200, origin);
    }

    // Probelauf, damit man das Einrichten prüfen kann
    if (url.pathname === '/push/test' && request.method === 'POST') {
      let req;
      try { req = await request.json(); } catch { return json({ error: 'Ungültige Anfrage' }, 400, origin); }
      const eintrag = await env.WF_PUSH.get(aboSchluessel(req?.endpoint || ''), 'json');
      if (!eintrag) return json({ error: 'Kein Abo gefunden' }, 404, origin);
      try {
        const status = await sendPush(eintrag.abo, JSON.stringify({
          titel: 'Wetterfunk meldet sich',
          text: `Regenwarnungen für ${eintrag.ort || 'deinen Ort'} sind aktiv.`,
          art: 'test'
        }), env);
        return json({ ok: status < 300, status }, 200, origin);
      } catch (e) {
        return json({ error: e.message }, 500, origin);
      }
    }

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