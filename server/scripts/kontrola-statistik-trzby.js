#!/usr/bin/env node
// 2026-12-04 (Pali): diagnostika tržieb – prečo Prehľad pri dni ukazuje „deň ešte beží“, hoci uzávierky spravili.
// Vypisuje za posledné dni: ambulancia, day_closed, smeny (čas, či sa suma zhoduje s predchádzajúcou smenou),
// záznamy revenue_log (čas, akcia) a stav ukončenia príjmu/dňa. Žiadne sumy ani mená – repozitár je verejný.
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const hm = (iso) => iso ? new Date(iso).toLocaleString('sk-SK', { timeZone: 'Europe/Bratislava', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-';
const acc = (u) => !u ? '-' : /^(sestra\d*|admin|personal|amb\w*)$/i.test(u) ? u : 'osobné konto';
const days = db.prepare("SELECT DISTINCT day FROM revenues WHERE day >= '2026-12-02' ORDER BY day").all().map((r) => r.day);
for (const day of days) {
  console.log(`\n=== ${day}`);
  for (const r of db.prepare('SELECT * FROM revenues WHERE day = ? ORDER BY room_id').all(day)) {
    console.log(`  amb ${r.room_id} (${r.room_name}) · day_closed=${r.day_closed} · vytvorené ${hm(r.created_at)} (${acc(r.created_by)}) · zmenené ${hm(r.updated_at)} (${acc(r.updated_by)})`);
    let prev = null;
    for (const s of db.prepare('SELECT * FROM revenue_shifts WHERE day = ? AND room_id = ? ORDER BY shift_no').all(day, r.room_id)) {
      const same = prev && prev.total === s.total && prev.card === s.card && prev.cash === s.cash && prev.qr === s.qr;
      const sec = prev ? Math.round((Date.parse(s.created_at) - Date.parse(prev.created_at)) / 1000) : null;
      console.log(`    smena ${s.shift_no} · ${hm(s.created_at)} (${acc(s.created_by)}) · zmenená ${hm(s.updated_at)}${prev ? ` · rovnaké sumy ako predošlá: ${same ? 'ÁNO' : 'nie'} · ${sec} s po predošlej` : ''}${s.total === 0 ? ' · nulová' : ''}`);
      prev = s;
    }
    for (const l of db.prepare('SELECT at, who, action FROM revenue_log WHERE day = ? AND room_id = ? ORDER BY at').all(day, r.room_id))
      console.log(`    log ${hm(l.at)} · ${acc(l.who)} · ${l.action}`);
  }
}
console.log('\nNastavenia ukončenia (intake/dayEnd):');
for (const s of db.prepare("SELECT key, value FROM settings WHERE key LIKE '%intake%' OR key LIKE '%dayEnd%' OR key LIKE '%day_end%' OR key LIKE '%dayend%'").all())
  console.log(`  ${s.key} = ${String(s.value).slice(0, 300)}`);
