'use strict';
// 2026-11-30 (Pali): agent dozoru prevádzky – pri probléme počas dňa hneď upozorní v Teams s odporúčaním.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
h.freshDataDir();
const clock = require('../src/clock');
const dozor = require('../src/dozor');

const sent = [];
const teamsFetch = async (url, o) => { sent.push(JSON.parse(o.body)); return { ok: true, status: 202 }; };
let s, admin;
before(async () => { s = await h.start({ teamsFetch }); admin = await h.setupAndLogin(s); });
after(() => s.close());

const day = clock.today();
const now = clock.localToIso(day, '10:00');
const pred = (min) => new Date(Date.parse(now) - min * 60000).toISOString();
let seq = 500;
function ticket(o) {
  const n = ++seq;
  return Number(s.store.db.prepare(`INSERT INTO tickets (day, seq, code, status, created_at, called_at, room_id, home_room_id, stage, to_doctor_at, planned_at, staff_note, print_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok')`).run(day, n, 'D' + n, o.status || 'waiting', o.created || pred(5), o.called || null, o.room || null, o.home || null,
    o.stage || 'nurse', o.toDoc || null, o.planned || null, 'Tajné Meno').lastInsertRowid);
}

test('dozor: zistí dlhé čakanie, rad u lekára, zabudnuté ukončenie, nečinnú ambulanciu a odpojenú TV a pošle to do Teams', async () => {
  await admin.put('/api/admin/agents/teams', { url: 'https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=x' });
  const db = s.store.db;
  const ins = db.prepare('INSERT INTO rooms (name, sort_order, active) VALUES (?, ?, 1)');
  const r1 = Number(ins.run('Ambulancia Dozor 1', 91).lastInsertRowid);
  const r2 = Number(ins.run('Ambulancia Dozor 2', 92).lastInsertRowid);
  const r3 = Number(ins.run('Ambulancia Dozor 3', 93).lastInsertRowid);
  ticket({ created: pred(45), home: r1 });                                                    // čaká k sestre 45 min
  for (let i = 0; i < 3; i++) ticket({ stage: 'doctor', home: r1, toDoc: pred(25), created: pred(60) });   // rad u lekára
  ticket({ status: 'called', room: r2, home: r2, called: pred(70), created: pred(80) });     // „v ambulancii“ 70 min
  ticket({ created: pred(25), home: r3 }); ticket({ created: pred(22), home: r3 });          // r3: čakajú, nikto nevyvolaný
  const zar = dozor.zariadenia();
  zar.on('tv', pred(30)); zar.off('tv', pred(15));
  zar.on('tablet', pred(30));                                                                // tablet pripojený – bez upozornenia

  const nove = await dozor.dozor(s.store, { now, zar, fetchImpl: teamsFetch });
  const kinds = nove.map((p) => p.key);
  assert.ok(kinds.includes('cakanie-sestra'), kinds.join());
  assert.ok(kinds.includes(`rad-lekar-${r1}`));
  assert.ok(kinds.includes(`zabudnute-${r2}`));
  assert.ok(kinds.includes(`necinna-${r3}`));
  assert.ok(!kinds.includes(`necinna-${r2}`), 'ambulancia s pacientom vnútri nie je nečinná');
  assert.ok(kinds.includes('zariadenie-tv'));
  assert.ok(!kinds.includes('zariadenie-tablet'));
  assert.equal(sent.length, nove.length, 'každé upozornenie ide do Teams');
  const txt = JSON.stringify(sent);
  assert.match(txt, /Dozor prevádzky AdNa/);
  assert.match(txt, /Odporúčanie/);
  assert.ok(!txt.includes('Tajné Meno') && !/D5\d\d/.test(txt), 'nič o pacientoch');

  // ten istý problém najskôr o hodinu
  const n = sent.length;
  assert.deepEqual(await dozor.dozor(s.store, { now: new Date(Date.parse(now) + 10 * 60000).toISOString(), zar, fetchImpl: teamsFetch }), []);
  assert.equal(sent.length, n);
  // mimo ordinačných hodín nič
  assert.deepEqual(await dozor.dozor(s.store, { now: clock.localToIso(day, '05:30'), zar, fetchImpl: teamsFetch }), []);

  const st = (await admin.get('/api/admin/agents/dozor')).data;
  assert.equal(st.enabled, true); assert.equal(st.today.length, nove.length);
  const k = require('../src/teams-bot').kontext(s.store);
  assert.ok(Array.isArray(k.teraz.problemyPrave)); assert.equal(k.dnesneUpozorneniaDozoru.length, nove.length);
  assert.ok((await admin.get('/api/admin/agents')).data.agents.some((a) => a.id === 'dozor'));
});

test('dozor: správca ho vypne, len správca', async () => {
  const off = await admin.put('/api/admin/agents/dozor', { enabled: false });
  assert.equal(off.data.enabled, false);
  assert.deepEqual(await dozor.dozor(s.store, { now: new Date(Date.parse(now) + 3 * 3600000).toISOString(), fetchImpl: teamsFetch }), []);
  await admin.put('/api/admin/agents/dozor', { enabled: true });
  assert.equal((await h.client(s.base).get('/api/admin/agents/dozor')).status, 401);
});
