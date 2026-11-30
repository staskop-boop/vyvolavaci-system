'use strict';
// 2026-11-30 (Pali): služby s plánovaným časom celého priechodu a agenti, ktorí navrhujú optimalizáciu časov.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
h.freshDataDir();
const clock = require('../src/clock');
const agenti = require('../src/agenti');

let s, admin;
before(async () => { s = await h.start({ kioskRateLimit: 100000 }); admin = await h.setupAndLogin(s); });
after(() => s.close());

const iso = (base, min) => new Date(Date.parse(base) + min * 60000).toISOString();
let seq = 1000;
/** Vloží ukončenú dvojkrokovú návštevu: termín, vstup k sestre, k lekárovi, lekár, na ukončenie, ukončený (minúty od t0). */
function visit(day, type, t0, { planned = 0, nurse = 0, toDoc = 10, doc = 15, fin = 30, done = 35 } = {}) {
  const db = s.store.db;
  const room = s.store.listRooms()[0].id;
  const n = ++seq;
  const id = Number(db.prepare(`INSERT INTO tickets (day, seq, code, status, created_at, called_at, call_count, room_id, finished_at, planned_at, patient_type, stage, print_status)
    VALUES (?, ?, ?, 'done', ?, ?, 2, ?, ?, ?, ?, 'final', 'ok')`).run(day, n, 'T' + n, iso(t0, -20), iso(t0, doc), room, iso(t0, done), iso(t0, planned), type).lastInsertRowid);
  const ev = db.prepare('INSERT INTO ticket_events (ticket_id, type, at, room_id, stage, doctor, nurse) VALUES (?, ?, ?, ?, ?, ?, ?)');
  ev.run(id, 'call', iso(t0, nurse), room, 'nurse', null, 'Sestra A');
  ev.run(id, 'to_doctor', iso(t0, toDoc), room, 'nurse', null, 'Sestra A');
  ev.run(id, 'call', iso(t0, doc), room, 'doctor', 'MUDr. A', null);
  ev.run(id, 'to_final', iso(t0, fin), room, 'doctor', 'MUDr. A', null);
  ev.run(id, 'done', iso(t0, done), room, 'final', null, null);
  return id;
}

test('služby: základné služby s plánovaným časom sú v ponuke, poisťovne sa neopakujú', async () => {
  const r = await admin.get('/api/admin/services');
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.data.services.map((x) => [x.name, x]));
  assert.equal(by['Vstupné vyšetrenie'].plannedMin, 30);
  assert.equal(by['Vstupné vyšetrenie so záujmom o zákrok'].plannedMin, 30);
  assert.equal(by['Vstupné vyšetrenie so záujmom o zákrok v ten istý deň'].plannedMin, 45);
  assert.equal(by['Vstupné vyšetrenie pred vyhotovením AVF (dialyzačného prístupu)'].plannedMin, 30);
  assert.ok(by['Kontrola varixy'], 'doterajšie typy pacienta ostávajú');
  assert.equal(by['Kontrola varixy'].plannedMin, null);
  assert.ok(!r.data.services.some((x) => /VŠZP|Dôvera|UNION|Samoplatca/i.test(x.name)));
  const st = (await admin.get('/api/staff/state')).data;
  assert.ok(st.patientTypes.includes('Vstupné vyšetrenie so záujmom o zákrok v ten istý deň'));
  assert.ok(!st.patientTypes.includes('Vstup'), '„Vstup“ = Vstupné vyšetrenie – skryté z ponuky');
  assert.equal(by['Vstup'].active, false);
  assert.equal(by['AVF'].plannedMin, 30, 'AVF = kontrola AVF, 30 min');
});

test('štatistiky: staré „Vstup“ sa počíta spolu so „Vstupné vyšetrenie“', async () => {
  const day = clock.today();
  const t0 = new Date(Date.now() - 7 * 3600_000).toISOString();
  visit(day, 'Vstup', t0); visit(day, 'Vstupné vyšetrenie', iso(t0, 40));
  const r = await admin.get(`/api/admin/stats?from=${day}&to=${day}&groupBy=type`);
  assert.ok(!r.data.doctors.some((x) => x.doctor === 'Vstup'));
  assert.equal(r.data.doctors.find((x) => x.doctor === 'Vstupné vyšetrenie').examCount, 2);
});

test('služby: sestra vyberie novú službu, správca mení čas, skrytá služba nie je v ponuke', async () => {
  const st = (await admin.get('/api/staff/state')).data;
  const r = await admin.post('/api/staff/cards', { cardNo: '77', roomId: st.rooms[0].id, patientType: 'Vstupné vyšetrenie' });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.data));
  const bad = await admin.post('/api/staff/cards', { cardNo: '78', roomId: st.rooms[0].id, patientType: 'Vymyslená služba' });
  assert.equal(bad.status, 400);

  const nova = await admin.post('/api/admin/services', { name: 'Skleroterapia', plannedMin: 20 });
  assert.equal(nova.status, 201);
  assert.equal((await admin.post('/api/admin/services', { name: 'Skleroterapia' })).status, 400, 'duplicitný názov');
  assert.equal((await admin.put(`/api/admin/services/${nova.data.service.id}`, { plannedMin: 3 })).status, 400, 'príliš krátky čas');
  const up = await admin.put(`/api/admin/services/${nova.data.service.id}`, { plannedMin: 25, active: false });
  assert.equal(up.status, 200); assert.equal(up.data.service.plannedMin, 25); assert.equal(up.data.service.active, false);
  const st2 = (await admin.get('/api/staff/state')).data;
  assert.ok(!st2.patientTypes.includes('Skleroterapia'));
});

test('štatistiky výkonov: plánovaný čas a koľko návštev ho prekročilo', async () => {
  const day = clock.today();
  const t0 = new Date(Date.now() - 6 * 3600_000).toISOString();
  visit(day, 'Vstupné vyšetrenie so záujmom o zákrok', t0, { done: 40 });
  visit(day, 'Vstupné vyšetrenie so záujmom o zákrok', iso(t0, 50), { done: 20, fin: 18 });
  const r = await admin.get(`/api/admin/stats?from=${day}&to=${day}&groupBy=type`);
  const d = r.data.doctors.find((x) => x.doctor === 'Vstupné vyšetrenie so záujmom o zákrok');
  assert.equal(d.plannedMin, 30); assert.equal(d.examCount, 2); assert.equal(d.overPlan, 1);
});

test('agenti: hlavný agent navrhne predĺženie služby, správca návrh použije', async () => {
  const day = clock.today();
  const svc = 'Vstupné vyšetrenie so záujmom o zákrok v ten istý deň';   // plán 45 min
  const t0 = new Date(Date.now() - 12 * 3600_000).toISOString();
  // 10 návštev po 60 min, polovica času čakanie na lekára
  for (let i = 0; i < 10; i++) visit(day, svc, iso(t0, i * 5), { toDoc: 10, doc: 40, fin: 55, done: 60 });
  const r = await admin.post('/api/admin/agents/run');
  assert.equal(r.status, 200);
  const rep = r.data.report;
  assert.match(rep.summary, /Navrhujem zmeniť plánovaný čas/);
  const f = rep.findings.find((x) => x.action && x.service === svc);
  assert.ok(f, 'návrh pre službu');
  assert.equal(f.action.from, 45); assert.equal(f.action.to, 60); assert.equal(f.status, 'novy');
  assert.equal(rep.findings[0].level, 'navrh', 'návrhy sú prvé');
  assert.ok(rep.findings.some((x) => x.agent === 'priebeh' && x.service === svc && /čakanie na lekára/.test(x.title)), 'agent priebehu nájde čakanie na lekára');

  const a = await admin.post(`/api/admin/agents/reports/${rep.id}/findings/${f.id}`, { action: 'apply' });
  assert.equal(a.status, 200);
  assert.equal(a.data.report.findings.find((x) => x.id === f.id).status, 'pouzity');
  const sv = (await admin.get('/api/admin/services')).data.services.find((x) => x.name === svc);
  assert.equal(sv.plannedMin, 60); assert.ok(sv.plannedChangedAt);
  assert.equal((await admin.post(`/api/admin/agents/reports/${rep.id}/findings/${f.id}`, { action: 'dismiss' })).status, 409, 'rozhoduje sa len raz');

  const p = await admin.get('/api/admin/agents');
  assert.equal(p.data.latest.id, rep.id);
  assert.equal(p.data.agents[0].id, 'hlavny');
  assert.ok(p.data.agents.length >= 4, 'hlavný agent a pomocní agenti');

  // po zmene plánu ďalšie vyhodnotenie už zmenu nenavrhuje
  const r2 = (await admin.post('/api/admin/agents/run')).data.report;
  assert.ok(!r2.findings.some((x) => x.action && x.service === svc));
  assert.ok(r2.findings.some((x) => x.level === 'ok' && x.service === svc));
});

test('agenti: deň s výrazným meškaním – rozlíši neskorý príchod pacientov od čakania u nás, správca zapíše príčinu', async () => {
  const den = (n) => new Date(Date.parse(clock.today() + 'T12:00:00Z') - n * 86400000).toISOString().slice(0, 10);
  const vlaky = den(3), u_nas = den(4);
  for (let i = 0; i < 6; i++) {
    // termín o 40 min skôr ako vstup k sestre, pacient prišiel 20 min po termíne (vlak)
    visit(vlaky, 'Vstupné vyšetrenie', iso(clock.localToIso(vlaky, '09:00'), i * 20), { planned: -40 });
    // pacient prišiel pred termínom, k sestre išiel 35 min po termíne
    visit(u_nas, 'Vstupné vyšetrenie', iso(clock.localToIso(u_nas, '09:00'), i * 20), { nurse: 35, toDoc: 45, doc: 50, fin: 60, done: 65 });
  }
  const rep = (await admin.post('/api/admin/agents/run')).data.report;
  const fV = rep.findings.find((f) => f.agent === 'dni' && f.day === vlaky);
  const fN = rep.findings.find((f) => f.agent === 'dni' && f.day === u_nas);
  assert.ok(fV && fN, 'oba dni sú označené');
  assert.equal(fV.action.guess, 'vonkajsia'); assert.match(fV.title, /vonkajšia príčina/);
  assert.equal(fN.action.guess, 'nasa'); assert.match(fN.title, /na strane ambulancie/);
  assert.equal(fV.status, null, 'príčina sa nerieši ako návrh na zmenu času');

  assert.equal((await admin.put('/api/admin/agents/days/2099-01-01', { cause: 'vonkajsia' })).status, 400, 'budúci deň nie');
  assert.equal((await admin.put(`/api/admin/agents/days/${vlaky}`, { cause: 'mimozemstania' })).status, 400);
  const ok = await admin.put(`/api/admin/agents/days/${vlaky}`, { cause: 'vonkajsia', note: 'meškali vlaky' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.pricinyDni[0].day, vlaky);
  const rep2 = (await admin.post('/api/admin/agents/run')).data.report;
  const fV2 = rep2.findings.find((f) => f.agent === 'dni' && f.day === vlaky);
  assert.equal(fV2.level, 'info'); assert.match(fV2.text, /meškali vlaky/); assert.ok(!fV2.action);
  const p = (await admin.get('/api/admin/agents')).data;
  assert.equal(p.pricinyDni.find((x) => x.day === vlaky).cause, 'vonkajsia');
  assert.ok(p.agents.some((x) => x.id === 'dni'));
  const k = require('../src/teams-bot').kontext(s.store);
  assert.ok(k.dniSMeskanimAPricinou.some((x) => x.den === vlaky && /vlaky/.test(x.poznamka)), 'agent v Teams o príčine vie');
  assert.equal((await admin.put(`/api/admin/agents/days/${u_nas}`, { cause: 'nasa' })).status, 200);
  assert.equal((await admin.put(`/api/admin/agents/days/${u_nas}`, { cause: '' })).status, 200);
  assert.ok(!(await admin.get('/api/admin/agents')).data.pricinyDni.some((x) => x.day === u_nas), 'zmazanie príčiny');
  assert.equal((await h.client(s.base).put(`/api/admin/agents/days/${vlaky}`, { cause: 'ine' })).status, 401);
});

test('agenti: automatické vyhodnotenie raz týždenne – v piatok po 18:00', () => {
  const pon = agenti.pondelok(clock.today());
  const den = (n) => new Date(Date.parse(pon + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const piatok = den(4);
  assert.equal(agenti.mozno(s.store, clock.localToIso(den(2), '19:00')), null, 'v stredu nie');
  assert.equal(agenti.mozno(s.store, clock.localToIso(piatok, '09:00')), null, 'v piatok ráno nie');
  const r = agenti.mozno(s.store, clock.localToIso(piatok, '19:00'));
  assert.ok(r && r.trigger === 'auto');
  assert.equal(agenti.mozno(s.store, clock.localToIso(piatok, '20:00')), null, 'raz za týždeň');
  assert.equal(agenti.mozno(s.store, clock.localToIso(den(6), '10:00')), null, 'ani v nedeľu znova');
});

test('agenti: len správca', async () => {
  const anon = h.client(s.base);
  assert.equal((await anon.get('/api/admin/agents')).status, 401);
  assert.equal((await anon.post('/api/admin/agents/run')).status, 401);
});
