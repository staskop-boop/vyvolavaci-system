'use strict';
// 2026-11-30 (Pali): hlavný agent posiela zhrnutie a návrhy do Microsoft Teams (Workflows).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
h.freshDataDir();
const clock = require('../src/clock');
const agenti = require('../src/agenti');

const piatok = () => new Date(Date.parse(agenti.pondelok(clock.today()) + 'T12:00:00Z') + 4 * 86400000).toISOString().slice(0, 10);
const sent = [];
let fail = false;
const teamsFetch = async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); return { ok: !fail, status: fail ? 400 : 202 }; };
let s, admin;
before(async () => { s = await h.start({ teamsFetch }); admin = await h.setupAndLogin(s); });
after(() => s.close());

const URL_OK = 'https://prod-01.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sig=TAJNE';

test('Teams: adresa len z Workflows, celá adresa sa späť neposiela', async () => {
  assert.equal((await admin.get('/api/admin/agents/teams')).data.configured, false);
  assert.equal((await admin.put('/api/admin/agents/teams', { url: 'http://example.com/x' })).status, 400);
  assert.equal((await admin.put('/api/admin/agents/teams', { url: 'https://zly.example.com/hook' })).status, 400);
  const r = await admin.put('/api/admin/agents/teams', { url: URL_OK });
  assert.equal(r.status, 200); assert.equal(r.data.configured, true);
  assert.ok(!JSON.stringify(r.data).includes('TAJNE'));
  const st = (await admin.get('/api/staff/state')).data;
  assert.ok(!JSON.stringify(st).includes('TAJNE'), 'sestry adresu nedostanú');
  assert.equal((await h.client(s.base).get('/api/admin/agents/teams')).status, 401);
});

test('Teams: skúšobná správa – adaptívna karta so zhrnutím, bez identifikátorov', async () => {
  const r = await admin.post('/api/admin/agents/teams/test');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, URL_OK);
  const card = sent[0].body.attachments[0];
  assert.equal(card.contentType, 'application/vnd.microsoft.card.adaptive');
  const text = JSON.stringify(card.content);
  assert.match(text, /Skúšobná správa/); assert.match(text, /Vyhodnotené obdobie/);
  assert.equal((await admin.get('/api/admin/agents/teams')).data.lastOk, true);
  fail = true;
  const bad = await admin.post('/api/admin/agents/teams/test');
  assert.equal(bad.status, 502); assert.match(bad.data.error.message, /HTTP 400/);
  assert.match((await admin.get('/api/admin/agents/teams')).data.lastError, /HTTP 400/);
  fail = false;
});

test('Teams: týždenné vyhodnotenie v piatok po 18:00 sa pošle samo', async () => {
  const kiosk = h.client(s.base);
  const t = (await kiosk.post('/api/kiosk/tickets', { requestId: require('node:crypto').randomUUID() })).data.ticket;
  const room = (await admin.get('/api/staff/state')).data.rooms[0].id;
  await admin.post(`/api/staff/tickets/${t.id}/call`, { roomId: room });
  const n = sent.length;
  const rep = agenti.moznoATeams(s.store, clock.localToIso(piatok(), '19:00'), { fetchImpl: teamsFetch });
  assert.ok(rep);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sent.length, n + 1);
  assert.ok(!JSON.stringify(sent[n].body).includes('Skúšobná'));
  // vypnutie
  await admin.put('/api/admin/agents/teams', { url: '' });
  assert.equal((await admin.get('/api/admin/agents/teams')).data.configured, false);
});
