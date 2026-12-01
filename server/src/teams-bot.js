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
 * typy konkrétnych pacientov ani nič o konkrétnej návšteve.
 *
 * 2026-12-01 (Pali): rozhodnutia z chatu sa realizujú – zmenu plánovaného času služby urobí server hneď, ostatné ide ako úloha
 * do GitHubu a po zelených testoch sa sama nasadí (pozri ulohy.js). Agent si pamätá posledné správy vo vlákne, aby stačilo
 * odpovedať „@Agenti áno, urob to“ na jeho návrh.
 */
const crypto = require('node:crypto');
const clock = require('./clock');
const log = require('./log');
const agenti = require('./agenti');
const dozor = require('./dozor');
const ulohy = require('./ulohy');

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
  return { token: !!c.token, apiKey: !!apiKey(c), apiKeyEnd: c.apiKey ? c.apiKey.slice(-4) : null, githubRepo: ulohy.REPO, lastAt: c.lastAt || null, lastOk: c.lastOk ?? null,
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
    dnesSpolu: statRiadok({ ...store.doctorStats(today, today, 'room').total, doctor: 'Dnes spolu' }),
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
    ulohyZTeams: ulohy.zoznam(store.db, 10, { bezMien: true }).map((u) => ({ kedy: u.kedy, druh: u.druh, nazov: u.nazov, cislo: u.issue || undefined, stav: u.stavText })),
  };
}

// ---------- všetky štatistiky (2026-11-30, Pali: „daj možnosť všetkých štatistík“) ----------
const SKUPINY = { spolu: null, lekar: 'doctor', sestra: 'nurse', ambulancia: 'room', sluzba: 'type', den: 'den' };
// 2026-12-01 (kontrola štatistík): avgWait a avgExam znamenajú pri členení podľa lekára „čakanie na lekára“ a „u lekára“,
// pri sestrách „u sestry“ – agent ich predtým dostal vždy ako „čakanie k sestre“ a „celá návšteva“ a mohol odpovedať zle.
const statRiadok = (x, grp = 'room') => ({ nazov: x.doctor, pacientov: x.patients, ukoncenych: x.done, neprisli: x.absent, otvorenych: x.open, dni: x.days,
  ...(grp === 'doctor'
    ? { cakanieNaLekaraPriemerMin: x.avgWait, cakanieNaLekaraMedianMin: x.medianWait, cakanieNaLekaraMaxMin: x.maxWait }
    : { cakanieKSestrePriemerMin: x.avgWait, cakanieKSestreMedianMin: x.medianWait, cakanieKSestreMaxMin: x.maxWait }),
  sTerminom: x.planned, meskanieKSestrePriemerMin: x.avgDelay, meskanieMaxMin: x.maxDelay, nacas: x.onTime, meskanieNad15: x.late15,
  meskanieKLekaroviPriemerMin: x.avgDocDiff, meskanieKLekaroviNad15: x.docLate15,
  ...(grp === 'doctor' ? { uLekaraPriemerMin: x.avgExam, uLekaraMedianMin: x.medianExam, uLekaraP80Min: x.p80Exam, sCasomULekara: x.examCount }
    : grp === 'nurse' ? { uSestryPriemerMin: x.avgExam, uSestryMedianMin: x.medianExam, uSestryP80Min: x.p80Exam, sCasomUSestry: x.examCount }
    : { celaNavstevaPriemerMin: x.avgExam, celaNavstevaMedianMin: x.medianExam, celaNavstevaP80Min: x.p80Exam, sCelymPriechodom: x.examCount,
      uSestryMedianMin: x.medianNurse, cakanieNaLekaraMedianMin: x.medianDoctorWait, uLekaraMedianMin: x.medianDoctor }),
  poslaniKLekarovi: x.toDoctor, priamoLekar: x.direct, zabudnuteUkoncenia: x.forgot, vyradeniZoStatistik: x.statsOff,
  ...(x.plannedMin !== undefined ? { planMin: x.plannedMin, nadPlan: x.overPlan } : {}) });
const NASTROJ = {
  name: 'statistiky',
  description: 'Súhrnné štatistiky ambulancie AdNa za ľubovoľné obdobie (rovnaké ako v Sestre → Štatistiky). Vráti len súhrnné čísla – počty pacientov, '
    + 'čakanie, meškanie oproti termínu, dĺžky návštev (u sestry, čakanie na lekára, u lekára, celá návšteva), neprišli, vyradení zo štatistík, plán služby. '
    + 'Členenie: spolu (celé zariadenie), lekar, sestra, ambulancia, sluzba (typ pacienta s plánovaným časom) alebo den (každý deň zvlášť, najviac 31 dní). '
    + 'Údaje sú od 23. 11. 2026. Použi vždy, keď otázka smeruje na konkrétny deň, týždeň, obdobie, lekára, sestru, ambulanciu alebo službu.',
  input_schema: { type: 'object', properties: {
    od: { type: 'string', description: 'Začiatok obdobia YYYY-MM-DD (vrátane).' },
    do: { type: 'string', description: 'Koniec obdobia YYYY-MM-DD (vrátane). Pre jeden deň rovnaký ako od.' },
    clenenie: { type: 'string', enum: Object.keys(SKUPINY), description: 'Podľa čoho rozdeliť čísla.' },
  }, required: ['od', 'do', 'clenenie'] },
};
const NASTROJ_SLUZBA = {
  name: 'zmen_cas_sluzby',
  description: 'Zmení plánovaný čas služby (celý priechod pacienta) – platí hneď, rovnako ako tlačidlo Použiť v Sestre. '
    + 'Použi LEN keď človek v správe jasne rozhodol alebo dal pokyn (napr. „zmeň AVF na 40 minút“, „áno, predĺž to“ na tvoj návrh), nie pri otázke či úvahe.',
  input_schema: { type: 'object', properties: {
    sluzba: { type: 'string', description: 'Názov služby presne ako v nastaveneSluzby.' },
    minut: { type: 'integer', minimum: 5, maximum: 240, description: 'Nový plánovaný čas v minútach.' },
  }, required: ['sluzba', 'minut'] },
};
const NASTROJ_ULOHA = {
  name: 'zapis_ulohu',
  description: 'Zapíše rozhodnutie z chatu ako úlohu pre vývoj systému AdNa (oprava, nová funkcia, zmena správania Sestry, TV, tabletu, štatistík, agentov…). '
    + 'Úloha sa automaticky naprogramuje (Claude, zvyčajne do hodiny), otestuje, zlúči a nasadí na server, výsledok príde do tohto kanála. '
    + 'Použi LEN pri jasnom rozhodnutí alebo pokyne človeka, nie pri otázke či úvahe. Zmenu času služby nerob úlohou – na to je zmen_cas_sluzby.',
  input_schema: { type: 'object', properties: {
    nazov: { type: 'string', description: 'Krátky názov úlohy po slovensky (do 80 znakov), napr. „Sestra: upozornenie na pacienta čakajúceho nad 30 min“.' },
    popis: { type: 'string', description: 'Čo presne sa má zmeniť, kde, prečo (rozhodnutie z chatu) a ako spoznáme, že je hotovo. Po slovensky, vecne. '
      + 'Bez mien ľudí a bez akýchkoľvek údajov o pacientoch – repozitár je verejný.' },
  }, required: ['nazov', 'popis'] },
};
const OD_DATA = '2026-11-23';
function statistiky(store, inp) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  let od = String(inp && inp.od || ''), dO = String(inp && inp.do || '');
  const cl = String(inp && inp.clenenie || 'spolu');
  if (!re.test(od) || !re.test(dO) || Number.isNaN(Date.parse(od)) || Number.isNaN(Date.parse(dO))) return { chyba: 'Dátumy musia mať tvar YYYY-MM-DD.' };
  if (!(cl in SKUPINY)) return { chyba: 'Neznáme členenie.' };
  const dnes = clock.today();
  if (dO > dnes) dO = dnes;
  if (od < OD_DATA) od = OD_DATA;
  if (od > dO) return { obdobie: { od, do: dO }, poznamka: 'Za toto obdobie nie sú údaje (štatistiky sa počítajú od 23. 11. 2026).' };
  const dni = Math.round((Date.parse(dO + 'T12:00:00Z') - Date.parse(od + 'T12:00:00Z')) / 86400000) + 1;
  if (dni > 366) return { chyba: 'Obdobie môže mať najviac rok.' };
  if (cl === 'den') {
    if (dni > 31) return { chyba: 'Po dňoch najviac 31 dní naraz.' };
    const out = [];
    for (let i = 0; i < dni; i++) {
      const d = new Date(Date.parse(od + 'T12:00:00Z') + i * 86400000).toISOString().slice(0, 10);
      const t = store.doctorStats(d, d, 'room').total;
      if (t.patients) out.push({ den: d, ...statRiadok({ ...t, doctor: d }) });
    }
    return { obdobie: { od, do: dO }, clenenie: 'den', dni: out };
  }
  const grp = SKUPINY[cl] || 'room';
  const st = store.doctorStats(od, dO, grp);
  const r = { obdobie: { od, do: dO }, clenenie: cl, spolu: statRiadok({ ...st.total, doctor: 'Spolu' }, grp),
    ...(grp === 'doctor' ? { ukonceneLenUSestry: st.nurseOnly, dovodyBezLekara: st.nurseOnlyReasons,
      poznamka: 'Pri lekároch sú len pacienti, ktorí boli u lekára; ukonceneLenUSestry k nim treba pripočítať, aby súčet sedel s ambulanciami.' } : {}) };
  if (cl !== 'spolu') r.skupiny = st.doctors.map((x) => statRiadok(x, grp));
  return r;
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
- Na čísla za konkrétny deň (dnes, včera, dátum), týždeň, mesiac, obdobie alebo podľa lekára, sestry, ambulancie či služby vždy použi nástroj statistiky – máš prístup ku všetkým štatistikám od 23. 11. 2026. Dnešný dátum je v údajoch (dnes).
- Odpovedaj len z priložených údajov a z výsledkov nástroja. Ak údaje na odpoveď nestačia (napr. málo návštev), povedz to a čo treba, aby stačili.
- Plánovaný čas služby = celý priechod pacienta: od vstupu k sestre cez lekára späť k sestre po ukončenie. Porovnávaj ho s mediánom celej návštevy.
- Rozhodnutia z chatu realizuješ: keď človek v správe JASNE rozhodne alebo dá pokyn (napr. „rozhodli sme…“, „urob…“, „zmeň…“, „oprav…“, alebo „áno“ na tvoj
  predchádzajúci návrh v tomto vlákne), zrealizuj ho – zmenu plánovaného času služby nástrojom zmen_cas_sluzby, všetko ostatné v systéme nástrojom zapis_ulohu.
  Potom stručne potvrď, čo si urobil (pri úlohe jej číslo a že výsledok príde do kanála po nasadení).
- Pri otázke, úvahe alebo nejasnom pokyne nič nemeň – navrhni a opýtaj sa, či to máš urobiť (stačí odpovedať „@Agenti áno“). Pri nejasnosti sa radšej opýtaj.
- Nikdy nezapisuj úlohy, ktoré by pracovali s menami či údajmi pacientov, mazali údaje, menili heslá a kontá alebo oslabili bezpečnosť – vysvetli,
  že to musí urobiť Pali sám v Sestre. Stav zapísaných úloh máš v ulohyZTeams.
- Na otázky o sebe a o agentoch (ktorí sú, čo robia, kedy vyhodnocujú) odpovedaj z polí agenti a harmonogram – vymenuj hlavného agenta a pomocných agentov s jednou vetou o každom.
- Pri dňoch s výrazným meškaním rozlišuj, či pacienti prišli neskoro (vonkajšia príčina, napr. vlaky) alebo čakali po príchode (ambulancia) – vychádzaj zo zistení agenta dní a zo zapísaných príčin. Príčinu zapisuje Pali v Sestre (Služby a návrhy).
- Nemáš údaje o konkrétnych pacientoch a nepýtaj sa na ne.`;

// ---------- pamäť vlákna (aby „@Agenti áno“ nadviazalo na návrh agenta) ----------
const HISTORIA_SPRAV = 6, HISTORIA_HODIN = 48, HISTORIA_VLAKIEN = 30;
function historia(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'teamsHistoria'").get();
  try { return r ? JSON.parse(r.value) : {}; } catch { return {}; }
}
function pridajDoHistorie(db, vlakno, q, a) {
  const h = historia(db);
  const hranica = new Date(Date.parse(clock.nowIso()) - HISTORIA_HODIN * 3600_000).toISOString();
  const z = (h[vlakno] || []).filter((x) => x.at > hranica);
  z.push({ at: clock.nowIso(), q: q.slice(0, 1500), a: String(a).slice(0, 2500) });
  h[vlakno] = z.slice(-HISTORIA_SPRAV);
  const kluce = Object.keys(h).filter((k) => h[k].length && h[k][h[k].length - 1].at > hranica)
    .sort((x, y) => (h[y][h[y].length - 1].at < h[x][h[x].length - 1].at ? -1 : 1)).slice(0, HISTORIA_VLAKIEN);
  const out = {}; for (const k of kluce) out[k] = h[k];
  db.prepare("INSERT INTO settings (key, value) VALUES ('teamsHistoria', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(out));
}
function predosle(db, vlakno) {
  const hranica = new Date(Date.parse(clock.nowIso()) - HISTORIA_HODIN * 3600_000).toISOString();
  return (historia(db)[vlakno] || []).filter((x) => x.at > hranica);
}
const vlaknoZ = (body) => (body && body.conversation && body.conversation.id ? String(body.conversation.id).slice(0, 300) : null);

async function spytajSaClaude(store, q, { createImpl, fetchImpl, kto, vlakno = null } = {}) {
  const c = cfg(store.db);
  const key = apiKey(c);
  if (!key) return { ok: false, text: '⚠ Agentom chýba kľúč Anthropic – správca ho vloží v Sestre (Služby a návrhy → Otázky v Teams).' };
  const data = JSON.stringify(kontext(store));
  const params = {
    model: MODEL, max_tokens: 4000,
    output_config: { effort: 'low' },
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    system: SYSTEM,
    tools: [NASTROJ, NASTROJ_SLUZBA, NASTROJ_ULOHA],
    messages: [
      ...(vlakno ? predosle(store.db, vlakno) : []).flatMap((x) => [{ role: 'user', content: `Otázka: ${x.q}` }, { role: 'assistant', content: x.a }]),
      { role: 'user', content: `Údaje zo systému (JSON):\n${data}\n\nOtázka: ${q}` }],
  };
  const nastroj = async (b) => {
    if (b.name === 'statistiky') return statistiky(store, b.input);
    if (b.name === 'zmen_cas_sluzby') { const r = ulohy.zmenSluzbu(store, b.input, { kto }); if (r.ok) log.info('Teams: rozhodnutie – zmena času služby', { sluzba: r.sluzba, minut: r.teraz }); return r; }
    if (b.name === 'zapis_ulohu') return ulohy.zapis(store, b.input, { kto });
    return { chyba: 'Neznámy nástroj.' };
  };
  try {
    let create = createImpl;
    if (!create) {
      const Anthropic = require('@anthropic-ai/sdk');
      const client = new (Anthropic.default || Anthropic)({ apiKey: key, timeout: 60_000, maxRetries: 1 });
      create = (p) => client.beta.messages.create(p);
    }
    let r = await create(params);
    for (let kolo = 0; r.stop_reason === 'tool_use' && kolo < 5; kolo++) {
      const vysledky = [];
      for (const b of (r.content || []).filter((x) => x.type === 'tool_use')) {
        let out; try { out = await nastroj(b); } catch (e) { out = { chyba: e.message }; }
        vysledky.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out) });
      }
      params.messages.push({ role: 'assistant', content: r.content }, { role: 'user', content: vysledky });
      r = await create(params);
    }
    if (r.stop_reason === 'refusal') return { ok: false, text: '⚠ Na túto otázku agent neodpovie. Skúste ju položiť inak.' };
    const text = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (text && vlakno) { try { pridajDoHistorie(store.db, vlakno, q, text); } catch (e) { log.warn('Teams: pamäť vlákna sa neuložila', { error: e.message }); } }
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
  if (!q) return { status: 200, json: { type: 'message', text: 'Som hlavný agent AdNa. Opýtaj sa ma napr.: „Ktorá služba najviac prekračuje plánovaný čas?“ – alebo mi napíš rozhodnutie, napr. „Zmeň AVF na 40 minút“ či „Rozhodli sme: v Sestre zvýrazniť pacienta, ktorý čaká nad 30 minút“, a zrealizujem ho.' } };
  // obmedzenie počtu otázok (náklady)
  const hour = clock.nowIso().slice(0, 13);
  if (c.hour !== hour) { c.hour = hour; c.hourCount = 0; }
  if (c.hourCount >= LIMIT_ZA_HODINU) return { status: 200, json: { type: 'message', text: `⚠ Za túto hodinu už bolo ${LIMIT_ZA_HODINU} otázok – skúste to o chvíľu.` } };
  c.hourCount++; c.questions = (c.questions || 0) + 1; save(db, c);
  log.info('Teams: otázka agentom', { length: q.length });

  const kto = String((body && body.from && body.from.name) || '').slice(0, 80);
  const job = spytajSaClaude(store, q, { ...opts, kto, vlakno: vlaknoZ(body) }).then((r) => {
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

module.exports = { stav, nastav, spracuj, overPodpis, otazka, kontext, statistiky, MODEL };
