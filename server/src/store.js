'use strict';
const { EventEmitter } = require('node:events');
const { tx } = require('./db');
const clock = require('./clock');
const printer = require('./printer');
const log = require('./log');

class AppError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (m) => new AppError(400, 'BAD_REQUEST', m);
const notFound = (m = 'Záznam neexistuje.') => new AppError(404, 'NOT_FOUND', m);
const conflict = (m) => new AppError(409, 'CONFLICT', m);

const DEFAULT_SETTINGS = {
  clinicName: 'AdNa',
  ticketPrefix: 'A',
  ticketDisplaySeconds: 15,
  soundEnabled: true,
  // 2026-11-17 (Pali): hlasitosť vyvolania na TV v % – signál sa dá zosilniť až na 200 %, hlas prehliadača najviac na 100 %
  soundVolume: 150,
  recentCount: 5,
  // v2 – obrazovka s TV programom
  queueCount: 8,            // koľko čísel „na rade“ ukáže TV
  onTimeMinutes: 3,         // odchýlka ± v minútach, ktorá sa ešte zobrazí ako „načas“
  longDelayMinutes: 30,     // od tohto meškania ukáže TV oznam „predĺžený výkon – ďakujeme za trpezlivosť“
  roomDelays: {},
  // v2.2: zoznam lekárov na výber (sestra môže zadať aj iné meno) – z mamkrcovezily.sk/nas-tim (2026-11-08)
  doctorList: ['MUDr. Pavel Staško, PhD., MHA, MPH', 'MUDr. Adela Czetöová', 'MUDr. Mária Kubíková, PhD.', 'MUDr. Filip Kúdela', 'MUDr. Dominik Kovaľ', 'MUDr. Veronika Roškovičová, PhD.'],           // { [roomId]: { minutes, text, at } } – hlásenie meškania od sestry; zruší sa pri ďalšom vyvolaní z pracoviska
  // 2026-11-17: zdravotné sestry na výber – z mamkrcovezily.sk/nas-tim (sestra môže zadať aj iné meno, napr. externistku)
  nurseList: ['Daniela Fetyková', 'Natália Kopčáková', 'PhDr. Mária Cibuľová', 'Bianka Sotáková'],
  // v3 – dizajn z Claude Design (2026-11-08): hlavička, informácie pre pacientov, počasie, sezónne témy
  screen: {
    title: 'Ambulancia cievnej chirurgie',
    address: 'AdNa s.r.o. · Krivá 17, Košice',
    phone: 'Call centrum 0918 216 905',
    // **tučné** = zvýraznené slovo
    info: [
      'Pripravte si **kartičku poistenca** a výmenný lístok od svojho lekára.',
      'Po vyvolaní čísla vstúpte do ambulancie do **2 minút**, inak bude číslo zaradené na koniec poradia.',
      'Objednaní pacienti majú **prednosť** v čase svojho termínu. Ďakujeme za trpezlivosť.',
      'Čas objednania je **orientačný** – je to čas, kedy idete k sestre na prvotné vyšetrenie. Poradie sa prispôsobuje priebehu ambulancie počas dňa.',
    ],
    weather: { enabled: true, city: 'Košice', lat: 48.72, lon: 21.26 },
    theme: 'auto',          // 'auto' = podľa kalendára (Vianoce 1. – 31. 12.), 'default', 'christmas'
    tvLabel: 'TV Antik',
  },
  // v3.1 – hlasové hlásenie po zvukovom signáli (Pali 2026-11-08): „Číslo dvadsaťpäť, ambulancia jedna“
  voice: { enabled: true, rate: 0.9, room: true, style: 'nahodne' },
  tvSource: '',             // adresa TV prehrávača vo vloženom okne (prázdne = zónu vyplní samostatné okno / box)
  news: {
    enabled: true,
    refreshMinutes: 10,
    maxAgeHours: 24,
    feeds: [
      { name: 'TASR', tag: 'Slovensko', url: 'https://www.teraz.sk/rss/slovensko.rss' },
      { name: 'Aktuality.sk', tag: 'Slovensko', url: 'https://www.aktuality.sk/rss/' },
      { name: 'SME', tag: 'Slovensko', url: 'https://www.sme.sk/rss-title' },
      { name: 'Denník N', tag: 'Slovensko', url: 'https://dennikn.sk/feed/' },
      { name: 'Pravda', tag: 'Slovensko', url: 'https://www.pravda.sk/rss/xml/' },
      { name: 'Korzár', tag: 'Košice', url: 'https://korzar.sme.sk/rss-title' },
      { name: 'BBC', tag: 'Svet', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
      { name: 'The Guardian', tag: 'Svet', url: 'https://www.theguardian.com/world/rss' },
    ],
    // Čakáreň ambulancie: titulky s týmito slovami (časť slova, bez ohľadu na veľkosť písmen) sa nezobrazia.
    exclude: ['vražd', 'zavraž', 'zomrel', 'zahynul', 'úmrt', 'mŕtv', 'samovražd', 'teror', 'streľb', 'znásiln', 'killed', 'dead', 'murder'],
  },
  ticketInstruction: 'Posaďte sa, prosím, a sledujte obrazovku v čakárni.',
  // 2026-12-02 (Pali): kiosk – pacient si vyberie, s čím prichádza, a podľa toho ide do radu ambulancií 1 a 2 (obrazovka 1),
  // na Ambulanciu č. 4 (hemoroidy) alebo na Ambulanciu č. 3 – USG (obrazovka 2). Kým je reasonsEnabled vypnuté, kiosk funguje ako doteraz.
  // target: 'tv:1' / 'tv:2' = spoločný rad danej obrazovky, 'room:<id>' = konkrétna ambulancia, 'name:<časť názvu>' = ambulancia podľa názvu.
  // Ak cieľová ambulancia dnes neordinuje (alebo nie je zapnutá), pacient ide do spoločného radu obrazovky 1.
  kiosk: {
    reasonsEnabled: false,
    // 2026-12-02 (Pali): pacient v kiosku zadá identifikátor = posledné 4 číslice rodného čísla, až potom dostane lístok.
    // Uloží sa ako identifikátor pacienta (vidí ho len personál, nikdy TV ani lístok) a po skončení dňa sa vymaže.
    askId: false,
    reasons: [
      { id: 'varixy', label: 'Kŕčové žily (varixy)', target: 'tv:1' },
      { id: 'nohy', label: 'Opuchy, bolesti alebo kŕče nôh', target: 'tv:1' },
      { id: 'rana', label: 'Rana alebo vred na nohe', target: 'tv:1' },
      { id: 'kontrola', label: 'Kontrola po zákroku', target: 'tv:1' },
      { id: 'hemoroidy', label: 'Hemoroidy', target: 'name:Ambulancia č. 4' },
      { id: 'usg', label: 'Ultrazvukové vyšetrenie (USG)', target: 'name:USG' },
      { id: 'ine', label: 'Iné – poradí sestra', target: 'tv:1' },
    ],
  },
  printer: {
    enabled: false, host: '', port: 9100,
    encoding: 'ascii',     // 'ascii' = bez diakritiky (funguje všade), 'cp852' = slovenské znaky
    codePage: 18,          // číslo kódovej stránky CP852 pre ESC t n (Epson: 18) – podľa manuálu tlačiarne
    cut: true, statusCheck: true, footer: '',
    connectTimeoutMs: 3000, statusTimeoutMs: 1500,
  },
};

const WORK_DAYS_FROM = '2026-11-23';   // 2026-12-01 (Pali): odpracované dni sa rátajú od ostrého štartu štatistík
const DEMO_ROOMS = ['Ambulancia č. 1', 'Ambulancia č. 2', 'USG pracovisko'];
const STATUS_TEXT = { waiting: 'Čaká', called: 'Vyvolaný', done: 'Ukončený', absent: 'Neprítomný' };

function clampInt(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`Hodnota „${name}“ musí byť celé číslo od ${min} do ${max}.`);
  return n;
}
function str(v, max, name, { allowEmpty = false } = {}) {
  if (typeof v !== 'string') throw bad(`Hodnota „${name}“ musí byť text.`);
  const s = v.trim();
  if (!allowEmpty && !s) throw bad(`Hodnota „${name}“ nesmie byť prázdna.`);
  if (s.length > max) throw bad(`Hodnota „${name}“ je príliš dlhá (max. ${max} znakov).`);
  return s;
}

/**
 * 2026-11-17 (Pali): typy pacientov v ponuke pri pridaní – zoradené podľa početnosti
 * (najviac pacientov s varixami, najmenej AVF). Na obrazovke v čakárni sa typ neukazuje.
 */
const PATIENT_TYPES = [
  'Vstupné vyšetrenie varixy', 'Kontrola varixy', 'Kontrola po OP varixy', 'Kontrola po CLaCS',
  'Vstupné angio', 'Kontrola angio', 'Kontrola po OP hemoroidy', 'AVF',
  // 2026-11-20 (Pali): nové výkony – v aplikácii Sestra majú modrý štítok
  'Vstup', 'Vstup hemoroidy', 'Kontrola hemoroidy', 'Pooperačná kontrola hemoroidy',
];

/**
 * 2026-11-30 (Pali): základné služby ambulancie s plánovaným časom celého priechodu pacienta (od vstupu cez sestru, lekára
 * a späť na ukončenie). Poisťovne (VŠZP, Dôvera, UNION) ani samoplatca sa nerozlišujú – služba je jedna, čas je rovnaký.
 * Ďalšie služby a časy mení správca v aplikácii (Služby a návrhy); tento zoznam sa do databázy doplní len raz.
 */
const BASE_SERVICES = [
  ['Vstupné vyšetrenie', 30],
  ['Vstupné vyšetrenie so záujmom o zákrok', 30],
  ['Vstupné vyšetrenie so záujmom o zákrok v ten istý deň', 45],
  ['Vstupné vyšetrenie pred vyhotovením AVF (dialyzačného prístupu)', 30],
];

/** Staré názvy tej istej služby – v štatistikách a u agentov sa počítajú pod novým názvom (2026-11-30, Pali). */
const SERVICE_ALIAS = { 'Vstup': 'Vstupné vyšetrenie' };

/**
 * 2026-11-27 (Pali): keď sestra ukončí pacienta, ktorý nebol u lekára, musí vybrať dôvod.
 * V udalosti „done“ sa ukladá id (note), pri „ine“ aj text („ine: …“). Poradie = poradie v ponuke.
 */
const DONE_REASONS = [
  // 2026-12-04 (Pali): pacient u lekára bol, len ho v systéme nikto nevyvolal / neprekliklo sa → započíta sa lekárovi ambulancie
  { id: 'zabudla', label: 'Bol u lekára – nevyvolali ho v systéme', hint: 'lekár ho vyšetril, len sa zabudlo prekliknúť; započíta sa lekárovi' },
  { id: 'omyl', label: 'Omyl', hint: 'zlé tlačidlo alebo iný pacient' },
  { id: 'len-sestra', label: 'Prišiel len k sestre', hint: 'odber, preväz, recept, papiere' },
  { id: 'odisiel', label: 'Pacient odišiel bez lekára', hint: 'nechcel čakať, prišlo mu zle…' },
  { id: 'lekar-netreba', label: 'Lekár ho nepotreboval vidieť', hint: 'rozhodol lekár' },
  { id: 'ine', label: 'Iný dôvod', hint: 'napíšte, aký' },
];
/**
 * 2026-11-30 (Pali): pacient mimo časových štatistík. Typicky ide pred zákrokom von počkať, aby sa stihol ďalší pacient –
 * jeho čakanie a časy by skreslili štatistiky a návrhy agentov. V počte pacientov ostáva, z časov (čakanie, meškanie,
 * u sestry, u lekára, celá návšteva) sa vynechá. Ukladá sa len príznak (tickets.stats_off = id dôvodu) – nič sa nemaže, dá sa vrátiť.
 */
const STATS_OFF_REASONS = [
  { id: 'zakrok', label: 'Odložený – čaká na zákrok', hint: 'šiel von počkať, aby sa stihol ďalší pacient' },
  { id: 'odlozeny', label: 'Odložený – iný dôvod', hint: 'čaká na výsledok, odber, lekára…' },
  { id: 'omyl', label: 'Chybný záznam', hint: 'omyl v klikaní, časy nesedia' },
  { id: 'ine', label: 'Iný dôvod', hint: 'napíšte, aký' },
];
const statsOffLabel = (v) => {
  if (!v) return null;
  const [id, ...rest] = String(v).split(':');
  const r = STATS_OFF_REASONS.find((x) => x.id === id.trim());
  const txt = rest.join(':').trim();
  return r ? (r.id === 'ine' && txt ? `${r.label}: ${txt}` : r.label) : String(v);
};
const doneReasonLabel = (note) => {
  if (!note) return null;
  const [id, ...rest] = String(note).split(':');
  const r = DONE_REASONS.find((x) => x.id === id.trim());
  if (!r) return null;
  const txt = rest.join(':').trim();
  return r.id === 'ine' && txt ? `${r.label}: ${txt}` : r.label;
};

class Store extends EventEmitter {
  constructor(db) {
    super();
    this.db = db;
    this.rev = 0;
    this.printing = new Map(); // ticketId -> Promise (prebiehajúca tlač)
    this.currentDay = clock.today();
    this.requireStaff = true; // 2026-12-01 (Pali): prvý pacient len pri zadanom personáli (testy to môžu vypnúť)
    this.seed();
    this.ensureServices();
    this.fixServices();
    this.clearOldStaffNotes();
  }

  seed() {
    const seeded = this.db.prepare("SELECT value FROM settings WHERE key = 'seeded'").get();
    if (seeded) return this.migrate();
    tx(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM rooms LIMIT 1').get()) {
        const DIR = ['right', 'left', ''];   // AdNa: č. 1 vpravo, č. 2 vľavo
        DEMO_ROOMS.forEach((n, i) => this.db.prepare('INSERT INTO rooms (name, sort_order, direction) VALUES (?, ?, ?)').run(n, i + 1, DIR[i] || ''));
      }
      this.db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', 'true')").run();
    });
  }

  /** Jednorazové úpravy uložených nastavení (každá sa vykoná len raz). */
  migrate() {
    const done = (k) => this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(k);
    const mark = (k) => this.db.prepare("INSERT INTO settings (key, value) VALUES (?, 'true')").run(k);
    // 2026-11-10: nová lekárka v zozname na výber (ak si ho personál už upravil, meno sa doplní na koniec)
    if (!done('mig-2026-11-10-roskovicova')) {
      tx(this.db, () => {
        const row = this.db.prepare("SELECT value FROM settings WHERE key = 'doctorList'").get();
        if (row) {
          let list = []; try { list = JSON.parse(row.value); } catch {}
          if (Array.isArray(list) && !list.some((n) => /Roškovičov/i.test(n))) {
            list.push('MUDr. Veronika Roškovičová, PhD.');
            this.db.prepare("UPDATE settings SET value = ? WHERE key = 'doctorList'").run(JSON.stringify(list));
          }
        }
        mark('mig-2026-11-10-roskovicova');
      });
    }
    // 2026-11-16: konto správcu sa volá „admin“ (predtým „personal“) – heslo aj relácie ostávajú
    if (!done('mig-2026-11-16-personal-na-admin')) {
      tx(this.db, () => {
        if (!this.db.prepare("SELECT 1 FROM users WHERE username = 'admin'").get()) this.db.prepare("UPDATE users SET username = 'admin' WHERE username = 'personal'").run();
        mark('mig-2026-11-16-personal-na-admin');
      });
    }
    // 2026-11-16: kontá lekárov podľa priezviska, zatiaľ BEZ hesla (prihlásiť sa nedá, kým ho správca nenastaví v Nastaveniach → Kontá)
    if (!done('mig-2026-11-16-konta-lekarov')) {
      tx(this.db, () => {
        const login = (full) => {
          const parts = String(full).split(',')[0].replace(/\b(MUDr|MVDr|Mgr|Bc|Ing|doc|prof|PhD|MHA|MPH)\.?/gi, ' ').trim().split(/\s+/);
          return String(parts[parts.length - 1] || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 30);
        };
        for (const name of this.getSettings().doctorList || []) {
          const un = login(name);
          if (un.length < 3) continue;
          if (this.db.prepare('SELECT 1 FROM users WHERE doctor_name = ? OR username = ?').get(name, un)) continue;
          this.db.prepare("INSERT INTO users (username, password_hash, role, created_at, doctor_name) VALUES (?, '!', 'staff', ?, ?)").run(un, clock.nowIso(), name);
          log.info('Vytvorené konto lekára bez hesla', { username: un });
        }
        mark('mig-2026-11-16-konta-lekarov');
      });
    }
    // 2026-11-10: štatistiky lekárov – dnešné vyvolania doplníme o lekára, ktorý je dnes zadaný v ambulancii
    if (!done('mig-2026-11-10-lekar-vo-vyvolani')) {
      tx(this.db, () => {
        const byRoom = this.doctorsToday();
        const upd = this.db.prepare(`UPDATE ticket_events SET doctor = ? WHERE doctor IS NULL AND type IN ('call','recall') AND room_id = ?
          AND ticket_id IN (SELECT id FROM tickets WHERE day = ?)`);
        for (const [roomId, name] of Object.entries(byRoom)) if (name) upd.run(name, Number(roomId), clock.today());
        mark('mig-2026-11-10-lekar-vo-vyvolani');
      });
    }
  }

  // ---------- služby (výkony) a plánované časy ----------
  /** Doplní služby do databázy: doterajšie typy pacienta (bez plánovaného času) a základné služby od Paliho (s časom). Raz. */
  ensureServices() {
    const key = 'mig-2026-11-30-sluzby';
    if (this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key)) return;
    tx(this.db, () => {
      const now = clock.nowIso();
      let sort = this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM services').get().m;
      const ins = this.db.prepare('INSERT OR IGNORE INTO services (name, planned_min, sort_order, created_at, planned_changed_at) VALUES (?, ?, ?, ?, ?)');
      for (const n of PATIENT_TYPES) ins.run(n, null, ++sort, now, null);
      for (const [n, m] of BASE_SERVICES) ins.run(n, m, ++sort, now, now);
      this.db.prepare("INSERT INTO settings (key, value) VALUES (?, 'true')").run(key);
    });
  }

  /**
   * 2026-11-30 (Pali): „Vstup“ je to isté ako „Vstupné vyšetrenie“ – z ponuky sa skryje a v štatistikách sa počíta spolu
   * (uložené údaje pacientov sa nemenia). „AVF“ je kontrola AVF – iná služba ako „pred vyhotovením AVF“, rovnaký čas 30 min.
   */
  fixServices() {
    const key = 'mig-2026-11-30-sluzby-2';
    if (this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key)) return;
    tx(this.db, () => {
      this.db.prepare("UPDATE services SET active = 0 WHERE name = 'Vstup'").run();
      this.db.prepare("UPDATE services SET planned_min = 30, planned_changed_at = ? WHERE name = 'AVF' AND planned_min IS NULL").run(clock.nowIso());
      this.db.prepare("INSERT INTO settings (key, value) VALUES (?, 'true')").run(key);
    });
  }

  listServices({ activeOnly = false } = {}) {
    const used = new Map(this.db.prepare('SELECT patient_type AS n, COUNT(*) AS c FROM tickets WHERE patient_type IS NOT NULL GROUP BY patient_type').all().map((r) => [r.n, r.c]));
    return this.db.prepare(`SELECT * FROM services ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort_order, id`).all()
      .map((r) => ({ id: r.id, name: r.name, plannedMin: r.planned_min ?? null, active: !!r.active, sortOrder: r.sort_order,
        plannedChangedAt: r.planned_changed_at || null, used: used.get(r.name) || 0 }));
  }

  /** Názvy aktívnych služieb – ponuka „Typ pacienta“ pre sestry. */
  patientTypes() { return this.db.prepare('SELECT name FROM services WHERE active = 1 ORDER BY sort_order, id').all().map((r) => r.name); }

  normPlannedMin(v) {
    if (v === null || v === '' || v === undefined) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 5 || n > 240) throw bad('Plánovaný čas služby musí byť celé číslo od 5 do 240 minút.');
    return n;
  }

  createService(b) {
    const name = String((b && b.name) || '').replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 80) throw bad('Názov služby musí mať 2 až 80 znakov.');
    if (this.db.prepare('SELECT 1 FROM services WHERE name = ?').get(name)) throw bad('Služba s týmto názvom už existuje.');
    const m = this.normPlannedMin(b && b.plannedMin);
    const sort = this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS m FROM services').get().m;
    const now = clock.nowIso();
    const id = Number(this.db.prepare('INSERT INTO services (name, planned_min, sort_order, created_at, planned_changed_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, m, sort, now, m != null ? now : null).lastInsertRowid);
    log.info('Pridaná služba', { name, plannedMin: m });
    this.changed('services');
    return { service: this.listServices().find((x) => x.id === id) };
  }

  /** Mení sa plánovaný čas, poradie a aktívnosť – názov nie (je uložený pri pacientoch v histórii a štatistikách). */
  updateService(id, b, source = 'správca') {
    const row = this.db.prepare('SELECT * FROM services WHERE id = ?').get(id);
    if (!row) throw notFound('Služba neexistuje.');
    const m = b && 'plannedMin' in b ? this.normPlannedMin(b.plannedMin) : row.planned_min;
    const active = b && 'active' in b ? (b.active ? 1 : 0) : row.active;
    let sort = row.sort_order;
    if (b && 'sortOrder' in b) { sort = Number(b.sortOrder); if (!Number.isInteger(sort) || sort < 0 || sort > 999) throw bad('Poradie musí byť číslo od 0 do 999.'); }
    const changedAt = m !== row.planned_min ? clock.nowIso() : row.planned_changed_at;
    this.db.prepare('UPDATE services SET planned_min = ?, active = ?, sort_order = ?, planned_changed_at = ? WHERE id = ?').run(m, active, sort, changedAt, id);
    if (m !== row.planned_min) log.info('Zmenený plánovaný čas služby', { name: row.name, from: row.planned_min, to: m, source });
    this.changed('services');
    return { service: this.listServices().find((x) => x.id === id) };
  }

  // ---------- nastavenia ----------
  getSettings() {
    const rows = this.db.prepare("SELECT key, value FROM settings WHERE key <> 'seeded'").all();
    const s = structuredClone(DEFAULT_SETTINGS);
    for (const r of rows) {
      try {
        const v = JSON.parse(r.value);
        if (r.key === 'printer') Object.assign(s.printer, v);
        else if (r.key === 'news') Object.assign(s.news, v);
        else if (r.key === 'voice') Object.assign(s.voice, v);
        else if (r.key === 'kiosk') Object.assign(s.kiosk, v);
        else if (r.key === 'screen') { const w = { ...s.screen.weather, ...(v.weather || {}) }; Object.assign(s.screen, v); s.screen.weather = w; }
        else if (r.key in s) s[r.key] = v;
      } catch {}
    }
    return s;
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object') throw bad('Chýbajú nastavenia.');
    const cur = this.getSettings();
    const next = structuredClone(cur);
    if ('clinicName' in patch) next.clinicName = str(patch.clinicName, 60, 'Názov');
    if ('ticketPrefix' in patch) {
      const p = str(patch.ticketPrefix, 2, 'Predpona čísla').toUpperCase();
      if (!/^[A-Z]{1,2}$/.test(p)) throw bad('Predpona čísla môže obsahovať 1 – 2 písmená bez diakritiky.');
      next.ticketPrefix = p;
    }
    if ('ticketDisplaySeconds' in patch) next.ticketDisplaySeconds = clampInt(patch.ticketDisplaySeconds, 5, 120, 'Čas zobrazenia čísla');
    if ('soundEnabled' in patch) next.soundEnabled = !!patch.soundEnabled;
    if ('soundVolume' in patch) next.soundVolume = clampInt(patch.soundVolume, 10, 200, 'Hlasitosť vyvolania (%)');
    if ('recentCount' in patch) next.recentCount = clampInt(patch.recentCount, 0, 10, 'Počet naposledy vyvolaných');
    if ('queueCount' in patch) next.queueCount = clampInt(patch.queueCount, 0, 15, 'Počet čísel na rade');
    if ('doctorList' in patch) {
      if (!Array.isArray(patch.doctorList) || patch.doctorList.length > 40) throw bad('Zoznam lekárov môže mať najviac 40 mien.');
      next.doctorList = [...new Set(patch.doctorList.map((n) => str(String(n), 60, 'Meno lekára', { allowEmpty: true })).filter(Boolean))];
    }
    if ('nurseList' in patch) {
      if (!Array.isArray(patch.nurseList) || patch.nurseList.length > 40) throw bad('Zoznam sestier môže mať najviac 40 mien.');
      next.nurseList = [...new Set(patch.nurseList.map((n) => str(String(n), 60, 'Meno sestry', { allowEmpty: true })).filter(Boolean))];
    }
    if ('longDelayMinutes' in patch) next.longDelayMinutes = clampInt(patch.longDelayMinutes, 10, 240, 'Hranica veľkého meškania');
    if ('onTimeMinutes' in patch) next.onTimeMinutes = clampInt(patch.onTimeMinutes, 0, 30, 'Tolerancia „načas“');
    if ('tvSource' in patch) {
      const u = str(patch.tvSource, 500, 'Adresa TV prehrávača', { allowEmpty: true });
      if (u && !/^https?:\/\/[^\s]+$/i.test(u)) throw bad('Adresa TV prehrávača musí začínať http:// alebo https://.');
      next.tvSource = u;
    }
    if (patch.news && typeof patch.news === 'object') {
      const n = patch.news, nn = next.news;
      if ('enabled' in n) nn.enabled = !!n.enabled;
      if ('refreshMinutes' in n) nn.refreshMinutes = clampInt(n.refreshMinutes, 2, 120, 'Obnova správ');
      if ('maxAgeHours' in n) nn.maxAgeHours = clampInt(n.maxAgeHours, 1, 168, 'Vek správ');
      if ('feeds' in n) {
        if (!Array.isArray(n.feeds) || n.feeds.length > 20) throw bad('Zoznam zdrojov správ môže mať najviac 20 položiek.');
        nn.feeds = n.feeds.map((f) => {
          const name = str(f && f.name, 40, 'Názov zdroja');
          const url = str(f && f.url, 500, 'Adresa zdroja');
          if (!/^https?:\/\/[^\s]+$/i.test(url)) throw bad(`Adresa zdroja „${name}“ musí začínať http:// alebo https://.`);
          const tag = f.tag ? str(String(f.tag), 20, 'Štítok zdroja', { allowEmpty: true }) : '';
          return tag ? { name, tag, url } : { name, url };
        });
      }
      if ('exclude' in n) {
        if (!Array.isArray(n.exclude) || n.exclude.length > 100) throw bad('Zoznam vylúčených slov je neplatný.');
        nn.exclude = n.exclude.map((w) => str(String(w), 40, 'Vylúčené slovo')).filter(Boolean);
      }
    }
    if (patch.screen && typeof patch.screen === 'object') {
      const c = patch.screen, ns = next.screen;
      if ('title' in c) ns.title = str(c.title, 60, 'Nadpis obrazovky', { allowEmpty: true });
      if ('address' in c) ns.address = str(c.address, 80, 'Adresa', { allowEmpty: true });
      if ('phone' in c) ns.phone = str(c.phone, 60, 'Telefón', { allowEmpty: true });
      if ('tvLabel' in c) ns.tvLabel = str(c.tvLabel, 40, 'Názov TV', { allowEmpty: true });
      if ('info' in c) {
        if (!Array.isArray(c.info) || c.info.length > 6) throw bad('Informácií pre pacientov môže byť najviac 6.');
        ns.info = c.info.map((t) => str(String(t), 220, 'Informácia pre pacientov', { allowEmpty: true })).filter(Boolean);
      }
      if ('theme' in c) { if (!['auto', 'default', 'christmas'].includes(c.theme)) throw bad('Neznáma téma obrazovky.'); ns.theme = c.theme; }
      if (c.weather && typeof c.weather === 'object') {
        const w = c.weather, nw = ns.weather;
        if ('enabled' in w) nw.enabled = !!w.enabled;
        if ('city' in w) nw.city = str(w.city, 40, 'Mesto', { allowEmpty: true });
        for (const [k, lo, hi] of [['lat', -90, 90], ['lon', -180, 180]]) if (k in w) {
          const n = Number(w[k]); if (!Number.isFinite(n) || n < lo || n > hi) throw bad('Neplatná zemepisná súradnica.'); nw[k] = n;
        }
      }
    }
    if (patch.voice && typeof patch.voice === 'object') {
      const v = patch.voice;
      if ('enabled' in v) next.voice.enabled = !!v.enabled;
      if ('room' in v) next.voice.room = !!v.room;
      if ('style' in v) { if (!['nahodne', 'kratke', 'prosimdo', 'nechsapacido', 'prosim', 'nechsapaci', 'pokracujte', 'prid', 'cakame', 'narade', 'ocakava', 'dakujeme', 'dobryden'].includes(v.style)) throw bad('Neznáme znenie hlásenia.'); next.voice.style = v.style; }
      if ('rate' in v) { const r = Number(v.rate); if (!(r >= 0.6 && r <= 1.4)) throw bad('Rýchlosť hlasu musí byť od 0,6 do 1,4.'); next.voice.rate = Math.round(r * 100) / 100; }
    }
    if ('ticketInstruction' in patch) next.ticketInstruction = str(patch.ticketInstruction, 120, 'Pokyn na lístku');
    if (patch.printer && typeof patch.printer === 'object') {
      const p = patch.printer, np = next.printer;
      if ('enabled' in p) np.enabled = !!p.enabled;
      if ('host' in p) {
        np.host = str(p.host, 100, 'Adresa tlačiarne', { allowEmpty: true });
        if (np.host && !/^[A-Za-z0-9.\-:]+$/.test(np.host)) throw bad('Adresa tlačiarne má neplatný tvar (napr. 192.168.1.50).');
      }
      if ('port' in p) np.port = clampInt(p.port, 1, 65535, 'Port tlačiarne');
      if ('encoding' in p) { if (!['ascii', 'cp852'].includes(p.encoding)) throw bad('Neznáme kódovanie.'); np.encoding = p.encoding; }
      if ('codePage' in p) np.codePage = clampInt(p.codePage, 0, 255, 'Kódová stránka');
      if ('cut' in p) np.cut = !!p.cut;
      if ('statusCheck' in p) np.statusCheck = !!p.statusCheck;
      if ('footer' in p) np.footer = str(p.footer, 120, 'Pätička lístka', { allowEmpty: true });
      if ('connectTimeoutMs' in p) np.connectTimeoutMs = clampInt(p.connectTimeoutMs, 500, 15000, 'Časový limit spojenia');
      if ('statusTimeoutMs' in p) np.statusTimeoutMs = clampInt(p.statusTimeoutMs, 200, 10000, 'Časový limit stavu');
    }
    if ('kiosk' in patch) next.kiosk = this.normKiosk(patch.kiosk, cur.kiosk);
    tx(this.db, () => {
      const up = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      for (const [k, v] of Object.entries(next)) up.run(k, JSON.stringify(v));
    });
    this.changed('settings');
    return next;
  }

  /** 2026-12-02: nastavenie výberu v kiosku (zoznam dôvodov návštevy a kam s nimi). */
  normKiosk(v, cur) {
    if (!v || typeof v !== 'object') throw bad('Chýba nastavenie kiosku.');
    const out = { ...cur };
    if ('reasonsEnabled' in v) out.reasonsEnabled = !!v.reasonsEnabled;
    if ('askId' in v) out.askId = !!v.askId;
    if ('reasons' in v) {
      if (!Array.isArray(v.reasons) || v.reasons.length > 12) throw bad('Kiosk môže ponúkať najviac 12 možností.');
      const ids = new Set();
      out.reasons = v.reasons.map((r, i) => {
        const label = str(r && r.label, 60, 'Názov možnosti v kiosku');
        let id = String((r && r.id) || '').trim().slice(0, 30) || 'd' + (i + 1);
        while (ids.has(id)) id += 'x';
        ids.add(id);
        const target = String((r && r.target) || 'tv:1');
        if (!/^(tv:[12]|room:\d+|name:.{1,60})$/.test(target)) throw bad(`Neplatný cieľ pre „${label}“.`);
        return { id, label, target };
      });
    }
    if (out.reasonsEnabled && !out.reasons.length) throw bad('Zapnutý výber v kiosku potrebuje aspoň jednu možnosť.');
    return out;
  }

  // ---------- ambulancie ----------
  roomRow(r) {
    return r ? { id: r.id, name: r.name, sortOrder: r.sort_order, active: !!r.active, direction: r.direction || '', screen: r.screen || 1 } : null;
  }
  listRooms({ activeOnly = false, screen = null } = {}) {
    return this.db.prepare(`SELECT * FROM rooms ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort_order, id`).all()
      .map((r) => this.roomRow(r)).filter((r) => screen == null || r.screen === screen);
  }
  getRoom(id) {
    return this.roomRow(this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(Number(id)));
  }
  /** Obrazovka (1 / 2), ku ktorej patrí ambulancia; neznáma ambulancia = 1. */
  screenOfRoom(id) {
    const r = id != null ? this.db.prepare('SELECT screen FROM rooms WHERE id = ?').get(Number(id)) : null;
    return (r && r.screen) || 1;
  }
  normScreen(v) {
    const n = v == null || v === '' ? 1 : Number(v);
    if (n !== 1 && n !== 2) throw bad('Obrazovka môže byť 1 alebo 2.');
    return n;
  }
  /**
   * 2026-12-02: kam pôjde pacient z kiosku podľa vybraného dôvodu → { homeRoomId, screen, label }.
   * Ambulancia, ktorá nie je zapnutá, dnes neordinuje alebo v nej nie je lekár, sa preskočí – pacient ide do spoločného radu obrazovky 1
   * („prioritne na Amb. 3“ – keď tam dnes nikto nie je, pacienta vezme Amb. 1 alebo 2).
   */
  kioskTarget(reasonId) {
    const k = this.getSettings().kiosk || {};
    const def = { homeRoomId: null, screen: 1, label: null };
    if (!k.reasonsEnabled || reasonId == null || reasonId === '') return def;
    const reason = (k.reasons || []).find((r) => r.id === String(reasonId));
    if (!reason) throw bad('Vyberte, prosím, s čím prichádzate.');
    const closed = this.roomsClosedToday(), doctors = this.doctorsToday();
    // ordinuje = zapnutá, dnes nie je „neordinuje“ a (ak sa vyžaduje) má zadaného lekára
    const open = this.listRooms({ activeOnly: true }).filter((r) => !closed.includes(r.id) && (!this.requireStaff || doctors[r.id]));
    const t = reason.target || 'tv:1';
    let room = null;
    if (t.startsWith('room:')) room = open.find((r) => r.id === Number(t.slice(5))) || null;
    else if (t.startsWith('name:')) { const q = t.slice(5).toLowerCase(); room = open.find((r) => r.name.toLowerCase().includes(q)) || null; }
    else if (t === 'tv:2' && open.some((r) => r.screen === 2)) return { homeRoomId: null, screen: 2, label: reason.label };
    if (room) return { homeRoomId: room.id, screen: room.screen, label: reason.label };
    return { ...def, label: reason.label };
  }

  // ---------- v2.2: lekár, ktorý dnes ordinuje v ambulancii (zadá sestra na začiatku dňa, dá sa meniť) ----------
  doctorsToday() {
    const raw = this.db.prepare("SELECT value FROM settings WHERE key = 'doctors'").get();
    let d = null; try { d = raw ? JSON.parse(raw.value) : null; } catch {}
    return d && d.day === clock.today() ? d.byRoom || {} : {};
  }
  setDoctor(roomId, name, userId) {
    const room = this.requireRoom(roomId);
    const n = str(name == null ? '' : String(name), 60, 'Lekár');
    if (n.length < 2) throw bad('Zadajte meno a priezvisko lekára (alebo iniciály).');
    const byRoom = { ...this.doctorsToday(), [room.id]: n };
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('doctors', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ day: clock.today(), byRoom }));
    log.info('Lekár v ambulancii', { room: room.name, userId });
    this.syncAssigned();
    this.reopenRoom(room.id);
    this.changed('doctors');
    return { doctors: byRoom };
  }
  // ---------- 2026-11-17 (Pali): sestra, ktorá dnes slúži v ambulancii (zadá sa ráno spolu s lekárom) ----------
  nursesToday() {
    const raw = this.db.prepare("SELECT value FROM settings WHERE key = 'nurses'").get();
    let d = null; try { d = raw ? JSON.parse(raw.value) : null; } catch {}
    return d && d.day === clock.today() ? d.byRoom || {} : {};
  }
  setNurse(roomId, name, userId) {
    const room = this.requireRoom(roomId);
    const n = str(name == null ? '' : String(name), 60, 'Sestra', { allowEmpty: true });
    const byRoom = { ...this.nursesToday() };
    if (n.length === 0) delete byRoom[room.id];
    else if (n.length < 2) throw bad('Zadajte meno sestry.');
    else byRoom[room.id] = n;
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('nurses', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ day: clock.today(), byRoom }));
    this.syncAssigned();
    log.info('Sestra v ambulancii', { room: room.name, userId });
    this.changed('nurses');
    return { nurses: byRoom };
  }

  // ---------- 2026-11-17 (Pali): „dnes v tejto ambulancii neordinuje nikto“ – ambulancia sa dnes nezobrazuje ----------
  roomsClosedToday() {
    const raw = this.db.prepare("SELECT value FROM settings WHERE key = 'roomsClosed'").get();
    let d = null; try { d = raw ? JSON.parse(raw.value) : null; } catch {}
    return d && d.day === clock.today() && Array.isArray(d.ids) ? d.ids : [];
  }
  saveRoomsClosed(ids) {
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('roomsClosed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ day: clock.today(), ids }));
  }
  setRoomClosed(roomId, closed, userId) {
    const room = this.requireRoom(roomId);
    const ids = this.roomsClosedToday().filter((x) => x !== room.id);
    if (closed) {
      const open = this.listRooms({ activeOnly: true }).filter((r) => r.id !== room.id && !ids.includes(r.id));
      if (!open.length) throw conflict('Aspoň jedna ambulancia musí ordinovať. Keď dnes už nevyšetrujete, použite tlačidlo „Ukončiť deň“.');
      ids.push(room.id);
      // dnešný lekár tejto ambulancie sa zruší, aby sa jeho meno nikde neukazovalo
      const byRoom = { ...this.doctorsToday() };
      const nurses = { ...this.nursesToday() };
      if (room.id in nurses) {
        delete nurses[room.id];
        this.db.prepare("INSERT INTO settings (key, value) VALUES ('nurses', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(JSON.stringify({ day: clock.today(), byRoom: nurses }));
      }
      if (room.id in byRoom) {
        delete byRoom[room.id];
        this.db.prepare("INSERT INTO settings (key, value) VALUES ('doctors', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(JSON.stringify({ day: clock.today(), byRoom }));
      }
    }
    this.syncAssigned();
    this.saveRoomsClosed(ids);
    log.info(closed ? 'Ambulancia dnes neordinuje' : 'Ambulancia dnes opäť ordinuje', { room: room.name, userId });
    this.changed('rooms');
    return { roomsClosed: ids };
  }
  /**
   * 2026-12-01 (Pali): „nemôže byť nezadaný lekár, stále musí byť niekto“ – pacienta do ambulancie nemožno pridať ani vyvolať
   * (ani poslať rovno k lekárovi), kým tam nie je dnes zadaný lekár. Inak by v štatistikách vznikol riadok „Lekár nebol zadaný“.
   * roomId = null (spoločný pacient, tablet) → stačí lekár v ktorejkoľvek ordinujúcej ambulancii.
   */
  requireDoctor(roomId, { kiosk = false, action = 'add', screen = null } = {}) {
    if (!this.requireStaff) return;
    const doctors = this.doctorsToday();
    if (roomId != null) {
      if (doctors[roomId]) return;
      const room = this.getRoom(roomId);
      throw new AppError(409, 'NO_STAFF', `${room ? room.name : 'Ambulancia'}: nie je zadaný lekár. ${action === 'call'
        ? 'Pred vyvolaním pacienta zadajte lekára tlačidlom „⚠ Zadať lekára“.'
        : 'Najprv zadajte lekára tlačidlom „⚠ Zadať lekára“, potom pridajte pacienta.'}`);
    }
    const closed = this.roomsClosedToday();
    // 2026-12-02: spoločný pacient druhej obrazovky potrebuje lekára v niektorej jej ambulancii (screen = null → ktorákoľvek)
    if (this.listRooms({ activeOnly: true, screen }).some((r) => !closed.includes(r.id) && doctors[r.id])) return;
    throw new AppError(409, 'NO_STAFF', kiosk
      ? 'Sestra ešte nezačala prijímať pacientov. Posaďte sa, prosím, a skúste to o chvíľu znova alebo sa obráťte na sestru.'
      : 'V žiadnej ambulancii nie je zadaný lekár. Najprv zadajte lekára tlačidlom „⚠ Zadať lekára“, potom pridajte pacienta.');
  }
  /** Keď sa do „zatvorenej“ ambulancie zadá lekár alebo z nej niekto vyvolá, dnes zas ordinuje. */
  reopenRoom(roomId) {
    const ids = this.roomsClosedToday();
    if (ids.includes(roomId)) { this.saveRoomsClosed(ids.filter((x) => x !== roomId)); this.changed('rooms'); }
  }

  // ---------- 2026-11-17 (Pali): „Ukončiť deň“ – dnes už nových pacientov neprijímame ----------
  // 2026-12-02 (Pali): každá sestra ukončuje svoju ambulanciu sama v dvoch krokoch:
  //   1) „Ukončiť prijímanie pacientov“ (intakeEnd, po ambulanciách) a 2) „Ukončiť deň“ so zápisom tržby (revenues).
  // Celý príjem (tablet nevydáva čísla, TV oznámi koniec) je ukončený, keď ho ukončili všetky ordinujúce ambulancie
  // – alebo starým spoločným prepínačom (dayEnd bez ambulancie).
  dayEndGlobal() {
    const raw = this.db.prepare("SELECT value FROM settings WHERE key = 'dayEnd'").get();
    let d = null; try { d = raw ? JSON.parse(raw.value) : null; } catch {}
    return d && d.day === clock.today() ? { at: d.at } : null;
  }
  intakeEnded() {
    const raw = this.db.prepare("SELECT value FROM settings WHERE key = 'intakeEnd'").get();
    let d = null; try { d = raw ? JSON.parse(raw.value) : null; } catch {}
    return d && d.day === clock.today() && d.rooms && typeof d.rooms === 'object' ? d.rooms : {};
  }
  saveIntakeEnded(rooms) {
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('intakeEnd', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ day: clock.today(), rooms }));
  }
  dayEnd() {
    const g = this.dayEndGlobal();
    if (g) return g;
    const ended = this.intakeEnded();
    const ids = Object.keys(ended).map(Number);
    if (!ids.length) return null;
    const closed = this.roomsClosedToday(), doctors = this.doctorsToday();
    // ordinujúce ambulancie: aktívne, dnes nezatvorené a so zadaným lekárom (alebo už ukončené)
    const working = this.listRooms({ activeOnly: true }).filter((r) => !closed.includes(r.id) && (doctors[r.id] || ids.includes(r.id)));
    if (!working.length || working.some((r) => !ids.includes(r.id))) return null;
    return { at: working.map((r) => ended[r.id].at).sort().pop() };
  }
  setDayEnd(ended, user, roomId) {
    if (roomId == null) {
      // starý spoločný prepínač (staršia verzia Sestry) – ukončí/obnoví príjem pre všetky ambulancie
      const v = ended ? { day: clock.today(), at: clock.nowIso() } : null;
      this.db.prepare("INSERT INTO settings (key, value) VALUES ('dayEnd', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(v));
      if (!ended) this.saveIntakeEnded({});
    } else {
      const room = this.requireRoom(roomId);
      const rooms = { ...this.intakeEnded() };
      if (ended) {
        if (!rooms[room.id]) rooms[room.id] = { at: clock.nowIso(), by: (user && user.username) || null };
      } else {
        if (this.revenueDoneToday()[room.id]) throw conflict(`${room.name}: deň je už ukončený so zápisom tržby. Tržbu môžete opraviť, príjem sa už neobnovuje.`);
        delete rooms[room.id];
        // obnovenie v jednej ambulancii zruší aj starý spoločný prepínač, inak by tablet ostal zastavený
        this.db.prepare("INSERT INTO settings (key, value) VALUES ('dayEnd', 'null') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
      }
      this.saveIntakeEnded(rooms);
      log.info(ended ? 'Príjem pacientov v ambulancii ukončený' : 'Príjem pacientov v ambulancii opäť otvorený', { room: room.name, user: user && user.username });
    }
    if (roomId == null) log.info(ended ? 'Príjem pacientov na dnes ukončený' : 'Príjem pacientov opäť otvorený', { user: user && user.username });
    this.changed('dayEnd');
    return { dayEnd: this.dayEnd(), intakeEnded: this.intakeEnded() };
  }

  // ---------- 2026-12-02 (Pali): tržby – zápis pri „Ukončiť deň“, evidencia pre správcu a manažéra ----------
  /** Suma v eurách („1 234,50“, 1234.5) → centy. Prázdne = 0, záporné či nezmyselné = chyba. */
  parseEuro(v, name) {
    if (v == null || v === '') return 0;
    if (typeof v === 'number') v = String(v);
    const t = String(v).replace(/[\s\u00a0€]/g, '').replace(',', '.');
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) throw bad(`${name}: zadajte sumu v eurách, napr. 1250 alebo 1250,50.`);
    return Math.round(Number(t) * 100);
  }
  revenueRow(day, roomId) {
    return this.db.prepare('SELECT * FROM revenues WHERE day = ? AND room_id = ?').get(day, roomId) || null;
  }
  revenueOut(r, shifts = null) {
    const e = (c) => Math.round(c) / 100;
    const o = { day: r.day, roomId: r.room_id, roomName: r.room_name, total: e(r.total), card: e(r.card), cash: e(r.cash), qr: e(r.qr), invoice: e(r.invoice || 0),
      note: r.note || '', nurse: r.nurse || null, doctor: r.doctor || null, closedBy: r.closed_by || null,
      // 2026-12-04 (Pali): minulý deň je ukončený vždy – aj keď sestra na konci dňa stlačila len „Ukončiť smenu“
      dayClosed: r.day_closed == null || !!r.day_closed || String(r.day) < clock.today(),
      shiftOnly: !r.day_closed,
      createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by };
    if (shifts) o.shifts = shifts.map((x) => this.shiftOut(x));
    return o;
  }
  /** Dnešné ukončenia dňa (bez súm) – pre Sestru: ktoré ambulancie už deň ukončili. */
  revenueDoneToday() {
    const out = {};
    for (const r of this.db.prepare('SELECT room_id, created_at, updated_at, created_by, closed_by FROM revenues WHERE day = ? AND day_closed = 1').all(clock.today()))
      out[r.room_id] = { at: r.created_at, updatedAt: r.updated_at, by: r.created_by, closedBy: r.closed_by || null };
    return out;
  }

  // ---------- 2026-12-02 (Pali): smeny – „ranná smena skončí, uzavrie pokladňu a poobedná pokračuje ďalej“ ----------
  // Uzávierka smeny zapíše tržbu smeny (revenue_shifts) bez ukončenia dňa: rad pacientov, tablet ani TV sa nemenia.
  // Tržba dňa (revenues) = súčet smien; „Ukončiť deň“ zapíše poslednú smenu a deň uzavrie.
  revenueShifts(day, roomId) {
    return this.db.prepare('SELECT * FROM revenue_shifts WHERE day = ? AND room_id = ? ORDER BY shift_no').all(String(day), Number(roomId));
  }
  shiftOut(x) {
    const e = (c) => Math.round(c) / 100;
    return { shiftNo: x.shift_no, total: e(x.total), card: e(x.card), cash: e(x.cash), qr: e(x.qr), invoice: e(x.invoice || 0), note: x.note || '',
      nurse: x.nurse || null, doctor: x.doctor || null, closedBy: x.closed_by || null,
      createdAt: x.created_at, createdBy: x.created_by, updatedAt: x.updated_at, updatedBy: x.updated_by };
  }
  /** Dnešné uzavreté smeny (bez súm) – pre Sestru. */
  shiftsToday() {
    const out = {};
    for (const x of this.db.prepare('SELECT room_id, shift_no, created_at, closed_by FROM revenue_shifts WHERE day = ? ORDER BY shift_no').all(clock.today()))
      (out[x.room_id] = out[x.room_id] || []).push({ shiftNo: x.shift_no, at: x.created_at, closedBy: x.closed_by || null });
    return out;
  }
  /** Spoločná kontrola súm z okna tržby (karta + hotovosť + QR = spolu, meno uzávierky). */
  revenueInput(b, { needName = true } = {}) {
    b = b || {};
    const total = this.parseEuro(b.total, 'Celková tržba');
    const card = this.parseEuro(b.card, 'Platobná karta');
    const cash = this.parseEuro(b.cash, 'Hotovosť');
    const qr = this.parseEuro(b.qr, 'QR kód');
    // 2026-12-02 (Pali): platba faktúrou so splatnosťou; staršie okno bez faktúry pošle nič = 0
    const invoice = b.invoice == null || b.invoice === '' ? 0 : this.parseEuro(b.invoice, 'Faktúra');
    if (b.total == null || b.total === '') throw bad('Zadajte celkovú tržbu (aj 0, keď sa nič neinkasovalo).');
    if (card + cash + qr + invoice !== total) {
      const f = (c) => (c / 100).toLocaleString('sk-SK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      throw bad(`Rozdelenie nesedí: karta + hotovosť + QR + faktúra = ${f(card + cash + qr + invoice)} €, celková tržba je ${f(total)} €.`);
    }
    const note = b.note == null ? '' : str(String(b.note), 300, 'Poznámka', { allowEmpty: true });
    const closedBy = b.closedBy == null || String(b.closedBy).trim() === '' ? null : str(String(b.closedBy).trim(), 80, 'Meno');
    if (needName && !closedBy) throw bad('Zadajte meno, kto robí uzávierku.');
    return { total, card, cash, qr, invoice, note, closedBy };
  }
  /** Prepočíta tržbu dňa ako súčet smien (v transakcii volajúceho). */
  syncDayFromShifts(day, room, { closeDay, now, who }) {
    const shifts = this.revenueShifts(day, room.id);
    const s = { total: 0, card: 0, cash: 0, qr: 0, invoice: 0 };
    for (const x of shifts) { s.total += x.total; s.card += x.card; s.cash += x.cash; s.qr += x.qr; s.invoice += x.invoice || 0; }
    const uniq = (k) => [...new Set(shifts.map((x) => x[k]).filter(Boolean))].join(', ') || null;
    const note = shifts.filter((x) => x.note).map((x) => `${x.shift_no}. smena: ${x.note}`).join('; ');
    const prev = this.revenueRow(day, room.id);
    const closed = closeDay ? 1 : (prev ? prev.day_closed : 0);
    if (prev) {
      this.db.prepare(`UPDATE revenues SET total = ?, card = ?, cash = ?, qr = ?, invoice = ?, note = ?, room_name = ?, nurse = ?, doctor = ?, closed_by = ?,
        day_closed = ?, updated_at = ?, updated_by = ? WHERE day = ? AND room_id = ?`)
        .run(s.total, s.card, s.cash, s.qr, s.invoice, note, room.name, uniq('nurse'), uniq('doctor'), uniq('closed_by'), closed, now, who, day, room.id);
    } else {
      this.db.prepare(`INSERT INTO revenues (day, room_id, room_name, total, card, cash, qr, invoice, note, nurse, doctor, closed_by, day_closed, created_at, created_by, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(day, room.id, room.name, s.total, s.card, s.cash, s.qr, s.invoice, note, uniq('nurse'), uniq('doctor'), uniq('closed_by'), closed, now, who, now, who);
    }
  }
  /** Zapíše novú smenu (shiftNo = null) alebo opraví existujúcu. */
  writeShift(day, room, v, { shiftNo = null, now, who, user = null }) {
    const nurse = this.nursesToday()[room.id] || (user && user.nurseName) || null;
    const doctor = this.doctorsToday()[room.id] || null;
    if (shiftNo == null) {
      const n = (this.db.prepare('SELECT MAX(shift_no) AS n FROM revenue_shifts WHERE day = ? AND room_id = ?').get(day, room.id).n || 0) + 1;
      this.db.prepare(`INSERT INTO revenue_shifts (day, room_id, room_name, shift_no, total, card, cash, qr, invoice, note, nurse, doctor, closed_by, created_at, created_by, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(day, room.id, room.name, n, v.total, v.card, v.cash, v.qr, v.invoice, v.note, nurse, doctor, v.closedBy, now, who, now, who);
      return n;
    }
    const r = this.db.prepare(`UPDATE revenue_shifts SET total = ?, card = ?, cash = ?, qr = ?, invoice = ?, note = ?, closed_by = COALESCE(?, closed_by), updated_at = ?, updated_by = ?
      WHERE day = ? AND room_id = ? AND shift_no = ?`).run(v.total, v.card, v.cash, v.qr, v.invoice, v.note, v.closedBy, now, who, day, room.id, Number(shiftNo));
    if (!r.changes) throw notFound('Táto smena neexistuje.');
    return Number(shiftNo);
  }
  /**
   * „Ukončiť smenu“ – uzávierka pokladne pri striedaní smien (napr. ranná → poobedná). Deň pokračuje:
   * pacienti v rade ostávajú, tablet vydáva čísla, TV sa nemení. Len dnes; po ukončení dňa už nie.
   * S `shiftNo` opraví už uzavretú smenu.
   */
  closeShift(roomId, b, user) {
    const day = clock.today();
    const room = this.getRoom(roomId);   // aj pokladňa bez vyvolávania (vypnutá ambulancia, napr. USG)
    if (!room) throw notFound('Ambulancia neexistuje.');
    b = b || {};
    const fix = b.shiftNo != null && b.shiftNo !== '';
    if (!fix && this.revenueDoneToday()[room.id]) throw conflict(`${room.name}: deň je už ukončený. Tržbu môžete opraviť.`);
    // 2026-12-04 (Pali): po „Ukončiť prijímanie“ už žiadna ďalšia smena nepríde – uzávierka je koniec dňa
    if (!fix && this.intakeEnded()[room.id]) return { ...this.saveRevenue(room.id, b, user), closedDay: true };
    const v = this.revenueInput(b, { needName: !fix });
    const now = clock.nowIso(), who = (user && user.username) || null;
    let n;
    tx(this.db, () => {
      n = this.writeShift(day, room, v, { shiftNo: fix ? b.shiftNo : null, now, who, user });
      this.syncDayFromShifts(day, room, { closeDay: false, now, who });
      this.db.prepare('INSERT INTO revenue_log (day, room_id, at, who, action, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run(day, room.id, now, who, fix ? `oprava ${n}. smeny` : `${n}. smena`, JSON.stringify({ total: v.total, card: v.card, cash: v.cash, qr: v.qr, invoice: v.invoice, note: v.note, closedBy: v.closedBy }));
    });
    log.info(fix ? 'Tržba smeny opravená' : 'Smena ukončená so zápisom tržby', { room: room.name, shift: n, user: who });
    this.changed('revenue');
    return { shiftNo: n, ...this.todayRevenue(room.id) };
  }
  /**
   * Zápis tržby ambulancie za deň. Sestra (today=true) len dnes; správca aj spätne.
   * Súčet karta + hotovosť + QR musí presne sedieť s celkovou tržbou.
   */
  saveRevenue(roomId, b, user, { day = null, admin = false } = {}) {
    // 2026-12-02 (Pali): keď sa dnes už uzavrela smena, „Ukončiť deň“ zapíše poslednú smenu a deň = súčet smien
    if (!admin && (!day || day === clock.today())) {
      const room = this.getRoom(roomId);
      const today = clock.today();
      if (room && this.revenueShifts(today, room.id).length) {
        b = b || {};
        const prevRow = this.revenueRow(today, room.id);
        const dayClosed = !!(prevRow && prevRow.day_closed);
        if (dayClosed) {
          // oprava po ukončení dňa: opraví sa zvolená smena (predvolene posledná)
          const last = this.revenueShifts(today, room.id).pop().shift_no;
          const r = this.closeShift(room.id, { ...b, shiftNo: b.shiftNo != null && b.shiftNo !== '' ? b.shiftNo : last }, user);
          return { revenue: r.revenue, shifts: r.shifts, shiftNo: r.shiftNo };
        }
        const v = this.revenueInput(b);
        const now = clock.nowIso(), who = (user && user.username) || null;
        let n;
        tx(this.db, () => {
          n = this.writeShift(today, room, v, { now, who, user });
          this.syncDayFromShifts(today, room, { closeDay: true, now, who });
          this.db.prepare('INSERT INTO revenue_log (day, room_id, at, who, action, data) VALUES (?, ?, ?, ?, ?, ?)')
            .run(today, room.id, now, who, `${n}. smena – ukončenie dňa`, JSON.stringify({ total: v.total, card: v.card, cash: v.cash, qr: v.qr, invoice: v.invoice, note: v.note, closedBy: v.closedBy }));
        });
        log.info('Deň ukončený so zápisom tržby poslednej smeny', { room: room.name, shift: n, user: who });
        const rooms = { ...this.intakeEnded() };
        if (!rooms[room.id]) { rooms[room.id] = { at: now, by: who }; this.saveIntakeEnded(rooms); }
        this.changed('dayEnd');
        this.changed('revenue');
        return { shiftNo: n, ...this.todayRevenue(room.id) };
      }
    }
    return this.saveDayRevenue(roomId, b, user, { day });
  }
  saveDayRevenue(roomId, b, user, { day = null } = {}) {
    const today = clock.today();
    day = day || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day)) || day > today) throw bad('Neplatný deň.');
    const room = this.getRoom(roomId);
    const prev = this.revenueRow(day, Number(roomId));
    if (!room && !prev) throw notFound('Ambulancia neexistuje.');
    b = b || {};
    const total = this.parseEuro(b.total, 'Celková tržba');
    const card = this.parseEuro(b.card, 'Platobná karta');
    const cash = this.parseEuro(b.cash, 'Hotovosť');
    const qr = this.parseEuro(b.qr, 'QR kód');
    // 2026-12-02 (Pali): platba faktúrou so splatnosťou; staršie okno bez faktúry pošle nič = 0
    const invoice = b.invoice == null || b.invoice === '' ? 0 : this.parseEuro(b.invoice, 'Faktúra');
    if (b.total == null || b.total === '') throw bad('Zadajte celkovú tržbu (aj 0, keď sa dnes nič neinkasovalo).');
    if (card + cash + qr + invoice !== total) {
      const f = (c) => (c / 100).toLocaleString('sk-SK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      throw bad(`Rozdelenie nesedí: karta + hotovosť + QR + faktúra = ${f(card + cash + qr + invoice)} €, celková tržba je ${f(total)} €.`);
    }
    const note = b.note == null ? '' : str(String(b.note), 300, 'Poznámka', { allowEmpty: true });
    // 2026-12-02 (Pali): kto uzávierku robí – meno potvrdí (alebo zmení) sestra v okne; správca pri oprave nemusí
    const closedBy = b.closedBy == null || String(b.closedBy).trim() === '' ? null : str(String(b.closedBy).trim(), 80, 'Meno');
    if (!closedBy && !(prev && prev.closed_by) && !(user && user.role === 'admin' && day !== today)) throw bad('Zadajte meno, kto robí uzávierku.');
    const now = clock.nowIso();
    const who = (user && user.username) || null;
    const roomName = room ? room.name : prev.room_name;
    const nurse = day === today ? (this.nursesToday()[room && room.id] || (user && user.nurseName) || null) : (prev && prev.nurse) || null;
    const doctor = day === today ? (this.doctorsToday()[room && room.id] || null) : (prev && prev.doctor) || null;
    tx(this.db, () => {
      if (prev) {
        this.db.prepare(`UPDATE revenues SET total = ?, card = ?, cash = ?, qr = ?, invoice = ?, note = ?, room_name = ?, nurse = COALESCE(?, nurse), doctor = COALESCE(?, doctor),
          closed_by = COALESCE(?, closed_by), updated_at = ?, updated_by = ? WHERE day = ? AND room_id = ?`).run(total, card, cash, qr, invoice, note, roomName, nurse, doctor, closedBy, now, who, day, prev.room_id);
      } else {
        this.db.prepare(`INSERT INTO revenues (day, room_id, room_name, total, card, cash, qr, invoice, note, nurse, doctor, closed_by, created_at, created_by, updated_at, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(day, room.id, roomName, total, card, cash, qr, invoice, note, nurse, doctor, closedBy, now, who, now, who);
      }
      this.db.prepare('INSERT INTO revenue_log (day, room_id, at, who, action, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run(day, Number(roomId), now, who, prev ? 'oprava' : 'zapis', JSON.stringify({ total, card, cash, qr, invoice, note, closedBy }));
    });
    log.info(prev ? 'Tržba opravená' : 'Deň ukončený so zápisom tržby', { room: roomName, day, user: who });
    // ukončenie dňa zahŕňa aj ukončenie prijímania pacientov v tejto ambulancii
    if (day === today && room) {
      const rooms = { ...this.intakeEnded() };
      if (!rooms[room.id]) { rooms[room.id] = { at: now, by: who }; this.saveIntakeEnded(rooms); }
      this.changed('dayEnd');
    }
    this.changed('revenue');
    return { revenue: this.revenueOut(this.revenueRow(day, Number(roomId))) };
  }
  todayRevenue(roomId) {
    const r = this.revenueRow(clock.today(), Number(roomId));
    const shifts = this.revenueShifts(clock.today(), roomId);
    return { revenue: r ? this.revenueOut(r, shifts) : null, shifts: shifts.map((x) => this.shiftOut(x)) };
  }
  deleteRevenue(day, roomId, user) {
    const r = this.revenueRow(String(day), Number(roomId));
    if (!r) throw notFound('Záznam tržby neexistuje.');
    tx(this.db, () => {
      this.db.prepare('DELETE FROM revenues WHERE day = ? AND room_id = ?').run(r.day, r.room_id);
      this.db.prepare('DELETE FROM revenue_shifts WHERE day = ? AND room_id = ?').run(r.day, r.room_id);
      this.db.prepare('INSERT INTO revenue_log (day, room_id, at, who, action, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run(r.day, r.room_id, clock.nowIso(), (user && user.username) || null, 'zmazanie', JSON.stringify({ total: r.total, card: r.card, cash: r.cash, qr: r.qr, invoice: r.invoice || 0, note: r.note }));
    });
    log.info('Záznam tržby zmazaný', { room: r.room_name, day: r.day, user: user && user.username });
    this.changed('revenue');
    return { ok: true };
  }
  /** Evidencia tržieb za obdobie: záznamy, súčty po dňoch, po ambulanciách a spolu (sumy v eurách). */
  revenues(from, to) {
    const today = clock.today();
    const re = /^\d{4}-\d{2}-\d{2}$/;
    to = re.test(String(to)) ? String(to) : today;
    from = re.test(String(from)) ? String(from) : to.slice(0, 8) + '01';
    if (from > to) throw bad('Začiatok obdobia je po jeho konci.');
    const rows = this.db.prepare('SELECT * FROM revenues WHERE day BETWEEN ? AND ? ORDER BY day DESC, room_name').all(from, to);
    const shiftMap = new Map();
    for (const x of this.db.prepare('SELECT * FROM revenue_shifts WHERE day BETWEEN ? AND ? ORDER BY shift_no').all(from, to)) {
      const k = x.day + ':' + x.room_id; if (!shiftMap.has(k)) shiftMap.set(k, []); shiftMap.get(k).push(x);
    }
    const e = (c) => Math.round(c) / 100;
    const sum = () => ({ total: 0, card: 0, cash: 0, qr: 0, invoice: 0, entries: 0 });
    const add = (a, r) => { a.total += r.total; a.card += r.card; a.cash += r.cash; a.qr += r.qr; a.invoice += r.invoice || 0; a.entries++; };
    const out = (a) => ({ total: e(a.total), card: e(a.card), cash: e(a.cash), qr: e(a.qr), invoice: e(a.invoice), entries: a.entries });
    const total = sum(), byDay = new Map(), byRoom = new Map();
    for (const r of rows) {
      add(total, r);
      if (!byDay.has(r.day)) byDay.set(r.day, { day: r.day, s: sum(), rooms: [] });
      add(byDay.get(r.day).s, r); byDay.get(r.day).rooms.push(this.revenueOut(r, shiftMap.get(r.day + ':' + r.room_id) || []));
      if (!byRoom.has(r.room_id)) byRoom.set(r.room_id, { roomId: r.room_id, roomName: r.room_name, s: sum() });
      add(byRoom.get(r.room_id).s, r);
    }
    // ambulancie, ktoré v daný deň ordinovali (mali pacientov), ale tržbu nemajú zapísanú
    const missing = [];
    const seen = new Set(rows.map((r) => r.day + ':' + r.room_id));
    for (const m of this.db.prepare(`SELECT DISTINCT t.day, e.room_id, rm.name FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      LEFT JOIN rooms rm ON rm.id = e.room_id WHERE t.day BETWEEN ? AND ? AND t.day >= '2026-12-02' AND e.type = 'call' AND e.room_id IS NOT NULL
      ORDER BY t.day DESC`).all(from, to)) {
      if (!seen.has(m.day + ':' + m.room_id)) missing.push({ day: m.day, roomId: m.room_id, roomName: m.name || 'Zmazaná ambulancia', today: m.day === today });
    }
    // 2026-12-02 (Pali): od dnes 3 pokladne – súčty spolu aj po týždňoch (pondelok) a mesiacoch
    const period = (key) => { const m = new Map(); for (const r of rows) { const k = key(r.day); if (!m.has(k)) m.set(k, sum()); add(m.get(k), r); }
      return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, a]) => ({ key: k, ...out(a) })); };
    const monday = (d) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); };
    const nDays = byDay.size;
    return { from, to, total: out(total), avgPerDay: nDays ? e(Math.round(total.total / nDays)) : null, daysWithRevenue: nDays,
      weeks: period(monday), months: period((d) => d.slice(0, 7)),
      days: [...byDay.values()].map((d) => ({ day: d.day, ...out(d.s), rooms: d.rooms })),
      rooms: [...byRoom.values()].map((x) => ({ roomId: x.roomId, roomName: x.roomName, ...out(x.s) })).sort((a, b) => a.roomName.localeCompare(b.roomName, 'sk')),
      missing };
  }
  revenueLog(day, roomId) {
    return this.db.prepare('SELECT at, who, action, data FROM revenue_log WHERE day = ? AND room_id = ? ORDER BY id').all(String(day), Number(roomId))
      .map((x) => { let d = {}; try { d = JSON.parse(x.data); } catch {} const e = (c) => (c == null ? null : c / 100);
        return { at: x.at, who: x.who, action: x.action, total: e(d.total), card: e(d.card), cash: e(d.cash), qr: e(d.qr), invoice: d.total == null ? null : e(d.invoice || 0), note: d.note || '', closedBy: d.closedBy || null }; });
  }

  // ---------- v2.3: mimoriadny oznam pre celú čakáreň ----------
  announcement() {
    const raw = this.db.prepare("SELECT value FROM settings WHERE key = 'announcement'").get();
    let a = null; try { a = raw ? JSON.parse(raw.value) : null; } catch {}
    return a && a.text ? a : null;
  }
  setAnnouncement(text, user) {
    const t = text == null ? '' : str(String(text), 300, 'Oznam', { allowEmpty: true });
    const a = t ? { text: t, at: clock.nowIso(), id: Date.now() } : null;
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('announcement', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(a));
    log.info(a ? 'Mimoriadny oznam zapnutý' : 'Mimoriadny oznam zrušený', { user: user && user.username });
    this.changed('announcement');
    return { announcement: a };
  }

  /** Údaje pre TV o ambulancii: meno lekára a sestry (ak sú zadané) a smer šípky. */
  roomDisplay(roomId) {
    const r = roomId != null ? this.getRoom(roomId) : null;
    if (!r) return { doctorName: null, nurseName: null, direction: '' };
    return { doctorName: this.doctorsToday()[r.id] || null, nurseName: this.nursesToday()[r.id] || null, direction: r.direction };
  }
  createRoom(b) {
    const name = str(b?.name, 60, 'Názov ambulancie');
    const max = this.db.prepare('SELECT COALESCE(MAX(sort_order),0) AS m FROM rooms').get().m;
    const sort = b?.sortOrder != null ? clampInt(b.sortOrder, 0, 999, 'Poradie') : max + 1;
    const id = Number(this.db.prepare('INSERT INTO rooms (name, sort_order, active, screen) VALUES (?,?,?,?)').run(name, sort, b?.active === false ? 0 : 1, this.normScreen(b?.screen)).lastInsertRowid);
    this.changed('rooms');
    return this.getRoom(id);
  }
  updateRoom(id, b) {
    const r = this.getRoom(id);
    if (!r) throw notFound('Ambulancia neexistuje.');
    const name = b?.name != null ? str(b.name, 60, 'Názov ambulancie') : r.name;
    const sort = b?.sortOrder != null ? clampInt(b.sortOrder, 0, 999, 'Poradie') : r.sortOrder;
    const active = b?.active != null ? (b.active ? 1 : 0) : (r.active ? 1 : 0);
    const dir = b?.direction != null ? String(b.direction) : r.direction;
    if (!['', 'right', 'left', 'straight'].includes(dir)) throw bad('Neplatný smer.');
    const screen = b?.screen != null ? this.normScreen(b.screen) : r.screen;
    if (!active && this.listRooms({ activeOnly: true }).filter((x) => x.id !== r.id).length === 0) throw conflict('Musí zostať aspoň jedna aktívna ambulancia.');
    this.db.prepare('UPDATE rooms SET name = ?, sort_order = ?, active = ?, direction = ?, screen = ? WHERE id = ?').run(name, sort, active, dir, screen, r.id);
    this.changed('rooms');
    return this.getRoom(r.id);
  }
  /**
   * 2026-12-02 (Pali): „Zapnúť druhú čakáreň“ – ambulancie 2. poschodia na druhej obrazovke (TV 2).
   * 2026-12-04 (Pali): číslovanie – Ambulancia č. 3 = USG (z existujúceho „USG pracovisko“ sa stane „Ambulancia č. 3 (USG)“),
   * Ambulancia č. 4 = výkony vrátane hemoroidov (založí sa alebo zapne).
   * Opakované spustenie nič nepokazí. História ostáva (mení sa len názov, obrazovka, poradie a príznak aktívna).
   */
  enableSecondScreen() {
    const out = tx(this.db, () => {
      const all = this.db.prepare('SELECT * FROM rooms ORDER BY sort_order, id').all();
      const max = all.reduce((m, r) => Math.max(m, r.sort_order), 0);
      const usg = all.find((r) => /USG/i.test(r.name)) || all.find((r) => /ambulancia\s*č?\.?\s*3\b/i.test(r.name));
      const a4 = all.find((r) => r !== usg && /ambulancia\s*č?\.?\s*4\b/i.test(r.name));
      // poradie: Ambulancia č. 3 (USG), potom Ambulancia č. 4
      const s3 = usg ? Math.max(usg.sort_order, 3) : max + 1;
      if (usg) this.db.prepare(`UPDATE rooms SET name = CASE WHEN name LIKE '%Ambulancia%3%' THEN name ELSE 'Ambulancia č. 3 (USG)' END, active = 1, screen = 2,
        sort_order = ? WHERE id = ?`).run(s3, usg.id);
      else this.db.prepare("INSERT INTO rooms (name, sort_order, active, screen, direction) VALUES ('Ambulancia č. 3 (USG)', ?, 1, 2, '')").run(s3);
      if (a4) this.db.prepare('UPDATE rooms SET active = 1, screen = 2, sort_order = MAX(sort_order, ?) WHERE id = ?').run(s3 + 1, a4.id);
      else this.db.prepare("INSERT INTO rooms (name, sort_order, active, screen, direction) VALUES ('Ambulancia č. 4', ?, 1, 2, '')").run(s3 + 1);
      return this.listRooms({ activeOnly: true, screen: 2 });
    });
    log.info('Druhá čakáreň zapnutá', { rooms: out.map((r) => r.name).join(', ') });
    this.changed('rooms');
    return { rooms: out };
  }
  deleteRoom(id) {
    const r = this.getRoom(id);
    if (!r) throw notFound('Ambulancia neexistuje.');
    if (this.listRooms({ activeOnly: true }).filter((x) => x.id !== r.id).length === 0) throw conflict('Musí zostať aspoň jedna aktívna ambulancia.');
    const used = this.db.prepare('SELECT 1 FROM tickets WHERE room_id = ? LIMIT 1').get(r.id);
    if (used) {
      // Ambulancia je v histórii – len ju deaktivujeme, aby história ostala čitateľná.
      this.db.prepare('UPDATE rooms SET active = 0 WHERE id = ?').run(r.id);
    } else {
      this.db.prepare('DELETE FROM rooms WHERE id = ?').run(r.id);
    }
    this.changed('rooms');
    return { deleted: !used, deactivated: !!used };
  }

  // ---------- čísla ----------
  /**
   * withNote = true len pre prihlásený personál (sestry, lekári, správca): identifikátor a typ pacienta.
   * Obrazovka v čakárni ani tablet ich nikdy nedostanú.
   */
  rowToTicket(t, withNote = false) {
    if (!t) return null;
    const out = {
      id: t.id, code: t.code, day: t.day, seq: t.seq, status: t.status, statusText: STATUS_TEXT[t.status],
      createdAt: t.created_at, calledAt: t.called_at, finishedAt: t.finished_at, callCount: t.call_count,
      roomId: t.room_id, roomName: t.room_name ?? null, version: t.version,
      plannedAt: t.planned_at ?? null, source: t.source || 'kiosk',
      homeRoomId: t.home_room_id ?? null, homeRoomName: t.home_room_name ?? null,
      screen: t.screen || 1, visitReason: t.visit_reason ?? null,   // 2026-12-02: obrazovka spoločného pacienta a výber v kiosku
      stage: t.stage || 'nurse', toDoctorAt: t.to_doctor_at ?? null, finalAt: t.final_at ?? null,
      statsOff: t.stats_off ?? null, statsOffLabel: statsOffLabel(t.stats_off), // 2026-11-30: mimo časových štatistík (odložený pacient)
      nurseCalledAt: t.nurse_called_at ?? null, // 2026-11-18: kedy pacienta (prvýkrát) vyvolala sestra – zobrazuje sa v rade k lekárovi
      wasAtDoctor: t.was_at_doctor == null ? this.wasAtDoctor(t.id) : !!t.was_at_doctor, // 2026-11-27: ukončenie bez lekára vyžaduje dôvod
      print: { status: t.print_status, message: t.print_message, attempts: t.print_attempts, printedAt: t.printed_at },
    };
    if (withNote) { out.staffNote = t.staff_note ?? null; out.patientType = t.patient_type ?? null; }
    return out;
  }
  getTicketRow(id) {
    return this.db.prepare(`SELECT t.*, r.name AS room_name, h.name AS home_room_name, (SELECT MIN(e.at) FROM ticket_events e WHERE e.ticket_id = t.id AND e.type = 'call' AND (e.stage = 'nurse' OR e.stage IS NULL)) AS nurse_called_at, EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND ((e.type IN ('call','recall') AND e.stage = 'doctor')
      OR (e.type = 'to_doctor' AND e.note = 'priamo') OR e.type = 'to_final')) AS was_at_doctor FROM tickets t LEFT JOIN rooms r ON r.id = t.room_id LEFT JOIN rooms h ON h.id = t.home_room_id WHERE t.id = ?`).get(Number(id));
  }
  getTicket(id, withNote = false) { return this.rowToTicket(this.getTicketRow(id), withNote); }

  /** Identifikátor od sestry: voľný text do 60 znakov; prázdny = žiadny. Do logov ani udalostí sa nezapisuje. */
  normStaffNote(v) {
    if (v == null) return null;
    const s = str(String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' '), 60, 'Identifikátor', { allowEmpty: true });
    return s || null;
  }

  /** Identifikátor platí len v deň návštevy – zo starších dní sa vymaže (údaj o pacientovi sa zbytočne neuchováva). */
  clearOldStaffNotes() {
    this.db.prepare('UPDATE tickets SET staff_note = NULL WHERE day < ? AND staff_note IS NOT NULL').run(clock.today());
  }

  /** Typ pacienta z ponuky; prázdny = nezadaný. */
  normPatientType(v) {
    if (v == null || v === '') return null;
    if (!this.db.prepare('SELECT 1 FROM services WHERE name = ?').get(v)) throw bad('Neznámy typ pacienta – vyberte ho z ponuky.');
    return v;
  }

  /**
   * 2026-11-17 (Pali): sestra dopíše k číslu identifikátor a/alebo typ pacienta (aj k vyvolanému či ukončenému z dneška).
   * Mení sa len to, čo je v tele požiadavky.
   */
  setStaffNote(ticketId, b, userId) {
    const row = this.getTicketRow(ticketId);
    this.requireToday(row);
    const clean = b && 'staffNote' in b ? this.normStaffNote(b.staffNote) : row.staff_note;
    const type = b && 'patientType' in b ? this.normPatientType(b.patientType) : row.patient_type;
    this.db.prepare('UPDATE tickets SET staff_note = ?, patient_type = ?, version = version + 1 WHERE id = ?').run(clean, type, row.id);
    this.changed('tickets');
    return { ticket: this.getTicket(row.id, true) };
  }

  formatCode(prefix, seq) { return prefix + String(seq).padStart(3, '0'); }

  /** Registrácia pacienta – idempotentná podľa requestId. */
  async register(requestId, deviceId, reasonId, patientId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw bad('Chýba alebo je neplatný identifikátor požiadavky.');
    const dev = typeof deviceId === 'string' ? deviceId.slice(0, 60) : null;
    const settings = this.getSettings();
    const ended = this.dayEnd();
    const res = tx(this.db, () => {
      const ex = this.db.prepare('SELECT id FROM tickets WHERE request_id = ?').get(requestId);
      if (ex) return { id: ex.id, duplicate: true };
      if (ended) throw new AppError(409, 'DAY_ENDED', 'Príjem pacientov je na dnes ukončený. Obráťte sa, prosím, na sestru.');
      // 2026-12-02: výber v kiosku (ak je zapnutý) určí ambulanciu alebo obrazovku; bez výberu ako doteraz (spoločný, obrazovka 1)
      const target = this.kioskTarget(reasonId);
      // 2026-12-02 (Pali): identifikátor z kiosku – posledné 4 číslice rodného čísla (len keď je zapnutý)
      let ident = null;
      if (settings.kiosk && settings.kiosk.askId) {
        ident = String(patientId == null ? '' : patientId).replace(/\s+/g, '');
        if (!/^\d{4}$/.test(ident)) throw new AppError(400, 'BAD_ID', 'Zadajte, prosím, posledné 4 číslice svojho rodného čísla.');
      }
      if (target.homeRoomId != null) this.requireDoctor(target.homeRoomId, { kiosk: true });
      else this.requireDoctor(null, { kiosk: true, screen: target.label ? target.screen : null });
      const day = clock.today();
      const { last_seq: seq } = this.db.prepare(`INSERT INTO day_counters (day, last_seq) VALUES (?, 1)
        ON CONFLICT(day) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq`).get(day);
      const now = clock.nowIso();
      const id = Number(this.db.prepare(`INSERT INTO tickets (day, seq, code, status, created_at, request_id, device_id, print_status, home_room_id, screen, visit_reason, staff_note)
        VALUES (?, ?, ?, 'waiting', ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(day, seq, this.formatCode(settings.ticketPrefix, seq), now, requestId, dev,
        target.homeRoomId, target.screen === 2 ? 2 : null, target.label, ident).lastInsertRowid);
      this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at) VALUES (?, 'created', ?)").run(id, now);
      return { id, duplicate: false };
    });
    if (!res.duplicate) this.changed('tickets');
    let row = this.getTicketRow(res.id);
    let print;
    if (this.printing.has(row.id)) {
      print = await this.printing.get(row.id);
    } else if (!res.duplicate || row.print_status === 'failed' || row.print_status === 'pending') {
      print = await this.print(row.id, { reprint: false });
    } else {
      print = { status: row.print_status, message: row.print_message };
    }
    row = this.getTicketRow(res.id);
    const t = this.rowToTicket(row);
    return { duplicate: res.duplicate, ticket: { id: t.id, code: t.code, day: t.day, createdAt: t.createdAt }, print: { status: print.status, message: print.message } };
  }

  /** Označenie, ktoré pacientovi pridelí sestra: 1 – 6 písmen a/alebo číslic (napr. 7, A, AB, K12, 12B). */
  normCard(v) {
    const c = String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '');
    if (!/^[\p{Lu}\d]{1,6}$/u.test(c)) throw bad('Zadajte číslo alebo písmeno pacienta: 1 – 6 písmen a číslic bez medzier a znakov (napr. 7, A, K12).');
    return c;
  }
  /** „HH:MM“ (alebo „H.MM“, „HHMM“) → ISO v UTC pre dnešný deň. null = bez plánovaného času. */
  parsePlanned(v, day) {
    if (v == null || v === '') return null;
    const m = String(v).trim().match(/^(\d{1,2})[:.]?(\d{2})$/);
    if (!m || +m[1] > 23 || +m[2] > 59) throw bad('Plánovaný čas zadajte v tvare HH:MM, napr. 9:30.');
    return clock.localToIso(day, `${m[1].padStart(2, '0')}:${m[2]}`);
  }

  /**
   * v2 – sestra dá pacientovi kartičku s číslom a zaradí ho do zoznamu s plánovaným časom vyšetrenia.
   * Rovnaká kartička nemôže byť v jeden deň súčasne medzi čakajúcimi/vyvolanými dvakrát.
   */
  /** 2026-11-18 (Pali): kam pacient z čakárne ide – 'nurse' = najprv k sestre (predvolené), 'doctor' = rovno k lekárovi. */
  normStage(v) {
    if (v == null || v === '') return 'nurse';
    if (v !== 'nurse' && v !== 'doctor') throw bad('Neznáma voľba – vyberte „k sestre“ alebo „k lekárovi“.');
    return v;
  }

  registerCard(cardNo, plannedTime, userId, roomId, staffNote, patientType, stage, screen) {
    const code = this.normCard(cardNo);
    const stg = this.normStage(stage);
    const note = this.normStaffNote(staffNote);
    const type = this.normPatientType(patientType);
    const day = clock.today();
    const planned = this.parsePlanned(plannedTime, day);
    const home = roomId != null && roomId !== '' ? this.requireRoom(roomId).id : null;
    // 2026-12-02: spoločný pacient („Ktorákoľvek“) patrí k obrazovke ambulancie, z ktorej ho sestra pridala (1 = Amb. 1, 2)
    const scr = home == null ? this.normScreen(screen) : null;
    const id = tx(this.db, () => {
      // označenie musí byť jedinečné naprieč pracoviskami – TV je spoločná
      const dup = this.db.prepare(`SELECT t.code, t.status, h.name AS home FROM tickets t LEFT JOIN rooms h ON h.id = t.home_room_id
        WHERE t.day = ? AND t.code = ? AND t.status IN ('waiting','called')`).get(day, code);
      if (dup) throw conflict(`Označenie ${code} je už v zozname${dup.home ? ` (${dup.home})` : ''} – ${STATUS_TEXT[dup.status]}. Zvoľte iné, alebo najprv pacienta označte ako ukončeného.`);
      this.requireDoctor(home, { screen: home == null && scr === 2 ? 2 : null });
      const { last_seq: seq } = this.db.prepare(`INSERT INTO day_counters (day, last_seq) VALUES (?, 1)
        ON CONFLICT(day) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq`).get(day);
      const now = clock.nowIso();
      const newId = Number(this.db.prepare(`INSERT INTO tickets (day, seq, code, status, created_at, print_status, print_message, planned_at, source, home_room_id, staff_note, patient_type, stage, to_doctor_at, screen)
        VALUES (?, ?, ?, 'waiting', ?, 'disabled', 'Pridelila sestra – bez tlače', ?, 'card', ?, ?, ?, ?, ?, ?)`).run(day, seq, code, now, planned, home, note, type, stg, stg === 'doctor' ? now : null, scr === 2 ? 2 : null).lastInsertRowid);
      this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, user_id, note) VALUES (?, 'created', ?, ?, 'sestra')").run(newId, now, userId ?? null);
      if (stg === 'doctor') this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note) VALUES (?, 'to_doctor', ?, ?, ?, 'bez sestry')").run(newId, now, home, userId ?? null);
      return newId;
    });
    this.changed('tickets');
    return { ticket: this.getTicket(id, true) };
  }

  /**
   * 2026-11-16 (Pali): zmena ambulancie pacienta – napr. keď ho prevezme druhá ambulancia.
   * roomId = null → spoločný pacient (vidia ho všetky ambulancie).
   */
  setHomeRoom(ticketId, roomId, userId, stage) {
    const home = roomId != null && roomId !== '' ? this.requireRoom(roomId) : null;
    if (stage === 'here') return this.fixRoom(ticketId, home, userId);
    const want = stage != null && stage !== '' ? this.normStage(stage) : null;
    tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (!['waiting', 'called', 'absent'].includes(row.status)) throw conflict(`Číslo ${row.code} je už ukončené – ambulanciu nemožno zmeniť.`);
      const now = clock.nowIso();
      this.db.prepare('UPDATE tickets SET home_room_id = ?, screen = ?, version = version + 1 WHERE id = ?').run(home ? home.id : null, this.commonScreen(home, row), row.id);
      this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note) VALUES (?, 'moved', ?, ?, ?, ?)")
        .run(row.id, now, home ? home.id : null, userId ?? null, home ? home.name : 'všetky ambulancie');
      // 2026-11-23 (Pali): zmena ambulancie aj pri vyvolanom pacientovi (u sestry, u lekára, na ukončení) –
      // napr. pacient musí ísť k inému lekárovi. Pacient odíde z ambulancie do čakárne a zaradí sa do radu
      // novej ambulancie (k lekárovi alebo k sestre); poradie k lekárovi si ponechá podľa pôvodného času.
      if (row.status === 'called') {
        const cur = row.stage || 'nurse';
        const stg = want || (cur === 'nurse' ? 'nurse' : 'doctor');
        this.db.prepare(`UPDATE tickets SET status = 'waiting', room_id = NULL, called_at = NULL, final_at = NULL, stage = ?,
          to_doctor_at = CASE WHEN ? = 'doctor' THEN COALESCE(to_doctor_at, ?) ELSE NULL END WHERE id = ?`).run(stg, stg, now, row.id);
        if (stg === 'doctor' && cur === 'nurse') this.insertCallEvent('to_doctor', row.id, now, row.room_id, userId, null, 'nurse');
        if (stg === 'nurse' && cur !== 'nurse') this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id) VALUES (?, 'to_nurse', ?, ?, ?)")
          .run(row.id, now, home ? home.id : null, userId ?? null);
      }
    });
    this.changed('tickets');
    return { ticket: this.getTicket(Number(ticketId)) };
  }

  /**
   * 2026-12-02: hodnota tickets.screen pri zmene ambulancie. Pri konkrétnej ambulancii sa obrazovka berie z nej (stĺpec sa vynuluje
   * alebo nastaví na 2); keď sa pacient uvoľní na „Ktorákoľvek“, ostáva pri obrazovke svojej doterajšej ambulancie.
   */
  commonScreen(home, row) {
    const n = home ? home.screen : row.home_room_id != null ? this.screenOfRoom(row.home_room_id) : (row.screen || 1);
    return n === 2 ? 2 : null;
  }

  /**
   * 2026-11-23 (Pali): oprava ambulancie – pacient už je (alebo bol) v inej ambulancii, než ukazuje systém.
   * Bez nového zaradenia do radu: zmení sa ambulancia na kartičke, v histórii aj v štatistikách (udalosti
   * aktuálneho kroku – u sestry, alebo u lekára a ukončenie – sa prepíšu na novú ambulanciu a jej dnešného
   * lekára/sestru). Ide aj pri ukončenom a neprítomnom pacientovi z dnešného dňa. Nič sa nemaže.
   */
  fixRoom(ticketId, home, userId) {
    if (!home) throw bad('Vyberte ambulanciu, v ktorej pacient je.');
    tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (row.status === 'waiting') throw conflict(`Číslo ${row.code} čaká – ambulanciu zmeňte bez opravy (pacient sa zaradí do jej radu).`);
      const old = row.room_id != null ? this.getRoom(row.room_id) : null;
      const now = clock.nowIso();
      this.db.prepare('UPDATE tickets SET home_room_id = ?, room_id = ?, version = version + 1 WHERE id = ?').run(home.id, home.id, row.id);
      const docStep = (row.stage || 'nurse') !== 'nurse';
      const doc = this.doctorsToday()[home.id] || null, nur = this.nursesToday()[home.id] || null;
      if (docStep) {
        this.db.prepare(`UPDATE ticket_events SET room_id = ?, doctor = COALESCE(?, doctor) WHERE ticket_id = ? AND stage = 'doctor'
          AND type IN ('call','recall','to_doctor')`).run(home.id, doc, row.id);
        this.db.prepare(`UPDATE ticket_events SET room_id = ? WHERE ticket_id = ? AND (stage = 'final' OR type IN ('to_final','final_back'))
          AND type IN ('call','recall','to_final','final_back')`).run(home.id, row.id);
      } else {
        this.db.prepare(`UPDATE ticket_events SET room_id = ?, nurse = COALESCE(?, nurse), doctor = COALESCE(?, doctor) WHERE ticket_id = ?
          AND COALESCE(stage, 'nurse') = 'nurse' AND type IN ('call','recall')`).run(home.id, nur, doc, row.id);
      }
      this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note) VALUES (?, 'moved', ?, ?, ?, ?)")
        .run(row.id, now, home.id, userId ?? null, `oprava: ${old ? old.name + ' → ' : ''}${home.name}`);
    });
    this.changed('tickets');
    return { ticket: this.getTicket(Number(ticketId)) };
  }

  /**
   * 2026-11-16 (Pali): úprava zadaného pacienta – označenie, čas objednania a ambulancia naraz.
   * Len čakajúci pacient z dnešného dňa; zmenené označenie musí byť jedinečné ako pri zaradení.
   */
  editTicket(ticketId, b, userId) {
    const row0 = this.getTicketRow(ticketId);
    this.requireToday(row0);
    const code = b && 'cardNo' in b ? this.normCard(b.cardNo) : row0.code;
    const planned = b && 'plannedTime' in b ? this.parsePlanned(b.plannedTime, row0.day) : row0.planned_at;
    const home = b && 'roomId' in b ? (b.roomId != null && b.roomId !== '' ? this.requireRoom(b.roomId).id : null) : row0.home_room_id;
    const note = b && 'staffNote' in b ? this.normStaffNote(b.staffNote) : row0.staff_note;
    const type = b && 'patientType' in b ? this.normPatientType(b.patientType) : row0.patient_type;
    const stg = b && 'stage' in b ? this.normStage(b.stage) : null;   // null = bez zmeny
    tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      if (row.status !== 'waiting') throw conflict(`Číslo ${row.code} je v stave „${STATUS_TEXT[row.status]}“ – upraviť možno len čakajúceho pacienta.`);
      if (code !== row.code) {
        const dup = this.db.prepare(`SELECT t.status, h.name AS home FROM tickets t LEFT JOIN rooms h ON h.id = t.home_room_id
          WHERE t.day = ? AND t.code = ? AND t.id <> ? AND t.status IN ('waiting','called')`).get(row.day, code, row.id);
        if (dup) throw conflict(`Označenie ${code} je už v zozname${dup.home ? ` (${dup.home})` : ''} – ${STATUS_TEXT[dup.status]}. Zvoľte iné.`);
      }
      this.db.prepare('UPDATE tickets SET code = ?, planned_at = ?, home_room_id = ?, staff_note = ?, patient_type = ?, screen = ?, version = version + 1 WHERE id = ?')
        .run(code, planned, home, note, type, home === row.home_room_id ? row.screen : this.commonScreen(home != null ? this.getRoom(home) : null, row), row.id);
      const now = clock.nowIso();
      const ev = this.db.prepare('INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note) VALUES (?, ?, ?, ?, ?, ?)');
      if (code !== row.code) ev.run(row.id, 'edited', now, null, userId ?? null, `${row.code} → ${code}`);
      if (planned !== row.planned_at) ev.run(row.id, 'planned', now, null, userId ?? null, planned ? String(b.plannedTime).trim() : 'bez času');
      if (home !== row.home_room_id) ev.run(row.id, 'moved', now, home, userId ?? null, home ? this.getRoom(home).name : 'všetky ambulancie');
      // zmena „ide k sestre“ ↔ „ide k lekárovi“: pacient sa presunie do druhého radu čakajúcich
      if (stg && stg !== (row.stage || 'nurse')) {
        this.db.prepare('UPDATE tickets SET stage = ?, to_doctor_at = ? WHERE id = ?').run(stg, stg === 'doctor' ? now : null, row.id);
        ev.run(row.id, stg === 'doctor' ? 'to_doctor' : 'to_nurse', now, home, userId ?? null, stg === 'doctor' ? 'bez sestry' : null);
      }
    });
    this.changed('tickets');
    return { ticket: this.getTicket(Number(ticketId), true) };
  }

  /**
   * 2026-11-16 (Pali): zrušenie chybne zadaného pacienta. Len čakajúci (ešte nevyvolaný) z dnešného dňa;
   * záznam sa odstráni úplne, aby nekazil štatistiky. Označenie sa tým uvoľní.
   */
  cancelTicket(ticketId, userId) {
    const code = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (row.status !== 'waiting') throw conflict(`Číslo ${row.code} je v stave „${STATUS_TEXT[row.status]}“ – zrušiť možno len čakajúceho pacienta.`);
      if (this.db.prepare("SELECT 1 FROM ticket_events WHERE ticket_id = ? AND type IN ('call','recall') LIMIT 1").get(row.id)) {
        throw conflict(`Číslo ${row.code} už bolo vyvolané – namiesto zrušenia ho označte ako neprítomného.`);
      }
      this.db.prepare('DELETE FROM ticket_events WHERE ticket_id = ?').run(row.id);
      this.db.prepare('DELETE FROM tickets WHERE id = ?').run(row.id);
      return row.code;
    });
    log.info('Zrušený chybne zadaný pacient', { code, userId });
    this.changed('tickets');
    return { cancelled: true, code };
  }

  /** Spárovanie / zmena plánovaného času (aj pre čísla z tabletu). */
  setPlanned(ticketId, plannedTime, userId) {
    const row = this.getTicketRow(ticketId);
    this.requireToday(row);
    const planned = this.parsePlanned(plannedTime, row.day);
    tx(this.db, () => {
      this.db.prepare('UPDATE tickets SET planned_at = ?, version = version + 1 WHERE id = ?').run(planned, row.id);
      this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, user_id, note) VALUES (?, 'planned', ?, ?, ?)")
        .run(row.id, clock.nowIso(), userId ?? null, planned ? String(plannedTime).trim() : 'bez času');
    });
    this.changed('tickets');
    return { ticket: this.getTicket(row.id) };
  }

  /** Tlač lístka; nikdy nevytvára nové číslo. */
  print(ticketId, { reprint, userId } = {}) {
    if (this.printing.has(ticketId)) return this.printing.get(ticketId);
    const p = (async () => {
      const row = this.getTicketRow(ticketId);
      if (!row) throw notFound('Číslo neexistuje.');
      const s = this.getSettings();
      const r = await printer.printTicket(s.printer, {
        code: row.code, createdAt: row.created_at, clinicName: s.clinicName, instruction: s.ticketInstruction, reprint,
      });
      const now = clock.nowIso();
      this.db.prepare(`UPDATE tickets SET print_status = ?, print_message = ?, print_attempts = print_attempts + ?,
        printed_at = CASE WHEN ? IN ('ok','unverified') THEN ? ELSE printed_at END WHERE id = ?`)
        .run(r.status, r.message, r.status === 'disabled' ? 0 : 1, r.status, now, ticketId);
      this.db.prepare('INSERT INTO ticket_events (ticket_id, type, at, user_id, note) VALUES (?, ?, ?, ?, ?)')
        .run(ticketId, reprint ? 'reprint' : 'print', now, userId ?? null, r.status);
      this.changed('print');
      return { status: r.status, message: r.message };
    })().finally(() => this.printing.delete(ticketId));
    this.printing.set(ticketId, p);
    return p;
  }

  async reprint(ticketId, userId) {
    const row = this.getTicketRow(ticketId);
    if (!row) throw notFound('Číslo neexistuje.');
    const print = await this.print(row.id, { reprint: true, userId });
    return { ticket: this.getTicket(row.id), print };
  }

  requireToday(row) {
    if (!row) throw notFound('Číslo neexistuje.');
    if (row.day !== clock.today()) throw conflict(`Číslo ${row.code} je z predchádzajúceho dňa (${row.day}). Staré čísla sa do nového dňa neprenášajú.`);
  }
  requireRoom(roomId) {
    const room = this.getRoom(roomId);
    if (!room || !room.active) throw bad('Vyberte platnú ambulanciu.');
    return room;
  }

  conflictMessage(row) {
    switch (row.status) {
      case 'called': return `Číslo ${row.code} už medzičasom vyvolala iná sestra${row.room_name ? ` (${row.room_name})` : ''}.`;
      case 'done': return `Číslo ${row.code} je už označené ako ukončené.`;
      case 'absent': return `Číslo ${row.code} je označené ako neprítomné.`;
      default: return `Číslo ${row.code} je medzičasom v stave „${STATUS_TEXT[row.status]}“.`;
    }
  }

  emitCall(eventId, ticketId, repeat) {
    const row = this.getTicketRow(ticketId);
    const ev = this.db.prepare('SELECT stage, nurse, doctor FROM ticket_events WHERE id = ?').get(eventId) || {};
    const call = { callId: eventId, code: row.code, roomId: row.room_id, roomName: row.room_name, ...this.callPerson(row.room_id, ev), at: row.called_at, repeat };
    this.rev++;
    this.emit('call', call);
    this.changed('tickets');
    return call;
  }

  /**
   * Kto pacienta volá (pre TV): krok 'nurse' = sestra (meno sestry, ktorá v ambulancii slúžila pri vyvolaní),
   * krok 'doctor' alebo starší záznam bez kroku = lekár. Meno sa berie z udalosti, aby história ostala pravdivá.
   */
  callPerson(roomId, ev) {
    const d = this.roomDisplay(roomId);
    const stage = ev && (ev.stage === 'nurse' || ev.stage === 'final') ? 'nurse' : 'doctor';
    return { direction: d.direction, stage,
      doctorName: stage === 'doctor' ? (ev && ev.doctor) || d.doctorName : null,
      nurseName: stage === 'nurse' ? (ev && ev.nurse) || d.nurseName : null };
  }

  /** Osobné konto, ktoré úkon robí: lekár (doctor_name) alebo sestra (nurse_name); spoločné konto ambulancie = obe null. */
  actorNames(userId) {
    if (userId == null) return { doctor: null, nurse: null };
    const u = this.db.prepare('SELECT doctor_name, nurse_name FROM users WHERE id = ?').get(Number(userId));
    return { doctor: (u && u.doctor_name) || null, nurse: (u && !u.doctor_name && u.nurse_name) || null };
  }

  /**
   * Zápis vyvolania – s krokom a menami sestry a lekára. 2026-11-24 (Pali): štatistiky sa viažu na osobu – keď úkon robí
   * osobné konto lekára či sestry, zapíše sa jeho meno (aj keď sa počas dňa v tej istej ambulancii vystriedali);
   * inak meno, ktoré je dnes pri ambulancii zadané.
   */
  insertCallEvent(type, ticketId, at, roomId, userId, note, stage) {
    const a = this.actorNames(userId);
    return Number(this.db.prepare('INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note, doctor, nurse, stage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ticketId, type, at, roomId, userId ?? null, note || null, a.doctor || (roomId != null && this.doctorsToday()[roomId]) || null,
        a.nurse || (roomId != null && this.nursesToday()[roomId]) || null, stage).lastInsertRowid);
  }

  /**
   * Vyvolanie konkrétneho čísla. Krok sa berie z čísla (k sestre / k lekárovi). byDoctor = vyvoláva lekárske konto:
   * pacienta, ktorý ešte nebol u sestry, si lekár berie rovno k sebe.
   */
  call(ticketId, roomId, userId, note, { byDoctor = false } = {}) {
    const room = this.requireRoom(roomId);
    this.requireDoctor(room.id, { action: 'call' });
    const cleanNote = note ? str(String(note), 200, 'Poznámka', { allowEmpty: true }) : null;
    const r = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      const now = clock.nowIso();
      const stage = byDoctor ? 'doctor' : row.stage || 'nurse';
      const u = this.db.prepare(`UPDATE tickets SET status = 'called', called_at = ?, call_count = call_count + 1, room_id = ?, stage = ?,
        finished_at = NULL, version = version + 1 WHERE id = ? AND status IN ('waiting','absent')`).run(now, room.id, stage, row.id);
      if (u.changes === 0) throw conflict(this.conflictMessage(row));
      return { id: row.id, eventId: this.insertCallEvent('call', row.id, now, room.id, userId, cleanNote, stage) };
    });
    this.clearRoomDelay(room.id);
    this.reopenRoom(room.id);
    const call = this.emitCall(r.eventId, r.id, false);
    return { ticket: this.getTicket(r.id), call };
  }

  /**
   * Vyvolá ďalšieho pacienta tohto pracoviska (alebo spoločného, napr. z tabletu).
   * stage 'nurse' = rad k sestre (podľa termínu/príchodu), 'doctor' = rad k lekárovi (podľa toho, kedy ho sestra poslala).
   */
  callNext(roomId, userId, stage = 'nurse') {
    const room = this.requireRoom(roomId);
    if (!['nurse', 'doctor'].includes(stage)) throw bad('Neznámy krok vyvolania.');
    this.requireDoctor(room.id, { action: 'call' });
    const r = tx(this.db, () => {
      const row = stage === 'doctor'
        ? this.db.prepare(`SELECT id FROM tickets WHERE day = ? AND status = 'waiting' AND stage = 'doctor' AND (home_room_id = ? OR (home_room_id IS NULL AND COALESCE(screen, 1) = ?))
            ORDER BY stats_off IS NOT NULL, COALESCE(to_doctor_at, created_at), seq LIMIT 1`).get(clock.today(), room.id, room.screen)
        : this.db.prepare(`SELECT id FROM tickets WHERE day = ? AND status = 'waiting' AND stage = 'nurse' AND (home_room_id = ? OR (home_room_id IS NULL AND COALESCE(screen, 1) = ?))
            ORDER BY stats_off IS NOT NULL, COALESCE(planned_at, created_at), seq LIMIT 1`).get(clock.today(), room.id, room.screen);
      if (!row) throw conflict(stage === 'doctor' ? 'Na lekára nikto nečaká.' : 'Nikto nečaká.');
      const now = clock.nowIso();
      this.db.prepare(`UPDATE tickets SET status = 'called', called_at = ?, call_count = call_count + 1, room_id = ?, version = version + 1
        WHERE id = ? AND status = 'waiting'`).run(now, room.id, row.id);
      return { id: row.id, eventId: this.insertCallEvent('call', row.id, now, room.id, userId, null, stage) };
    });
    this.clearRoomDelay(room.id);
    this.reopenRoom(room.id);
    const call = this.emitCall(r.eventId, r.id, false);
    return { ticket: this.getTicket(r.id), call };
  }

  /**
   * 2026-11-17 (Pali): sestra po vyšetrení pošle pacienta k lekárovi.
   * direct = false: pacient ide von do čakárne a zaradí sa do radu lekára tej istej ambulancie (lekár ho vyvolá, TV ukáže lekára).
   * direct = true: pacient ide k lekárovi hneď, bez čakania – ostáva v ambulancii, TV nič nehlási.
   */
  sendToDoctor(ticketId, userId, direct = false) {
    const id = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (row.status !== 'called' || (row.stage || 'nurse') !== 'nurse') {
        if (row.stage === 'doctor') throw conflict(`Číslo ${row.code} už je u lekára alebo naňho čaká.`);
        if (row.stage === 'final') throw conflict(`Číslo ${row.code} už bolo u lekára a je u sestry na ukončenie.`);
        throw conflict(`Číslo ${row.code} nie je u sestry (stav „${STATUS_TEXT[row.status]}“) – k lekárovi ho pošlete po vyvolaní.`);
      }
      if (direct) this.requireDoctor(row.room_id, { action: 'call' });
      const now = clock.nowIso();
      if (direct) {
        this.db.prepare("UPDATE tickets SET stage = 'doctor', to_doctor_at = ?, called_at = ?, home_room_id = COALESCE(room_id, home_room_id), version = version + 1 WHERE id = ?")
          .run(now, now, row.id);
        this.insertCallEvent('to_doctor', row.id, now, row.room_id, userId, 'priamo', 'doctor');
      } else {
        this.db.prepare(`UPDATE tickets SET status = 'waiting', stage = 'doctor', to_doctor_at = ?, home_room_id = COALESCE(room_id, home_room_id),
          room_id = NULL, called_at = NULL, version = version + 1 WHERE id = ?`).run(now, row.id);
        this.insertCallEvent('to_doctor', row.id, now, row.room_id, userId, null, 'nurse');
      }
      return row.id;
    });
    this.changed('tickets');
    return { ticket: this.getTicket(id) };
  }

  /**
   * 2026-11-18 (Pali): lekár po vyšetrení pošle pacienta späť k sestre na ukončenie (platba, papiere).
   * Pacient ostáva „vyvolaný“ (je v ambulancii), TV nič nehlási; „Ukončený“ potvrdí až sestra.
   */
  sendToFinal(ticketId, userId) {
    const id = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (row.status !== 'called' || row.stage !== 'doctor') {
        if (row.stage === 'final' && row.status === 'called') throw conflict(`Číslo ${row.code} už je u sestry na ukončenie.`);
        throw conflict(`Číslo ${row.code} nie je u lekára – k sestre na ukončenie ho pošlete po vyvolaní lekárom.`);
      }
      const now = clock.nowIso();
      this.db.prepare("UPDATE tickets SET stage = 'final', final_at = ?, version = version + 1 WHERE id = ?").run(now, row.id);
      this.insertCallEvent('to_final', row.id, now, row.room_id, userId, null, 'final');
      return row.id;
    });
    this.changed('tickets');
    return { ticket: this.getTicket(id) };
  }
  /** Omyl: pacient z „ukončenia u sestry“ späť k lekárovi (ostáva vyvolaný). */
  backToDoctor(ticketId, userId) {
    const id = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (row.status !== 'called' || row.stage !== 'final') throw conflict(`Číslo ${row.code} nie je u sestry na ukončenie.`);
      const now = clock.nowIso();
      this.db.prepare("UPDATE tickets SET stage = 'doctor', final_at = NULL, version = version + 1 WHERE id = ?").run(row.id);
      this.insertCallEvent('final_back', row.id, now, row.room_id, userId, null, 'doctor');
      return row.id;
    });
    this.changed('tickets');
    return { ticket: this.getTicket(id) };
  }

  // ---------- hlásenie meškania pracoviska (napr. predĺžený výkon) ----------
  setRoomDelay(roomId, minutes, text) {
    const room = this.requireRoom(roomId);
    const s = this.getSettings();
    const d = { ...(s.roomDelays || {}) };
    if (minutes == null || minutes === '' || Number(minutes) === 0) delete d[room.id];
    else d[room.id] = { minutes: clampInt(minutes, 5, 300, 'Meškanie (min)'),
      text: text ? str(String(text), 140, 'Text oznamu', { allowEmpty: true }) : '', at: clock.nowIso() };
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('roomDelays', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(d));
    this.changed('settings');
    return { roomDelays: d };
  }
  clearRoomDelay(roomId) {
    const d = this.getSettings().roomDelays || {};
    if (!d[roomId]) return;
    delete d[roomId];
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('roomDelays', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(d));
  }

  recall(ticketId, roomId, userId) {
    const room = roomId != null ? this.requireRoom(roomId) : null;
    const r = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (row.status !== 'called') throw conflict(`Číslo ${row.code} nie je vyvolané, nemožno ho zopakovať.`);
      const now = clock.nowIso();
      const rid = room ? room.id : row.room_id;
      this.db.prepare('UPDATE tickets SET called_at = ?, call_count = call_count + 1, room_id = ?, version = version + 1 WHERE id = ?').run(now, rid, row.id);
      return { id: row.id, eventId: this.insertCallEvent('recall', row.id, now, rid, userId, null, row.stage || 'nurse') };
    });
    const call = this.emitCall(r.eventId, r.id, true);
    return { ticket: this.getTicket(r.id), call };
  }

  transition(ticketId, to, from, userId, evType) {
    const id = tx(this.db, () => {
      const row = this.getTicketRow(ticketId);
      this.requireToday(row);
      if (!from.includes(row.status)) {
        if (row.status === to) throw conflict(`Číslo ${row.code} už je v stave „${STATUS_TEXT[to]}“.`);
        throw conflict(`Číslo ${row.code} je v stave „${STATUS_TEXT[row.status]}“ – túto zmenu nemožno vykonať.`);
      }
      const now = clock.nowIso();
      const finished = to === 'done' || to === 'absent' ? now : null;
      const extra = to === 'waiting' ? `, room_id = NULL, called_at = NULL${row.stage === 'final' ? ", stage = 'doctor', final_at = NULL" : ''}` : '';
      const u = this.db.prepare(`UPDATE tickets SET status = ?, finished_at = ?, version = version + 1${extra} WHERE id = ? AND status = ?`).run(to, finished, row.id, row.status);
      if (u.changes === 0) throw conflict(this.conflictMessage(row));
      this.db.prepare('INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id) VALUES (?, ?, ?, ?, ?)').run(row.id, evType, now, row.room_id, userId ?? null);
      return row.id;
    });
    this.changed('tickets');
    return { ticket: this.getTicket(id) };
  }
  /** Bol pacient (dnes, toto číslo) u lekára? – vyvolanie lekárom, poslanie priamo k lekárovi alebo od lekára na ukončenie. */
  wasAtDoctor(ticketId) {
    return !!this.db.prepare(`SELECT 1 FROM ticket_events WHERE ticket_id = ? AND ((type IN ('call','recall') AND stage = 'doctor')
      OR (type = 'to_doctor' AND note = 'priamo') OR type = 'to_final') LIMIT 1`).get(ticketId);
  }

  /**
   * Ukončenie pacienta. 2026-11-27 (Pali): ak pacient nebol u lekára, je povinný dôvod (reason = id z DONE_REASONS,
   * pri „ine“ aj reasonText). Dôvod sa uloží do udalosti spolu s menom sestry/lekára ambulancie.
   */
  done(id, userId, reason, reasonText) {
    const row = this.getTicketRow(id);
    if (!['waiting', 'called'].includes(row.status) || row.stage === 'final' || this.wasAtDoctor(row.id)) return this.transition(id, 'done', ['waiting', 'called'], userId, 'done');
    const r = DONE_REASONS.find((x) => x.id === reason);
    if (!r) throw bad(`Pacient ${row.code} nebol u lekára – vyberte, prečo ho ukončujete.`);
    let note = r.id;
    if (r.id === 'ine') note = 'ine: ' + str(String(reasonText || ''), 200, 'Dôvod');
    const res = this.transition(id, 'done', ['waiting', 'called'], userId, 'done');
    // transition zapísal udalosť bez dôvodu – doplníme dôvod, krok a mená (sestra/lekár ambulancie)
    const ev = this.db.prepare("SELECT id, room_id FROM ticket_events WHERE ticket_id = ? AND type = 'done' ORDER BY id DESC LIMIT 1").get(row.id);
    const a = this.actorNames(userId);
    // 2026-12-04: pacient v rade k lekárovi nemá ambulanciu (room_id) – patrí ambulancii, do ktorej radu bol poslaný
    const room = ev.room_id ?? row.room_id ?? row.home_room_id ?? null;
    this.db.prepare('UPDATE ticket_events SET note = ?, stage = ?, nurse = ?, doctor = ?, room_id = ? WHERE id = ?').run(note, row.stage,
      a.nurse || (room != null && this.nursesToday()[room]) || null, a.doctor || (room != null && this.doctorsToday()[room]) || null, room, ev.id);
    log.info('Ukončený bez lekára', { code: row.code, reason: note });
    return res;
  }
  absent(id, userId) { return this.transition(id, 'absent', ['waiting', 'called'], userId, 'absent'); }

  /**
   * 2026-11-30 (Pali): vyradiť pacienta z časových štatistík (off = true, s dôvodom) alebo ho vrátiť (off = false).
   * Pacient, ktorý je práve vyvolaný (u sestry / u lekára) a odkladá sa, ide späť do svojho radu (von do čakárne) –
   * inak by ho server po 2 h ukončil ako „zabudnuté ukončenie“. Funguje aj pre ukončených a staršie dni (oprava štatistík).
   */
  setStatsOff(id, { off = true, reason, reasonText } = {}, userId) {
    const row = this.getTicketRow(id);
    if (!row) throw notFound();
    let value = null;
    if (off) {
      const r = STATS_OFF_REASONS.find((x) => x.id === reason);
      if (!r) throw bad('Vyberte, prečo pacienta vyraďujete zo štatistík.');
      value = r.id === 'ine' ? 'ine: ' + str(String(reasonText || ''), 200, 'Dôvod') : r.id;
    }
    const park = off && row.status === 'called' && row.stage !== 'final' && row.day === clock.today();
    tx(this.db, () => {
      const now = clock.nowIso();
      if (park) {
        this.db.prepare("UPDATE tickets SET status = 'waiting', room_id = NULL, called_at = NULL, version = version + 1 WHERE id = ? AND status = 'called'").run(row.id);
        this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note) VALUES (?, 'requeue', ?, ?, ?, 'odložený')").run(row.id, now, row.room_id, userId ?? null);
      }
      this.db.prepare('UPDATE tickets SET stats_off = ?, version = version + 1 WHERE id = ?').run(value, row.id);
      this.db.prepare('INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(row.id, off ? 'stats_off' : 'stats_on', now, null, userId ?? null, value);
    });
    log.info(off ? 'Pacient vyradený z časových štatistík' : 'Pacient vrátený do štatistík', { code: row.code, day: row.day, reason: value });
    this.changed('tickets');
    return { ticket: this.getTicket(row.id, true), parked: park };
  }
  requeue(id, userId) { return this.transition(id, 'waiting', ['called', 'absent', 'done'], userId, 'requeue'); }

  /** Uzavrie neukončené čísla staršieho dňa (čakajúce a vyvolané → Neprítomný). Dnešok sa uzatvára cez closeDay. */
  closePastDay(day, userId) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) throw bad('Neplatný dátum.');
    if (day >= clock.today()) throw bad('Dnešný deň sa ukončuje v Nastaveniach (Ukončiť deň).');
    const n = tx(this.db, () => {
      const rows = this.db.prepare("SELECT id FROM tickets WHERE day = ? AND status IN ('waiting','called')").all(day);
      const now = clock.nowIso();
      for (const r of rows) {
        // finished_at ostáva prázdny – čas „ukončenia“ by skreslil štatistiky
        this.db.prepare("UPDATE tickets SET status = 'absent', version = version + 1 WHERE id = ?").run(r.id);
        this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, user_id, note) VALUES (?, 'day_closed', ?, ?, 'dodatočné uzavretie dňa')").run(r.id, now, userId ?? null);
      }
      return rows.length;
    });
    log.info('Uzavreté neukončené čísla staršieho dňa', { day, closed: n });
    this.changed('tickets');
    return { day, closed: n };
  }

  closeDay(userId) {
    const day = clock.today();
    const n = tx(this.db, () => {
      const rows = this.db.prepare("SELECT id FROM tickets WHERE day = ? AND status IN ('waiting','called')").all(day);
      const now = clock.nowIso();
      for (const r of rows) {
        this.db.prepare("UPDATE tickets SET status = 'absent', finished_at = ?, version = version + 1 WHERE id = ?").run(now, r.id);
        this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, user_id, note) VALUES (?, 'day_closed', ?, ?, 'ukončenie dňa')").run(r.id, now, userId ?? null);
      }
      // Zrušíme aj zobrazenie posledných vyvolaní na obrazovke.
      const any = this.db.prepare('SELECT id FROM tickets WHERE day = ? ORDER BY id DESC LIMIT 1').get(day);
      if (any) this.db.prepare("INSERT INTO ticket_events (ticket_id, type, at, user_id) VALUES (?, 'display_cleared', ?, ?)").run(any.id, now, userId ?? null);
      return rows.length;
    });
    log.info('Deň bol ukončený', { day, closed: n });
    this.changed('tickets');
    return { day, closed: n };
  }

  purge(scope) {
    const day = clock.today();
    const r = tx(this.db, () => {
      if (scope === 'history') {
        const c = this.db.prepare('DELETE FROM tickets WHERE day < ?').run(day).changes;
        this.db.prepare('DELETE FROM day_counters WHERE day < ?').run(day);
        return c;
      }
      if (scope === 'all') {
        // Počítadlo dnešného dňa ponecháme, aby sa dnes nikdy nezopakovalo už vydané číslo.
        const c = this.db.prepare('DELETE FROM tickets').run().changes;
        this.db.prepare('DELETE FROM day_counters WHERE day < ?').run(day);
        return c;
      }
      throw bad('Neznámy rozsah vymazania.');
    });
    log.info('Údaje boli vymazané', { scope, tickets: r });
    this.changed('tickets');
    return { deleted: r };
  }

  // ---------- pohľady ----------
  counts(day) {
    const c = { waiting: 0, called: 0, done: 0, absent: 0 };
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM tickets WHERE day = ? GROUP BY status').all(day)) c[r.status] = r.n;
    return c;
  }

  listTickets(day, withNote = false) {
    return this.db.prepare(`SELECT t.*, r.name AS room_name, h.name AS home_room_name, (SELECT MIN(e.at) FROM ticket_events e WHERE e.ticket_id = t.id AND e.type = 'call' AND (e.stage = 'nurse' OR e.stage IS NULL)) AS nurse_called_at FROM tickets t LEFT JOIN rooms r ON r.id = t.room_id LEFT JOIN rooms h ON h.id = t.home_room_id WHERE t.day = ? ORDER BY t.seq`)
      .all(day).map((t) => this.rowToTicket(t, withNote));
  }

  /**
   * Stav pre obrazovku v čakárni. 2026-12-02 (Pali): screen 1 = doterajšia TV (Amb. 1, 2), screen 2 = druhá TV (Amb. 3, USG).
   * Každá obrazovka vidí len svoje ambulancie, ich vyvolania a svoj rad (spoločný pacient podľa tickets.screen).
   */
  displayState(screen = 1) {
    const scr = screen === 2 ? 2 : 1;
    const roomScreen = new Map(this.listRooms().map((r) => [r.id, r.screen]));
    const onScreen = (roomId) => (roomScreen.get(roomId) || 1) === scr;
    const ticketOnScreen = (t) => (t.home_room_id != null ? onScreen(t.home_room_id) : (t.screen || 1) === scr);
    // Sklz ambulancie pri vyvolaní: od termínu, ale pacient, ktorý prišiel neskoro, sa počíta až od príchodu –
    // jeho meškanie nie je meškanie ambulancie a nesmie sa pripísať ostatným čakajúcim.
    const callDelay = (r) => Math.round((Date.parse(r.at) - Math.max(Date.parse(r.planned_at), Date.parse(r.created_at) || 0)) / 60000);
    const s = this.getSettings();
    const day = clock.today();
    const evs = this.db.prepare(`SELECT e.id, e.type, e.at, e.ticket_id, e.room_id, e.stage, e.nurse, e.doctor, t.code, t.status, t.stage AS cur_stage, t.room_id AS cur_room, r.name AS room_name FROM ticket_events e
      JOIN tickets t ON t.id = e.ticket_id LEFT JOIN rooms r ON r.id = e.room_id
      WHERE t.day = ? AND e.type IN ('call','recall','requeue','display_cleared') ORDER BY e.id DESC LIMIT 300`).all(day)
      .filter((e) => e.type === 'display_cleared' || e.type === 'requeue' || onScreen(e.room_id));
    const cancelled = new Set();
    const seen = new Set();
    const list = [];
    const roomCurrent = {};   // v3: posledné vyvolané číslo každej ambulancie („Práve vyšetrujeme“)
    const roomDoctor = {};    // 2026-12-01: posledný pacient, ktorý je v ambulancii práve u lekára
    for (const e of evs) {
      if (e.type === 'display_cleared') break; // všetko staršie je zrušené
      if (e.type === 'requeue') { cancelled.add(e.ticket_id); continue; }
      if (cancelled.has(e.ticket_id) || seen.has(e.ticket_id)) continue;
      seen.add(e.ticket_id);
      // po „ukončený“ (alebo „neprišiel“) ambulancia nikoho nevyšetruje – staré číslo z „Práve vyšetrujeme“ zmizne
      if (e.room_id != null && !(e.room_id in roomCurrent)) roomCurrent[e.room_id] = e.status === 'called' ? { code: e.code, at: e.at, ticketId: e.ticket_id } : null;
      // 2026-12-01 (Pali): keď sestra pošle práve vyvolaného pacienta von čakať na lekára (alebo ho ukončí), kým lekár ešte vyšetruje
      // iného, ostane na TV číslo pacienta u lekára – predtým zmizlo a pri lekárovi sa neukazovalo nič
      if (e.room_id != null && !(e.room_id in roomDoctor) && e.status === 'called' && e.cur_room === e.room_id && ['doctor', 'final'].includes(e.cur_stage)) {
        roomDoctor[e.room_id] = { code: e.code, at: e.at, ticketId: e.ticket_id };
      }
      if (list.length <= s.recentCount) list.push({ callId: e.id, code: e.code, roomId: e.room_id, roomName: e.room_name, ...this.callPerson(e.room_id, e), at: e.at, repeat: e.type === 'recall' });
    }
    // v2: čísla na rade (len číslo a plánovaný čas – žiadne osobné údaje) a aktuálny sklz ambulancie
    const waiting = this.db.prepare(`SELECT t.code, t.planned_at, t.created_at, t.home_room_id, t.screen, h.name AS home FROM tickets t LEFT JOIN rooms h ON h.id = t.home_room_id
      WHERE t.day = ? AND t.status = 'waiting' AND t.stage = 'nurse' ORDER BY t.stats_off IS NOT NULL, COALESCE(t.planned_at, t.created_at), t.seq`).all(day).filter(ticketOnScreen);
    // 2026-11-17: pacienti, ktorých sestra poslala von a čakajú na lekára (na TV bez času – termín platí pre sestru)
    const forDoctor = this.db.prepare(`SELECT t.code, t.home_room_id, t.screen FROM tickets t WHERE t.day = ? AND t.status = 'waiting' AND t.stage = 'doctor'
      ORDER BY t.stats_off IS NOT NULL, COALESCE(t.to_doctor_at, t.created_at), t.seq`).all(day).filter(ticketOnScreen);
    const last = this.db.prepare(`SELECT e.at, e.room_id, t.planned_at, t.created_at FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE t.day = ? AND e.type = 'call' AND COALESCE(e.stage, 'nurse') = 'nurse' AND t.planned_at IS NOT NULL AND t.stats_off IS NULL ORDER BY e.id DESC LIMIT 50`).all(day)
      .find((e) => onScreen(e.room_id));
    const clinicDelayMinutes = last ? callDelay(last) : 0;
    // v2.1: sklz každého pracoviska zvlášť – podľa jeho posledného vyvolania a hlásenia sestry
    const closed = this.roomsClosedToday();
    const stageOf = (id) => { const st = (this.db.prepare('SELECT stage FROM tickets WHERE id = ?').get(id) || {}).stage || 'nurse'; return st === 'final' ? 'doctor' : st; };   // 2026-11-18 (Pali): ukončenie u sestry je interný pohyb – na TV ostáva lekár
    const rooms = this.listRooms({ activeOnly: true, screen: scr }).map((r) => {
      const lr = this.db.prepare(`SELECT e.at, t.planned_at, t.created_at FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
        WHERE t.day = ? AND e.type = 'call' AND COALESCE(e.stage, 'nurse') = 'nurse' AND e.room_id = ? AND t.planned_at IS NOT NULL AND t.stats_off IS NULL ORDER BY e.id DESC LIMIT 1`).get(day, r.id);
      const rd = (s.roomDelays || {})[r.id];
      const cur = roomCurrent[r.id] || roomDoctor[r.id] || null;
      return { id: r.id, name: r.name, doctorName: this.doctorsToday()[r.id] || null, nurseName: this.nursesToday()[r.id] || null, direction: r.direction,
        doctorQueue: forDoctor.filter((t) => t.home_room_id === r.id || t.home_room_id == null).map((t) => t.code),
        lastCallDelayMinutes: lr ? callDelay(lr) : null,
        reported: rd ? { minutes: rd.minutes, text: rd.text || '', at: rd.at } : null,
        current: cur ? cur.code : null, calledToday: r.id in roomCurrent,
        closedToday: closed.includes(r.id),
        // 2026-11-17: u koho je pacient práve teraz (sestra / lekár) – podľa kroku čísla, aj po „Priamo k lekárovi“
        currentStage: cur ? stageOf(cur.ticketId) : null };
    });
    return {
      clinicName: s.clinicName, soundEnabled: s.soundEnabled, recentCount: s.recentCount, day, screenNo: scr,
      current: list[0] || null, recent: list.slice(1, 1 + s.recentCount),
      serverTime: clock.nowIso(),
      queue: waiting.slice(0, s.queueCount).map((t) => ({ code: t.code, plannedAt: t.planned_at, arrivedAt: t.created_at, roomId: t.home_room_id ?? null, roomName: t.home ?? null,
        doctorName: t.home_room_id != null ? this.doctorsToday()[t.home_room_id] || null : null })),
      rooms, longDelayMinutes: s.longDelayMinutes,
      announcement: this.announcement(),
      dayEnd: this.dayEnd(),
      waitingCount: waiting.length, doctorQueueCount: forDoctor.length,
      soundVolume: s.soundVolume,
      clinicDelayMinutes, onTimeMinutes: s.onTimeMinutes,
      ticketDisplaySeconds: s.ticketDisplaySeconds,
      tvSource: s.tvSource, newsEnabled: s.news.enabled,
      voice: { enabled: !!(s.soundEnabled && s.voice.enabled), rate: s.voice.rate, room: s.voice.room, style: s.voice.style || 'nahodne' },
      screen: { title: s.screen.title, address: s.screen.address, phone: s.screen.phone, info: s.screen.info, theme: s.screen.theme,
        tvLabel: s.screen.tvLabel, weatherEnabled: !!s.screen.weather.enabled },
    };
  }

  /** withNote: identifikátor a typ pacienta – len pre prihlásený personál (nikdy pre obrazovku či tablet). */
  staffState({ withNote = false } = {}) {
    const day = clock.today();
    const s = this.getSettings();
    const prev = this.db.prepare(`SELECT day, COUNT(*) AS n FROM tickets WHERE day < ? AND status IN ('waiting','called')
      GROUP BY day ORDER BY day DESC LIMIT 1`).get(day);
    const lp = printer.lastStatus();
    return {
      day, serverTime: clock.nowIso(),
      tickets: this.listTickets(day, withNote),
      patientTypes: this.patientTypes(),
      doneReasons: DONE_REASONS,
      statsOffReasons: STATS_OFF_REASONS,
      counts: this.counts(day),
      rooms: this.listRooms(),
      settings: s,
      doctors: this.doctorsToday(),
      nurses: this.nursesToday(),
      announcement: this.announcement(),
      roomsClosed: this.roomsClosedToday(),
      dayEnd: this.dayEnd(),
      intakeEnded: this.intakeEnded(),     // 2026-12-02: ukončené prijímanie po ambulanciách
      revenueDone: this.revenueDoneToday(), // 2026-12-02: ambulancie s ukončeným dňom (zapísaná tržba, bez súm)
      shiftsDone: this.shiftsToday(),       // 2026-12-02: uzavreté smeny (pokladňa) – deň pokračuje
      printer: { enabled: s.printer.enabled, lastStatus: lp.status, lastMessage: lp.message, lastCheckedAt: lp.checkedAt },
      previousDayOpen: prev ? { day: prev.day, count: prev.n } : null,
      autoDone: this.autoDoneToday(day),
      online: this.onlineFn ? this.onlineFn() : [],   // 2026-12-01 (Pali): kto je práve prihlásený (Sestra, nie Prehľad v mobile)
    };
  }

  publicConfig() {
    const s = this.getSettings();
    return { clinicName: s.clinicName, ticketDisplaySeconds: s.ticketDisplaySeconds, soundEnabled: s.soundEnabled,
      recentCount: s.recentCount, printEnabled: s.printer.enabled, ticketInstruction: s.ticketInstruction, dayEnded: !!this.dayEnd(),
      // 2026-12-02: výber „s čím prichádzate“ v kiosku – null = vypnutý (kiosk má jedno tlačidlo ako doteraz)
      kioskReasons: s.kiosk && s.kiosk.reasonsEnabled ? s.kiosk.reasons.map((r) => ({ id: r.id, label: r.label })) : null,
      kioskAskId: !!(s.kiosk && s.kiosk.askId),
      day: clock.today(), serverTime: clock.nowIso() };
  }

  days() {
    return this.db.prepare(`SELECT day, COUNT(*) AS total,
      SUM(status='waiting') AS waiting, SUM(status='called') AS called, SUM(status='done') AS done, SUM(status='absent') AS absent
      FROM tickets GROUP BY day ORDER BY day DESC LIMIT 400`).all();
  }

  history(day, withNote = false) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) throw bad('Neplatný dátum.');
    const events = this.db.prepare(`SELECT e.id, e.ticket_id AS ticketId, t.code, e.type, e.at, r.name AS roomName, e.note, e.stage, e.nurse, e.doctor
      FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id LEFT JOIN rooms r ON r.id = e.room_id
      WHERE t.day = ? ORDER BY e.id`).all(day);
    return { day, tickets: this.listTickets(day, withNote), events };
  }

  /**
   * Štatistiky za obdobie (len pre správcu). groupBy: 'doctor' | 'nurse' | 'room'.
   *
   * Od 17. 11. 2026 má návšteva dva kroky (Pali): najprv sestra (plánovaný čas = vstup k sestre), potom lekár.
   * – sestra / ambulancia: čakanie = vyvolanie k sestre − príchod, meškanie = vyvolanie k sestre − termín (nie skôr ako príchod),
   *   čas u sestry = poslanie k lekárovi (alebo ukončenie) − vyvolanie k sestre;
   * – lekár: čakanie = vyvolanie lekárom − poslanie od sestry (priamo k lekárovi = 0), vyšetrenie = ukončenie − začiatok u lekára.
   *   Meškanie oproti termínu (vstup k sestre − termín) sa od 23. 11. 2026 ukazuje aj pri lekárovi – za jeho pacientov (Pali).
   * – výkon (groupBy 'type', 2026-11-27 Pali): skutočné časy podľa typu pacienta/služby – u sestry, čakanie na lekára, u lekára,
   *   ako podklad na nastavenie dĺžok služieb (číselník Ambee).
   * Staršie záznamy (jeden krok, bez kroku v udalosti) sa počítajú ako doteraz: všetko lekárovi z posledného vyvolania.
   */
  doctorStats(from, to, groupBy = 'doctor', keyMap = null) {
    const D = /^\d{4}-\d{2}-\d{2}$/;
    if (!D.test(String(from || '')) || !D.test(String(to || '')) || from > to) throw bad('Neplatné obdobie.');
    const tickets = this.db.prepare(`SELECT id, day, status, created_at, planned_at, finished_at, to_doctor_at, patient_type, stats_off FROM tickets
      WHERE day BETWEEN ? AND ? AND call_count > 0`).all(from, to);
    const evs = this.db.prepare(`SELECT e.ticket_id, e.type, e.at, e.doctor, e.nurse, e.stage, e.note, r.name AS room FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      LEFT JOIN rooms r ON r.id = e.room_id WHERE t.day BETWEEN ? AND ? AND e.type IN ('call','recall','to_doctor','to_nurse','to_final','final_back','auto_done') ORDER BY e.id`).all(from, to);
    // dôvod ukončenia bez lekára (posledné ukončenie čísla)
    const reasonOf = new Map();
    const doneDoctor = new Map();   // 2026-12-04: „bol u lekára – nevyvolali ho v systéme“ → lekár (a ambulancia) z udalosti done
    for (const e of this.db.prepare(`SELECT e.ticket_id, e.note, e.doctor, r.name AS room FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      LEFT JOIN rooms r ON r.id = e.room_id WHERE t.day BETWEEN ? AND ? AND e.type = 'done' ORDER BY e.id`).all(from, to)) {
      reasonOf.set(e.ticket_id, e.note);
      if (String(e.note || '').split(':')[0].trim() === 'zabudla' && e.doctor) doneDoctor.set(e.ticket_id, { doctor: e.doctor, room: e.room }); else doneDoctor.delete(e.ticket_id);
    }
    const byT = new Map();
    for (const e of evs) {
      const x = byT.get(e.ticket_id) || { first: null, lastCall: null, doctor: null, nurse: null, room: null, twoStep: false,
        nurseCall: null, sent: null, direct: false, doctorStart: null, final: null };
      if (e.type === 'auto_done') {
        // zabudnuté ukončenie – kto ho mal ukončiť (sestra pri ukončení/u sestry, lekár keď ho neposlal ďalej)
        x.auto = { stage: e.stage, doctor: e.doctor, nurse: e.nurse };
        byT.set(e.ticket_id, x); continue;
      }
      if (e.stage) x.twoStep = true;
      if (e.type === 'to_final') {
        x.final = e.at;   // lekár skončil, pacient ide k sestre na ukončenie – čas u lekára sa počíta potiaľto
      } else if (e.type === 'final_back') {
        x.final = null;
      } else if (e.stage === 'final') {
        // zopakované vyvolanie počas ukončenia u sestry – do časov sestry ani lekára nevstupuje
      } else if (e.type === 'to_nurse') {
        x.sent = null;   // sestra voľbu „k lekárovi“ vrátila späť – čakanie na lekára sa od nej nepočíta
      } else if (e.type === 'to_doctor') {
        x.sent = e.at;
        if (e.note === 'priamo') { x.direct = true; if (!x.doctorStart) x.doctorStart = e.at; if (e.doctor) x.doctor = e.doctor; }
        if (e.nurse) x.nurse = e.nurse;
      } else {
        if (!x.first) x.first = e.at;
        if (e.type === 'call') x.lastCall = e.at;
        if (e.stage === 'nurse') { if (!x.nurseCall) x.nurseCall = e.at; if (e.nurse) x.nurse = e.nurse; }
        if (e.stage === 'doctor' && e.type === 'call' && !x.doctorStart) x.doctorStart = e.at;
        if (e.stage === 'doctor' && e.type === 'call') x.final = null;   // nové vyvolanie lekárom (napr. po zmene ambulancie)
        // lekár: pri dvoch krokoch len z vyvolania lekárom, inak z posledného vyvolania (ako doteraz)
        if (e.doctor && (!e.stage || e.stage === 'doctor')) x.doctor = e.doctor;
      }
      if (e.room) x.room = e.room;
      byT.set(e.ticket_id, x);
    }
    const UNKNOWN = groupBy === 'nurse' ? 'Sestra nebola zadaná' : groupBy === 'type' ? 'Výkon nezadaný' : 'Lekár nebol zadaný';
    const groups = new Map();
    const g = (name) => {
      if (!groups.has(name)) groups.set(name, { doctor: name, patients: 0, done: 0, absent: 0, open: 0, days: new Set(), rooms: new Set(),
        waits: [], delays: [], docDelays: [], docLate15: 0, exams: [], forgot: 0, statsOff: 0, onTime: 0, late15: 0, nurseTimes: [], doctorWaits: [], doctorTimes: [], direct: 0, toDoctor: 0 });
      return groups.get(name);
    };
    const min = (a, b) => (Date.parse(a) - Date.parse(b)) / 60000;
    const ok = (m) => m >= 0 && m < 8 * 60;
    const all = g('__spolu__');
    let nurseOnly = 0;
    const nurseOnlyReasons = {};
    for (let t of tickets) {
      const x = byT.get(t.id);
      if (!x || !x.first) continue;
      const two = x.twoStep;
      // 2026-12-04 (Pali): pacient bol u lekára, len ho lekár v systéme nevyvolal (sestra ho ukončila „Bol u lekára“) –
      // ráta sa lekárovi ambulancie do počtu pacientov; časy u lekára nie sú známe, preto sa nepočítajú
      const noCallDoctor = two && !x.doctorStart && t.status === 'done' && !x.auto ? doneDoctor.get(t.id) || null : null;
      // pacient patrí ambulancii, kde bol u lekára (nie tej, kde ho vzala sestra) – inak by lekár a ambulancie nesedeli
      if (noCallDoctor) { x.doctor = noCallDoctor.doctor; if (noCallDoctor.room) x.room = noCallDoctor.room; }
      // v štatistike lekára sú len pacienti, ktorí k nemu prišli (pri dvoch krokoch); v štatistike sestier len dvojkrokové návštevy
      // pacient ukončený len u sestry (k lekárovi neišiel) sa lekárovi nepočíta – ale počet sa vráti, aby súčty sedeli s ambulanciami
      if (groupBy === 'doctor' && two && !x.doctorStart && !noCallDoctor) {
        if (!keyMap) {
          nurseOnly++;
          const why = x.auto ? 'Zabudnuté ukončenie (automaticky)' : t.status === 'absent' ? 'Neprítomný' : t.status === 'done'
            ? doneReasonLabel(reasonOf.get(t.id)) || 'Dôvod nezadaný (pred 27. 11.)' : 'Ešte neukončený';
          nurseOnlyReasons[why] = (nurseOnlyReasons[why] || 0) + 1;
        }
        continue;
      }
      if (groupBy === 'nurse' && !(two && x.nurseCall)) continue;
      let key = groupBy === 'room' ? x.room || 'Neznáma ambulancia' : groupBy === 'type' ? SERVICE_ALIAS[t.patient_type] || t.patient_type || UNKNOWN : groupBy === 'nurse' ? x.nurse || UNKNOWN : x.doctor || UNKNOWN;
      if (keyMap) { key = keyMap(key, UNKNOWN); if (key == null) continue; }   // napr. „ja“ / „ostatní spolu“
      const visitStart = two ? x.nurseCall || x.first : x.first;   // vstup do ambulancie (k sestre)
      // automaticky ukončený pacient: ráta sa ako ukončený, ale časy (u sestry, u lekára) sa z neho nepočítajú
      const tReal = t;
      if (x.auto) t = { ...t, status: 'auto', finished_at: null };
      // zabudnuté ukončenie patrí tomu, kto ho mal urobiť: lekárovi (krok u lekára), inak sestre
      const forgot = x.auto && (groupBy === 'room' || (groupBy === 'doctor' ? x.auto.stage === 'doctor' : x.auto.stage !== 'doctor'));
      for (const s of [g(key), all]) {
        s.patients++;
        if (tReal.status === 'done') s.done++; else if (tReal.status === 'absent') s.absent++; else s.open++;
        if (forgot) s.forgot++;
        s.days.add(t.day); if (x.room) s.rooms.add(x.room);
        // 2026-11-30 (Pali): pacient mimo časových štatistík (napr. odložený pred zákrokom) – ráta sa len do počtov
        if (t.stats_off) { s.statsOff++; continue; }
        // čas u sestry, čakanie na lekára a čas u lekára (pri dvoch krokoch)
        if (two && x.nurseCall) { const nt = min(x.sent || (t.status === 'done' ? t.finished_at : null) || x.nurseCall, x.nurseCall); if (ok(nt) && (x.sent || t.status === 'done')) s.nurseTimes.push(nt); }
        if (two && x.sent) s.toDoctor++;
        if (two && x.direct) s.direct++;
        if (two && x.doctorStart) {
          const dw = x.direct ? 0 : x.sent ? min(x.doctorStart, x.sent) : null; if (dw != null && ok(dw)) s.doctorWaits.push(dw);
          { const end = x.final || (t.status === 'done' ? t.finished_at : null); if (end) { const dt = min(end, x.doctorStart); if (ok(dt)) s.doctorTimes.push(dt); } }
        }
        const doctorView = groupBy === 'doctor' && two;
        // čakanie: lekár = na lekára, ostatní = od príchodu po vstup k sestre
        if (doctorView) { const dw = !x.doctorStart ? null : x.direct ? 0 : x.sent ? min(x.doctorStart, x.sent) : null; if (dw != null && dw >= 0) s.waits.push(dw); }
        else { const w = min(visitStart, t.created_at); if (w >= 0) s.waits.push(w); }
        if (t.planned_at) {
          const d = (Date.parse(visitStart) - Math.max(Date.parse(t.planned_at), Date.parse(t.created_at) || 0)) / 60000;
          s.delays.push(d);
          if (d <= 5) s.onTime++;
          if (d > 15) s.late15++;
          // 2026-11-24 (Pali): meškanie až po vstup k LEKÁROVI – termín (alebo neskorší príchod) → vyvolanie lekárom.
          // Vstup k sestre načas ešte neznamená, že pacient nečakal na lekára; toto je meškanie, ktoré pacient reálne pocíti.
          const ds = two ? x.doctorStart : visitStart;
          if (ds) { const dd = (Date.parse(ds) - Math.max(Date.parse(t.planned_at), Date.parse(t.created_at) || 0)) / 60000; if (dd > -8 * 60 && dd < 8 * 60) { s.docDelays.push(dd); if (dd > 15) s.docLate15++; } }
        }
        // trvanie: lekár = u lekára, sestra = u sestry, ambulancia = celá návšteva od vstupu k sestre
        if (groupBy === 'nurse') { if (two && x.nurseCall && (x.sent || t.status === 'done')) { const nt = min(x.sent || t.finished_at, x.nurseCall); if (ok(nt)) s.exams.push(nt); } }
        else if (doctorView && x.final) { const ex = min(x.final, x.doctorStart); if (ok(ex)) s.exams.push(ex); }
        else if (t.status === 'done' && t.finished_at) {
          const start = doctorView ? x.doctorStart : two ? visitStart : x.lastCall;
          if (start) { const ex = min(t.finished_at, start); if (ok(ex)) s.exams.push(ex); }
        }
      }
    }
    const avg = (a) => (a.length ? Math.round(a.reduce((p, c) => p + c, 0) / a.length) : null);
    const median = (a) => { if (!a.length) return null; const b = [...a].sort((p, q) => p - q); const m = b.length >> 1; return Math.round(b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2); };
    const pctl = (a, q) => { if (!a.length) return null; const b = [...a].sort((p, r) => p - r); return Math.round(b[Math.min(b.length - 1, Math.ceil(q * b.length) - 1)]); };
    const out = (s) => ({ doctor: s.doctor, patients: s.patients, done: s.done, absent: s.absent, open: s.open, days: s.days.size, rooms: [...s.rooms],
      avgWait: avg(s.waits), medianWait: median(s.waits), maxWait: s.waits.length ? Math.round(Math.max(...s.waits)) : null,
      planned: s.delays.length, avgDiff: avg(s.delays), avgDelay: avg(s.delays.map((d) => Math.max(0, d))), maxDelay: s.delays.length ? Math.round(Math.max(0, ...s.delays)) : null,
      onTime: s.onTime, late15: s.late15,
      docPlanned: s.docDelays.length, avgDocDiff: avg(s.docDelays), maxDocDelay: s.docDelays.length ? Math.round(Math.max(0, ...s.docDelays)) : null, docLate15: s.docLate15,
      avgExam: avg(s.exams), medianExam: median(s.exams), examCount: s.exams.length, p80Exam: pctl(s.exams, 0.8),
      avgNurse: avg(s.nurseTimes), avgDoctorWait: avg(s.doctorWaits), avgDoctor: avg(s.doctorTimes), medianNurse: median(s.nurseTimes), medianDoctor: median(s.doctorTimes), medianDoctorWait: median(s.doctorWaits), toDoctor: s.toDoctor, direct: s.direct, forgot: s.forgot, statsOff: s.statsOff });
    // 2026-11-30 (Pali): pri výkonoch aj plánovaný čas služby a koľko návštev ho prekročilo (celá návšteva = celý priechod)
    const plan = groupBy === 'type' ? new Map(this.db.prepare('SELECT name, planned_min FROM services').all().map((r) => [r.name, r.planned_min])) : null;
    const withPlan = (s) => {
      const o = out(s);
      if (!plan) return o;
      const pm = plan.get(s.doctor) ?? null;
      return { ...o, plannedMin: pm, overPlan: pm != null ? s.exams.filter((x) => x > pm).length : null };
    };
    const doctors = [...groups.values()].filter((s) => s !== all).map(withPlan)
      .sort((a, b) => (a.doctor === UNKNOWN) - (b.doctor === UNKNOWN) || b.patients - a.patients || a.doctor.localeCompare(b.doctor, 'sk'));
    const since = this.db.prepare("SELECT MIN(t.day) AS d FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id WHERE e.doctor IS NOT NULL").get();
    const twoSince = this.db.prepare("SELECT MIN(t.day) AS d FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id WHERE e.stage IS NOT NULL").get();
    return { from, to, groupBy, doctors, total: out(all), nurseOnly, nurseOnlyReasons: Object.entries(nurseOnlyReasons).sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count })), doctorDataSince: since?.d || null, twoStepSince: twoSince?.d || null };
  }

  /** Dnešný prehľad pre sestry: celé zariadenie a jednotlivé ambulancie (bez mien lekárov a bez histórie). */
  todayStats() {
    const day = clock.today();
    const r = this.doctorStats(day, day, 'room');
    const strip = (d) => ({ name: d.doctor, patients: d.patients, done: d.done, absent: d.absent, open: d.open, avgWait: d.avgWait, maxWait: d.maxWait,
      planned: d.planned, avgDiff: d.avgDiff, avgDelay: d.avgDelay, maxDelay: d.maxDelay, onTime: d.onTime, late15: d.late15, avgExam: d.avgExam,
      docPlanned: d.docPlanned, avgDocDiff: d.avgDocDiff, maxDocDelay: d.maxDocDelay, docLate15: d.docLate15,
      avgNurse: d.avgNurse, avgDoctorWait: d.avgDoctorWait, avgDoctor: d.avgDoctor, toDoctor: d.toDoctor, direct: d.direct, statsOff: d.statsOff });
    const waiting = this.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE day = ? AND status = 'waiting'").get(day).n;
    return { day, total: strip(r.total), rooms: r.doctors.map(strip).sort((a, b) => a.name.localeCompare(b.name, 'sk')), waiting };
  }

  /**
   * 2026-12-01 (Pali): údaje pre manažérsky dashboard manazer.adna.sk (Prehľad dňa) – len čítanie, bez osobných údajov
   * pacientov (žiadne identifikátory ani poznámky, len počty a časy). Deň `day`, priebeh po hodinách, pri dnešku aj
   * „práve teraz“, a vývoj za posledných `trend` dní (čiarový graf).
   */
  manazerPrehlad(day, trend = 14) {
    const today = clock.today();
    day = day || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day)) || day > today) throw bad('Neplatný deň.');
    trend = Math.max(0, Math.min(62, Number(trend) || 0));
    const doctors = this.doctorStats(day, day, 'doctor');
    const rooms = this.doctorStats(day, day, 'room');
    const types = this.doctorStats(day, day, 'type');
    const pick = (d) => ({ name: d.doctor, patients: d.patients, done: d.done, absent: d.absent, open: d.open, avgWait: d.avgWait, maxWait: d.maxWait,
      planned: d.planned, avgDelay: d.avgDelay, maxDelay: d.maxDelay, onTime: d.onTime, late15: d.late15, avgExam: d.avgExam,
      avgNurse: d.avgNurse, avgDoctorWait: d.avgDoctorWait, avgDoctor: d.avgDoctor, docLate15: d.docLate15, forgot: d.forgot });
    // priebeh dňa po hodinách (miestny čas): príchody, vyvolania (vstup do ambulancie), ukončení
    const hourFmt = new Intl.DateTimeFormat('sk-SK', { timeZone: 'Europe/Bratislava', hour: '2-digit', hourCycle: 'h23' });
    const hourOf = (iso) => (iso ? Number(hourFmt.format(new Date(iso))) : null);
    const hours = new Map();
    const h = (n) => { if (!hours.has(n)) hours.set(n, { hour: n, arrived: 0, called: 0, done: 0 }); return hours.get(n); };
    for (const t of this.db.prepare("SELECT created_at, finished_at, status FROM tickets WHERE day = ? AND status != 'cancelled'").all(day)) {
      const a = hourOf(t.created_at); if (a != null) h(a).arrived++;
      if (t.status === 'done' && t.finished_at) { const f = hourOf(t.finished_at); if (f != null) h(f).done++; }
    }
    for (const e of this.db.prepare(`SELECT MIN(e.at) AS at FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE t.day = ? AND e.type = 'call' GROUP BY e.ticket_id`).all(day)) { const c = hourOf(e.at); if (c != null) h(c).called++; }
    const hourly = [...hours.values()].sort((a, b) => a.hour - b.hour);
    let live = null;
    if (day === today) {
      const st = { waitingNurse: 0, waitingDoctor: 0, atNurse: 0, atDoctor: 0, atFinal: 0 };
      for (const r of this.db.prepare("SELECT status, COALESCE(stage, 'nurse') AS stage, COUNT(*) AS n FROM tickets WHERE day = ? AND status IN ('waiting','called') GROUP BY status, stage").all(day)) {
        if (r.status === 'waiting') { if (r.stage === 'doctor') st.waitingDoctor += r.n; else st.waitingNurse += r.n; }
        else if (r.stage === 'doctor') st.atDoctor += r.n; else if (r.stage === 'final') st.atFinal += r.n; else st.atNurse += r.n;
      }
      const oldest = this.db.prepare("SELECT MIN(created_at) AS at FROM tickets WHERE day = ? AND status = 'waiting'").get(day).at;
      const ds = this.displayState();
      // 2026-12-02: ambulancie druhej obrazovky (Amb. 3, USG) patria do prehľadu tiež
      const rooms2 = this.listRooms({ activeOnly: true, screen: 2 }).length ? this.displayState(2).rooms : [];
      live = { serverTime: clock.nowIso(), counts: this.counts(day), ...st,
        longestWaitMin: oldest ? Math.max(0, Math.round((Date.now() - Date.parse(oldest)) / 60000)) : null,
        clinicDelayMinutes: ds.clinicDelayMinutes, dayEnded: !!ds.dayEnd,
        rooms: ds.rooms.concat(rooms2).map((r) => ({ name: r.name, doctor: r.doctorName, nurse: r.nurseName, closed: r.closedToday, busy: !!r.current,
          stage: r.currentStage, delayMinutes: r.reported ? r.reported.minutes : r.lastCallDelayMinutes, doctorQueue: r.doctorQueue.length })) };
    }
    const trendDays = [];
    for (let i = trend; i >= 1; i--) {
      const d = new Date(Date.parse(day + 'T12:00:00Z') - i * 86400000).toISOString().slice(0, 10);
      const t = this.doctorStats(d, d, 'room').total;
      if (t.patients) trendDays.push({ day: d, patients: t.patients, done: t.done, avgWait: t.avgWait, avgDelay: t.avgDelay, avgExam: t.avgExam });
    }
    { const t = rooms.total; trendDays.push({ day, patients: t.patients, done: t.done, avgWait: t.avgWait, avgDelay: t.avgDelay, avgExam: t.avgExam }); }
    return { day, today, generatedAt: clock.nowIso(), total: pick(rooms.total),
      doctors: doctors.doctors.map(pick), nurseOnly: doctors.nurseOnly, rooms: rooms.doctors.map(pick),
      types: types.doctors.map((d) => ({ name: d.doctor, patients: d.patients, done: d.done, avgExam: d.avgExam })),
      hourly, live, trend: trendDays,
      // 2026-12-02 (Pali): tržba dňa (všetky pokladne spolu a po ambulanciách) – podrobne /api/manazer/financie
      revenue: (() => { const f = this.revenues(day, day); return { ...f.total, rooms: f.days.length ? f.days[0].rooms.map((x) => ({ roomName: x.roomName, total: x.total, card: x.card, cash: x.cash, qr: x.qr, invoice: x.invoice, closedBy: x.closedBy })) : [], missing: f.missing.map((m) => m.roomName) }; })() };
  }

  /**
   * Prehľad jednej osoby: súhrn za obdobie a po dňoch (osobné konto lekára, od 2026-11-24 aj sestry).
   * Počítajú sa len pacienti, ktorých táto osoba sama vybavila – keď sa počas dňa v ambulancii vystriedajú lekári
   * (sestry), každý má svoje čísla. Celý deň (všetci spolu) je v `clinic`.
   * Lekár navyše dostane anonymné porovnanie s ostatnými lekármi (2026-11-24, Pali): vždy „priemer ostatných lekárov“
   * spolu; jednotlivých lekárov (Lekár A, B…) len vtedy, keď sú aspoň traja ďalší – pri menšom počte by sa dali ľahko uhádnuť.
   */
  doctorOwnStats(name, from, to, group = 'doctor') {
    const all = this.doctorStats(from, to, group);
    const span = (Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86400000;
    if (span > 92) throw bad('Obdobie môže mať najviac 3 mesiace.');
    const pick = (r) => r.doctors.find((d) => d.doctor === name) || null;
    const days = [];
    for (let i = 0; i <= span; i++) {
      const day = new Date(Date.parse(from + 'T12:00:00Z') + i * 86400000).toISOString().slice(0, 10);
      const d = pick(this.doctorStats(day, day, group));
      if (d) days.push({ day, ...d });
    }
    const strip = (d) => { const { doctor, rooms, ...rest } = d; return rest; };   // bez mien a ambulancií
    const me = pick(all);
    const base = { from, to, group, summary: me && strip(me), days: days.reverse().map(strip), clinic: strip(all.total) };
    if (group === 'nurse') return { ...base, nurse: name };
    const anon = (d) => ({ patients: d.patients, done: d.done, avgWait: d.avgWait, planned: d.planned, avgDiff: d.avgDiff, avgDelay: d.avgDelay, onTime: d.onTime, avgExam: d.avgExam,
      avgDoctorWait: d.avgDoctorWait, avgDoctor: d.avgDoctor });
    const others = all.doctors.filter((d) => d.doctor !== name && d.doctor !== 'Lekár nebol zadaný');
    // ostatní lekári spolu (priemer za všetkých ich pacientov, nie priemer priemerov)
    const OTHERS = '__ostatni__';
    const sum = others.length ? this.doctorStats(from, to, 'doctor', (k, U) => (k === name ? null : k === U ? null : OTHERS)).doctors.find((d) => d.doctor === OTHERS) : null;
    const othersAvg = sum ? { ...anon(sum), count: others.length } : null;
    // jednotlivo len pri aspoň 3 ďalších lekároch; poradie podľa meškania, aby sa z neho nedalo uhádnuť, o koho ide
    let comparison = [];
    if (others.length >= 3) {
      const rows = [...(me ? [{ ...anon(me), me: true }] : []), ...others.map((d) => ({ ...anon(d), me: false }))]
        .sort((a, b) => (a.avgDelay ?? 1e9) - (b.avgDelay ?? 1e9) || (a.avgWait ?? 1e9) - (b.avgWait ?? 1e9) || b.patients - a.patients);
      let k = 0;
      comparison = rows.map((r, i) => ({ ...r, rank: i + 1, label: r.me ? 'Vy' : `Lekár ${String.fromCharCode(65 + k++)}` }));
    }
    return { ...base, doctor: name, me: me ? anon(me) : null, othersAvg, comparison };
  }

  /** Kontrola zmeny dňa (volá sa periodicky). */
  /**
   * 2026-11-27 (Pali): keď niekto zabudne pacienta ukončiť, po 2 hodinách od posledného kroku ho server ukončí sám.
   * Zapíše udalosť auto_done s krokom (u sestry / u lekára / na ukončení) a menom toho, kto mal pacienta ukončiť –
   * sestra a správca dostanú upozornenie a v štatistikách sa to ráta ako „zabudnuté ukončenie“. Časy návštevy sa z toho nerátajú.
   */
  autoFinish(nowIso = clock.nowIso()) {
    const day = clock.today();
    const limit = new Date(Date.parse(nowIso) - AUTO_FINISH_MIN * 60000).toISOString();
    const rows = this.db.prepare(`SELECT id, code, room_id, stage, called_at, final_at FROM tickets WHERE day = ? AND status = 'called'
      AND COALESCE(CASE WHEN stage = 'final' THEN final_at END, called_at) <= ?`).all(day, limit);
    if (!rows.length) return [];
    const done = [];
    tx(this.db, () => {
      for (const r of rows) {
        const stage = r.stage || 'nurse';
        const since = (stage === 'final' && r.final_at) || r.called_at;
        const u = this.db.prepare("UPDATE tickets SET status = 'done', finished_at = ?, version = version + 1 WHERE id = ? AND status = 'called'").run(nowIso, r.id);
        if (!u.changes) continue;
        const note = stage === 'final' ? 'zabudnuté ukončenie u sestry' : stage === 'doctor' ? 'lekár neposlal na ukončenie' : 'sestra neposlala ďalej';
        // posledný, kto s pacientom pracoval v tomto kroku (z udalostí), inak kto je dnes zadaný pri ambulancii
        const last = this.db.prepare(`SELECT doctor, nurse FROM ticket_events WHERE ticket_id = ? AND type IN ('call','recall','to_final','to_doctor')
          ORDER BY id DESC LIMIT 1`).get(r.id) || {};
        const doctor = last.doctor || (r.room_id != null && this.doctorsToday()[r.room_id]) || null;
        const nurse = last.nurse || (r.room_id != null && this.nursesToday()[r.room_id]) || null;
        this.db.prepare(`INSERT INTO ticket_events (ticket_id, type, at, room_id, user_id, note, doctor, nurse, stage) VALUES (?, 'auto_done', ?, ?, NULL, ?, ?, ?, ?)`)
          .run(r.id, nowIso, r.room_id, note, doctor, nurse, stage);
        done.push({ code: r.code, stage, since });
      }
    });
    if (done.length) { log.warn('Automaticky ukončení pacienti (zabudnuté ukončenie)', { count: done.length, codes: done.map((d) => d.code) }); this.changed('tickets'); }
    return done;
  }

  /** Dnešné automatické ukončenia – upozornenie pre sestru a správcu (kto zabudol ukončiť). */
  autoDoneToday(day = clock.today()) {
    return this.db.prepare(`SELECT e.at, e.stage, e.doctor, e.nurse, e.note, t.code, t.called_at, t.final_at, r.name AS room FROM ticket_events e
      JOIN tickets t ON t.id = e.ticket_id LEFT JOIN rooms r ON r.id = e.room_id WHERE t.day = ? AND e.type = 'auto_done' ORDER BY e.id`).all(day)
      .map((e) => ({ code: e.code, room: e.room, stage: e.stage, at: e.at, since: (e.stage === 'final' && e.final_at) || e.called_at,
        who: e.stage === 'doctor' ? e.doctor : e.nurse, note: e.note }));
  }

  tick() {
    try { this.autoFinish(); } catch (e) { log.warn('Automatické ukončenie zlyhalo', { error: e.message }); }
    const d = clock.today();
    if (d !== this.currentDay) {
      log.info('Nový deň', { from: this.currentDay, to: d });
      this.currentDay = d;
      this.clearOldStaffNotes();
      this.changed('day');
    }
  }

  // ---------- 2026-12-01 (Pali): kto je prihlásený na ambulancii a koľko dní kto robil ----------
  /**
   * Kto je za kontom: lekár / sestra (osobné konto), iný personál (konto bez mena a bez ambulancie),
   * konto ambulancie (spoločné, viazané na ambulanciu) alebo správca. roomId = ambulancia, kde je dnes zadaný(á), inak ambulancia konta.
   */
  personOf(u) {
    if (!u) return null;
    const find = (map, n) => { const k = Object.keys(map).find((id) => map[id] === n); return k != null ? Number(k) : null; };
    if (u.doctorName) return { kind: 'doctor', name: u.doctorName, roomId: find(this.doctorsToday(), u.doctorName) ?? u.roomId ?? null };
    if (u.nurseName) return { kind: 'nurse', name: u.nurseName, roomId: find(this.nursesToday(), u.nurseName) ?? u.roomId ?? null };
    if (u.role === 'admin') return { kind: 'admin', name: u.username, roomId: u.roomId ?? null };
    if (u.roomId != null) return { kind: 'room', name: u.username, roomId: u.roomId };
    return { kind: 'staff', name: u.username, roomId: null };
  }
  /** Prihlásenie / práca osobným kontom → odpracovaný deň. Prehľad v mobile (pozeranie z domu) sa nepočíta, ani správca či konto ambulancie. */
  markPresence(u, device) {
    if (!u || /^Prehľad/i.test(device ?? u.device ?? '')) return;
    const p = this.personOf(u);
    if (!p || !['doctor', 'nurse', 'staff'].includes(p.kind)) return;
    const day = clock.today(), key = `${day}|${p.kind}|${p.name}`;
    this.seenToday = this.seenToday && this.seenToday.day === day ? this.seenToday : { day, keys: new Set() };
    if (this.seenToday.keys.has(key)) return;
    this.seenToday.keys.add(key);
    this.db.prepare(`INSERT INTO staff_days (day, kind, name, src, room_id, first_at) VALUES (?, ?, ?, 'prihlasenie', ?, ?)
      ON CONFLICT(day, kind, name, src) DO UPDATE SET room_id = COALESCE(staff_days.room_id, excluded.room_id)`).run(day, p.kind, p.name, p.roomId, clock.nowIso());
  }
  /** Lekári a sestry zadaní dnes pri ambulanciách → odpracovaný deň (prepis mena alebo zrušenie ho zas odoberie). */
  syncAssigned() {
    const day = clock.today(), now = clock.nowIso();
    const keep = this.db.prepare("SELECT kind, name, first_at FROM staff_days WHERE day = ? AND src = 'ambulancia'").all(day);
    const firstAt = new Map(keep.map((r) => [`${r.kind}|${r.name}`, r.first_at]));
    tx(this.db, () => {
      this.db.prepare("DELETE FROM staff_days WHERE day = ? AND src = 'ambulancia'").run(day);
      const ins = this.db.prepare("INSERT OR IGNORE INTO staff_days (day, kind, name, src, room_id, first_at) VALUES (?, ?, ?, 'ambulancia', ?, ?)");
      for (const [kind, map] of [['doctor', this.doctorsToday()], ['nurse', this.nursesToday()]]) {
        for (const [rid, name] of Object.entries(map)) if (name) ins.run(day, kind, name, Number(rid), firstAt.get(`${kind}|${name}`) || now);
      }
    });
  }
  /**
   * Odpracované dni za obdobie (od ostrého štartu 23. 11. 2026): deň sa počíta, keď bol človek v ten deň zadaný pri ambulancii,
   * prihlásil sa osobným kontom (nie Prehľadom), alebo bol pri vyvolaní pacienta (lekár / sestra ambulancie).
   */
  workDays(from, to) {
    const today = clock.today();
    const okDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
    let f = okDay(from) ? from : today, t = okDay(to) ? to : today;
    if (t > today) t = today;
    if (f < WORK_DAYS_FROM) f = WORK_DAYS_FROM;
    if (t < f) t = f;
    const rooms = new Map(this.db.prepare('SELECT id, name FROM rooms').all().map((r) => [r.id, r.name]));
    const people = new Map();
    const get = (kind, name) => {
      const k = `${kind}|${name}`;
      if (!people.has(k)) people.set(k, { kind, name, days: new Set(), patientDays: new Set(), loginDays: new Set(), assignedDays: new Set(), rooms: new Set() });
      return people.get(k);
    };
    for (const r of this.db.prepare('SELECT day, kind, name, src, room_id FROM staff_days WHERE day BETWEEN ? AND ?').all(f, t)) {
      const p = get(r.kind, r.name);
      p.days.add(r.day);
      (r.src === 'prihlasenie' ? p.loginDays : p.assignedDays).add(r.day);
      if (r.room_id != null && rooms.has(r.room_id)) p.rooms.add(rooms.get(r.room_id));
    }
    const evs = this.db.prepare(`SELECT DISTINCT t.day, e.doctor, e.nurse, e.room_id FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
      WHERE t.day BETWEEN ? AND ? AND (e.type IN ('call', 'recall') OR (e.type = 'done' AND e.note = 'zabudla'))
        AND (e.doctor IS NOT NULL OR e.nurse IS NOT NULL)`).all(f, t);   // 2026-12-04: aj „Bol u lekára“ bez vyvolania
    for (const e of evs) {
      for (const [kind, name] of [['doctor', e.doctor], ['nurse', e.nurse]]) {
        if (!name) continue;
        const p = get(kind, name);
        p.days.add(e.day); p.patientDays.add(e.day);
        if (e.room_id != null && rooms.has(e.room_id)) p.rooms.add(rooms.get(e.room_id));
      }
    }
    const ORDER = { doctor: 0, nurse: 1, staff: 2 };
    const list = [...people.values()].map((p) => {
      const days = [...p.days].sort();
      return { kind: p.kind, name: p.name, days: days.length, patientDays: p.patientDays.size, loginDays: p.loginDays.size, assignedDays: p.assignedDays.size,
        firstDay: days[0] || null, lastDay: days[days.length - 1] || null, dates: days, rooms: [...p.rooms].sort((a, b) => a.localeCompare(b, 'sk')) };
    }).sort((a, b) => (ORDER[a.kind] ?? 9) - (ORDER[b.kind] ?? 9) || b.days - a.days || a.name.localeCompare(b.name, 'sk'));
    const allDays = new Set(list.flatMap((p) => p.dates));
    return { from: f, to: t, since: WORK_DAYS_FROM, openDays: allDays.size, people: list };
  }

  changed(kind) { this.rev++; this.emit('change', kind); }
}

const AUTO_FINISH_MIN = 120;   // po koľkých minútach bez ďalšieho kroku sa pacient ukončí sám

module.exports = { AUTO_FINISH_MIN, Store, AppError, DEFAULT_SETTINGS, STATUS_TEXT, PATIENT_TYPES, DONE_REASONS, doneReasonLabel, STATS_OFF_REASONS, statsOffLabel };
