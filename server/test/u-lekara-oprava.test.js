'use strict';
// 2026-12-04 (Pali): jednorazové pripísanie pacientov lekárovi Amb. č. 1 – sestra ich ukončila „iný dôvod: vyšetrený na hemoroidovej amb.“,
// lebo ich lekár v systéme nevyvolal. Po spustení servera sú ukončení ako „Bol u lekára“ s lekárom ambulancie.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');

test('ukončenie „vyšetrený na hemoroidovej amb.“ z 4. 12. sa pripíše lekárovi ambulancie, do ktorej radu pacient išiel', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'adna-ulek-')), 'adna.db');
  let db = open(file);
  db.prepare("DELETE FROM settings WHERE key LIKE 'uLekara:2026-12-04#%'").run();
  const r1 = Number(db.prepare("INSERT INTO rooms (name) VALUES ('Amb A')").run().lastInsertRowid);
  const r2 = Number(db.prepare("INSERT INTO rooms (name) VALUES ('Amb B')").run().lastInsertRowid);
  const sd = db.prepare("INSERT INTO staff_days (day, kind, name, src, room_id, first_at) VALUES ('2026-12-04', 'doctor', ?, ?, ?, '2026-12-04T06:00:00Z')");
  sd.run('Lekár A', 'ambulancia', r1); sd.run('Lekár A', 'prihlasenie', r1); sd.run('Lekár B', 'ambulancia', r2);
  const tk = (seq, note) => {
    const id = Number(db.prepare(`INSERT INTO tickets (day, seq, code, status, created_at, call_count, home_room_id, stage) VALUES ('2026-12-04', ?, ?, 'done', '2026-12-04T06:00:00Z', 1, ?, 'doctor')`).run(seq, String(seq), r1).lastInsertRowid);
    const ev = db.prepare('INSERT INTO ticket_events (ticket_id, type, at, room_id, stage, doctor, note) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ev.run(id, 'call', '2026-12-04T06:05:00Z', r2, 'nurse', 'Lekár B', null);
    ev.run(id, 'to_doctor', '2026-12-04T06:10:00Z', r2, 'nurse', 'Lekár B', null);
    ev.run(id, 'done', '2026-12-04T07:00:00Z', null, 'doctor', null, note);
    return id;
  };
  const a = tk(1, 'ine: vyšetrený na hemoroidovej amb.');
  // č. 6: ukončený v ambulancii bez zapísaného lekára (Amb. 4) – lekár je už v udalosti ukončenia
  const r4 = Number(db.prepare("INSERT INTO rooms (name) VALUES ('Amb D')").run().lastInsertRowid);
  const c = Number(db.prepare(`INSERT INTO tickets (day, seq, code, status, created_at, call_count, home_room_id, stage) VALUES ('2026-12-04', 6, '6', 'done', '2026-12-04T06:00:00Z', 1, ?, 'doctor')`).run(r4).lastInsertRowid);
  db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, stage, doctor) VALUES (?, 'call', '2026-12-04T06:05:00Z', ?, 'nurse', 'Lekár B')").run(c, r2);
  db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, stage, doctor, note) VALUES (?, 'done', '2026-12-04T07:00:00Z', ?, 'doctor', 'Lekár A', ?)").run(c, r4, 'ine: bol v amb. č. 1 prvý pacient, ktorý bol presunutý už na amb. č. 4');
  const b = tk(2, 'ine: išiel na pohotovosť');
  db.close();
  db = open(file);
  const done = (id) => db.prepare("SELECT note, doctor, room_id FROM ticket_events WHERE ticket_id = ? AND type = 'done'").get(id);
  assert.deepEqual({ ...done(a) }, { note: 'zabudla', doctor: 'Lekár A', room_id: r1 });
  assert.equal(done(b).note, 'ine: išiel na pohotovosť', 'iné dôvody ostávajú');
  assert.deepEqual({ ...done(c) }, { note: 'zabudla', doctor: 'Lekár A', room_id: r4 });
  db.close();
});
