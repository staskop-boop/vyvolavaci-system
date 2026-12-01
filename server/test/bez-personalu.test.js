'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { freshDataDir, start, client, setupAndLogin } = require('./helpers');

freshDataDir();

// 2026-12-01 (Pali): bez zadaného lekára nemožno pacienta pridať ani vyvolať – „stále musí byť niekto“
test('pacient len pri zadanom lekárovi', async (t) => {
  const s = await start({ requireStaff: true });
  t.after(() => s.close());
  const admin = await setupAndLogin(s);
  const kiosk = client(s.base);
  const [a1, a2] = (await admin.get('/api/admin/rooms')).data.rooms;
  const reg = () => kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID() });

  await t.test('bez lekára: Sestra ani tablet pacienta nepridajú', async () => {
    let r = await admin.post('/api/staff/cards', { cardNo: '1', plannedTime: '08:00', roomId: a1.id });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.error.code, 'NO_STAFF');
    assert.match(r.data.error.message, new RegExp(`${a1.name}: nie je zadaný lekár`));
    r = await admin.post('/api/staff/cards', { cardNo: '1', plannedTime: '08:00', roomId: null });
    assert.equal(r.status, 409);
    assert.match(r.data.error.message, /V žiadnej ambulancii nie je zadaný lekár/);
    r = await reg();
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, 'NO_STAFF');
    assert.equal((await admin.get('/api/staff/state')).data.tickets.length, 0, 'nič sa nepridalo');
  });

  await t.test('samotná sestra nestačí', async () => {
    let r = await admin.post(`/api/staff/rooms/${a2.id}/nurse`, { name: 'Sestra Test' });
    assert.equal(r.status, 200);
    r = await admin.post('/api/staff/cards', { cardNo: '2', plannedTime: '08:10', roomId: a2.id });
    assert.equal(r.status, 409, 'bez lekára nie');
    r = await reg();
    assert.equal(r.status, 409);
  });

  await t.test('lekár v ambulancii 1 – pacient do nej áno, do ambulancie 2 nie; vyvolať len s lekárom', async () => {
    let r = await admin.post(`/api/staff/rooms/${a1.id}/doctor`, { name: 'MUDr. Test' });
    assert.equal(r.status, 200);
    r = await admin.post('/api/staff/cards', { cardNo: '1', plannedTime: '08:00', roomId: a1.id });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await admin.post('/api/staff/cards', { cardNo: '2', plannedTime: '08:10', roomId: a2.id });
    assert.equal(r.status, 409);
    // spoločný pacient a tablet – stačí lekár v ktorejkoľvek ambulancii
    r = await admin.post('/api/staff/cards', { cardNo: '3', plannedTime: '08:20', roomId: null });
    assert.equal(r.status, 201);
    const t3 = r.data.ticket;
    r = await reg();
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // spoločného pacienta nemožno vyvolať do ambulancie bez lekára
    r = await admin.post(`/api/staff/tickets/${t3.id}/call`, { roomId: a2.id });
    assert.equal(r.status, 409);
    assert.match(r.data.error.message, /Pred vyvolaním pacienta zadajte lekára/);
    r = await admin.post('/api/staff/call-next', { roomId: a2.id });
    assert.equal(r.status, 409);
    r = await admin.post(`/api/staff/tickets/${t3.id}/call`, { roomId: a1.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await admin.post(`/api/staff/tickets/${t3.id}/to-doctor`, { direct: true });
    assert.equal(r.status, 200);
    const day = (await admin.get('/api/staff/state')).data.day;
    const st = (await admin.get(`/api/admin/stats?from=${day}&to=${day}`)).data;
    assert.ok(!JSON.stringify(st).includes('Lekár nebol zadaný'), 'v štatistikách nie je pacient bez lekára');
  });
});

// jednorazové doplnenie lekára (2026-12-01, Ambulancia č. 2)
test('jednorazové doplnenie lekára do vyvolaní bez lekára', () => {
  const db = require('../src/db');
  const d = db.open(':memory:');
  d.prepare("DELETE FROM settings WHERE key LIKE 'doplnLekara:%'").run();
  const room = Number(d.prepare("INSERT INTO rooms (name, sort_order, active) VALUES ('Ambulancia č. 2', 2, 1)").run().lastInsertRowid);
  const tick = (seq) => Number(d.prepare("INSERT INTO tickets (day, seq, code, status, created_at) VALUES ('2026-12-01', ?, ?, 'done', '2026-12-01T08:00:00Z')").run(seq, String(seq)).lastInsertRowid);
  const ev = (tid, doctor) => d.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, doctor, stage) VALUES (?, 'call', '2026-12-01T08:00:00Z', ?, ?, 'doctor')").run(tid, room, doctor);
  ev(tick(1), 'MUDr. Adela Czetöová'); ev(tick(2), null);
  db.jednorazoveDoplneniaLekara(d);
  assert.deepEqual(d.prepare('SELECT doctor FROM ticket_events ORDER BY id').all().map((r) => r.doctor), ['MUDr. Adela Czetöová', 'MUDr. Adela Czetöová']);
  ev(tick(3), null);
  db.jednorazoveDoplneniaLekara(d);   // druhé spustenie už nič nemení
  assert.equal(d.prepare('SELECT doctor FROM ticket_events ORDER BY id DESC LIMIT 1').get().doctor, null);
});
