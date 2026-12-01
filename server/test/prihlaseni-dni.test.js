'use strict';
// 2026-12-01 (Pali): kto je prihlásený na ambulancii (sestry aj lekári) a koľko dní kto robil
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const h = require('./helpers');
h.freshDataDir();

let s, admin, kiosk, rooms, day;
before(async () => {
  s = await h.start({ kioskRateLimit: 100000 }); admin = await h.setupAndLogin(s); kiosk = h.client(s.base);
  const st = (await admin.get('/api/staff/state')).data;
  rooms = st.rooms; day = st.day;
});
after(() => s.close());

function wsOpen(cookie) {
  const ws = new WebSocket(s.base.replace('http', 'ws') + '/ws?channel=staff', { headers: { Cookie: cookie } });
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  const waitFor = async (pred, ms = 3000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const m = msgs.slice().reverse().find(pred); if (m) return m; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('správa neprišla');
  };
  return { ws, msgs, waitFor, opened: new Promise((r) => ws.on('open', r)) };
}
async function login(username, password, deviceLabel = 'Sestra') {
  const c = h.client(s.base);
  const r = await c.post('/api/auth/login', { username, password, deviceLabel });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return c;
}

test('prihlásení: lekár a sestra v Sestre áno, Prehľad v mobile nie', async () => {
  assert.equal((await admin.post('/api/admin/users', { username: 'kudela', password: 'Heslo-lekara-01', doctorName: 'MUDr. Ján Kúdela' })).status, 201);
  assert.equal((await admin.post('/api/admin/users', { username: 'fetykova', password: 'Heslo-sestry-01', nurseName: 'Daniela Fetyková' })).status, 201);
  assert.equal((await admin.post('/api/admin/users', { username: 'ambulancia1', password: 'Heslo-ambul-01', roomId: rooms[0].id })).status, 201);
  // ráno: lekár v ambulancii 1, sestra v ambulancii 2
  assert.equal((await admin.post(`/api/staff/rooms/${rooms[0].id}/doctor`, { name: 'MUDr. Ján Kúdela' })).status, 200);
  assert.equal((await admin.post(`/api/staff/rooms/${rooms[1].id}/nurse`, { name: 'Daniela Fetyková' })).status, 200);

  const lek = await login('kudela', 'Heslo-lekara-01', 'Sestra (mobil)');
  const ses = await login('fetykova', 'Heslo-sestry-01');
  const amb = await login('ambulancia1', 'Heslo-ambul-01');
  const doma = await login('kudela', 'Heslo-lekara-01', 'Prehľad (mobil)');
  const a = wsOpen(lek.cookie), b = wsOpen(ses.cookie), c = wsOpen(amb.cookie), d = wsOpen(doma.cookie);
  await Promise.all([a.opened, b.opened, c.opened, d.opened]);
  const m = await d.waitFor((x) => x.type === 'staff.state' && (x.state.online || []).length === 3);
  const on = m.state.online;
  const doc = on.find((x) => x.kind === 'doctor');
  assert.equal(doc.name, 'MUDr. Ján Kúdela'); assert.equal(doc.roomId, rooms[0].id, 'lekár je pri ambulancii, kde je dnes zadaný');
  assert.equal(doc.device, 'Sestra (mobil)');
  const nur = on.find((x) => x.kind === 'nurse');
  assert.equal(nur.name, 'Daniela Fetyková'); assert.equal(nur.roomId, rooms[1].id);
  const room = on.find((x) => x.kind === 'room');
  assert.equal(room.name, 'ambulancia1'); assert.equal(room.roomId, rooms[0].id);
  assert.equal(on.some((x) => /Prehľad/.test(x.device)), false, 'Prehľad v mobile sa neráta ako prihlásenie na ambulancii');

  // odhlásenie (zatvorenie aplikácie) – zo zoznamu zmizne
  b.ws.close();
  await a.waitFor((x) => x.type === 'staff.state' && x.state.online.length === 2 && !x.state.online.some((y) => y.kind === 'nurse'));
  a.ws.close(); c.ws.close(); d.ws.close();
});

test('počítač ambulancie: konto (napr. admin) sa ukáže pri ambulancii, ktorú má Sestra vybranú', async () => {
  const a = wsOpen(admin.cookie);
  await a.opened;
  await a.waitFor((x) => x.type === 'staff.state' && x.state.online.some((o) => o.kind === 'admin' && o.roomId == null));
  a.ws.send(JSON.stringify({ type: 'room', roomId: rooms[0].id }));
  const m = await a.waitFor((x) => x.type === 'staff.state' && x.state.online.some((o) => o.kind === 'admin' && o.roomId === rooms[0].id));
  assert.equal(m.state.doctors[rooms[0].id], 'MUDr. Ján Kúdela', 'lekár zadaný pri tej istej ambulancii');
  a.ws.send(JSON.stringify({ type: 'room', roomId: 99999 }));   // neexistujúca ambulancia sa ignoruje
  await a.waitFor((x) => x.type === 'staff.state' && x.state.online.some((o) => o.kind === 'admin' && o.roomId == null));
  a.ws.close();
});

test('odpracované dni: zadanie pri ambulancii, prihlásenie a pacienti; len správca', async () => {
  // starší deň (24. 11.) – sestra mala pacienta, lekár bol zadaný; deň pred ostrým štartom sa neráta
  const ins = s.store.db.prepare("INSERT INTO tickets (day, seq, code, status, created_at, room_id) VALUES (?, ?, ?, 'done', ?, ?)");
  const tid = Number(ins.run('2026-11-24', 1, '001', '2026-11-24T08:00:00.000Z', rooms[0].id).lastInsertRowid);
  s.store.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, doctor, nurse, stage) VALUES (?, 'call', ?, ?, ?, ?, 'nurse')")
    .run(tid, '2026-11-24T08:05:00.000Z', rooms[0].id, 'MUDr. Ján Kúdela', 'Natália Kopčáková');
  const old = Number(ins.run('2026-11-20', 1, '001', '2026-11-20T08:00:00.000Z', rooms[0].id).lastInsertRowid);
  s.store.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, doctor, nurse, stage) VALUES (?, 'call', ?, ?, ?, ?, 'nurse')")
    .run(old, '2026-11-20T08:05:00.000Z', rooms[0].id, 'MUDr. Ján Kúdela', 'Natália Kopčáková');
  // preklep v mene sestry a hneď oprava – preklep sa ako odpracovaný deň nezapočíta
  await admin.post(`/api/staff/rooms/${rooms[0].id}/nurse`, { name: 'Bianka Sotakova' });
  await admin.post(`/api/staff/rooms/${rooms[0].id}/nurse`, { name: 'Bianka Sotáková' });
  // dnes: pacient vyvolaný v ambulancii 1
  const t = (await kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID() })).data.ticket;
  assert.equal((await admin.post(`/api/staff/tickets/${t.id}/call`, { roomId: rooms[0].id })).status, 200);

  const nurse = await login('fetykova', 'Heslo-sestry-01');
  assert.equal((await nurse.get('/api/admin/work-days?from=2026-11-01&to=' + day)).status, 403, 'odpracované dni vidí len správca');
  const r = await admin.get('/api/admin/work-days?from=2026-11-01&to=' + day);
  assert.equal(r.status, 200);
  assert.equal(r.data.from, '2026-11-23', 'počíta sa od ostrého štartu štatistík');
  const p = (n) => r.data.people.find((x) => x.name === n);
  const kud = p('MUDr. Ján Kúdela');
  assert.equal(kud.kind, 'doctor');
  assert.equal(kud.days, day === '2026-11-24' ? 1 : 2, '24. 11. (pacient) + dnes (zadaný, prihlásený)');
  assert.ok(kud.dates.includes('2026-11-24')); assert.ok(!kud.dates.includes('2026-11-20'));
  assert.equal(kud.loginDays, 1);
  assert.equal(p('Natália Kopčáková').days, 1);
  assert.equal(p('Natália Kopčáková').kind, 'nurse');
  assert.equal(p('Daniela Fetyková').days, 1);
  assert.equal(p('Bianka Sotáková').days, 1);
  assert.equal(p('Bianka Sotakova'), undefined, 'prepísané meno (preklep) sa nepočíta');
  assert.equal(p('ambulancia1'), undefined, 'konto ambulancie nie je osoba');
  assert.equal(p('admin'), undefined, 'správca sa nepočíta');
  assert.equal(r.data.people[0].kind, 'doctor', 'najprv lekári, potom sestry');
});
