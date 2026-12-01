'use strict';
// 2026-12-01 (Pali): rozhodnutia z Teams sa realizujú – čas služby hneď, ostatné ako úloha v GitHube, ktorá sa sama nasadí.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('./helpers');
h.freshDataDir();
const ulohy = require('../src/ulohy');

const TOKEN = crypto.randomBytes(32).toString('base64');
const GH_TOKEN = 'github_pat_' + 'A1b2'.repeat(10);
let plan = [];                  // čo má Claude postupne vrátiť (tool_use alebo text)
const calls = [];
const claudeCreate = async (p) => { calls.push(JSON.parse(JSON.stringify(p))); const n = plan.shift(); return n || { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] }; };
const nastroj = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu' + Math.random(), name, input }] });
const text = (t) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });

const teamsPosts = [];
let issueStav = { state: 'open', labels: [{ name: 'uloha-z-teams' }] };
// falošný GitHub OIDC: vlastný kľúč, server si ho stiahne ako JWKS
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const fetchImpl = async (url, o = {}) => {
  if (url === 'https://token.actions.githubusercontent.com/.well-known/jwks') return { ok: true, status: 200, json: async () => ({ keys: [jwk] }) };
  if (url.startsWith('https://api.github.com/repos/staskop-boop/vyvolavaci-system/issues/')) { assert.ok(!o.headers.Authorization, 'bez tokenu'); return { ok: true, status: 200, json: async () => issueStav }; }
  teamsPosts.push(JSON.parse(o.body));
  return { ok: true, status: 202 };
};
function jwt(claims = {}, { key = privateKey, kid = 'k1' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const c = { iss: 'https://token.actions.githubusercontent.com', aud: 'adna-ulohy', iat: now, nbf: now, exp: now + 300,
    repository: 'staskop-boop/vyvolavaci-system', ref: 'refs/heads/main', event_name: 'schedule',
    workflow_ref: 'staskop-boop/vyvolavaci-system/.github/workflows/ulohy-z-teams.yml@refs/heads/main', ...claims };
  const e = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const data = `${e({ alg: 'RS256', typ: 'JWT', kid })}.${e(c)}`;
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
}
async function ci(pathname, body, token = jwt()) {
  const r = await fetch(s.base + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body || {}) });
  return { status: r.status, data: await r.json() };
}
let s, admin;
before(async () => { s = await h.start({ claudeCreate, teamsFetch: fetchImpl, teamsWaitMs: 2000 }); admin = await h.setupAndLogin(s); });
after(() => s.close());

async function teams(t, conv = '19:abc@thread.tacv2;messageid=1') {
  const body = JSON.stringify({ type: 'message', text: `<at>Agenti</at>&nbsp;${t}`, from: { name: 'Pali Testovací' }, conversation: { id: conv } });
  const sig = crypto.createHmac('sha256', Buffer.from(TOKEN, 'base64')).update(Buffer.from(body)).digest('base64');
  const r = await fetch(s.base + '/api/teams/agenti', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `HMAC ${sig}` }, body });
  return { status: r.status, data: await r.json() };
}
const vysledokNastroja = (p) => JSON.parse(p.messages[p.messages.length - 1].content[0].content);

test('Nastavenie: zapnutie otázok v Teams a Workflows', async () => {
  assert.equal((await admin.put('/api/admin/agents/teams-bot', { token: TOKEN, apiKey: 'sk-ant-api03-' + 'x'.repeat(40) })).status, 200);
  assert.equal((await admin.get('/api/admin/agents/teams-bot')).data.githubRepo, 'staskop-boop/vyvolavaci-system');
  await admin.put('/api/admin/agents/teams', { url: 'https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=x' });
});

test('Rozhodnutie o čase služby sa zrealizuje hneď', async () => {
  plan = [nastroj('zmen_cas_sluzby', { sluzba: 'avf', minut: 40 }), text('Hotovo: AVF má plánovaný čas 40 min.')];
  const r = await teams('Rozhodli sme: AVF bude mať 40 minút.');
  assert.equal(r.data.text, 'Hotovo: AVF má plánovaný čas 40 min.');
  const res = vysledokNastroja(calls[calls.length - 1]);
  assert.equal(res.ok, true); assert.equal(res.sluzba, 'AVF'); assert.equal(res.predtym, 30); assert.equal(res.teraz, 40);
  const sv = (await admin.get('/api/admin/services')).data.services.find((x) => x.name === 'AVF');
  assert.equal(sv.plannedMin, 40);
  const u = (await admin.get('/api/admin/agents/ulohy')).data.ulohy[0];
  assert.equal(u.druh, 'nastavenie'); assert.equal(u.stav, 'nasadena'); assert.equal(u.kto, 'Pali Testovací');
  plan = [nastroj('zmen_cas_sluzby', { sluzba: 'Neexistuje', minut: 20 }), text('Taká služba nie je.')];
  await teams('zmeň Neexistuje na 20');
  assert.match(vysledokNastroja(calls[calls.length - 1]).chyba, /neexistuje/);
});

test('Workflow sa preukazuje len platným tokenom GitHub Actions z main', async () => {
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, 'nic')).status, 401);
  const zly = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({}, { key: zly }))).status, 401, 'cudzí podpis');
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ repository: 'niekto/fork' }))).status, 401, 'iný repozitár');
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ ref: 'refs/heads/x', workflow_ref: 'staskop-boop/vyvolavaci-system/.github/workflows/ulohy-z-teams.yml@refs/heads/x' }))).status, 401, 'iná vetva');
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ workflow_ref: 'staskop-boop/vyvolavaci-system/.github/workflows/zostavenie.yml@refs/heads/main' }))).status, 401, 'iný workflow');
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ event_name: 'pull_request' }))).status, 401);
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ aud: 'ine' }))).status, 401);
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ exp: Math.floor(Date.now() / 1000) - 10 }))).status, 401, 'expirovaný');
  const r = await ci('/api/ci/ulohy/vyzdvihni', {}, jwt({ event_name: 'workflow_dispatch' }));
  assert.equal(r.status, 200); assert.equal(r.data.uloha, null);
});

test('Úloha z Teams: zapísaná → vyzdvihnutá workflowom → zlúčená → nasadená (ohlásené v Teams)', async () => {
  plan = [nastroj('zapis_ulohu', { nazov: 'Sestra: zvýrazniť dlhé čakanie', popis: 'V zozname Sestry zvýrazniť pacienta, ktorý čaká nad 30 minút.' }), text('Zapísané.')];
  await teams('Rozhodli sme: zvýrazniť v Sestre pacienta čakajúceho nad 30 min.');
  assert.match(vysledokNastroja(calls[calls.length - 1]).poznamka, /do hodiny/);
  let u = (await admin.get('/api/admin/agents/ulohy')).data.ulohy[0];
  assert.equal(u.stav, 'caka'); assert.equal(u.kto, 'Pali Testovací');
  const r = await ci('/api/ci/ulohy/vyzdvihni');
  assert.equal(r.status, 200);
  assert.equal(r.data.uloha.id, u.id); assert.match(r.data.uloha.popis, /nad 30 minút/);
  assert.ok(!JSON.stringify(r.data).includes('sk-ant-'), 'kľúč Anthropic nikdy neopustí server');
  assert.ok(!JSON.stringify(r.data).includes('Pali Testovací'), 'meno do verejného repozitára nejde');
  assert.equal((await ci('/api/ci/ulohy/vyzdvihni')).data.uloha, null, 'druhý beh ju už nedostane');
  assert.equal((await ci(`/api/ci/ulohy/${u.id}`, { issue: 101 })).status, 200);
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  assert.equal((await admin.get('/api/admin/agents/ulohy')).data.ulohy[0].stav, 'riesi-sa', 'otvorené issue = ešte sa rieši');
  issueStav = { state: 'closed', labels: [{ name: 'uloha-z-teams' }, { name: 'hotovo' }] };
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  u = (await admin.get('/api/admin/agents/ulohy')).data.ulohy[0];
  assert.equal(u.stav, 'zlucena'); assert.equal(u.issue, 101); assert.match(u.url, /issues\/101$/);
  const n = teamsPosts.length;
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  assert.equal(teamsPosts.length, n, 'kým server nebeží s novým kódom, nič neohlasuje');
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: { [u.id]: { zhrnutie: 'V Sestre je dlhé čakanie zvýraznené.' } } });
  assert.equal((await admin.get('/api/admin/agents/ulohy')).data.ulohy[0].stav, 'nasadena');
  assert.equal(teamsPosts.length, n + 1);
  assert.match(JSON.stringify(teamsPosts[n]), /Nasadené: Sestra: zvýrazniť dlhé čakanie \(úloha #101\)/);
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: { [u.id]: {} } });
  assert.equal(teamsPosts.length, n + 1, 'ohlási sa raz');
  assert.equal((await ci(`/api/ci/ulohy/${u.id}`, { stav: 'nevyslo' })).status, 409, 'nasadenú už nemožno meniť');
});

test('Úloha z Teams: neúspech sa ohlási v Teams s dôvodom', async () => {
  plan = [nastroj('zapis_ulohu', { nazov: 'TV: väčšie písmo', popis: 'Na TV zväčšiť písmo čísla pacienta o štvrtinu.' }), text('Zapísané.')];
  await teams('urob na TV väčšie písmo čísla');
  const { uloha } = (await ci('/api/ci/ulohy/vyzdvihni')).data;
  await ci(`/api/ci/ulohy/${uloha.id}`, { issue: 103 });
  issueStav = { state: 'closed', labels: [{ name: 'uloha-z-teams' }, { name: 'nevyslo' }] };
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  assert.equal((await admin.get('/api/admin/agents/ulohy')).data.ulohy[0].stav, 'nevyslo');
  assert.match(JSON.stringify(teamsPosts[teamsPosts.length - 1]), /⚠ Úlohu sa nepodarilo zrealizovať: TV: väčšie písmo/);
  assert.match(JSON.stringify(teamsPosts[teamsPosts.length - 1]), /issues\/103/);
  // aj workflow môže nahlásiť zlyhanie (napr. issue sa nezaložilo)
  plan = [nastroj('zapis_ulohu', { nazov: 'Tablet: väčšie tlačidlo', popis: 'Na tablete zväčšiť tlačidlo Zobrať číslo.' }), text('Zapísané.')];
  await teams('urob na tablete väčšie tlačidlo');
  const d = (await ci('/api/ci/ulohy/vyzdvihni')).data.uloha;
  const r = await ci(`/api/ci/ulohy/${d.id}`, { stav: 'nevyslo', dovod: 'GitHub nedostupný.' });
  assert.equal(r.status, 200); assert.equal(r.data.uloha.stav, 'nevyslo');
  assert.match(JSON.stringify(teamsPosts[teamsPosts.length - 1]), /GitHub nedostupný/);
});

test('Agent si pamätá vlákno – „áno“ nadviaže na jeho návrh; iné vlákno začína nanovo', async () => {
  plan = [text('Navrhujem predĺžiť Vstupné vyšetrenie na 35 min. Mám to urobiť?')];
  await teams('Čo navrhuješ pre vstupné vyšetrenie?', 'vlakno-2');
  plan = [text('OK')];
  await teams('áno, urob to', 'vlakno-2');
  const p = calls[calls.length - 1];
  assert.equal(p.messages.length, 3);
  assert.match(p.messages[0].content, /Čo navrhuješ/);
  assert.match(p.messages[1].content, /predĺžiť Vstupné vyšetrenie/);
  assert.match(p.messages[2].content, /áno, urob to/);
  assert.ok(p.tools.some((t) => t.name === 'zapis_ulohu') && p.tools.some((t) => t.name === 'zmen_cas_sluzby'));
  assert.match(p.system, /JASNE rozhodne/);
  plan = [text('OK')];
  await teams('ahoj', 'vlakno-3');
  assert.equal(calls[calls.length - 1].messages.length, 1);
});

test('Nasadené úlohy sa načítajú zo súborov nasadene-ulohy/<číslo>.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adna-nasadene-'));
  fs.writeFileSync(path.join(dir, '7.json'), JSON.stringify({ nazov: 'a', zhrnutie: 'b' }));
  fs.writeFileSync(path.join(dir, 'README.md'), 'x');
  assert.deepEqual(ulohy.nacitajNasadene(dir), { 7: { nazov: 'a', zhrnutie: 'b' } });
  assert.deepEqual(ulohy.nacitajNasadene(path.join(dir, 'neexistuje')), {});
});
