/* Wetterfunk-Worker — Regenwache: läuft im Zeitplan über alle Abos,
   holt Vorhersage, Radar und Warnungen und verschickt Meldungen.
   Aus worker.js hierher verschoben; Schwellen und Abstände unverändert. */

import { aboEintraege, aboIndexVerwerfen } from './abos.js';
import { entscheide, himmelMelden, ladeWarnungen, nachtruheAktiv, warnungBrauchtHoehe, warnungenMerken, warnungenStill, warnungMelden } from './meldungen.js';
import { apnsBereit, sendPush } from './push.js';
import { imRadargebiet, RADAR_AB_RISIKO, RADAR_NAHE, RADAR_NASS, RADAR_PRO_LAUF, radarLage, radarVorposten, radarWert } from './radar-punkt.js';
import { ortsHoehe, regenLage } from './regenlage.js';

const MIN_ABSTAND    = 20 * 60000;   // Nie öfter als alle 20 Minuten irgendetwas melden


export async function regenPruefen(env) {
  const liste = { keys: await aboEintraege(env) };
  if (!liste.keys.length) return;

  // Amtliche Warnungen einmal für alle holen, nicht je Abo
  const warnungen = await ladeWarnungen();

  /* Zwei Geräte am selben Ort sollen nicht zwei Radarabfragen auslösen —
     auf zwei Kilometer gerundet ist es derselbe Schauer. Der Vorrat begrenzt,
     wie viele verschiedene Orte je Durchgang aufs Radar dürfen. */
  const radarSpeicher = new Map();
  let radarVorrat = RADAR_PRO_LAUF;
  /* Der Vorposten-Blick je Ort, einmal je Durchgang — zwei Geräte am
     selben Ort teilen sich die Beobachtung. */
  const vorposten = new Map();

  /* Cloudflare erlaubt 50 ausgehende Anfragen je Durchgang. Fest verplant
     sind: eine für die Warnungen, je Gerät eine für das Modell und im
     Zweifel eine für die Meldung selbst. Was übrig bleibt, gehört dem
     Radar — ein Vorposten kostet 1 (jetzt) oder 2 (mit Trend +30 Min),
     eine Gegenprobe vor dem Senden 5 bis 10, ein voller Blick 20.

     Vorher stand hier nur „höchstens zwei Orte". Das reichte, solange nur
     der teure Blick am Radar hing; mit dem Vorposten je Gerät wäre die
     Grenze ab dem fünften Gerät gerissen — und zwar stillschweigend, denn
     Cloudflare wirft die überzähligen Anfragen einfach weg. */
  /* Fünf Anfragen bleiben für den Radar-Ersatz frei (Bright Sky, höchstens
     eine je Punkt: Mitte + vier im Ring), falls der DWD nicht antwortet. */
  const radarBudget = Math.max(0, 41 - 2 * liste.keys.length);
  let radarAusgegeben = 0;
  const reichtFuer = (n) => radarAusgegeben + n <= radarBudget;

  /* ── Wach-Journal ─────────────────────────────────────────
     Der Prüflauf maß bisher nur das Modell — den 5. August (Regen ohne
     Meldung) hätte er nie bemerkt. Hier schreibt der Wächter deshalb mit,
     was das Radar am Ort sah (nur bei Änderung nass/trocken) und was
     gemeldet oder unterdrückt wurde. Nachts rechnet meldungsBilanz daraus
     die einzige Zahl, die für den Nutzer zählt: Wurde gemeldet, wenn es
     regnete — und regnete es, wenn gemeldet wurde? Ein Schlüssel je Tag
     (Ortszeit), höchstens eine Schreibaktion je Durchgang. */
  const wachTag = new Intl.DateTimeFormat('en-CA',
    { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
  const journal = (await env.WF_PUSH.get(`wach:${wachTag}`, 'json')) || { eintraege: [] };
  let journalNeu = false;
  const merke = (o, art, extra = {}) => {
    if (art === 'obs') {
      // Nur Übergänge festhalten — sonst schriebe jeder trockene Tag 288-mal
      for (let i = journal.eintraege.length - 1; i >= 0; i--) {
        const e = journal.eintraege[i];
        if (e.o === o && e.art === 'obs') {
          if (e.nass === extra.nass) return;
          break;
        }
      }
    }
    journal.eintraege.push({ t: Date.now(), o, art, ...extra });
    if (journal.eintraege.length > 500) journal.eintraege = journal.eintraege.slice(-500);
    journalNeu = true;
  };

  for (const eintragMeta of liste.keys) {
    const eintrag = await env.WF_PUSH.get(eintragMeta.name, 'json');
    if (!eintrag) continue;
    // App-Abo ohne Apple-Schlüssel: zustellen ginge nicht, also gar nicht erst rechnen
    if (eintrag.abo?.apns && !apnsBereit(env)) continue;
    const arten = eintrag.arten || { regen: true, warnungen: true };
    /* Stille Nachträge am Abo (Warnung verlängert, Ortshöhe gelernt) werden
       erst am Ende geschrieben — zweimal denselben Schlüssel binnen einer
       Sekunde lehnt der KV-Speicher ab. */
    let nachtrag = false;

    try {
      let meldung = null;
      let regenlage = null;
      const ortKey = typeof eintrag.lat === 'number'
        ? `${eintrag.lat.toFixed(2)},${eintrag.lon.toFixed(2)}` : '?';

      /* Amtliche Warnungen haben Vorrang: Ein Unwetter ist wichtiger als die
         Ankündigung von Nieselregen. */
      if (arten.warnungen && warnungen) {
        /* Manche Warnungen gelten nur oberhalb einer Höhe. Die Ortshöhe wird
           einmal je Standort geholt und am Abo gemerkt. */
        let hoehe = null;
        if (typeof eintrag.lat === 'number' && warnungBrauchtHoehe(warnungen, eintrag)) {
          // Feiner als ortKey: In Tübingen liegen auf einem Kilometer 150 Höhenmeter
          const genau = `${eintrag.lat.toFixed(3)},${eintrag.lon.toFixed(3)}`;
          if (eintrag.hoehe?.o === genau) {
            hoehe = eintrag.hoehe.m;
          } else {
            radarAusgegeben += 1;
            hoehe = await ortsHoehe(eintrag.lat, eintrag.lon);
            if (hoehe !== null) { eintrag.hoehe = { o: genau, m: hoehe }; nachtrag = true; }
          }
        }
        meldung = warnungMelden(warnungen, eintrag, hoehe);
        const still = warnungenStill(warnungen, eintrag, hoehe);
        if (still.length) {
          eintrag.warnGemeldet = warnungenMerken(eintrag.warnGemeldet, still);
          nachtrag = true;
        }
      }
      /* Himmelstermine vor dem Regen: Ein Sonnenaufgang lässt sich nicht
         nachholen, eine Regenmeldung schon — die gilt für zwei Stunden. */
      if (!meldung) meldung = himmelMelden(eintrag);
      if (!meldung && arten.regen) {
        const lage = regenlage = await regenLage(eintrag.lat, eintrag.lon);
        if (lage) {
          /* Das Modell schweigt, aber es ist Schauerlage: Dann entscheidet
             das Radar. Genau hier lag der Fall vom 1. August — das Gitter
             hatte nichts, über der Stadt ging ein Schauer nieder. */
          const stillJetzt = !lage.laeuft
            && (!lage.naechste || lage.naechste.start - Date.now() > 30 * 60000);
          /* Zwei Wege zum Radar: Das Modell hält Regen für möglich — oder
             der Vorposten meldet, dass es bereits fällt.

             Der Vorposten schaut seit dem 4. Oktober bei JEDEM Durchgang auf
             die eigene Zelle, nicht mehr nur, wenn das Modell schweigt.
             Grund ist die Bilanz: Sie kann eine Ankündigung nur beurteilen,
             wenn danach eine Beobachtung vorliegt — und genau dann, wenn
             das Modell „Regen in 20 Minuten" oder „Niesel jetzt" sagte,
             schaute niemand aufs Radar. 67 von 108 Ankündigungen (62 %)
             blieben so im September unbewertet, darunter am 1. Oktober eine
             Kette von sieben Ankündigungen zwischen 13:40 und 16:55 Uhr für
             Regen, den das Radar erst um 21:25 Uhr sah. Ob das Fehlalarme
             waren, lässt sich aus dem Journal nicht mehr sagen. Ein Abruf je
             Ort und Durchgang (nicht je Gerät) schließt die Lücke; der
             Trend-Blick (+30 Min) bleibt dem Fall vorbehalten, in dem das
             Modell nichts sieht und sonst niemand nachschaut. */
          let radarNoetig = false, obsErfasst = false;
          if (imRadargebiet(eintrag.lat, eintrag.lon)) {
            const mitTrend = stillJetzt && (lage.risiko ?? 0) < RADAR_AB_RISIKO;
            let vp = vorposten.get(ortKey);
            if (vp === undefined && reichtFuer(mitTrend ? 2 : 1)) {
              radarAusgegeben += mitTrend ? 2 : 1;
              vp = await radarVorposten(eintrag.lat, eintrag.lon, mitTrend);
              vorposten.set(ortKey, vp);
            }
            if (vp) {
              lage.radarJetzt = vp.nun;        // nur für den Text der Entwarnung
              merke(ortKey, 'obs', { nass: vp.nun >= RADAR_NASS,
                                     mm: Math.round(vp.nun * 100) / 100 });
              obsErfasst = true;
            }
            if (stillJetzt) {
              radarNoetig = (lage.risiko ?? 0) >= RADAR_AB_RISIKO
                || (!!vp && (vp.nun >= RADAR_NASS || (vp.gleich ?? 0) >= RADAR_NAHE));
            } else if (!lage.laeuft && vp && vp.nun >= RADAR_NASS) {
              /* Das Modell sagt „gleich Regen", das Radar misst ihn schon.
                 Bisher blieb hier das Modell allein am Zug — die Gegenprobe
                 fragt bei einer Ankündigung nur, ob es zum Beginn nass ist,
                 und das war es ja. So ging am 8. Oktober um 12:11 Uhr
                 „Regen in … Min." hinaus, während das Radar 4 mm/h maß, und
                 am 9. Oktober um 16:41 Uhr dasselbe mitten in zwei Stunden
                 Dauerregen. Jetzt übernimmt das Radar die Lage: Es regnet,
                 also kommt „Regen bis etwa …" oder „hält an" — oder bei
                 Tropfen gar nichts. */
              radarNoetig = true;
            }
          }
          if (radarNoetig) {
            const schluessel = ortKey;
            if (!radarSpeicher.has(schluessel) && radarVorrat > 0 && reichtFuer(20)) {
              radarVorrat--;
              radarAusgegeben += 20;
              radarSpeicher.set(schluessel,
                await radarLage(eintrag.lat, eintrag.lon, eintrag.tz));
            }
            const rl = radarSpeicher.get(schluessel);
            if (rl && !obsErfasst) merke(ortKey, 'obs', { nass: !!rl.laeuft });
            if (rl && (rl.laeuft || rl.naechste)) {
              lage.laeuft = rl.laeuft;
              /* Die spätere Phase des Modells bleibt stehen, wenn das Radar
                 keine eigene hat — sie liefert das „ab 16:30 wieder" am Ende
                 der Meldung, und so weit voraus sieht das Radar nicht. */
              lage.naechste = rl.naechste || lage.naechste;
              /* Eine Modell-Phase, die mitten im gemessenen Regen beginnt,
                 ist dieselbe Phase — „Regen bis 16:50 · ab 16:45 wieder"
                 wäre Unsinn. Nur was nach dem Ende kommt, bleibt stehen. */
              if (lage.laeuft && lage.naechste
                  && (lage.laeuft.offen || lage.naechste.start <= lage.laeuft.ende)) {
                lage.naechste = null;
              }
              lage.quelle = 'radar';
            }
          }
          meldung = entscheide(lage, eintrag);
          // Woher die Zahl kommt, gehört in die Meldung — sie widerspricht der App sonst
          if (meldung && lage.quelle === 'radar' && meldung.art !== 'vorbei') {
            meldung.text = `${meldung.text} · Radar`;
          }
        }
      }
      if (!meldung) continue;

      /* Nachtruhe, falls für dieses Gerät eingeschaltet: zwischen 23 und 6
         Uhr schweigt alles — außer einer amtlichen Unwetterwarnung ab Stufe
         3. Wer nachts gar nichts hören will, schaltet die Meldungen ganz aus
         oder das Telefon leise; ein Unwetter ist der eine Fall, in dem
         Wecken richtig ist. Genau so steht es auch im Schalter. */
      if (nachtruheAktiv(eintrag) && !meldung.dringend) continue;

      /* Warnungen dürfen die Ruhefrist durchbrechen — bei Unwetter zählt
         Zeit. Himmelstermine ebenfalls: Sie kommen höchstens einmal am Tag
         und wären zwanzig Minuten später wertlos. */
      if (meldung.art !== 'warnung' && meldung.art !== 'himmel'
          && Date.now() - (eintrag.zuletzt || 0) < MIN_ABSTAND) continue;

      /* ── Gegenprobe vor dem Senden ──────────────────────
         Eine Regenmeldung aus dem MODELL muss erst am Radar vorbei: „Es
         regnet" wird nur gesendet, wenn es am Ort wirklich nass ist; eine
         Ankündigung mit unter 45 Minuten Vorlauf nur, wenn das Radar zum
         Startzeitpunkt (und zehn Minuten danach) etwas sieht — so weit
         voraus ist das Radar verlässlicher als jedes Modell. Das ist die
         andere Hälfte des Versprechens: nicht nur melden, wenn das Modell
         blind war, sondern auch schweigen, wenn es Gespenster sieht. Wer
         dreimal grundlos aufs Handy schaut, glaubt der vierten Meldung
         nicht mehr.
         Meldungen, deren Zahlen schon vom Radar stammen, sind geprüft.
         Antwortet der DWD nicht (null), wird gesendet: Das Radar darf
         Meldungen verhindern, sein Ausfall darf es nicht. */
      if (regenlage && regenlage.quelle !== 'radar'
          && ['ende', 'haelt', 'start'].includes(meldung.art)
          && imRadargebiet(eintrag.lat, eintrag.lon)) {
        let zeiten = null;
        if (meldung.art !== 'start') {
          zeiten = [Math.floor(Date.now() / 300000) * 300000];
        } else if (regenlage.naechste
                   && regenlage.naechste.start - Date.now() <= 90 * 60000) {
          /* 90 statt 45 Minuten: So weit sieht das RV-Radar voraus, und die
             beiden einzigen Fehlalarme seit Journalstart (16.08.) waren
             Ankündigungen. Der Handel ist bewusst: Widerspricht das Radar
             einer frühen Ankündigung zu Unrecht, kommt die Meldung beim
             nächsten Durchgang mit kürzerem Vorlauf trotzdem — später, aber
             richtig, statt früh und falsch. Ob Unterdrückungen zu Unrecht
             geschahen, zählt die Bilanz ohnehin mit (unterdruecktFalsch). */
          const start = Math.floor(regenlage.naechste.start / 300000) * 300000;
          zeiten = [start, start + 6e5];
        }
        /* Nicht nur die eigene Zelle fragen, sondern auch das Umfeld.
           Unterdrückt wurde bisher, sobald das Radar an GENAU dieser
           1-km-Zelle trocken meldete — derselbe Zufall, den /dwdverlauf an
           anderer Stelle längst berücksichtigt: Ein Sommerschauer ist wenige
           Kilometer groß, ob er die eigene Zelle trifft, ist Glückssache.
           Gemessen: 69 von 260 Unterdrückungen (26 %) waren falsch — es
           regnete innerhalb einer Dreiviertelstunde doch.

           Jetzt zählt auch ein Treffer im Umkreis von 2,5 km als „nass", und
           unterdrückt wird nur, wenn ringsum alles trocken ist. Reicht das
           Anfragebudget dafür nicht, wird NICHT unterdrückt — im Zweifel
           lieber eine Meldung zu viel als ein verpasster Regen. */
        const RING_KM = 2.5;
        const dLat = RING_KM / 111;
        const dLon = RING_KM / (111 * Math.cos(eintrag.lat * Math.PI / 180));
        const punkte = [[eintrag.lat, eintrag.lon],
                        [eintrag.lat + dLat, eintrag.lon],
                        [eintrag.lat - dLat, eintrag.lon],
                        [eintrag.lat, eintrag.lon + dLon],
                        [eintrag.lat, eintrag.lon - dLon]];
        const kosten = zeiten ? zeiten.length * punkte.length : 0;
        if (zeiten && reichtFuer(kosten)) {
          radarAusgegeben += kosten;
          const werte = await Promise.all(
            zeiten.flatMap(t => punkte.map(([a, b]) => radarWert(a, b, t))));
          const eigen = werte.filter((_, i) => i % punkte.length === 0);
          if (eigen.every(v => typeof v === 'number')) {
            if (meldung.art !== 'start') {
              merke(ortKey, 'obs', { nass: eigen[0] >= RADAR_NASS,
                                     mm: Math.round(eigen[0] * 100) / 100 });
            }
            if (!werte.some(v => typeof v === 'number' && v >= RADAR_NASS)) {
              /* Kein Merker, kein zuletzt-Stempel: Der nächste Durchgang
                 prüft neu. Solange das Modell Gespenster sieht, kostet das
                 eine Anfrage alle fünf Minuten — der Preis der Ruhe. */
              merke(ortKey, 'unterdrueckt', { typ: meldung.art });
              continue;
            }
          }
        }
      }

      const status = await sendPush(eintrag.abo, JSON.stringify({
        titel: meldung.titel, text: meldung.text, art: meldung.art,
        // Eigene Kennung je Termin, damit sich die Meldungen nicht ersetzen
        tag: meldung.tag || `wf-${meldung.art}`
      }), env);

      // 404/410 heißt: Gerät hat das Abo verworfen
      if (status === 404 || status === 410) {
        nachtrag = false;
        await env.WF_PUSH.delete(eintragMeta.name);
        await aboIndexVerwerfen(env);
        continue;
      }
      if (status < 300) {
        eintrag.zuletzt = Date.now();
        if (meldung.art === 'warnung') {
          // Kennungen der gemeldeten Warnungen merken, höchstens 40 Stück
          /* Je Ereignisart ein Eintrag, der ersetzt wird — sonst wächst die
             Liste bei jeder Aktualisierung und die ältesten fallen heraus,
             worauf dieselbe Warnung wieder als neu gälte. */
          eintrag.warnGemeldet = warnungenMerken(eintrag.warnGemeldet, meldung.kennungen);
        } else if (meldung.art === 'himmel') {
          eintrag.himmelGemeldet = [...(eintrag.himmelGemeldet || []), meldung.merker].slice(-12);
        } else {
          eintrag.gemeldet = meldung.merker;
          /* Auch die Entwarnung mitschreiben. „ende" heißt im Journal „es
             regnet bis etwa …", nicht „vorbei" — wie oft „Von oben kommt
             nichts mehr" hinausging, ließ sich bisher nicht nachzählen. */
          if (['start', 'ende', 'haelt', 'vorbei'].includes(meldung.art)) {
            /* Seit dem 25.12.2026 mit angekündigtem Beginn und Quelle: Am
               Heiligabend kamen vier Ankündigungen (20:21 bis 21:36) für einen
               Regen, der um 22:06 Uhr begann. Ob Modell oder Radar den Beginn
               vor sich herschob, stand nirgends. */
            merke(ortKey, 'meldung', { typ: meldung.art,
              ...(meldung.art === 'start'
                ? { ab: meldung.merker?.start, q: regenlage?.quelle || 'modell' } : {}) });
          }
        }
        nachtrag = false;
        await env.WF_PUSH.put(eintragMeta.name, JSON.stringify(eintrag));
      }
    } catch (e) {
      console.log('Prüfung fehlgeschlagen:', eintragMeta.name, e.message);
    } finally {
      if (nachtrag) {
        await env.WF_PUSH.put(eintragMeta.name, JSON.stringify(eintrag))
          .catch(e => console.log('Nachtrag nicht gespeichert:', e.message));
      }
    }
  }

  if (journalNeu) {
    await env.WF_PUSH.put(`wach:${wachTag}`, JSON.stringify(journal),
                          { expirationTtl: 3 * 86400 });
  }
}
