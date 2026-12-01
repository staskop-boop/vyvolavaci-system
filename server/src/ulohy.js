'use strict';
/**
 * 2026-12-01 (Pali): „prepoj náš chat s agentmi tak, aby rozhodnutia, ktoré robíme v chate, boli presunuté sem a nasadené ako úloha“
 * a „sprav to sám“ (bez tokenov, ktoré by musel zakladať).
 *
 * Keď v Teams (kanál Návrhy agentov) niekto napíše @Agenti rozhodnutie alebo pokyn, hlavný agent ho zrealizuje:
 *   – zmena plánovaného času služby → server ju urobí hneď (ako tlačidlo Použiť v Sestre) a potvrdí v Teams,
 *   – všetko ostatné (oprava, nová funkcia, zmena správania) → úloha v databáze servera (stav „čaká“).
 * Workflow „Úloha z Teams“ (.github/workflows/ulohy-z-teams.yml) sa každých 10 minút pýta servera na ďalšiu úlohu. Preukáže sa
 * podpísaným tokenom GitHub Actions (OIDC) – server overí podpis GitHubu, repozitár, workflow aj vetvu main, takže netreba žiadne
 * heslo ani token. Server mu dá len zadanie (žiadne tajomstvá) a workflow z neho založí GitHub issue (štítok „uloha-z-teams“).
 * Issue raz za hodinu naprogramuje naplánovaná úloha v Claude Paliho účtu (Pali, 2026-12-01: kľúč Anthropic nesmie opustiť server),
 * po zelených testoch a CI ho zlúči do main a dá štítok „hotovo“ (pri neúspechu „nevyslo“ s komentárom). Server stav issue číta
 * z verejného API GitHubu. Lokálny server si main stiahne do 5 minút – súbor nasadene-ulohy/<id>.json v novom kóde znamená,
 * že úloha je nasadená, a agent to ohlási v Teams.
 *
 * Repozitár je verejný – do úlohy ide len text rozhodnutia, nikdy mená (kto rozhodol ostáva len v databáze servera)
 * ani nič o pacientoch.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const clock = require('./clock');
const log = require('./log');
const agenti = require('./agenti');

const REPO = process.env.ADNA_GITHUB_REPO || 'staskop-boop/vyvolavaci-system';
const WORKFLOW = `${REPO}/.github/workflows/ulohy-z-teams.yml@refs/heads/main`;
const OIDC_ISS = 'https://token.actions.githubusercontent.com';
const OIDC_AUD = 'adna-ulohy';
const BEZ_ISSUE_MIN = 60;   // vyzdvihnutá úloha bez založeného issue → nevydarená
const RIESI_MAX_HOD = 24;   // úloha sa do 24 h nevyriešila → nevydarená

const STAVY = { caka: 'čaká na spracovanie', 'riesi-sa': 'programuje sa', zlucena: 'zlúčená, čaká na nasadenie',
  nasadena: 'nasadená', nevyslo: 'nepodarilo sa' };

/** Úlohy, ktorých kód je v tejto verzii servera (súbory nasadene-ulohy/<id>.json zapisuje workflow pri zlúčení). */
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

function tabulka(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS teams_ulohy (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    by_name TEXT, issue INTEGER, url TEXT, pr INTEGER, state TEXT NOT NULL, state_at TEXT, note TEXT, summary TEXT)`);
}

const cisty = (s, max) => String(s || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim().slice(0, max);
function riadok(db, id) { return db.prepare('SELECT * FROM teams_ulohy WHERE id = ?').get(id); }
function nastavStav(db, id, state, note) {
  db.prepare('UPDATE teams_ulohy SET state = ?, state_at = ?, note = ? WHERE id = ?').run(state, clock.nowIso(), note ?? null, id);
}
const pre = (r) => ({ id: r.id, kedy: r.created_at, druh: r.kind, nazov: r.title, popis: r.body, kto: r.by_name || null, issue: r.issue || null,
  url: r.url || null, pr: r.pr || null, stav: r.state, stavText: STAVY[r.state] || r.state, stavKedy: r.state_at || null,
  poznamka: r.note || null, zhrnutie: r.summary || null });

/** Posledné úlohy (pre správcu a pre hlavného agenta – agentovi bez mien). */
function zoznam(db, n = 20, { bezMien = false } = {}) {
  tabulka(db);
  return db.prepare('SELECT * FROM teams_ulohy ORDER BY id DESC LIMIT ?').all(n).map(pre).map((u) => (bezMien ? { ...u, kto: undefined } : u));
}

/** Nová úloha z rozhodnutia v Teams – čaká, kým si ju vyzdvihne workflow. */
function zapis(store, { nazov, popis } = {}, { kto } = {}) {
  const db = store.db; tabulka(db);
  const title = cisty(nazov, 120).replace(/\n/g, ' ');
  const body = cisty(popis, 4000);
  if (title.length < 4) return { ok: false, chyba: 'Úloha potrebuje krátky názov.' };
  if (body.length < 10) return { ok: false, chyba: 'Úloha potrebuje popis – čo presne sa má zmeniť a prečo.' };
  const hodinaSpat = new Date(Date.parse(clock.nowIso()) - 3600_000).toISOString();
  const dup = db.prepare("SELECT id FROM teams_ulohy WHERE title = ? AND created_at > ? AND state != 'nevyslo'").get(title, hodinaSpat);
  if (dup) return { ok: true, uloha: pre(riadok(db, dup.id)), poznamka: 'Rovnaká úloha už je zapísaná.' };
  const id = Number(db.prepare('INSERT INTO teams_ulohy (created_at, kind, title, body, by_name, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(clock.nowIso(), 'kod', title, body, cisty(kto, 80) || null, 'caka', clock.nowIso()).lastInsertRowid);
  log.info('Úloha z Teams zapísaná', { id });
  return { ok: true, uloha: pre(riadok(db, id)),
    poznamka: 'Úloha je zapísaná. Naprogramuje sa zvyčajne do hodiny; keď bude nasadená (alebo ak sa nepodarí), ohlásim to v kanáli.' };
}

/** Rozhodnutie „zmeň plánovaný čas služby“ – server ho urobí hneď. */
function zmenSluzbu(store, { sluzba, minut } = {}, { kto } = {}) {
  const db = store.db; tabulka(db);
  const n = cisty(sluzba, 80).toLocaleLowerCase('sk');
  const all = store.listServices();
  let s = all.find((x) => x.name.toLocaleLowerCase('sk') === n);
  if (!s && n) { const c = all.filter((x) => x.name.toLocaleLowerCase('sk').includes(n)); if (c.length === 1) [s] = c; else if (c.length > 1) return { ok: false, chyba: `Názov „${sluzba}“ zodpovedá viacerým službám: ${c.map((x) => x.name).join(', ')}.` }; }
  if (!s) return { ok: false, chyba: `Služba „${sluzba}“ neexistuje. Služby: ${all.filter((x) => x.active).map((x) => x.name).join(', ')}.` };
  const pred = s.plannedMin;
  try { store.updateService(s.id, { plannedMin: minut }, 'Teams (rozhodnutie)'); } catch (e) { return { ok: false, chyba: e.message }; }
  const title = `${s.name}: plánovaný čas ${pred != null ? pred + ' → ' : ''}${Number(minut)} min`;
  db.prepare('INSERT INTO teams_ulohy (created_at, kind, title, body, by_name, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(clock.nowIso(), 'nastavenie', title, 'Zmena nastavenia priamo na serveri.', cisty(kto, 80) || null, 'nasadena', clock.nowIso());
  return { ok: true, sluzba: s.name, predtym: pred, teraz: Number(minut), poznamka: 'Zmenené a platí hneď. Rovnako treba upraviť dĺžku služby v objednávacom systéme.' };
}

// ---------- overenie workflowu (GitHub Actions OIDC) ----------
let jwksCache = { at: 0, keys: [] };
async function kluceGitHubu(fetchImpl, nanovo = false) {
  if (!nanovo && jwksCache.keys.length && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  const res = await fetchImpl(`${OIDC_ISS}/.well-known/jwks`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
  const j = await res.json();
  jwksCache = { at: Date.now(), keys: j.keys || [] };
  return jwksCache.keys;
}
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** Overí token GitHub Actions: podpis GitHubu, publikum, platnosť, repozitár, workflow a vetvu main. Vráti claims alebo null. */
async function overWorkflow(authHeader, { fetchImpl = globalThis.fetch } = {}) {
  const m = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(authHeader || '').trim());
  if (!m) return null;
  let head, c;
  try { head = b64json(m[1]); c = b64json(m[2]); } catch { return null; }
  if (head.alg !== 'RS256' || !head.kid) return null;
  let keys = await kluceGitHubu(fetchImpl);
  let jwk = keys.find((k) => k.kid === head.kid);
  if (!jwk) { keys = await kluceGitHubu(fetchImpl, true); jwk = keys.find((k) => k.kid === head.kid); }
  if (!jwk) return null;
  let ok = false;
  try { ok = crypto.verify('RSA-SHA256', Buffer.from(`${m[1]}.${m[2]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(m[3], 'base64url')); } catch { ok = false; }
  if (!ok) return null;
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (c.iss !== OIDC_ISS || !aud.includes(OIDC_AUD) || !(c.exp > now) || (c.nbf && c.nbf > now + 60)) return null;
  if (c.repository !== REPO || c.ref !== 'refs/heads/main' || c.workflow_ref !== WORKFLOW || !['schedule', 'workflow_dispatch'].includes(c.event_name)) return null;
  return c;
}

/** Workflow si vyzdvihne najstaršiu čakajúcu úlohu (len zadanie, žiadne tajomstvá). */
function vyzdvihni(store) {
  const db = store.db; tabulka(db);
  const r = db.prepare("SELECT * FROM teams_ulohy WHERE state = 'caka' ORDER BY id LIMIT 1").get();
  if (!r) return { uloha: null };
  nastavStav(db, r.id, 'riesi-sa', null);
  log.info('Úloha z Teams: vyzdvihol ju workflow', { id: r.id });
  return { uloha: { id: r.id, nazov: r.title, popis: r.body, kedy: r.created_at } };
}

/** Workflow hlási priebeh: issue založené, zlúčené, alebo nepodarilo sa. */
async function hlasenie(store, id, b = {}, { fetchImpl = globalThis.fetch } = {}) {
  const db = store.db; tabulka(db);
  const r = riadok(db, id);
  if (!r || r.kind !== 'kod') return { status: 404, chyba: 'Úloha neexistuje.' };
  if (!['riesi-sa', 'zlucena'].includes(r.state)) return { status: 409, chyba: `Úloha je v stave „${STAVY[r.state] || r.state}“.` };
  const cislo = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  if (cislo(b.issue)) db.prepare('UPDATE teams_ulohy SET issue = ?, url = ? WHERE id = ?').run(cislo(b.issue), `https://github.com/${REPO}/issues/${cislo(b.issue)}`, id);
  if (cislo(b.pr)) db.prepare('UPDATE teams_ulohy SET pr = ? WHERE id = ?').run(cislo(b.pr), id);
  if (b.stav === 'zlucena') {
    db.prepare('UPDATE teams_ulohy SET summary = ? WHERE id = ?').run(cisty(b.zhrnutie, 800) || null, id);
    nastavStav(db, id, 'zlucena', null);
  } else if (b.stav === 'nevyslo') {
    await nevyslo(db, riadok(db, id), cisty(b.dovod, 800) || 'Spracovanie zlyhalo.', fetchImpl);
  } else if (b.stav && b.stav !== 'riesi-sa') return { status: 400, chyba: 'Neznámy stav.' };
  return { status: 200, uloha: pre(riadok(db, id)) };
}

/** Stav issue vo verejnom repozitári (bez tokenu). */
async function stavIssue(issue, fetchImpl) {
  const res = await fetchImpl(`https://api.github.com/repos/${REPO}/issues/${issue}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'adna-server' },
    signal: AbortSignal.timeout(15000) });
  if (!res.ok) return null;
  const d = await res.json();
  return { state: d.state, stitky: (d.labels || []).map((l) => (typeof l === 'string' ? l : l.name)) };
}

async function nevyslo(db, r, dovod, fetchImpl) {
  nastavStav(db, r.id, 'nevyslo', dovod);
  await agenti.posliTextDoTeams(db, `⚠ Úlohu sa nepodarilo zrealizovať: ${r.title}`,
    `Nič sa nezmenilo ani nenasadilo. ${dovod}${r.url ? ` Podrobnosti: ${r.url}` : ''} Upresnite rozhodnutie a napíšte ho agentom znova.`, { fetchImpl });
}

/**
 * Každých 5 minút: ohlásiť nasadené úlohy (kód je už v bežiacom serveri), zistiť stav úloh v GitHube
 * (štítok „hotovo“ = zlúčená, „nevyslo“ = nepodarilo sa – dávajú ich naplánované spracovanie v Claude) a označiť zaseknuté.
 */
async function skontroluj(store, { fetchImpl = globalThis.fetch, nasadene = NASADENE } = {}) {
  const db = store.db; tabulka(db);
  const zmeny = [];
  const teraz = Date.parse(clock.nowIso());
  for (const r of db.prepare("SELECT * FROM teams_ulohy WHERE kind = 'kod' AND state IN ('riesi-sa','zlucena')").all()) {
    const hotovo = nasadene[String(r.id)];
    if (hotovo) {
      nastavStav(db, r.id, 'nasadena', null);
      const zhrnutie = cisty((hotovo && hotovo.zhrnutie) || r.summary, 800);
      await agenti.posliTextDoTeams(db, `✅ Nasadené: ${r.title}${r.issue ? ` (úloha #${r.issue})` : ''}`,
        zhrnutie || 'Zmena je zlúčená do main a server už beží s novou verziou.', { fetchImpl });
      zmeny.push({ id: r.id, stav: 'nasadena' });
      continue;
    }
    if (!r.issue) {
      if (teraz - Date.parse(r.state_at) > BEZ_ISSUE_MIN * 60_000) { await nevyslo(db, r, 'Úlohu sa nepodarilo zapísať do GitHubu.', fetchImpl); zmeny.push({ id: r.id, stav: 'nevyslo' }); }
      continue;
    }
    let st = null;
    try { st = await stavIssue(r.issue, fetchImpl); } catch (e) { log.warn('Úloha z Teams: kontrola stavu zlyhala', { error: e.message }); }
    if (st && st.stitky.includes('nevyslo')) { await nevyslo(db, r, 'Dôvod je v komentári úlohy v GitHube.', fetchImpl); zmeny.push({ id: r.id, stav: 'nevyslo' }); }
    else if (st && st.stitky.includes('hotovo')) { if (r.state !== 'zlucena') { nastavStav(db, r.id, 'zlucena', null); zmeny.push({ id: r.id, stav: 'zlucena' }); } }
    else if (st && st.state === 'closed') { await nevyslo(db, r, 'Úloha bola v GitHube zavretá bez zmeny.', fetchImpl); zmeny.push({ id: r.id, stav: 'nevyslo' }); }
    else if (r.state === 'riesi-sa' && teraz - Date.parse(r.created_at) > RIESI_MAX_HOD * 3600_000) {
      await nevyslo(db, r, `Úloha sa do ${RIESI_MAX_HOD} hodín nevyriešila.`, fetchImpl); zmeny.push({ id: r.id, stav: 'nevyslo' });
    }
  }
  return zmeny;
}

module.exports = { REPO, WORKFLOW, OIDC_AUD, STAVY, nacitajNasadene, zapis, zmenSluzbu, overWorkflow, vyzdvihni, hlasenie, skontroluj, zoznam, tabulka,
  _resetJwks: () => { jwksCache = { at: 0, keys: [] }; } };
