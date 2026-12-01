'use strict';
// 2026-11-30 (Pali): otázky agentom priamo v Teams (odchádzajúci webhook + Claude nad súhrnnými číslami).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('./helpers');
h.freshDataDir();

const TOKEN = crypto.randomBytes(32).toString('base64');
const calls = [];
let delay = 0, reply = 'Najviac prekračuje plán služba X.';
let toolInput = null;
const claudeCreate = async (p) => { calls.push(p);
  if (toolInput && !p.messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result'))) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'statistiky', input: toolInput }] };
  if (delay) await new Promise((r) => setTimeout(r, delay)); return { stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] }; };
const posted = [];
const teamsFetch = async (url, o) => { posted.push(JSON.parse(o.body)); return { ok: true, status: 202 }; };
let s, admin;
before(async () => { s = await h.start({ claudeCreate, teamsFetch, teamsWaitMs: 300 }); admin = await h.setupAndLogin(s); });
after(() => s.close());

async function teams(text, { token = TOKEN, sign = true } = {}) {
  const body = JSON.stringify({ type: 'message', text: `<at>Agenti</at>&nbsp;${text}`, from: { name: 'Pali' } });
  const sig = crypto.createHmac('sha256', Buffer.from(token, 'base64')).update(Buffer.from(body)).digest('base64');
  const r = await fetch(s.base + '/api/teams/agenti', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(sign ? { Authorization: `HMAC ${sig}` } : {}) }, body });
  return { status: r.status, data: await r.json() };
}

test('Teams bot: vypnutý, kým správca nevloží token; tajomstvá sa späť neposielajú', async () => {
  assert.equal((await teams('ahoj')).status, 403);
  assert.equal((await admin.put('/api/admin/agents/teams-bot', { token: 'zly token!' })).status, 400);
  assert.equal((await admin.put('/api/admin/agents/teams-bot', { apiKey: 'abc' })).status, 400);
  const r = await admin.put('/api/admin/agents/teams-bot', { token: TOKEN, apiKey: 'sk-ant-api03-' + 'x'.repeat(40) });
  assert.equal(r.status, 200); assert.equal(r.data.token, true); assert.equal(r.data.apiKey, true);
  assert.ok(!JSON.stringify(r.data).includes(TOKEN)); assert.ok(!JSON.stringify(r.data).includes('xxxxxxxx'));
  assert.equal((await h.client(s.base).get('/api/admin/agents/teams-bot')).status, 401);
});

test('Teams bot: neplatný podpis sa odmietne', async () => {
  assert.equal((await teams('ahoj', { sign: false })).status, 401);
  assert.equal((await teams('ahoj', { token: crypto.randomBytes(32).toString('base64') })).status, 401);
  assert.equal(calls.length, 0);
});

test('Teams bot: otázka → odpoveď hlavného agenta, Claude dostane len súhrnné čísla', async () => {
  const st = (await admin.get('/api/staff/state')).data;
  await admin.post('/api/staff/cards', { cardNo: '5', roomId: st.rooms[0].id, patientType: 'Vstupné vyšetrenie', staffNote: 'Ján Tajný' });
  const r = await teams('Ktorá služba najviac prekračuje plán?');
  assert.equal(r.status, 200); assert.equal(r.data.type, 'message'); assert.equal(r.data.text, reply);
  const p = calls[0];
  assert.equal(p.model, 'claude-opus-5-5'); assert.deepEqual(p.betas, ['server-side-fallback-2026-07-01']); assert.equal(p.fallbacks, 'default');
  const msg = p.messages[0].content;
  assert.match(msg, /Otázka: Ktorá služba najviac prekračuje plán\?/);
  assert.ok(!msg.includes('<at>'));
  assert.match(msg, /Vstupné vyšetrenie so záujmom o zákrok v ten istý deň/);
  assert.ok(!msg.includes('Ján Tajný'), 'identifikátor pacienta nikdy neodchádza');
  assert.match(msg, /Hlavný agent/); assert.match(msg, /raz týždenne/, 'agent vie o sebe aj kedy vyhodnocuje');
  assert.equal((await admin.get('/api/admin/agents/teams-bot')).data.questions, 1);
});

test('Teams bot: pomalá odpoveď príde do kanála cez Workflows', async () => {
  await admin.put('/api/admin/agents/teams', { url: 'https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=x' });
  delay = 700; reply = 'Dlhá odpoveď.';
  const r = await teams('Prečo navrhuješ predĺženie?');
  assert.match(r.data.text, /Premýšľam/);
  await new Promise((res) => setTimeout(res, 800));
  const last = JSON.stringify(posted[posted.length - 1]);
  assert.match(last, /Dlhá odpoveď/); assert.match(last, /Prečo navrhuješ predĺženie/);
  delay = 0;
});

test('Teams bot: chyba Claude sa ukáže s ⚠', async () => {
  const s2 = s; const orig = calls.length;
  reply = '';
  const r = await teams('test');
  assert.match(r.data.text, /^⚠/);
  assert.equal(calls.length, orig + 1);
  assert.ok((await admin.get('/api/admin/agents/teams-bot')).data.lastError);
  reply = 'ok'; void s2;
});

test('Teams bot: agent si vyžiada štatistiky za ľubovoľné obdobie a členenie (nástroj statistiky)', async () => {
  const tb = require('../src/teams-bot');
  const clock = require('../src/clock');
  const dnes = clock.today();
  toolInput = { od: dnes, do: dnes, clenenie: 'ambulancia' }; reply = 'Dnes bolo pokojne.';
  const r = await teams('ako hodnotíš dnešok?');
  assert.equal(r.data.text, 'Dnes bolo pokojne.');
  const p = calls[calls.length - 1];
  assert.equal(p.tools[0].name, 'statistiky');
  const res = p.messages[2].content[0];
  assert.equal(res.type, 'tool_result'); assert.equal(res.tool_use_id, 'tu1');
  const out = JSON.parse(res.content);
  assert.equal(out.obdobie.od, dnes); assert.equal(out.clenenie, 'ambulancia'); assert.ok(out.spolu && Array.isArray(out.skupiny));
  assert.ok(!res.content.includes('Ján Tajný'), 'nič o pacientoch');
  assert.match(p.messages[0].content, /dnesSpolu/, 'dnešok je v údajoch aj bez nástroja');
  toolInput = null; reply = 'ok';
  // obmedzenia nástroja
  assert.equal(tb.statistiky(s.store, { od: '2026-01-01', do: dnes, clenenie: 'sluzba' }).obdobie.od, '2026-11-23', 'údaje až od ostrého štartu');
  assert.ok(tb.statistiky(s.store, { od: 'vcera', do: dnes, clenenie: 'spolu' }).chyba);
  assert.ok(tb.statistiky(s.store, { od: '2026-11-23', do: '2027-03-01', clenenie: 'den' }).chyba || dnes < '2026-12-24');
  assert.ok(Array.isArray(tb.statistiky(s.store, { od: '2026-11-23', do: dnes, clenenie: 'den' }).dni));
  assert.ok(tb.statistiky(s.store, { od: dnes, do: dnes, clenenie: 'lekar' }).skupiny);
  // 2026-12-01: pri lekároch je čakanie „na lekára“ a čas „u lekára“, pri sestrách „u sestry“ – nie „k sestre“ / „celá návšteva“
  { const l = tb.statistiky(s.store, { od: dnes, do: dnes, clenenie: 'lekar' }), n = tb.statistiky(s.store, { od: dnes, do: dnes, clenenie: 'sestra' }), a = tb.statistiky(s.store, { od: dnes, do: dnes, clenenie: 'ambulancia' });
    assert.ok('cakanieNaLekaraPriemerMin' in l.spolu && 'uLekaraPriemerMin' in l.spolu && !('cakanieKSestrePriemerMin' in l.spolu) && 'ukonceneLenUSestry' in l);
    assert.ok('uSestryPriemerMin' in n.spolu && !('celaNavstevaPriemerMin' in n.spolu));
    assert.ok('cakanieKSestrePriemerMin' in a.spolu && 'celaNavstevaPriemerMin' in a.spolu && !('ukonceneLenUSestry' in a)); }
});
