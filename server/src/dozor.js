'use strict';
/**
 * 2026-11-30 (Pali): „daj agentom top skill na riadenie prevádzky, ak je problém nech ho pohotovo riešia“.
 *
 * Agent dozoru prevádzky beží počas ordinačných hodín každých 5 minút priamo na serveri a sleduje živý stav:
 *   – dlhé čakanie na vstup k sestre (oproti termínu alebo príchodu),
 *   – rastúci rad pacientov čakajúcich na lekára,
 *   – ambulanciu, kde čakajú pacienti, ale dlho nikoho nevyvolali,
 *   – pacienta „v ambulancii“ podozrivo dlho (zabudnuté ukončenie),
 *   – odpojenú obrazovku (TV) alebo tablet.
 * Pri probléme hneď pošle do Teams upozornenie s konkrétnym odporúčaním (pravidlá riadenia toku pacientov – bez Claude,
 * aby to bolo okamžité a zadarmo). Každý druh problému najviac raz za hodinu a najviac 12 upozornení za deň.
 * Agent nič nemení – len upozorní a navrhne. Upozornenie obsahuje len počty, minúty a názvy ambulancií, nikdy nič o pacientovi.
 */
const clock = require('./clock');
const log = require('./log');
const agenti = require('./agenti');

const OD_HODINY = 7, DO_HODINY = 19;     // kedy dozor beží (miestny čas)
const CAKANIE_SESTRA = 30;               // min čakania k sestre po termíne / príchode
const RAD_LEKAR_POCET = 3, RAD_LEKAR_MIN = 20;
const NECINNA_MIN = 20;                  // v ambulancii nikoho nevyvolali, hoci čakajú aspoň 2 pacienti
const ZABUDNUTE_MIN = 60;                // pacient „v ambulancii“ tak dlho → zrejme zabudnuté ukončenie
const ZARIADENIE_MIN = 10;               // obrazovka / tablet odpojené
const ZNOVA_MIN = 60;                    // ten istý problém znova najskôr o hodinu
const MAX_ZA_DEN = 12;

const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Bratislava', hour: '2-digit', hourCycle: 'h23' });
const localHour = (iso) => Number(hourFmt.format(new Date(iso)));
const minOd = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 60000);
const NAZOV_ZAR = { tv: 'Obrazovka v čakárni (TV)', tablet: 'Tablet' };
const pac = (n) => `${n} ${n === 1 ? 'pacient' : n < 5 ? 'pacienti' : 'pacientov'}`;

function cfg(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'dozor'").get();
  try { return r ? JSON.parse(r.value) : {}; } catch { return {}; }
}
function save(db, v) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('dozor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(v));
}
const zapnuty = (db) => cfg(db).enabled !== false;
function nastav(db, b) { const c = cfg(db); c.enabled = !!(b && b.enabled); save(db, c); return stav(db); }

/** Pripojené obrazovky a tablety (podľa WebSocket spojení). */
function zariadenia() {
  const z = { tv: { n: 0, since: null, seen: null }, tablet: { n: 0, since: null, seen: null } };
  return {
    on(dev, now = clock.nowIso()) { if (!z[dev]) return; z[dev].n++; z[dev].seen = now; z[dev].since = null; },
    off(dev, now = clock.nowIso()) { if (!z[dev]) return; z[dev].n = Math.max(0, z[dev].n - 1); z[dev].seen = now; if (!z[dev].n) z[dev].since = now; },
    stav: () => z,
  };
}

/** Kontroly živého stavu – vráti zoznam problémov { key, kind, title, text }. */
function skontroluj(store, now = clock.nowIso(), zar = null) {
  const db = store.db;
  const day = clock.dayOf(new Date(now));
  const rooms = new Map(store.listRooms().map((r) => [r.id, r]));
  const meno = (id) => (rooms.get(id) || {}).name || 'bez ambulancie';
  const out = [];

  // 1) dlhé čakanie k sestre
  const cak = db.prepare(`SELECT created_at, planned_at, home_room_id FROM tickets WHERE day = ? AND status = 'waiting' AND stage = 'nurse' AND stats_off IS NULL`).all(day)
    .map((t) => ({ room: t.home_room_id, min: minOd(t.planned_at && t.planned_at > t.created_at ? t.planned_at : t.created_at, now) }))
    .filter((x) => x.min >= CAKANIE_SESTRA);
  if (cak.length) {
    const max = Math.max(...cak.map((x) => x.min));
    const amb = [...new Set(cak.map((x) => meno(x.room)))].join(', ');
    out.push({ key: 'cakanie-sestra', kind: 'cakanie', title: `${cak.length} ${cak.length === 1 ? 'pacient čaká' : cak.length < 5 ? 'pacienti čakajú' : 'pacientov čaká'} k sestre dlhšie ako ${CAKANIE_SESTRA} min (najdlhšie ${max} min)`,
      text: `Týka sa: ${amb}. Odporúčanie: 1) ak je iná ambulancia voľnejšia, presuňte čakajúcich tam (Zmeniť ambulanciu); 2) povedzte čakajúcim, o koľko sa mešká – informovaný pacient čaká trpezlivejšie; `
        + '3) ak ide o dlhý zákrok, posuňte alebo zavolajte najbližších objednaných, aby neprišli zbytočne skoro. Rad sa skracuje len tým, že ambulancia vybaví viac pacientov za hodinu, ako ich prichádza.' });
  }

  // 2) rad u lekára
  const lek = db.prepare(`SELECT home_room_id AS room, COUNT(*) AS n, MIN(COALESCE(to_doctor_at, created_at)) AS od FROM tickets
    WHERE day = ? AND status = 'waiting' AND stage = 'doctor' AND stats_off IS NULL GROUP BY home_room_id`).all(day);
  for (const r of lek) {
    const m = minOd(r.od, now);
    if (r.n >= RAD_LEKAR_POCET || m >= RAD_LEKAR_MIN) {
      out.push({ key: `rad-lekar-${r.room}`, kind: 'rad-lekar', title: `${meno(r.room)}: na lekára čaká ${pac(r.n)} (najdlhšie ${m} min)`,
        text: 'Úzke miesto je teraz lekár – sestra pripravuje pacientov rýchlejšie, ako ich lekár stihne. Odporúčanie: sestra nech zatiaľ neberie ďalších k sebe '
          + '(nech nečakajú „v polovici“ návštevy), využije čas na prípravu papierov a ak je voľný iný lekár, presuňte pacienta k nemu. Ak sa to opakuje, pri týchto službách dajte lekárovi v rozvrhu viac času.' });
    }
  }

  // 3) nečinná ambulancia a 4) zabudnuté ukončenie
  for (const room of rooms.values()) {
    if (!room.active) continue;
    const vnutri = db.prepare(`SELECT called_at FROM tickets WHERE day = ? AND status = 'called' AND room_id = ?`).all(day, room.id);
    const dlho = vnutri.filter((t) => t.called_at && minOd(t.called_at, now) >= ZABUDNUTE_MIN);
    if (dlho.length) {
      out.push({ key: `zabudnute-${room.id}`, kind: 'zabudnute', title: `${room.name}: pacient je „v ambulancii“ už ${minOd(dlho[0].called_at, now)} min`,
        text: 'Ak je už vybavený, ukončite ho v Sestre (alebo pošlite k lekárovi) – inak sa ďalší nevyvolajú a časy v štatistikách budú skreslené. Ak ide naozaj o dlhý zákrok, nič netreba.' });
    }
    if (vnutri.length) continue;
    const cakaju = db.prepare(`SELECT COUNT(*) AS n, MIN(COALESCE(planned_at, created_at)) AS od FROM tickets WHERE day = ? AND status = 'waiting' AND stats_off IS NULL AND home_room_id = ?
      AND (planned_at IS NULL OR planned_at <= ?)`).get(day, room.id, now);
    if (cakaju.n < 2 || minOd(cakaju.od, now) < NECINNA_MIN) continue;
    const posl = db.prepare(`SELECT MAX(at) AS at FROM ticket_events WHERE room_id = ? AND type IN ('call','recall','done','to_doctor','to_final') AND at >= ?`).get(room.id, day + 'T00:00:00Z').at;
    if (posl && minOd(posl, now) < NECINNA_MIN) continue;
    out.push({ key: `necinna-${room.id}`, kind: 'necinna', title: `${room.name}: čaká ${pac(cakaju.n)}, ale ${posl ? `${minOd(posl, now)} min` : 'dnes ešte'} nikoho nevyvolali`,
      text: 'Skontrolujte, či je ambulancia obsadená (prestávka, lekár mimo) a či sa nezabudlo vyvolať ďalšieho. Ak bude ambulancia ešte dlhšie mimo, presuňte čakajúcich do inej a povedzte im to.' });
  }

  // 5) obrazovka a tablet
  if (zar) {
    for (const [dev, z] of Object.entries(zar.stav())) {
      if (z.n || !z.since || !z.seen || clock.dayOf(new Date(z.seen)) !== day) continue;
      const m = minOd(z.since, now);
      if (m >= ZARIADENIE_MIN) out.push({ key: `zariadenie-${dev}`, kind: 'zariadenie', title: `${NAZOV_ZAR[dev]} je odpojený ${m} min`,
        text: dev === 'tv' ? 'Pacienti v čakárni nevidia, koho vyvolávajú. Skontrolujte mini PC pri TV (zapnuté, sieť) – spúšťač obrazovky ho po reštarte sám otvorí. Dovtedy vyvolávajte aj ústne.'
          : 'Tablet nie je pripojený k serveru – skontrolujte Wi-Fi a či je aplikácia otvorená.' });
    }
  }
  return out;
}

/** Dozor: skontroluje stav a nové problémy uloží a pošle do Teams. Volá sa z časovača servera každých 5 min. */
async function dozor(store, { now = clock.nowIso(), zar = null, fetchImpl } = {}) {
  const db = store.db;
  if (!zapnuty(db)) return [];
  const h = localHour(now);
  if (h < OD_HODINY || h >= DO_HODINY) return [];
  const day = clock.dayOf(new Date(now));
  if (!db.prepare('SELECT 1 FROM tickets WHERE day = ? LIMIT 1').get(day)) return [];   // dnes sa neordinuje
  const dnes = db.prepare('SELECT COUNT(*) AS n FROM agent_alerts WHERE day = ?').get(day).n;
  const nove = [];
  for (const p of skontroluj(store, now, zar)) {
    if (dnes + nove.length >= MAX_ZA_DEN) break;
    const last = db.prepare('SELECT at FROM agent_alerts WHERE key = ? ORDER BY id DESC LIMIT 1').get(p.key);
    if (last && minOd(last.at, now) < ZNOVA_MIN) continue;
    db.prepare('INSERT INTO agent_alerts (at, day, kind, key, title, text) VALUES (?, ?, ?, ?, ?, ?)').run(now, day, p.kind, p.key, p.title, p.text);
    nove.push(p);
  }
  db.prepare('DELETE FROM agent_alerts WHERE day < ?').run(new Date(Date.parse(day + 'T12:00:00Z') - 90 * 86400000).toISOString().slice(0, 10));
  for (const p of nove) {
    log.info('Dozor prevádzky: upozornenie', { kind: p.kind });
    await agenti.posliTextDoTeams(db, `⚠ ${p.title}`, p.text, { fetchImpl, autor: 'Dozor prevádzky AdNa' });
  }
  return nove;
}

function upozornenia(db, day = clock.today()) {
  return db.prepare('SELECT at, kind, title, text FROM agent_alerts WHERE day = ? ORDER BY id DESC LIMIT 30').all(day);
}
function stav(db) {
  return { enabled: zapnuty(db), hours: `${OD_HODINY}:00 – ${DO_HODINY}:00`, today: upozornenia(db), teams: agenti.teamsStav(db).configured };
}

module.exports = { dozor, skontroluj, zariadenia, upozornenia, stav, nastav, MAX_ZA_DEN };
