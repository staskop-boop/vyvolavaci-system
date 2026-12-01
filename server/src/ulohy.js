'use strict';
/**
 * 2026-12-01 (Pali): „prepoj náš chat s agentmi tak, aby rozhodnutia, ktoré robíme v chate, boli presunuté sem a nasadené ako úloha“.
 *
 * Keď v Teams (kanál Návrhy agentov) niekto napíše @Agenti a rozhodnutie alebo pokyn, hlavný agent ho zrealizuje:
 *   – zmena plánovaného času služby → server ju urobí hneď (ako tlačidlo Použiť v Sestre) a potvrdí v Teams,
 *   – všetko ostatné (oprava, nová funkcia, zmena správania) → úloha = GitHub issue so štítkom „uloha-z-teams“.
 *     Workflow „Úloha z Teams“ (.github/workflows/ulohy-z-teams.yml) ju dá spracovať Claude Code, spustí testy, zlúči do main
 *     a lokálny server si main stiahne do 5 minút. Workflow zapíše súbor nasadene-ulohy/<číslo>.json – keď ho beží server
 *     už s novým kódom, vie, že úloha je nasadená, a ohlási to v Teams.
 *
 * Repozitár je verejný – do úlohy ide len text rozhodnutia, nikdy mená (kto rozhodol ostáva len v databáze servera)
 * ani nič o pacientoch.
 */
const fs = require('node:fs');
const path = require('node:path');
const clock = require('./clock');
const log = require('./log');
const agenti = require('./agenti');

const REPO = process.env.ADNA_GITHUB_REPO || 'staskop-boop/vyvolavaci-system';
const STITOK = 'uloha-z-teams';
const GH = 'https://api.github.com';
/** Úlohy, ktorých kód je v tejto verzii servera (súbory nasadene-ulohy/<číslo>.json zapisuje workflow pri zlúčení). */
function nacitajNasadene(dir = path.join(__dirname, 'nasadene-ulohy')) {
  const out = {};
  let subory = []; try { subory = fs.readdirSync(dir); } catch { return out; }
  for (const f of subory) {
    const m = /^(\d+)\.json$/.exec(f);
    if (!m) continue;
    try { out[m[1]] = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { out[m[1]] = {}; }
  }
  return out;
}
const NASADENE = nacitajNasadene();

const STAVY = { 'caka-na-github': 'čaká na zápis do GitHubu', 'riesi-sa': 'rieši sa', zlucena: 'zlúčená, čaká na nasadenie',
  nasadena: 'nasadená', nevyslo: 'nepodarilo sa', zrusena: 'zrušená' };

function tabulka(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS teams_ulohy (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    by_name TEXT, issue INTEGER, url TEXT, state TEXT NOT NULL, state_at TEXT, note TEXT)`);
}

function githubToken(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'teamsBot'").get();
  let c = {}; try { c = r ? JSON.parse(r.value) : {}; } catch {}
  return c.githubToken || process.env.ADNA_GITHUB_TOKEN || '';
}

const cisty = (s, max) => String(s || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim().slice(0, max);
function riadok(db, id) { return db.prepare('SELECT * FROM teams_ulohy WHERE id = ?').get(id); }
function nastavStav(db, id, state, note) {
  db.prepare('UPDATE teams_ulohy SET state = ?, state_at = ?, note = COALESCE(?, note) WHERE id = ?').run(state, clock.nowIso(), note ?? null, id);
}
const pre = (r) => ({ id: r.id, kedy: r.created_at, druh: r.kind, nazov: r.title, popis: r.body, kto: r.by_name || null, issue: r.issue || null,
  url: r.url || null, stav: r.state, stavText: STAVY[r.state] || r.state, stavKedy: r.state_at || null, poznamka: r.note || null });

/** Posledné úlohy (pre správcu a pre hlavného agenta – agentovi bez mien). */
function zoznam(db, n = 20, { bezMien = false } = {}) {
  tabulka(db);
  return db.prepare('SELECT * FROM teams_ulohy ORDER BY id DESC LIMIT ?').all(n).map(pre).map((u) => (bezMien ? { ...u, kto: undefined } : u));
}

async function gh(token, method, path, body, fetchImpl) {
  const res = await fetchImpl(GH + path, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'adna-server', ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  let data = null; try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

async function zapisDoGitHubu(db, id, fetchImpl) {
  const r = riadok(db, id);
  const token = githubToken(db);
  if (!token) return { ok: false, chyba: 'chýba GitHub token (správca ho vloží v Sestre → Služby a návrhy → Otázky v Teams)' };
  const body = `${r.body}\n\n---\nRozhodnutie z Teams (kanál Návrhy agentov), ${r.created_at.slice(0, 16).replace('T', ' ')} UTC. `
    + 'Zapísal hlavný agent AdNa. Úlohu spracuje workflow „Úloha z Teams“ (Claude Code) – po zelených testoch sa sama zlúči do main a nasadí.';
  try {
    const res = await gh(token, 'POST', `/repos/${REPO}/issues`, { title: r.title, body, labels: [STITOK] }, fetchImpl);
    if (!res.ok) {
      const chyba = res.status === 401 ? 'GitHub token nie je platný' : res.status === 403 || res.status === 404 ? 'GitHub token nemá právo zakladať úlohy (Issues: zápis) v repozitári' : `GitHub odpovedal HTTP ${res.status}`;
      log.warn('Úloha z Teams: zápis do GitHubu zlyhal', { status: res.status });
      nastavStav(db, id, 'caka-na-github', chyba);
      return { ok: false, chyba };
    }
    db.prepare('UPDATE teams_ulohy SET issue = ?, url = ?, state = ?, state_at = ?, note = NULL WHERE id = ?').run(res.data.number, res.data.html_url, 'riesi-sa', clock.nowIso(), id);
    log.info('Úloha z Teams zapísaná', { issue: res.data.number });
    return { ok: true, issue: res.data.number, url: res.data.html_url };
  } catch (e) {
    nastavStav(db, id, 'caka-na-github', `GitHub je nedostupný (${String(e.message).slice(0, 80)})`);
    return { ok: false, chyba: 'GitHub je teraz nedostupný – skúsim to znova o 5 minút' };
  }
}

/** Nová úloha z rozhodnutia v Teams → GitHub issue. */
async function zapis(store, { nazov, popis } = {}, { kto, fetchImpl = globalThis.fetch } = {}) {
  const db = store.db; tabulka(db);
  const title = cisty(nazov, 120).replace(/\n/g, ' ');
  const body = cisty(popis, 4000);
  if (title.length < 4) return { ok: false, chyba: 'Úloha potrebuje krátky názov.' };
  if (body.length < 10) return { ok: false, chyba: 'Úloha potrebuje popis – čo presne sa má zmeniť a prečo.' };
  const dup = db.prepare("SELECT id FROM teams_ulohy WHERE title = ? AND created_at > ? AND state NOT IN ('nevyslo','zrusena')").get(title, new Date(Date.parse(clock.nowIso()) - 3600_000).toISOString());
  if (dup) return { ok: true, uloha: pre(riadok(db, dup.id)), poznamka: 'Rovnaká úloha už je zapísaná.' };
  const id = Number(db.prepare('INSERT INTO teams_ulohy (created_at, kind, title, body, by_name, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(clock.nowIso(), 'kod', title, body, cisty(kto, 80) || null, 'caka-na-github', clock.nowIso()).lastInsertRowid);
  const g = await zapisDoGitHubu(db, id, fetchImpl);
  const u = pre(riadok(db, id));
  return g.ok ? { ok: true, uloha: u, poznamka: 'Úloha je zapísaná a jej spracovanie sa začalo. Keď bude nasadená, ohlásim to v kanáli.' }
    : { ok: true, uloha: u, poznamka: `Úloha je zapísaná v systéme, ale zatiaľ nie v GitHube: ${g.chyba}.` };
}

/** Rozhodnutie „zmeň plánovaný čas služby“ – server ho urobí hneď. */
function zmenSluzbu(store, { sluzba, minut } = {}, { kto } = {}) {
  const db = store.db; tabulka(db);
  const n = cisty(sluzba, 80).toLocaleLowerCase('sk');
  const all = store.listServices();
  let s = all.find((x) => x.name.toLocaleLowerCase('sk') === n);
  if (!s) { const c = all.filter((x) => x.name.toLocaleLowerCase('sk').includes(n)); if (c.length === 1) [s] = c; else if (c.length > 1) return { ok: false, chyba: `Názov „${sluzba}“ zodpovedá viacerým službám: ${c.map((x) => x.name).join(', ')}.` }; }
  if (!s) return { ok: false, chyba: `Služba „${sluzba}“ neexistuje. Služby: ${all.filter((x) => x.active).map((x) => x.name).join(', ')}.` };
  const pred = s.plannedMin;
  try { store.updateService(s.id, { plannedMin: minut }, 'Teams (rozhodnutie)'); } catch (e) { return { ok: false, chyba: e.message }; }
  const title = `${s.name}: plánovaný čas ${pred != null ? pred + ' → ' : ''}${Number(minut)} min`;
  db.prepare('INSERT INTO teams_ulohy (created_at, kind, title, body, by_name, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(clock.nowIso(), 'nastavenie', title, 'Zmena nastavenia priamo na serveri.', cisty(kto, 80) || null, 'nasadena', clock.nowIso());
  return { ok: true, sluzba: s.name, predtym: pred, teraz: Number(minut), poznamka: 'Zmenené a platí hneď. Rovnako treba upraviť dĺžku služby v objednávacom systéme.' };
}

/** Každých 5 minút: dopísať úlohy do GitHubu, zistiť stav, ohlásiť nasadenie alebo neúspech v Teams. */
async function skontroluj(store, { fetchImpl = globalThis.fetch, nasadene = NASADENE } = {}) {
  const db = store.db; tabulka(db);
  const otvorene = db.prepare("SELECT * FROM teams_ulohy WHERE state IN ('caka-na-github','riesi-sa','zlucena')").all();
  if (!otvorene.length) return [];
  const token = githubToken(db);
  const zmeny = [];
  for (const r of otvorene) {
    if (r.state === 'caka-na-github') { if (token) await zapisDoGitHubu(db, r.id, fetchImpl); continue; }
    const hotovo = nasadene[String(r.issue)];
    if (hotovo) {
      nastavStav(db, r.id, 'nasadena', null);
      const zhrnutie = typeof hotovo === 'object' ? cisty(hotovo.zhrnutie, 800) : '';
      await agenti.posliTextDoTeams(db, `✅ Nasadené: ${r.title} (úloha #${r.issue})`, zhrnutie || 'Zmena je zlúčená do main a server už beží s novou verziou.', { fetchImpl });
      zmeny.push({ id: r.id, stav: 'nasadena' });
      continue;
    }
    if (!token) continue;
    try {
      const res = await gh(token, 'GET', `/repos/${REPO}/issues/${r.issue}`, null, fetchImpl);
      if (!res.ok) continue;
      const stitky = (res.data.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
      if (stitky.includes('nevyslo')) {
        nastavStav(db, r.id, 'nevyslo', 'Podrobnosti sú v komentári úlohy v GitHube.');
        await agenti.posliTextDoTeams(db, `⚠ Úlohu sa nepodarilo zrealizovať: ${r.title} (úloha #${r.issue})`,
          `Nič sa nezmenilo ani nenasadilo. Dôvod je v úlohe: ${r.url}. Upresnite rozhodnutie a napíšte ho agentom znova.`, { fetchImpl });
        zmeny.push({ id: r.id, stav: 'nevyslo' });
      } else if (res.data.state === 'closed' && stitky.includes('hotovo')) {
        if (r.state !== 'zlucena') { nastavStav(db, r.id, 'zlucena', null); zmeny.push({ id: r.id, stav: 'zlucena' }); }
      } else if (res.data.state === 'closed') {
        nastavStav(db, r.id, 'zrusena', 'Úloha bola v GitHube zavretá bez zmeny.');
        zmeny.push({ id: r.id, stav: 'zrusena' });
      }
    } catch (e) { log.warn('Úloha z Teams: kontrola stavu zlyhala', { error: e.message }); }
  }
  return zmeny;
}

module.exports = { nacitajNasadene, REPO, STITOK, STAVY, zapis, zmenSluzbu, skontroluj, zoznam, tabulka };
