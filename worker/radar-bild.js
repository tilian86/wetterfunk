/* Wetterfunk-Worker — Radarbild für ganz Deutschland: Abruf beim DWD,
   Vorwärmen der Bilder in R2, nächtliches Aufräumen und Vorwärmen des
   Regenverlaufs für die Abo-Orte. Aus worker.js hierher verschoben. */

import { aboEintraege } from './abos.js';
import { withTimeout } from './grundlagen.js';

/* Das Deutschland-Bild beim DWD holen: fester Kasten, 1024 x 1396 (eine
   Zelle je Kilometer), mit derselben Rückfalllogik wie die Kachelabrufe.
   Gemessen: 141 KB, kalt 7-9 s — aber eben nur EINMAL je Zeitschritt. */
const DE_BBOX = '612257,5942074,1725452,7459517';

export async function deutschlandBild(zeit) {
  const u = 'https://maps.dwd.de/geoserver/dwd/wms?service=WMS&version=1.1.1' +
    '&request=GetMap&layers=dwd%3ARadar_rv_product_1x1km_ger&srs=EPSG%3A3857' +
    '&format=image%2Fpng&transparent=true&styles=' +
    `&bbox=${DE_BBOX}&width=1024&height=1396&time=${encodeURIComponent(zeit)}`;
  for (let versuch = 0; versuch < 2; versuch++) {
    try {
      const r = await withTimeout(fetch(u, { cf: { cacheTtl: 300, cacheEverything: true } }), 20000);
      if (r.ok && /image\/png/i.test(r.headers.get('content-type') || '')) {
        return await r.arrayBuffer();
      }
    } catch { /* zweiter Versuch */ }
    await new Promise((x) => setTimeout(x, 1200));
  }
  return null;
}

/* Beim Fünf-Minuten-Lauf den frischen Analyse-Schritt nach R2 legen: Dann
   trifft schon der ERSTE Nutzer eines Schritts auf das fertige Bild und
   niemand wartet je auf den kalten DWD-Abruf der Vergangenheit. */
export async function radarBildVorwaermen(env, erzwingen = false) {
  const takt = Math.floor(Date.now() / 300000) * 300000 - 300000;   // letzter fertiger Schritt
  const zeit = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '.000Z');

  // Die Analyse immer — sie ist danach für immer gültig
  if (!(await env.RADAR_BILDER.head(`bild/${zeit(takt)}`))) {
    const daten = await deutschlandBild(zeit(takt));
    if (daten) await env.RADAR_BILDER.put(`bild/${zeit(takt)}`, daten);
  }

  /* Die Vorhersageschritte nur, wenn die App in den letzten zwei Stunden
     benutzt wurde — sonst fragte der Cron den DWD rund um die Uhr für
     niemanden. Mit Vorwärmen ist JEDER Schritt der Zeitleiste beim
     Antippen sofort da, wie in der DWD-App. */
  if (!erzwingen) {
    const marke = +(await env.WF_PUSH.get('radar:aktiv') || 0);
    if (Date.now() - marke > 2 * 3600e3) return;
  }

  /* Bis +120 statt +90: Gezählt wird ab dem letzten FERTIGEN Schritt, der
     schon fünf Minuten zurückliegt. Das RV-Produkt reicht bis +120.

     ABER NICHT ALLE AUF EINMAL: 24 Bilder à 141 KB in einem Lauf zu holen
     und in R2 abzulegen sprengte die Cloudflare-Grenzen — gemessen 71
     „exceededResources" an einem Tag bei nur 129 Erfolgen, 37 am Tag davor.
     Jetzt je Lauf ein Sechstel, reihum durchgewechselt. Der Cron läuft alle
     fünf Minuten, nach spätestens einer halben Stunde ist alles gewärmt. */
  const alle = [];
  for (let m = 5; m <= 120; m += 5) alle.push(takt + m * 60000);
  const TEILE = 6;
  const runde = Math.floor(Date.now() / 300000) % TEILE;
  const schritte = alle.filter((_, k) => k % TEILE === runde);

  let i = 0;
  const kette = async () => {
    while (i < schritte.length) {
      const t = schritte[i++];
      const daten = await deutschlandBild(zeit(t));
      if (daten) await env.RADAR_BILDER.put(`fc/${zeit(t)}`, daten);
    }
  };
  await Promise.all([kette(), kette()]);
}

/* Aufräumen: R2 hält 10 GB frei; ein Tag sind rund 40 MB Bilder. Drei Tage
   reichen der App (die Leiste zeigt 2 h) — Älteres fliegt im Nachtlauf. */
export async function radarBilderPutzen(env) {
  const grenze = Date.now() - 3 * 86400e3;
  for (const vorspann of ['bild/', 'fc/']) {
    let cursor;
    do {
      const seite = await env.RADAR_BILDER.list({ prefix: vorspann, cursor });
      const alt = seite.objects.filter((o) => {
        const t = Date.parse(o.key.slice(vorspann.length));
        return isFinite(t) && t < grenze;
      });
      if (alt.length) await env.RADAR_BILDER.delete(alt.map((o) => o.key));
      cursor = seite.truncated ? seite.cursor : null;
    } while (cursor);
  }
}


/* Den Punktverlauf im Voraus rechnen lassen, damit der Nutzer nie auf die
   35 DWD-Abfragen wartet (gemessen 3 bis 8 Sekunden).

   Bewusst ueber einen HTTP-Aufruf an den eigenen Worker statt als
   Funktionsaufruf: So bekommt die schwere Arbeit ein EIGENES
   Unteranfrage-Budget und eigene Rechenzeit. Im Cron selbst gerechnet
   haette sie genau die Grenze gesprengt, an der das Bild-Vorwaermen schon
   einmal gescheitert ist (71 "exceededResources" an einem Tag). Der Cron
   zahlt so nur eine Unteranfrage je Standort. */
export async function verlaufVorwaermen(env) {
  const liste = { keys: await aboEintraege(env) };
  const orte = new Map();
  for (const k of liste.keys.slice(0, 4)) {
    const e = await env.WF_PUSH.get(k.name, 'json');
    if (!e || typeof e.lat !== 'number' || typeof e.lon !== 'number') continue;
    orte.set(`${e.lat.toFixed(3)},${e.lon.toFixed(3)}`, e);
  }
  for (const e of orte.values()) {
    await fetch('https://wetterfunk.florian-s-thiel.workers.dev/dwdverlauf'
      + `?lat=${e.lat.toFixed(3)}&lon=${e.lon.toFixed(3)}`,
      { headers: { Origin: 'https://tilian86.github.io' } }).catch(() => {});
  }
}
