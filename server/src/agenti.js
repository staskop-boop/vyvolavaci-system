'use strict';
/**
 * 2026-11-30 (Pali): agenti, ktorí pravidelne prehodnocujú plánované dĺžky služieb a navrhujú optimalizáciu procesov a časov.
 *
 * Hlavný agent (koordinátor) spustí pomocných agentov, ich zistenia zoradí podľa dôležitosti, napíše zhrnutie
 * a uloží vyhodnotenie (tabuľka agent_reports). Správca ho vidí v Sestre na karte „Služby a návrhy“ a návrh
 * na zmenu dĺžky služby môže jedným tlačidlom použiť alebo odmietnuť – agent sám nič nemení.
 *
 * Všetko beží priamo na serveri ambulancie z anonymných časov (bez identifikátorov pacientov) – žiadne údaje neodchádzajú von.
 */
const clock = require('./clock');
const log = require('./log');

const STATS_OD = '2026-11-23';   // ostrý štart štatistík (Pali)
const OKNO_DNI = 60;              // vyhodnocuje sa posledných 60 dní
const MIN_N = 8;                  // najmenej toľko ukončených návštev, aby agent navrhol zmenu dĺžky služby
const MIN_ZMENA = 5;              // návrh len vtedy, keď sa líši aspoň o 5 minút
const AUTO_HODINA = 18;           // týždenné automatické vyhodnotenie v piatok po 18:00 (Pali, 30. 11. 2026: „raz týždenne úplne stačí“)
const AUTO_DEN = 5;               // 5 = piatok; ak server v piatok nebežal, dobehne sa v sobotu alebo v nedeľu
const UNKNOWN = 'Výkon nezadaný';

const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Bratislava', hour: '2-digit', hourCycle: 'h23' });
const localHour = (iso) => Number(hourFmt.format(new Date(iso)));
const r5 = (m) => Math.max(5, Math.round(m / 5) * 5);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const minTxt = (m) => `${m} min`;
const addDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const weekday = (day) => new Date(day + 'T12:00:00Z').getUTCDay();          // 0 = nedeľa … 5 = piatok
const pondelok = (day) => addDays(day, -((weekday(day) + 6) % 7));
const DNI = ['nedeľu', 'pondelok', 'utorok', 'stredu', 'štvrtok', 'piatok', 'sobotu'];

/** Popis agentov pre správcu (karta Služby a návrhy). */
const AGENTI = [
  { id: 'hlavny', name: 'Hlavný agent', role: 'Koordinuje ostatných agentov, zoradí ich zistenia podľa dôležitosti a pripraví zhrnutie s návrhmi.' },
  { id: 'dlzky', name: 'Agent dĺžok služieb', role: 'Porovná plánovaný čas každej služby so skutočným celým priechodom pacienta (od vstupu k sestre po ukončenie) a navrhne nový čas.' },
  { id: 'priebeh', name: 'Agent priebehu návštevy', role: 'Rozloží návštevu na čas u sestry, čakanie na lekára a čas u lekára – hľadá, kde sa stráca čas.' },
  { id: 'rozvrh', name: 'Agent rozvrhu', role: 'Sleduje meškanie vstupu k sestre oproti termínu podľa hodín dňa – kde treba v rozvrhu rezervu.' },
  { id: 'dni', name: 'Agent dní s meškaním', role: 'Nájde dni s výrazne väčším meškaním ako zvyčajne a zistí, či pacienti prišli neskoro (vonkajšia príčina, napr. vlaky) alebo meškala ambulancia. Správca zapíše príčinu.' },
  { id: 'dozor', name: 'Agent dozoru prevádzky', role: 'Počas ordinačných hodín každých 5 minút sleduje čakanie k sestre, rad u lekára, nečinné ambulancie, zabudnuté ukončenia a pripojenie TV a tabletu. Pri probléme hneď pošle do Teams upozornenie s odporúčaním.' },
  { id: 'udaje', name: 'Agent kvality údajov', role: 'Stráži, či sú údaje spoľahlivé: zadaný typ pacienta (služba), zabudnuté ukončenia, dostatok návštev.' },
];

// ---------- príčiny dní s meškaním ----------
const PRICINY = {
  vonkajsia: 'Vonkajšia príčina – pacienti meškali (vlaky, doprava, počasie)',
  nasa: 'Na strane ambulancie',
  ine: 'Iná príčina',
};
function pricinyDni(db, from = '0000-00-00', to = '9999-99-99') {
  return db.prepare('SELECT day, cause, note, created_at FROM day_causes WHERE day BETWEEN ? AND ? ORDER BY day DESC').all(from, to)
    .map((r) => ({ day: r.day, cause: r.cause, label: PRICINY[r.cause] || r.cause, note: r.note || '', at: r.created_at }));
}
/** Správca zapíše (alebo zmaže – cause '') príčinu meškania v daný deň. */
function nastavPricinu(db, day, b, userId) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day)) || Number.isNaN(Date.parse(day + 'T12:00:00Z'))) return { error: 'Neplatný dátum.' };
  if (day > clock.today()) return { error: 'Príčinu možno zapísať len za dnešok alebo minulé dni.' };
  const cause = String((b && b.cause) || '');
  if (!cause) { db.prepare('DELETE FROM day_causes WHERE day = ?').run(day); return { error: null }; }
  if (!PRICINY[cause]) return { error: 'Vyberte príčinu.' };
  const note = String((b && b.note) || '').trim().slice(0, 200);
  db.prepare(`INSERT INTO day_causes (day, cause, note, created_at, user_id) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET cause = excluded.cause, note = excluded.note, created_at = excluded.created_at, user_id = excluded.user_id`)
    .run(day, cause, note || null, clock.nowIso(), userId ?? null);
  return { error: null };
}

// ---------- pomocní agenti ----------

/** Plánovaný čas služby vs. skutočný celý priechod (medián). */
function agentDlzky({ typy, sluzby }) {
  const out = [];
  for (const sv of sluzby.filter((x) => x.active)) {
    const d = typy.find((x) => x.doctor === sv.name);
    const n = d ? d.examCount : 0;
    if (n < MIN_N) {
      if (sv.plannedMin != null && n > 0) out.push({ agent: 'dlzky', level: 'info', service: sv.name,
        title: `${sv.name}: zatiaľ málo údajov`, text: `Ukončených návštev s celým priechodom: ${n} z potrebných ${MIN_N}. Návrh príde, keď ich bude dosť.` });
      continue;
    }
    const navrh = r5(d.medianExam);
    const nad = sv.plannedMin != null ? pct(d.overPlan || 0, n) : null;
    const fakty = `Skutočne: medián ${minTxt(d.medianExam)}, priemer ${minTxt(d.avgExam)}, 80 % návštev do ${minTxt(d.p80Exam)} (z ${n} návštev).`;
    if (sv.plannedMin == null) {
      out.push({ agent: 'dlzky', level: 'navrh', service: sv.name, score: n * 10,
        title: `${sv.name}: nastaviť plánovaný čas ${minTxt(navrh)}`, text: `Služba nemá plánovaný čas. ${fakty}`,
        action: { type: 'plannedMin', serviceId: sv.id, from: null, to: navrh } });
      continue;
    }
    const diff = navrh - sv.plannedMin;
    if (Math.abs(diff) >= MIN_ZMENA) {
      out.push({ agent: 'dlzky', level: 'navrh', service: sv.name, score: Math.abs(diff) * n,
        title: `${sv.name}: ${diff > 0 ? 'predĺžiť' : 'skrátiť'} z ${minTxt(sv.plannedMin)} na ${minTxt(navrh)}`,
        text: `${fakty} Plánovaný čas ${minTxt(sv.plannedMin)} prekročilo ${nad} % návštev. `
          + (diff > 0 ? 'Krátky plán spôsobuje, že ďalší objednaní pacienti čakajú.' : 'Dlhší plán znamená nevyužitý čas ambulancie – dá sa objednať viac pacientov.'),
        action: { type: 'plannedMin', serviceId: sv.id, from: sv.plannedMin, to: navrh } });
    } else {
      out.push({ agent: 'dlzky', level: 'ok', service: sv.name, title: `${sv.name}: plánovaný čas ${minTxt(sv.plannedMin)} sedí`,
        text: `${fakty} Rozdiel od plánu je menší ako ${MIN_ZMENA} min.` });
    }
  }
  return out;
}

/** Kde sa v návšteve stráca čas: u sestry, čakanie na lekára, u lekára. */
function agentPriebeh({ typy, spolu }) {
  const out = [];
  const rows = [...typy.filter((d) => d.doctor !== UNKNOWN && d.examCount >= MIN_N), ...(spolu && spolu.examCount >= MIN_N ? [{ ...spolu, doctor: 'Všetky služby spolu' }] : [])];
  for (const d of rows) {
    const full = d.medianExam;
    if (!full) continue;
    const w = d.medianDoctorWait, sN = d.medianNurse, dc = d.medianDoctor;
    const parts = `u sestry ${sN ?? '–'} min, čakanie na lekára ${w ?? '–'} min, u lekára ${dc ?? '–'} min (mediány, celá návšteva ${full} min)`;
    if (w != null && w >= 10 && w / full >= 0.25) {
      out.push({ agent: 'priebeh', level: 'pozor', service: d.doctor, score: w * d.examCount,
        title: `${d.doctor}: ${pct(w, full)} % návštevy je čakanie na lekára`,
        text: `Rozloženie: ${parts}. Pacient je hotový u sestry, ale lekár ešte nie je voľný. Zvážte zladiť tempo sestry a lekára – napr. brať pacienta k sestre neskôr, `
          + 'keď lekár končí s predchádzajúcim, alebo pri tejto službe dať lekárovi v rozvrhu viac času.' });
    } else if (sN != null && dc != null && sN > dc * 1.5 && sN >= 15) {
      out.push({ agent: 'priebeh', level: 'pozor', service: d.doctor, score: sN * d.examCount,
        title: `${d.doctor}: sestra trávi s pacientom viac času ako lekár`,
        text: `Rozloženie: ${parts}. Ak sa časť práce sestry dá pripraviť vopred (papiere, odbery, príprava), návšteva sa skráti.` });
    }
  }
  return out;
}

/** Meškanie vstupu k sestre oproti termínu podľa hodiny termínu. */
function agentRozvrh({ db, from, to }) {
  const rows = db.prepare(`SELECT t.id, t.planned_at, t.created_at, MIN(e.at) AS vstup FROM tickets t
    JOIN ticket_events e ON e.ticket_id = t.id AND e.type IN ('call','recall') AND (e.stage IS NULL OR e.stage IN ('nurse','doctor'))
    WHERE t.day BETWEEN ? AND ? AND t.planned_at IS NOT NULL AND t.stats_off IS NULL
      AND t.day NOT IN (SELECT day FROM day_causes WHERE cause = 'vonkajsia') GROUP BY t.id`).all(from, to);
  const byH = new Map();
  for (const r of rows) {
    const d = (Date.parse(r.vstup) - Math.max(Date.parse(r.planned_at), Date.parse(r.created_at) || 0)) / 60000;
    if (!(d > -8 * 60 && d < 8 * 60)) continue;
    const h = localHour(r.planned_at);
    if (!byH.has(h)) byH.set(h, []);
    byH.get(h).push(d);
  }
  const hodiny = [...byH.entries()].filter(([, a]) => a.length >= 5).map(([h, a]) => ({ h, n: a.length, avg: Math.round(a.reduce((p, c) => p + Math.max(0, c), 0) / a.length) }))
    .sort((a, b) => a.h - b.h);
  const out = [];
  const zle = hodiny.filter((x) => x.avg > 15);
  for (const x of zle) {
    out.push({ agent: 'rozvrh', level: 'pozor', score: x.avg * x.n,
      title: `Termíny ${x.h}:00–${x.h + 1}:00 meškajú v priemere ${x.avg} min`,
      text: `Z ${x.n} pacientov s termínom v tejto hodine išli k sestre v priemere o ${x.avg} min neskôr. Zvážte v predchádzajúcej hodine rezervu (voľný termín) alebo menej objednaných.` });
  }
  if (hodiny.length >= 3) {
    const prva = hodiny[0], posl = hodiny[hodiny.length - 1];
    if (posl.avg - prva.avg >= 15) {
      out.push({ agent: 'rozvrh', level: 'pozor', score: (posl.avg - prva.avg) * 10,
        title: 'Meškanie sa počas dňa nabaľuje',
        text: `Ráno (${prva.h}:00) je meškanie ${prva.avg} min, na konci (${posl.h}:00) už ${posl.avg} min. Plánované časy služieb sú zrejme kratšie ako skutočnosť – pozri návrhy na dĺžky služieb, prípadne pridajte rezervu uprostred dňa.` });
    }
  }
  if (!zle.length && hodiny.length) out.push({ agent: 'rozvrh', level: 'ok', title: 'Rozvrh drží', text: `V žiadnej hodine (s aspoň 5 pacientmi) priemerné meškanie k sestre neprekročilo 15 min.` });
  return out;
}

/**
 * Dni s výrazným meškaním (Pali, 30. 11. 2026: „dnes meškali pacientom vlaky“).
 * Meškanie oproti termínu = vstup k sestre − termín. Rozloží sa na časť, o ktorú pacient prišiel neskôr ako termín
 * (vonkajšia príčina), a časť, ktorú pacient čakal po príchode (ambulancia). Deň je výrazný, keď priemer je aspoň 15 min
 * a o 10 min viac ako bežný deň (medián ostatných dní).
 */
function agentDni({ db, from, to }) {
  const rows = db.prepare(`SELECT t.day, t.planned_at, t.created_at, MIN(e.at) AS vstup FROM tickets t
    JOIN ticket_events e ON e.ticket_id = t.id AND e.type IN ('call','recall') AND (e.stage IS NULL OR e.stage IN ('nurse','doctor'))
    WHERE t.day BETWEEN ? AND ? AND t.planned_at IS NOT NULL AND t.stats_off IS NULL GROUP BY t.id`).all(from, to);
  const byDay = new Map();
  for (const r of rows) {
    const pl = Date.parse(r.planned_at), arr = Date.parse(r.created_at), v = Date.parse(r.vstup);
    const total = (v - pl) / 60000;
    if (!(total > -8 * 60 && total < 8 * 60)) continue;
    const prisielNeskoro = Math.max(0, (arr - pl) / 60000);
    const cakal = Math.max(0, (v - Math.max(pl, arr)) / 60000);
    if (!byDay.has(r.day)) byDay.set(r.day, []);
    byDay.get(r.day).push({ total: Math.max(0, total), prisielNeskoro, cakal });
  }
  const dni = [...byDay.entries()].filter(([, a]) => a.length >= 5).map(([day, a]) => {
    const n = a.length, sum = (k) => a.reduce((p, c) => p + c[k], 0);
    return { day, n, avg: Math.round(sum('total') / n), avgPrichod: Math.round(sum('prisielNeskoro') / n), avgCakal: Math.round(sum('cakal') / n),
      neskoro: a.filter((x) => x.prisielNeskoro > 10).length };
  });
  if (!dni.length) return [];
  const priciny = new Map(pricinyDni(db, from, to).map((p) => [p.day, p]));
  const median = (xs) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const out = [];
  for (const d of dni) {
    const ostatne = dni.filter((x) => x.day !== d.day && !priciny.has(x.day));
    const bezne = Math.round(median(ostatne.map((x) => x.avg)));
    if (!(d.avg >= 15 && d.avg >= bezne + 10)) continue;
    const podielPrichod = d.avg ? d.avgPrichod / Math.max(1, d.avgPrichod + d.avgCakal) : 0;
    const vonku = podielPrichod >= 0.5 || d.neskoro / d.n >= 0.3;
    const fakty = `Z ${d.n} pacientov s termínom išli k sestre v priemere o ${d.avg} min po termíne (bežný deň ${bezne} min). `
      + `Z toho prišli neskôr ako termín v priemere o ${d.avgPrichod} min (${d.neskoro} pacientov viac ako 10 min) a po príchode čakali ${d.avgCakal} min.`;
    const p = priciny.get(d.day);
    if (p) {
      out.push({ agent: 'dni', level: 'info', day: d.day, title: `${fmt(d.day)}: meškanie ${d.avg} min – príčina zapísaná`,
        text: `${fakty} Zapísaná príčina: ${p.label}${p.note ? ` (${p.note})` : ''}.${p.cause === 'vonkajsia' ? ' Deň sa nepočíta do vyhodnotenia rozvrhu.' : ''}` });
      continue;
    }
    out.push({ agent: 'dni', level: 'pozor', day: d.day, score: (d.avg - bezne) * d.n,
      title: `${fmt(d.day)}: výrazné meškanie ${d.avg} min – ${vonku ? 'pravdepodobne vonkajšia príčina' : 'pravdepodobne na strane ambulancie'}`,
      text: `${fakty} `
        + (vonku ? 'Väčšinu meškania tvorí neskorý príchod pacientov – vonkajšia príčina (napr. vlaky, doprava). Ak to tak bolo, zapíšte príčinu – deň potom neskreslí vyhodnotenie rozvrhu.'
          : 'Pacienti prišli väčšinou načas a čakali až po príchode – príčina je skôr v ambulancii (dlhšie návštevy, chýbajúci personál, nečakaný zákrok). Zapíšte, čo sa stalo.'),
      action: { type: 'pricina', day: d.day, guess: vonku ? 'vonkajsia' : 'nasa' } });
  }
  return out;
}

/** Spoľahlivosť údajov. */
function agentUdaje({ typy, spolu, auto }) {
  const out = [];
  const total = spolu ? spolu.patients : 0;
  if (!total) return [{ agent: 'udaje', level: 'info', title: 'Zatiaľ žiadne návštevy', text: 'V hodnotenom období nebol vyvolaný žiadny pacient.' }];
  const nez = typy.find((d) => d.doctor === UNKNOWN);
  const p = nez ? pct(nez.patients, total) : 0;
  if (p >= 15) {
    out.push({ agent: 'udaje', level: 'pozor', score: p * 20,
      title: `${p} % pacientov nemá zadanú službu`,
      text: `${nez.patients} z ${total} vyvolaných pacientov nemá vybraný typ pacienta (službu). Bez neho sa nedá porovnať plán so skutočnosťou – poproste sestry, aby službu vyberali pri každom pacientovi.` });
  }
  if (auto > 0) {
    out.push({ agent: 'udaje', level: auto >= 5 ? 'pozor' : 'info', score: auto * 5,
      title: `Zabudnuté ukončenia: ${auto}`,
      text: 'Títo pacienti ostali neukončení a server ich po 2 hodinách ukončil sám – do časov sa nepočítajú. Čím menej ich je, tým presnejšie sú návrhy.' });
  }
  if (p < 15 && !auto) out.push({ agent: 'udaje', level: 'ok', title: 'Údaje sú v poriadku', text: `Služba je zadaná pri ${100 - p} % pacientov a žiadne zabudnuté ukončenie.` });
  return out;
}

// ---------- hlavný agent ----------
const PORADIE = { navrh: 0, pozor: 1, info: 2, ok: 3 };

function hlavnyAgent(store, { trigger = 'manual', now = clock.nowIso() } = {}) {
  const db = store.db;
  const today = clock.dayOf(new Date(now));
  const to = today;
  let from = addDays(today, -(OKNO_DNI - 1));
  if (from < STATS_OD) from = STATS_OD;
  if (from > to) from = to;
  const st = store.doctorStats(from, to, 'type');
  const ctx = { db, from, to, typy: st.doctors, spolu: st.total, sluzby: store.listServices(),
    auto: db.prepare("SELECT COUNT(*) AS n FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id WHERE t.day BETWEEN ? AND ? AND e.type = 'auto_done'").get(from, to).n };
  const findings = [];
  for (const [id, fn] of [['dlzky', agentDlzky], ['priebeh', agentPriebeh], ['rozvrh', agentRozvrh], ['dni', agentDni], ['udaje', agentUdaje]]) {
    try { findings.push(...fn(ctx)); }
    catch (e) { log.warn('Agent zlyhal', { agent: id, error: e.message }); findings.push({ agent: id, level: 'info', title: 'Agent sa nedokončil', text: `⚠ Chyba pri vyhodnotení: ${e.message}` }); }
  }
  findings.sort((a, b) => PORADIE[a.level] - PORADIE[b.level] || (b.score || 0) - (a.score || 0));
  findings.forEach((f, i) => { f.id = i + 1; f.status = f.action && f.action.type === 'plannedMin' ? 'novy' : null; delete f.score; });

  const navrhy = findings.filter((f) => f.level === 'navrh');
  const pozor = findings.filter((f) => f.level === 'pozor');
  const n = st.total.patients;
  const sDatami = st.doctors.filter((d) => d.doctor !== UNKNOWN && d.examCount >= MIN_N).length;
  let summary = `Vyhodnotené obdobie ${fmt(from)} – ${fmt(to)}: ${n} vyvolaných pacientov, ${st.total.examCount} s celým priechodom. `;
  if (!sDatami) summary += `Zatiaľ žiadna služba nemá ${MIN_N} ukončených návštev – na návrhy dĺžok je ešte skoro. Dôležité je, aby sestry pri každom pacientovi vyberali službu. `;
  else summary += `Dostatok údajov má ${sDatami} ${sDatami === 1 ? 'služba' : sDatami < 5 ? 'služby' : 'služieb'}. `;
  if (navrhy.length) summary += `Navrhujem zmeniť plánovaný čas pri ${navrhy.length} ${navrhy.length === 1 ? 'službe' : 'službách'} – najdôležitejšie: ${navrhy[0].title}. `;
  else if (sDatami) summary += 'Plánované časy služieb zodpovedajú skutočnosti. ';
  if (pozor.length) summary += `Na pozornosť: ${pozor.slice(0, 2).map((f) => f.title).join('; ')}.`;

  const id = Number(db.prepare(`INSERT INTO agent_reports (created_at, day, period_from, period_to, trigger, summary, findings) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(now, today, from, to, trigger, summary.trim(), JSON.stringify(findings)).lastInsertRowid);
  db.prepare('DELETE FROM agent_reports WHERE id NOT IN (SELECT id FROM agent_reports ORDER BY id DESC LIMIT 120)').run();
  log.info('Agenti vyhodnotili služby', { report: id, trigger, proposals: navrhy.length });
  return getReport(db, id);
}

function fmt(day) { const [y, m, d] = day.split('-'); return `${Number(d)}. ${Number(m)}. ${y}`; }

function rowToReport(r) {
  if (!r) return null;
  let findings = []; try { findings = JSON.parse(r.findings); } catch {}
  return { id: r.id, createdAt: r.created_at, day: r.day, from: r.period_from, to: r.period_to, trigger: r.trigger, summary: r.summary, findings };
}
function getReport(db, id) { return rowToReport(db.prepare('SELECT * FROM agent_reports WHERE id = ?').get(id)); }

function prehlad(db) {
  const latest = rowToReport(db.prepare('SELECT * FROM agent_reports ORDER BY id DESC LIMIT 1').get());
  const history = db.prepare('SELECT id, created_at, trigger, period_from, period_to, findings FROM agent_reports ORDER BY id DESC LIMIT 20').all().map((r) => {
    let f = []; try { f = JSON.parse(r.findings); } catch {}
    return { id: r.id, createdAt: r.created_at, trigger: r.trigger, from: r.period_from, to: r.period_to,
      proposals: f.filter((x) => x.level === 'navrh').length, open: f.filter((x) => x.status === 'novy').length };
  });
  const od = addDays(clock.today(), -(OKNO_DNI - 1));
  return { agents: AGENTI, latest, history, priciny: PRICINY, pricinyDni: pricinyDni(db, od < STATS_OD ? STATS_OD : od, clock.today()), schedule: `Automaticky raz týždenne – v ${DNI[AUTO_DEN]} po ${AUTO_HODINA}:00 (ak bol v týždni vyvolaný pacient).`, minN: MIN_N };
}

/** Správca návrh použije (zmení plánovaný čas služby) alebo odmietne. */
function rozhodni(store, reportId, findingId, action) {
  const db = store.db;
  const rep = getReport(db, reportId);
  if (!rep) return { error: 'Vyhodnotenie neexistuje.', status: 404 };
  const f = rep.findings.find((x) => x.id === findingId);
  if (!f || !f.action) return { error: 'Návrh neexistuje.', status: 404 };
  if (f.status !== 'novy') return { error: 'O tomto návrhu už bolo rozhodnuté.', status: 409 };
  if (action === 'apply') {
    store.updateService(f.action.serviceId, { plannedMin: f.action.to }, 'návrh agenta');
    f.status = 'pouzity';
  } else if (action === 'dismiss') f.status = 'odmietnuty';
  else return { error: 'Neznáma akcia.', status: 400 };
  f.decidedAt = clock.nowIso();
  db.prepare('UPDATE agent_reports SET findings = ? WHERE id = ?').run(JSON.stringify(rep.findings), rep.id);
  return { report: getReport(db, rep.id) };
}

/** Týždenné automatické spustenie (volá sa z časovača servera): v piatok po 18:00, raz za týždeň (pondelok – nedeľa). */
function mozno(store, now = clock.nowIso()) {
  const day = clock.dayOf(new Date(now));
  const wd = weekday(day);
  const poTermine = wd === 0 || wd > AUTO_DEN || (wd === AUTO_DEN && localHour(now) >= AUTO_HODINA);
  if (!poTermine) return null;
  const od = pondelok(day);
  if (store.db.prepare("SELECT 1 FROM agent_reports WHERE day BETWEEN ? AND ? AND trigger = 'auto'").get(od, day)) return null;
  if (!store.db.prepare('SELECT 1 FROM tickets WHERE day BETWEEN ? AND ? AND call_count > 0 LIMIT 1').get(od, day)) return null;
  return hlavnyAgent(store, { trigger: 'auto', now });
}

// ---------- Teams (2026-11-30, Pali) ----------
/**
 * Hlavný agent pošle zhrnutie a návrhy do Microsoft Teams cez Workflows („Keď sa prijme požiadavka webhooku Teams“).
 * Odchádzajú len súhrnné čísla a texty návrhov – žiadne identifikátory ani nič o konkrétnom pacientovi.
 * Adresa sa ukladá do settings pod kľúčom „teams“ (nie je v getSettings, takže ju sestry v stave nedostanú).
 */
const TEAMS_HOST = /(^|\.)(logic\.azure\.com|webhook\.office\.com|powerplatform\.com|powerautomate\.com)$/i;
const SESTRA_URL = 'https://vyvolavaci.adna.sk/sestra/';

function teamsConfig(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'teams'").get();
  try { return r ? JSON.parse(r.value) : {}; } catch { return {}; }
}
function saveTeams(db, v) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('teams', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(v));
}
/** Pre správcu – celú adresu (je to tajný kľúč) späť neposielame, len jej začiatok. */
function teamsStav(db) {
  const c = teamsConfig(db);
  return { configured: !!c.url, host: c.url ? new URL(c.url).host : null, lastAt: c.lastAt || null, lastOk: c.lastOk ?? null, lastError: c.lastError || null };
}
function nastavTeams(db, url) {
  const c = teamsConfig(db);
  const u = String(url || '').trim();
  if (!u) { delete c.url; saveTeams(db, c); return { error: null }; }
  let parsed; try { parsed = new URL(u); } catch { return { error: 'Adresa nie je platná. Skopírujte celú adresu z Teams Workflows.' }; }
  if (parsed.protocol !== 'https:' || !TEAMS_HOST.test(parsed.hostname)) return { error: 'Adresa musí byť z Teams Workflows (https://…logic.azure.com/… alebo …powerplatform.com/…).' };
  c.url = u; delete c.lastError; c.lastOk = null;
  saveTeams(db, c);
  return { error: null };
}

function teamsKarta(rep, { test = false } = {}) {
  const navrhy = rep.findings.filter((f) => f.level === 'navrh' && f.status === 'novy');
  const pozor = rep.findings.filter((f) => f.level === 'pozor');
  const body = [
    { type: 'TextBlock', text: `${test ? 'Skúšobná správa – ' : ''}AdNa agenti: vyhodnotenie služieb`, weight: 'Bolder', size: 'Medium', color: 'Attention', wrap: true },
    { type: 'TextBlock', text: `Obdobie ${fmt(rep.from)} – ${fmt(rep.to)}`, isSubtle: true, spacing: 'None', wrap: true },
    { type: 'TextBlock', text: rep.summary, wrap: true },
  ];
  if (navrhy.length) {
    body.push({ type: 'TextBlock', text: 'Návrhy na zmenu dĺžok služieb', weight: 'Bolder', spacing: 'Medium', wrap: true });
    for (const f of navrhy) body.push({ type: 'TextBlock', text: `✎ **${f.title}**  \n${f.text}`, wrap: true });
  }
  if (pozor.length) {
    body.push({ type: 'TextBlock', text: 'Na pozornosť', weight: 'Bolder', spacing: 'Medium', wrap: true });
    for (const f of pozor.slice(0, 5)) body.push({ type: 'TextBlock', text: `⚠ ${f.title}`, wrap: true });
  }
  body.push({ type: 'TextBlock', text: 'Návrh použijete alebo odmietnete v Sestre na karte Služby a návrhy – agenti sami nič nemenia.', isSubtle: true, size: 'Small', wrap: true, spacing: 'Medium' });
  return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', msteams: { width: 'Full' }, body,
    actions: [{ type: 'Action.OpenUrl', title: 'Otvoriť Služby a návrhy', url: SESTRA_URL }] } }] };
}

/** Pošle vyhodnotenie do Teams. Vráti { ok, error }. Chyba sa zapíše do stavu (správca ju uvidí). */
async function posliDoTeams(db, rep, { test = false, fetchImpl = globalThis.fetch } = {}) {
  const c = teamsConfig(db);
  if (!c.url) return { ok: false, error: 'Adresa pre Teams nie je nastavená.' };
  let ok = false, error = null;
  try {
    const res = await fetchImpl(c.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(teamsKarta(rep, { test })), signal: AbortSignal.timeout(15000) });
    ok = res.ok;
    if (!ok) error = `Teams odmietol správu (HTTP ${res.status}). Skontrolujte, či je postup vo Workflows zapnutý a adresa celá.`;
  } catch (e) { error = `Server sa nespojil s Teams: ${e.message}`; }
  const c2 = teamsConfig(db);
  Object.assign(c2, { lastAt: clock.nowIso(), lastOk: ok, lastError: error });
  if (!error) delete c2.lastError;
  saveTeams(db, c2);
  if (error) log.warn('Odoslanie do Teams zlyhalo', { error }); else log.info('Vyhodnotenie agentov odoslané do Teams', { report: rep.id });
  return { ok, error };
}

/** Odpoveď hlavného agenta na otázku z Teams, ktorá nestihla 5 s limit – pošle sa do kanála cez Workflows. */
async function posliTextDoTeams(db, nadpis, text, { fetchImpl = globalThis.fetch, autor = 'Hlavný agent AdNa' } = {}) {
  const c = teamsConfig(db);
  if (!c.url) return { ok: false };
  const card = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', msteams: { width: 'Full' },
    body: [{ type: 'TextBlock', text: autor, weight: 'Bolder', color: 'Attention', wrap: true },
      { type: 'TextBlock', text: nadpis, isSubtle: true, spacing: 'None', wrap: true }, { type: 'TextBlock', text, wrap: true }] } }] };
  try {
    const res = await fetchImpl(c.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(card), signal: AbortSignal.timeout(15000) });
    if (!res.ok) log.warn('Odpoveď agenta do Teams zlyhala', { status: res.status });
    return { ok: res.ok };
  } catch (e) { log.warn('Odpoveď agenta do Teams zlyhala', { error: e.message }); return { ok: false }; }
}

/** Týždenné automatické spustenie + odoslanie do Teams (ak je nastavené). */
function moznoATeams(store, now, opts) {
  const rep = mozno(store, now);
  if (rep && teamsConfig(store.db).url) posliDoTeams(store.db, rep, opts).catch(() => {});
  return rep;
}

module.exports = { AGENTI, MIN_N, AUTO_DEN, pondelok, PRICINY, pricinyDni, nastavPricinu, hlavnyAgent, prehlad, rozhodni, mozno, moznoATeams, getReport, teamsStav, nastavTeams, posliDoTeams, posliTextDoTeams, teamsKarta };
