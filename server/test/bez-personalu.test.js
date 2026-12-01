'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { freshDataDir, start, client, setupAndLogin } = require('./helpers');

freshDataDir();

// 2026-12-01 (Pali): prvého pacienta dňa nemožno pridať, kým pri ambulancii nie je zadaný personál
test('prvý pacient len pri zadanom personáli', async (t) => {
  const s = await start({ requireStaff: true });
  t.after(() => s.close());
  const admin = await setupAndLogin(s);
  const kiosk = client(s.base);
  const [a1, a2] = (await admin.get('/api/admin/rooms')).data.rooms;
  const reg = () => kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID() });

  await t.test('bez personálu: Sestra ani tablet pacienta nepridajú', async () => {
    let r = await admin.post('/api/staff/cards', { cardNo: '1', plannedTime: '08:00', roomId: a1.id });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.error.code, 'NO_STAFF');
    assert.match(r.data.error.message, new RegExp(`${a1.name}: ešte nie je zadaný personál`));
    r = await admin.post('/api/staff/cards', { cardNo: '1', plannedTime: '08:00', roomId: null });
    assert.equal(r.status, 409);
    assert.match(r.data.error.message, /V žiadnej ambulancii/);
    r = await reg();
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, 'NO_STAFF');
    assert.equal((await admin.get('/api/staff/state')).data.tickets.length, 0, 'nič sa nepridalo');
  });

  await t.test('lekár v ambulancii 1 – pacient do nej áno, do ambulancie 2 nie', async () => {
    let r = await admin.post(`/api/staff/rooms/${a1.id}/doctor`, { name: 'MUDr. Test' });
    assert.equal(r.status, 200);
    r = await admin.post('/api/staff/cards', { cardNo: '1', plannedTime: '08:00', roomId: a1.id });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await admin.post('/api/staff/cards', { cardNo: '2', plannedTime: '08:10', roomId: a2.id });
    assert.equal(r.status, 409);
    assert.match(r.data.error.message, new RegExp(a2.name));
    // spoločný pacient a tablet – stačí personál v ktorejkoľvek ambulancii
    r = await admin.post('/api/staff/cards', { cardNo: '3', plannedTime: '08:20', roomId: null });
    assert.equal(r.status, 201);
    r = await reg();
    assert.equal(r.status, 201, JSON.stringify(r.data));
  });

  await t.test('sestra stačí; keď už pacient v ambulancii je, ďalší ide vždy', async () => {
    let r = await admin.post(`/api/staff/rooms/${a2.id}/nurse`, { name: 'Sestra Test' });
    assert.equal(r.status, 200);
    r = await admin.post('/api/staff/cards', { cardNo: '2', plannedTime: '08:10', roomId: a2.id });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await admin.post(`/api/staff/rooms/${a2.id}/nurse`, { name: '' });   // meno sestry zmazané
    r = await admin.post('/api/staff/cards', { cardNo: '4', plannedTime: '08:30', roomId: a2.id });
    assert.equal(r.status, 201, 'nie je to prvý pacient ambulancie');
  });
});
