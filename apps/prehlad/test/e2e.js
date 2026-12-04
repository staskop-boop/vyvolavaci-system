#!/usr/bin/env node
// End-to-end test aplikácie PREHĽAD (mobil, Playwright + Chromium).
// Spustí vlastný server s dočasnými údajmi, pripraví pacientov a overí prihlásenie, živý stav, štatistiky a ochranu údajov.
// Spustenie:  node apps/prehlad/test/e2e.js      Voliteľne: ADNA_SCREENSHOTS=/cesta (snímky obrazovky)
'use strict';
const { chromium, devices } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const PORT = Number(process.env.ADNA_TEST_PORT || 8183);
const URL_BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'adna-prehlad-e2e-'));
const SHOTS = process.env.ADNA_SCREENSHOTS || '';
const PASSWORD = 'Prehlad-heslo-2026';

let server = null;
async function waitFor(fn, ms, msg) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('Čas vypršal: ' + msg);
}
function startServer() {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/index.js'], {
    cwd: path.join(ROOT, 'server'), env: { ...process.env, ADNA_PORT: String(PORT), ADNA_DATA_DIR: DATA, ADNA_QUIET: '1', ADNA_BEZ_KONTROLY_PERSONALU: '1' }, stdio: 'ignore',
  });
  return waitFor(async () => (await fetch(URL_BASE + '/api/health')).ok, 10000, 'server sa nespustil');
}

// jednoduchý klient API s cookie
function client() {
  let cookie = '';
  return async (p, body, method) => {
    const r = await fetch(URL_BASE + p, { method: method || (body !== undefined ? 'POST' : 'GET'),
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
}
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name), fullPage: true }); } };

let passed = 0;
async function step(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }

(async () => {
  await startServer();
  const code = fs.readFileSync(path.join(DATA, 'SETUP-KOD.txt'), 'utf8').match(/KOD:\s*(\S+)/)[1];
  const admin = client();
  await admin('/api/setup', { setupCode: code, password: PASSWORD });
  await admin('/api/auth/login', { username: 'admin', password: PASSWORD });
  await admin('/api/admin/users', { username: 'kovac', password: 'Lekar-heslo-2026', role: 'staff', doctorName: 'MUDr. Kováč' });
  const st = await admin('/api/staff/state');
  const r1 = st.rooms[0].id;
  await admin(`/api/staff/rooms/${r1}/doctor`, { name: 'MUDr. Kováč' });
  await admin(`/api/staff/rooms/${r1}/nurse`, { name: 'Bc. Nováková' });
  const hhmm = (min) => new Intl.DateTimeFormat('sk-SK', { timeZone: 'Europe/Bratislava', hour: '2-digit', minute: '2-digit' }).format(new Date(Date.now() + min * 60000));
  const a = await admin('/api/staff/cards', { cardNo: 'K1', plannedTime: hhmm(-20), roomId: r1, staffNote: 'Tajný Identifikátor', patientType: 'Kontrola varixy' });
  await admin('/api/staff/cards', { cardNo: 'K2', plannedTime: hhmm(10), roomId: r1 });
  await admin('/api/kiosk/tickets', { requestId: crypto.randomUUID(), deviceId: 'test' });
  const k1 = a.ticket ? a.ticket.id : a.id;
  await admin(`/api/staff/tickets/${k1}/call`, { roomId: r1 });
  await admin(`/api/staff/tickets/${k1}/to-doctor`, { direct: true });   // K1 je u lekára
  await admin('/api/staff/cards', { cardNo: 'K3', plannedTime: hhmm(-5), roomId: r1 });

  // tržby (2026-12-02): dnes 1. pokladňa, včera 2. pokladňa, minulý mesiac 1. pokladňa
  const dIso = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava' }).format(new Date(ms));
  const today = dIso(Date.now()), yesterday = dIso(Date.now() - 86400000);
  const prevMonth = (() => { const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(0); return d.toISOString().slice(0, 8) + '10'; })();
  const r2 = st.rooms[1].id;
  await admin(`/api/admin/revenues/${today}/${r1}`, { total: '420', card: '300', cash: '100', qr: '20', closedBy: 'Bc. Nováková' }, 'PUT');
  await admin(`/api/admin/revenues/${yesterday}/${r2}`, { total: '150,50', card: '100', cash: '50,50', qr: '0', closedBy: 'Bc. Malá' }, 'PUT');
  await admin(`/api/admin/revenues/${prevMonth}/${r1}`, { total: '1000', card: '600', cash: '400', qr: '0', closedBy: 'Bc. Nováková' }, 'PUT');

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  try {
    await step('Bez prihlásenia sa ukáže prihlasovací formulár', async () => {
      await page.goto(URL_BASE + '/prehlad/');
      await page.waitForSelector('#login-form');
      await shot(page, 'prehlad-1-prihlasenie.png');
    });
    await step('Zlé heslo ukáže chybu s ⚠ a textom', async () => {
      await page.fill('#un', 'admin'); await page.fill('#pw', 'zle-heslo-123');
      await page.click('#btn-login');
      await page.waitForSelector('#login-err .err');
      assert.match(await page.textContent('#login-err'), /⚠/);
    });
    await step('Správca sa prihlási a vidí živý stav', async () => {
      await page.fill('#pw', PASSWORD); await page.click('#btn-login');
      await page.waitForSelector('text=Práve teraz');
      await page.waitForSelector('#conn.conn-online');
      const t = await page.textContent('main');
      assert.match(t, /Ambulancie/);
      assert.match(t, /MUDr\. Kováč/);
      assert.match(t, /Bc\. Nováková/);
      assert.match(t, /Pacient č\. K1 – u lekára/);
      assert.match(t, /Čakáreň/);
      assert.match(t, /K2/);
    });
    await step('Identifikátor pacienta sa na diaľku nezobrazuje', async () => {
      assert.ok(!(await page.textContent('body')).includes('Tajný Identifikátor'));
    });
    await step('Dnešné štatistiky a týždeň pre správcu', async () => {
      await page.waitForSelector('text=Dnes spolu');
      await page.waitForSelector('text=Lekári dnes');
      await page.waitForFunction(() => /Lekári dnes[\s\S]*MUDr\. Kováč/.test(document.querySelector('#lekari')?.innerText || ''), null, { timeout: 5000 });
      await page.waitForSelector('a[href="/sestra/"]');
      await shot(page, 'prehlad-2-stav.png');
    });
    await step('Kto je prihlásený: lekár prihlásený v Sestre sa ukáže pri ambulancii (2026-12-01)', async () => {
      assert.match(await page.textContent('#prihlaseni'), /MUDr\. Kováč lekár · v Sestre nikto neprihlásený/);
      // počítač ambulancie prihlásený kontom admin s vybranou Ambulanciou č. 1 → lekár tam pracuje
      const pc0 = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const ap = await pc0.newPage();
      await ap.goto(URL_BASE + '/sestra/');
      await ap.fill('#un', 'admin'); await ap.fill('#pw', PASSWORD); await ap.click('#login-btn');
      await page.waitForFunction(() => /MUDr\. Kováč lekár · pracuje v Sestre \(konto admin\)/.test(document.querySelector('#prihlaseni')?.innerText || ''), null, { timeout: 8000 });
      // 2026-12-04 (Pali): „pracuje len Brejdová“ – konto počítača sa nevypisuje ako ďalší človek
      assert.ok(!/Správca \(admin\)|Konto admin/.test(await page.textContent('#prihlaseni')), 'konto počítača nie je osoba');
      await shot(page, 'prehlad-5a-pocitac-ambulancie.png');
      await pc0.close();
      const pc = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const sp = await pc.newPage();
      await sp.goto(URL_BASE + '/sestra/');
      await sp.fill('#un', 'kovac'); await sp.fill('#pw', 'Lekar-heslo-2026');
      await sp.click('#login-btn');
      await page.waitForFunction(() => /MUDr\. Kováč lekár · prihlásený\(á\) vlastným kontom/.test(document.querySelector('#prihlaseni')?.innerText || ''), null, { timeout: 8000 });
      assert.match(await page.textContent('.rooms'), /● prihlásený/);
      assert.ok(!/Správca \(admin\)/.test(await page.textContent('#prihlaseni')), 'Prehľad v mobile sa neráta');
      await page.evaluate(() => document.getElementById('prihlaseni').scrollIntoView());
      await shot(page, 'prehlad-5-prihlaseni.png');
      await pc.close();
      await page.waitForFunction(() => /MUDr\. Kováč lekár · v Sestre nikto neprihlásený/.test(document.querySelector('#prihlaseni')?.innerText || ''), null, { timeout: 8000 });
    });
    await step('Odpracované dni lekárov a sestier (správca)', async () => {
      await page.waitForFunction(() => /Lekári[\s\S]*MUDr\. Kováč[\s\S]*Sestry[\s\S]*Bc\. Nováková/i.test(document.querySelector('#odpracovane')?.innerText || ''), null, { timeout: 8000 });
      await page.evaluate(() => document.getElementById('odpracovane').scrollIntoView());
      await shot(page, 'prehlad-6-odpracovane-dni.png');
    });
    await step('Tržby: dnešné pokladne a štatistiky za obdobie s grafom (2026-12-02)', async () => {
      const fin = () => page.textContent('#financie');
      await page.waitForFunction(() => /Dnes\s*420,00\s€/.test(document.querySelector('#financie')?.innerText || ''), null, { timeout: 8000 });
      assert.match(await fin(), /uzávierka: Bc\. Nováková/);
      await page.click('[data-fper="mesiac"]');
      const monthSum = today.slice(0, 7) === yesterday.slice(0, 7) ? '570,50' : '420,00';
      await page.waitForFunction((x) => new RegExp(x + '\\s€\\s*spolu všetky pokladne').test(document.querySelector('#financie').innerText), monthSum, { timeout: 8000 });
      assert.ok(await page.$('#financie .fin-chart svg rect'), 'graf tržieb');
      assert.match(await fin(), /Po pokladniach/);
      assert.match(await fin(), /💳 Karta/);
      await page.click('[data-fper="rok"]');
      await page.waitForSelector('#financie details[data-fin-days]');
      if (today.slice(0, 4) === prevMonth.slice(0, 4)) {
        await page.waitForFunction(() => /Po mesiacoch/.test(document.querySelector('#financie').innerText), null, { timeout: 8000 });
        assert.match(await fin(), /1\s570,50\s€/);
      }
      await page.click('[data-fper="minuly"]');
      await page.waitForFunction(() => /1\s000,00\s€\s*spolu všetky pokladne/.test(document.querySelector('#financie').innerText), null, { timeout: 8000 });
      await page.click('[data-fper="vlastne"]');
      await page.waitForSelector('#financie input[data-fod]');
      // obdobie sa pamätá po obnovení; späť na mesiac
      await page.reload(); await page.waitForSelector('#financie input[data-fod]');
      await page.click('[data-fper="mesiac"]');
      await page.waitForFunction(() => /spolu všetky pokladne/.test(document.querySelector('#financie').innerText), null, { timeout: 8000 });
      await page.evaluate(() => document.getElementById('financie').scrollIntoView());
      await shot(page, 'prehlad-7-trzby.png');
      if (SHOTS) await (await page.$('#financie')).screenshot({ path: path.join(SHOTS, 'prehlad-7-trzby-vyrez.png') });
    });
    await step('Lekári za obdobie: Týždeň, Mesiac, Od – do', async () => {
      await page.click('[data-period="tyzden"]');
      await page.waitForSelector('text=Lekári tento týždeň');
      await page.waitForFunction(() => /u lekárov: \d+ pacientov/.test(document.querySelector('#lekari').innerText), null, { timeout: 5000 });
      await page.click('[data-period="mesiac"]');
      await page.waitForSelector('text=Lekári tento mesiac');
      await page.click('[data-period="vlastne"]');
      await page.waitForSelector('#lekari input[data-od]');
      assert.equal(await page.inputValue('#lekari input[data-do]'), await page.evaluate(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava' }).format(new Date())));
      await page.evaluate(() => document.getElementById('lekari').scrollIntoView());
      await shot(page, 'prehlad-4-lekari-obdobie.png');
      // výber sa pamätá aj po obnovení stránky
      await page.reload(); await page.waitForSelector('#lekari input[data-od]');
      await page.click('[data-period="dnes"]');
      await page.waitForSelector('text=Lekári dnes');
    });
    await step('Zmena v ambulancii sa prejaví sama (bez obnovenia)', async () => {
      const s = await admin('/api/staff/state');
      const k2 = s.tickets.find((t) => t.code === 'K2');
      await admin(`/api/staff/tickets/${k2.id}/call`, { roomId: s.rooms[1].id });
      await page.waitForFunction(() => /Pacient č\. K2 – u sestry/.test(document.querySelector('main').innerText), null, { timeout: 5000 });
    });
    await step('Po aktualizácii servera sa Prehľad načíta znova sám (2026-12-04)', async () => {
      await page.evaluate(() => { window.__staraStranka = true; });
      await page.route('**/api/health', async (route) => {
        const r = await route.fetch(); const j = await r.json();
        await route.fulfill({ response: r, json: { ...j, boot: 'nova-verzia-servera' } });
      });
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForFunction(() => !window.__staraStranka, null, { timeout: 8000 });
      await page.unroute('**/api/health');
      await page.waitForSelector('#prihlaseni', { timeout: 8000 });
    });
    await step('Pri výpadku servera upozornenie s ⚠', async () => {
      await new Promise((r) => { server.once('exit', r); server.kill('SIGKILL'); });
      await page.waitForSelector('.banner.warn', { timeout: 20000 });
      assert.match(await page.textContent('#conn'), /⚠/);
      await shot(page, 'prehlad-3-vypadok.png');
      await startServer();
      await page.waitForSelector('#conn.conn-online', { timeout: 20000 });
    });
    await step('Odhlásenie vráti na prihlásenie', async () => {
      await page.click('#btn-logout');
      await page.waitForSelector('#login-form');
    });
    await step('Lekár vidí živý stav, nie štatistiky správcu', async () => {
      await page.fill('#un', 'kovac'); await page.fill('#pw', 'Lekar-heslo-2026'); await page.click('#btn-login');
      await page.waitForSelector('text=Práve teraz');
      await page.waitForTimeout(800);
      const t = await page.textContent('main');
      assert.ok(!/Dnes spolu/.test(t) && !/Lekári dnes|Lekári tento/.test(t));
      assert.ok(!/Odpracované dni/.test(t), 'odpracované dni vidí len správca');
      assert.ok(!/Tržby|420,00/.test(t), 'tržby vidí len správca');
      assert.equal(await page.textContent('#brand-sub'), 'MUDr. Kováč');
    });
    await step('Bez JavaScriptových chýb', async () => { assert.deepEqual(errors, []); });
    console.log(`\nPrehľad e2e: ${passed} testov prešlo.`);
  } finally {
    await browser.close();
    if (server) server.kill('SIGKILL');
  }
})().catch((e) => { console.error('✗', e); if (server) server.kill('SIGKILL'); process.exit(1); });
