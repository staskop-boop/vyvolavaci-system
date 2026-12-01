'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('./helpers');
h.freshDataDir();
const KLUC = 'testovaci-kluc-manazera-0123456789abcdef';
process.env.ADNA_MANAZER_KLUC_SHA256 = crypto.createHash('sha256').update(KLUC).digest('hex');

let s, admin, kiosk;
before(async () => { s = await h.start({ kioskRateLimit: 100000 }); admin = await h.setupAndLogin(s); kiosk = h.client(s.base); });
after(() => s.close());

const get = (p, key) => fetch(s.base + p, { headers: key ? { Authorization: 'Bearer ' + key } : {} }).then(async (r) => ({ status: r.status, data: await r.json() }));

test('manažérsky prehľad: bez kľúča alebo so zlým kľúčom 401', async () => {
  assert.equal((await get('/api/manazer/den')).status, 401);
  assert.equal((await get('/api/manazer/den', 'zly-kluc-zly-kluc-zly-kluc')).status, 401);
});

test('manažérsky prehľad: dnešok – počty, lekári, priebeh po hodinách, práve teraz, bez osobných údajov', async () => {
  const st = (await admin.get('/api/staff/state')).data;
  const [r1] = st.rooms;
  await admin.post(`/api/staff/rooms/${r1.id}/doctor`, { name: 'MUDr. Test Manažér' });
  const reg = async () => (await kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID() })).data.ticket;
  const a = await reg(); const b = await reg(); await reg();
  await admin.post(`/api/staff/tickets/${a.id}/call`, { roomId: r1.id });
  await admin.post(`/api/staff/tickets/${a.id}/to-doctor`, { direct: true });
  await admin.post(`/api/staff/tickets/${a.id}/done`);
  await admin.post(`/api/staff/tickets/${b.id}/call`, { roomId: r1.id });
  const r = await get('/api/manazer/den?trend=3', KLUC);
  assert.equal(r.status, 200);
  const d = r.data;
  assert.equal(d.day, d.today);
  assert.equal(d.total.patients, 2);
  assert.equal(d.total.done, 1);
  assert.ok(d.doctors.some((x) => x.name === 'MUDr. Test Manažér' && x.done === 1));
  assert.equal(d.hourly.reduce((p, x) => p + x.arrived, 0), 3);
  assert.equal(d.hourly.reduce((p, x) => p + x.called, 0), 2);
  assert.equal(d.live.waitingNurse, 1);
  assert.equal(d.live.atNurse, 1);
  assert.ok(d.live.rooms.some((x) => x.doctor === 'MUDr. Test Manažér' && x.busy));
  assert.equal(d.trend.at(-1).day, d.day);
  const txt = JSON.stringify(d);
  assert.ok(!/note|identifik|code/i.test(txt), 'žiadne identifikátory ani čísla pacientov');
});

test('manažérsky prehľad: deň v budúcnosti je chyba', async () => {
  assert.equal((await get('/api/manazer/den?day=2999-01-01', KLUC)).status, 400);
});
