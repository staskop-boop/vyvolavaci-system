'use strict';
// 2026-12-02 (Pali), číslovanie 2026-12-04: Ambulancia č. 3 (USG) a Ambulancia č. 4 (výkony, prioritne hemoroidy) s vlastnou TV a výberom v kiosku.
// Kým sa druhá čakáreň nezapne, všetko funguje ako doteraz (overuje aj zvyšok testov).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { freshDataDir, start, client, setupAndLogin } = require('./helpers');

freshDataDir();

function open(s, query) {
  const ws = new WebSocket(s.base.replace('http', 'ws') + '/ws?channel=display' + (query ? '&' + query : ''));
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  return { ws, msgs, ready: new Promise((r) => ws.on('open', r)) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('druhá čakáreň: Amb. 3 a USG na TV 2, výber v kiosku', async (t) => {
  const s = await start({ requireStaff: true, kioskRateLimit: 100000 });
  t.after(() => s.close());
  const admin = await setupAndLogin(s);
  const kiosk = client(s.base);
  const reg = (reasonId) => kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID(), ...(reasonId ? { reasonId } : {}) });
  let rooms = (await admin.get('/api/admin/rooms')).data.rooms;
  const [a1, a2] = rooms;

  await t.test('predvolene: všetky ambulancie na TV 1, kiosk bez výberu', async () => {
    assert.ok(rooms.every((r) => r.screen === 1));
    const cfg = (await kiosk.get('/api/public/config')).data;
    assert.equal(cfg.kioskReasons, null);
    const d2 = (await kiosk.get('/api/display/state?tv=2')).data;
    assert.equal(d2.screenNo, 2);
    assert.deepEqual(d2.rooms, [], 'TV 2 je prázdna, kým sa nič nezapne');
    // výber sa ignoruje, kým je vypnutý – pacient ide ako doteraz do spoločného radu
    await admin.post(`/api/staff/rooms/${a1.id}/doctor`, { name: 'MUDr. Test Jeden' });
    const r = await reg('hemoroidy');
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const tk = (await admin.get('/api/staff/state')).data.tickets.find((x) => x.code === r.data.ticket.code);
    assert.equal(tk.homeRoomId, null); assert.equal(tk.screen, 1); assert.equal(tk.visitReason, null);
  });

  await t.test('zapnutie druhej čakárne: Amb. 3 a Amb. 4 (USG) na TV 2', async () => {
    const r = await admin.post('/api/admin/rooms/second-screen', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.rooms.map((x) => x.name).sort(), ['Ambulancia č. 3 (USG)', 'Ambulancia č. 4']);
    // opakované zapnutie nič nezdvojí
    await admin.post('/api/admin/rooms/second-screen', {});
    rooms = (await admin.get('/api/admin/rooms')).data.rooms;
    assert.equal(rooms.filter((x) => /USG/.test(x.name)).length, 1);
    assert.equal(rooms.filter((x) => /č\. 3/.test(x.name)).length, 1);
    const d1 = (await kiosk.get('/api/display/state')).data;
    assert.deepEqual(d1.rooms.map((x) => x.name), [a1.name, a2.name], 'TV 1 ukazuje len Amb. 1 a 2');
    const d2 = (await kiosk.get('/api/display/state?tv=2')).data;
    assert.deepEqual(d2.rooms.map((x) => x.name), ['Ambulancia č. 3 (USG)', 'Ambulancia č. 4']);
  });

  await t.test('kiosk: hemoroidy na Amb. 3, USG na Amb. 4, varixy do radu Amb. 1 a 2', async () => {
    const a3 = rooms.find((x) => x.name === 'Ambulancia č. 4');
    const usg = rooms.find((x) => /USG/.test(x.name));
    let r = await admin.put('/api/admin/settings', { kiosk: { reasonsEnabled: true } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const cfg = (await kiosk.get('/api/public/config')).data;
    assert.ok(cfg.kioskReasons.some((x) => x.id === 'hemoroidy'));
    assert.ok(!JSON.stringify(cfg.kioskReasons).includes('target'), 'kiosk nevidí interné ciele');

    // Amb. 3 ešte nemá lekára → „prioritne“ = ak tam dnes nikto nie je, ide do radu Amb. 1 a 2
    r = await reg('hemoroidy');
    assert.equal(r.status, 201);
    let st = (await admin.get('/api/staff/state')).data;
    let tk = st.tickets.find((x) => x.code === r.data.ticket.code);
    assert.equal(tk.homeRoomId, null); assert.equal(tk.screen, 1); assert.equal(tk.visitReason, 'Hemoroidy');

    await admin.post(`/api/staff/rooms/${a3.id}/doctor`, { name: 'MUDr. Test Tri' });
    await admin.post(`/api/staff/rooms/${usg.id}/doctor`, { name: 'MUDr. Test USG' });
    const hem = await reg('hemoroidy');
    const us = await reg('usg');
    const var1 = await reg('varixy');
    st = (await admin.get('/api/staff/state')).data;
    const byCode = (c) => st.tickets.find((x) => x.code === c);
    assert.equal(byCode(hem.data.ticket.code).homeRoomId, a3.id);
    assert.equal(byCode(us.data.ticket.code).homeRoomId, usg.id);
    tk = byCode(var1.data.ticket.code);
    assert.equal(tk.homeRoomId, null); assert.equal(tk.screen, 1); assert.equal(tk.visitReason, 'Kŕčové žily (varixy)');

    // každá TV ukazuje len svoj rad
    const q1 = (await kiosk.get('/api/display/state')).data.queue.map((x) => x.code);
    const q2 = (await kiosk.get('/api/display/state?tv=2')).data.queue.map((x) => x.code);
    assert.ok(q1.includes(var1.data.ticket.code) && !q1.includes(hem.data.ticket.code) && !q1.includes(us.data.ticket.code));
    assert.deepEqual(q2.sort(), [hem.data.ticket.code, us.data.ticket.code].sort());
    const pub = JSON.stringify((await kiosk.get('/api/display/state?tv=2')).data);
    assert.ok(!pub.includes('Hemoroidy'), 'TV neprezradí, s čím pacient prišiel');

    r = await kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID(), reasonId: 'neexistuje' });
    assert.equal(r.status, 400);
  });

  await t.test('vyvolanie: Amb. 1 nevolá pacientov druhej čakárne, vyvolanie zaznie len na svojej TV', async () => {
    const a3 = rooms.find((x) => x.name === 'Ambulancia č. 4');
    // spoločný pacient TV 2 (pridala sestra z Amb. 3 ako „ktorákoľvek“)
    let r = await admin.post('/api/staff/cards', { cardNo: 'K2', plannedTime: '07:00', roomId: null, screen: 2 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.ticket.screen, 2);
    const tv1 = open(s), tv2 = open(s, 'tv=2');
    await Promise.all([tv1.ready, tv2.ready]);
    await wait(100);
    // Amb. 1: K2 má najskorší termín, ale patrí k TV 2 → Amb. 1 vyvolá niekoho zo svojho radu
    r = await admin.post('/api/staff/call-next', { roomId: a1.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const c1 = (await admin.get('/api/staff/state')).data.tickets.find((x) => x.id === r.data.ticket.id);
    assert.notEqual(c1.code, 'K2');
    assert.ok(c1.screen === 1 && (c1.homeRoomId == null || c1.homeRoomId === a1.id));
    // Amb. 3: najskôr K2 (07:00)
    r = await admin.post('/api/staff/call-next', { roomId: a3.id });
    assert.equal(r.data.ticket.code, 'K2');
    await wait(200);
    const calls1 = tv1.msgs.filter((m) => m.type === 'call').map((m) => m.call.code);
    const calls2 = tv2.msgs.filter((m) => m.type === 'call').map((m) => m.call.code);
    assert.deepEqual(calls1, [c1.code]);
    assert.deepEqual(calls2, ['K2']);
    const last1 = tv1.msgs.filter((m) => m.type === 'display.state').pop().state;
    const last2 = tv2.msgs.filter((m) => m.type === 'display.state').pop().state;
    assert.equal(last1.current.code, c1.code);
    assert.equal(last2.current.code, 'K2');
    assert.equal(last2.rooms.find((x) => x.id === a3.id).current, 'K2');
    tv1.ws.close(); tv2.ws.close();
  });

  await t.test('presun na „Ktorákoľvek“ ponechá pacienta pri obrazovke jeho ambulancie', async () => {
    const usg = rooms.find((x) => /USG/.test(x.name));
    const st = (await admin.get('/api/staff/state')).data;
    const tk = st.tickets.find((x) => x.homeRoomId === usg.id && x.status === 'waiting');
    const r = await admin.post(`/api/staff/tickets/${tk.id}/room`, { roomId: null });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.ticket.homeRoomId, null);
    assert.equal(r.data.ticket.screen, 2);
    const r2 = await admin.post(`/api/staff/tickets/${tk.id}/room`, { roomId: a2.id });
    assert.equal(r2.data.ticket.screen, 1);
  });

  await t.test('kiosk s identifikátorom: posledné 4 číslice rodného čísla, len pre personál', async () => {
    let r = await admin.put('/api/admin/settings', { kiosk: { askId: true } });
    assert.equal(r.status, 200);
    assert.equal((await kiosk.get('/api/public/config')).data.kioskAskId, true);
    for (const bad of [undefined, '123', '12345', 'abcd']) {
      r = await kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID(), reasonId: 'varixy', ...(bad ? { patientId: bad } : {}) });
      assert.equal(r.status, 400, String(bad)); assert.equal(r.data.error.code, 'BAD_ID');
    }
    r = await kiosk.post('/api/kiosk/tickets', { requestId: crypto.randomUUID(), reasonId: 'varixy', patientId: '0423' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.ok(!JSON.stringify(r.data).includes('0423'), 'kiosk odpoveď identifikátor neobsahuje');
    const tk = (await admin.get('/api/staff/state')).data.tickets.find((x) => x.code === r.data.ticket.code);
    assert.equal(tk.staffNote, '0423');
    assert.ok(!JSON.stringify((await kiosk.get('/api/display/state')).data).includes('0423'), 'TV identifikátor nevidí');
    await admin.put('/api/admin/settings', { kiosk: { askId: false } });
    r = await reg('varixy');
    assert.equal(r.status, 201, 'vypnuté → bez identifikátora');
  });

  await t.test('nastavenie kiosku sa kontroluje', async () => {
    let r = await admin.put('/api/admin/settings', { kiosk: { reasons: [{ label: 'X', target: 'kamkolvek' }] } });
    assert.equal(r.status, 400);
    r = await admin.put('/api/admin/settings', { kiosk: { reasonsEnabled: true, reasons: [] } });
    assert.equal(r.status, 400);
    r = await admin.put('/api/admin/rooms/' + a1.id, { screen: 3 });
    assert.equal(r.status, 400);
    r = await admin.put('/api/admin/settings', { kiosk: { reasonsEnabled: false } });
    assert.equal(r.status, 200);
    assert.equal((await kiosk.get('/api/public/config')).data.kioskReasons, null);
  });
});
