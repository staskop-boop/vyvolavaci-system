#!/usr/bin/env node
// 2026-12-04 (Pali): diagnostika jedného dňa – prečo lekár v štatistike „Lekári dnes“ nemá pacientov.
// Vypisuje priebeh vyvolaných pacientov dňa: ambulancia, typ, stav, udalosti (typ, krok, ambulancia, lekár/sestra – len skratky).
// Žiadne identifikátory pacientov ani voľné texty – repozitár je verejný.
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const day = process.env.DEN || new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const maps = { d: new Map(), n: new Map() };
const lab = (k, name) => {
  if (!name) return '-';
  const m = maps[k];
  if (!m.has(name)) {
    const base = k === 'd' ? 'Lekár' : 'Sestra';
    const tag = k === 'd' && /K[úu]del/i.test(name) ? 'K' : k === 'd' && /Czet/i.test(name) ? 'C' : String(m.size + 1);
    m.set(name, `${base} ${tag}`);
  }
  return m.get(name);
};
const hm = (iso) => iso ? new Date(iso).toLocaleTimeString('sk-SK', { timeZone: 'Europe/Bratislava', hour: '2-digit', minute: '2-digit' }) : '-';
const rooms = new Map(db.prepare('SELECT id, name FROM rooms').all().map((r) => [r.id, r.name]));
console.log(`Deň ${day}`);
console.log('Ambulancie:', [...rooms].map(([i, n]) => `${i}=${n}`).join(', '));
console.log('\nPersonál dňa (staff_days):');
for (const s of db.prepare('SELECT * FROM staff_days WHERE day = ? ORDER BY first_at').all(day))
  console.log(`  ${s.kind === 'doctor' ? lab('d', s.name) : s.kind === 'nurse' ? lab('n', s.name) : s.kind} · ${s.src} · amb ${s.room_id ?? '-'} · od ${hm(s.first_at)}`);
console.log('\nKontá lekárov/sestier (users):');
for (const u of db.prepare('SELECT id, role, active, room_id, doctor_name, nurse_name FROM users').all())
  if (u.doctor_name || u.nurse_name) console.log(`  user ${u.id} · ${u.doctor_name ? lab('d', u.doctor_name) : lab('n', u.nurse_name)} · amb ${u.room_id ?? '-'} · aktívne ${u.active}`);
console.log('\nPacienti dňa:');
const evs = db.prepare('SELECT * FROM ticket_events WHERE ticket_id = ? ORDER BY id');
for (const t of db.prepare('SELECT * FROM tickets WHERE day = ? ORDER BY id').all(day)) {
  console.log(`#${t.seq} · amb ${t.room_id ?? '-'} (domov ${t.home_room_id ?? '-'}) · typ ${t.patient_type || '-'} · stav ${t.status} · krok ${t.stage} · vyvolaný ${t.call_count}× · príchod ${hm(t.created_at)} · termín ${hm(t.planned_at)}${t.stats_off ? ' · MIMO ŠTATISTÍK' : ''}`);
  for (const e of evs.all(t.id)) {
    let note = e.note || '';
    if (/^ine:/.test(note)) note = 'ine:' + (/hemoroid/i.test(note) ? '(hemoroidová amb.)' : '(text)');
    else if (note.length > 30) note = '(text)';
    console.log(`    ${hm(e.at)} ${e.type}${e.stage ? '/' + e.stage : ''} · amb ${e.room_id ?? '-'} · ${lab('d', e.doctor)} · ${lab('n', e.nurse)} · user ${e.user_id ?? '-'}${note ? ' · ' + note : ''}`);
  }
}
