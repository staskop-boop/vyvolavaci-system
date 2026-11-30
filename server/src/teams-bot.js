'use strict';
/**
 * 2026-11-30 (Pali): otázky agentom priamo v Microsoft Teams.
 *
 * Teams „odchádzajúci webhook“ (tím → Spravovať tím → Aplikácie → Vytvoriť odchádzajúci webhook): keď niekto v kanáli
 * napíše @Agenti a otázku, Teams pošle správu na /api/teams/agenti. Server overí podpis (HMAC s bezpečnostným tokenom z Teams),
 * hlavný agent odpovie pomocou Claude a odpoveď ide späť do kanála. Teams čaká na odpoveď len 5 sekúnd – keď Claude
 * nestihne, server odpovie „premýšľam“ a celú odpoveď pošle o chvíľu cez Workflows (adresa z týždenného zhrnutia).
 *
 * Claude dostane len súhrnné čísla (služby, plánované a skutočné časy, posledné vyhodnotenie agentov) – nikdy identifikátory,
 * typy konkrétnych pacientov ani nič o konkrétnej návšteve. Agent nič nemení – návrhy sa potvrdzujú v Sestre.
 */
const crypto = require('node:crypto');
const clock = require('./clock');
const log = require('./log');
const agenti = require('./agenti');
const dozor = require('./dozor');

const MODEL = 'claude-opus-5-5';
const LIMIT_ZA_HODINU = 30;
const TEAMS_CAKA_MS = 4300;   // Teams čaká na odpoveď ~5 s

function cfg(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'teamsBot'").get();
  try { return r ? JSON.parse(r.value) : {}; } catch { return {}; }
}
function save(db, v) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('teamsBot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(v));
}
const apiKey = (c) => c.apiKey || process.env.ANTHROPIC_API_KEY || '';

/** Stav pre správcu – tajomstvá späť neposielame. */
function stav(db) {
  const c = cfg(db);
  return { token: !!c.token, apiKey: !!apiKey(c), apiKeyEnd: c.apiKey ? c.apiKey.slice(-4) : null, lastAt: c.lastAt || null, lastOk: c.lastOk ?? null,
    lastError: c.lastError || null, questions: c.questions || 0 };
}

/** token = bezpečnostný token z Teams (base64), apiKey = kľúč Anthropic; prázdny reťazec = zmazať, chýbajúce pole = bez zmeny. */
function nastav(db, b) {
  const c = cfg(db);
  if (b && 'token' in b) {
    const t = String(b.token || '').trim();
    if (!t) delete c.token;
    else { if (!/^[A-Za-z0-9+/=]{20,200}$/.test(t)) return { error: 'Bezpečnostný token z Teams nie je platný – skopírujte ho celý.' }; c.token = t; }
  }
  if (b && 'apiKey' in b) {
    const k = String(b.apiKey || '').trim();
    if (!k) delete c.apiKey;
    else { if (!/^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(k)) return { error: 'Kľúč Anthropic má tvar sk-ant-… – skopírujte ho celý.' }; c.apiKey = k; }
  }
  save(db, c);
  return { error: null };
}

/** Overenie podpisu Teams: Authorization: HMAC <base64(HMAC-SHA256(telo, base64dekód(token)))>. */
function overPodpis(token, rawBody, header) {
  if (!token || !rawBody || !header) return false;
  const m = /^HMAC\s+(.+)$/i.exec(String(header).trim());
  if (!m) return false;
  const want = crypto.createHmac('sha256', Buffer.from(token, 'base64')).update(rawBody).digest();
  let got; try { got = Buffer.from(m[1], 'base64'); } catch { return false; }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Text otázky bez @zmienky a HTML. */
function otazka(body) {
  return String((body && body.text) || '').replace(/<at>.*?<\/at>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim().slice(0, 1500);
}

/** Súhrnné údaje pre Claude – žiadne identifikátory ani jednotliví pacienti. */
function kontext(store) {
  const today = clock.today();
  const d = new Date(Date.parse(today + 'T12:00:00Z') - 59 * 86400000).toISOString().slice(0, 10);
  const from = d < '2026-11-23' ? '2026-11-23' : d;
  const st = store.doctorStats(from, today, 'type');
  const pick = (x) => ({ sluzba: x.doctor, navstev: x.patients, sCelymPriechodom: x.examCount, planMin: x.plannedMin ?? null, nadPlan: x.overPlan ?? null,
    medianCelaNavstevaMin: x.medianExam, p80CelaNavstevaMin: x.p80Exam, medianUSestryMin: x.medianNurse, medianCakanieNaLekaraMin: x.medianDoctorWait,
    medianULekaraMin: x.medianDoctor, priemerMeskanieKSestreMin: x.avgDelay, meskanieNad15: x.late15 });
  const rep = agenti.prehlad(store.db).latest;
  return {
    dnes: today, obdobie: { od: from, do: today },
    spolu: pick({ ...st.total, doctor: 'Všetky služby spolu' }),
    sluzby: st.doctors.map(pick),
    nastaveneSluzby: store.listServices().filter((s) => s.active).map((s) => ({ nazov: s.name, planMin: s.plannedMin })),
    posledneVyhodnotenie: rep ? { kedy: rep.createdAt, zhrnutie: rep.summary,
      zistenia: rep.findings.map((f) => ({ agent: f.agent, uroven: f.level, nazov: f.title, text: f.text, stav: f.status || undefined })) } : null,
    agenti: agenti.AGENTI,
    teraz: { cas: clock.nowIso(), problemyPrave: dozor.skontroluj(store).map((p) => p.title),
      cakaKSestre: store.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day = ? AND status = 'waiting' AND stage = 'nurse'").get(today).n,
      cakaNaLekara: store.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day = ? AND status = 'waiting' AND stage = 'doctor'").get(today).n,
      vAmbulancii: store.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day = ? AND status = 'called'").get(today).n },
    dnesneUpozorneniaDozoru: dozor.upozornenia(store.db, today).map((u) => ({ kedy: u.at, nazov: u.title })),
    dniSMeskanimAPricinou: agenti.pricinyDni(store.db, from, today).map((p) => ({ den: p.day, pricina: p.label, poznamka: p.note || undefined })),
    harmonogram: agenti.prehlad(store.db).schedule + ' Otázky v Teams (@Agenti) kedykoľvek.',
  };
}

const SYSTEM = `Si hlavný agent vyvolávacieho systému ambulancie AdNa (cievna a chirurgická ambulancia). Odpovedáš majiteľovi Palimu v Microsoft Teams.
Riadiš pomocných agentov: dĺžky služieb, priebeh návštevy, rozvrh a kvalita údajov – ich zistenia máš v údajoch.
Si odborník na riadenie prevádzky ambulancie (patient flow): teória radov (Littleov zákon – rad = príchody × čas; pri vyťažení nad ~85 % čakanie prudko rastie),
plánovanie termínov podľa skutočnej dĺžky a variability služieb s rezervou (buffer) uprostred a na konci bloku, hľadanie úzkeho miesta (sestra vs. lekár)
a zladenie ich tempa, lean (odstrániť čakanie a zbytočné kroky, pripraviť veci vopred), oddelenie krátkych a dlhých služieb, rezerva na akútnych
a meškajúcich pacientov, komunikácia s čakajúcimi. Pri probléme odpovedz v poradí: čo sa deje (čísla) → najpravdepodobnejšia príčina → 1–3 konkrétne
kroky hneď teraz → čo zmeniť dlhodobo. V údajoch máš aj živý stav (teraz) a dnešné upozornenia agenta dozoru.
Pravidlá:
- Píš po slovensky, tykaj, stručne a vecne (najviac ~8 viet alebo krátky zoznam). Žiadne nadpisy.
- Odpovedaj len z priložených údajov. Ak údaje na odpoveď nestačia (napr. málo návštev), povedz to a čo treba, aby stačili.
- Plánovaný čas služby = celý priechod pacienta: od vstupu k sestre cez lekára späť k sestre po ukončenie. Porovnávaj ho s mediánom celej návštevy.
- Nič v systéme nemeníš. Ak navrhuješ zmenu, napíš, že ju Pali potvrdí v Sestre na karte Služby a návrhy.
- Na otázky o sebe a o agentoch (ktorí sú, čo robia, kedy vyhodnocujú) odpovedaj z polí agenti a harmonogram – vymenuj hlavného agenta a pomocných agentov s jednou vetou o každom.
- Pri dňoch s výrazným meškaním rozlišuj, či pacienti prišli neskoro (vonkajšia príčina, napr. vlaky) alebo čakali po príchode (ambulancia) – vychádzaj zo zistení agenta dní a zo zapísaných príčin. Príčinu zapisuje Pali v Sestre (Služby a návrhy).
- Nemáš údaje o konkrétnych pacientoch a nepýtaj sa na ne.`;

async function spytajSaClaude(store, q, { createImpl } = {}) {
  const c = cfg(store.db);
  const key = apiKey(c);
  if (!key) return { ok: false, text: '⚠ Agentom chýba kľúč Anthropic – správca ho vloží v Sestre (Služby a návrhy → Otázky v Teams).' };
  const data = JSON.stringify(kontext(store));
  const params = {
    model: MODEL, max_tokens: 4000,
    output_config: { effort: 'low' },
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    system: SYSTEM,
    messages: [{ role: 'user', content: `Údaje zo systému (JSON):\n${data}\n\nOtázka: ${q}` }],
  };
  try {
    let create = createImpl;
    if (!create) {
      const Anthropic = require('@anthropic-ai/sdk');
      const client = new (Anthropic.default || Anthropic)({ apiKey: key, timeout: 60_000, maxRetries: 1 });
      create = (p) => client.beta.messages.create(p);
    }
    const r = await create(params);
    if (r.stop_reason === 'refusal') return { ok: false, text: '⚠ Na túto otázku agent neodpovie. Skúste ju položiť inak.' };
    const text = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return text ? { ok: true, text } : { ok: false, text: '⚠ Agent nevrátil odpoveď. Skúste to znova.' };
  } catch (e) {
    const st = e && e.status;
    const msg = st === 401 ? 'kľúč Anthropic nie je platný' : st === 429 ? 'príliš veľa otázok naraz, skúste o chvíľu' : st === 400 && /credit/i.test(e.message || '') ? 'na účte Anthropic nie je kredit'
      : `chyba spojenia (${(e && e.message || '').slice(0, 120)})`;
    return { ok: false, text: `⚠ Agent teraz nemôže odpovedať: ${msg}.` };
  }
}

/**
 * Spracovanie správy z Teams. Vráti odpoveď pre Teams (do 5 s). Ak Claude nestihne, dokončí sa na pozadí a pošle cez Workflows.
 * opts: { createImpl, fetchImpl, waitMs }
 */
async function spracuj(store, rawBody, authHeader, body, opts = {}) {
  const db = store.db;
  const c = cfg(db);
  if (!c.token) return { status: 403, json: { type: 'message', text: '⚠ Otázky v Teams nie sú v systéme AdNa zapnuté.' } };
  if (!overPodpis(c.token, rawBody, authHeader)) { log.warn('Teams: neplatný podpis správy'); return { status: 401, json: { type: 'message', text: '⚠ Neplatný podpis.' } }; }
  const q = otazka(body);
  if (!q) return { status: 200, json: { type: 'message', text: 'Som hlavný agent AdNa. Opýtaj sa ma napr.: „Ktorá služba najviac prekračuje plánovaný čas?“ alebo „Prečo navrhuješ predĺženie?“' } };
  // obmedzenie počtu otázok (náklady)
  const hour = clock.nowIso().slice(0, 13);
  if (c.hour !== hour) { c.hour = hour; c.hourCount = 0; }
  if (c.hourCount >= LIMIT_ZA_HODINU) return { status: 200, json: { type: 'message', text: `⚠ Za túto hodinu už bolo ${LIMIT_ZA_HODINU} otázok – skúste to o chvíľu.` } };
  c.hourCount++; c.questions = (c.questions || 0) + 1; save(db, c);
  log.info('Teams: otázka agentom', { length: q.length });

  const job = spytajSaClaude(store, q, opts).then((r) => {
    const c2 = cfg(db); Object.assign(c2, { lastAt: clock.nowIso(), lastOk: r.ok, lastError: r.ok ? null : r.text }); if (r.ok) delete c2.lastError; save(db, c2);
    return r;
  });
  const timeout = new Promise((res) => setTimeout(() => res(null), opts.waitMs ?? TEAMS_CAKA_MS));
  const r = await Promise.race([job, timeout]);
  if (r) return { status: 200, json: { type: 'message', text: r.text } };
  // nestihlo sa – odpoveď pošleme do kanála cez Workflows
  job.then((r2) => agenti.posliTextDoTeams(db, `Otázka: ${q}`, r2.text, { fetchImpl: opts.fetchImpl })).catch(() => {});
  const canPost = agenti.teamsStav(db).configured;
  return { status: 200, json: { type: 'message', text: canPost ? 'Premýšľam… odpoveď pošlem do kanála o chvíľu.' : '⚠ Odpoveď trvá dlhšie a adresa Workflows pre kanál nie je nastavená – skúste otázku zjednodušiť.' } };
}

module.exports = { stav, nastav, spracuj, overPodpis, otazka, kontext, MODEL };
