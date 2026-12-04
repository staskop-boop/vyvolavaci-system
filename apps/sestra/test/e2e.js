#!/usr/bin/env node
// End-to-end test aplikácie SESTRA (Playwright + Chromium).
// Predvolene si spustí vlastný server (port ADNA_TEST_PORT, dočasný dátový adresár) aj falošnú ESC/POS tlačiareň.
// Spustenie:  node apps/sestra/test/e2e.js
// Voliteľne:  ADNA_SCREENSHOTS=/cesta/k/adresaru  (uloží snímky obrazovky)
'use strict';
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const PORT = Number(process.env.ADNA_TEST_PORT || 8181);
const URL_BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'adna-sestra-e2e-'));
const SHOTS = process.env.ADNA_SCREENSHOTS || '';
const PASSWORD = 'Sestra-heslo-2026';

let server = null;
function startServer() {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/index.js'], {
    cwd: path.join(ROOT, 'server'), env: { ...process.env, ADNA_PORT: String(PORT), ADNA_DATA_DIR: DATA, ADNA_QUIET: '1', ADNA_BEZ_KONTROLY_PERSONALU: '1' }, stdio: 'ignore',
  });
  return waitFor(async () => (await fetch(URL_BASE + '/api/health')).ok, 10000, 'server sa nespustil');
}
function stopServer() {
  return new Promise((r) => { if (!server) return r(); server.once('exit', r); server.kill('SIGKILL'); server = null; });
}
async function waitFor(fn, ms, msg) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('Čas vypršal: ' + msg);
}

// ---- falošná ESC/POS tlačiareň: na DLE EOT n odpovie 0x12 (bez chyby) ----
const printed = [];
let printerSrv = null;
function startPrinter(port) {
  return new Promise((resolve) => {
    printerSrv = net.createServer((sock) => {
      let all = Buffer.alloc(0);
      sock.on('data', (d) => {
        all = Buffer.concat([all, d]);
        for (let i = 0; i < d.length - 2; i++) if (d[i] === 0x10 && d[i + 1] === 0x04) sock.write(Buffer.from([0x12]));
      });
      sock.on('end', () => { if (all.includes(Buffer.from([0x1b, 0x40]))) printed.push(all.toString('latin1')); sock.end(); });
      sock.on('error', () => {});
    });
    printerSrv.listen(port, '127.0.0.1', () => resolve(printerSrv.address().port));
  });
}
const stopPrinter = () => new Promise((r) => printerSrv.close(() => r()));

const kiosk = (id) => fetch(URL_BASE + '/api/kiosk/tickets', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ requestId: id || require('node:crypto').randomUUID(), deviceId: 'test' }) }).then((r) => r.json());
const display = () => fetch(URL_BASE + '/api/display/state').then((r) => r.json());

let step = 0;
const ok = (m) => console.log(`ok ${++step} - ${m}`);

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `sestra-${name}.png`), fullPage: true });
}
const toastWith = (page, re) => page.locator('.toast', { hasText: re }).first().waitFor({ timeout: 5000 });
const row = (page, table, code) => page.locator(`#${table} tr`, { hasText: code });

(async () => {
  let browser;
  try {
    await startServer();
    const printerPort = await startPrinter(0);
    browser = await chromium.launch(process.env.ADNA_CHROME ? { executablePath: process.env.ADNA_CHROME } : {});
    const ctxA = await browser.newContext({ viewport: { width: 1440, height: 950 }, locale: 'sk-SK' });
    const A = await ctxA.newPage();
    const errors = [];
    A.on('pageerror', (e) => errors.push(String(e)));

    // 1. prvotné nastavenie
    await A.goto(URL_BASE + '/sestra/');
    await A.getByText('Prvotné nastavenie hesla personálu').waitFor();
    await shot(A, '1-prvotne-nastavenie');
    const code = fs.readFileSync(path.join(DATA, 'SETUP-KOD.txt'), 'utf8').match(/KOD:\s*(\S+)/)[1];
    await A.fill('#code', code); await A.fill('#p1', 'kratke'); await A.fill('#p2', 'kratke');
    await A.click('button[type=submit]');
    await A.getByText('aspoň 10 znakov').first().waitFor();
    await A.fill('#p1', PASSWORD); await A.fill('#p2', PASSWORD);
    await A.click('button[type=submit]');
    await A.locator('#conn.conn-online').waitFor();
    await A.locator('#m-doc').waitFor(); await A.click('#m-cancel'); // v2.2: výzva na lekára dňa – tu „Neskôr“
    ok('prvotné nastavenie hesla a prihlásenie (krátke heslo odmietnuté)');

    // 2. registrácie sa objavia živo
    const t1 = await kiosk(); const t2 = await kiosk(); const t3 = await kiosk();
    assert.deepEqual([t1.ticket.code, t2.ticket.code, t3.ticket.code], ['A001', 'A002', 'A003']);
    await row(A, 'tbl-waiting', 'A003').waitFor();
    assert.equal(await A.textContent('#cnt-waiting'), '3');
    await A.getByText('Tlač lístkov je vypnutá').waitFor();
    ok('nové čísla sa zobrazia živo bez obnovenia stránky (A001–A003), upozornenie na vypnutú tlač');

    // 3. vyvolať ďalšieho, zopakovať
    await A.click('#btn-next');
    await row(A, 'tbl-called', 'A001').waitFor();
    let d = await display();
    assert.equal(d.current.code, 'A001'); assert.equal(d.current.roomName, 'Ambulancia č. 1');
    await row(A, 'tbl-called', 'A001').getByRole('button', { name: 'Zopakovať' }).click();
    await waitFor(async () => (await display()).current.repeat === true, 3000, 'zopakovanie');
    await row(A, 'tbl-called', 'A001').getByText('2×').waitFor();
    ok('„Vyvolať ďalšieho“ vyvolá najdlhšie čakajúceho; zopakovanie sa prejaví na obrazovke');

    // 4. ukončený / neprítomný / vrátiť
    await row(A, 'tbl-called', 'A001').getByRole('button', { name: 'Ukončený' }).click();
    // 2026-11-27 (Pali): pacient nebol u lekára → povinný dôvod
    await A.locator('.reason-list').waitFor();
    await A.click('#m-ok');
    await A.locator('#m-err', { hasText: 'Vyberte dôvod' }).waitFor();
    assert.equal(await row(A, 'tbl-finished', 'A001').count(), 0, 'bez dôvodu sa neukončí');
    await A.locator('.reason-opt', { hasText: 'Iný dôvod' }).click();
    await A.locator('#m-reason-text').waitFor();
    await A.click('#m-ok');
    await A.locator('#m-err', { hasText: 'iný dôvod' }).waitFor();
    await A.locator('.reason-opt', { hasText: 'Omyl' }).click();
    assert.ok(await A.locator('.reason-other').isHidden(), 'text len pri inom dôvode');
    await A.click('#m-ok');
    await row(A, 'tbl-finished', 'A001').getByText('Ukončený').waitFor();
    await A.selectOption('#room', { label: 'Ambulancia č. 2' });
    await row(A, 'tbl-waiting', 'A002').getByRole('button', { name: 'Vyvolať' }).click();
    await row(A, 'tbl-called', 'A002').getByText('Ambulancia č. 2').waitFor();
    await row(A, 'tbl-called', 'A002').getByRole('button', { name: 'Neprítomný' }).click();
    await row(A, 'tbl-finished', 'A002').getByText('Neprítomný').waitFor();
    await row(A, 'tbl-finished', 'A002').getByRole('button', { name: '↩ Vrátiť', exact: true }).click();
    await A.click('#m-ok');
    await row(A, 'tbl-waiting', 'A002').waitFor();
    ok('stavy Ukončený, Neprítomný a vrátenie medzi čakajúcich (s potvrdením); výber ambulancie');

    // 5. konflikt dvoch sestier
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'sk-SK' });
    const B = await ctxB.newPage();
    await B.goto(URL_BASE + '/sestra/');
    await B.fill('#pw', 'zle-heslo-123'); await B.click('#login-btn');
    await B.getByText('Nesprávne meno alebo heslo').waitFor();
    await B.fill('#pw', PASSWORD); await B.click('#login-btn');
    await B.locator('#m-doc').waitFor(); await B.click('#m-cancel'); // v2.2: výzva na lekára dňa – tu „Neskôr“
    await row(B, 'tbl-waiting', 'A003').waitFor();
    await row(B, 'tbl-waiting', 'A003').getByRole('button', { name: /Vyvolať/ }).click(); // mimo poradia → okno
    await B.locator('#m-note').waitFor();
    await B.fill('#m-note', 'objednaný na 9:30');
    // medzitým sestra A vyvolá to isté číslo
    await row(A, 'tbl-waiting', 'A003').getByRole('button', { name: /Vyvolať/ }).click();
    await A.click('#m-ok');
    await row(A, 'tbl-called', 'A003').waitFor();
    await B.click('#m-ok');
    await toastWith(B, /už medzičasom vyvolala iná sestra/);
    await shot(B, '3-konflikt');
    d = await display();
    assert.equal(d.current.code, 'A003'); assert.equal(d.current.roomName, 'Ambulancia č. 2', 'platí vyvolanie sestry A');
    ok('dve sestry vyvolajú to isté číslo → druhá dostane zrozumiteľné upozornenie, platí len prvé vyvolanie');

    // 6. obnovenie stránky
    await A.reload();
    await A.locator('#m-doc').waitFor(); await A.click('#m-cancel'); // po obnovení sa výzva na lekára zopakuje
    await row(A, 'tbl-called', 'A003').waitFor();
    await row(A, 'tbl-waiting', 'A002').waitFor();
    ok('obnovenie stránky (F5) načíta úplný stav zo servera, prihlásenie ostáva');

    // 7. reštart servera
    await stopServer();
    await A.locator('#conn.conn-offline, #conn.conn-connecting').first().waitFor({ timeout: 10000 });
    await A.getByText('Bez spojenia so serverom').waitFor({ timeout: 10000 });
    assert.equal(await A.locator('#btn-next').isDisabled(), true, 'akcie sú počas výpadku vypnuté');
    await shot(A, '4-vypadok');
    await startServer();
    await A.locator('#conn.conn-online').waitFor({ timeout: 20000 });
    await row(A, 'tbl-called', 'A003').waitFor();
    await row(B, 'tbl-called', 'A003').waitFor();
    const t4 = await kiosk();
    assert.equal(t4.ticket.code, 'A004', 'číslovanie pokračuje po reštarte');
    await row(A, 'tbl-waiting', 'A004').waitFor();
    ok('reštart servera: UI ukáže výpadok, vypne akcie, samo sa znovu pripojí a obnoví stav; čísla pokračujú A004');

    // 8. nastavenia
    await A.click('.tab[data-view=admin]');
    await A.locator('#f-general').waitFor();
    await A.fill('#s-secs', '20');
    await A.locator('#f-general button[type=submit]').click();
    await toastWith(A, /Nastavenia boli uložené/);
    assert.equal((await (await fetch(URL_BASE + '/api/public/config')).json()).ticketDisplaySeconds, 20);
    await A.fill('#new-room', 'Odberová miestnosť'); await A.click('#f-room button[type=submit]');
    await A.locator('#tbl-rooms input.r-name[value="Odberová miestnosť"]').waitFor();
    await A.check('#p-enabled'); await A.fill('#p-host', '127.0.0.1'); await A.fill('#p-port', String(printerPort));
    await A.locator('#f-printer button[type=submit]').click();
    await toastWith(A, /tlačiarne boli uložené/);
    await A.click('#p-check');
    await toastWith(A, /Tlačiareň je pripravená/);
    await shot(A, '5-nastavenia');
    ok('nastavenia: čas zobrazenia, nová ambulancia, tlačiareň + overenie stavu tlačiarne');

    // 9. opakovaná tlač bez nového čísla
    await A.click('.tab[data-view=queue]');
    const countBefore = (await (await fetch(URL_BASE + '/api/display/state')).json()) && printed.length;
    await row(A, 'tbl-waiting', 'A002').getByRole('button', { name: 'Tlač' }).click();
    await A.click('#m-ok');
    await toastWith(A, /A002: Lístok bol vytlačený/);
    assert.equal(printed.length, countBefore + 1);
    assert.ok(printed[printed.length - 1].includes('A002') && printed[printed.length - 1].includes('opakovana tlac'));
    const t5 = await kiosk();
    assert.equal(t5.ticket.code, 'A005', 'opakovaná tlač nevytvorila nové číslo');
    assert.equal(t5.print.status, 'ok');
    ok('„Znovu vytlačiť lístok“ vytlačí rovnaké číslo A002 (overené na falošnej tlačiarni), nové číslo nevzniklo');

    // 10. zlyhanie tlače → upozornenie → opakovaná tlač
    await stopPrinter();
    const t6 = await kiosk();
    assert.equal(t6.print.status, 'failed');
    const alert = A.locator(`[data-print-alert="${t6.ticket.id}"]`);
    await alert.getByText('Tlač zlyhala').waitFor();
    await shot(A, '2-zoznam');
    await startPrinter(printerPort);
    await alert.getByRole('button', { name: 'Znovu vytlačiť lístok' }).click();
    await A.click('#m-ok');
    await alert.waitFor({ state: 'detached' });
    ok('nedostupná tlačiareň → upozornenie pre personál; po opätovnej tlači upozornenie zmizne');

    // 10b. (2026-11-16) výber ambulancie pri pridaní, zmena ambulancie, zrušenie chybne zadaného pacienta
    await A.selectOption('#room', { label: 'Ambulancia č. 1' });
    await A.click('#btn-card');
    await A.fill('#m-card', 'K7'); await A.fill('#m-time', '10:00');
    assert.equal(await A.locator('#m-room option:checked').textContent(), 'Ambulancia č. 1', 'predvolená je ambulancia sestry');
    await A.selectOption('#m-room', { label: 'Ambulancia č. 2' });
    await shot(A, '6-pridat-ambulancia');
    await A.click('#m-ok');
    await toastWith(A, /K7 zaradený.*Ambulancia č\. 2/);
    assert.equal(await row(A, 'tbl-waiting', 'K7').count(), 0, 'v zozname ambulancie 1 nie je');
    await A.selectOption('#room', { label: 'Ambulancia č. 2' });
    await row(A, 'tbl-waiting', 'K7').locator('.amb-pill', { hasText: 'Ambulancia č. 2' }).waitFor();
    await row(A, 'tbl-waiting', 'K7').getByRole('button', { name: 'Upraviť' }).click();
    await A.fill('#m-card', 'K8'); await A.fill('#m-time', '10:15');
    await A.selectOption('#m-room', { label: 'Ambulancia č. 1' });
    await A.click('#m-ok');
    await toastWith(A, /Uložené: K8 · 10:15 · Ambulancia č\. 1/);
    await row(A, 'tbl-waiting', 'K8').waitFor({ state: 'detached' });
    await A.selectOption('#room', { label: 'Ambulancia č. 1' });
    await row(A, 'tbl-waiting', 'K8').locator('.amb-pill', { hasText: 'Ambulancia č. 1' }).waitFor();
    await shot(A, '7-zoznam-ambulancia');
    await row(A, 'tbl-waiting', 'K8').getByRole('button', { name: 'Zmazať' }).click();
    await A.getByText('Zmazať pacienta K8?').waitFor();
    await A.click('#m-ok');
    await toastWith(A, /Pacient K8 bol zmazaný/);
    await row(A, 'tbl-waiting', 'K8').waitFor({ state: 'detached' });
    const html = await (await fetch(URL_BASE + '/sestra/')).text();
    assert.match(html, /src="app\.js\?v=\w+"/, 'úvodná stránka odkazuje na verziu app.js');
    ok('pri pridaní sa vyberá ambulancia; stĺpec Ambulancia; úprava čísla, času a ambulancie; zmazanie chybne zadaného; app.js s verziou');

    // 10c. (2026-11-17) identifikátor pacienta – vidí ho len sestra, obrazovka v čakárni nie
    await A.click('#btn-card');
    await A.fill('#m-card', 'K9'); await A.fill('#m-time', '10:30'); await A.fill('#m-ident', 'Pacient Skúšobný');
    const types = await A.locator('#m-type option').allTextContents();
    assert.equal(types[1], 'Vstupné vyšetrenie varixy'); assert.equal(types[8], 'AVF');
    assert.deepEqual(types.slice(9, 12), ['Vstup hemoroidy', 'Kontrola hemoroidy', 'Pooperačná kontrola hemoroidy'], 'nové výkony v ponuke („Vstup“ = Vstupné vyšetrenie, skryté)');
    assert.deepEqual(types.slice(12), ['Vstupné vyšetrenie', 'Vstupné vyšetrenie so záujmom o zákrok', 'Vstupné vyšetrenie so záujmom o zákrok v ten istý deň',
      'Vstupné vyšetrenie pred vyhotovením AVF (dialyzačného prístupu)'], 'základné služby (2026-11-30) v ponuke');
    assert.equal(await A.locator('#m-type option.blue').count(), 3, 'nové výkony sú v ponuke modré');
    await A.selectOption('#m-type', 'Kontrola po CLaCS');
    await shot(A, '8-pridat-typ');
    await A.click('#m-ok');
    await toastWith(A, /K9 zaradený/);
    await row(A, 'tbl-waiting', 'K9').locator('.ident-pill', { hasText: 'Pacient Skúšobný' }).waitFor();
    await row(A, 'tbl-waiting', 'K9').locator('.type-pill', { hasText: 'Kontrola po CLaCS' }).waitFor();
    await shot(A, '8-identifikator');
    assert.ok(!/Skúšobný|CLaCS/.test(JSON.stringify(await display())), 'identifikátor ani typ nie sú na obrazovke v čakárni');
    await row(A, 'tbl-waiting', 'K9').getByRole('button', { name: 'Upraviť' }).click();
    assert.equal(await A.inputValue('#m-ident'), 'Pacient Skúšobný');
    await A.fill('#m-ident', 'Druhý Skúšobný'); await A.click('#m-ok');
    await row(A, 'tbl-waiting', 'K9').locator('.ident-pill', { hasText: 'Druhý Skúšobný' }).waitFor();
    await row(A, 'tbl-waiting', 'K9').getByRole('button', { name: /^Vyvolať/ }).click();
    if (await A.locator('#m-ok').count()) await A.click('#m-ok');
    await row(A, 'tbl-called', 'K9').locator('.ident-pill', { hasText: 'Druhý Skúšobný' }).waitFor();
    assert.ok(!JSON.stringify(await display()).includes('Skúšobný'), 'ani po vyvolaní nie je identifikátor na obrazovke');
    await row(A, 'tbl-called', 'K9').getByRole('button', { name: 'Identifikátor' }).click();
    assert.equal(await A.inputValue('#m-type'), 'Kontrola po CLaCS');
    await A.fill('#m-ident', ''); await A.click('#m-ok');
    await toastWith(A, /K9: uložené/);
    await row(A, 'tbl-called', 'K9').locator('.ident-pill').waitFor({ state: 'detached' });
    await row(A, 'tbl-called', 'K9').locator('.type-pill', { hasText: 'Kontrola po CLaCS' }).waitFor();
    await row(A, 'tbl-called', 'K9').getByRole('button', { name: 'Ukončený' }).click();
    await A.locator('.reason-opt', { hasText: 'Omyl' }).click(); await A.click('#m-ok');   // nebol u lekára → dôvod
    ok('typ a identifikátor pacienta: ponuka typov, zadanie, úprava, odstránenie; obrazovka ich nemá');

    // 10d. (2026-11-18) voľba „ide k sestre / ide k lekárovi“ pri pridaní, v tabuľke aj v ✎ Upraviť
    await A.click('#btn-card');
    await A.fill('#m-card', 'L5'); await A.fill('#m-time', '10:40');
    assert.equal(await A.inputValue('#m-stage'), 'nurse', 'predvolene ide k sestre');
    await A.selectOption('#m-type', 'Vstupné vyšetrenie varixy');
    await A.selectOption('#m-stage', 'doctor');
    await A.click('#m-ok');
    await toastWith(A, /L5 zaradený/);
    await row(A, 'tbl-doctor', 'L5').waitFor();
    assert.equal(await row(A, 'tbl-waiting', 'L5').count(), 0, 'nie je v rade k sestre');
    await shot(A, '9-ide-k-lekarovi');
    await row(A, 'tbl-doctor', 'L5').getByRole('button', { name: 'Späť k sestre' }).click();
    await toastWith(A, /L5: späť k sestre/);
    await row(A, 'tbl-waiting', 'L5').waitFor();
    await row(A, 'tbl-waiting', 'L5').getByRole('button', { name: 'Upraviť' }).click();
    await A.selectOption('#m-stage', 'doctor'); await A.click('#m-ok');
    await row(A, 'tbl-doctor', 'L5').waitFor();
    // rýchla zmena ambulancie priamo v riadku
    // názov ambulancie vrátane čísla sa do poľa zmestí celý (neorezáva sa)
    assert.ok(await row(A, 'tbl-doctor', 'L5').locator('select.room-sel').evaluate((el) => {
      const c = document.createElement('canvas').getContext('2d'); const cs = getComputedStyle(el);
      c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) >= c.measureText(el.options[el.selectedIndex].text).width;
    }), 'číslo ambulancie je v poli vidieť celé');
    await shot(A, '14-ambulancia-cela');
    await row(A, 'tbl-doctor', 'L5').locator('select.room-sel').selectOption('');
    await toastWith(A, /L5: ktorákoľvek ambulancia/);
    await A.waitForFunction(() => { const r = [...document.querySelectorAll('#tbl-doctor tr')].find((x) => x.textContent.includes('L5')); return r && r.querySelector('select.room-sel').value === '' && r.querySelector('select.room-sel').classList.contains('any'); });
    assert.match(await row(A, 'tbl-doctor', 'L5').locator('.t-plan').innerText(), /10:40/, 'v rade k lekárovi je termín');
    assert.ok(await A.getByRole('heading', { name: /Čakajú na sestru/ }).count(), 'nadpis radu k sestre');
    assert.ok(await row(A, 'tbl-doctor', 'L5').locator('.type-pill.entry', { hasText: 'Vstupné vyšetrenie varixy' }).count(), 'vstupné vyšetrenie je zelené');
    assert.equal(await A.locator('.type-pill.entry', { hasText: 'Kontrola' }).count(), 0, 'kontroly ostávajú žlté');
    await shot(A, '13-rychla-zmena-ambulancie');
    // „Ukončený“ priamo v rade k lekárovi (ukončenie pri omyle, bez vyvolania)
    // plný riadok v rade k sestre (ambulancia, typ, identifikátor, termín s meškaním) sa musí zmestiť do okna
    await A.click('#btn-card');
    await A.fill('#m-card', 'W6'); await A.fill('#m-time', '00:05');
    await A.selectOption('#m-type', 'Vstupné vyšetrenie varixy'); await A.fill('#m-ident', 'Skúšobná Dlhšia');
    await A.click('#m-ok');
    await row(A, 'tbl-waiting', 'W6').locator('.ident-pill').waitFor();
    assert.match(await row(A, 'tbl-waiting', 'W6').locator('.t-plan').innerText(), /00:05/);
    await shot(A, '16-rozlozenie');
    // rozloženie: rad k sestre vľavo, rad k lekárovi vpravo, rovnako široké; nič nepretŕča; ukončení dole na celú šírku
    const lay = await A.evaluate(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); const n = r('.q-nurse'), d = r('.q-doctor'), f = r('.a-finished'), c = r('.a-counts'), rb = r('.a-room');
      const over = [...document.querySelectorAll('.a-queues > .card')].map((x) => x.scrollWidth - x.clientWidth).join('/');
      return { same: Math.abs(n.width - d.width) < 2, left: n.left < d.left, below: f.top >= Math.max(n.bottom, d.bottom), full: Math.abs(f.width - (d.right - n.left)) < 2, first: rb.bottom <= c.top && c.bottom <= r('.a-hero').top, over }; });
    const top = await A.evaluate(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); const h = r('.a-hero'), n = r('.a-now'), qn = r('.q-nurse'), qd = r('.q-doctor');
      const he = document.querySelector('.a-hero'); return { same: Math.abs(h.width - n.width) < 2, lineL: Math.abs(h.left - qn.left) < 2, lineR: Math.abs(h.right - qd.right) < 2, over: he.scrollWidth - he.clientWidth }; });
    assert.deepEqual(top, { same: true, lineL: true, lineR: true, over: 0 }, 'horné okná sú rovnako široké: ' + JSON.stringify(top));
    assert.deepEqual(lay, { same: true, left: true, below: true, full: true, first: true, over: '0/0' }, JSON.stringify(lay));
    // prepínač pohľadu: správca má predvolene obe časti; „Len lekár“ skryje sesterskú časť a lekárska je na celú šírku
    assert.equal(await A.getAttribute('[data-pohlad=both]', 'aria-pressed'), 'true');
    await A.click('[data-pohlad=doctor]');
    await A.locator('.dash.pohlad-doctor').waitFor();
    const pv = await A.evaluate(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); return { nurse: r('.q-nurse').width, nowNurse: r('.now-nurse').width, full: Math.abs(r('.q-doctor').width - r('.a-finished').width) < 2 }; });
    assert.deepEqual(pv, { nurse: 0, nowNurse: 0, full: true }, JSON.stringify(pv));
    await A.click('[data-pohlad=nurse]');
    await A.locator('.dash.pohlad-nurse').waitFor();
    assert.equal(await A.locator('.q-doctor').isVisible(), false);
    await A.click('[data-pohlad=both]');
    await A.locator('.dash.pohlad-both').waitFor();
    ok('prepínač pohľadu Len sestra / Sestra aj lekár / Len lekár');
    await shot(A, '15-vybaveny-v-rade-lekara');
    await row(A, 'tbl-doctor', 'L5').getByRole('button', { name: 'Ukončený' }).click();
    await A.locator('.reason-opt', { hasText: 'Omyl' }).click(); await A.click('#m-ok');   // nebol u lekára → dôvod
    await toastWith(A, /L5: Ukončený/);
    await row(A, 'tbl-doctor', 'L5').waitFor({ state: 'detached' });
    ok('voľba „ide k sestre / ide k lekárovi“: pri pridaní, v tabuľke čakajúcich aj v úprave');

    // 11. história
    await A.click('.tab[data-view=history]');
    await A.locator('#hist-detail table').waitFor();
    await A.locator('#hist-detail').getByText('objednaný na 9:30').count().then((n) => assert.equal(n, 0, 'poznámka z neúspešného vyvolania sa neuložila'));
    await A.locator('#hist-detail').getByText('Opakovaná tlač').first().waitFor();
    ok('história dňa so stavmi a priebehom');

    // 11b. 2026-11-17: Ukončiť deň, ambulancia bez lekára, hlasitosť vyvolania
    // 2026-12-02 (Pali): dva kroky – 1) Ukončiť prijímanie (len táto ambulancia), 2) Ukončiť deň so zápisom tržby
    await A.click('.tab[data-view=queue]');
    assert.equal((await A.textContent('#btn-day-end')).trim(), '🏁 Ukončiť prijímanie');
    await A.click('#btn-day-end');
    // 2026-11-27 (Pali): neukončený (vyvolaný) pacient → upozornenie v okne
    const openN = await A.evaluate(async () => (await (await fetch('/api/staff/state')).json()).tickets.filter((t) => t.status === 'called').length);
    if (openN) { await A.locator('.day-end-open', { hasText: 'Neukončení pacienti' }).waitFor(); assert.equal(await A.textContent('#m-ok'), 'Aj tak ukončiť prijímanie'); await shot(A, '26a-ukoncenie-dna-neukonceny'); }
    else assert.equal(await A.locator('.day-end-open').count(), 0);
    await A.click('#m-ok');
    await toastWith(A, /prijímanie pacientov je ukončené/);
    await A.locator('.alert.day-end', { hasText: 'prijímanie pacientov je ukončené' }).waitFor();
    // kým prijíma iná ambulancia so zadaným lekárom, tablet vydáva čísla ďalej
    const st1 = await A.evaluate(async () => (await (await fetch('/api/staff/state')).json()));
    const otherWorking = st1.rooms.some((r) => r.active !== false && !st1.intakeEnded[r.id] && !st1.roomsClosed.includes(r.id) && st1.doctors[r.id]);
    assert.equal(!!(await display()).dayEnd, !otherWorking);
    await shot(A, '10-prijimanie-ukoncene');
    await A.locator('.alert.day-end').getByRole('button', { name: 'Obnoviť príjem' }).click(); await A.click('#m-ok');
    await toastWith(A, /opäť otvorený/);
    assert.equal((await display()).dayEnd, null);
    await A.locator('#btn-day-end', { hasText: 'Ukončiť prijímanie' }).click(); await A.click('#m-ok');
    await toastWith(A, /prijímanie pacientov je ukončené/);
    // krok 2 – povinná tržba, súčet musí sedieť, potvrdenie mena
    await A.locator('#btn-day-end', { hasText: 'Ukončiť deň' }).click();
    await A.locator('#rev-total').waitFor();
    await A.click('#m-ok');
    await A.locator('#m-err', { hasText: 'celkovú tržbu' }).waitFor();
    await A.fill('#rev-total', '1250,50'); await A.fill('#rev-card', '800'); await A.fill('#rev-cash', '400,50'); await A.fill('#rev-qr', '40');
    await A.locator('#rev-check.bad', { hasText: 'nesedí' }).waitFor();
    await A.click('#m-ok');
    await A.locator('#m-err', { hasText: 'nesedí' }).waitFor();
    await A.fill('#rev-qr', '30');
    // 2026-12-02 (Pali): platba faktúrou so splatnosťou sa ráta do súčtu
    await A.fill('#rev-invoice', '20');
    await A.locator('#rev-check.ok', { hasText: 'Súčet sedí' }).waitFor();
    if (await A.locator('#rev-who-no').count()) { await A.click('#rev-who-no'); }
    await A.fill('#rev-who', 'Sestra Testová');
    await shot(A, '27-ukoncit-den-trzba');
    await A.click('#m-ok');
    await A.locator('#fin #fin-title', { hasText: 'deň je za tebou' }).waitFor();
    assert.equal(await A.locator('#fin .fin-tile').count(), 3);
    assert.match(await A.locator('#fin .fin-lead').innerText(), /^Ďakujeme(, \S+)?\. Dnes máš za sebou \d+ pacient/);
    await A.waitForTimeout(1800);
    assert.ok(await A.evaluate(() => { const c = document.getElementById('fin-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i]) return true; return false; }), 'ohňostroj sa kreslí');
    await shot(A, '26-ukoncenie-dna-ohnostroj');
    await A.click('#fin-close');
    await A.locator('#fin').waitFor({ state: 'detached' });
    await toastWith(A, /deň je ukončený, tržba 1\s?250,50 € zapísaná/);
    await A.locator('.alert.day-end', { hasText: 'tržba zapísaná' }).waitFor();
    await A.locator('#btn-day-end', { hasText: '✅ Deň ukončený' }).waitFor();
    // oprava tržby – okno má predvyplnené sumy a meno
    await A.click('#btn-day-end');
    assert.equal(await A.inputValue('#rev-total'), '1250,5');
    assert.equal(await A.textContent('#rev-who-name'), 'Sestra Testová');
    await A.click('#m-cancel');
    // správca: karta Tržby
    await A.click('.tab[data-view=revenue]');
    await A.locator('.rv-kpi.rv-main', { hasText: '1 250,50 €' }).waitFor();
    await A.locator('#tbl-revenue', { hasText: 'Sestra Testová' }).waitFor();
    await A.locator('.rv-kpi', { hasText: 'Faktúra' }).locator('b', { hasText: '20,00 €' }).waitFor();
    await A.locator('.rv-chart svg rect').first().waitFor();
    await shot(A, '28-trzby-spravca');
    // test pokračuje s otvorenou ambulanciou – záznam zmaže správca a príjem sa obnoví
    await A.evaluate(async () => {
      const st = await (await fetch('/api/staff/state')).json();
      const rid = Object.keys(st.revenueDone)[0];
      await fetch(`/api/admin/revenues/${st.day}/${rid}`, { method: 'DELETE' });
      await fetch('/api/staff/day-end', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ended: false, roomId: Number(rid) }) });
    });
    await A.click('.tab[data-view=queue]');
    await A.locator('#btn-day-end', { hasText: 'Ukončiť prijímanie' }).waitFor();
    assert.equal((await display()).dayEnd, null);
    // 2026-12-02 (Pali): pokladňa bez vyvolávania (vypnutá ambulancia, napr. USG) – len zápis tržby
    const offId = await A.evaluate(async () => {
      const j = (m, u, b) => fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
      const r = await j('POST', '/api/admin/rooms', { name: 'Pokladňa USG test' });
      await j('PUT', `/api/admin/rooms/${r.id}`, { name: r.name, sortOrder: 99, active: false });
      return r.id;
    });
    await A.getByRole('button', { name: '💶 Tržba pokladne bez vyvolávania' }).click();
    await A.locator('#m-title', { hasText: 'Pokladňa USG test' }).waitFor();
    await A.fill('#rev-total', '300'); await A.fill('#rev-cash', '300');
    if (await A.locator('#rev-who-no').count()) await A.click('#rev-who-no');
    await A.fill('#rev-who', 'Sestra USG');
    await A.click('#m-ok');
    await A.locator('#fin').waitFor(); await A.click('#fin-close');
    await toastWith(A, /Pokladňa USG test: deň je ukončený, tržba 300,00 € zapísaná/);
    assert.equal((await display()).dayEnd, null, 'vypnutá pokladňa nezastaví príjem');
    await A.evaluate(async (id) => { const d = (await (await fetch('/api/staff/state')).json()).day; await fetch(`/api/admin/revenues/${d}/${id}`, { method: 'DELETE' }); await fetch(`/api/admin/rooms/${id}`, { method: 'DELETE' }); }, offId);
    // 2026-12-02 (Pali): ranná smena uzavrie pokladňu, poobedná pokračuje – deň = súčet smien
    await A.click('#btn-shift');
    await A.locator('#m-title', { hasText: 'Striedanie smien' }).waitFor();
    await A.fill('#rev-total', '300'); await A.fill('#rev-cash', '300');
    if (await A.locator('#rev-who-no').count()) await A.click('#rev-who-no');
    await A.fill('#rev-who', 'Ranná sestra');
    await shot(A, '27b-ukoncit-smenu');
    await A.click('#m-ok');
    await A.locator('#m-title', { hasText: 'Mení sa personál?' }).waitFor();
    await A.click('#m-cancel');
    await toastWith(A, /1\. smena je uzavretá, tržba 300,00 € zapísaná\. Deň pokračuje/);
    await A.locator('.alert.shift-done', { hasText: '1. smena je uzavretá' }).waitFor();
    await A.locator('#btn-day-end', { hasText: 'Ukončiť prijímanie' }).waitFor();
    assert.equal((await display()).dayEnd, null, 'smena nezastaví príjem');
    await shot(A, '27c-smena-uzavreta');
    await A.click('#btn-day-end'); await A.click('#m-ok');
    await toastWith(A, /prijímanie pacientov je ukončené/);
    await A.locator('#btn-day-end', { hasText: 'Ukončiť deň' }).click();
    await A.locator('.rev-shifts', { hasText: '1. smena' }).waitFor();
    await A.fill('#rev-total', '200'); await A.fill('#rev-card', '200');
    if (await A.locator('#rev-who-no').count()) await A.click('#rev-who-no');
    await A.fill('#rev-who', 'Poobedná sestra');
    await shot(A, '27d-ukoncit-den-posledna-smena');
    await A.click('#m-ok');
    await A.locator('#fin').waitFor(); await A.click('#fin-close');
    await toastWith(A, /tržba dňa \(súčet smien\) 500,00 € zapísaná/);
    await A.click('.tab[data-view=revenue]');
    await A.locator('#tbl-revenue .rv-shifts', { hasText: '2. smena' }).waitFor();
    await shot(A, '28b-trzby-smeny');
    await A.evaluate(async () => {
      const st = await (await fetch('/api/staff/state')).json();
      const rid = Object.keys(st.revenueDone)[0];
      await fetch(`/api/admin/revenues/${st.day}/${rid}`, { method: 'DELETE' });
      await fetch('/api/staff/day-end', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ended: false, roomId: Number(rid) }) });
    });
    await A.click('.tab[data-view=queue]');
    await A.locator('#btn-day-end', { hasText: 'Ukončiť prijímanie' }).waitFor();
    await A.selectOption('#room', { label: 'Ambulancia č. 2' });
    await A.click('#btn-doctor'); await A.locator('#m-closed').click();
    await toastWith(A, /dnes neordinuje nikto/);
    assert.equal((await display()).rooms.find((r) => r.name === 'Ambulancia č. 2').closedToday, true);
    await A.getByRole('button', { name: 'Ambulancia ordinuje' }).waitFor();
    await shot(A, '11-ambulancia-neordinuje');
    await A.getByRole('button', { name: 'Ambulancia ordinuje' }).click();
    await toastWith(A, /opäť ordinuje/);
    assert.equal((await display()).rooms.find((r) => r.name === 'Ambulancia č. 2').closedToday, false);
    await A.click('.tab[data-view=admin]');
    await A.locator('#s-vol').fill('170');
    assert.equal(await A.textContent('#s-vol-val'), '170 %');
    await A.click('#s-vol-test');
    await toastWith(A, /nie je pripojená|zahrané na TV/);
    await A.locator('#f-general button[type=submit]').click();
    await toastWith(A, /Nastavenia boli uložené/);
    assert.equal((await display()).soundVolume, 170);
    await shot(A, '12-hlasitost');
    ok('Ukončiť prijímanie a obnovenie, Ukončiť deň s povinnou tržbou a menom, Striedanie smien (deň = súčet smien), karta Tržby; ambulancia „dnes neordinuje nikto“; posuvník hlasitosti');

    // 11c. 2026-11-17: dva kroky – sestra, potom lekár (TV ukáže najprv sestru, potom lekára)
    await A.click('.tab[data-view=queue]');
    await A.selectOption('#room', { label: 'Ambulancia č. 1' });
    await A.click('#btn-nurse');
    await A.locator('#m-nurse').waitFor();
    await A.fill('#m-doc', 'MUDr. Pavel Staško');
    await A.locator('button[data-nurse="Daniela Fetyková"]').click();
    assert.equal(await A.inputValue('#m-nurse'), 'Daniela Fetyková');
    await A.click('#m-ok');
    await toastWith(A, /Sestra a lekár boli uložení/);
    await A.locator('#btn-nurse', { hasText: 'Daniela Fetyková' }).waitFor();
    const tn = (await kiosk()).ticket.code;
    await row(A, 'tbl-waiting', tn).getByRole('button', { name: /^Vyvolať/ }).click();
    if (await A.locator('#m-ok').count()) await A.click('#m-ok');
    await row(A, 'tbl-called', tn).locator('.stage-pill', { hasText: 'u sestry' }).waitFor();
    d = await display();
    assert.equal(d.current.code, tn); assert.equal(d.current.stage, 'nurse'); assert.equal(d.current.nurseName, 'Daniela Fetyková');
    await shot(A, '13-u-sestry');
    await row(A, 'tbl-called', tn).getByRole('button', { name: '→ K lekárovi' }).click();
    await toastWith(A, /čaká na lekára/);
    await row(A, 'tbl-doctor', tn).waitFor();
    assert.deepEqual((await display()).rooms.find((r) => r.name === 'Ambulancia č. 1').doctorQueue, [tn]);
    await shot(A, '14-caka-na-lekara');
    await row(A, 'tbl-doctor', tn).getByRole('button', { name: /Vyvolať k lekárovi/ }).click();
    if (await A.locator('#m-ok').count()) await A.click('#m-ok');
    await row(A, 'tbl-called', tn).locator('.stage-pill', { hasText: 'u lekára' }).waitFor();
    d = await display();
    assert.equal(d.current.code, tn); assert.equal(d.current.stage, 'doctor'); assert.equal(d.current.doctorName, 'MUDr. Pavel Staško');
    // po lekárovi späť k sestre na ukončenie – „Práve v ambulancii“ je rozdelené na „U sestry“ a „U lekára“
    const grpRow = (g) => A.locator(`#tbl-called .${g} tr[data-ticket]`, { hasText: tn });
    await grpRow('now-doctor').waitFor();
    assert.match(await A.locator('.now-nurse h2').innerText(), /U SESTRY/i);
    const win = await A.evaluate(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); const n = r('.now-nurse'), d = r('.now-doctor'), qn = r('.q-nurse'), qd = r('.q-doctor');
      return { same: Math.abs(n.width - d.width) < 2, left: n.right <= d.left, lineL: Math.abs(n.left - qn.left) < 2, lineR: Math.abs(d.right - qd.right) < 2, above: Math.max(n.bottom, d.bottom) <= qn.top }; });
    assert.deepEqual(win, { same: true, left: true, lineL: true, lineR: true, above: true }, 'dve samostatné okná: ' + JSON.stringify(win));
    const tn2 = (await kiosk()).ticket.code;
    await row(A, 'tbl-waiting', tn2).getByRole('button', { name: /^Vyvolať/ }).click();
    if (await A.locator('#m-ok').count()) await A.click('#m-ok');
    await A.locator('#tbl-called .now-nurse tr[data-ticket]', { hasText: tn2 }).waitFor();
    await shot(A, '20-u-sestry-a-u-lekara');
    await grpRow('now-doctor').getByRole('button', { name: '→ K sestre na ukončenie' }).click();
    await toastWith(A, /k sestre na ukončenie/);
    await grpRow('now-nurse').locator('.stage-pill', { hasText: 'ukončenie' }).waitFor();
    assert.equal(await grpRow('now-doctor').count(), 0);
    await grpRow('now-nurse').getByRole('button', { name: '← Späť k lekárovi' }).click();
    await grpRow('now-doctor').waitFor();
    await grpRow('now-doctor').getByRole('button', { name: '→ K sestre na ukončenie' }).click();
    await grpRow('now-nurse').locator('.stage-pill', { hasText: 'ukončenie' }).waitFor();
    await shot(A, '21-ukoncenie-u-sestry');
    assert.equal(await A.evaluate(() => [...document.querySelectorAll('.now-pair > .card')].map((c) => c.scrollWidth - c.clientWidth).join('/')), '0/0', 'karta Práve v ambulancii nepretŕča');
    await grpRow('now-nurse').getByRole('button', { name: /Ukončený/ }).click();
    await row(A, 'tbl-finished', tn).waitFor();
    await row(A, 'tbl-called', tn2).getByRole('button', { name: /Ukončený bez lekára/ }).click();
    await A.locator('.reason-opt', { hasText: 'Bol u lekára – nevyvolali ho v systéme' }).click();
    await shot(A, '27-dovod-bez-lekara');
    await A.click('#m-ok');
    await row(A, 'tbl-finished', tn2).waitFor();
    // história: priebeh hovorí, kto vyvolal a kto kam poslal
    await A.click('.tab[data-view=history]');
    const hr = A.locator('#hist-detail tr', { hasText: tn }).first();
    await hr.getByText('Vyvolaný sestrou (Daniela Fetyková) – Ambulancia č. 1').waitFor();
    for (const txt of ['Pridaný sestrou', 'Registrácia (lístok)'].slice(0, 0).concat(['Poslaný k lekárovi sestrou', 'Vyvolaný lekárom (MUDr. Pavel Staško)', 'Poslaný k sestre lekárom', 'Vrátený od sestry späť k lekárovi', 'Ukončený sestrou (po lekárovi)']))
      assert.ok(await hr.getByText(txt).count(), 'v histórii chýba: ' + txt);
    await A.locator('#hist-detail tr', { hasText: tn2 }).first().getByText(/dôvod: Bol u lekára – nevyvolali ho v systéme/).waitFor();
    await shot(A, '22-historia-priebeh');
    await A.click('.tab[data-view=queue]');
    ok('dva kroky: sestra a lekár ráno, vyvolanie k sestre, „K lekárovi“, rad „Čakajú na lekára“, vyvolanie k lekárovi, „K sestre na ukončenie“ a „Ukončený“ u sestry');

    // 11d. 2026-11-23 (Pali): zmena ambulancie aj pacientovi u lekára – napr. musí ísť k inému lekárovi
    const tm = (await kiosk()).ticket.code;
    await row(A, 'tbl-waiting', tm).getByRole('button', { name: /^Vyvolať/ }).click();
    if (await A.locator('#m-ok').count()) await A.click('#m-ok');
    await row(A, 'tbl-called', tm).getByRole('button', { name: '→ Priamo k lekárovi' }).click();
    await row(A, 'tbl-called', tm).locator('.stage-pill', { hasText: 'u lekára' }).waitFor();
    await shot(A, '23-u-lekara-zmenit-ambulanciu');
    await row(A, 'tbl-called', tm).getByRole('button', { name: /Zmeniť ambulanciu/ }).click();
    await A.locator('.modal', { hasText: `Zmeniť ambulanciu – ${tm}` }).waitFor();
    const opt2 = await A.locator('#m-room option', { hasText: 'Ambulancia č. 2' }).getAttribute('value');
    await A.selectOption('#m-room', opt2);
    assert.equal(await A.inputValue('#m-stage'), 'doctor', 'predvolene čaká na lekára novej ambulancie');
    await shot(A, '24-zmenit-ambulanciu-okno');
    await A.click('#m-ok');
    await toastWith(A, /Ambulancia č. 2 – čaká na lekára/);
    await row(A, 'tbl-called', tm).waitFor({ state: 'detached' });   // pacient odišiel z ambulancie 1
    d = await display();
    assert.deepEqual(d.rooms.find((r) => r.name === 'Ambulancia č. 2').doctorQueue, [tm]);
    // oprava ukončeného pacienta: bol v inej ambulancii → zmení sa aj v zozname (a štatistikách)
    await row(A, 'tbl-finished', tn).getByRole('button', { name: /Ambulancia/ }).click();
    await A.selectOption('#m-room', opt2);
    assert.equal(await A.inputValue('#m-stage'), 'here');
    await A.click('#m-ok');
    await toastWith(A, /ambulancia opravená na Ambulancia č. 2/);
    const fixed = await A.evaluate(async (c) => (await (await fetch('/api/staff/state')).json()).tickets.find((x) => x.code === c), tn);
    assert.equal(fixed.roomName, 'Ambulancia č. 2'); assert.equal(fixed.status, 'done');
    ok('zmena ambulancie pacienta u lekára (do radu lekára inej ambulancie) aj oprava ukončeného');

    // 11e0. 2026-11-30 (Pali): pacientka ide pred zákrokom von počkať – „⏸ Odložiť“ (bez vracania k sestre, mimo štatistík)
    await A.click('.tab[data-view=queue]');
    const to1 = (await kiosk()).ticket.code, to2 = (await kiosk()).ticket.code;
    for (const c of [to1, to2]) {
      await row(A, 'tbl-waiting', c).getByRole('button', { name: /^Vyvolať/ }).click();
      if (await A.locator('#m-ok').count()) await A.click('#m-ok');
      await row(A, 'tbl-called', c).getByRole('button', { name: '→ K lekárovi' }).click();
      await row(A, 'tbl-doctor', c).waitFor();
    }
    await row(A, 'tbl-doctor', to1).getByRole('button', { name: 'Odložiť' }).click();
    await A.locator('.modal', { hasText: 'Odložený – čaká na zákrok' }).waitFor();
    assert.ok(await A.locator('input[name="m-off"][value="zakrok"]').isChecked(), 'predvolený dôvod je zákrok');
    await shot(A, '28-odlozit-dialog');
    await A.click('#m-ok');
    await toastWith(A, /odložený/);
    await row(A, 'tbl-doctor', to1).locator('.off-pill', { hasText: 'zákrok' }).waitFor();
    await row(A, 'tbl-doctor', to1).locator('.wait-pill.off').waitFor();
    const docCodes = await A.locator('#tbl-doctor tr[data-ticket] td.code').allInnerTexts();
    assert.ok(docCodes.indexOf(to1) > docCodes.indexOf(to2), 'odložená je v rade na konci: ' + docCodes.join(','));
    assert.deepEqual((await display()).rooms.find((r) => r.name === 'Ambulancia č. 1').doctorQueue.slice(-2), [to2, to1]);
    await shot(A, '28-odlozena-v-rade');
    // späť do štatistík a znova odložiť
    await row(A, 'tbl-doctor', to1).getByRole('button', { name: '▶ Do štatistík' }).click();
    await A.click('#m-ok');
    await row(A, 'tbl-doctor', to1).getByRole('button', { name: 'Odložiť' }).waitFor();
    await row(A, 'tbl-doctor', to1).getByRole('button', { name: 'Odložiť' }).click();
    await A.click('#m-ok');
    await row(A, 'tbl-doctor', to1).locator('.off-pill').waitFor();
    for (const c of [to2, to1]) {
      await row(A, 'tbl-doctor', c).getByRole('button', { name: /Vyvolať k lekárovi/ }).click();
      if (await A.locator('#m-ok').count()) await A.click('#m-ok');
      await row(A, 'tbl-called', c).getByRole('button', { name: /K sestre na ukončenie/ }).click();
      await row(A, 'tbl-called', c).getByRole('button', { name: /Ukončený/ }).click();
      await row(A, 'tbl-finished', c).waitFor();
    }
    await row(A, 'tbl-finished', to1).locator('.off-pill').waitFor();
    await row(A, 'tbl-finished', to2).getByRole('button', { name: /Mimo štatistík/ }).waitFor();
    ok('odložený pacient (čaká na zákrok): mimo štatistík, v rade na konci, dá sa vrátiť');

    // 11e. 2026-11-23 (Pali): priebežné štatistiky – dnešok sa obnovuje sám, bez klikania
    await A.click('.tab[data-view=stats]');
    await A.click('#stats-form [data-range="0"]');
    await A.locator('#live-now').waitFor();
    await A.locator('#live-stamp', { hasText: 'obnovuje sa automaticky' }).waitFor();
    const nurseWait = () => A.locator('#live-now .stats-kpi', { hasText: 'čaká na sestru' }).locator('b').innerText();
    const before = Number(await nurseWait());
    await kiosk();
    await A.waitForFunction((n) => { const k = [...document.querySelectorAll('#live-now .stats-kpi')].find((x) => x.textContent.includes('čaká na sestru')); return k && Number(k.querySelector('b').textContent) === n; }, before + 1, { timeout: 8000 });
    await shot(A, '25-statistiky-priebezne');
    // 2026-12-01 (Pali: „nič sa neprepína“): zvolené obdobie je zvýraznené a vypísané, nikdy pred ostrý štart 23. 11. 2026
    await A.locator('#stats-form [data-range="0"].btn-active').waitFor();
    await A.click('#stats-form [data-range="29"]');
    await A.locator('#stats-form [data-range="29"][aria-pressed=true]').waitFor();
    assert.ok(await A.inputValue('#st-from') >= '2026-11-23', '30 dní nezačína pred ostrým štartom');
    await A.locator('#stats-period', { hasText: 'Zobrazené obdobie' }).waitFor();
    assert.equal(await A.locator('#stats-form [data-range="0"].btn-active').count(), 0, 'Dnes už nie je zvýraznené');
    await A.locator('#live-now').waitFor();   // obdobie po dnešok je tiež priebežné
    // 2026-11-30 (Pali): stĺpce Vyradení a Bez termínu – Pacienti = s plán. časom + vyradení + bez termínu
    await A.locator('.stats-table th', { hasText: 'Vyradení' }).waitFor();
    { const sums = await A.evaluate(() => { const tb = [...document.querySelectorAll('#stats-out .stats-table')].pop(); const hs = [...tb.querySelectorAll('thead th')].map((x) => x.textContent.trim());
        const ix = (n) => hs.indexOf(n); return [...tb.querySelectorAll('tbody tr')].map((tr) => { const c = [...tr.children].map((x) => parseInt(x.textContent, 10));
          return c[ix('Pacienti')] === c[ix('S plán. časom')] + c[ix('Vyradení')] + c[ix('Bez termínu')] || hs.join('|') + ' :: ' + c.join(','); }); });
      if (!sums.every((x) => x === true)) console.log(sums);
      assert.ok(sums.length && sums.every((x) => x === true), 'súčty stĺpcov sedia v každom riadku'); }
    // 2026-11-27 (Pali): časy podľa výkonu – podklad na nové časovanie pacientov
    await A.click('[data-group=type]');
    await A.locator('.stats-table th', { hasText: 'Výkon (typ pacienta)' }).waitFor();
    await A.locator('.stats-table th', { hasText: 'Ø u sestry' }).waitFor();
    await A.locator('.stats-table th', { hasText: 'Ø u lekára' }).waitFor();
    await shot(A, '28-statistiky-vykony');
    // 2026-12-01 (Pali): kto je prihlásený (v „Práve teraz“) a odpracované dni personálu
    await A.locator('#live-now #prihlaseni').waitFor();
    // 2026-12-04 (Pali): spoločné kontá počítačov (tu admin) sa medzi ľuďmi neukazujú
    assert.equal(await A.locator('#live-now .online-person', { hasText: 'správca' }).count(), 0, 'konto správcu nie je osoba');
    await A.click('[data-group=days]');
    await A.locator('.stats-table th', { hasText: 'Odpracované dni' }).waitFor();
    await A.locator('#stats-out .stats-kpi', { hasText: 'dní, keď sa v ambulancii pracovalo' }).waitFor();
    await shot(A, '29-statistiky-odpracovane-dni');
    await A.click('[data-group=doctor]');
    await A.click('.tab[data-view=queue]');
    ok('štatistiky za dnešok sa obnovujú samy a ukazujú stav „Práve teraz“');

    // 11c. hromadné kontá nastavia heslo aj kontám lekárov, ktoré vznikli bez hesla
    await A.click('.tab[data-view=admin]');
    await A.click('#btn-bulk-users');
    await A.locator('.modal', { hasText: 'už existuje, dostane heslo' }).waitFor();
    await A.click('#m-ok');
    await A.locator('.modal', { hasText: 'Kontá sú založené' }).waitFor();
    await A.click('#m-cancel');
    const noPw = await A.evaluate(async () => (await (await fetch('/api/admin/users')).json()).users.filter((u) => u.noPassword).map((u) => u.username));
    assert.deepEqual(noPw, [], 'žiadne konto bez hesla');
    ok('hromadné kontá dajú heslo aj existujúcim kontám lekárov bez hesla');

    // 11d. služby s plánovaným časom a návrhy agentov (2026-11-30, Pali)
    await A.click('.tab[data-view=agents]');
    await A.locator('#tbl-services tr', { hasText: 'Vstupné vyšetrenie so záujmom o zákrok v ten istý deň' }).waitFor();
    assert.equal(await A.locator('#tbl-services tr', { hasText: 'v ten istý deň' }).locator('.sv-min').inputValue(), '45');
    assert.equal(await A.locator('#tbl-services tr', { hasText: 'VŠZP' }).count(), 0, 'poisťovne sa neopakujú');
    await A.click('#btn-agents-run');
    await toastWith(A, /Agenti vyhodnotili/);
    await A.locator('.agent-summary', { hasText: 'Vyhodnotené obdobie' }).waitFor();
    await A.fill('#ns-name', 'Skleroterapia'); await A.fill('#ns-min', '20'); await A.click('#f-service button[type=submit]');
    await toastWith(A, /Služba pridaná/);
    await A.locator('#tbl-services tr', { hasText: 'Skleroterapia' }).waitFor();
    await A.fill('#teams-url', 'https://zly.example.com/x'); await A.click('#f-teams button[type=submit]');
    await toastWith(A, /Teams Workflows/);
    await A.fill('#bot-key', 'zly-kluc'); await A.click('#f-teams-bot button[type=submit]');
    await toastWith(A, /sk-ant-/);
    // rozhodnutia z Teams → úlohy (2026-12-01)
    await A.locator('#sec-ulohy', { hasText: 'Zatiaľ žiadne rozhodnutia z Teams' }).waitFor();
    await A.locator('#sec-dozor', { hasText: 'Priebežný dozor prevádzky' }).waitFor();
    assert.equal(await A.locator('#dozor-on').isChecked(), true, 'dozor je predvolene zapnutý');
    // príčina dňa s meškaním (napr. vlaky)
    await A.locator('#dc-new .dc-note').fill('meškali vlaky'); await A.click('#btn-day-cause');
    await toastWith(A, /Príčina meškania .* zapísaná/);
    await A.locator('#tbl-days tr', { hasText: 'meškali vlaky' }).waitFor();
    await shot(A, 'sluzby-a-navrhy');
    ok('karta Služby a návrhy: základné služby s časmi, vyhodnotenie agentov, pridanie služby');

    // 11e. (2026-12-04, Pali) sestra si po prihlásení vyberie ambulanciu, ostatné možnosti zmiznú; na 2. poschodí prepína 3 a 4
    await A.evaluate(async () => {
      const post = (u, b) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      await post('/api/admin/rooms/second-screen', {});
      await post('/api/admin/users', { username: 'sestra3', password: 'Heslo-sestry-03' });
    });
    const ctxC = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'sk-SK' });
    const C = await ctxC.newPage();
    C.on('pageerror', (e) => errors.push(String(e)));
    await C.goto(URL_BASE + '/sestra/');
    await C.fill('#un', 'sestra3'); await C.fill('#pw', 'Heslo-sestry-03'); await C.click('#login-btn');
    await C.locator('.modal', { hasText: 'V ktorej ambulancii dnes pracujete?' }).waitFor();
    assert.deepEqual(await C.locator('.amb-opt').allInnerTexts(), ['Ambulancia č. 1', 'Ambulancia č. 2', 'Ambulancia č. 3 (USG)', 'Odberová miestnosť', 'Ambulancia č. 4']);
    await shot(C, '30-vyber-ambulancie');
    await C.locator('.amb-opt', { hasText: 'Ambulancia č. 4' }).click();
    await C.click('#m-ok');
    await C.locator('#room-name', { hasText: 'Ambulancia č. 4' }).waitFor();
    assert.deepEqual(await C.locator('#room option').allInnerTexts(), ['Ambulancia č. 3 (USG)', 'Ambulancia č. 4'], '2. poschodie: len 3 a 4');
    await C.selectOption('#room', { label: 'Ambulancia č. 3 (USG)' });
    await C.locator('#room-name', { hasText: 'Ambulancia č. 3 (USG)' }).waitFor();
    await C.reload();
    await C.locator('#room-name', { hasText: 'Ambulancia č. 3 (USG)' }).waitFor();
    assert.equal(await C.locator('.modal', { hasText: 'V ktorej ambulancii' }).count(), 0, 'po obnovení sa už nepýta');
    if (await C.locator('#m-doc').count()) await C.click('#m-cancel');
    // 2026-12-04 (Pali): Amb. 3 a 4 – dvaja lekári, jedna sestra: pacientov oboch vidí spolu, každý sa vyvolá do svojej ambulancie
    await A.evaluate(async () => {
      const rooms = (await (await fetch('/api/admin/rooms')).json()).rooms;
      const id = (n) => rooms.find((r) => r.name === n).id;
      const post = (b) => fetch('/api/staff/cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      await post({ cardNo: 'U1', plannedTime: '07:10', roomId: id('Ambulancia č. 3 (USG)') });
      await post({ cardNo: 'H1', plannedTime: '07:05', roomId: id('Ambulancia č. 4') });
    });
    await row(C, 'tbl-waiting', 'U1').waitFor();
    await row(C, 'tbl-waiting', 'H1').waitFor();
    await C.locator('#room-group').waitFor();
    await C.locator('.alert', { hasText: 'Ambulancia č. 4: nie je zadaný lekár' }).waitFor();
    await shot(C, '32-amb-3-a-4-spolu');
    await C.click('#btn-next');   // na rade je H1 (Amb. 4), hoci je vybraná Amb. 3
    await row(C, 'tbl-called', 'H1').getByText('Ambulancia č. 4').first().waitFor();
    await row(C, 'tbl-waiting', 'U1').getByRole('button', { name: /Vyvolať/ }).click();
    await row(C, 'tbl-called', 'U1').getByText('Ambulancia č. 3 (USG)').first().waitFor();
    if (await C.locator('#m-doc').count()) await C.click('#m-cancel');
    await C.click('#btn-logout'); await C.click('#m-ok');
    await C.locator('#pw').waitFor();
    await C.fill('#un', 'sestra3'); await C.fill('#pw', 'Heslo-sestry-03'); await C.click('#login-btn');
    await C.locator('.modal', { hasText: 'V ktorej ambulancii dnes pracujete?' }).waitFor();
    await C.locator('.amb-opt', { hasText: 'Ambulancia č. 1' }).click();
    await C.click('#m-ok');
    await C.locator('#room-name', { hasText: 'Ambulancia č. 1' }).waitFor();
    assert.equal(await C.locator('#room').count(), 0, 'Amb. 1: iné ambulancie v ponuke nie sú');
    await C.locator('#room-locked').waitFor();
    await shot(C, '31-ambulancia-uzamknuta');
    await ctxC.close();
    assert.ok(await A.locator('#room').count() === 0 || (await A.locator('#room option').count()) > 2, 'správca vidí všetky ambulancie');
    ok('sestra si po prihlásení vyberie ambulanciu, ostatné zmiznú; na Amb. 3 (USG) a 4 vidí oba rady a každý pacient sa vyvolá k svojmu lekárovi; odhlásenie výber zruší');

    // 12. ukončenie dňa s potvrdením
    await A.click('.tab[data-view=admin]');
    await A.click('#btn-close-day');
    await A.fill('#m-confirm', 'nie'); await A.click('#m-ok');
    await A.locator('#m-err', { hasText: 'UKONČIŤ' }).waitFor();
    await A.fill('#m-confirm', 'UKONČIŤ'); await A.click('#m-ok');
    await toastWith(A, /Deň bol ukončený/);   // (Nastavenia → Uzavrieť dnešné neukončené čísla)
    assert.equal((await display()).current, null);
    ok('ukončenie dňa vyžaduje napísanie UKONČIŤ; obrazovka sa vyčistí');

    // 13. odhlásenie
    await A.click('#btn-logout'); await A.click('#m-ok');
    await A.locator('#pw').waitFor();
    ok('odhlásenie');

    assert.deepEqual(errors, [], 'bez chýb JavaScriptu na stránke');
    ok('bez chýb JavaScriptu');
    console.log(`\n# pass ${step}\n# fail 0`);
  } catch (e) {
    console.error('not ok - ' + (e.stack || e));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    await stopServer();
    try { printerSrv && printerSrv.close(); } catch {}
  }
})();
