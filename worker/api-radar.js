/* Wetterfunk-Worker — Radar-Routen: /dwdbild (Deutschland-Radarbild),
   /dwdradar (Radarwert am Ort) und /dwdverlauf (Regenverlauf).
   Aus worker.js hierher verschoben. */

import { cors, json, withTimeout, zuVieleAnfragen } from './grundlagen.js';
import { deutschlandBild, radarBildVorwaermen } from './radar-bild.js';
import { brightSkyVerlauf } from './radar-punkt.js';

// Wann diese Instanz das Radar zuletzt vorgewärmt hat (siehe /dwdbild)
let radarWarmZuletzt = 0;

export async function handleRadarApi(request, env, ctx, url, origin) {
  /* ── DWD-Radarbild (1 km) durchreichen ────────────────────
     Der Kartendienst des DWD ist zeitweise sehr langsam oder antwortet mit
     500. Über den Worker gepuffert wird daraus ein stabiler Abruf: gleiche
     Bildausschnitte kommen fünf Minuten lang aus dem Zwischenspeicher. */
  /* ── EIN Deutschland-Bild je Fünf-Minuten-Schritt ─────────
     Kacheln einzeln beim DWD zu holen hieß: jede Ansicht, jeder Nutzer,
     jeder Zoom eine eigene teure Anfrage (kalt 3-14 s). Hier ist der
     Schlüssel für ALLE gleich — nur der Zeitstempel. Vergangene Schritte
     ändern sich nie und liegen dauerhaft in R2; damit zahlt weltweit
     genau EINER pro Schritt den kalten DWD-Abruf, alle danach bekommen
     das Bild in Millisekunden. Die App schneidet ihre Kacheln selbst. */
  if (url.pathname === '/dwdbild') {
    const zeit = url.searchParams.get('time') || '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(\.000)?Z$/.test(zeit)) {
      return json({ error: 'time fehlt oder ist ungültig' }, 400, origin);
    }
    const ms = Date.parse(zeit);
    // RV reicht 2 h zurück ohne Grenze (R2 hält 3 Tage) und 2 h voraus
    if (!isFinite(ms) || ms > Date.now() + 2 * 3600e3) {
      return json({ error: 'Zeitpunkt außerhalb des Fensters' }, 400, origin);
    }
    const vergangen = ms <= Date.now() - 5 * 60000;
    const kopf = (maxAge, dauerhaft) => ({
      ...cors(origin),
      'content-type': 'image/png',
      'cache-control': `public, max-age=${maxAge}${dauerhaft ? ', immutable' : ''}`
    });

    /* Nutzungsmarke für den Cron: Solange die App in den letzten zwei
       Stunden Radarbilder wollte, wärmt er auch die Vorhersageschritte
       vor. Geschrieben wird höchstens einmal je Stunde — das KV-Kontingent
       (1000 Schreibvorgänge/Tag frei) bleibt praktisch unberührt. */
    ctx.waitUntil((async () => {
      const marke = +(await env.WF_PUSH.get('radar:aktiv') || 0);
      // Stündlich genügt: Der Cron fragt nur, ob es in den letzten zwei Stunden war
      if (Date.now() - marke > 60 * 60000) {
        await env.WF_PUSH.put('radar:aktiv', String(Date.now()));
      }
      /* Nach einer Pause hat der Cron nichts vorgewärmt — die Zeitleiste
         wäre also genau dann kalt, wenn jemand sie zuerst antippt
         (gemessen 2,8 bis 9,3 s je Schritt). Deshalb hier sofort selbst
         anstoßen, statt bis zu fünf Minuten auf den nächsten Cron zu
         warten. Höchstens alle vier Minuten, damit sich die Läufe nicht
         überlappen. */
      /* Seit dem 2. November holt die iPhone-App (Widget, Regenwache)
         auch im Hintergrund Bilder, Tag und Nacht. Mit einer KV-Marke je
         Anstoß kostete das bis zu 360 der 1000 freien Schreibvorgänge am
         Tag. Die Marke lebt deshalb im Speicher der Instanz; KV dient nur
         frischen Instanzen als Anhalt und wird höchstens alle 30 Minuten
         geschrieben. Der Cache wäre die naheliegende Wahl, wirkt auf
         workers.dev aber nicht. Doppelte Läufe zweier Instanzen sind
         harmlos, nur unnötig. */
      if (Date.now() - radarWarmZuletzt > 4 * 60000) {
        const gemerkt = +(await env.WF_PUSH.get('radar:warm') || 0);
        radarWarmZuletzt = Math.max(radarWarmZuletzt, gemerkt);
        if (Date.now() - radarWarmZuletzt > 4 * 60000) {
          radarWarmZuletzt = Date.now();
          if (Date.now() - gemerkt > 30 * 60000) {
            await env.WF_PUSH.put('radar:warm', String(radarWarmZuletzt));
          }
          await radarBildVorwaermen(env, true);
        }
      }
    })().catch(() => {}));

    /* Getrennte Ablagen: bild/ hält die endgültige Analyse (für immer
       gültig), fc/ die Vorhersage des jüngsten Rechenlaufs. Läge beides
       unter einem Schlüssel, bekäme man für einen vergangenen Zeitpunkt
       womöglich die alte VORHERSAGE statt der Messung. */
    if (vergangen) {
      const da = await env.RADAR_BILDER.get(`bild/${zeit}`);
      if (da) return new Response(da.body, { headers: kopf(86400, true) });
    } else {
      const fc = await env.RADAR_BILDER.get(`fc/${zeit}`);
      /* Vorhandenes SOFORT ausliefern und bei Bedarf im Hintergrund
         erneuern. Eine harte Frischegrenze war hier falsch: Sie war
         enger als die Laufzeit des Crons, und ein knapp herausgefallener
         Schritt kostete den Nutzer wieder 8 bis 23 Sekunden — genau das,
         was das Vorwärmen verhindern soll. Jetzt wartet niemand mehr auf
         den DWD; das Bild ist höchstens einen Rechenlauf alt, und der
         nächste Abruf bekommt die frische Fassung. */
      const alterMin = fc ? (Date.now() - fc.uploaded.getTime()) / 60000 : Infinity;
      if (fc && alterMin < 20) {
        if (alterMin > 5) {
          ctx.waitUntil((async () => {
            const neu = await deutschlandBild(zeit);
            if (neu) await env.RADAR_BILDER.put(`fc/${zeit}`, neu);
          })().catch(() => {}));
        }
        return new Response(fc.body, { headers: kopf(120, false) });
      }
    }

    const daten = await deutschlandBild(zeit);
    if (!daten) return json({ error: 'DWD liefert dieses Bild nicht' }, 502, origin);
    ctx.waitUntil(env.RADAR_BILDER.put(
      vergangen ? `bild/${zeit}` : `fc/${zeit}`, daten.slice(0)));
    return new Response(daten, { headers: kopf(vergangen ? 86400 : 120, vergangen) });
  }

  if (url.pathname === '/dwdradar') {
    const bbox = url.searchParams.get('bbox') || '';
    /* Untergrenze 64 statt 256: Die App fragt jetzt EIN Pixel je
       Radarzelle an (1 km) und glättet selbst beim Vergrößern — bei
       einem 30-km-Ausschnitt sind das 30 Pixel, nicht 256. */
    const px = Math.min(1024, Math.max(64, +url.searchParams.get('px') || 512));
    if (!/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/.test(bbox)) {
      return json({ error: 'bbox fehlt oder ist ungültig' }, 400, origin);
    }

    /* Zwei Produkte des DWD:
       · ohne `time`  → Niederschlagsradar, das aktuelle Messbild
       · mit  `time`  → RV-Komposit „Analyse und Vorhersage", 1 km, im
                        Fünf-Minuten-Takt, rund 90 Minuten voraus.
       Das RV-Produkt ist der Grund, warum die App den Regenzug jetzt
       minutengenau zeigen kann statt in Viertelstundenschritten. */
    const zeit = url.searchParams.get('time') || '';
    const zeitOk = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(\.000)?Z$/.test(zeit);
    if (zeit && !zeitOk) return json({ error: 'time ungültig' }, 400, origin);

    const wms = (ebene, zeitStr) => 'https://maps.dwd.de/geoserver/dwd/wms?service=WMS&version=1.1.1' +
      `&request=GetMap&layers=${ebene}&srs=EPSG%3A3857` +
      `&format=image%2Fpng&transparent=true&styles=&bbox=${bbox}&width=${px}&height=${px}` +
      (zeitStr ? `&time=${encodeURIComponent(zeitStr)}` : '');

    /* Notnagel: Das Messbild („Niederschlagsradar") fiel am 19.08. stunden-
       lang mit 500ern aus — größenunabhängig, ein DWD-Problem. Das RV-
       Produkt lief dabei ungestört weiter, und sein Analyse-Schritt trägt
       dieselben Daten. Deshalb: Scheitert das Messbild, die letzten drei
       Fünf-Minuten-Schritte des RV-Produkts durchprobieren, statt dem
       Nutzer ein leeres Jetzt-Bild zu zeigen. */
    const kandidaten = zeitOk
      ? [wms('dwd%3ARadar_rv_product_1x1km_ger', zeit)]
      : (() => {
          const takt = Math.floor(Date.now() / 300000) * 300000;
          const rv = (ms) => wms('dwd%3ARadar_rv_product_1x1km_ger',
            new Date(ms).toISOString().replace(/\.\d{3}Z$/, '.000Z'));
          return [wms('dwd%3ANiederschlagsradar', ''),
                  rv(takt), rv(takt - 300000), rv(takt - 600000)];
        })();

    try {
      let res = null;
      for (const ziel of kandidaten) {
        try {
          /* Vergangene Zeitpunkte ändern sich NIE — ein Radarbild von
             vor einer Stunde ist morgen noch dasselbe. Die bisherigen
             fünf Minuten für alles waren der Grund, warum die Zeitleiste
             dauernd neu beim DWD anfragte. Gemessen: eine kalte Anfrage
             mit Zeitstempel kostet den DWD 7 bis 14 Sekunden, eine warme
             0,12. Also: Vergangenes einen Tag halten, nur das laufende
             Bild kurz. */
          const alterMin = zeitOk ? (Date.now() - Date.parse(zeit)) / 60000 : 0;
          const ttl = alterMin > 12 ? 86400 : 300;
          res = await withTimeout(
            fetch(ziel, { cf: { cacheTtl: ttl, cacheEverything: true } }), 12000);
          if (res.ok && /image\/png/i.test(res.headers.get('content-type') || '')) break;
        } catch { res = null; }
        res = res && null;
      }
      if (!res) {
        return json({ error: 'DWD liefert derzeit kein Radarbild' }, 502, origin);
      }
      const alterMin = zeitOk ? (Date.now() - Date.parse(zeit)) / 60000 : 0;
      const maxAge = alterMin > 12 ? 86400 : 300;
      return new Response(res.body, {
        headers: {
          ...cors(origin),
          'content-type': 'image/png',
          /* `immutable` nur für Vergangenes — das Jetzt-Bild ändert
             sich alle fünf Minuten und darf nicht als unveränderlich
             ausgezeichnet werden. */
          'cache-control': `public, max-age=${maxAge}`
            + (maxAge > 300 ? ', immutable' : '')
        }
      });
    } catch {
      return json({ error: 'DWD zu langsam' }, 504, origin);
    }
  }

  /* ── Regenverlauf für einen Punkt ─────────────────────────
     Der DWD kann aus dem RV-Komposit den Wert an einer Koordinate
     herausgeben — für jeden Fünf-Minuten-Schritt, gemessen wie
     vorhergesagt. Damit lässt sich sagen: „Bei dir fängt es um 06:35 an",
     statt nur ein Regengebiet auf der Karte zu zeigen.

     Die Einheit ist Millimeter je fünf Minuten; mal zwölf ergibt die
     gewohnte Angabe in mm/h. Werte um -0.001 bedeuten „kein Echo". */
  if (url.pathname === '/dwdverlauf') {
    const lat = +url.searchParams.get('lat');
    const lon = +url.searchParams.get('lon');
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return json({ error: 'lat/lon fehlen' }, 400, origin);
    }
    // Nur Deutschland und Umgebung — anderswo gibt es kein Komposit
    if (lat < 46.5 || lat > 56 || lon < 4.5 || lon > 16.5) {
      return json({ error: 'außerhalb der Radarabdeckung' }, 404, origin);
    }
    if (await zuVieleAnfragen(env, request, 'punkt', 120, 3600)) {
      return json({ error: 'Zu viele Anfragen' }, 429, origin);
    }

    /* Fertigen Verlauf aus R2, wenn er frisch ist. Die Berechnung kostet
       rund 35 DWD-Abfragen und gemessen 3 bis 8 Sekunden — pro
       Fuenf-Minuten-Schritt lohnt sie sich genau einmal. Der Cron stoesst
       sie im Voraus an, sodass der Nutzer den fertigen Stand vorfindet. */
    const vKey = `verlauf/${lat.toFixed(3)},${lon.toFixed(3)}`;
    // Prüfschalter: ?quelle=brightsky überspringt DWD und Zwischenspeicher (Ersatzweg testen)
    const nurErsatz = url.searchParams.get('quelle') === 'brightsky';
    const vDa = nurErsatz ? null : await env.RADAR_BILDER.get(vKey);
    if (vDa && Date.now() - new Date(vDa.uploaded).getTime() < 6 * 60000) {
      return new Response(await vDa.text(), {
        headers: { ...cors(origin), 'content-type': 'application/json',
                   'cache-control': 'public, max-age=120' }
      });
    }

    /* Fünf Minuten Raster für die nächste halbe Stunde, danach zehn: Für
       „fängt es gleich an?" zählt die Minute, für „wie wird der Abend?"
       nicht mehr. Das spart Abrufe für die Umgebungspunkte. */
    const jetzt = Math.floor(Date.now() / 300000) * 300000;
    const schritte = [];
    for (let m = -10; m <= 30; m += 5) schritte.push(jetzt + m * 60000);
    for (let m = 40; m <= 90; m += 10) schritte.push(jetzt + m * 60000);

    /* Eine Radarzelle ist einen Kilometer breit. Ein Sommerschauer ist
       wenige Kilometer groß — ob er genau die eigene Zelle trifft, ist
       Zufall. Gemessen am 1. August: über der Stadtmitte 0,02 mm/h,
       zweieinhalb Kilometer weiter 4,9. Wer draußen steht, wird nass,
       die App sagte „trocken".

       Deshalb zusätzlich vier Punkte im Umkreis von rund 2,5 km. Sie
       werden getrennt gemeldet, nicht mit dem eigenen Wert vermischt:
       „bei dir" und „direkt nebenan" sind zwei verschiedene Aussagen. */
    const RING_KM = 2.5;
    const dLat = RING_KM / 111;
    const dLon = RING_KM / (111 * Math.cos(lat * Math.PI / 180));
    const ring = [[lat + dLat, lon], [lat - dLat, lon],
                  [lat, lon + dLon], [lat, lon - dLon]];
    // Umgebung nur im Nahbereich — weiter draußen ist die Bahn ohnehin unsicher
    const ringBis = jetzt + 15 * 60000;

    const wert = async (pLat, pLon, t) => {
      const zeit = new Date(t).toISOString().replace(/\.\d+Z$/, '.000Z');
      const bb = `${(pLon - 0.05).toFixed(4)},${(pLat - 0.05).toFixed(4)},`
               + `${(pLon + 0.05).toFixed(4)},${(pLat + 0.05).toFixed(4)}`;
      const u = 'https://maps.dwd.de/geoserver/dwd/wms?service=WMS&version=1.3.0'
        + '&request=GetFeatureInfo&layers=dwd:Radar_rv_product_1x1km_ger'
        + '&query_layers=dwd:Radar_rv_product_1x1km_ger&crs=CRS:84'
        + `&bbox=${bb}&width=101&height=101&i=50&j=50`
        + `&info_format=application/json&time=${encodeURIComponent(zeit)}`;
      try {
        /* Vergangene Zeitpunkte aendern sich nie — ein Messwert von vor
           zehn Minuten ist morgen derselbe. Mit pauschal vier Minuten
           wurde jeder Aufruf neu beim DWD geholt: gemessen 5,6 bis 8,2
           Sekunden, reproduzierbar, fuer 539 Byte Antwort. Vergangenes
           gilt jetzt einen Tag, nur Gegenwart und Vorhersage kurz. */
        const alterMin = (Date.now() - t) / 60000;
        const ttl = alterMin > 6 ? 86400 : 240;
        /* Abbrechen statt nur aufgeben (09.11.2026): Ein Worker hält höchstens
           sechs Verbindungen gleichzeitig offen, die übrigen warten. Ohne
           Abbruch blockierte eine hängende DWD-Abfrage ihren Platz weiter. */
        const ac = new AbortController();
        const wecker = setTimeout(() => ac.abort(), 8000);
        let r;
        try {
          r = await fetch(u, { signal: ac.signal, cf: { cacheTtl: ttl, cacheEverything: true } });
        } finally { clearTimeout(wecker); }
        if (!r.ok) return null;
        const d = await r.json();
        const v = d?.features?.[0]?.properties?.RV_ANALYSIS;
        if (typeof v !== 'number' || v < 0) return 0;
        return +(v * 12).toFixed(2);                   // mm/5min → mm/h
      } catch { return null; }
    };

    const holen = async (t) => {
      const eigen = await wert(lat, lon, t);
      if (eigen == null) return null;
      if (t > ringBis) return { t, mm: eigen };
      const rund = (await Promise.all(ring.map(([a, b]) => wert(a, b, t))))
        .filter(x => typeof x === 'number');
      return rund.length
        ? { t, mm: eigen, umfeld: Math.max(...rund) }
        : { t, mm: eigen };
    };

    /* Bright Sky ZUERST anstoßen, damit die eine Abfrage vorn in der
       Warteschlange steht (sechs Verbindungen je Worker): Hinter den 39
       DWD-Abfragen lief sie am 09.11. in ihre eigene Zeitgrenze. */
    /* Dieselbe Abfrage reicht sechs Stunden zurück (28.12.2026): Nur mit dem
       Rückblick kann die App sagen, seit wann es nieselt, und ein Flackern
       von einer Pause unterscheiden. Eine Abfrage bleibt es trotzdem. */
    const zurueck = [];
    for (let m = -360; m < -10; m += 5) zurueck.push(jetzt + m * 60000);
    const brightSky = brightSkyVerlauf(lat, lon, [...zurueck, ...schritte], ringBis, RING_KM);
    const ersatzLaeuft = brightSky.then(v => v && v.filter(x => x.t >= schritte[0]));
    let werte = nurErsatz ? [] : (await Promise.all(schritte.map(holen))).filter(Boolean);
    let quelle = 'DWD RV 1 km';
    if (werte.length < schritte.length) {
      /* 09.11.2026: Der DWD-Kartendienst war zeitweise zu langsam für die
         rund 39 Einzelabfragen → 502 oder Lücken (Reutlingen: 8 von 15 nach
         12 s), und die App fiel still auf das Modell zurück: „ein paar
         Tropfen in 117 Minuten", während es in Hirschau mit 1,5 mm/h
         regnete. Bright Sky gibt dasselbe RV-Produkt als Raster heraus —
         mit EINER Abfrage. Fehlende Schritte kommen von dort. */
      const ersatz = await ersatzLaeuft;
      if (ersatz?.length) {
        const da = new Set(werte.map(w => w.t));
        const dazu = ersatz.filter(e => !da.has(e.t));
        if (dazu.length) {
          quelle = werte.length ? 'DWD RV 1 km (Lücken über Bright Sky)' : 'DWD RV 1 km (über Bright Sky)';
          werte = [...werte, ...dazu].sort((a, b) => a.t - b.t);
        }
      }
    }
    if (werte.length < schritte.length / 2) {
      return json({ error: 'DWD antwortet nicht vollständig' }, 502, origin);
    }
    /* Der Rückblick ist eine Zugabe: Trödelt Bright Sky noch, wenn der DWD
       schon fertig ist, geht die Antwort nach zwei Sekunden ohne ihn hinaus. */
    const frueher = ((await Promise.race([brightSky,
      new Promise(ok => setTimeout(() => ok(null), 2000))])) || [])
      .filter(x => x.t < schritte[0]).map(({ t, mm }) => ({ t, mm }));
    const koerper = JSON.stringify({ punkte: werte, ...(frueher.length ? { frueher } : {}),
                                     einheit: 'mm/h', umkreisKm: RING_KM, quelle });
    if (!nurErsatz) ctx.waitUntil(env.RADAR_BILDER.put(vKey, koerper));
    return new Response(koerper, {
      headers: { ...cors(origin), 'content-type': 'application/json',
                 'cache-control': 'public, max-age=120' }
    });
  }

  return null;
}
