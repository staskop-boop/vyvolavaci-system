'use strict';
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active     INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('staff','admin')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  label        TEXT
);
CREATE TABLE IF NOT EXISTS day_counters (
  day      TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  day            TEXT NOT NULL,
  seq            INTEGER NOT NULL,
  code           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','called','done','absent')),
  created_at     TEXT NOT NULL,
  called_at      TEXT,
  call_count     INTEGER NOT NULL DEFAULT 0,
  room_id        INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  finished_at    TEXT,
  request_id     TEXT UNIQUE,
  device_id      TEXT,
  version        INTEGER NOT NULL DEFAULT 1,
  print_status   TEXT NOT NULL DEFAULT 'pending',
  print_message  TEXT,
  print_attempts INTEGER NOT NULL DEFAULT 0,
  printed_at     TEXT,
  UNIQUE (day, seq)
);
CREATE INDEX IF NOT EXISTS idx_tickets_day_status ON tickets(day, status);
CREATE TABLE IF NOT EXISTS ticket_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  type      TEXT NOT NULL,
  at        TEXT NOT NULL,
  room_id   INTEGER,
  user_id   INTEGER,
  note      TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ticket ON ticket_events(ticket_id);
CREATE INDEX IF NOT EXISTS idx_events_type_at ON ticket_events(type, at);
-- 2026-11-30 (Pali): služby (výkony) s plánovaným časom celého priechodu pacienta (od vstupu cez sestru, lekára a späť)
CREATE TABLE IF NOT EXISTS services (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  name               TEXT NOT NULL UNIQUE,
  planned_min        INTEGER,
  active             INTEGER NOT NULL DEFAULT 1,
  sort_order         INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  planned_changed_at TEXT
);
-- 2026-11-30 (Pali): vyhodnotenia agentov (hlavný agent + pomocní) s návrhmi na optimalizáciu časov
CREATE TABLE IF NOT EXISTS agent_reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  day        TEXT NOT NULL,
  period_from TEXT NOT NULL,
  period_to  TEXT NOT NULL,
  trigger    TEXT NOT NULL,
  summary    TEXT NOT NULL,
  findings   TEXT NOT NULL
);
-- 2026-11-30 (Pali): upozornenia agenta dozoru prevádzky (živý stav počas dňa) – len počty a ambulancie, nič o pacientoch
CREATE TABLE IF NOT EXISTS agent_alerts (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at    TEXT NOT NULL,
  day   TEXT NOT NULL,
  kind  TEXT NOT NULL,
  key   TEXT NOT NULL,
  title TEXT NOT NULL,
  text  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_alerts_key ON agent_alerts(key, id);
-- 2026-12-01 (Pali): odpracované dni personálu – kto bol v daný deň zadaný pri ambulancii (src 'ambulancia') alebo sa prihlásil
-- osobným kontom (src 'prihlasenie'). Dni s pacientmi sa dopočítajú z ticket_events (lekár/sestra pri vyvolaní).
CREATE TABLE IF NOT EXISTS staff_days (
  day      TEXT NOT NULL,
  kind     TEXT NOT NULL,
  name     TEXT NOT NULL,
  src      TEXT NOT NULL,
  room_id  INTEGER,
  first_at TEXT NOT NULL,
  PRIMARY KEY (day, kind, name, src)
);
-- 2026-12-02 (Pali): tržba ambulancie za deň – sestra ju zapíše pri „Ukončiť deň“ (celková suma a rozdelenie podľa
-- spôsobu platby, v centoch). Jedna ambulancia má za deň jeden záznam; opravy sa zapisujú do revenue_log.
CREATE TABLE IF NOT EXISTS revenues (
  day        TEXT NOT NULL,
  room_id    INTEGER NOT NULL,
  room_name  TEXT NOT NULL,
  total      INTEGER NOT NULL,
  card       INTEGER NOT NULL,
  cash       INTEGER NOT NULL,
  qr         INTEGER NOT NULL,
  invoice    INTEGER NOT NULL DEFAULT 0,
  note       TEXT,
  nurse      TEXT,
  doctor     TEXT,
  closed_by  TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (day, room_id)
);
-- 2026-12-02 (Pali): uzávierka pokladne po smenách – ranná smena uzavrie pokladňu, poobedná pokračuje v ten istý deň.
-- Tržba dňa v revenues = súčet smien; deň (day_closed = 1) ukončí až posledná smena tlačidlom „Ukončiť deň“.
CREATE TABLE IF NOT EXISTS revenue_shifts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  day        TEXT NOT NULL,
  room_id    INTEGER NOT NULL,
  room_name  TEXT NOT NULL,
  shift_no   INTEGER NOT NULL,
  total      INTEGER NOT NULL,
  card       INTEGER NOT NULL,
  cash       INTEGER NOT NULL,
  qr         INTEGER NOT NULL,
  invoice    INTEGER NOT NULL DEFAULT 0,
  note       TEXT,
  nurse      TEXT,
  doctor     TEXT,
  closed_by  TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  UNIQUE (day, room_id, shift_no)
);
CREATE TABLE IF NOT EXISTS revenue_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  day     TEXT NOT NULL,
  room_id INTEGER NOT NULL,
  at      TEXT NOT NULL,
  who     TEXT,
  action  TEXT NOT NULL,
  data    TEXT NOT NULL
);
-- 2026-11-30 (Pali): príčina dňa s výrazným meškaním (napr. meškali vlaky) – takýto deň neskresľuje vyhodnotenie rozvrhu
CREATE TABLE IF NOT EXISTS day_causes (
  day        TEXT PRIMARY KEY,
  cause      TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL,
  user_id    INTEGER
);
`;

function open(file = config.dbFile) {
  if (file !== ':memory:') fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');   // spoľahlivé uloženie aj pri výpadku napájania
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  try { jednorazoveVyradenia(db); } catch (e) { console.error('⚠ Jednorazové vyradenie zo štatistík zlyhalo:', e.message); }
  try { jednorazoveDoplneniaLekara(db); } catch (e) { console.error('⚠ Jednorazové doplnenie lekára zlyhalo:', e.message); }
  try { jednorazoveULekara(db); } catch (e) { console.error('⚠ Jednorazové pripísanie pacientov lekárovi zlyhalo:', e.message); }
  try { ostryStart(db, file); } catch (e) { console.error('⚠ Vymazanie údajov spred ostrej prevádzky zlyhalo – nič sa nezmazalo:', e.message); }
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  return db;
}

/**
 * 2026-11-23 (Pali): „od dnes ideme naostro“ – staré štatistiky skresľujú výsledok, preto sa pri prvom spustení tejto verzie
 * jednorazovo zmažú pacienti, história a počítadlá spred 23. 11. 2026. Dnešok a všetko novšie ostáva, kontá a nastavenia tiež.
 * Pred zmazaním sa urobí záloha do <dáta>/zalohy/adna-pred-ostrym-startom-<čas>.db; ak sa záloha nepodarí, nič sa nezmaže.
 */
const OSTRY_START = '2026-11-23';
function ostryStart(db, file, cutoff = OSTRY_START) {
  const key = `ostryStart:${cutoff}`;
  if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key)) return null;
  const n = db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE day < ?').get(cutoff).n;
  let zaloha = null;
  if (n > 0) {
    if (file !== ':memory:') {
      const path = require('node:path');
      const dir = path.join(path.dirname(file), 'zalohy');
      fs.mkdirSync(dir, { recursive: true });
      zaloha = path.join(dir, `adna-pred-ostrym-startom-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
      db.exec(`VACUUM INTO '${zaloha.replace(/'/g, "''")}'`);
      const z = new DatabaseSync(zaloha, { readOnly: true });
      const vZalohe = z.prepare('SELECT COUNT(*) AS n FROM tickets').get().n;
      z.close();
      if (vZalohe !== db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n) throw new Error('záloha nesedí s databázou');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM ticket_events WHERE ticket_id IN (SELECT id FROM tickets WHERE day < ?)').run(cutoff);
      db.prepare('DELETE FROM tickets WHERE day < ?').run(cutoff);
      db.prepare('DELETE FROM day_counters WHERE day < ?').run(cutoff);
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify({ at: new Date().toISOString(), deleted: n, backup: zaloha }));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    console.log(`Ostrá prevádzka od ${cutoff}: zmazaných ${n} starších pacientov (záloha: ${zaloha || '—'}).`);
  } else {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify({ at: new Date().toISOString(), deleted: 0 }));
  }
  return { deleted: n, backup: zaloha };
}

/**
 * 2026-11-30 (Pali): jednorazové vyradenie konkrétnych pacientov z časových štatistík (bez mazania – len príznak stats_off
 * a udalosť v histórii). Pacientka č. 4 (Ambulancia č. 1, Kontrola varixy, termín 9:45) šla pred zákrokom von počkať,
 * aby sa stihol ďalší pacient – jej čakanie by skreslilo štatistiky. Každá položka sa vykoná len raz (kľúč v settings).
 */
const JEDNORAZOVE_VYRADENIA = [
  { key: 'statsOff:2026-11-30#4', day: '2026-11-30', code: '4', type: 'Kontrola varixy', reason: 'zakrok' },
];
function jednorazoveVyradenia(db) {
  for (const v of JEDNORAZOVE_VYRADENIA) {
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(v.key)) continue;
    const rows = db.prepare('SELECT id FROM tickets WHERE day = ? AND code = ? AND patient_type = ?').all(v.day, v.code, v.type);
    let done = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (rows.length === 1) {
        const at = new Date().toISOString();
        done = db.prepare('UPDATE tickets SET stats_off = ?, version = version + 1 WHERE id = ? AND stats_off IS NULL').run(v.reason, rows[0].id).changes;
        if (done) db.prepare("INSERT INTO ticket_events (ticket_id, type, at, note) VALUES (?, 'stats_off', ?, ?)").run(rows[0].id, at, v.reason + ': na žiadosť správcu');
      }
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(v.key, JSON.stringify({ at: new Date().toISOString(), found: rows.length, marked: done }));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    if (done) console.log(`Vyradené zo štatistík: ${v.day} č. ${v.code} (${v.reason}).`);
  }
}

/**
 * 2026-12-01 (Pali): v Ambulancii č. 2 bol vyvolaný pacient bez zadaného lekára – v štatistikách vznikol riadok
 * „Lekár nebol zadaný“. Celý deň tam ordinoval jediný lekár, preto sa jeho meno jednorazovo doplní do vyvolaní
 * bez lekára. Doplní sa len vtedy, keď je v tej ambulancii v ten deň zapísaný práve jeden lekár (inak sa nič nemení).
 */
const JEDNORAZOVE_DOPLNENIA_LEKARA = [
  { key: 'doplnLekara:2026-12-01#amb2', day: '2026-12-01', room: 'Ambulancia č. 2' },
];
const UDALOSTI_S_LEKAROM = "('call','recall','to_doctor','to_nurse','to_final','final_back','auto_done')";
function jednorazoveDoplneniaLekara(db) {
  for (const v of JEDNORAZOVE_DOPLNENIA_LEKARA) {
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(v.key)) continue;
    const room = db.prepare('SELECT id FROM rooms WHERE name = ?').get(v.room);
    if (!room) { db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(v.key, JSON.stringify({ at: new Date().toISOString(), room: null })); continue; }
    const doctors = db.prepare(`SELECT DISTINCT e.doctor FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE t.day = ? AND e.room_id = ? AND e.doctor IS NOT NULL AND e.type IN ${UDALOSTI_S_LEKAROM}`).all(v.day, room.id).map((r) => r.doctor);
    // ak je deň ešte dnes a zapísaný lekár zatiaľ nie je, nič sa nemení a kľúč sa neuloží (skúsi sa pri ďalšom spustení)
    if (!doctors.length && v.day >= new Date().toISOString().slice(0, 10)) continue;
    let fixed = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (doctors.length === 1) {
        fixed = db.prepare(`UPDATE ticket_events SET doctor = ? WHERE doctor IS NULL AND room_id = ? AND type IN ${UDALOSTI_S_LEKAROM}
          AND ticket_id IN (SELECT id FROM tickets WHERE day = ?)`).run(doctors[0], room.id, v.day).changes;
      }
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(v.key, JSON.stringify({ at: new Date().toISOString(), doctors, fixed }));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    if (fixed) console.log(`Doplnený lekár ${doctors[0]} do ${fixed} vyvolaní (${v.day}, ${v.room}).`);
  }
}

/**
 * 2026-12-04 (Pali): pacientov na hemoroidy poslala sestra do radu lekára Amb. č. 1, lekár ich vyšetril, ale v systéme
 * ich nevyvolal – sestra ich ukončila s iným dôvodom „vyšetrený na hemoroidovej amb.“ a lekár mal v štatistike 0.
 * Takéto ukončenia sa jednorazovo prepíšu na „Bol u lekára – nevyvolali ho v systéme“ (zabudla) s lekárom ambulancie,
 * do ktorej radu boli poslaní. Lekár sa berie zo zápisu personálu dňa (staff_days) – len keď je v ambulancii práve jeden.
 */
const JEDNORAZOVE_U_LEKARA = [
  { key: 'uLekara:2026-12-04#hemoroidy', day: '2026-12-04', text: /hemoroid/i },
  // 10:03 (Pali): č. 6 ukončila sestra v Amb. č. 4 „iný dôvod: … presunutý už na amb. č. 4“ – u lekára bol
  { key: 'uLekara:2026-12-04#presunuty', day: '2026-12-04', text: /presunut|hemoroid/i },
];
function jednorazoveULekara(db) {
  for (const v of JEDNORAZOVE_U_LEKARA) {
    if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(v.key)) continue;
    const rows = db.prepare(`SELECT e.id AS ev, e.note, e.room_id, e.doctor, t.id, t.home_room_id FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE t.day = ? AND t.status = 'done' AND e.type = 'done' AND e.note LIKE 'ine:%' AND NOT EXISTS (SELECT 1 FROM ticket_events d WHERE d.ticket_id = t.id
        AND ((d.type IN ('call','recall') AND d.stage = 'doctor') OR (d.type = 'to_doctor' AND d.note = 'priamo') OR d.type = 'to_final'))`).all(v.day)
      .filter((r) => v.text.test(r.note));
    const doctorOf = (room) => {
      const d = db.prepare("SELECT DISTINCT name FROM staff_days WHERE day = ? AND kind = 'doctor' AND room_id = ?").all(v.day, room).map((r) => r.name);
      return d.length === 1 ? d[0] : null;
    };
    let fixed = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        const room = r.home_room_id ?? r.room_id;
        const doc = r.doctor || (room != null ? doctorOf(room) : null);
        if (!doc) continue;
        fixed += db.prepare("UPDATE ticket_events SET note = 'zabudla', doctor = ?, room_id = ? WHERE id = ?").run(doc, room, r.ev).changes;
      }
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(v.key, JSON.stringify({ at: new Date().toISOString(), found: rows.length, fixed }));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    if (fixed) console.log(`Pripísaní lekárovi (bol u lekára bez vyvolania): ${fixed} pacienti (${v.day}).`);
  }
}

/** v2: plánovaný čas vyšetrenia a zdroj čísla (tablet / kartička od sestry). Bezpečné aj pri opakovanom spustení. */
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name);
  if (!cols.includes('planned_at')) db.exec('ALTER TABLE tickets ADD COLUMN planned_at TEXT');
  if (!cols.includes('source')) db.exec("ALTER TABLE tickets ADD COLUMN source TEXT NOT NULL DEFAULT 'kiosk'");
  // v2.1: pracovisko, ktorému pacient patrí (ambulancia sestry, ktorá ho zaradila); null = spoločné (napr. z tabletu)
  // 2026-11-17 (Pali): identifikátor pacienta, ktorý si k číslu dopíše sestra (meno, poznámka…).
  // Vidí ho personál (sestry, lekári, správca) – nikdy TV ani tablet. Po skončení dňa sa vymaže.
  if (!cols.includes('staff_note')) db.exec('ALTER TABLE tickets ADD COLUMN staff_note TEXT');
  // 2026-11-17 (Pali): typ pacienta (napr. Vstupné vyšetrenie varixy) – vyberá sestra, na TV sa neukazuje
  if (!cols.includes('patient_type')) db.exec('ALTER TABLE tickets ADD COLUMN patient_type TEXT');
  // 2026-11-17 (Pali): dva kroky – pacient ide najprv k sestre (plánovaný čas = vstup k sestre), potom ho volá lekár.
  // stage = 'nurse' (čaká na sestru / je u sestry) | 'doctor' (čaká na lekára / je u lekára); to_doctor_at = kedy ho sestra poslala k lekárovi
  if (!cols.includes('stage')) db.exec("ALTER TABLE tickets ADD COLUMN stage TEXT NOT NULL DEFAULT 'nurse'");
  // 2026-11-18: stage 'final' = po lekárovi späť u sestry na ukončenie (platba, papiere); final_at = kedy ho lekár poslal
  if (!cols.includes('final_at')) db.exec('ALTER TABLE tickets ADD COLUMN final_at TEXT');
  if (!cols.includes('to_doctor_at')) db.exec('ALTER TABLE tickets ADD COLUMN to_doctor_at TEXT');
  if (!cols.includes('home_room_id')) db.exec('ALTER TABLE tickets ADD COLUMN home_room_id INTEGER REFERENCES rooms(id) ON DELETE SET NULL');
  // 2026-11-30 (Pali): pacient mimo časových štatistík (napr. odložený – čaká na zákrok); hodnota = dôvod, NULL = počíta sa
  if (!cols.includes('stats_off')) db.exec('ALTER TABLE tickets ADD COLUMN stats_off TEXT');
  // 2026-12-02 (Pali): druhá čakáreň – spoločný pacient (bez ambulancie) patrí k obrazovke 1 (Amb. 1, 2) alebo 2 (Amb. 3, USG);
  // NULL = obrazovka 1 (všetky doterajšie čísla). visit_reason = s čím pacient prišiel (výber v kiosku), bez osobných údajov.
  if (!cols.includes('screen')) db.exec('ALTER TABLE tickets ADD COLUMN screen INTEGER');
  if (!cols.includes('visit_reason')) db.exec('ALTER TABLE tickets ADD COLUMN visit_reason TEXT');
  // v2.2: smer k ambulancii zo stredu čakárne (šípka na TV): right | left | straight | ''
  const rcols = db.prepare('PRAGMA table_info(rooms)').all().map((c) => c.name);
  if (!rcols.includes('direction')) {
    db.exec("ALTER TABLE rooms ADD COLUMN direction TEXT NOT NULL DEFAULT ''");
    // AdNa: Ambulancia č. 1 je vpravo, Ambulancia č. 2 vľavo (Pali 2026-11-08) – dá sa zmeniť v Nastaveniach
    db.exec("UPDATE rooms SET direction = 'right' WHERE name LIKE 'Ambulancia č. 1%'");
    db.exec("UPDATE rooms SET direction = 'left' WHERE name LIKE 'Ambulancia č. 2%'");
  }
  // 2026-12-02 (Pali): obrazovka (TV), na ktorej sa ambulancia zobrazuje – 1 = doterajšia čakáreň (Amb. 1, 2), 2 = Amb. 3 a USG
  if (!rcols.includes('screen')) db.exec('ALTER TABLE rooms ADD COLUMN screen INTEGER NOT NULL DEFAULT 1');
  // v3.2: lekár, ktorý ordinoval pri vyvolaní (pre štatistiky – zoznam lekárov v nastaveniach nie je historický)
  const ecols = db.prepare('PRAGMA table_info(ticket_events)').all().map((c) => c.name);
  if (!ecols.includes('doctor')) db.exec('ALTER TABLE ticket_events ADD COLUMN doctor TEXT');
  // 2026-11-17: krok vyvolania (nurse | doctor; staršie záznamy NULL = jeden krok) a sestra, ktorá v ambulancii slúžila
  if (!ecols.includes('stage')) db.exec('ALTER TABLE ticket_events ADD COLUMN stage TEXT');
  if (!ecols.includes('nurse')) db.exec('ALTER TABLE ticket_events ADD COLUMN nurse TEXT');
  // 2026-12-02 (Pali): smeny – riadok tržby môže existovať už po rannej smene, deň je ukončený až s day_closed = 1
  const rvcols = db.prepare('PRAGMA table_info(revenues)').all().map((c) => c.name);
  if (!rvcols.includes('day_closed')) db.exec('ALTER TABLE revenues ADD COLUMN day_closed INTEGER NOT NULL DEFAULT 1');
  // 2026-12-02 (Pali): platba faktúrou so splatnosťou – staré zápisy bez faktúry = 0
  if (!rvcols.includes('invoice')) db.exec('ALTER TABLE revenues ADD COLUMN invoice INTEGER NOT NULL DEFAULT 0');
  const rscols = db.prepare('PRAGMA table_info(revenue_shifts)').all().map((c) => c.name);
  if (!rscols.includes('invoice')) db.exec('ALTER TABLE revenue_shifts ADD COLUMN invoice INTEGER NOT NULL DEFAULT 0');
  const ucols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  // v2.1: konto sestry je priradené k pracovisku (ambulancii); null = všetky pracoviská
  if (!ucols.includes('room_id')) db.exec('ALTER TABLE users ADD COLUMN room_id INTEGER REFERENCES rooms(id) ON DELETE SET NULL');
  // v3.3: konto lekára – vyvoláva pacientov, nepridáva ich; meno sa zhoduje s menom na TV a v štatistikách
  if (!ucols.includes('doctor_name')) db.exec('ALTER TABLE users ADD COLUMN doctor_name TEXT');
  // 2026-11-24 (Pali): osobné konto sestry – štatistiky sa viažu na sestru, ktorá je prihlásená, nie na ambulanciu
  if (!ucols.includes('nurse_name')) db.exec('ALTER TABLE users ADD COLUMN nurse_name TEXT');
}

/** Vykoná funkciu v transakcii BEGIN IMMEDIATE (zápisový zámok hneď na začiatku). */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

module.exports = { jednorazoveDoplneniaLekara, JEDNORAZOVE_DOPLNENIA_LEKARA, open, tx, SCHEMA };
