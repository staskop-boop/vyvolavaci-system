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

const github = [], teamsPosts = [];
let issueStav = { state: 'open', labels: [{ name: 'uloha-z-teams' }] };
let ghStatus = 201;
const fetchImpl = async (url, o = {}) => {
  if (url.startsWith('https://api.github.com/')) {
    github.push({ url, method: o.method, auth: o.headers.Authorization, body: o.body ? JSON.parse(o.body) : null });
    if (o.method === 'POST') return { ok: ghStatus < 300, status: ghStatus, json: async () => ({ number: 101, html_url: 'https://github.com/x/y/issues/101' }) };
    return { ok: true, status: 200, json: async () => issueStav };
  }
  teamsPosts.push(JSON.parse(o.body));
  return { ok: true, status: 202 };
};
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

test('Nastavenie: GitHub token sa overí a späť neposiela', async () => {
  assert.equal((await admin.put('/api/admin/agents/teams-bot', { token: TOKEN, apiKey: 'sk-ant-api03-' + 'x'.repeat(40) })).status, 200);
  assert.equal((await admin.put('/api/admin/agents/teams-bot', { githubToken: 'heslo123' })).status, 400);
  const st = (await admin.get('/api/admin/agents/teams-bot')).data;
  assert.equal(st.githubToken, false); assert.equal(st.githubRepo, 'staskop-boop/vyvolavaci-system');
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
  // neplatná hodnota / neznáma služba – nič sa nezmení, agent dostane chybu
  plan = [nastroj('zmen_cas_sluzby', { sluzba: 'Neexistuje', minut: 20 }), text('Taká služba nie je.')];
  await teams('zmeň Neexistuje na 20');
  assert.match(vysledokNastroja(calls[calls.length - 1]).chyba, /neexistuje/);
});

test('Bez GitHub tokenu sa úloha zapíše lokálne a do GitHubu pôjde po vložení tokenu', async () => {
  plan = [nastroj('zapis_ulohu', { nazov: 'Sestra: zvýrazniť dlhé čakanie', popis: 'V zozname Sestry zvýrazniť pacienta, ktorý čaká nad 30 minút.' }), text('Zapísané.')];
  await teams('Rozhodli sme: zvýrazniť v Sestre pacienta čakajúceho nad 30 min.');
  const res = vysledokNastroja(calls[calls.length - 1]);
  assert.match(res.poznamka, /chýba GitHub token/);
  assert.equal(github.length, 0);
  assert.equal((await admin.put('/api/admin/agents/teams-bot', { githubToken: GH_TOKEN })).data.githubToken, true);
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  assert.equal(github.length, 1);
  const g = github[0];
  assert.equal(g.method, 'POST'); assert.match(g.url, /repos\/staskop-boop\/vyvolavaci-system\/issues$/);
  assert.equal(g.auth, `Bearer ${GH_TOKEN}`); assert.deepEqual(g.body.labels, ['uloha-z-teams']);
  assert.match(g.body.body, /nad 30 minút/);
  assert.ok(!JSON.stringify(g.body).includes('Pali Testovací'), 'meno do verejného repozitára nejde');
  const u = (await admin.get('/api/admin/agents/ulohy')).data.ulohy[0];
  assert.equal(u.issue, 101); assert.equal(u.stav, 'riesi-sa');
});

test('Stav úlohy: zlúčená → nasadená (ohlásené v Teams), nevydarená → upozornenie', async () => {
  issueStav = { state: 'closed', labels: [{ name: 'uloha-z-teams' }, { name: 'hotovo' }] };
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  assert.equal((await admin.get('/api/admin/agents/ulohy')).data.ulohy[0].stav, 'zlucena');
  const n = teamsPosts.length;
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: { 101: { nazov: 'x', zhrnutie: 'V Sestre je dlhé čakanie zvýraznené.' } } });
  assert.equal((await admin.get('/api/admin/agents/ulohy')).data.ulohy[0].stav, 'nasadena');
  assert.equal(teamsPosts.length, n + 1);
  assert.match(JSON.stringify(teamsPosts[n]), /Nasadené: Sestra: zvýrazniť dlhé čakanie \(úloha #101\)/);
  assert.match(JSON.stringify(teamsPosts[n]), /dlhé čakanie zvýraznené/);
  // ďalšia kontrola už nič neposiela
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: { 101: {} } });
  assert.equal(teamsPosts.length, n + 1);

  issueStav = { state: 'open', labels: [{ name: 'uloha-z-teams' }, { name: 'nevyslo' }] };
  plan = [nastroj('zapis_ulohu', { nazov: 'TV: väčšie písmo', popis: 'Na TV zväčšiť písmo čísla pacienta o štvrtinu.' }), text('Zapísané.')];
  await teams('urob na TV väčšie písmo čísla');
  await ulohy.skontroluj(s.store, { fetchImpl, nasadene: {} });
  assert.equal((await admin.get('/api/admin/agents/ulohy')).data.ulohy[0].stav, 'nevyslo');
  assert.match(JSON.stringify(teamsPosts[teamsPosts.length - 1]), /⚠ Úlohu sa nepodarilo/);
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
