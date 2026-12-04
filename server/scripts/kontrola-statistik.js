#!/usr/bin/env node
// 2026-12-01 (Pali): nezávislá kontrola štatistík – prepočíta čísla priamo z kópie databázy (vlastným, jednoduchším výpočtom)
// a porovná ich s tým, čo ukazuje server (/api/admin/stats, /api/staff/today-stats, /api/admin/work-days).
// Vypisuje LEN súhrnné čísla a anonymné označenia (Lekár 1, Sestra 2…) – repozitár je verejný, mená ani pacienti do logu nejdú.
// Použitie: ADNA_URL=https://… ADNA_COOKIE='adna_sid=…' node kontrola-statistik.js /cesta/adna.db
'use strict';
const { DatabaseSync } = require('node:sqlite');

const DB = process.argv[2];
const BASE = process.env.ADNA_URL;
const COOKIE = process.env.ADNA_COOKIE || '';
const START = '2026-11-23';
const db = new DatabaseSync(DB, { readOnly: true });
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

let problems = 0;
const bad = (m) => { problems++; console.log('✗ ' + m); };
const good = (m) => console.log('✓ ' + m);
const info = (m) => console.log('  ' + m);
const api = async (p) => { const r = await fetch(BASE + p, { headers: { Cookie: COOKIE } }); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return r.json(); };

// anonymné označenia osôb (v logu nie sú mená)
const anonMaps = { doctor: new Map(), nurse: new Map() };
const anon = (kind, name) => {
  if (!name || /nebol|nebola|nezadan|Neznáma|Spolu|__/.test(name) || /^Ambulancia/.test(name)) return name;
  if (kind === 'room' || kind === 'type') return name;
  const m = anonMaps[kind]; if (!m.has(name)) m.set(name, `${kind === 'doctor' ? 'Lekár' : 'Sestra'} ${m.size + 1}`); return m.get(name);
};

const days = [];
for (let d = START; d <= today; d = new Date(Date.parse(d + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10)) days.push(d);

// ---------- 1. nezávislý výpočet zo surových údajov ----------
const minutes = (a, b) => (Date.parse(a) - Date.parse(b)) / 60000;
function visits(from, to) {
  const tickets = db.prepare('SELECT * FROM tickets WHERE day BETWEEN ? AND ? ORDER BY id').all(from, to);
  const evAll = db.prepare('SELECT e.*, r.name AS room FROM ticket_events e LEFT JOIN rooms r ON r.id = e.room_id JOIN tickets t ON t.id = e.ticket_id WHERE t.day BETWEEN ? AND ? ORDER BY e.id').all(from, to);
  const ev = new Map();
  for (const e of evAll) { if (!ev.has(e.ticket_id)) ev.set(e.ticket_id, []); ev.get(e.ticket_id).push(e); }
  const out = [];
  for (const t of tickets) {
    if (!(t.call_count > 0)) continue;
    const es = ev.get(t.id) || [];
    const calls = es.filter((e) => (e.type === 'call' || e.type === 'recall') && e.stage !== 'final');
    if (!calls.length) { out.push({ t, noCall: true, es }); continue; }
    const two = es.some((e) => e.stage);
    const nurseCall = two ? es.find((e) => e.type === 'call' && e.stage === 'nurse')?.at || null : calls[0].at;
    const docCallEv = es.find((e) => e.type === 'call' && e.stage === 'doctor');
    const direct = es.find((e) => e.type === 'to_doctor' && e.note === 'priamo');
    const doctorStart = two ? [docCallEv?.at, direct?.at].filter(Boolean).sort()[0] || null : calls[0].at;
    const auto = es.find((e) => e.type === 'auto_done');
    let lastRoomEv = [...es].reverse().find((e) => e.room && ['call', 'recall', 'to_doctor', 'to_nurse', 'to_final', 'final_back'].includes(e.type));
    // 2026-12-04: „Bol u lekára – nevyvolali ho v systéme“ – pacient patrí ambulancii lekára z ukončenia
    const doneEv = [...es].reverse().find((e) => e.type === 'done');
    if (two && !doctorStart && !auto && t.status === 'done' && doneEv && String(doneEv.note || '').split(':')[0].trim() === 'zabudla' && doneEv.doctor && doneEv.room) lastRoomEv = doneEv;
    const docEv = [...es].reverse().find((e) => e.doctor && ((e.type === 'call' || e.type === 'recall') && (!e.stage || e.stage === 'doctor') || (e.type === 'to_doctor' && e.note === 'priamo')));
    const nurseEv = [...es].reverse().find((e) => e.nurse && ((e.type === 'call' || e.type === 'recall') && e.stage === 'nurse' || e.type === 'to_doctor'));
    const toDoctor = [...es].reverse().find((e) => e.type === 'to_doctor' || e.type === 'to_nurse');
    const sent = toDoctor && toDoctor.type === 'to_doctor' ? toDoctor.at : null;
    let final = null;
    for (const e of es) { if (e.type === 'to_final') final = e.at; else if (e.type === 'final_back' || (e.type === 'call' && e.stage === 'doctor')) final = null; }
    out.push({ t, es, two, nurseCall, doctorStart, direct: !!direct, auto: !!auto, autoStage: auto?.stage, room: lastRoomEv?.room || null,
      doctor: docEv?.doctor || null, nurse: nurseEv?.nurse || null, sent, final });
  }
  return out;
}
function summarize(vs) {
  const s = { patients: 0, done: 0, absent: 0, open: 0, statsOff: 0, planned: 0, noPlan: 0, waits: [], delays: [], onTime: 0, late15: 0, exams: [], forgot: 0, nurseOnly: 0, nurseT: [], docW: [], docT: [] };
  for (const v of vs) {
    if (v.noCall) continue;
    const t = v.t;
    s.patients++;
    if (t.status === 'done') s.done++; else if (t.status === 'absent') s.absent++; else s.open++;
    if (v.auto) s.forgot++;
    if (v.two && !v.doctorStart) s.nurseOnly++;
    if (t.stats_off) { s.statsOff++; continue; }
    if (t.planned_at) s.planned++; else s.noPlan++;
    const start = v.nurseCall || v.doctorStart;
    const w = minutes(start, t.created_at); if (w >= 0) s.waits.push(w);
    if (t.planned_at) { const d = (Date.parse(start) - Math.max(Date.parse(t.planned_at), Date.parse(t.created_at))) / 60000; s.delays.push(d); if (d <= 5) s.onTime++; if (d > 15) s.late15++; }
    if (t.status === 'done' && t.finished_at && !v.auto) { const x = minutes(t.finished_at, start); if (x >= 0 && x < 480) s.exams.push(x); }
    const fin = t.status === 'done' && !v.auto ? t.finished_at : null;
    const okm = (x) => x >= 0 && x < 480;
    if (v.two && v.nurseCall && (v.sent || fin)) { const x = minutes(v.sent || fin, v.nurseCall); if (okm(x)) s.nurseT.push(x); }
    if (v.two && v.doctorStart) {
      const w = v.direct ? 0 : v.sent ? minutes(v.doctorStart, v.sent) : null; if (w != null && okm(w)) s.docW.push(w);
      const end = v.final || fin; if (end) { const x = minutes(end, v.doctorStart); if (okm(x)) s.docT.push(x); }
    }
  }
  const avg = (a) => (a.length ? Math.round(a.reduce((p, c) => p + c, 0) / a.length) : null);
  return { patients: s.patients, done: s.done, absent: s.absent, open: s.open, statsOff: s.statsOff, planned: s.planned, noPlan: s.noPlan,
    avgWait: avg(s.waits), avgDelay: avg(s.delays.map((d) => Math.max(0, d))), onTime: s.onTime, late15: s.late15, avgExam: avg(s.exams), forgot: s.forgot, nurseOnly: s.nurseOnly,
    avgNurse: avg(s.nurseT), avgDoctorWait: avg(s.docW), avgDoctor: avg(s.docT) };
}

(async () => {
  console.log(`Kontrola štatistík ${START} – ${today} (dní: ${days.length})`);

  // ---------- 2. kvalita údajov ----------
  console.log('\n== Kvalita údajov ==');
  const old = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day < ?").get(START).n;
  old ? bad(`${old} pacientov spred ostrého štartu 23. 11. ešte v databáze`) : good('žiadne údaje spred 23. 11. 2026');
  const openPast = db.prepare("SELECT day, status, COUNT(*) AS n FROM tickets WHERE day < ? AND status IN ('waiting','called') GROUP BY day, status").all(today);
  openPast.length ? bad('neuzavretí pacienti zo starších dní: ' + openPast.map((r) => `${r.day} ${r.status} ${r.n}×`).join(', ')) : good('staršie dni sú uzavreté');
  const all = visits(START, today);
  const noCall = all.filter((v) => v.noCall);
  noCall.length ? bad(`${noCall.length} pacientov má call_count > 0, ale žiadne vyvolanie v histórii (${noCall.map((v) => v.t.day + ' ' + v.t.code).join(', ')})`) : good('každý vyvolaný pacient má vyvolanie v histórii');
  const doneNoFin = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day >= ? AND status = 'done' AND finished_at IS NULL").get(START).n;
  doneNoFin ? bad(`${doneNoFin} ukončených bez času ukončenia`) : good('každý ukončený má čas ukončenia');
  const planOther = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day >= ? AND planned_at IS NOT NULL AND substr(planned_at,1,10) NOT BETWEEN date(day,'-1 day') AND day").get(START).n;
  planOther ? bad(`${planOther} pacientov má termín v inom dni`) : good('termíny sú v deň návštevy');
  const vs = all.filter((v) => !v.noCall);
  const noDoc = vs.filter((v) => v.doctorStart && !v.doctor);
  const noNurse = vs.filter((v) => v.two && v.nurseCall && !v.nurse);
  info(`lekár nezadaný pri vyvolaní: ${noDoc.length} (dni: ${[...new Set(noDoc.map((v) => v.t.day))].join(', ') || '–'})`);
  info(`sestra nezadaná: ${noNurse.length} (dni: ${[...new Set(noNurse.map((v) => v.t.day))].join(', ') || '–'})`);
  const neg = vs.filter((v) => !v.t.stats_off && (v.nurseCall || v.doctorStart) && minutes(v.nurseCall || v.doctorStart, v.t.created_at) < 0);
  info(`vstup pred príchodom (záporné čakanie, vynechané): ${neg.length}`);
  const longV = vs.filter((v) => v.t.status === 'done' && v.t.finished_at && !v.auto && minutes(v.t.finished_at, v.nurseCall || v.doctorStart) >= 480);
  info(`návštevy dlhšie ako 8 h (vynechané z časov): ${longV.length}`);
  const sentBack = vs.filter((v) => v.es.some((e) => e.type === 'to_nurse'));
  info(`vrátení od lekára k sestre (to_nurse): ${sentBack.length}; odložení (mimo štatistík): ${vs.filter((v) => v.t.stats_off).length}; automaticky ukončení: ${vs.filter((v) => v.auto).length}`);
  const roomChg = vs.filter((v) => new Set(v.es.filter((e) => e.room_id != null).map((e) => e.room_id)).size > 1);
  info(`zmena ambulancie počas návštevy: ${roomChg.length}`);
  const typeless = vs.filter((v) => !v.t.patient_type).length;
  info(`bez typu pacienta (výkonu): ${typeless} z ${vs.length}`);

  if (!BASE) { console.log('\n(ADNA_URL nie je zadané – porovnanie so serverom sa preskočí)'); return finish(); }

  // ---------- 3. server vs. nezávislý výpočet ----------
  console.log('\n== Server vs. nezávislý výpočet (ambulancie spolu a každá ambulancia) ==');
  const cmp = (label, srv, mine, keys) => {
    const diff = keys.filter((k) => !(srv[k] === mine[k] || (srv[k] == null && mine[k] == null) || (typeof srv[k] === 'number' && typeof mine[k] === 'number' && Math.abs(srv[k] - mine[k]) <= 1)));
    if (diff.length) bad(`${label}: ` + diff.map((k) => `${k} server ${srv[k]} / prepočet ${mine[k]}`).join('; '));
    return !diff.length;
  };
  const KEYS = ['patients', 'done', 'absent', 'open', 'statsOff', 'planned', 'avgWait', 'avgDelay', 'onTime', 'late15', 'avgExam', 'forgot', 'avgNurse', 'avgDoctorWait', 'avgDoctor'];
  const ranges = [...days.map((d) => [d, d]), [START, today]];
  const roomBy = new Map();
  let okDays = 0;
  for (const [f, t] of ranges) {
    const r = await api(`/api/admin/stats?from=${f}&to=${t}&groupBy=room`);
    roomBy.set(f + '|' + t, r);
    const mine = summarize(visits(f, t));
    const srv = { ...r.total, noPlan: r.total.patients - r.total.statsOff - r.total.planned };
    let okAll = cmp(f === t ? f : `${f}–${t}`, srv, mine, KEYS);
    const byRoom = new Map();
    for (const v of visits(f, t)) { if (v.noCall) continue; const k = v.room || 'Neznáma ambulancia'; if (!byRoom.has(k)) byRoom.set(k, []); byRoom.get(k).push(v); }
    for (const d of r.doctors) okAll = cmp(`${f === t ? f : `${f}–${t}`} ${d.doctor}`, { ...d, noPlan: 0 }, summarize(byRoom.get(d.doctor) || []), KEYS) && okAll;
    if (okAll) okDays++;
    if (srv.noPlan < 0) bad(`${f}–${t}: záporné „Bez termínu“`);
  }
  okDays === ranges.length ? good(`všetky dni aj celé obdobie sedia (${ranges.length} porovnaní: počty, čakanie, meškanie, načas, u sestry, čakanie na lekára, u lekára, celá návšteva, zabudnuté)`) : info(`sedí ${okDays} z ${ranges.length}`);

  // ---------- 4. súlad medzi pohľadmi ----------
  console.log('\n== Súlad medzi pohľadmi ==');
  const sum = (xs, k) => xs.reduce((a, x) => a + (x[k] || 0), 0);
  let incons = 0;
  for (const [f, t] of ranges) {
    const L = f === t ? f : `${f}–${t}`;
    const room = roomBy.get(f + '|' + t);
    const [doc, nur, typ] = await Promise.all(['doctor', 'nurse', 'type'].map((g) => api(`/api/admin/stats?from=${f}&to=${t}&groupBy=${g}`)));
    const chk = (cond, m) => { if (!cond) { incons++; bad(`${L}: ${m}`); } };
    for (const [n, r] of [['ambulancie', room], ['lekári', doc], ['sestry', nur], ['výkony', typ]]) {
      for (const k of ['patients', 'done', 'absent', 'open', 'statsOff', 'planned', 'forgot']) if (n !== 'lekári' && n !== 'sestry' || k !== 'forgot') chk(sum(r.doctors, k) === r.total[k], `${n}: súčet riadkov ${k} ${sum(r.doctors, k)} ≠ spolu ${r.total[k]}`);
    }
    chk(typ.total.patients === room.total.patients, `výkony ${typ.total.patients} ≠ ambulancie ${room.total.patients}`);
    chk(doc.total.patients + doc.nurseOnly === room.total.patients, `lekári ${doc.total.patients} + len u sestry ${doc.nurseOnly} ≠ ambulancie ${room.total.patients}`);
    chk(sum(doc.nurseOnlyReasons || [], 'count') === doc.nurseOnly, `dôvody „len u sestry“ ${sum(doc.nurseOnlyReasons || [], 'count')} ≠ ${doc.nurseOnly}`);
    chk(doc.total.forgot + nur.total.forgot === room.total.forgot, `zabudnuté: lekári ${doc.total.forgot} + sestry ${nur.total.forgot} ≠ ambulancie ${room.total.forgot}`);
    chk(nur.total.patients <= room.total.patients, `sestry ${nur.total.patients} > ambulancie ${room.total.patients}`);
    if (f === t && f === today) {
      const td = await api('/api/staff/today-stats');
      for (const k of ['patients', 'done', 'absent', 'avgWait', 'avgDelay', 'avgExam']) chk(td.total[k] === room.total[k], `Dnes (sestra) ${k} ${td.total[k]} ≠ Štatistiky ${room.total[k]}`);
    }
    if (f !== t) {
      // súčty po dňoch = celé obdobie
      let pd = 0, dd = 0; for (const d of days) { const r = roomBy.get(d + '|' + d); pd += r.total.patients; dd += r.total.done; }
      chk(pd === room.total.patients && dd === room.total.done, `súčet dní ${pd}/${dd} ≠ obdobie ${room.total.patients}/${room.total.done}`);
      info(`obdobie: ${room.total.patients} pacientov (ukončení ${room.total.done}, neprítomní ${room.total.absent}, otvorení ${room.total.open}), s termínom ${room.total.planned}, vyradení ${room.total.statsOff}, len u sestry ${doc.nurseOnly}`);
      info('lekári: ' + doc.doctors.map((d) => `${anon('doctor', d.doctor)} ${d.patients}`).join(', '));
      info('sestry: ' + nur.doctors.map((d) => `${anon('nurse', d.doctor)} ${d.patients}`).join(', '));
      info('ambulancie: ' + room.doctors.map((d) => `${d.doctor} ${d.patients}`).join(', '));
    }
  }
  if (!incons) good('Ambulancie = Výkony = Lekári + len u sestry; súčty riadkov = Spolu; dni = obdobie; Dnes = Štatistiky');

  // ---------- 5. odpracované dni ----------
  console.log('\n== Odpracované dni ==');
  const wd = await api(`/api/admin/work-days?from=2026-11-01&to=${today}`);
  wd.from === START ? good('odpracované dni sa počítajú od 23. 11.') : bad(`odpracované dni od ${wd.from}`);
  const ticketDays = db.prepare("SELECT COUNT(DISTINCT t.day) AS n FROM tickets t WHERE t.day >= ? AND t.call_count > 0").get(START).n;
  info(`dní s pracujúcou ambulanciou: ${wd.openDays}, dní s vyvolanými pacientmi: ${ticketDays}`);
  if (wd.openDays < ticketDays) bad('menej odpracovaných dní ako dní s pacientmi');
  for (const p of wd.people) if (p.patientDays > p.days) bad(`${anon(p.kind === 'doctor' ? 'doctor' : 'nurse', p.name)}: dni s pacientmi > odpracované dni`);
  info('osoby: ' + wd.people.map((p) => `${p.kind === 'staff' ? 'personál' : anon(p.kind, p.name)} ${p.days} d (s pac. ${p.patientDays})`).join(', '));
  finish();
})().catch((e) => { console.error('⚠ Kontrola zlyhala:', e.message); process.exit(2); });

function finish() {
  console.log(problems ? `\n⚠ Nájdené nezhody: ${problems}` : '\n✓ Bez nezhôd');
}
