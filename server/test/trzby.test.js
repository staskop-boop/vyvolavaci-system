'use strict';
// 2026-12-02 (Pali): dvojité ukončenie dňa po ambulanciách a evidencia tržieb (karta / hotovosť / QR)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('./helpers');
h.freshDataDir();
const KLUC = 'testovaci-kluc-manazera-trzby-0123456789';
process.env.ADNA_MANAZER_KLUC_SHA256 = crypto.createHash('sha256').update(KLUC).digest('hex');

let s, admin, pub, r1, r2;
before(async () => {
  s = await h.start({ kioskRateLimit: 100000 }); admin = await h.setupAndLogin(s); pub = h.client(s.base);
  const st = (await admin.get('/api/staff/state')).data;
  [r1, r2] = st.rooms.filter((r) => r.active !== false);
  await admin.post(`/api/staff/rooms/${r1.id}/doctor`, { name: 'MUDr. Jeden' });
  await admin.post(`/api/staff/rooms/${r2.id}/doctor`, { name: 'MUDr. Dva' });
});
after(() => s.close());
const rid = () => crypto.randomUUID();

test('ukončenie prijímania v jednej ambulancii nezastaví tablet, v oboch áno', async () => {
  assert.equal((await pub.post('/api/kiosk/tickets', { requestId: rid() })).status, 201);
  let r = await admin.post('/api/staff/day-end', { ended: true, roomId: r1.id });
  assert.equal(r.status, 200);
  assert.ok(r.data.intakeEnded[r1.id]);
  assert.equal(r.data.dayEnd, null, 'druhá ambulancia ešte prijíma');
  assert.equal((await pub.post('/api/kiosk/tickets', { requestId: rid() })).status, 201);
  r = await admin.post('/api/staff/day-end', { ended: true, roomId: r2.id });
  assert.ok(r.data.dayEnd, 'všetky ordinujúce ambulancie ukončili príjem');
  assert.equal((await pub.post('/api/kiosk/tickets', { requestId: rid() })).data.error.code, 'DAY_ENDED');
  // obnovenie v jednej ambulancii znova otvorí tablet
  r = await admin.post('/api/staff/day-end', { ended: false, roomId: r2.id });
  assert.equal(r.data.dayEnd, null);
  assert.equal((await pub.post('/api/kiosk/tickets', { requestId: rid() })).status, 201);
  const st = (await admin.get('/api/staff/state')).data;
  assert.ok(st.intakeEnded[r1.id]);
  assert.ok(!st.intakeEnded[r2.id]);
});

test('Ukončiť deň: povinná tržba, súčet musí sedieť, opraviť sa dá', async () => {
  let r = await admin.post(`/api/staff/rooms/${r2.id}/revenue`, { card: '10' });
  assert.equal(r.status, 400, 'bez celkovej tržby');
  r = await admin.post(`/api/staff/rooms/${r2.id}/revenue`, { total: '100', card: '50', cash: '40', qr: '0' });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /nesedí/);
  r = await admin.post(`/api/staff/rooms/${r2.id}/revenue`, { total: '-5', card: '0', cash: '0', qr: '0' });
  assert.equal(r.status, 400);
  r = await admin.post(`/api/staff/rooms/${r2.id}/revenue`, { total: '1 250,50', card: '800', cash: '400,50', qr: '50' });
  assert.equal(r.status, 400, 'bez mena, kto robí uzávierku');
  assert.match(r.data.error.message, /meno/i);
  r = await admin.post(`/api/staff/rooms/${r2.id}/revenue`, { total: '1 250,50', card: '800', cash: '400,50', qr: '50', closedBy: 'Sestra Anna' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.revenue.closedBy, 'Sestra Anna');
  assert.equal(r.data.revenue.total, 1250.5);
  assert.equal(r.data.revenue.doctor, 'MUDr. Dva');
  let st = (await admin.get('/api/staff/state')).data;
  assert.ok(st.revenueDone[r2.id], 'Sestra vie, že deň je ukončený');
  assert.equal(st.revenueDone[r2.id].total, undefined, 'stav bez súm');
  assert.ok(st.intakeEnded[r2.id], 'ukončenie dňa ukončí aj prijímanie');
  assert.ok(st.dayEnd, 'obe ambulancie už neprijímajú');
  // po ukončení dňa sa príjem už neobnovuje, tržba sa dá opraviť
  assert.equal((await admin.post('/api/staff/day-end', { ended: false, roomId: r2.id })).status, 409);
  r = await admin.post(`/api/staff/rooms/${r2.id}/revenue`, { total: 1300, card: 800, cash: 450, qr: 50 });
  assert.equal(r.status, 200);
  assert.equal((await admin.get(`/api/staff/rooms/${r2.id}/revenue`)).data.revenue.cash, 450);
  const log = (await admin.get(`/api/admin/revenues/${r.data.revenue.day}/${r2.id}/log`)).data.log;
  assert.deepEqual(log.map((x) => x.action), ['zapis', 'oprava']);
});

test('evidencia pre správcu: súčty spolu, po ambulanciách, týždňoch, mesiacoch; spätné doplnenie', async () => {
  const today = (await pub.get('/api/health')).data.day;
  const y = new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  assert.equal((await admin.put(`/api/admin/revenues/${y}/${r1.id}`, { total: '200', card: '200' })).status, 200);
  assert.equal((await admin.post(`/api/staff/rooms/${r1.id}/revenue`, { total: '0', closedBy: 'Sestra Beta' })).status, 200);
  const d = (await admin.get(`/api/admin/revenues?from=${y}&to=${today}`)).data;
  assert.equal(d.total.total, 1500);
  assert.equal(d.total.card, 1000);
  assert.equal(d.total.cash, 450);
  assert.equal(d.total.qr, 50);
  assert.equal(d.days.length, 2);
  assert.equal(d.days[0].day, today);
  assert.equal(d.days[0].total, 1300);
  assert.equal(d.rooms.length, 2);
  assert.ok(d.months.length >= 1 && d.weeks.length >= 1);
  assert.equal(d.months.reduce((a, m) => a + m.total, 0), 1500);
  assert.equal(d.avgPerDay, 750);
  // budúcnosť a cudzí používatelia
  assert.equal((await admin.put(`/api/admin/revenues/2999-01-01/${r1.id}`, { total: 1, card: 1 })).status, 400);
  assert.equal((await pub.get('/api/admin/revenues')).status, 401);
  // zmazanie chybného záznamu
  assert.equal((await admin.del(`/api/admin/revenues/${y}/${r1.id}`)).status, 200);
  assert.equal((await admin.get(`/api/admin/revenues?from=${y}&to=${today}`)).data.total.total, 1300);
});

test('lekárske konto tržbu nezapisuje; manažér číta Financie len s kľúčom', async () => {
  const u = await admin.post('/api/admin/users', { username: 'lekartrzby', password: 'Lekar-heslo-123', role: 'staff', doctorName: 'MUDr. Lekár' });
  assert.equal(u.status, 201, JSON.stringify(u.data));
  const doc = h.client(s.base);
  assert.equal((await doc.post('/api/auth/login', { username: 'lekartrzby', password: 'Lekar-heslo-123' })).status, 200);
  assert.equal((await doc.post(`/api/staff/rooms/${r1.id}/revenue`, { total: 1, card: 1, closedBy: 'X' })).status, 403);
  const get = (p, key) => fetch(s.base + p, { headers: key ? { Authorization: 'Bearer ' + key } : {} }).then(async (r) => ({ status: r.status, data: await r.json() }));
  assert.equal((await get('/api/manazer/financie')).status, 401);
  const f = await get('/api/manazer/financie', KLUC);
  assert.equal(f.status, 200);
  assert.equal(f.data.total.total, 1300);
  assert.ok(Array.isArray(f.data.days) && Array.isArray(f.data.months));
});

test('pokladňa bez vyvolávania (vypnutá ambulancia, napr. USG): tržba sa zapíše, tablet a TV sa nemenia', async () => {
  const st0 = (await admin.get('/api/staff/state')).data;
  let usg = st0.rooms.find((r) => /USG/i.test(r.name));
  if (!usg) usg = (await admin.post('/api/admin/rooms', { name: 'USG pracovisko' })).data;
  const upd = await admin.put(`/api/admin/rooms/${usg.id}`, { name: usg.name, sortOrder: 9, active: false });
  assert.equal(upd.status, 200, JSON.stringify(upd.data));
  // konto môže patriť k vypnutej ambulancii (len zápis tržby)
  const u = await admin.post('/api/admin/users', { username: 'usgtrzba', password: 'Usg-heslo-12345', role: 'staff', roomId: usg.id, nurseName: 'Sestra USG' });
  assert.equal(u.status, 201, JSON.stringify(u.data));
  const nurse = h.client(s.base);
  assert.equal((await nurse.post('/api/auth/login', { username: 'usgtrzba', password: 'Usg-heslo-12345' })).status, 200);
  const before = (await pub.get('/api/display/state')).data;
  const r = await nurse.post(`/api/staff/rooms/${usg.id}/revenue`, { total: '300', card: '100', cash: '150', qr: '50', closedBy: 'Sestra USG' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const after = (await pub.get('/api/display/state')).data;
  assert.equal(after.dayEnd === null, before.dayEnd === null, 'vypnutá ambulancia nemení stav príjmu');
  assert.ok(!after.rooms.some((x) => x.id === usg.id), 'na TV sa neukáže');
  const st = (await nurse.get('/api/staff/state')).data;
  assert.ok(st.revenueDone[usg.id]);
  const d = (await admin.get('/api/admin/revenues')).data;
  assert.ok(d.rooms.some((x) => x.roomId === usg.id && x.total === 300));
});

// 2026-12-02 (Pali): ranná smena uzavrie pokladňu, poobedná pokračuje – tržba dňa = súčet smien
test('Ukončiť smenu: deň pokračuje, Ukončiť deň zapíše poslednú smenu, deň = súčet smien', async () => {
  const st0 = (await admin.get('/api/staff/state')).data;
  const r3 = st0.rooms.find((r) => r.active !== false && r.id !== r1.id && r.id !== r2.id) || null;
  const room = r3 || r1;
  if (!r3) {
    // r1 už má ukončený príjem z predošlého testu – pre tento test stačí, že deň (tržba) ešte ukončený nie je
    const d = (await admin.get(`/api/staff/rooms/${room.id}/revenue`)).data;
    if (d.revenue && d.revenue.dayClosed) await admin.del(`/api/admin/revenues/${d.revenue.day}/${room.id}`);
    await admin.post('/api/staff/day-end', { ended: false, roomId: room.id });
  }
  let r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '300', card: '200', cash: '100', qr: '0' });
  assert.equal(r.status, 400, 'bez mena');
  r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '300', card: '200', cash: '90', qr: '0', closedBy: 'Ranná Anna' });
  assert.equal(r.status, 400, 'nesedí súčet');
  r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '300', card: '200', cash: '100', qr: '0', closedBy: 'Ranná Anna', note: 'ráno' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.shiftNo, 1);
  assert.equal(r.data.revenue.total, 300);
  assert.equal(r.data.revenue.dayClosed, false);
  let st = (await admin.get('/api/staff/state')).data;
  assert.ok(!st.revenueDone[room.id], 'deň nie je ukončený');
  assert.equal(st.shiftsDone[room.id].length, 1);
  assert.equal(st.shiftsDone[room.id][0].closedBy, 'Ranná Anna');
  assert.equal(st.shiftsDone[room.id][0].total, undefined, 'stav bez súm');
  // pacienti sa dajú ďalej pridávať aj vyvolávať (smena neukončí príjem)
  assert.ok(!st.intakeEnded[room.id]);
  // poobedná smena ukončí deň
  r = await admin.post(`/api/staff/rooms/${room.id}/revenue`, { total: '200,50', card: '100', cash: '100,50', qr: '0', closedBy: 'Poobedná Eva' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.shiftNo, 2);
  assert.equal(r.data.revenue.total, 500.5);
  assert.equal(r.data.revenue.cash, 200.5);
  assert.equal(r.data.revenue.dayClosed, true);
  assert.equal(r.data.revenue.closedBy, 'Ranná Anna, Poobedná Eva');
  assert.equal(r.data.shifts.length, 2);
  st = (await admin.get('/api/staff/state')).data;
  assert.ok(st.revenueDone[room.id]);
  assert.ok(st.intakeEnded[room.id], 'ukončenie dňa ukončí aj prijímanie');
  // po ukončení dňa sa nová smena uzavrieť nedá, oprava smeny áno
  r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '1', card: '1', closedBy: 'X' });
  assert.equal(r.status, 409);
  r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { shiftNo: 1, total: '310', card: '210', cash: '100', qr: '0' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.revenue.total, 510.5);
  assert.equal(r.data.revenue.dayClosed, true);
  // oprava cez Ukončiť deň (staršia Sestra) opraví poslednú smenu
  r = await admin.post(`/api/staff/rooms/${room.id}/revenue`, { total: '210,50', card: '110', cash: '100,50', qr: '0' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.revenue.total, 520.5);
  // evidencia správcu a manažéra: deň = súčet smien, smeny v detaile
  const today = r.data.revenue.day;
  const f = (await admin.get(`/api/admin/revenues?from=${today}&to=${today}`)).data;
  const rec = f.days[0].rooms.find((x) => x.roomId === room.id);
  assert.equal(rec.total, 520.5);
  assert.equal(rec.shifts.length, 2);
  assert.equal(rec.shifts[0].closedBy, 'Ranná Anna');
  const lg = (await admin.get(`/api/admin/revenues/${today}/${room.id}/log`)).data.log;
  assert.ok(lg.some((x) => x.action === '1. smena'));
  // zmazanie záznamu správcom zmaže aj smeny
  assert.equal((await admin.del(`/api/admin/revenues/${today}/${room.id}`)).status, 200);
  const d = (await admin.get(`/api/staff/rooms/${room.id}/revenue`)).data;
  assert.equal(d.revenue, null);
  assert.equal(d.shifts.length, 0);
});

// 2026-12-02 (Pali): „niektorí pacienti platia faktúrou so splatnosťou“ – faktúra ako ďalší spôsob platby
test('Faktúra: v smene, v dni, v evidencii aj u manažéra; starší zápis bez faktúry = 0', async () => {
  const room = (await admin.post('/api/admin/rooms', { name: 'Pokladňa faktúry' })).data;
  await admin.put(`/api/admin/rooms/${room.id}`, { name: room.name, sortOrder: 20, active: false });
  // súčet musí sedieť aj s faktúrou
  let r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '1500', card: '100', cash: '0', qr: '0', closedBy: 'Ranná' });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /faktúra/);
  r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '1500', card: '100', cash: '0', qr: '0', invoice: '1 400', closedBy: 'Ranná' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.shifts[0].invoice, 1400);
  assert.equal(r.data.revenue.invoice, 1400);
  assert.equal(r.data.revenue.dayClosed, false);
  // Ukončiť deň zo staršej Sestry (bez poľa faktúra) – faktúra = 0, deň = súčet smien
  r = await admin.post(`/api/staff/rooms/${room.id}/revenue`, { total: '50', card: '50', cash: '0', qr: '0', closedBy: 'Poobedná' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.revenue.total, 1550);
  assert.equal(r.data.revenue.invoice, 1400);
  assert.equal(r.data.shifts[1].invoice, 0);
  const today = r.data.revenue.day;
  const f = (await admin.get(`/api/admin/revenues?from=${today}&to=${today}`)).data;
  assert.ok(f.total.invoice >= 1400);
  assert.equal(f.rooms.find((x) => x.roomId === room.id).invoice, 1400);
  assert.ok(f.months.every((x) => typeof x.invoice === 'number'));
  const lg = (await admin.get(`/api/admin/revenues/${today}/${room.id}/log`)).data.log;
  assert.equal(lg[0].invoice, 1400);
  // správca spätne: faktúra sa zapíše; bez faktúry = 0
  const y = new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  r = await admin.put(`/api/admin/revenues/${y}/${room.id}`, { total: '200', card: '0', cash: '0', qr: '0', invoice: '200' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.revenue.invoice, 200);
  r = await admin.put(`/api/admin/revenues/${y}/${room.id}`, { total: '200', card: '200', cash: '0', qr: '0' });
  assert.equal(r.data.revenue.invoice, 0);
  // manažér: denný prehľad aj Financie
  const get = (p) => fetch(s.base + p, { headers: { Authorization: 'Bearer ' + KLUC } }).then((x) => x.json());
  const fin = await get(`/api/manazer/financie?from=${today}&to=${today}`);
  assert.equal(fin.rooms.find((x) => x.roomId === room.id).invoice, 1400);
});

test('migrácia: staršia databáza bez stĺpca faktúra dostane invoice = 0', () => {
  const { DatabaseSync } = require('node:sqlite');
  const path = require('node:path');
  const fs = require('node:fs');
  const os = require('node:os');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'adna-fakt-')), 'stara.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE revenues (day TEXT NOT NULL, room_id INTEGER NOT NULL, room_name TEXT NOT NULL, total INTEGER NOT NULL, card INTEGER NOT NULL,
    cash INTEGER NOT NULL, qr INTEGER NOT NULL, note TEXT, nurse TEXT, doctor TEXT, closed_by TEXT, created_at TEXT NOT NULL, created_by TEXT,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (day, room_id));
    INSERT INTO revenues VALUES ('2026-12-01', 1, 'Amb. 1', 10000, 6000, 4000, 0, '', NULL, NULL, 'X', '2026-12-01T17:00:00Z', NULL, '2026-12-01T17:00:00Z', NULL);`);
  old.close();
  const db = require('../src/db').open(file);
  const r = db.prepare('SELECT invoice, total FROM revenues').get();
  assert.equal(r.invoice, 0);
  assert.equal(r.total, 10000);
  assert.ok(db.prepare('PRAGMA table_info(revenue_shifts)').all().some((c) => c.name === 'invoice'));
  db.close();
});

// 2026-12-04 (Pali): „Prečo ambulancia beží, keď už spravili uzávierky?“ – sestry na konci dňa stláčali „Ukončiť smenu“
test('smena po ukončení prijímania ukončí deň; minulý deň len so smenou je ukončený', async () => {
  const room = r2;
  const d0 = (await admin.get(`/api/staff/rooms/${room.id}/revenue`)).data;
  if (d0.revenue) await admin.del(`/api/admin/revenues/${d0.revenue.day}/${room.id}`);
  await admin.post('/api/staff/day-end', { ended: false, roomId: room.id });
  // počas dňa: striedanie smien – deň beží ďalej
  let r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '100', card: '100', cash: '0', qr: '0', closedBy: 'Ranná' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.revenue.dayClosed, false);
  assert.equal(r.data.revenue.shiftOnly, true);
  assert.ok(!r.data.closedDay);
  // po „Ukončiť prijímanie“ je uzávierka pokladne koniec dňa
  await admin.post('/api/staff/day-end', { ended: true, roomId: room.id });
  r = await admin.post(`/api/staff/rooms/${room.id}/shift`, { total: '50', card: '0', cash: '50', qr: '0', closedBy: 'Poobedná' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.closedDay, true);
  assert.equal(r.data.revenue.dayClosed, true);
  assert.equal(r.data.revenue.total, 150);
  assert.ok((await admin.get('/api/staff/state')).data.revenueDone[room.id]);
  // starší deň, kde sa zapísala len smena (day_closed = 0), sa už neukazuje ako bežiaci
  const today = (await pub.get('/api/health')).data.day;
  const y = new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  const t = new Date().toISOString();
  s.db.prepare(`INSERT INTO revenues (day, room_id, room_name, total, card, cash, qr, invoice, note, closed_by, day_closed, created_at, updated_at)
    VALUES (?, ?, 'Amb.', 7000, 7000, 0, 0, 0, '', 'Ranná', 0, ?, ?)`).run(y, room.id, t, t);
  const d = (await admin.get(`/api/admin/revenues?from=${y}&to=${y}`)).data;
  const x = d.days[0].rooms.find((q) => q.roomId === room.id);
  assert.equal(x.dayClosed, true);
});
