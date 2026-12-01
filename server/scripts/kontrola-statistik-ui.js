#!/usr/bin/env node
// 2026-12-01 (Pali): skúška tlačidiel obdobia v Sestra → Štatistiky na ostrom serveri (len čítanie, konto správcu).
// Vypisuje len, či sa obdobie prepne, a chyby stránky – žiadne údaje.
'use strict';
const { chromium } = require(process.env.PW_PATH || 'playwright');
const BASE = process.env.ADNA_URL;

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 }, locale: 'sk-SK', timezoneId: 'Europe/Bratislava' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 300)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300)); });
  const r = await ctx.request.post(BASE + '/api/auth/login', { data: { username: 'admin', password: process.env.HESLO, deviceLabel: 'Kontrola štatistík (GitHub)' } });
  if (!r.ok()) throw new Error('prihlásenie HTTP ' + r.status());
  await page.goto(BASE + '/sestra/');
  await page.locator('.tab[data-view=stats]').waitFor({ timeout: 20000 });
  for (let i = 0; i < 3; i++) { if (await page.locator('#m-cancel').count()) await page.click('#m-cancel').catch(() => {}); await page.waitForTimeout(500); }
  await page.click('.tab[data-view=stats]');
  await page.locator('#stats-out .stats-table, #stats-out .empty').first().waitFor({ timeout: 30000 });
  const state = async () => page.evaluate(() => ({ from: document.getElementById('st-from')?.value, to: document.getElementById('st-to')?.value,
    out: (document.getElementById('stats-out')?.innerText || '').length, loading: /Načítavajú/.test(document.getElementById('stats-out')?.innerText || '') }));
  console.log('úvod', JSON.stringify(await state()));
  for (const grp of ['doctor', 'days']) {
    await page.click(`[data-group=${grp}]`); await page.waitForTimeout(2500);
    for (const rg of ['0', '6', '29', 'month']) {
      const btn = page.locator(`#stats-form [data-range="${rg}"]`);
      const box = await btn.boundingBox();
      const top = box ? await page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return el ? el.tagName + '.' + el.className + (el.dataset.range ? '[' + el.dataset.range + ']' : '') : null; }, [box.x + box.width / 2, box.y + box.height / 2]) : null;
      await btn.click({ timeout: 5000 }).catch((e) => errors.push('klik ' + rg + ': ' + e.message.split('\n')[0]));
      await page.waitForTimeout(3000);
      console.log(grp, rg, 'navrchu:', top, JSON.stringify(await state()));
    }
    // ručné obdobie
    await page.fill('#st-from', '2026-11-24'); await page.fill('#st-to', '2026-11-28');
    await page.click('#stats-form button[type=submit]'); await page.waitForTimeout(3000);
    console.log(grp, 'zobraziť 24.–28. 11.', JSON.stringify(await state()));
  }
  // dotyk (tablet/mobil) – rovnaké tlačidlá ťuknutím
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true, isMobile: false, locale: 'sk-SK', timezoneId: 'Europe/Bratislava' });
  await ctx2.addCookies(await ctx.cookies());
  const p2 = await ctx2.newPage();
  p2.on('pageerror', (e) => errors.push('touch pageerror: ' + String(e).slice(0, 300)));
  await p2.goto(BASE + '/sestra/');
  await p2.locator('.tab[data-view=stats]').waitFor({ timeout: 20000 });
  for (let i = 0; i < 3; i++) { if (await p2.locator('#m-cancel').count()) await p2.click('#m-cancel').catch(() => {}); await p2.waitForTimeout(500); }
  await p2.tap('.tab[data-view=stats]');
  await p2.waitForTimeout(4000);
  await p2.tap('#stats-form [data-range="0"]').catch((e) => errors.push('tap: ' + e.message.split('\n')[0]));
  await p2.waitForTimeout(3000);
  console.log('ťuknutie Dnes', JSON.stringify(await p2.evaluate(() => ({ from: document.getElementById('st-from')?.value, to: document.getElementById('st-to')?.value }))));
  console.log('chyby stránky:', errors.length ? '\n  ' + errors.join('\n  ') : 'žiadne');
  await ctx.request.post(BASE + '/api/auth/logout', { data: {} }).catch(() => {});
  await browser.close();
})().catch((e) => { console.error('⚠ Skúška UI zlyhala:', e.message); process.exit(2); });
