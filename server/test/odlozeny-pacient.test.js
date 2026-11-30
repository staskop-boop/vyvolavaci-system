'use strict';
// 2026-11-30 (Pali): pacientka šla pred zákrokom von počkať, aby sa stihol ďalší pacient. Nechceme ju „vracať k sestre“
// (skresľuje štatistiku) – „⏸ Odložiť“ ju vyradí z časových štatistík (v počte pacientov ostáva) a v rade ide na koniec.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const h = require('./helpers');
const dataDir = h.freshDataDir();

let s, admin, lekar, room, day;
before(async () => {
  s = await h.start({ kioskRateLimit: 100000 }); admin = await h.setupAndLogin(s);
  const st = (await admin.get('/api/staff/state')).data;
  room = st.rooms[0]; day = st.day;
  await admin.post(`/api/staff/rooms/${room.id}/doctor`, { name: 'MUDr. Test Odklad' });
  await admin.post('/api/admin/users', { username: 'odklad', password: 'Heslo-lekara-01', roomId: room.id, doctorName: 'MUDr. Test Odklad' });
  lekar = h.client(s.base);
  assert.equal((await lekar.post('/api/auth/login', { username: 'odklad', password: 'Heslo-lekara-01' })).status, 200);
});
after(() => s.close());
const card = async (no) => (await admin.post('/api/staff/cards', { cardNo: no, plannedTime: '23:00', roomId: room.id })).data.ticket.id;
const toDoctor = async (id) => { await admin.post(`/api/staff/tickets/${id}/call`, { roomId: room.id }); await admin.post(`/api/staff/tickets/${id}/to-doctor`, {}); };
const ticket = async (id) => (await admin.get('/api/staff/state')).data.tickets.find((t) => t.id === id);

test('ponuka dôvodov je v stave; bez dôvodu sa vyradiť nedá', async () => {
  const st = (await admin.get('/api/staff/state')).data;
  assert.ok(st.statsOffReasons.some((r) => r.id === 'zakrok'));
  const id = await card('O1');
  assert.equal((await admin.post(`/api/staff/tickets/${id}/stats-off`, {})).status, 400);
  assert.equal((await admin.post(`/api/staff/tickets/${id}/stats-off`, { reason: 'ine', reasonText: ' ' })).status, 400, 'pri inom dôvode je text povinný');
  await admin.post(`/api/staff/tickets/${id}/cancel`, {});
});

test('odložený v rade k lekárovi: ide na koniec radu, lekár ho môže vyvolať, časy sa nepočítajú, počet áno', async () => {
  const a = await card('O2'); const b = await card('O3');
  await toDoctor(a); await toDoctor(b);
  const r = await lekar.post(`/api/staff/tickets/${a}/stats-off`, { reason: 'zakrok' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ticket.statsOff, 'zakrok'); assert.equal(r.data.ticket.statsOffLabel, 'Odložený – čaká na zákrok');
  assert.equal(r.data.ticket.status, 'waiting'); assert.equal(r.data.ticket.stage, 'doctor');
  // TV: odložený je v rade k lekárovi až posledný
  const disp = (await admin.get('/api/display/state')).data;
  assert.deepEqual(disp.rooms.find((x) => x.id === room.id).doctorQueue.slice(-2), ['O3', 'O2']);
  // „ďalší“ lekárovi je B, hoci A čaká dlhšie
  const n = await lekar.post('/api/staff/call-next', { roomId: room.id, stage: 'doctor' });
  assert.equal(n.data.ticket.code, 'O3');
  await lekar.post(`/api/staff/tickets/${b}/done`, {});
  // zákrok: lekár si ju vyvolá a ukončí
  assert.equal((await lekar.post(`/api/staff/tickets/${a}/call`, { roomId: room.id })).status, 200);
  assert.equal((await lekar.post(`/api/staff/tickets/${a}/done`, {})).status, 200);
  // dlhé čakanie odloženej (2 h) do štatistík nevstúpi
  s.store.db.prepare("UPDATE ticket_events SET at = ? WHERE ticket_id = ? AND type = 'call' AND stage = 'doctor'").run(new Date(Date.now() + 120 * 60000).toISOString(), a);
  const st = (await admin.get(`/api/admin/stats?from=${day}&to=${day}`)).data;
  const d = st.doctors.find((x) => x.doctor === 'MUDr. Test Odklad');
  assert.equal(d.patients, 2, 'v počte pacientov ostáva'); assert.equal(d.statsOff, 1);
  assert.ok(d.maxWait < 60, 'čakanie odloženej sa nepočíta: ' + d.maxWait);
  assert.equal(d.examCount, 1, 'čas u lekára len za neodloženého');
  const typ = (await admin.get(`/api/admin/stats?from=${day}&to=${day}&groupBy=type`)).data;
  assert.equal(typ.total.statsOff, 1);
  const today = (await admin.get('/api/staff/today-stats')).data;
  assert.equal(today.total.statsOff, 1);
  // história
  const hist = (await admin.get(`/api/staff/history?day=${day}`)).data;
  const ev = hist.events.find((e) => e.ticketId === a && e.type === 'stats_off');
  assert.equal(ev.note, 'zakrok');
});

test('vyvolaný pacient sa pri odložení vráti do radu (von do čakárne), späť do štatistík sa dá vrátiť', async () => {
  const a = await card('O4');
  await toDoctor(a);
  await lekar.post(`/api/staff/tickets/${a}/call`, { roomId: room.id });
  const r = await lekar.post(`/api/staff/tickets/${a}/stats-off`, { reason: 'ine', reasonText: 'čaká na výsledok' });
  assert.equal(r.status, 200); assert.equal(r.data.parked, true);
  assert.equal(r.data.ticket.status, 'waiting'); assert.equal(r.data.ticket.stage, 'doctor');
  assert.equal(r.data.ticket.statsOffLabel, 'Iný dôvod: čaká na výsledok');
  const back = await admin.post(`/api/staff/tickets/${a}/stats-off`, { off: false });
  assert.equal(back.status, 200); assert.equal(back.data.ticket.statsOff, null);
  assert.equal((await ticket(a)).statsOff, null);
  const hist = (await admin.get(`/api/staff/history?day=${day}`)).data;
  assert.ok(hist.events.some((e) => e.ticketId === a && e.type === 'stats_on'));
});

test('ukončeného pacienta sa dá vyradiť dodatočne (oprava štatistík)', async () => {
  const a = await card('O5');
  await toDoctor(a);
  await lekar.post(`/api/staff/tickets/${a}/call`, { roomId: room.id });
  await lekar.post(`/api/staff/tickets/${a}/done`, {});
  const r = await admin.post(`/api/staff/tickets/${a}/stats-off`, { reason: 'omyl' });
  assert.equal(r.status, 200); assert.equal(r.data.ticket.status, 'done'); assert.equal(r.data.parked, false);
});

test('jednorazové vyradenie pacientky č. 4 z 30. 11. 2026 – len príznak, raz', () => {
  const dbm = require('../src/db');
  const file = path.join(dataDir, 'jednorazove.db');
  let db = dbm.open(file);
  db.exec("DELETE FROM settings WHERE key LIKE 'statsOff:%'");
  const ins = db.prepare("INSERT INTO tickets (day, seq, code, status, created_at, patient_type, stage) VALUES (?, ?, ?, 'waiting', ?, ?, 'doctor')");
  const id = ins.run('2026-11-30', 7, '4', '2026-11-30T08:40:00.000Z', 'Kontrola varixy').lastInsertRowid;
  const other = ins.run('2026-11-30', 8, '5', '2026-11-30T08:41:00.000Z', 'Kontrola varixy').lastInsertRowid;
  db.close();
  db = dbm.open(file);
  assert.equal(db.prepare('SELECT stats_off FROM tickets WHERE id = ?').get(id).stats_off, 'zakrok');
  assert.equal(db.prepare('SELECT stats_off FROM tickets WHERE id = ?').get(other).stats_off, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket_id = ? AND type = 'stats_off'").get(id).n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n, 2, 'nič sa nezmazalo');
  // keď ju niekto vráti do štatistík, ďalšie spustenie ju znova nevyradí
  db.prepare('UPDATE tickets SET stats_off = NULL WHERE id = ?').run(id);
  db.close();
  db = dbm.open(file);
  assert.equal(db.prepare('SELECT stats_off FROM tickets WHERE id = ?').get(id).stats_off, null);
  db.close();
});
