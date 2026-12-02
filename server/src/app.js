'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
// identifikátor spustenia servera – po aktualizácii (reštarte) sa zmení a obrazovka v čakárni sa sama obnoví
const BOOT_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);   // + náhoda: dva servery spustené naraz sa musia líšiť (prenos údajov)

/**
 * Verzia webovej aplikácie = odtlačok jej kódu (.html/.js/.css) a spoločných súborov v shared/.
 * 2026-12-01: obrazovka v čakárni sa obnovovala po každom reštarte servera (aktualizácia main niekoľkokrát
 * denne) a pri tom sa zmenšil roztiahnutý Antik TV. Teraz sa obnoví, len keď sa jej kód naozaj zmenil.
 */
function webVersion(...dirs) {
  const h = crypto.createHash('sha1');
  const walk = (dir) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const f = path.join(dir, it.name);
      if (it.isDirectory()) walk(f);
      else if (/\.(?:html|js|css)$/.test(it.name)) { h.update(path.relative(dir, f) + '\0'); h.update(fs.readFileSync(f)); }
    }
  };
  for (const d of dirs) walk(d);
  return h.digest('hex').slice(0, 12);
}
const { WebSocketServer } = require('ws');
const config = require('./config');
const db = require('./db');
const { Store, AppError } = require('./store');
const { Auth } = require('./auth');
const clock = require('./clock');
const log = require('./log');
const { News } = require('./news');
const { Weather } = require('./weather');
const agenti = require('./agenti');
const teamsBot = require('./teams-bot');
const ulohy = require('./ulohy');
const dozor = require('./dozor');

const COOKIE = 'adna_session';

function parseCookies(h) {
  const out = {};
  for (const part of String(h || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Jednoduchý rýchlostný limit (okno 60 s) podľa IP. */
function rateLimiter(max) {
  const hits = new Map();
  setInterval(() => hits.clear(), 60_000).unref();
  return (req, res, next) => {
    const k = req.ip;
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (n > max) return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Príliš veľa požiadaviek. Skúste to o chvíľu.' } });
    next();
  };
}

function createServer(opts = {}) {
  const database = opts.db || db.open(opts.dbFile || config.dbFile);
  const store = new Store(database);
  if (opts.requireStaff === false) store.requireStaff = false;
  const auth = new Auth(database);
  const news = new News(() => store.getSettings(), { fetch: opts.newsFetch });
  if (opts.news !== false) news.start();
  const weather = new Weather(() => store.getSettings(), { fetch: opts.weatherFetch });
  if (opts.weather !== false && opts.news !== false) weather.start();
  // 2026-11-27: obnova hesla správcu na diaľku (server/src/obnova.js) – pred inštalačným kódom, aby ho nastavené heslo nevyžadovalo
  const obnova = require('./obnova').pouziObnovu({ db: database, auth, dataDir: config.dataDir, subor: opts.obnovaSubor });
  const setupCode = auth.ensureSetupCode();
  if (setupCode && !opts.silentSetup) {
    log.info('Nie je nastavené heslo personálu. Otvorte /sestra/ a použite inštalačný kód', { file: path.join(config.dataDir, 'SETUP-KOD.txt') });
    console.log(`\n  ==== INŠTALAČNÝ KÓD: ${setupCode} ====\n  (uložený aj v ${path.join(config.dataDir, 'SETUP-KOD.txt')})\n`);
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  // surové telo len pre Teams (overenie podpisu HMAC)
  app.use(express.json({ limit: '32kb', verify: (req, res, buf) => { if (req.url.startsWith('/api/teams/')) req.rawBody = Buffer.from(buf); } }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);
  const userOf = (req) => auth.check(parseCookies(req.headers.cookie)[COOKIE]);
  const requireStaff = (req, res, next) => {
    const u = userOf(req);
    if (!u) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Prihlásenie vypršalo. Prihláste sa znova.' } });
    // Ochrana CSRF: zapisujúce volania len s JSON telom (prehliadač ho cudzej stránke bez CORS nepovolí).
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Neplatná požiadavka.' } });
    req.user = u;
    try { store.markPresence(u); } catch (e) { log.warn('Odpracovaný deň sa nepodarilo zapísať', { error: e.message }); }
    next();
  };
  const requireAdmin = (req, res, next) => requireStaff(req, res, () => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Na túto akciu nemáte oprávnenie.' } });
    next();
  });
  // Lekárske konto vyvoláva a vybavuje pacientov, ale nepridáva ich ani nemení oznamy či plánované časy.
  const requireNurse = (req, res, next) => requireStaff(req, res, () => {
    if (req.user.doctorName) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Lekárske konto túto akciu nemá – urobí ju sestra.' } });
    next();
  });
  // Keď vyvoláva lekár, jeho meno sa nastaví ako dnešný lekár ambulancie (TV, štatistiky).
  const asDoctor = (req, roomId) => {
    const n = req.user.doctorName;
    if (!n) return;
    const rid = roomId ?? req.user.roomId;
    if (rid == null) return;
    if (store.doctorsToday()[rid] !== n) store.setDoctor(rid, n, req.user.id);
  };
  // 2026-11-24 (Pali): osobné konto sestry – keď vyvoláva, jej meno sa nastaví ako dnešná sestra ambulancie (TV, štatistiky).
  const asNurse = (req, roomId) => {
    const n = req.user.nurseName;
    if (!n) return;
    const rid = roomId ?? req.user.roomId;
    if (rid == null || !store.getRoom(rid)) return;
    if (store.nursesToday()[rid] !== n) store.setNurse(rid, n, req.user.id);
  };
  const asPerson = (req, roomId) => { asDoctor(req, roomId); asNurse(req, roomId); };
  const id = (req) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n <= 0) throw new AppError(400, 'BAD_REQUEST', 'Neplatné číslo záznamu.');
    return n;
  };

  // ---------- verejné ----------
  const tvVersion = webVersion(path.join(config.appsDir, 'tv', 'web'), config.sharedDir);
  app.get('/api/health', (req, res) => res.json({ ok: true, time: clock.nowIso(), day: clock.today(), boot: BOOT_ID, tv: tvVersion }));
  // verejný kľúč servera pre obnovu hesla (workflow ním heslo zašifruje); „posledna“ = kedy bola naposledy použitá obnova
  app.get('/api/public/obnova-kluc', (req, res) => {
    const r = database.prepare("SELECT value FROM settings WHERE key LIKE 'obnovaHesla:%' ORDER BY rowid DESC LIMIT 1").get();
    let posledna = null; try { posledna = r ? JSON.parse(r.value).at : null; } catch {}
    res.json({ publicKey: obnova.k.publicKey, fingerprint: obnova.k.fingerprint, posledna });
  });
  // 2026-12-01 (Pali): manažérsky dashboard manazer.adna.sk číta Prehľad dňa (len čítanie, bez osobných údajov pacientov).
  // Overenie kľúčom: v repozitári je len SHA-256 kľúča (server/src/manazer-kluc.json alebo ADNA_MANAZER_KLUC_SHA256),
  // samotný kľúč pozná iba server manazer.adna.sk.
  const manazerHashes = () => {
    const out = String(process.env.ADNA_MANAZER_KLUC_SHA256 || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    try { out.push(...(require('./manazer-kluc.json').sha256 || []).map((x) => String(x).toLowerCase())); } catch {}
    return out.filter((x) => /^[0-9a-f]{64}$/.test(x));
  };
  const manazerOk = (req) => {
    const m = /^Bearer\s+(\S{20,200})$/.exec(String(req.headers.authorization || ''));
    if (!m) return false;
    const got = crypto.createHash('sha256').update(m[1]).digest();
    return manazerHashes().some((x) => crypto.timingSafeEqual(Buffer.from(x, 'hex'), got));
  };
  app.get('/api/manazer/den', rateLimiter(60), (req, res) => {
    if (!manazerOk(req)) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Neplatný kľúč manažérskeho prehľadu.' } });
    res.json(store.manazerPrehlad(req.query.day ? String(req.query.day) : null, req.query.trend ?? 14));
  });
  // 2026-12-02 (Pali): položka Financie v manažérskom prehľade – denné tržby (rovnaký kľúč ako Prehľad dňa)
  app.get('/api/manazer/financie', rateLimiter(60), (req, res) => {
    if (!manazerOk(req)) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Neplatný kľúč manažérskeho prehľadu.' } });
    res.json(store.revenues(String(req.query.from || ''), String(req.query.to || '')));
  });
  app.get('/api/public/config', (req, res) => res.json(store.publicConfig()));
  // 2026-12-02 (Pali): ?tv=2 = druhá obrazovka (Amb. 3 a USG); bez parametra doterajšia TV v čakárni Amb. 1 a 2
  const tvNo = (v) => (String(v) === '2' ? 2 : 1);
  app.get('/api/display/state', (req, res) => res.json(store.displayState(tvNo(req.query.tv))));
  app.get('/api/display/news', (req, res) => res.json(news.publicState()));
  app.get('/api/display/weather', (req, res) => res.json(weather.publicState()));
  app.post('/api/kiosk/tickets', rateLimiter(opts.kioskRateLimit || 60), wrap(async (req, res) => {
    const r = await store.register(req.body?.requestId, req.body?.deviceId, req.body?.reasonId, req.body?.patientId);
    res.status(r.duplicate ? 200 : 201).json(r);
  }));

  // ---------- prihlásenie ----------
  app.get('/api/setup/status', (req, res) => res.json({ setupRequired: auth.setupRequired() }));
  app.post('/api/setup', rateLimiter(10), (req, res) => {
    const r = auth.completeSetup(req.body?.setupCode, req.body?.password);
    if (r.error) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: r.error } });
    res.json({ ok: true });
  });
  // Secure: vždy pri ADNA_SECURE_COOKIE=1, inak automaticky pri HTTPS (napr. cez Cloudflare Tunnel na tom istom PC),
  // takže na lokálnom serveri funguje prihlásenie cez https://vyvolavaci.adna.sk aj cez http:// v LAN.
  const setCookie = (req, res, token, maxAge) => {
    const secure = config.secureCookie || req.secure;
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  };
  app.post('/api/auth/login', (req, res) => {
    if (auth.setupRequired()) return res.status(409).json({ error: { code: 'SETUP_REQUIRED', message: 'Najprv dokončite prvotné nastavenie hesla.' } });
    const r = auth.login(req.body?.username || 'admin', req.body?.password, req.ip, req.body?.deviceLabel);
    if (r.error) return res.status(r.locked ? 429 : 401).json({ error: { code: r.locked ? 'RATE_LIMITED' : 'UNAUTHORIZED', message: r.error } });
    setCookie(req, res, r.token, config.sessionHours * 3600 * 14); // cookie žije dlhšie, platnosť stráži server
    try { store.markPresence(auth.check(r.token)); } catch {}
    res.json({ user: r.user });
  });
  app.post('/api/auth/logout', (req, res) => {
    auth.logout(parseCookies(req.headers.cookie)[COOKIE]);
    setCookie(req, res, '', 0);
    res.json({ ok: true });
  });
  app.get('/api/auth/me', (req, res) => {
    const u = userOf(req);
    if (!u) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Nie ste prihlásený.' } });
    res.json({ user: u });
  });

  // ---------- personál ----------
  // identifikátor a typ pacienta vidí všetok prihlásený personál – sestry, lekári aj správca (Pali 2026-11-17);
  // obrazovka v čakárni a tablet (verejné API, kanál display) nikdy
  const seesNote = (u) => !!u;
  app.get('/api/staff/state', requireStaff, (req, res) => res.json(store.staffState({ withNote: seesNote(req.user) })));
  // lekárske konto si pacienta volá vždy k sebe (krok „lekár“); sestra volá podľa kroku čísla, „ďalšieho“ z radu k sestre alebo k lekárovi
  app.post('/api/staff/tickets/:id/call', requireStaff, (req, res) => (asPerson(req, req.body?.roomId),
    res.json(store.call(id(req), req.body?.roomId, req.user.id, req.body?.note, { byDoctor: !!req.user.doctorName }))));
  app.post('/api/staff/call-next', requireStaff, (req, res) => (asPerson(req, req.body?.roomId),
    res.json(store.callNext(req.body?.roomId, req.user.id, req.user.doctorName ? 'doctor' : req.body?.stage === 'doctor' ? 'doctor' : 'nurse'))));
  // 2026-11-17: sestra pošle pacienta k lekárovi – von do čakárne (rad lekára) alebo priamo, bez čakania
  // 2026-11-18: lekár (alebo sestra) pošle pacienta od lekára k sestre na ukončenie; späť k lekárovi pri omyle
  app.post('/api/staff/tickets/:id/to-final', requireStaff, (req, res) => res.json(store.sendToFinal(id(req), req.user.id)));
  app.post('/api/staff/tickets/:id/back-to-doctor', requireStaff, (req, res) => res.json(store.backToDoctor(id(req), req.user.id)));
  app.post('/api/staff/tickets/:id/to-doctor', requireNurse, (req, res) => res.json(store.sendToDoctor(id(req), req.user.id, !!req.body?.direct)));
  app.post('/api/staff/tickets/:id/recall', requireStaff, (req, res) => res.json(store.recall(id(req), req.body?.roomId, req.user.id)));
  app.post('/api/staff/tickets/:id/done', requireStaff, (req, res) => res.json(store.done(id(req), req.user.id, req.body?.reason, req.body?.reasonText)));
  // 2026-11-30 (Pali): odložený pacient / vyradenie z časových štatistík (a späť)
  app.post('/api/staff/tickets/:id/stats-off', requireStaff, (req, res) => res.json(store.setStatsOff(id(req), req.body || {}, req.user.id)));
  app.post('/api/staff/tickets/:id/absent', requireStaff, (req, res) => res.json(store.absent(id(req), req.user.id)));
  app.post('/api/staff/tickets/:id/requeue', requireStaff, (req, res) => res.json(store.requeue(id(req), req.user.id)));
  app.post('/api/staff/tickets/:id/reprint', requireNurse, wrap(async (req, res) => res.json(await store.reprint(id(req), req.user.id))));
  app.post('/api/staff/cards', requireNurse, (req, res) => res.status(201).json(store.registerCard(req.body?.cardNo, req.body?.plannedTime, req.user.id,
    req.body && 'roomId' in req.body ? req.body.roomId : req.user.roomId, req.body?.staffNote, req.body?.patientType, req.body?.stage, req.body?.screen)));
  app.post('/api/staff/tickets/:id/note', requireNurse, (req, res) => res.json(store.setStaffNote(id(req), req.body || {}, req.user.id)));
  app.post('/api/staff/announcement', requireNurse, (req, res) => res.json(store.setAnnouncement(req.body?.text, req.user)));
  app.post('/api/staff/rooms/:id/doctor', requireNurse, (req, res) => res.json(store.setDoctor(id(req), req.body?.name, req.user.id)));
  app.post('/api/staff/rooms/:id/nurse', requireNurse, (req, res) => res.json(store.setNurse(id(req), req.body?.name, req.user.id)));
  app.post('/api/staff/rooms/:id/closed', requireNurse, (req, res) => res.json(store.setRoomClosed(id(req), !!req.body?.closed, req.user.id)));
  app.post('/api/staff/day-end', requireNurse, (req, res) => res.json(store.setDayEnd(!!req.body?.ended, req.user, req.body?.roomId ?? null)));
  // 2026-12-02 (Pali): „Ukončiť deň“ so zápisom tržby (sestra len dnes, za svoju ambulanciu)
  app.get('/api/staff/rooms/:id/revenue', requireNurse, (req, res) => res.json(store.todayRevenue(id(req))));
  app.post('/api/staff/rooms/:id/revenue', requireNurse, (req, res) => res.json(store.saveRevenue(id(req), req.body || {}, req.user)));
  // 2026-12-02 (Pali): uzávierka pokladne pri striedaní smien – deň a rad pacientov pokračujú
  app.post('/api/staff/rooms/:id/shift', requireNurse, (req, res) => res.json(store.closeShift(id(req), req.body || {}, req.user)));
  app.post('/api/staff/rooms/:id/delay', requireStaff, (req, res) => res.json(store.setRoomDelay(id(req), req.body?.minutes ?? null, req.body?.text)));
  app.post('/api/staff/tickets/:id/room', requireNurse, (req, res) => res.json(store.setHomeRoom(id(req), req.body?.roomId ?? null, req.user.id, req.body?.stage)));
  app.post('/api/staff/tickets/:id/edit', requireNurse, (req, res) => res.json(store.editTicket(id(req), req.body || {}, req.user.id)));
  app.post('/api/staff/tickets/:id/cancel', requireNurse, (req, res) => res.json(store.cancelTicket(id(req), req.user.id)));
  app.post('/api/staff/tickets/:id/planned', requireNurse, (req, res) => res.json(store.setPlanned(id(req), req.body?.plannedTime, req.user.id)));
  app.get('/api/staff/days', requireStaff, (req, res) => res.json({ days: store.days() }));
  app.get('/api/staff/history', requireStaff, (req, res) => res.json(store.history(req.query.day, seesNote(req.user))));
  app.post('/api/staff/close-past-day', requireNurse, (req, res) => res.json(store.closePastDay(req.body?.day, req.user.id)));

  // ---------- administrácia ----------
  // dnešné štatistiky pre sestry (lekár má Môj prehľad, správca Štatistiky)
  app.get('/api/staff/today-stats', requireNurse, (req, res) => res.json(store.todayStats()));
  // prehľad lekára / sestry o sebe (len osobné konto, len vlastní pacienti; lekár navyše anonymné porovnanie s ostatnými lekármi)
  app.get('/api/staff/my-stats', requireStaff, (req, res) => {
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (req.user.doctorName) return res.json(store.doctorOwnStats(req.user.doctorName, from, to));
    if (req.user.nurseName) return res.json(store.doctorOwnStats(req.user.nurseName, from, to, 'nurse'));
    throw new AppError(403, 'FORBIDDEN', 'Prehľad je pre osobné konto lekára alebo sestry.');
  });
  // 2026-12-01 (Pali): odpracované dni lekárov, sestier a ostatného personálu za obdobie (len správca)
  app.get('/api/admin/work-days', requireAdmin, (req, res) => res.json(store.workDays(String(req.query.from || ''), String(req.query.to || ''))));
  app.get('/api/admin/stats', requireAdmin, (req, res) => res.json(store.doctorStats(String(req.query.from || ''), String(req.query.to || ''),
    ['doctor', 'nurse', 'room', 'type'].includes(req.query.groupBy) ? req.query.groupBy : 'doctor')));
  // Záloha databázy na stiahnutie (len správca) – používa sa pri presune na iný server (deploy/lokalny/prenos-udajov.sh).
  // 2026-12-02 (Pali): evidencia tržieb – prehľad, oprava a doplnenie spätne, záznam zmien
  app.get('/api/admin/revenues', requireAdmin, (req, res) => res.json(store.revenues(String(req.query.from || ''), String(req.query.to || ''))));
  app.put('/api/admin/revenues/:day/:room', requireAdmin, (req, res) => res.json(store.saveRevenue(Number(req.params.room), req.body || {}, req.user, { day: String(req.params.day), admin: true })));
  app.delete('/api/admin/revenues/:day/:room', requireAdmin, (req, res) => res.json(store.deleteRevenue(String(req.params.day), Number(req.params.room), req.user)));
  app.get('/api/admin/revenues/:day/:room/log', requireAdmin, (req, res) => res.json({ log: store.revenueLog(req.params.day, req.params.room) }));
  app.get('/api/admin/backup', requireAdmin, (req, res, next) => {
    const tmp = path.join(config.dataDir, `prenos-${Date.now().toString(36)}.db`);
    try { database.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); } catch (e) { return next(e); }
    log.info('Záloha databázy stiahnutá správcom', { userId: req.user.id });
    res.download(tmp, 'adna.db', () => fs.rm(tmp, { force: true }, () => {}));
  });
  // 2026-11-30 (Pali): služby s plánovaným časom a agenti, ktorí navrhujú optimalizáciu časov (len správca)
  app.get('/api/admin/services', requireAdmin, (req, res) => res.json({ services: store.listServices() }));
  app.post('/api/admin/services', requireAdmin, (req, res) => res.status(201).json(store.createService(req.body)));
  app.put('/api/admin/services/:id', requireAdmin, (req, res) => res.json(store.updateService(id(req), req.body)));
  app.get('/api/admin/agents', requireAdmin, (req, res) => res.json(agenti.prehlad(database)));
  app.get('/api/admin/agents/reports/:id', requireAdmin, (req, res) => {
    const r = agenti.getReport(database, id(req));
    if (!r) throw new AppError(404, 'NOT_FOUND', 'Vyhodnotenie neexistuje.');
    res.json({ report: r });
  });
  app.post('/api/admin/agents/run', requireAdmin, (req, res) => res.json({ report: agenti.hlavnyAgent(store, { trigger: 'manual' }) }));
  // 2026-11-30 (Pali): hlavný agent posiela zhrnutie aj do Teams (Workflows) – len súhrnné čísla, nič o pacientoch
  app.get('/api/admin/agents/teams', requireAdmin, (req, res) => res.json(agenti.teamsStav(database)));
  app.put('/api/admin/agents/teams', requireAdmin, (req, res) => {
    const r = agenti.nastavTeams(database, req.body?.url);
    if (r.error) throw new AppError(400, 'BAD_REQUEST', r.error);
    res.json(agenti.teamsStav(database));
  });
  app.post('/api/admin/agents/teams/test', requireAdmin, wrap(async (req, res) => {
    const rep = agenti.prehlad(database).latest || agenti.hlavnyAgent(store, { trigger: 'manual' });
    const r = await agenti.posliDoTeams(database, rep, { test: true, fetchImpl: opts.teamsFetch });
    if (!r.ok) throw new AppError(502, 'TEAMS_FAILED', r.error);
    res.json({ ok: true, ...agenti.teamsStav(database) });
  }));
  // 2026-11-30 (Pali): otázky agentom priamo v Teams (odchádzajúci webhook Teams → hlavný agent s Claude, len súhrnné čísla)
  app.post('/api/teams/agenti', rateLimiter(60), wrap(async (req, res) => {
    const r = await teamsBot.spracuj(store, req.rawBody, req.headers.authorization, req.body, { createImpl: opts.claudeCreate, fetchImpl: opts.teamsFetch, waitMs: opts.teamsWaitMs });
    res.status(r.status).json(r.json);
  }));
  // 2026-11-30 (Pali): priebežný dozor prevádzky – upozornenia počas dňa
  app.get('/api/admin/agents/dozor', requireAdmin, (req, res) => res.json(dozor.stav(database)));
  app.put('/api/admin/agents/dozor', requireAdmin, (req, res) => res.json(dozor.nastav(database, req.body || {})));
  app.get('/api/admin/agents/teams-bot', requireAdmin, (req, res) => res.json(teamsBot.stav(database)));
  // 2026-12-01 (Pali): rozhodnutia z Teams → úlohy (GitHub issue → Claude Code → testy → main → nasadenie)
  app.get('/api/admin/agents/ulohy', requireAdmin, (req, res) => res.json({ ulohy: ulohy.zoznam(database, 30), repo: ulohy.REPO }));
  // workflow Úloha z Teams – preukáže sa tokenom GitHub Actions (OIDC), žiadne heslo ani token v repozitári
  const workflowAuth = wrap(async (req, res, next) => {
    let c = null;
    try { c = await ulohy.overWorkflow(req.headers.authorization, { fetchImpl: opts.teamsFetch }); } catch (e) { log.warn('Úlohy z Teams: overenie workflowu zlyhalo', { error: e.message }); }
    if (!c) { log.warn('Úlohy z Teams: neoverený prístup'); return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Len workflow Úloha z Teams.' } }); }
    next();
  });
  app.post('/api/ci/ulohy/vyzdvihni', rateLimiter(30), workflowAuth, (req, res) => res.json(ulohy.vyzdvihni(store)));
  app.post('/api/ci/ulohy/:id', rateLimiter(30), workflowAuth, wrap(async (req, res) => {
    const r = await ulohy.hlasenie(store, Number(req.params.id), req.body || {}, { fetchImpl: opts.teamsFetch });
    res.status(r.status).json(r.chyba ? { error: { code: 'ULOHA', message: r.chyba } } : { uloha: r.uloha });
  }));
  app.put('/api/admin/agents/teams-bot', requireAdmin, (req, res) => {
    const r = teamsBot.nastav(database, req.body || {});
    if (r.error) throw new AppError(400, 'BAD_REQUEST', r.error);
    res.json(teamsBot.stav(database));
  });
  // 2026-11-30 (Pali): príčina dňa s výrazným meškaním (napr. meškali vlaky)
  app.put('/api/admin/agents/days/:day', requireAdmin, (req, res) => {
    const r = agenti.nastavPricinu(database, req.params.day, req.body || {}, req.user.id);
    if (r.error) throw new AppError(400, 'BAD_REQUEST', r.error);
    res.json({ pricinyDni: agenti.prehlad(database).pricinyDni });
  });
  app.post('/api/admin/agents/reports/:id/findings/:fid', requireAdmin, (req, res) => {
    const r = agenti.rozhodni(store, id(req), Number(req.params.fid), req.body?.action);
    if (r.error) throw new AppError(r.status, r.status === 404 ? 'NOT_FOUND' : r.status === 409 ? 'CONFLICT' : 'BAD_REQUEST', r.error);
    res.json(r);
  });
  app.get('/api/admin/settings', requireAdmin, (req, res) => res.json(store.getSettings()));
  app.put('/api/admin/settings', requireAdmin, (req, res) => res.json(store.updateSettings(req.body)));
  // skúšobné vyvolanie na TV s hlasitosťou z posuvníka (ešte neuloženou) – správca si ju vyladí podľa čakárne
  app.post('/api/admin/sound-test', requireAdmin, (req, res) => {
    const v = Number(req.body?.volume ?? store.getSettings().soundVolume);
    if (!Number.isInteger(v) || v < 10 || v > 200) throw new AppError(400, 'BAD_REQUEST', 'Hlasitosť musí byť od 10 do 200 %.');
    const msg = JSON.stringify({ type: 'sound.test', volume: v });
    let n = 0;
    for (const ws of clients) if (ws.channel === 'display' && ws.readyState === 1) { ws.send(msg); n++; }
    res.json({ ok: true, screens: n });
  });
  app.get('/api/admin/news', requireAdmin, (req, res) => res.json({ feeds: news.status(), updatedAt: news.updatedAt, items: news.items.length }));
  app.post('/api/admin/news/refresh', requireAdmin, wrap(async (req, res) => { await news.refresh(); res.json({ feeds: news.status(), updatedAt: news.updatedAt, items: news.items.length }); }));
  const userResult = (res, r, okStatus = 200) => {
    if (r.error) return res.status(r.status || 400).json({ error: { code: r.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: r.error } });
    store.changed('users');
    res.status(okStatus).json(r);
  };
  app.get('/api/admin/users', requireAdmin, (req, res) => res.json({ users: auth.listUsers() }));
  app.post('/api/admin/users', requireAdmin, (req, res) => userResult(res, auth.createUser(req.body || {}), 201));
  app.put('/api/admin/users/:id', requireAdmin, (req, res) => userResult(res, auth.updateUser(id(req), req.body || {}, req.user.id)));
  app.get('/api/admin/rooms', requireAdmin, (req, res) => res.json({ rooms: store.listRooms() }));
  app.post('/api/admin/rooms', requireAdmin, (req, res) => res.status(201).json(store.createRoom(req.body)));
  app.post('/api/admin/rooms/second-screen', requireAdmin, (req, res) => res.json(store.enableSecondScreen()));
  app.put('/api/admin/rooms/:id', requireAdmin, (req, res) => res.json(store.updateRoom(id(req), req.body)));
  app.delete('/api/admin/rooms/:id', requireAdmin, (req, res) => res.json(store.deleteRoom(id(req))));
  app.post('/api/admin/password', requireAdmin, (req, res) => {
    const r = auth.changePassword(req.user.id, req.body?.currentPassword, req.body?.newPassword, parseCookies(req.headers.cookie)[COOKIE]);
    if (r.error) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: r.error } });
    res.json({ ok: true });
  });
  app.post('/api/admin/close-day', requireAdmin, (req, res) => {
    if (req.body?.confirm !== 'UKONČIŤ') throw new AppError(400, 'BAD_REQUEST', 'Potvrďte ukončenie dňa napísaním slova UKONČIŤ.');
    res.json(store.closeDay(req.user.id));
  });
  app.post('/api/admin/purge', requireAdmin, (req, res) => {
    if (req.body?.confirm !== 'VYMAZAŤ') throw new AppError(400, 'BAD_REQUEST', 'Potvrďte vymazanie napísaním slova VYMAZAŤ.');
    if (!auth.verifyUserPassword(req.user.id, req.body?.password)) throw new AppError(400, 'BAD_REQUEST', 'Heslo nie je správne.');
    res.json(store.purge(req.body?.scope));
  });
  app.post('/api/admin/printer/test', requireAdmin, wrap(async (req, res) => {
    const s = store.getSettings();
    const printer = require('./printer');
    if (req.body?.print) {
      const r = await printer.printTicket(s.printer, { code: 'TEST', createdAt: clock.nowIso(), clinicName: s.clinicName, instruction: 'Skúšobná tlač – nie je to poradové číslo.' });
      return res.json(r);
    }
    res.json(await printer.checkPrinter(s.printer));
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Neznáma adresa API.' } }));

  // ---------- statické aplikácie ----------
  const staticOpts = { index: 'index.html', maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') };
  const mount = (url, dir) => { if (fs.existsSync(dir)) app.use(url, express.static(dir, staticOpts)); };
  // 2026-11-16: Cloudflare prepisuje Cache-Control súborov .js/.css na max-age=14400 (4 h), takže prehliadač
  // po aktualizácii servera ešte hodiny používal starý app.js. Úvodná stránka (HTML sa necachuje) preto
  // odkazuje na skripty a štýly s ?v=<spustenie servera> – po každej aktualizácii je to nová adresa.
  const indexCache = new Map();
  const versionedIndex = (url, dir) => app.get([url + '/', url + '/index.html'], (req, res, next) => {
    const file = path.join(dir, 'index.html');
    if (!indexCache.has(file)) {
      if (!fs.existsSync(file)) return next();
      indexCache.set(file, fs.readFileSync(file, 'utf8').replace(/((?:src|href)=")([^":?#]+\.(?:js|css))"/g, `$1$2?v=${BOOT_ID}"`));
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(indexCache.get(file));
  });
  versionedIndex('/sestra', path.join(config.appsDir, 'sestra', 'web'));
  versionedIndex('/tablet', path.join(config.appsDir, 'tablet', 'web'));
  versionedIndex('/obrazovka', path.join(config.appsDir, 'tv', 'web'));
  versionedIndex('/prehlad', path.join(config.appsDir, 'prehlad', 'web'));   // 2026-11-27: prehľad na diaľku (mobil, Android appka)
  mount('/shared', config.sharedDir);
  mount('/sestra', path.join(config.appsDir, 'sestra', 'web'));
  mount('/tablet', path.join(config.appsDir, 'tablet', 'web'));
  mount('/obrazovka', path.join(config.appsDir, 'tv', 'web'));
  mount('/prehlad', path.join(config.appsDir, 'prehlad', 'web'));
  app.get('/', (req, res) => res.redirect('/shared/index.html'));

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Neplatný formát požiadavky.' } });
    log.error('Neočakávaná chyba', { path: req.path, err: String(err && err.stack || err).slice(0, 800) });
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Nastala chyba servera. Skúste to znova.' } });
  });

  // ---------- WebSocket ----------
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const clients = new Set();
  const zar = dozor.zariadenia();   // pripojené obrazovky a tablety pre dozor prevádzky

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const channel = url.searchParams.get('channel') === 'staff' ? 'staff' : 'display';
      const dev = channel === 'display' && ['tv', 'tablet'].includes(url.searchParams.get('dev')) ? url.searchParams.get('dev') : null;
      const token = parseCookies(req.headers.cookie)[COOKIE];
      if (channel === 'staff' && !auth.check(token)) { ws.close(4401, 'unauthorized'); return; }
      ws.channel = channel; ws.token = token; ws.alive = true;
      ws.screen = tvNo(url.searchParams.get('tv'));
      // obrazovka a tablet (kanál display) identifikátor nikdy nedostanú; kanál staff len prihlásený personál
      const su = channel === 'staff' ? auth.check(token) : null;
      ws.withNote = channel === 'staff' && seesNote(su);
      ws.since = new Date().toISOString();
      clients.add(ws);
      if (su) { try { store.markPresence(su); } catch {} store.changed('online'); }
      if (dev) { ws.dev = dev; zar.on(dev); }
      ws.on('pong', () => { ws.alive = true; });
      ws.on('message', (m) => {
        ws.alive = true;
        try {
          const msg = JSON.parse(String(m));
          if (msg.type === 'ping') ws.send('{"type":"pong"}');
          // 2026-12-01 (Pali): Sestra hlási ambulanciu, ktorú má počítač práve vybranú (pre „Kto je prihlásený“)
          else if (msg.type === 'room' && ws.channel === 'staff') {
            const rid = Number(msg.roomId);
            const ok = Number.isInteger(rid) && store.listRooms().some((r) => r.id === rid);
            if ((ok ? rid : null) !== (ws.roomId ?? null)) { ws.roomId = ok ? rid : null; store.changed('online'); }
          }
        } catch {}
      });
      const odpoj = () => { if (clients.delete(ws)) { if (ws.dev) zar.off(ws.dev); if (ws.channel === 'staff') store.changed('online'); } };
      ws.on('close', odpoj);
      ws.on('error', odpoj);
      sendState(ws);
    });
  });

  /** 2026-12-01 (Pali): kto je práve prihlásený v aplikácii Sestra (otvorené spojenie). Prehľad v mobile sa neráta – to nie je práca na ambulancii. */
  store.onlineFn = () => {
    const seen = new Map();
    for (const ws of clients) {
      if (ws.channel !== 'staff' || ws.readyState !== 1) continue;
      const u = auth.check(ws.token);
      if (!u || /^Prehľad/i.test(u.device || '')) continue;
      const p = store.personOf(u);
      const roomId = ws.roomId ?? p.roomId;   // ambulancia vybraná na tomto počítači, inak podľa konta / dnešného zadania
      const k = `${u.id}|${u.device}|${roomId}`;
      const prev = seen.get(k);
      if (!prev || ws.since < prev.since) seen.set(k, { userId: u.id, username: u.username, kind: p.kind, name: p.name, roomId, device: u.device || 'Sestra', since: ws.since });
    }
    return [...seen.values()].sort((a, b) => a.since.localeCompare(b.since));
  };

  function send(ws, obj) { if (ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); }
  function sendState(ws) {
    if (ws.channel === 'staff') send(ws, { type: 'staff.state', rev: store.rev, state: store.staffState({ withNote: ws.withNote }) });
    else send(ws, { type: 'display.state', rev: store.rev, state: store.displayState(ws.screen) });
  }

  // Zmeny zlučujeme (25 ms), aby sa pri dávke zmien neposielal stav viackrát.
  let pending = null, onlyOnline = true;
  store.on('change', (kind) => {
    if (kind !== 'online') onlyOnline = false;
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const skipDisplay = onlyOnline; onlyOnline = true;   // zmena prihlásených sa obrazovky a tabletu netýka
      const disp = {};   // podľa obrazovky (1 / 2) – počíta sa len pre obrazovky, ktoré sú pripojené
      const staff = {};   // podľa seesNote(konto) – stav s identifikátormi alebo bez nich
      for (const ws of clients) {
        if (ws.channel === 'staff') {
          const u = auth.check(ws.token);
          if (!u) { ws.close(4401, 'unauthorized'); continue; }
          const k = ws.withNote = seesNote(u);
          staff[k] = staff[k] || JSON.stringify({ type: 'staff.state', rev: store.rev, state: store.staffState({ withNote: k }) });
          send(ws, staff[k]);
        } else if (!skipDisplay) {
          disp[ws.screen] = disp[ws.screen] || JSON.stringify({ type: 'display.state', rev: store.rev, state: store.displayState(ws.screen) });
          send(ws, disp[ws.screen]);
        }
      }
    }, 25);
  });
  store.on('change', (kind) => { if (kind === 'settings' && opts.news !== false) { news.refresh().catch(() => {}); weather.refresh().catch(() => {}); } });
  store.on('call', (call) => {
    const msg = JSON.stringify({ type: 'call', call });
    // vyvolanie zaznie len na obrazovke, ku ktorej ambulancia patrí (personál dostane všetky)
    const scr = store.screenOfRoom(call.roomId);
    for (const ws of clients) if (ws.channel === 'staff' || ws.screen === scr) send(ws, msg);
  });

  const timers = [
    setInterval(() => {
      for (const ws of clients) {
        if (!ws.alive) { ws.terminate(); if (clients.delete(ws)) { if (ws.dev) zar.off(ws.dev); if (ws.channel === 'staff') store.changed('online'); } continue; }
        ws.alive = false;
        try { ws.ping(); } catch {}
        send(ws, '{"type":"ping"}');
      }
    }, opts.pingMs || 15_000),
    setInterval(() => store.tick(), 20_000),
    setInterval(() => { try { agenti.moznoATeams(store, undefined, { fetchImpl: opts.teamsFetch }); } catch (e) { log.warn('Denné vyhodnotenie agentov zlyhalo', { error: e.message }); } }, opts.agentiMs || 600_000),
    setInterval(() => auth.purgeExpired(), 3600_000),
    setInterval(() => { dozor.dozor(store, { zar, fetchImpl: opts.teamsFetch }).catch((e) => log.warn('Dozor prevádzky zlyhal', { error: e.message })); }, opts.dozorMs || 300_000),
    setInterval(() => { ulohy.skontroluj(store, { fetchImpl: opts.teamsFetch }).catch((e) => log.warn('Kontrola úloh z Teams zlyhala', { error: e.message })); }, opts.ulohyMs || 300_000),
  ];
  timers.forEach((t) => t.unref());

  function close() {
    return new Promise((resolve) => {
      timers.forEach(clearInterval);
      news.stop(); weather.stop();
      clearTimeout(pending); pending = null; store.removeAllListeners();
      for (const ws of clients) ws.terminate();
      wss.close();
      server.close(() => { try { database.close(); } catch {} resolve(); });
      server.closeAllConnections?.();
    });
  }

  return { app, server, store, auth, news, weather, db: database, close };
}

module.exports = { createServer };
