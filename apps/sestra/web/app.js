// AdNa – aplikácia pre sestru. Bez závislostí, používa /shared/adna-client.js (window.AdNa).
(function () {
  'use strict';
  const { api, connect, esc, fmtTime, fmtDateTime, fmtDay, fmtWait, STATUS_TEXT, PRINT_TEXT } = window.AdNa;

  const $view = document.getElementById('view');
  // 2026-12-01: zariadenie pri prihlásení – v zozname prihlásených sa ukáže, či je človek na počítači alebo v mobile
  const DEVICE = window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? 'Sestra (mobil)' : 'Sestra';
  const $topbar = document.getElementById('topbar');
  const $conn = document.getElementById('conn');
  const LS_ROOM = 'adna.sestra.defaultRoom';
  const LS_USER = 'adna.sestra.user';
  const LS_ALL = 'adna.sestra.showAll';

  const S = {
    user: null,
    staff: null,         // posledný úplný stav zo servera (StaffState)
    conn: 'connecting',
    view: 'queue',
    roomId: null,        // vybraná ambulancia pre vyvolanie
    socket: null,
    busy: false,         // prebieha akcia – zabráni dvojitému kliknutiu
    historyDay: null,
    statsFrom: null, statsTo: null,
  };

  // ---------- pomocné ----------
  function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  const LS_POHLAD = 'adna-pohlad-';
  function pohladGet() {
    const v = lsGet(LS_POHLAD + S.user.username);
    if (v === 'nurse' || v === 'doctor' || v === 'both') return v;
    return S.user.doctorName ? 'doctor' : S.user.role === 'admin' ? 'both' : 'nurse';
  }
  function lsSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }

  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    const box = document.getElementById('toasts');
    box.appendChild(el);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
  }

  /** Jednoduché modálne okno. Vráti Promise s hodnotou z onOk alebo null pri zrušení. */
  function modal({ title, body, okText = 'Potvrdiť', okClass = 'btn-primary', cancelText = 'Zrušiť', onOk, onOpen }) {
    return new Promise((resolve) => {
      const root = document.getElementById('modal-root');
      root.innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="m-title">
        <h2 id="m-title">${esc(title)}</h2><div class="m-body">${body}</div>
        <div class="error-text" id="m-err"></div>
        <div class="row end"><button type="button" class="btn" id="m-cancel">${esc(cancelText)}</button>
        <button type="button" class="btn ${okClass}" id="m-ok">${esc(okText)}</button></div></div></div>`;
      const close = (v) => { root.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve(v); };
      const ok = async () => {
        const btn = root.querySelector('#m-ok');
        try {
          btn.disabled = true;
          const v = onOk ? await onOk(root) : true;
          if (v === false) { btn.disabled = false; return; }
          close(v === undefined ? true : v);
        } catch (e) { root.querySelector('#m-err').textContent = e.message; btn.disabled = false; }
      };
      const onKey = (e) => {
        if (e.key === 'Escape') close(null);
        if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.id !== 'm-cancel') { e.preventDefault(); ok(); }
      };
      document.addEventListener('keydown', onKey);
      root.querySelector('#m-cancel').onclick = () => close(null);
      root.querySelector('#m-ok').onclick = ok;
      root.querySelector('.modal-back').addEventListener('mousedown', (e) => { if (e.target.classList.contains('modal-back')) close(null); });
      if (onOpen) onOpen(root);
      const first = root.querySelector('.m-body input, .m-body textarea, .m-body select') || root.querySelector('#m-ok');
      setTimeout(() => first.focus(), 0);
    });
  }
  const confirmDialog = (title, text, okText, danger) =>
    modal({ title, body: `<p>${esc(text)}</p>`, okText, okClass: danger ? 'btn-danger solid' : 'btn-primary' });

  function handleError(e) {
    if (e.status === 401) { toast('Prihlásenie vypršalo. Prihláste sa znova.', 'error'); showLogin(); return; }
    toast(e.message || 'Nastala chyba.', 'error');
  }

  /** Akcia na serveri s ochranou proti dvojitému kliknutiu. */
  async function act(fn, okMsg) {
    if (S.busy) return null;
    if (S.conn !== 'online') { toast('Nie je spojenie so serverom. Akciu nemožno vykonať.', 'error'); return null; }
    S.busy = true;
    try {
      const r = await fn();
      if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok');
      return r;
    } catch (e) { handleError(e); return null; }
    finally { S.busy = false; }
  }

  function setConn(c) {
    S.conn = c;
    const t = { online: 'Pripojené', connecting: 'Pripája sa…', offline: 'Bez spojenia' }[c];
    $conn.className = 'conn conn-' + c;
    $conn.textContent = t;
    document.querySelectorAll('.needs-online').forEach((b) => { b.disabled = c !== 'online'; });
    if (S.view === 'queue' && S.staff) renderQueue();
  }

  const roomsActive = () => (S.staff ? S.staff.rooms.filter((r) => r.active) : []);
  // 2026-11-17 (Pali): ambulancia, v ktorej dnes neordinuje nikto, sa nezobrazuje na TV ani vo výbere ambulancie
  const isClosed = (id) => !!(S.staff && (S.staff.roomsClosed || []).includes(id));
  const roomsOpen = (keepId) => roomsActive().filter((r) => !isClosed(r.id) || r.id === keepId);
  const roomName = (id) => { const r = S.staff && S.staff.rooms.find((x) => x.id === id); return r ? r.name : ''; };
  // 2026-12-02 (Pali): obrazovka (TV) ambulancie – 1 = čakáreň Amb. 1 a 2, 2 = Amb. 3 a USG
  const roomScreen = (id) => { const r = S.staff && S.staff.rooms.find((x) => x.id === id); return (r && r.screen) || 1; };
  // 2026-11-24 (Pali): každá ambulancia má vlastnú stálu farbu – podľa čísla v názve (Ambulancia č. 2 → 2), inak podľa poradia
  const roomColor = (id) => {
    if (id == null || !S.staff) return 'any';
    const rooms = S.staff.rooms || [], i = rooms.findIndex((x) => x.id === id);
    if (i < 0) return 'any';
    const n = Number((String(rooms[i].name).match(/(\d+)/) || [])[1]) || i + 1;
    return 'rc' + (((n - 1) % 4) + 1);
  };
  // názvy ambulancií v texte (História → Priebeh) farebne; text je už ošetrený cez esc()
  const ambColorText = (html) => {
    const rooms = ((S.staff && S.staff.rooms) || []).slice().sort((x, y) => String(y.name).length - String(x.name).length);
    if (!rooms.length) return html;
    const map = new Map(rooms.map((r) => [esc(r.name), roomColor(r.id)]));
    const re = new RegExp('(' + [...map.keys()].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?!\\d)', 'g');
    return html.replace(re, (m) => `<b class="amb-txt ${map.get(m)}">${m}</b>`);
  };
  const ambPill = (id, name) => (name ? `<span class="amb-pill ${roomColor(id)}">${esc(name)}</span>` : '<span class="amb-pill any">Ktorákoľvek</span>');

  // ---------- 2026-12-04 (Pali): sesterské konto si po prihlásení vyberie ambulanciu, ostatné možnosti potom zmiznú ----------
  // Platí pre kontá sestier (nie lekár, nie správca). Výber sa pamätá pre konto na tomto zariadení až do odhlásenia.
  // Výnimka: ambulancie na 2. poschodí (druhá obrazovka – Ambulancia č. 3 (USG) a č. 4) má jedna sestra – prepína medzi nimi.
  const LS_AMB = 'adna.sestra.ambulancia.';
  const lockAcc = () => !!S.user && S.user.role !== 'admin' && !S.user.doctorName;
  function lockedRoom() {
    if (!lockAcc()) return null;
    const id = Number(lsGet(LS_AMB + S.user.username));
    return roomsActive().some((r) => r.id === id) ? id : null;
  }
  const needRoomChoice = () => lockAcc() && !!S.staff && roomsActive().length > 1 && lockedRoom() == null;
  /** Ambulancie, medzi ktorými môže tento počítač prepínať „Vyvolávate do“. */
  function roomChoices() {
    const active = roomsActive();
    const l = lockedRoom();
    if (l == null) return active;
    const lr = active.find((r) => r.id === l);
    return lr.screen === 2 ? active.filter((r) => r.screen === 2) : [lr];
  }
  /**
   * 2026-12-04 (Pali): na 2. poschodí sú v Amb. 3 a 4 dvaja lekári, ale jedna sestra – sestra vidí a obsluhuje oba rady naraz.
   * Ambulancie, ktorých pacientov sestra vidí spolu: pri uzamknutej ambulancii druhej obrazovky všetky jej ambulancie, inak len vybraná.
   */
  function groupIds() {
    const l = lockedRoom();
    if (l == null) return S.roomId == null ? [] : [S.roomId];
    const ids = roomChoices().map((r) => r.id);
    return ids.length > 1 ? ids : [S.roomId];
  }
  /** Do ktorej ambulancie sa pacient vyvolá: pacient s ambulanciou zo skupiny ide k svojej (k svojmu lekárovi), inak vybraná. */
  const callRoomFor = (t) => (t && t.homeRoomId != null && groupIds().length > 1 && groupIds().includes(t.homeRoomId) ? t.homeRoomId : S.roomId);
  function lockRoom(id) {
    if (!lockAcc()) return;
    lsSet(LS_AMB + S.user.username, id == null ? null : String(id));
  }
  async function askRoomChoice() {
    S.askingRoom = true;
    const active = roomsActive();
    const pre = active.some((r) => r.id === S.roomId) ? S.roomId : active[0].id;
    const v = await modal({
      title: 'V ktorej ambulancii dnes pracujete?',
      body: `<p>Vyberte svoju ambulanciu. Ostatné potom v ponuke „Vyvolávate do“ zmiznú – zmeníte ju odhlásením a novým prihlásením.</p>
        <div class="amb-choice" role="radiogroup" aria-label="Ambulancia">${active.map((r) => `<label class="amb-opt ${roomColor(r.id)}"><input type="radio" name="m-amb" value="${r.id}" ${r.id === pre ? 'checked' : ''}>
          <span>${esc(r.name)}${isClosed(r.id) ? ' – dnes neordinuje' : ''}</span></label>`).join('')}</div>`,
      okText: 'Pracujem tu', cancelText: 'Neskôr',
      onOk: (root) => { const c = root.querySelector('input[name=m-amb]:checked'); if (!c) throw new Error('⚠ Vyberte ambulanciu.'); return Number(c.value); },
    });
    S.askingRoom = false;
    S.roomAsked = true;   // „Neskôr“ – do obnovenia stránky sa už nepýta; výber v ponuke ju uzamkne tiež
    if (v != null) { lockRoom(v); S.roomId = v; S.doctorAsked = false; reportRoom(); }
    renderQueue();
  }

  function pickRoom() {
    const active = roomsActive();
    if (!active.length) { S.roomId = null; return; }
    if (lockedRoom() != null) {
      const ch = roomChoices();
      if (!ch.some((r) => r.id === S.roomId)) S.roomId = lockedRoom();
      return;
    }
    if (S.roomId && active.some((r) => r.id === S.roomId)) return;
    const open = active.filter((r) => !isClosed(r.id));
    if (S.user && S.user.roomId && open.some((r) => r.id === S.user.roomId)) { S.roomId = S.user.roomId; return; }
    const def0 = Number(lsGet(LS_ROOM));
    if (open.some((r) => r.id === def0)) { S.roomId = def0; return; }
    if (open.length) { S.roomId = open[0].id; return; }
    if (S.user && S.user.roomId && active.some((r) => r.id === S.user.roomId)) { S.roomId = S.user.roomId; return; }
    const def = Number(lsGet(LS_ROOM));
    S.roomId = active.some((r) => r.id === def) ? def : active[0].id;
  }

  // ---------- heslá: tlačidlo „zobraziť heslo“ pri každom poli hesla ----------
  function enhancePasswords(root) {
    root.querySelectorAll('input[type=password]:not([data-pwt])').forEach((inp) => {
      inp.dataset.pwt = '1';
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn btn-sm btn-ghost pw-toggle'; b.textContent = '👁 Zobraziť';
      b.setAttribute('aria-label', 'Zobraziť heslo'); b.setAttribute('aria-pressed', 'false');
      b.onclick = () => {
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        b.textContent = show ? '🙈 Skryť' : '👁 Zobraziť';
        b.setAttribute('aria-pressed', String(show));
        inp.focus();
      };
      inp.insertAdjacentElement('afterend', b);
    });
  }
  new MutationObserver(() => enhancePasswords(document.body)).observe(document.body, { childList: true, subtree: true });
  /** Meno konta: malé písmená bez diakritiky a medzier (opravuje sa počas písania). */
  const cleanUsername = (v) => String(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9._-]/g, '').slice(0, 30);

  // ---------- hromadné založenie kont (správca) ----------
  /** Náhodné heslo bez zameniteľných znakov (0/O, 1/l/I), generuje sa v prehliadači – nikam sa neposiela okrem servera. */
  function randomPassword(len = 12) {
    const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const a = new Uint32Array(len); crypto.getRandomValues(a);
    return Array.from(a, (x) => abc[x % abc.length]).join('');
  }
  /** Priezvisko lekára → meno konta, napr. „MUDr. Veronika Roškovičová, PhD.“ → „roskovicova“. */
  const surnameLogin = (full) => {
    const parts = String(full).split(',')[0].replace(/\b(MUDr|MVDr|Mgr|Bc|Ing|doc|prof|PhD|MHA|MPH)\.?/gi, ' ').trim().split(/\s+/);
    return cleanUsername(parts[parts.length - 1] || '');
  };
  async function bulkUsers(users, rooms, doctors, nurses = []) {
    const taken = new Set(users.map((u) => u.username));
    const plan = [];
    const add = (p) => { if (p.username.length >= 3 && !taken.has(p.username)) { taken.add(p.username); plan.push(p); } };
    // sestry len pre ambulancie (nie napr. USG pracovisko)
    rooms.filter((r) => /ambulancia/i.test(r.name)).forEach((r, i) => { const n = (String(r.name).match(/(\d+)/) || [])[1] || String(i + 1);
      add({ username: 'ambulancia' + n, kind: 'Sestra', roomId: r.id, where: r.name, doctorName: null }); });
    const hasDoc = new Set(users.map((u) => u.doctorName).filter(Boolean));
    doctors.filter((d) => !hasDoc.has(d)).forEach((d) => add({ username: surnameLogin(d), kind: 'Lekár', roomId: null, where: 'všetky', doctorName: d }));
    // 2026-11-24 (Pali): osobné kontá sestier podľa priezviska – štatistiky sa viažu na sestru, nie na ambulanciu
    const hasNurse = new Set(users.map((u) => u.nurseName).filter(Boolean));
    nurses.filter((n) => !hasNurse.has(n)).forEach((n) => add({ username: surnameLogin(n), kind: 'Sestra (osobné)', roomId: null, where: 'všetky', nurseName: n }));
    // 2026-11-17: kontá lekárov bez hesla (založila ich aktualizácia 16. 11.) dostanú heslo tiež – predtým sa preskočili
    users.filter((u) => u.noPassword && u.active).forEach((u) => plan.push({ username: u.username, kind: u.doctorName ? 'Lekár' : u.nurseName ? 'Sestra (osobné)' : 'Sestra', roomId: u.roomId,
      where: u.roomName || 'všetky', doctorName: u.doctorName, nurseName: u.nurseName, existingId: u.id }));
    if (!plan.length) { toast('Všetky kontá už existujú a majú heslo.', 'ok'); return; }
    const ok = await modal({
      title: `Založiť ${plan.length} kont?`, okText: 'Založiť kontá',
      body: `<table><thead><tr><th>Konto</th><th>Typ</th><th>Meno / pracovisko</th></tr></thead><tbody>
        ${plan.map((p) => `<tr><td><b>${esc(p.username)}</b>${p.existingId ? ' <span class="hint">(už existuje, dostane heslo)</span>' : ''}</td><td>${p.kind}</td><td>${esc(p.doctorName || p.nurseName || p.where)}</td></tr>`).join('')}</tbody></table>
        <p class="hint">Heslá sa vygenerujú náhodne a zobrazia sa <b>len raz</b> hneď po založení – vytlačte si ich alebo odpíšte. Neskôr sa dajú len zmeniť (Nové heslo).</p>`,
    });
    if (!ok) return;
    const done = [];
    for (const p of plan) {
      const password = randomPassword();
      try {
        if (p.existingId) await api('/api/admin/users/' + p.existingId, { method: 'PUT', body: { password } });
        else await api('/api/admin/users', { body: { username: p.username, password, roomId: p.roomId, role: 'staff', doctorName: p.doctorName || null, nurseName: p.nurseName || null } });
        done.push({ ...p, password });
      } catch (e) { done.push({ ...p, error: e.message }); }
    }
    const tableHtml = `<table><thead><tr><th>Konto</th><th>Heslo</th><th>Typ</th><th>Meno / pracovisko</th></tr></thead><tbody>
        ${done.map((p) => `<tr><td><b>${esc(p.username)}</b></td><td>${p.error ? `<span class="bad">⚠ ${esc(p.error)}</span>` : `<code style="font-size:18px">${esc(p.password)}</code>`}</td>
          <td>${p.kind}</td><td>${esc(p.doctorName || p.nurseName || p.where)}</td></tr>`).join('')}</tbody></table>`;
    const printIt = () => {
      // vytlačí sa len tabuľka s heslami (v novom okne), nie celá aplikácia
      const w = window.open('', '_blank', 'width=800,height=900');
      if (!w) { toast('Prehliadač zablokoval okno na tlač – heslá si odpíšte.', 'error'); return; }
      w.document.write(`<!doctype html><meta charset="utf-8"><title>AdNa – kontá</title><style>body{font:16px system-ui;padding:24px}
        table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:8px;text-align:left}code{font-size:18px}</style>
        <h2>Vyvolávací systém AdNa – prihlasovacie údaje</h2><p>${esc(location.origin)}/sestra</p>${tableHtml}`);
      w.document.close(); w.focus(); w.print();
    };
    const shown = modal({
      title: 'Kontá sú založené – heslá', okText: 'Mám ich zapísané', cancelText: 'Zavrieť',
      body: `<div>${tableHtml}</div>
        <div class="row" style="margin-top:12px"><button type="button" class="btn" id="bulk-print-btn">🖨 Vytlačiť heslá</button></div>
        <p class="hint">Adresa: ${esc(location.origin)}/sestra · Heslá sa už znova nezobrazia.</p>`,
    });
    document.getElementById('bulk-print-btn').onclick = printIt;
    await shown;
    renderAdmin();
  }

  // ---------- štart ----------
  async function boot() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    try {
      const st = await api('/api/setup/status');
      if (st.setupRequired) return showSetup();
      const me = await api('/api/auth/me').catch((e) => { if (e.status === 401) return null; throw e; });
      if (!me) return showLogin();
      S.user = me.user;
      startApp();
    } catch (e) {
      $view.innerHTML = `<div class="auth-wrap card"><h2>Server je nedostupný</h2><p>${esc(e.message)}</p>
        <p class="hint">Skontrolujte, či je server zapnutý a počítač pripojený do siete ambulancie.</p>
        <button class="btn btn-primary" id="retry">Skúsiť znova</button></div>`;
      document.getElementById('retry').onclick = boot;
      setTimeout(boot, 10000);
    }
  }

  function showSetup() {
    stopSocket();
    $topbar.hidden = true;
    $view.innerHTML = `<form class="auth-wrap card stack" id="f">
      <img class="auth-logo" src="adna-logo.png" alt="AdNa s.r.o.">
      <h1>Sestra</h1>
      <div class="sub">Prvotné nastavenie hesla personálu</div>
      <p class="hint">Inštalačný kód vypísal server pri prvom spustení do konzoly a uložil do súboru
        <b>server/data/SETUP-KOD.txt</b> na počítači so serverom.</p>
      <div class="field"><label for="code">Inštalačný kód</label><input type="text" id="code" autocomplete="off" required></div>
      <div class="field"><label for="p1">Nové heslo (aspoň 10 znakov)</label><input type="password" id="p1" autocomplete="new-password" required minlength="10"></div>
      <div class="field"><label for="p2">Zopakujte heslo</label><input type="password" id="p2" autocomplete="new-password" required></div>
      <div class="error-text" id="err"></div>
      <button class="btn btn-primary btn-xl" type="submit">Nastaviť heslo</button>
    </form>`;
    const f = document.getElementById('f');
    f.querySelector('#code').focus();
    f.onsubmit = async (e) => {
      e.preventDefault();
      const err = f.querySelector('#err');
      const p1 = f.querySelector('#p1').value, p2 = f.querySelector('#p2').value;
      if (p1.length < 10) { err.textContent = 'Heslo musí mať aspoň 10 znakov.'; return; }
      if (p1 !== p2) { err.textContent = 'Heslá sa nezhodujú.'; return; }
      try {
        await api('/api/setup', { body: { setupCode: f.querySelector('#code').value, password: p1 } });
        await api('/api/auth/login', { body: { username: 'admin', password: p1, deviceLabel: DEVICE } });
        toast('Heslo bolo nastavené.', 'ok');
        boot();
      } catch (e2) { err.textContent = e2.message; }
    };
  }

  function showLogin() {
    stopSocket();
    S.user = null; S.staff = null;
    $topbar.hidden = true;
    $view.innerHTML = `<form class="auth-wrap card stack" id="f">
      <img class="auth-logo" src="adna-logo.png" alt="AdNa s.r.o.">
      <h1>Sestra</h1>
      <div class="sub">Prihlásenie personálu</div>
      <div class="field"><label for="un">Konto</label><input type="text" id="un" autocomplete="username" autocapitalize="none" value="${esc(lsGet(LS_USER) || 'admin')}" required></div>
      <div class="field"><label for="pw">Heslo</label><input type="password" id="pw" autocomplete="current-password" required></div>
      <div class="error-text" id="err"></div>
      <button class="btn btn-primary btn-xl" type="submit" id="login-btn">Prihlásiť sa</button>
    </form>`;
    const f = document.getElementById('f');
    f.querySelector('#pw').focus();
    f.onsubmit = async (e) => {
      e.preventDefault();
      const btn = f.querySelector('#login-btn');
      btn.disabled = true;
      try {
        // meno konta bez diakritiky a veľkých písmen („Czetöová“ → czetoova), rovnako to robí server
        const un = f.querySelector('#un').value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
        const r = await api('/api/auth/login', { body: { username: un, password: f.querySelector('#pw').value, deviceLabel: DEVICE } });
        lsSet(LS_USER, un);
        S.user = r.user;
        startApp();
      } catch (e2) {
        if (e2.code === 'SETUP_REQUIRED') return showSetup();
        f.querySelector('#err').textContent = e2.status === 401
          ? `${e2.message} Skontrolujte aj pole Konto – prihlasujete sa ako „${f.querySelector('#un').value.trim()}“.`
          : e2.message;
        btn.disabled = false;
        f.querySelector('#pw').select();
      }
    };
  }

  function stopSocket() { if (S.socket) { S.socket.stop(); S.socket = null; } }

  function startApp() {
    $topbar.hidden = false;
    document.getElementById('tab-admin').hidden = S.user.role !== 'admin';
    document.getElementById('tab-stats').hidden = S.user.role !== 'admin';
    document.getElementById('tab-agents').hidden = S.user.role !== 'admin';
    document.getElementById('tab-revenue').hidden = S.user.role !== 'admin';
    const isDoc = !!S.user.doctorName;
    document.body.classList.toggle('is-doctor', isDoc);
    document.querySelector('.brand-title').textContent = isDoc ? 'Lekár' : 'Sestra';
    document.getElementById('tab-me').hidden = !isDoc && !S.user.nurseName;   // osobné konto lekára alebo sestry
    document.getElementById('tab-today').hidden = isDoc || S.user.role === 'admin';
    document.querySelector('.tab[data-view=history]').hidden = isDoc;
    stopSocket();
    $view.innerHTML = '<div class="center-msg">Načítava sa zoznam…</div>';
    S.socket = connect('staff', {
      onStatus: setConn,
      onOpen: () => { S.sentRoom = undefined; reportRoom(); },
      onUnauthorized: () => { toast('Prihlásenie vypršalo. Prihláste sa znova.', 'error'); showLogin(); },
      onMessage: (m) => {
        if (m.type === 'staff.state') {
          const first = !S.staff;
          S.staff = m.state;
          pickRoom();
          reportRoom();
          if (S.view === 'queue') renderQueue();
          else if (first) go(S.view);
          else if (S.view === 'revenue') revenueSoon();
          else liveStatsSoon();
        }
      },
    });
    go(S.view);
  }

  /** 2026-12-01 (Pali): serveru povieme, pri ktorej ambulancii je tento počítač – v „Kto je prihlásený“ sa ukáže pri nej. */
  function reportRoom() {
    if (!S.socket || !S.socket.send || S.roomId == null || S.sentRoom === S.roomId) return;
    if (S.socket.send({ type: 'room', roomId: S.roomId })) S.sentRoom = S.roomId;
  }
  function go(view) {
    S.view = view;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    if (view === 'queue') renderQueue();
    if (view === 'history') renderHistory();
    if (view === 'admin') renderAdmin();
    if (view === 'stats') renderStats();
    if (view === 'agents') renderAgents();
    if (view === 'revenue') renderRevenue();
    if (view === 'me') renderMe();
    if (view === 'today') renderToday();
  }
  document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => go(t.dataset.view); });
  document.getElementById('btn-logout').onclick = async () => {
    const ok = await confirmDialog('Odhlásiť sa?', 'Na tomto počítači bude potrebné znova zadať heslo.', 'Odhlásiť');
    if (!ok) return;
    lockRoom(null);   // 2026-12-04: po novom prihlásení si sestra vyberie ambulanciu znova
    S.roomAsked = false;
    try { await api('/api/auth/logout', { body: {} }); } catch {}
    showLogin();
  };

  // hodiny v hlavičke
  function tick() {
    const d = new Date();
    document.getElementById('clock-time').textContent = d.toLocaleTimeString('sk-SK', { hour: '2-digit', minute: '2-digit' });
    document.getElementById('clock-date').textContent = d.toLocaleDateString('sk-SK', { weekday: 'long', day: 'numeric', month: 'long' });
  }
  tick(); setInterval(tick, 15000);

  // po aktualizácii servera sa aplikácia načíta znova sama – len keď používateľ práve nič nevypĺňa
  let bootId = null;
  async function checkBoot() {
    try {
      const h = await (await fetch('/api/health', { cache: 'no-store' })).json();
      if (!h.boot) return;
      if (bootId && h.boot !== bootId) {
        const a = document.activeElement;
        const typing = a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.value;
        if (document.getElementById('modal-root').children.length || typing || S.busy) return;   // skúsi o minútu
        location.reload(); return;
      }
      bootId = h.boot;
    } catch {}
  }
  checkBoot(); setInterval(checkBoot, 60000);

  // ---------- zoznam ----------
  // v2.1: každá ambulancia vidí predvolene svojich pacientov (+ spoločných, napr. z tabletu)
  const showAll = () => lsGet(LS_ALL) === '1';
  // 2026-12-02: spoločný pacient patrí k jednej obrazovke – Amb. 1 a 2 nevidia spoločných pacientov druhej čakárne (Amb. 3, USG) a naopak
  const mineFilter = (t) => t.homeRoomId === S.roomId || (t.homeRoomId != null && groupIds().includes(t.homeRoomId)) || (t.homeRoomId == null && (S.roomId == null || (t.screen || 1) === roomScreen(S.roomId)));
  const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`);
  // v2: poradie = plánovaný čas (ak je zadaný), inak čas príchodu – rovnako ako na serveri
  const orderKey = (t) => t.plannedAt || t.createdAt;
  // 2026-11-30 (Pali): odložený pacient (napr. čaká na zákrok) ide v rade na koniec – nezdržiava ďalších
  const offLast = (a, b) => (!!a.statsOff) - (!!b.statsOff);
  const byDocOrder = (a, b) => offLast(a, b) || String(a.toDoctorAt || a.createdAt).localeCompare(String(b.toDoctorAt || b.createdAt)) || a.seq - b.seq;
  const byOrder = (a, b) => offLast(a, b) || orderKey(a).localeCompare(orderKey(b)) || a.seq - b.seq;
  /** Odchýlka od plánovaného času v minútach (kladné = meškanie). */
  function plannedBadge(t, now) {
    if (!t.plannedAt) return '<span class="hint">—</span>';
    const late = Math.round((now - Date.parse(t.plannedAt)) / 60000);
    const tol = (S.staff && S.staff.settings.onTimeMinutes) || 0;
    const cls = late > tol ? 'late' : 'ok';
    const txt = late > tol ? `+${late} min` : late < -tol ? `o ${-late} min` : 'teraz';
    return `<b>${esc(fmtTime(t.plannedAt))}</b> <span class="delta ${cls}">${txt}</span>`;
  }
  /** 2026-11-18 (Pali): čakanie farebne – červené pri meškaní oproti termínu, zelené pri skoršom príchode (vždy aj s textom). */
  function waitBadge(t, since, now) {
    const w = esc(fmtWait(since, now));
    if (t.statsOff) return `<b class="wait-pill off" title="Odložený pacient – tento čas sa do štatistík nepočíta">${w}</b>`;
    if (!t.plannedAt) return `<b class="wait-pill">${w}</b>`;
    const late = Math.round((now - Date.parse(t.plannedAt)) / 60000);
    const tol = (S.staff && S.staff.settings.onTimeMinutes) || 0;
    return late > tol ? `<b class="wait-pill late" title="Mešká ${fmtMin(late)} oproti termínu">${w}</b>`
      : late < -tol ? `<b class="wait-pill ok" title="Do termínu ostáva ${fmtMin(-late)}">${w}</b>` : `<b class="wait-pill ok" title="Načas">${w}</b>`;
  }
  function printBadge(p) {
    if (!p || !p.status) return '';
    return `<span class="badge b-p-${esc(p.status)}" title="${esc(p.message || '')}">${esc(PRINT_TEXT[p.status] || p.status)}</span>`;
  }

  /**
   * 2026-11-17: typ a identifikátor pacienta (prichádzajú zo servera len prihlásenému personálu – sestry, lekári, správca;
   * obrazovka v čakárni ani tablet ich nemajú).
   */
  /** 2026-11-20 (Pali): nové výkony majú modré pozadie štítka. */
  const BLUE_TYPES = ['Vstup', 'Vstup hemoroidy', 'Kontrola hemoroidy', 'Pooperačná kontrola hemoroidy'];
  const typeClass = (x) => (BLUE_TYPES.includes(x) ? ' blue' : /^Vstupn/.test(x) ? ' entry' : '');
  /** 2026-11-30 (Pali): odložený pacient – mimo časových štatistík (čakanie, meškanie, časy u sestry a lekára). */
  const OFF_SHORT = { zakrok: 'Odložený – zákrok', odlozeny: 'Odložený', omyl: 'Mimo štatistík – omyl', ine: 'Mimo štatistík' };
  // 2026-12-02: s čím pacient prišiel (výber v kiosku) – len pre personál
  const reasonPill = (t) => (t && t.visitReason ? ` <span class="reason-pill" title="Výber pacienta v kiosku">${esc(t.visitReason)}</span>` : '');
  const offPill = (t) => (t && t.statsOff ? ` <span class="off-pill" title="${esc(t.statsOffLabel || '')} – do časových štatistík sa nepočíta">${esc(OFF_SHORT[String(t.statsOff).split(':')[0]] || 'Mimo štatistík')}</span>` : '');
  const offBtn = (t, dis, label = 'Odložiť') => (t.statsOff
    ? `<button class="btn btn-sm btn-ghost needs-online" data-act="stats-on" data-id="${t.id}" ${dis} title="Pacient sa bude znova počítať do časových štatistík">▶ Do štatistík</button>`
    : `<button class="btn btn-sm btn-pause needs-online" data-act="stats-off" data-id="${t.id}" ${dis} title="Pacient ide von počkať (napr. na zákrok) – nevracia sa k sestre a jeho čas sa do štatistík nepočíta">${label}</button>`);
  function identPill(t) {
    if (!t) return '';
    return (t.patientType ? `<span class="type-pill${typeClass(t.patientType)}" title="Typ pacienta – na obrazovke v čakárni sa neukáže">${esc(t.patientType)}</span>` : '')
      + (t.patientType && t.staffNote ? ' ' : '')
      + (t.staffNote ? `<span class="ident-pill" title="Identifikátor – vidí len personál, na obrazovke v čakárni sa neukáže">🏷 ${esc(t.staffNote)}</span>` : '');
  }
  const hasPriv = (t) => !!(t && (t.staffNote || t.patientType));
  const identField = (t) => {
    const types = (S.staff && S.staff.patientTypes) || [];
    const cur = t && t.patientType;
    return `<div class="row" style="margin-top:14px">
      <div class="field"><label for="m-type">Typ pacienta</label><select id="m-type"><option value="" ${cur ? '' : 'selected'}>— nevybraný —</option>
        ${types.map((x) => `<option class="${typeClass(x).trim()}" ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></div>
      <div class="field"><label for="m-ident">Identifikátor pacienta (nepovinné)</label>
        <input id="m-ident" autocomplete="off" maxlength="60" placeholder="napr. meno alebo poznámka" value="${esc((t && t.staffNote) || '')}"></div></div>
    <p class="hint">Typ a identifikátor vidí len personál v tejto aplikácii (sestry, lekári). Na obrazovke v čakárni ani na tablete sa neukážu. Identifikátor sa po skončení dňa vymaže.</p>`;
  };
  const identBody = (root) => ({ staffNote: root.querySelector('#m-ident').value, patientType: root.querySelector('#m-type').value || null });

  /** 2026-11-18 (Pali): kam pacient z čakárne ide – k sestre (potom k lekárovi), alebo rovno k lekárovi. */
  const stageField = (cur) => `<div class="field" style="margin-top:14px"><label for="m-stage">Pacient ide</label><select id="m-stage">
    <option value="nurse" ${cur === 'doctor' ? '' : 'selected'}>k sestre (potom k lekárovi)</option>
    <option value="doctor" ${cur === 'doctor' ? 'selected' : ''}>rovno k lekárovi (bez sestry)</option></select></div>`;
  const stageSelect = (t, dis) => `<select class="stage-sel needs-online" data-stage-for="${t.id}" ${dis} aria-label="Kam ide pacient ${esc(t.code)}" title="Zmeniť, ku komu pacient ide">
    <option value="nurse" ${t.stage === 'doctor' ? '' : 'selected'}>ide k sestre</option><option value="doctor" ${t.stage === 'doctor' ? 'selected' : ''}>ide k lekárovi</option></select>`;

  function renderQueue() {
    const st = S.staff;
    if (!st) { $view.innerHTML = '<div class="center-msg">Načítava sa zoznam…</div>'; return; }
    const off = S.conn !== 'online';
    const dis = off ? 'disabled' : '';
    const active = roomsActive();
    document.getElementById('who').innerHTML = `<b>${esc(S.user.doctorName || S.user.nurseName || S.user.username)}</b>${S.user.roomId ? ' · ' + esc(roomName(S.user.roomId)) : ''}`;
    const all = showAll();
    const mine = (t) => all || mineFilter(t);
    const isDocAcc = !!S.user.doctorName;
    // 2026-11-17: dva kroky – rad k sestre (podľa termínu) a rad k lekárovi (podľa toho, kedy ich sestra poslala)
    const waitingNurse = st.tickets.filter((t) => t.status === 'waiting' && (t.stage || 'nurse') === 'nurse' && mine(t)).sort(byOrder);
    const waitingDoc = st.tickets.filter((t) => t.status === 'waiting' && t.stage === 'doctor' && mine(t)).sort(byDocOrder);
    // hlavný rad: sestra volá k sebe, lekár k sebe
    const waiting = isDocAcc ? waitingDoc : waitingNurse;
    const called = st.tickets.filter((t) => t.status === 'called' && (all || groupIds().includes(t.roomId) || mineFilter(t))).sort((a, b) => (b.calledAt || '').localeCompare(a.calledAt || ''));
    const finished = st.tickets.filter((t) => (t.status === 'done' || t.status === 'absent') && (all || groupIds().includes(t.roomId) || mineFilter(t))).sort((a, b) => (b.finishedAt || '').localeCompare(a.finishedAt || ''));
    const nWaitAll = st.tickets.filter((t) => t.status === 'waiting' && (isDocAcc ? t.stage === 'doctor' : (t.stage || 'nurse') === 'nurse')).length;
    const nurseNow = (st.nurses || {})[S.roomId] || null;
    const delay = (st.settings.roomDelays || {})[S.roomId];
    const doctor = (st.doctors || {})[S.roomId] || null;
    const closedHere = isClosed(S.roomId);
    const printProblems = st.tickets.filter((t) => (t.status === 'waiting' || t.status === 'called') && t.print && (t.print.status === 'failed' || t.print.status === 'unverified'));
    const now = Date.now();
    const def = Number(lsGet(LS_ROOM));
    const locked = lockedRoom(), roomSel = roomChoices();   // 2026-12-04: sestra vidí len svoju ambulanciu (2. poschodie: 3 a 4)
    const nurse = !S.user.doctorName;   // lekár pacientov nepridáva, nepresúva ani neruší

    const alerts = [];
    if (off) alerts.push(`<div class="alert alert-danger" role="alert"><div class="grow"><b>Bez spojenia so serverom.</b> Zobrazený zoznam nemusí byť aktuálny, akcie sú dočasne vypnuté. Spojenie sa obnoví automaticky.</div></div>`);
    // bez kiosku (čísla prideľuje sestra) upozornenie na vypnutú tlač nemá zmysel – ukáže sa, až keď príde číslo z tabletu
    if (!st.settings.printer.enabled && st.tickets.some((t) => t.source !== 'card')) alerts.push(`<div class="alert alert-warn"><div class="grow"><b>Tlač lístkov je vypnutá.</b> Pacienti dostanú číslo len na obrazovke tabletu.${S.user.role === 'admin' ? ' Zapnete ju v Nastaveniach.' : ''}</div></div>`);
    for (const t of printProblems) {
      alerts.push(`<div class="alert ${t.print.status === 'failed' ? 'alert-danger' : 'alert-warn'}" data-print-alert="${t.id}"><div class="grow">
        <b>Lístok ${esc(t.code)}: ${esc(PRINT_TEXT[t.print.status])}.</b> ${esc(t.print.message || '')}</div>
        <button class="btn btn-sm needs-online" data-act="reprint" data-id="${t.id}" ${dis}>Znovu vytlačiť lístok</button></div>`);
    }
    // 2026-11-27 (Pali): server ukončil zabudnutého pacienta sám po 2 h – upozornenie, kto ho zabudol ukončiť
    for (const a of st.autoDone || []) {
      if (S.user.doctorName && a.stage !== 'doctor') continue;   // lekárovi len jeho vlastné
      alerts.push(`<div class="alert alert-warn" role="alert"><div class="grow"><b>Pacient ${esc(a.code)}${a.room ? ` (${esc(a.room)})` : ''} bol o ${esc(fmtTime(a.at))} ukončený automaticky</b> –
        ${esc(a.note || 'zabudnuté ukončenie')}${a.who ? `: <b>${esc(a.who)}</b>` : ''} (bez ďalšieho kroku od ${esc(fmtTime(a.since))}). Ráta sa to do štatistiky „Zabudnuté ukončenie“.</div></div>`);
    }
    // 2026-12-02 (Pali): každá ambulancia ukončuje sama – 1) prijímanie pacientov, 2) deň so zápisom tržby
    const intakeHere = (st.intakeEnded || {})[S.roomId], revHere = (st.revenueDone || {})[S.roomId];
    // 2026-12-02 (Pali): pokladňa bez vyvolávania (napr. USG, kým tam nebeží vyvolávací systém) – sestra len zapíše tržbu.
    // Konto priradené k vypnutej ambulancii dostane hore výzvu; inak tlačidlo „Tržba pokladne bez vyvolávania“.
    const offRooms = st.rooms.filter((r) => !r.active);
    const myOff = nurse && S.user.roomId != null ? offRooms.find((r) => r.id === S.user.roomId) : null;
    if (myOff) {
      const rv = (st.revenueDone || {})[myOff.id];
      alerts.push(`<div class="alert alert-info rev-only" role="status"><div class="grow"><b>💶 ${esc(myOff.name)}: ${rv ? `tržba je zapísaná (${esc(fmtTime(rv.updatedAt || rv.at))}).` : 'vyvolávanie tu ešte nebeží – na konci dňa tu len zapíšete tržbu.'}</b></div>
        ${rv ? '' : `<button class="btn btn-sm needs-online" data-act="shift" data-room="${myOff.id}" ${dis}>🔄 Striedanie smien</button>`}
        <button class="btn btn-sm ${rv ? '' : 'btn-primary'} needs-online" data-act="revenue" data-room="${myOff.id}" ${dis}>${rv ? 'Opraviť tržbu' : '💶 Ukončiť deň – zapísať tržbu'}</button></div>`);
    }
    const anyRoomEnded = Object.keys(st.intakeEnded || {}).length > 0;
    // 2026-12-02 (Pali): uzavretá smena (ranná → poobedná) – deň pokračuje, na konci sa zapíše posledná smena
    const shiftsHere = (st.shiftsDone || {})[S.roomId] || [];
    if (shiftsHere.length && !revHere) {
      const ls = shiftsHere[shiftsHere.length - 1];
      alerts.push(`<div class="alert alert-info shift-done" role="status"><div class="grow"><b>🔄 ${esc(roomName(S.roomId))}: ${shiftsHere.length === 1 ? '1. smena je uzavretá' : `uzavreté smeny: ${shiftsHere.length}`} (posledná o ${esc(fmtTime(ls.at))}${ls.closedBy ? `, ${esc(ls.closedBy)}` : ''}).</b>
        Deň pokračuje ďalšou smenou. Na konci dňa stlačte <b>Ukončiť deň</b> a zapíšte tržbu poslednej smeny – tržba dňa sa sčíta.</div>
        ${nurse ? `<button class="btn btn-sm needs-online" data-act="shift-fix" ${dis}>Opraviť tržbu smeny</button>` : ''}</div>`);
    }
    if (revHere) alerts.push(`<div class="alert alert-info day-end" role="status"><div class="grow"><b>✅ ${esc(roomName(S.roomId))}: deň je ukončený, tržba zapísaná o ${esc(fmtTime(revHere.updatedAt || revHere.at))}.</b>
      ${st.dayEnd ? 'Tablet už nevydáva poradové čísla.' : 'Ostatné ambulancie ešte prijímajú pacientov.'}</div>
      ${nurse ? `<button class="btn btn-sm needs-online" data-act="revenue" ${dis}>Opraviť tržbu</button>` : ''}</div>`);
    else if (intakeHere) alerts.push(`<div class="alert alert-info day-end" role="status"><div class="grow"><b>🏁 ${esc(roomName(S.roomId))}: prijímanie pacientov je ukončené (od ${esc(fmtTime(intakeHere.at))}).</b>
      Čakajúcich ešte môžete vyvolať. ${st.dayEnd ? 'Tablet už nevydáva poradové čísla.' : 'Tablet vydáva čísla, kým prijíma iná ambulancia.'} Na úplnom konci stlačte <b>Ukončiť deň</b> a zapíšte tržbu.</div>
      ${nurse ? `<button class="btn btn-sm needs-online" data-act="day-reopen" ${dis}>Obnoviť príjem</button>
        <button class="btn btn-sm btn-primary needs-online" data-act="revenue" ${dis}>💶 Ukončiť deň</button>` : ''}</div>`);
    else if (st.dayEnd) alerts.push(`<div class="alert alert-info day-end" role="status"><div class="grow"><b>🏁 Príjem pacientov je ukončený (od ${esc(fmtTime(st.dayEnd.at))}).</b>
      Tablet už nevydáva poradové čísla a obrazovka v čakárni oznamuje, že dnes už nových pacientov neprijímame. Čakajúcich ešte môžete vyvolať.</div>
      ${nurse && !anyRoomEnded ? `<button class="btn btn-sm needs-online" data-act="day-reopen-all" ${dis}>Obnoviť príjem</button>` : ''}</div>`);
    // 2026-12-04: jedna sestra pre viac ambulancií (2. poschodie) – upozornenie, ak v druhej ešte nie je zadaný lekár alebo sestra
    for (const gid of groupIds()) {
      if (gid === S.roomId || isClosed(gid) || ((st.doctors || {})[gid] && (st.nurses || {})[gid])) continue;
      alerts.push(`<div class="alert alert-warn" role="alert"><div class="grow"><b>⚠ ${esc(roomName(gid))}: nie je zadaný ${(st.doctors || {})[gid] ? 'sestra' : 'lekár'}.</b> Bez lekára sa tu pacient nedá vyvolať.</div>
        <button class="btn btn-sm needs-online" data-act="staff-other" data-room="${gid}" ${dis}>Zadať lekára a sestru</button></div>`);
    }
    if (closedHere) alerts.push(`<div class="alert alert-info" role="status"><div class="grow"><b>${esc(roomName(S.roomId))}: dnes tu neordinuje nikto.</b>
      Ambulancia sa nezobrazuje na obrazovke v čakárni ani vo výbere ambulancie. Keď v nej niekto začne ordinovať, zadajte lekára alebo vyvolajte pacienta.</div>
      ${nurse ? `<button class="btn btn-sm needs-online" data-act="room-reopen" ${dis}>Ambulancia ordinuje</button>` : ''}</div>`);
    if (st.announcement) alerts.push(`<div class="alert alert-danger" role="status"><div class="grow"><b>📢 Mimoriadny oznam v čakárni:</b> ${esc(st.announcement.text)}
      <span class="hint">(od ${esc(fmtTime(st.announcement.at))})</span></div>
      <button class="btn btn-sm needs-online" data-act="announce-edit" ${dis}>Upraviť</button>
      <button class="btn btn-sm btn-primary needs-online" data-act="announce-clear" ${dis}>Zrušiť oznam</button></div>`);
    if (delay) alerts.push(`<div class="alert alert-warn"><div class="grow"><b>${esc(roomName(S.roomId))}: v čakárni sa zobrazuje meškanie ${esc(fmtMin(delay.minutes))}.</b>
      ${delay.text ? esc(delay.text) + '. ' : ''}Oznam sa zruší sám pri vyvolaní ďalšieho pacienta.</div>
      <button class="btn btn-sm needs-online" data-act="delay-clear" ${dis}>Zrušiť oznam</button></div>`);
    if (st.previousDayOpen && !S.user.doctorName) alerts.push(`<div class="alert alert-info"><div class="grow">Z dňa ${esc(fmtDay(st.previousDayOpen.day))} ostalo
      ${st.previousDayOpen.count} neukončených čísel. Do dnešného zoznamu sa neprenášajú.</div>
      <button class="btn btn-sm" data-act="open-history" data-day="${esc(st.previousDayOpen.day)}">Zobraziť v histórii</button></div>`);

    // 2026-11-18 (Pali): rýchla zmena ambulancie priamo v riadku radu k lekárovi (2026-11-23 aj v rade k sestre)
    const roomQuick = (t, dis) => `<select class="room-sel amb-pill ${roomColor(t.homeRoomId)} needs-online" data-room-for="${t.id}" ${dis} aria-label="Ambulancia pacienta ${esc(t.code)}" title="Zmeniť ambulanciu">
      ${active.map((r) => `<option value="${r.id}" ${r.id === t.homeRoomId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}<option value="" ${t.homeRoomId ? '' : 'selected'}>Ktorákoľvek</option></select>`;
    const waitRows = waitingNurse.map((t, i) => `<tr data-ticket="${t.id}">
      <td class="code">${esc(t.code)}</td><td class="t-room">${nurse ? roomQuick(t, dis) : ambPill(t.homeRoomId, t.homeRoomName)}${t.source === 'card' ? '' : ' ' + printBadge(t.print)}${hasPriv(t) ? ' ' + identPill(t) : ''}${reasonPill(t)}${offPill(t)}</td>
      <td class="nw t-times"><span class="tl t-plan"><i>termín</i> ${plannedBadge(t, now)}</span><span class="tl t-arr"><i>príchod</i> <b>${esc(fmtTime(t.createdAt))}</b></span><span class="tl t-wait"><i>čaká</i> ${waitBadge(t, t.createdAt, now)}</span></td>
      <td class="actions"><div class="acts">
        <button class="btn btn-sm btn-primary needs-online" data-act="call" data-id="${t.id}" ${dis} title="${isDocAcc ? 'Pacienta si vezmete rovno k sebe (bez sestry)' : 'Vyvolať k sestre'}">${isDocAcc ? 'Vyvolať k sebe' : 'Vyvolať'}${i > 0 || isDocAcc ? '…' : ''}</button>
        <button class="btn btn-sm needs-online" data-act="absent" data-id="${t.id}" ${dis} title="Pacient neprišiel alebo odišiel">⊘ Neprítomný</button>
        ${nurse ? `${stageSelect(t, dis)}
        <button class="btn btn-sm needs-online" data-act="edit" data-id="${t.id}" ${dis} title="Upraviť číslo, čas objednania alebo ambulanciu (napr. pacienta prevezme druhá ambulancia)">✎ Upraviť</button>
        <button class="btn btn-sm btn-danger needs-online" data-act="cancel" data-id="${t.id}" ${dis} title="Zmazať chybne zadaného pacienta">✕ Zmazať</button>` : ''}
        ${t.source === 'card' ? '' : `<button class="btn btn-sm btn-ghost needs-online" data-act="reprint" data-id="${t.id}" ${dis} title="Znovu vytlačiť lístok">🖨 Tlač</button>`}
      </div></td></tr>`).join('');

    const docRows = waitingDoc.map((t, i) => `<tr data-ticket="${t.id}">
      <td class="code">${esc(t.code)}</td><td class="t-room">${nurse ? roomQuick(t, dis) : ambPill(t.homeRoomId, t.homeRoomName)}${hasPriv(t) ? ' ' + identPill(t) : ''}${reasonPill(t)}${offPill(t)}</td>
      <td class="nw t-times"><span class="tl t-plan"><i>termín</i> ${plannedBadge(t, now)}</span><span class="tl"><i>u sestry</i> ${t.nurseCalledAt ? `<b>${esc(fmtTime(t.nurseCalledAt))}</b>` : '<span class="hint" title="Pacient nebol u sestry">—</span>'}</span><span class="tl"><i>k lekárovi</i> <b>${esc(fmtTime(t.toDoctorAt))}</b></span><span class="tl t-wait"><i>čaká</i> ${waitBadge(t, t.toDoctorAt || t.createdAt, now)}</span></td>
      <td class="actions"><div class="acts">
        <button class="btn btn-sm btn-primary needs-online" data-act="call" data-id="${t.id}" ${dis} title="Vyvolať k lekárovi – na TV sa ukáže lekár">Vyvolať k lekárovi${i > 0 ? '…' : ''}</button>
        <button class="btn btn-sm needs-online" data-act="done" data-id="${t.id}" ${dis} title="Ukončiť pacienta bez vyvolania (napr. pri omyle) – dá sa vrátiť v zozname Ukončení a neprítomní">✓ Ukončený</button>
        <button class="btn btn-sm needs-online" data-act="absent" data-id="${t.id}" ${dis} title="Pacient neprišiel alebo odišiel">⊘ Neprítomný</button>
        ${offBtn(t, dis)}
        ${nurse ? `<button class="btn btn-sm needs-online" data-act="to-nurse" data-id="${t.id}" ${dis} title="Pacient sa vráti do radu k sestre (tabuľka Čakajú na sestru)">← Späť k sestre</button>
        <button class="btn btn-sm needs-online" data-act="edit" data-id="${t.id}" ${dis} title="Upraviť číslo, ambulanciu, typ alebo to, ku komu pacient ide">✎ Upraviť</button>` : ''}
      </div></td></tr>`).join('');

    const stagePill = (t) => (t.stage === 'doctor' ? '<span class="stage-pill doc">u lekára</span>'
      : t.stage === 'final' ? '<span class="stage-pill nurse fin">u sestry · ukončenie</span>' : '<span class="stage-pill nurse">u sestry</span>');
    // 2026-11-18 (Pali): po lekárovi ide pacient späť k sestre na ukončenie (platba, papiere) – „Ukončený“ potvrdí až sestra
    const finalRow = (t) => `<tr data-ticket="${t.id}" class="is-final ${roomColor(t.roomId)}">
      <td class="code">${esc(t.code)}</td><td class="c-room">${stagePill(t)} ${t.roomName ? ambPill(t.roomId, t.roomName) : ''}${hasPriv(t) ? ' ' + identPill(t) : ''}</td><td class="c-time">od lekára ${esc(fmtTime(t.finalAt))}</td>
      <td class="c-count">${t.callCount}×</td>
      <td class="actions"><div class="acts">
        ${nurse ? `<button class="btn btn-sm btn-primary needs-online" data-act="done" data-id="${t.id}" ${dis} title="Pacient zaplatil, má papiere a odchádza">✓ Ukončený</button>` : ''}
        <button class="btn btn-sm needs-online" data-act="back-to-doctor" data-id="${t.id}" ${dis} title="Omyl – pacient je ešte u lekára">← Späť k lekárovi</button>
        ${nurse ? `<button class="btn btn-sm needs-online" data-act="absent" data-id="${t.id}" ${dis} title="Pacient neprišiel alebo odišiel">⊘ Neprítomný</button>
        <button class="btn btn-sm btn-ghost needs-online" data-act="note" data-id="${t.id}" ${dis} title="Typ pacienta a identifikátor (vidí len personál)">🏷 Identifikátor</button>` : ''}
        ${nurse ? `<button class="btn btn-sm needs-online" data-act="move-room" data-id="${t.id}" ${dis} title="Pacient musí ísť do inej ambulancie (napr. k inému lekárovi) – odíde do čakárne a zaradí sa do jej radu">⇄ Zmeniť ambulanciu</button>` : ''}
      </div></td></tr>`;
    const calledRow = (t) => (t.stage === 'final' ? finalRow(t) : `<tr data-ticket="${t.id}" class="${roomColor(t.roomId)}">
      <td class="code">${esc(t.code)}</td><td class="c-room">${stagePill(t)} ${t.roomName ? ambPill(t.roomId, t.roomName) : ''}${hasPriv(t) ? ' ' + identPill(t) : ''}${reasonPill(t)}${offPill(t)}</td><td class="c-time">vyvolaný ${esc(fmtTime(t.calledAt))}</td>
      <td class="c-count">${t.callCount}×</td>
      <td class="actions"><div class="acts">
        ${nurse && t.stage !== 'doctor' ? `<button class="btn btn-sm btn-primary needs-online" data-act="to-doctor" data-id="${t.id}" ${dis} title="Pacient ide von do čakárne a lekár si ho vyvolá – na TV sa ukáže lekár">→ K lekárovi</button>
        <button class="btn btn-sm btn-dark needs-online" data-act="to-doctor-direct" data-id="${t.id}" ${dis} title="Pacient ide k lekárovi hneď, bez čakania v čakárni">→ Priamo k lekárovi</button>` : ''}
        ${t.stage === 'doctor' ? `<button class="btn btn-sm btn-primary needs-online" data-act="to-final" data-id="${t.id}" ${dis} title="Vyšetrenie u lekára sa skončilo – pacient ide k sestre (platba, papiere), ukončí ho sestra">→ K sestre na ukončenie</button>` : ''}
        ${nurse && t.stage !== 'doctor' ? `<button class="btn btn-sm needs-online" data-act="done" data-id="${t.id}" ${dis} title="Pacient odchádza bez lekára">✓ Ukončený bez lekára</button>` : ''}
        <button class="btn btn-sm needs-online" data-act="recall" data-id="${t.id}" ${dis} title="Zopakovať vyvolanie na obrazovke">🔔 Zopakovať</button>
        <button class="btn btn-sm needs-online" data-act="absent" data-id="${t.id}" ${dis} title="Pacient neprišiel alebo odišiel">⊘ Neprítomný</button>
 <button class="btn btn-sm btn-ghost needs-online" data-act="requeue" data-id="${t.id}" ${dis} title="Vrátiť medzi čakajúcich">↩ Vrátiť</button>
        ${offBtn(t, dis)}
        ${nurse ? `<button class="btn btn-sm btn-ghost needs-online" data-act="note" data-id="${t.id}" ${dis} title="Typ pacienta a identifikátor (vidí len personál)">🏷 Identifikátor</button>` : ''}
        ${nurse ? `<button class="btn btn-sm needs-online" data-act="move-room" data-id="${t.id}" ${dis} title="Pacient musí ísť do inej ambulancie (napr. k inému lekárovi) – odíde do čakárne a zaradí sa do jej radu">⇄ Zmeniť ambulanciu</button>` : ''}
      </div></td></tr>`);

    // 2026-11-18 (Pali): „Práve v ambulancii“ rozdelené – kto je u sestry (aj na ukončení) a kto u lekára
    const atNurse = called.filter((t) => t.stage !== 'doctor'), atDoctor = called.filter((t) => t.stage === 'doctor');
    // 2026-11-18 (Pali): každý má samostatné okno – pacient sa zobrazuje v okne toho, u koho práve je
    const grp = (cls, title, list, empty) => `<section class="card now ${cls}"><div class="panel-title"><h2><span class="live-dot" aria-hidden="true"></span>${title} (${list.length})</h2></div>
      ${list.length ? `<table><tbody>${list.map(calledRow).join('')}</tbody></table>` : `<div class="empty">${empty}</div>`}</section>`;
    const calledRows = grp('now-nurse', 'Práve u sestry', atNurse, 'U sestry teraz nie je nikto.') + grp('now-doctor', 'Práve u lekára', atDoctor, 'U lekára teraz nie je nikto.');

    // 2026-11-18 (Pali): ukončení a neprítomní dole na celú šírku so všetkými údajmi
    const tm = (v) => (v ? esc(fmtTime(v)) : '<span class="hint">—</span>');
    const finRows = finished.slice(0, 60).map((t) => `<tr data-ticket="${t.id}">
      <td class="code">${esc(t.code)}</td><td><span class="badge b-${t.status}">${esc(STATUS_TEXT[t.status])}</span></td>
      <td class="f-pat">${hasPriv(t) ? identPill(t) : '<span class="hint">—</span>'}${offPill(t)}</td>
      <td>${t.roomName || t.homeRoomName ? ambPill(t.roomName ? t.roomId : t.homeRoomId, t.roomName || t.homeRoomName) : ''}</td>
      <td class="nw">${t.plannedAt ? `<b>${esc(fmtTime(t.plannedAt))}</b>` : '<span class="hint">—</span>'}</td>
      <td class="nw">${tm(t.createdAt)}</td><td class="nw">${tm(t.nurseCalledAt)}</td><td class="nw">${tm(t.toDoctorAt)}</td>
      <td class="nw">${tm(t.stage === 'doctor' || t.stage === 'final' ? t.calledAt : null)}</td><td class="nw">${tm(t.finalAt)}</td><td class="nw"><b>${tm(t.finishedAt)}</b></td>
      <td class="actions"><div class="acts"><button class="btn btn-sm btn-ghost needs-online" data-act="requeue" data-id="${t.id}" ${dis} title="Vrátiť medzi čakajúcich">↩ Vrátiť</button>
        ${nurse && t.status !== 'cancelled' ? `<button class="btn btn-sm needs-online" data-act="move-room" data-id="${t.id}" ${dis} title="Opraviť ambulanciu, v ktorej pacient bol (aj v štatistikách)">⇄ Ambulancia</button>` : ''}
        ${offBtn(t, dis, 'Mimo štatistík')}</div></td></tr>`).join('');

    // ďalší na rade – veľká karta s hlavnou akciou
    const next = waiting[0] || null;
    let heroInfo;
    if (next) {
      const pills = hasPriv(next) ? [identPill(next)] : [];
      pills.push(`<span class="pill">príchod ${esc(fmtTime(next.createdAt))}</span>`, `<span class="pill">čaká ${esc(fmtWait(next.createdAt, now))}</span>`);
      if (next.plannedAt && !isDocAcc) {
        const late = Math.round((now - Date.parse(next.plannedAt)) / 60000);
        const tol = st.settings.onTimeMinutes || 0;
        pills.push(late > tol ? `<span class="pill late">mešká sa ${esc(fmtMin(late))}</span>` : `<span class="pill ok">v čase</span>`);
      }
      heroInfo = `<div class="hero-kicker">${isDocAcc ? 'Ďalší na rade k lekárovi' : 'Ďalší na rade k sestre'}</div>
        <div class="hero-main">${isDocAcc ? 'Od sestry ' + esc(fmtTime(next.toDoctorAt)) : next.plannedAt ? 'Termín ' + esc(fmtTime(next.plannedAt)) : 'Bez termínu'}${waiting.length > 1 ? ` · potom ešte ${waiting.length - 1}` : ''}</div>
        <div class="hero-meta">${pills.join('')}</div>`;
    } else {
      heroInfo = `<div class="hero-kicker">${isDocAcc ? 'Ďalší na rade k lekárovi' : 'Ďalší na rade k sestre'}</div><div class="hero-main">${isDocAcc ? 'Na lekára nikto nečaká' : 'Nikto nečaká'}</div>
        <div class="hero-meta"><span class="pill">${isDocAcc ? 'Pacientov k vám posiela sestra' : 'Pacienta pridáte tlačidlom „+ Pacient“'}</span></div>`;
    }

    function nurseSection() {
      return `<div><div class="section-title"><h2>Čakajú na sestru (${waitingNurse.length})</h2><span class="hint">${esc(fmtDay(st.day))}</span></div>
        ${waitingNurse.length ? `<table id="tbl-waiting"><thead><tr><th>Číslo</th><th>Ambulancia</th><th title="Termín objednania, príchod a čakanie">Časy</th><th></th></tr></thead><tbody>${waitRows}</tbody></table>`
          : '<div class="empty">Nikto nečaká.</div>'}</div>`;
    }
    function docSection() {
      return `<div><div class="section-title"><h2>Čakajú na lekára (${waitingDoc.length})</h2><span class="hint">po sestre alebo rovno k lekárovi</span></div>
        ${waitingDoc.length ? `<table id="tbl-doctor"><thead><tr><th>Číslo</th><th>Ambulancia</th><th title="Termín objednania, vyvolanie sestrou, zaradenie k lekárovi a čakanie">Časy</th><th></th></tr></thead><tbody>${docRows}</tbody></table>`
          : `<div class="empty">${isDocAcc ? 'Sestra k vám zatiaľ nikoho neposlala.' : 'Nikto nečaká na lekára.'}</div>`}</div>`;
    }

    // zachovanie pozície posúvania pri prekreslení
    const scroll = window.scrollY;
    const fin = document.querySelector('.fin-wrap');
    const finScroll = fin ? fin.scrollTop : 0;
    // pracovisko: veľký názov ambulancie, kam sa vyvoláva – vo farbe ambulancie (roomColor)
    const ri = Math.max(0, active.findIndex((r) => r.id === S.roomId));
    const roomNow = active[ri];
    const roomNo = roomNow ? ((String(roomNow.name).match(/(\d+)/) || [])[1] || String(ri + 1)) : '–';
    // 2026-11-18 (Pali): prepínač pohľadu – lekár vidí len lekársku časť, sestra len sesterskú, alebo obe;
    // predvolené podľa typu konta, voľba sa pamätá pre konto na tomto zariadení
    const pohlad = pohladGet();
    $view.innerHTML = `<div class="dash pohlad-${pohlad}">
      <div class="a-room stack"><section class="roombar ${roomNow ? roomColor(roomNow.id) : ''}" aria-label="Pracovisko">
        <div class="rb-id"><div class="rb-num" aria-hidden="true">${esc(roomNo)}</div>
          <div class="rb-text"><div class="rb-kicker">Vyvolávate do</div><div class="rb-name" id="room-name">${roomNow ? esc(roomNow.name) : '⚠ Vyberte pracovisko'}</div></div></div>
        <div class="rb-btns">
          <button class="btn needs-online ${doctor || S.user.doctorName || closedHere ? '' : 'need'}" id="btn-doctor" ${dis} title="Lekár, ktorého meno sa ukáže na TV pri vyvolaní">${doctor ? '👩‍⚕️ ' + esc(doctor) : S.user.doctorName ? '👩‍⚕️ ' + esc(S.user.doctorName) : closedHere ? 'Dnes neordinuje nikto' : '⚠ Zadať lekára'}</button>
          ${S.user.doctorName ? '' : `<button class="btn needs-online ${nurseNow || S.user.nurseName || closedHere ? '' : 'need'}" id="btn-nurse" ${dis} title="Sestra, ktorej meno a fotka sa ukáže na TV pri prvom vyvolaní pacienta">${S.user.nurseName || nurseNow ? '🩺 ' + esc(S.user.nurseName || nurseNow) : closedHere ? 'Sestra –' : '⚠ Zadať sestru'}</button>`}
          <button class="btn needs-online ${delay ? 'on' : ''}" id="btn-delay" ${dis} title="Oznam do čakárne, že pracovisko mešká (napr. predĺžený výkon)">${delay ? `Meškanie ${fmtMin(delay.minutes)}` : 'Hlásiť meškanie'}</button>
          <button class="btn needs-online ${st.announcement ? 'on' : ''}" id="btn-announce" ${dis} title="Mimoriadny oznam na obrazovke v čakárni">📢 ${st.announcement ? 'Oznam je zapnutý' : 'Mimoriadny oznam'}</button>
          ${nurse && S.roomId ? (revHere
            ? `<button class="btn needs-online on" id="btn-day-end" data-step="fix" ${dis} title="Deň je ukončený – tržbu môžete ešte opraviť">✅ Deň ukončený</button>`
            : intakeHere
              ? `<button class="btn btn-primary needs-online" id="btn-day-end" data-step="revenue" ${dis} title="Úplný koniec dňa – povinne zapíšete tržbu (karta, hotovosť, QR kód)">💶 Ukončiť deň</button>`
              : `<button class="btn needs-online" id="btn-day-end" data-step="intake" ${dis} title="Posledný pacient – táto ambulancia už neprijíma nových pacientov. Deň ukončíte až potom so zápisom tržby.">🏁 Ukončiť prijímanie</button>`) : ''}
          ${nurse && S.roomId && !revHere && !intakeHere ? `<button class="btn needs-online" id="btn-shift" ${dis} title="Len pri striedaní smien počas dňa (ranná → poobedná): uzávierka pokladne, ambulancia pracuje ďalej. Na konci dňa stlačte Ukončiť deň.">🔄 Striedanie smien</button>` : ''}
        </div>
        <div class="rb-pick">
          ${roomSel.length > 1 ? `<label class="lbl" for="room">${locked != null ? 'Prepnúť ambulanciu' : 'Zmeniť pracovisko'}</label>
          <select id="room">${roomSel.map((r) => `<option value="${r.id}" ${r.id === S.roomId ? 'selected' : ''}>${esc(r.name)}${r.id === def ? ' (predvolená)' : ''}${isClosed(r.id) ? ' – dnes neordinuje' : ''}</option>`).join('')}</select>
          ${groupIds().length > 1 ? `<span class="hint" id="room-group">Pacientov ${esc(groupIds().map(roomName).join(' a '))} vidíte spolu – každý sa vyvolá do svojej ambulancie (k svojmu lekárovi). Prepínač mení lekára, sestru, meškanie a tržbu.</span>` : ''}` : `<span class="hint" id="room-locked">Inú ambulanciu vyberiete po odhlásení a novom prihlásení.</span>`}
          ${locked != null ? '' : `<label class="check hint"><input type="checkbox" id="room-def" ${S.roomId === def ? 'checked' : ''}> Predvolená pre tento počítač</label>`}
          <label class="check hint"><input type="checkbox" id="show-all" ${all ? 'checked' : ''}> Pacienti všetkých pracovísk</label>
          ${nurse && offRooms.length ? `<button type="button" class="btn btn-sm needs-online" data-act="revenue-other" ${dis} title="Pokladňa, kde ešte nebeží vyvolávanie (napr. USG) – len zápis tržby">💶 Tržba pokladne bez vyvolávania</button>` : ''}
        </div>
      </section>
      ${alerts.length ? `<div class="a-alerts">${alerts.join('')}</div>` : ''}</div>

      <div class="counts a-counts">
        <div class="count c-wait"><b id="cnt-waiting">${waiting.length}</b><span>${isDocAcc ? 'čaká na vás' : 'čaká na sestru'}${!all && nWaitAll > waiting.length ? ` (spolu ${nWaitAll})` : ''}</span></div>
        <div class="count"><b id="cnt-doctor">${isDocAcc ? waitingNurse.length : waitingDoc.length}</b><span>${isDocAcc ? 'čaká na sestru' : 'čaká na lekára'}</span></div>
        <div class="count"><b>${called.length}</b><span>vyvolaní</span></div>
        <div class="count c-done"><b>${finished.filter((t) => t.status === 'done').length}</b><span>ukončení · ${finished.filter((t) => t.status === 'absent').length} neprít.</span></div>
      </div>

      <section class="hero a-hero" aria-label="Ďalší na rade">
        <div class="hero-tile ${next ? (next.code.length > 3 ? 'long' : '') : 'empty'}">${next ? esc(next.code) : '—'}</div>
        <div class="hero-info">${heroInfo}</div>
        <div class="hero-actions">
          <button class="btn btn-xl btn-call needs-online" id="btn-next" ${off || !waiting.length || !S.roomId ? 'disabled' : ''}>Vyvolať ďalšieho${waiting.length ? ' (' + esc(waiting[0].code) + ')' : ''}</button>
          <button class="btn btn-add needs-online" id="btn-card" ${dis}>+ Pacient</button>
        </div>
      </section>

      <div class="a-viewbar viewbar" role="group" aria-label="Pohľad">
        <span class="vb-lbl">Pohľad</span>
        ${[['nurse', '🩺 Len sestra'], ['both', 'Sestra aj lekár'], ['doctor', '👩‍⚕️ Len lekár']].map(([k, l]) =>
          `<button type="button" class="vb-btn ${pohlad === k ? 'on' : ''}" data-pohlad="${k}" aria-pressed="${pohlad === k}">${l}</button>`).join('')}
      </div>

      <div class="a-now now-pair" id="tbl-called">${calledRows}</div>

      <div class="a-queues">
        <section class="card q-nurse">${nurseSection()}</section>
        <section class="card q-doctor">${docSection()}</section>
      </div>

      <section class="card a-finished"><div class="section-title"><h2>Ukončení a neprítomní (${finished.length})</h2><span class="hint">omylom ukončeného vrátite tlačidlom Vrátiť</span></div>
        ${finished.length ? `<div class="fin-wrap"><table id="tbl-finished"><thead><tr><th>Číslo</th><th>Stav</th><th>Pacient</th><th>Ambulancia</th><th title="Čas, na ktorý bol pacient objednaný">Termín</th><th>Príchod</th><th title="Kedy pacienta vyvolala sestra">U sestry</th><th title="Odkedy čakal na lekára">K lekárovi</th><th title="Kedy pacienta vyvolal lekár">U lekára</th><th title="Kedy ho lekár poslal späť k sestre na ukončenie">Späť u sestry</th><th>Ukončený</th><th></th></tr></thead><tbody>${finRows}</tbody></table></div>`
          : '<div class="empty">Zatiaľ nikto.</div>'}
      </section></div>`;
    const fin2 = document.querySelector('.fin-wrap');
    if (fin2) fin2.scrollTop = finScroll;
    window.scrollTo(0, scroll);

    const sel = document.getElementById('room');
    if (sel) sel.onchange = () => { S.roomId = Number(sel.value); if (lockAcc()) lockRoom(S.roomId); reportRoom(); renderQueue(); };
    const defBox = document.getElementById('room-def');
    if (defBox) defBox.onchange = () => { lsSet(LS_ROOM, defBox.checked ? String(S.roomId) : null); renderQueue(); };
    document.getElementById('btn-card').onclick = () => addCard();
    document.getElementById('btn-delay').onclick = () => reportDelay();
    const bn = document.getElementById('btn-nurse');
    if (bn) bn.onclick = () => askDoctor(false);
    document.getElementById('btn-announce').onclick = () => announce();
    const isDoc = !!S.user.doctorName;
    document.getElementById('btn-doctor').onclick = isDoc ? () => toast('Vaše meno sa na TV nastaví samo pri prvom vyvolaní.', 'ok') : () => askDoctor(false);
    // povinný údaj na začiatku dňa: bez lekára sa okno nedá zavrieť (lekárske konto sa nastaví samo)
    const de = document.getElementById('btn-day-end');
    if (de) de.onclick = () => (de.dataset.step === 'intake' ? endDay() : revenueDialog());
    const bs = document.getElementById('btn-shift');
    if (bs) bs.onclick = () => revenueDialog(null, 'shift');
    if (needRoomChoice() && !off && !S.roomAsked && !S.askingRoom && !document.getElementById('modal-root').children.length) askRoomChoice();
    else if (!needRoomChoice() || S.roomAsked) if (!isDoc && (!doctor || !nurseNow) && !closedHere && !off && S.roomId && !S.doctorAsked && !document.getElementById('modal-root').children.length && !S.askingDoctor) askDoctor(true);
    document.querySelectorAll('[data-pohlad]').forEach((b) => { b.onclick = () => { lsSet(LS_POHLAD + S.user.username, b.dataset.pohlad); renderQueue(); }; });
    document.getElementById('show-all').onchange = (e) => { lsSet(LS_ALL, e.target.checked ? '1' : null); renderQueue(); };
    document.getElementById('btn-next').onclick = () => act(
      () => (groupIds().length > 1 && waiting.length
        ? api(`/api/staff/tickets/${waiting[0].id}/call`, { body: { roomId: callRoomFor(waiting[0]) } })   // 2026-12-04: spoločný rad Amb. 3 a 4
        : api('/api/staff/call-next', { body: { roomId: S.roomId, stage: isDocAcc ? 'doctor' : 'nurse' } })),
      (r) => `Vyvolané ${r.ticket.code} – ${r.ticket.roomName}`);
  }

  // zmena „ide k sestre / ide k lekárovi“ priamo v tabuľke čakajúcich
  $view.addEventListener('change', (e) => {
    const rs = e.target.closest('select[data-room-for]');
    if (rs && S.staff) {
      const rt = S.staff.tickets.find((x) => x.id === Number(rs.dataset.roomFor));
      if (!rt) return;
      act(() => api(`/api/staff/tickets/${rt.id}/room`, { body: { roomId: rs.value ? Number(rs.value) : null } }),
        `${rt.code}: ${rs.value ? rs.options[rs.selectedIndex].text : 'ktorákoľvek ambulancia'}`).then((r) => { if (!r) renderQueue(); });
      return;
    }
    const sel = e.target.closest('select[data-stage-for]');
    if (!sel || !S.staff) return;
    const t = S.staff.tickets.find((x) => x.id === Number(sel.dataset.stageFor));
    if (!t) return;
    act(() => api(`/api/staff/tickets/${t.id}/edit`, { body: { stage: sel.value } }),
      sel.value === 'doctor' ? `${t.code}: ide rovno k lekárovi` : `${t.code}: ide k sestre`).then((r) => { if (!r) renderQueue(); });
  });

  // akcie v zozname (delegovanie udalostí)
  $view.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || !S.staff) return;
    const id = Number(b.dataset.id);
    const t = S.staff.tickets.find((x) => x.id === id);
    const code = t ? t.code : '';
    switch (b.dataset.act) {
      case 'call': return callTicket(t);
      case 'recall': return act(() => api(`/api/staff/tickets/${id}/recall`, { body: {} }), `Vyvolanie ${code} zopakované`);
      case 'to-doctor': return act(() => api(`/api/staff/tickets/${id}/to-doctor`, { body: {} }), `${code}: ide do čakárne, čaká na lekára`);
      case 'to-nurse': return act(() => api(`/api/staff/tickets/${id}/edit`, { body: { stage: 'nurse' } }), `${code}: späť k sestre`);
      case 'to-final': return act(() => api(`/api/staff/tickets/${id}/to-final`, { body: {} }), `${code}: k sestre na ukončenie`);
      case 'back-to-doctor': return act(() => api(`/api/staff/tickets/${id}/back-to-doctor`, { body: {} }), `${code}: späť k lekárovi`);
      case 'to-doctor-direct': return act(() => api(`/api/staff/tickets/${id}/to-doctor`, { body: { direct: true } }), `${code}: priamo k lekárovi`);
      case 'done': return doneTicket(t);
      case 'stats-off': return statsOffTicket(t);
      case 'stats-on': {
        const ok = await confirmDialog('Vrátiť do štatistík?', `Pacient ${code} sa bude znova počítať do časových štatistík (čakanie, meškanie, časy u sestry a lekára).`, '▶ Vrátiť do štatistík');
        if (ok) act(() => api(`/api/staff/tickets/${id}/stats-off`, { body: { off: false } }), `${code}: znova v štatistikách`);
        return;
      }
      case 'absent': return act(() => api(`/api/staff/tickets/${id}/absent`, { body: {} }), `${code}: Neprítomný`);
      case 'requeue': {
        const ok = await confirmDialog('Vrátiť medzi čakajúcich?', `Číslo ${code} sa vráti do zoznamu čakajúcich podľa pôvodného času príchodu${t && t.status === 'called' ? ' a zmizne z obrazovky v čakárni' : ''}.`, 'Vrátiť');
        if (ok) act(() => api(`/api/staff/tickets/${id}/requeue`, { body: {} }), `${code} je opäť medzi čakajúcimi`);
        return;
      }
      case 'reprint': {
        const ok = await confirmDialog('Znovu vytlačiť lístok?', `Vytlačí sa lístok s rovnakým číslom ${code}. Nové číslo sa nevytvorí.`, 'Vytlačiť');
        if (!ok) return;
        const r = await act(() => api(`/api/staff/tickets/${id}/reprint`, { body: {}, timeoutMs: 20000 }));
        if (r) toast(`${code}: ${r.print.message}`, r.print.status === 'ok' ? 'ok' : r.print.status === 'failed' ? 'error' : '');
        return;
      }
      case 'plan': return planTicket(t);
      case 'edit': return editTicket(t);
      case 'note': return noteTicket(t);
      case 'move-room': return moveRoomTicket(t);
      case 'cancel': {
        const ok = await confirmDialog(`Zmazať pacienta ${code}?`, `Číslo ${code} sa odstráni zo zoznamu čakajúcich, ako keby nebolo zadané (nezapočíta sa ani do štatistík). Použite pri chybnom zadaní.`, 'Zmazať pacienta', true);
        if (ok) act(() => api(`/api/staff/tickets/${id}/cancel`, { body: {} }), `Pacient ${code} bol zmazaný`);
        return;
      }
      case 'announce-edit': return announce();
      case 'announce-clear': return act(() => api('/api/staff/announcement', { body: { text: null } }), 'Mimoriadny oznam bol zrušený.');
      case 'delay-clear': return act(() => api(`/api/staff/rooms/${S.roomId}/delay`, { body: { minutes: null } }), 'Oznam o meškaní bol zrušený.');
      case 'open-history': S.historyDay = b.dataset.day; return go('history');
      case 'day-reopen': return reopenDay();
      case 'day-reopen-all': return reopenDay(true);
      case 'revenue': return revenueDialog(b.dataset.room ? Number(b.dataset.room) : null);
      case 'revenue-other': return revenueOther();
      case 'shift': return revenueDialog(b.dataset.room ? Number(b.dataset.room) : null, 'shift');
      case 'shift-fix': return revenueDialog(null, 'fix');
      case 'staff-other': { S.roomId = Number(b.dataset.room); reportRoom(); renderQueue(); return askDoctor(false); }
      case 'room-reopen': return act(() => api(`/api/staff/rooms/${S.roomId}/closed`, { body: { closed: false } }), `${roomName(S.roomId)} dnes opäť ordinuje.`);
    }
  });

  /** v2.2: lekár, ktorý dnes ordinuje v ambulancii – na TV sa ukáže namiesto názvu ambulancie. */
  async function askDoctor(required) {
    S.askingDoctor = true;
    delete document.getElementById('modal-root').dataset.closed;
    const list = (S.staff.settings.doctorList || []);
    const cur = (S.staff.doctors || {})[S.roomId] || '';
    const nlist = (S.staff.settings.nurseList || []);
    const ncur = (S.staff.nurses || {})[S.roomId] || '';
    try {
      const res = await modal({
        title: required ? `Dobré ráno – kto dnes slúži v ambulancii ${roomName(S.roomId)}?` : `Sestra a lekár – ${roomName(S.roomId)}`,
        okText: 'Uložiť',
        cancelText: required ? 'Neskôr' : 'Zrušiť',
        body: `<p class="hint">Meno sa ukáže na obrazovke v čakárni pri vyvolaní pacienta. Počas dňa ho môžete kedykoľvek zmeniť tlačidlom s menom lekára.</p>
          <div class="field"><label for="m-doc">Meno a priezvisko lekára (alebo iniciály)</label>
            <input id="m-doc" list="m-doc-list" maxlength="60" value="${esc(cur)}" autocomplete="off" placeholder="napr. MUDr. Ján Novák" autofocus>
            <datalist id="m-doc-list">${list.map((n) => `<option value="${esc(n)}">`).join('')}</datalist></div>
          ${list.length ? `<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">${list.map((n) => `<button type="button" class="btn btn-sm" data-doc="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}
          <div class="field" style="margin-top:16px"><label for="m-nurse">Sestra (pacient ide najprv k nej – na TV sa pri prvom vyvolaní ukáže jej meno a fotka)</label>
            <input id="m-nurse" list="m-nurse-list" maxlength="60" value="${esc(ncur)}" autocomplete="off" placeholder="napr. Daniela Fetyková alebo meno zastupujúcej sestry">
            <datalist id="m-nurse-list">${nlist.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
            <span class="hint">Zastupujúca sestra alebo externistka bez fotky sa na TV ukáže s ilustračným obrázkom a označením „Sestra“.</span></div>
          ${nlist.length ? `<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">${nlist.map((n) => `<button type="button" class="btn btn-sm" data-nurse="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}
          <div class="closed-pick"><button type="button" class="btn btn-sm btn-dark" id="m-closed">Dnes v tejto ambulancii neordinuje nikto</button>
            <span class="hint">Ambulancia sa dnes nebude zobrazovať na obrazovke v čakárni ani vo výbere ambulancie.</span></div>`,
        onOk: async (root) => {
          if (root.dataset.closed) { delete root.dataset.closed; return api(`/api/staff/rooms/${S.roomId}/closed`, { body: { closed: true } }); }
          const name = root.querySelector('#m-doc').value.trim();
          if (name.length < 2) throw new Error('Zadajte meno lekára – je to povinný údaj pre dnešný deň.');
          const nurse = root.querySelector('#m-nurse').value.trim();
          if (nurse.length === 1) throw new Error('Zadajte celé meno sestry.');
          const r = await api(`/api/staff/rooms/${S.roomId}/doctor`, { body: { name } });
          if (nurse !== ncur) await api(`/api/staff/rooms/${S.roomId}/nurse`, { body: { name: nurse } });
          return r;
        },
      });
      if (res && res.roomsClosed) toast(`${roomName(S.roomId)}: dnes neordinuje nikto – na TV sa nezobrazuje.`, 'ok');
      else if (res) toast('Sestra a lekár boli uložení.', 'ok');
      else if (required) toast('Bez zadaného lekára sa na TV ukáže len názov ambulancie.', 'error');
    } finally { S.askingDoctor = false; S.doctorAsked = true; }
  }
  // „Dnes v tejto ambulancii neordinuje nikto“ priamo z okna výberu lekára
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#m-closed')) return;
    document.getElementById('modal-root').dataset.closed = '1';
    document.getElementById('m-ok').click();
  });

  /** 2026-11-17 (Pali): „Ukončiť deň“ – dnes už nových pacientov neprijímame (tablet nevydáva čísla, TV ukáže oznam). */
  // 2026-12-02 (Pali): krok 1 – „Ukončiť prijímanie pacientov“ len pre túto ambulanciu
  async function endDay() {
    const w = S.staff.counts.waiting;
    const others = (S.staff.rooms || []).filter((r) => r.active !== false && r.id !== S.roomId && !(S.staff.roomsClosed || []).includes(r.id)
      && (S.staff.doctors || {})[r.id] && !(S.staff.intakeEnded || {})[r.id]);
    const text = `${roomName(S.roomId)} už nebude prijímať nových pacientov. ${others.length
      ? `Tablet vydáva čísla ďalej, kým prijíma ${others.map((r) => r.name).join(', ')}.`
      : 'Je to posledná ambulancia – tablet prestane vydávať poradové čísla a obrazovka v čakárni oznámi, že dnes už nových pacientov neprijímame.'}
      ${w ? `Čakajúcich pacientov (${w}) môžete ešte normálne vyvolať.` : ''} Na úplnom konci potom stlačte „Ukončiť deň“ a zapíšte tržbu. Príjem sa dá dovtedy obnoviť.`;
    // 2026-11-27 (Pali): keď pri ukončení dňa visí neukončený pacient, upozorniť na to
    const STAGE_TXT = { nurse: 'u sestry', doctor: 'u lekára', final: 'na ukončení u sestry' };
    const open = S.staff.tickets.filter((t) => t.status === 'called');
    const ok = open.length
      ? await modal({ title: 'Ukončiť prijímanie pacientov?', okText: 'Aj tak ukončiť prijímanie', okClass: 'btn-primary', body: `
        <div class="alert alert-warn day-end-open" role="alert"><div class="grow"><b>Neukončení pacienti (${open.length}):</b>
          <ul>${open.map((t) => `<li><b>${esc(t.code)}</b> – ${esc(roomName(t.roomId) || '')} ${esc(STAGE_TXT[t.stage || 'nurse'] || '')} od ${esc(fmtTime(t.stage === 'final' && t.finalAt ? t.finalAt : t.calledAt))}</li>`).join('')}</ul>
          Ukončite ich tlačidlom <b>Ukončený</b>. Inak ich server po 2 hodinách ukončí sám a zaráta sa to ako zabudnuté ukončenie.</div></div>
        <p>${esc(text)}</p>` })
      : await confirmDialog('Ukončiť prijímanie pacientov?', text, 'Ukončiť prijímanie');
    if (!ok) return;
    await act(() => api('/api/staff/day-end', { body: { ended: true, roomId: S.roomId } }), `${roomName(S.roomId)}: prijímanie pacientov je ukončené.`);
  }

  /**
   * 2026-12-02 (Pali): krok 2 – „Ukončiť deň“ s povinným zápisom tržby: celková suma a rozdelenie na platobnú kartu,
   * hotovosť a QR kód (súčet musí sedieť). Každá ambulancia (pokladňa) zvlášť; tržbu možno v ten deň ešte opraviť.
   */
  const euro = (v) => { const t = String(v == null ? '' : v).replace(/[\s\u00a0€]/g, '').replace(',', '.'); if (t === '') return 0; return /^\d{1,7}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : NaN; };
  const fmtEur = (c) => (c / 100).toLocaleString('sk-SK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
  /** 2026-12-02 (Pali): výber pokladne bez vyvolávania (vypnutá ambulancia, napr. USG) a zápis jej tržby. */
  async function revenueOther() {
    const off = S.staff.rooms.filter((r) => !r.active);
    if (!off.length) return;
    let id = off[0].id;
    if (off.length > 1) {
      id = await modal({ title: 'Tržba pokladne bez vyvolávania', okText: 'Pokračovať',
        body: `<div class="field"><label for="ro-room">Pokladňa (pracovisko)</label><select id="ro-room">${off.map((r) => `<option value="${r.id}">${esc(r.name)}${(S.staff.revenueDone || {})[r.id] ? ' – zapísaná' : ''}</option>`).join('')}</select></div>`,
        onOk: (root) => Number(root.querySelector('#ro-room').value) });
      if (!id) return;
    }
    return revenueDialog(id);
  }

  /**
   * mode: 'day' (Ukončiť deň / oprava), 'shift' (2026-12-02 Pali: Ukončiť smenu – uzávierka pokladne pri striedaní
   * smien, deň pokračuje), 'fix' (oprava tržby uzavretej smeny).
   */
  async function revenueDialog(forRoom, mode = 'day') {
    const roomId = forRoom || S.roomId;
    if (!roomId) return toast('Najprv vyberte pracovisko.', 'error');
    let prev = null, shifts = [];
    try { const d = await api(`/api/staff/rooms/${roomId}/revenue`); prev = d.revenue; shifts = d.shifts || []; } catch (e) { return handleError(e); }
    if (prev && prev.dayClosed === false) prev = null;   // po uzavretej smene deň ešte beží
    if (mode === 'shift' && prev) return toast(`${roomName(roomId)}: deň je už ukončený – smenu už uzavrieť nemožno.`, 'error');
    if (mode === 'fix' && !shifts.length) mode = 'day';
    // oprava pri smenách: opravuje sa vybraná smena (predvolene posledná)
    const fixShift = (mode === 'fix' || (prev && shifts.length)) ? shifts[shifts.length - 1] : null;
    const src = fixShift || prev;
    const isFix = !!src;
    const open = S.staff.tickets.filter((t) => t.status === 'called' && t.roomId === roomId);
    const waitingN = S.staff.tickets.filter((t) => t.status === 'waiting' && (t.homeRoomId === roomId)).length;
    const v = (k) => (src ? String(src[k] ?? 0).replace('.', ',') : '');
    const eurS = (n) => fmtEur(Math.round(n * 100));
    const shiftList = shifts.length ? `<div class="rev-shifts"><b>Uzavreté smeny dnes:</b><ul>${shifts.map((x) => `<li>${x.shiftNo}. smena – <b>${esc(eurS(x.total))}</b>${x.closedBy ? ` (${esc(x.closedBy)}, ${esc(fmtTime(x.createdAt))})` : ''}</li>`).join('')}</ul>
      ${!isFix && mode === 'day' ? `Zapíšte tržbu <b>len za túto (poslednú) smenu</b>. Tržba dňa = súčet všetkých smien.` : ''}</div>` : '';
    const shiftPick = fixShift && shifts.length > 1 ? `<div class="field"><label for="rev-shift">Ktorú smenu opravujete</label><select id="rev-shift">${shifts.map((x) => `<option value="${x.shiftNo}" ${x.shiftNo === fixShift.shiftNo ? 'selected' : ''}>${x.shiftNo}. smena${x.closedBy ? ` – ${esc(x.closedBy)}` : ''}</option>`).join('')}</select></div>` : '';
    // 2026-12-02 (Pali): kto uzávierku robí – potvrdiť prihlásenú sestru, alebo meno zmeniť
    const who0 = (src && src.closedBy) || S.user.nurseName || ((S.staff.nurses || {})[roomId]) || '';
    const whoBlock = `<div class="rev-who"><div class="lbl">Uzávierku robí</div>
      ${who0 ? `<div class="rev-who-q" id="rev-who-q"><b id="rev-who-name">${esc(who0)}</b> – ste to vy?
        <span class="rev-who-btns"><button type="button" class="btn btn-sm on" id="rev-who-yes" aria-pressed="true">✓ Áno, som to ja</button>
        <button type="button" class="btn btn-sm" id="rev-who-no">Nie, zmeniť meno</button></span></div>` : ''}
      <div class="field" id="rev-who-f" ${who0 ? 'hidden' : ''}><label for="rev-who">Vaše meno (kto robí uzávierku)</label>
        <input id="rev-who" maxlength="80" autocomplete="off" value="${esc(who0)}" placeholder="Meno a priezvisko"></div></div>`;
    const fld = (id, label, val, extra = '') => `<div class="field rev-f"><label for="${id}">${label}</label>
      <div class="rev-in"><input id="${id}" inputmode="decimal" autocomplete="off" value="${esc(val)}" placeholder="0,00" ${extra}><span>€</span></div></div>`;
    const isShift = mode === 'shift';
    const res = await modal({
      title: isFix ? `Opraviť tržbu${fixShift ? ' smeny' : ''} – ${roomName(roomId)}` : isShift ? `Striedanie smien – ${roomName(roomId)}` : `Ukončiť deň – ${roomName(roomId)}`,
      okText: isFix ? 'Uložiť opravu' : isShift ? 'Zapísať tržbu smeny – deň pokračuje' : 'Zapísať tržbu a ukončiť deň', okClass: 'btn-primary',
      body: `${!isShift && open.length ? `<div class="alert alert-warn" role="alert"><div class="grow"><b>Neukončení pacienti (${open.length}):</b> ${open.map((t) => esc(t.code)).join(', ')}. Ukončite ich tlačidlom <b>Ukončený</b>.</div></div>` : ''}
        ${!isFix && !isShift && waitingN ? `<div class="alert alert-warn" role="alert"><div class="grow"><b>V rade ešte čaká ${waitingN} ${waitingN === 1 ? 'pacient' : 'pacientov'} tejto ambulancie.</b></div></div>` : ''}
        <p>${isFix ? 'Opravte sumy a uložte. Zmena sa zaznamená.'
          : isShift ? '<div class="alert alert-warn" role="alert"><div class="grow">⚠ <b>Končí dnes ambulancia?</b> Toto okno zatvorte (Zrušiť) a stlačte <b>💶 Ukončiť deň</b>. Striedanie smien je len pre výmenu personálu počas dňa – deň po ňom ďalej beží.</div></div>Uzávierka pokladne pri striedaní smien. Zapíšte tržbu <b>tejto smeny</b> (od poslednej uzávierky). Pacienti v rade, tablet aj TV pokračujú ďalej – ďalšia smena normálne pokračuje a na konci dňa stlačí <b>Ukončiť deň</b>.'
          : 'Zapíšte dnešnú tržbu tejto pokladne. Bez zápisu sa deň ukončiť nedá.'}</p>
        ${shiftList}${shiftPick}
        <div class="rev-grid">
          ${fld('rev-total', '<b>Celková tržba</b>', v('total'), 'class="rev-total"')}
          ${fld('rev-card', '💳 Platobná karta', v('card'))}
          ${fld('rev-cash', '💶 Hotovosť', v('cash'))}
          ${fld('rev-qr', '📱 QR kód', v('qr'))}
          ${fld('rev-invoice', '🧾 Faktúra (so splatnosťou)', v('invoice'))}
        </div>
        <div id="rev-check" class="rev-check" role="status" aria-live="polite"></div>
        ${whoBlock}
        <div class="field"><label for="rev-note">Poznámka (nepovinná)</label><input id="rev-note" maxlength="300" value="${esc(prev ? prev.note : '')}" placeholder="napr. vrátenie platby, storno"></div>`,
      onOpen: (root) => {
        const upd = () => {
          const [t, c, h, q, f] = ['total', 'card', 'cash', 'qr', 'invoice'].map((k) => euro(root.querySelector('#rev-' + k).value));
          const el = root.querySelector('#rev-check');
          if ([t, c, h, q, f].some(Number.isNaN)) { el.className = 'rev-check bad'; el.textContent = '⚠ Sumu zadajte číslom, napr. 1250 alebo 1250,50.'; return; }
          const sum = c + h + q + f;
          if (root.querySelector('#rev-total').value.trim() === '') { el.className = 'rev-check'; el.textContent = `Karta + hotovosť + QR + faktúra = ${fmtEur(sum)}`; return; }
          el.className = 'rev-check ' + (sum === t ? 'ok' : 'bad');
          el.textContent = sum === t ? `✓ Súčet sedí: ${fmtEur(t)}` : `⚠ Rozdelenie nesedí: karta + hotovosť + QR + faktúra = ${fmtEur(sum)}, celková tržba ${fmtEur(t)} (rozdiel ${fmtEur(Math.abs(t - sum))}).`;
        };
        root.querySelectorAll('.rev-grid input').forEach((i) => i.addEventListener('input', () => { upd(); root.querySelector('#m-err').textContent = ''; }));
        const sp = root.querySelector('#rev-shift');
        if (sp) sp.onchange = () => { const x = shifts.find((y) => String(y.shiftNo) === sp.value); if (!x) return;
          for (const k of ['total', 'card', 'cash', 'qr', 'invoice']) root.querySelector('#rev-' + k).value = String(x[k] ?? 0).replace('.', ',');
          root.querySelector('#rev-note').value = x.note || ''; upd(); };
        const no = root.querySelector('#rev-who-no');
        if (no) no.onclick = () => { root.querySelector('#rev-who-q').hidden = true; root.querySelector('#rev-who-f').hidden = false;
          const i = root.querySelector('#rev-who'); i.value = ''; i.focus(); };
        upd();
      },
      onOk: async (root) => {
        const g = (k) => root.querySelector('#rev-' + k).value.trim();
        if (g('total') === '') throw new Error('Zadajte celkovú tržbu (aj 0, keď sa dnes nič neinkasovalo).');
        const [t, c, h, q, f] = ['total', 'card', 'cash', 'qr', 'invoice'].map((k) => euro(g(k)));
        if ([t, c, h, q, f].some(Number.isNaN)) throw new Error('Sumu zadajte číslom, napr. 1250 alebo 1250,50.');
        if (c + h + q + f !== t) throw new Error(`Rozdelenie nesedí: karta + hotovosť + QR + faktúra = ${fmtEur(c + h + q + f)}, celková tržba je ${fmtEur(t)}.`);
        if (!g('who')) throw new Error('Zadajte meno, kto robí uzávierku.');
        // 2026-12-04 (Pali): 3. 12. sa tá istá tržba zapísala dvakrát ako 2 smeny – pri zhode so smenou upozorniť
        const same = !isFix && shifts.find((x) => Math.round(x.total * 100) === t && Math.round(x.card * 100) === c && Math.round(x.cash * 100) === h);
        if (same && !root.dataset.sameOk) { root.dataset.sameOk = '1';
          throw new Error(`⚠ Presne túto sumu (${fmtEur(t)}) ste už dnes zapísali v ${same.shiftNo}. smene. Zapisuje sa len tržba od poslednej uzávierky, nie celý deň. Ak je to naozaj nová tržba, stlačte tlačidlo znova.`); }
        const body = { total: g('total'), card: g('card'), cash: g('cash'), qr: g('qr'), invoice: g('invoice'), note: g('note'), closedBy: g('who') };
        if (fixShift) body.shiftNo = Number((root.querySelector('#rev-shift') || {}).value || fixShift.shiftNo);
        return api(`/api/staff/rooms/${roomId}/${isShift || (fixShift && !prev) ? 'shift' : 'revenue'}`, { body });
      },
    });
    if (!res) return;
    if (isFix) return toast('Oprava tržby je uložená.', 'ok');
    if (isShift && !res.closedDay) {
      toast(`${roomName(roomId)}: ${res.shiftNo}. smena je uzavretá, tržba ${fmtEur(euro(String(res.shifts.find((x) => x.shiftNo === res.shiftNo).total)))} zapísaná. Deň pokračuje.`, 'ok');
      // ďalšia smena: skontrolovať, kto teraz slúži (lekár a sestra na TV)
      if (!forRoom || forRoom === S.roomId) {
        const ok = await confirmDialog('Mení sa personál?', 'Ak ďalšiu smenu robí iný lekár alebo iná sestra, zmeňte ich teraz – ich meno sa ukazuje na TV a v štatistikách.', 'Zmeniť lekára / sestru');
        if (ok) askDoctor(false);
      }
      return;
    }
    toast(`${roomName(roomId)}: deň je ukončený, tržba ${shifts.length ? 'dňa (súčet smien) ' : ''}${fmtEur(Math.round(res.revenue.total * 100))} zapísaná.`, 'ok');
    celebrate();
  }

  /**
   * 2026-11-23 (Pali): po „Ukončiť deň“ poďakovanie s ohňostrojom – pre toho, kto tlačidlo stlačil (len v tejto aplikácii, nie na TV).
   * Čísla sú len súhrnné (počty a priemer), žiadne údaje o pacientoch.
   */
  const FIN_QUOTES = [
    (n) => `${n} ľudí dnes odišlo s lepším pocitom, než s akým prišli. To je dobrý deň.`,
    () => 'Čakáreň je prázdna a to je tvoja zásluha. Vypni, vydýchni, zajtra zas.',
    () => 'Dnes to išlo ako po masle. A ak nie, aj tak je to zvládnuté na jednotku.',
    (n) => `${n} vyvolaní, nula zabudnutých. Presne takto sa to robí.`,
    () => 'Žily dnes boli v dobrých rukách. Teraz si daj nohy hore aj ty.',
    () => 'Poriadok v čakárni nerobí systém, ale ľudia, čo ho používajú. Ďakujeme.',
    () => 'Káva bola dnes zaslúžená už ráno. Teraz je zaslúžený aj pokoj.',
  ];
  async function celebrate() {
    const ts = (S.staff && S.staff.tickets) || [];
    const done = ts.filter((t) => t.status === 'done').length, absent = ts.filter((t) => t.status === 'absent').length;
    let avgWait = null;
    try { avgWait = (await api('/api/staff/today-stats')).total.avgWait; } catch {}
    const room = S.staff && S.staff.rooms.find((x) => x.id === S.roomId);
    const first = ((S.staff && (S.staff.nurses || {})[S.roomId]) || '').split(/\s+/).find((w) => w && !w.endsWith('.')) || '';
    const day = new Date();
    const quote = FIN_QUOTES[Math.floor(day.getTime() / 86400000) % FIN_QUOTES.length](done);
    const head = `${day.toLocaleDateString('sk-SK', { weekday: 'long', day: 'numeric', month: 'long' })}${room ? ' · ' + room.name : ''}`;
    const el = document.createElement('div');
    el.id = 'fin'; el.className = 'fin-back';
    el.innerHTML = `<canvas id="fin-canvas" aria-hidden="true"></canvas>
      <div class="fin" role="dialog" aria-modal="true" aria-labelledby="fin-title">
        <div class="fin-top"><small>${esc(head)}</small><h2 id="fin-title">Hotovo, deň je za tebou! 🎉</h2>
          <svg class="fin-medal" width="112" height="112" viewBox="0 0 112 112" aria-hidden="true"><circle cx="56" cy="56" r="54" fill="#fff"/><circle cx="56" cy="56" r="46" fill="#F2B632"/><circle cx="56" cy="56" r="38" fill="#FFD766"/>
            <path d="M56 78 C30 60 34 40 47 40 c5 0 8 3 9 6 c1-3 4-6 9-6 c13 0 17 20 -9 38z" fill="#c8102e"/><path d="M36 58h10l4-9 6 16 5-10 3 3h12" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
        <div class="fin-body"><p class="fin-lead">Ďakujeme${first ? ', ' + esc(first) : ''}. Dnes máš za sebou <b>${done} ${done === 1 ? 'pacienta' : 'pacientov'}</b>.</p>
          <div class="fin-tiles"><div class="fin-tile g"><b>${done}</b><span>ukončených pacientov</span></div>
            <div class="fin-tile"><b>${avgWait == null ? '–' : fmtMin(avgWait)}</b><span>priemerné čakanie</span></div>
            <div class="fin-tile ${absent ? 'r' : ''}"><b>${absent}</b><span>neprítomných</span></div></div>
          <div class="fin-quote">„${esc(quote)}“</div>
          <button type="button" class="btn btn-primary" id="fin-close">Zaslúžený oddych 👋</button></div></div>`;
    document.body.appendChild(el);
    const stop = fireworks(el.querySelector('#fin-canvas'));
    const close = () => { stop(); document.removeEventListener('keydown', onKey); el.remove(); };
    const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey);
    el.querySelector('#fin-close').onclick = close;
    el.onclick = (e) => { if (e.target === el || e.target.id === 'fin-canvas') close(); };
    el.querySelector('#fin-close').focus();
  }

  /** Animovaný ohňostroj a konfety na plátne. Pri „obmedziť pohyb“ v systéme sa nakreslia len nehybné konfety. Vráti funkciu na zastavenie. */
  function fireworks(cv) {
    const ctx = cv.getContext('2d');
    const COLORS = ['#c8102e', '#ff5a6e', '#F2B632', '#FFD766', '#ffffff', '#3fae6a', '#5aa2ea'];
    const rnd = (a, b) => a + Math.random() * (b - a), pick = () => COLORS[Math.floor(Math.random() * COLORS.length)];
    let W = 0, H = 0, raf = 0, last = 0, nextRocket = 0, t0 = 0, alive = true;
    const size = () => { W = cv.width = cv.clientWidth; H = cv.height = cv.clientHeight; };
    size(); window.addEventListener('resize', size);
    const rockets = [], sparks = [], confetti = [];
    for (let i = 0; i < 140; i++) confetti.push({ x: rnd(0, W), y: rnd(-H, 0), w: rnd(6, 13), h: rnd(8, 18), c: pick(), vy: rnd(70, 190), vx: rnd(-30, 30), a: rnd(0, 6.3), va: rnd(-4, 4) });
    const drawConfetti = (dt) => { for (const c of confetti) {
      c.y += c.vy * dt; c.x += c.vx * dt; c.a += c.va * dt; if (c.y > H + 20) { c.y = -20; c.x = rnd(0, W); }
      ctx.save(); ctx.translate(c.x, c.y); ctx.rotate(c.a); ctx.fillStyle = c.c; ctx.fillRect(-c.w / 2, -c.h / 2, c.w, c.h * Math.abs(Math.cos(c.a * 1.3)) + 2); ctx.restore(); } };
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      for (const c of confetti) c.y = rnd(0, H);
      drawConfetti(0);
      return () => window.removeEventListener('resize', size);
    }
    const burst = (x, y) => { const c1 = pick(), c2 = pick(), n = 70 + Math.floor(rnd(0, 50)), sp = rnd(150, 300);
      for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2 + rnd(-0.05, 0.05), v = sp * rnd(0.55, 1); sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: rnd(0.9, 1.6), t: 0, c: i % 3 ? c1 : c2 }); } };
    const frame = (now) => {
      if (!alive) return;
      if (!t0) { t0 = last = now; }
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      ctx.clearRect(0, 0, W, H);
      if (now >= nextRocket) { rockets.push({ x: rnd(W * 0.12, W * 0.88), y: H + 10, vy: -rnd(520, 760), ty: rnd(H * 0.12, H * 0.45), c: pick() }); nextRocket = now + (now - t0 < 6000 ? rnd(220, 520) : rnd(900, 1800)); }
      for (let i = rockets.length - 1; i >= 0; i--) { const r = rockets[i]; r.y += r.vy * dt; r.vy += 260 * dt;
        ctx.fillStyle = r.c; ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(r.x, r.y, 3, 0, 6.3); ctx.fill(); ctx.globalAlpha = 0.35; ctx.fillRect(r.x - 1, r.y, 2, 26);
        if (r.y <= r.ty || r.vy >= -40) { burst(r.x, r.y); rockets.splice(i, 1); } }
      for (let i = sparks.length - 1; i >= 0; i--) { const p = sparks[i]; p.t += dt; if (p.t >= p.life) { sparks.splice(i, 1); continue; }
        p.vx *= 1 - 1.6 * dt; p.vy = p.vy * (1 - 1.6 * dt) + 130 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
        ctx.globalAlpha = Math.max(0, 1 - p.t / p.life); ctx.fillStyle = p.c; ctx.beginPath(); ctx.arc(p.x, p.y, 2.6, 0, 6.3); ctx.fill(); }
      ctx.globalAlpha = 1;
      drawConfetti(dt);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { alive = false; cancelAnimationFrame(raf); window.removeEventListener('resize', size); };
  }
  async function reopenDay(all) {
    const ok = await confirmDialog('Obnoviť príjem pacientov?', `${all ? '' : roomName(S.roomId) + ' znova prijíma pacientov. '}Tablet znova začne vydávať poradové čísla a oznam o ukončení dňa z obrazovky zmizne.`, 'Obnoviť príjem');
    if (ok) act(() => api('/api/staff/day-end', { body: all ? { ended: false } : { ended: false, roomId: S.roomId } }), 'Príjem pacientov je opäť otvorený.');
  }

  // výber lekára kliknutím na meno v okne
  document.addEventListener('click', (e) => { const b = e.target.closest('button[data-nurse]'); if (b) { const i = document.getElementById('m-nurse'); if (i) { i.value = b.dataset.nurse; i.focus(); } } });
  document.addEventListener('click', (e) => { const b = e.target.closest('button[data-doc]'); if (b) { const i = document.getElementById('m-doc'); if (i) { i.value = b.dataset.doc; i.focus(); } } });

  /** v2.3: mimoriadny oznam – zobrazí sa na TV v čakárni, kým ho niektorá sestra nezruší. */
  async function announce() {
    const cur = S.staff.announcement;
    const presets = ['V oboch ambulanciách práve prebiehajú zákroky, preto sa vyšetrenia mierne oneskoria. Ďakujeme za pochopenie.',
      'Z dôvodu choroby jedného lekára dnes ordinuje iba jeden lekár. Počítajte, prosím, s dlhším čakaním. Ďakujeme za pochopenie.',
      'Z technických príčin sa ordinovanie oneskoruje. Ďakujeme za pochopenie.',
      'Dnes ordinujeme len do 12:00. Ďakujeme za pochopenie.', 'Prosíme pacientov, aby si pripravili kartičku poistenca.',
      'Lekár bol odvolaný k akútnemu pacientovi. Vrátime sa čo najskôr.'];
    const res = await modal({
      title: '📢 Mimoriadny oznam do čakárne',
      okText: cur ? 'Zmeniť oznam' : 'Zobraziť na TV',
      body: `<p class="hint">Oznam sa ihneď ukáže na obrazovke v čakárni (veľký text a namiesto lišty so správami) a zostane, kým ho niektorá sestra nezruší.</p>
        <div class="field"><label for="m-ann">Text oznamu (max. 300 znakov)</label><textarea id="m-ann" rows="4" maxlength="300" autofocus>${esc(cur ? cur.text : '')}</textarea></div>
        <div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">${presets.map((p) => `<button type="button" class="btn btn-sm" style="white-space:normal;text-align:left;max-width:100%;height:auto" data-ann="${esc(p)}">${esc(p)}</button>`).join('')}</div>
        ${cur ? '<div class="row" style="margin-top:14px"><button type="button" class="btn btn-danger" id="m-ann-clear">✕ Odstrániť oznam z TV</button></div>' : ''}`,
      onOk: async (root) => {
        const text = root.querySelector('#m-ann').value.trim();
        // prázdny text pri zapnutom ozname = odstrániť oznam
        if (!text && cur) return api('/api/staff/announcement', { body: { text: null } }).then(() => 'cleared');
        if (!text) throw new Error('Napíšte text oznamu.');
        return api('/api/staff/announcement', { body: { text } });
      },
    });
    if (res === 'cleared') toast('Mimoriadny oznam bol zrušený.', 'ok');
    else if (res) toast('Oznam sa zobrazuje v čakárni.', 'ok');
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#m-ann-clear')) return;
    const i = document.getElementById('m-ann'); if (i) i.value = '';
    document.getElementById('m-ok').click();
  });
  document.addEventListener('click', (e) => { const b = e.target.closest('button[data-ann]'); if (b) { const i = document.getElementById('m-ann'); if (i) { i.value = b.dataset.ann; i.focus(); } } });

  /** v2.1: oznam do čakárne, že pracovisko mešká (napr. predĺžený výkon u pacienta v ambulancii). */
  async function reportDelay() {
    const cur = (S.staff.settings.roomDelays || {})[S.roomId];
    const opts = [15, 30, 45, 60, 75, 90, 120, 150, 180];
    const res = await modal({
      title: `Hlásiť meškanie – ${roomName(S.roomId)}`,
      okText: 'Zobraziť v čakárni',
      body: `<p class="hint">Na obrazovke v čakárni sa pri pacientoch tohto pracoviska ukáže meškanie a oznam s poďakovaním za trpezlivosť.
          Oznam sa <b>zruší sám pri vyvolaní ďalšieho pacienta</b> z tohto pracoviska.</p>
        <div class="row">
          <div class="field"><label for="m-min">Odhadované meškanie</label><select id="m-min">${opts.map((m) => `<option value="${m}" ${cur && cur.minutes === m ? 'selected' : (!cur && m === 60 ? 'selected' : '')}>${fmtMin(m)}</option>`).join('')}</select></div>
          <div class="field" style="flex:1"><label for="m-txt">Dôvod (zobrazí sa v čakárni, nepovinné)</label><input id="m-txt" maxlength="140" value="${esc(cur ? cur.text : 'Predĺžený výkon u pacienta v ambulancii')}"></div>
        </div>`,
      onOk: async (root) => api(`/api/staff/rooms/${S.roomId}/delay`, { body: { minutes: Number(root.querySelector('#m-min').value), text: root.querySelector('#m-txt').value } }),
    });
    if (res) toast('Meškanie sa zobrazuje v čakárni.', 'ok');
  }

  /** v2: sestra pridelí pacientovi číslo alebo písmeno a zaradí ho s plánovaným časom vyšetrenia. */
  async function addCard() {
    const nowHm = new Intl.DateTimeFormat('sk-SK', { timeZone: 'Europe/Bratislava', hour: '2-digit', minute: '2-digit' }).format(new Date());
    const res = await modal({
      title: 'Pridať pacienta',
      okText: 'Zaradiť',
      body: `<div class="row">
          <div class="field"><label for="m-card">Číslo alebo písmeno pacienta</label><input id="m-card" autocomplete="off" autocapitalize="characters" maxlength="6" placeholder="napr. 12, A, K7" autofocus></div>
          <div class="field"><label for="m-time">Čas objednania (z kalendára)</label><input id="m-time" type="time" step="60" value="" required></div>
        </div>
        <div class="field" style="margin-top:14px"><label for="m-room">Ambulancia</label>${roomSelect(S.roomId)}</div>
        ${stageField('nurse')}
        ${identField(null)}
        <p class="hint">Podľa času objednania sa počíta poradie a časový sklz (teraz je ${esc(nowHm)}). Pacientovi povedzte (alebo napíšte) pridelené označenie. Na obrazovke v čakárni sa ukáže iba toto označenie a odchýlka od termínu.</p>`,
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        if (!root.querySelector('#m-card').value.trim()) throw new Error('Zadajte číslo alebo písmeno pacienta.');
        if (!root.querySelector('#m-time').value) throw new Error('Zadajte čas objednania z kalendára – podľa neho sa počíta časový sklz.');
        return api('/api/staff/cards', { body: { cardNo: root.querySelector('#m-card').value, plannedTime: root.querySelector('#m-time').value || null, roomId: pickedRoom(root), stage: root.querySelector('#m-stage').value, screen: roomScreen(S.roomId), ...identBody(root) } });
      },
    });
    if (res && res.ticket) toast(`Pacient ${res.ticket.code} zaradený${res.ticket.plannedAt ? ' na ' + fmtTime(res.ticket.plannedAt) : ''} – ${res.ticket.homeRoomName || 'všetky ambulancie'}`, 'ok');
  }

  /** 2026-11-16: výber ambulancie pacienta (prázdna hodnota = spoločný pacient pre všetky ambulancie). */
  function roomSelect(selId) {
    return `<select id="m-room">${roomsOpen(selId).map((r) => `<option value="${r.id}" ${r.id === selId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
      <option value="" ${selId == null ? 'selected' : ''}>Ktorákoľvek ambulancia (spoločný pacient)</option></select>`;
  }
  const pickedRoom = (root) => { const v = root.querySelector('#m-room').value; return v === '' ? null : Number(v); };

  /** 2026-11-16 (Pali): úprava čakajúceho pacienta – číslo, čas objednania a ambulancia (napr. pacienta prevezme druhá ambulancia). */
  async function editTicket(t) {
    if (!t) return;
    const cur = t.plannedAt ? fmtTime(t.plannedAt) : '';
    const res = await modal({
      title: `Upraviť pacienta ${t.code}`,
      okText: 'Uložiť',
      body: `<div class="row">
          <div class="field"><label for="m-card">Číslo alebo písmeno pacienta</label><input id="m-card" autocomplete="off" autocapitalize="characters" maxlength="6" value="${esc(t.code)}"></div>
          <div class="field"><label for="m-time">Čas objednania</label><input id="m-time" type="time" step="60" value="${esc(cur)}"></div>
        </div>
        <div class="field" style="margin-top:14px"><label for="m-room">Ambulancia</label>${roomSelect(t.homeRoomId)}</div>
        <p class="hint">Keď pacienta prevezme druhá ambulancia, vyberte ju tu – pacient sa presunie do jej zoznamu.</p>
        ${stageField(t.stage)}
        ${identField(t)}`,
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        if (!root.querySelector('#m-card').value.trim()) throw new Error('Zadajte číslo alebo písmeno pacienta.');
        return api(`/api/staff/tickets/${t.id}/edit`, { body: { cardNo: root.querySelector('#m-card').value, plannedTime: root.querySelector('#m-time').value || null, roomId: pickedRoom(root), stage: root.querySelector('#m-stage').value, ...identBody(root) } });
      },
    });
    if (res && res.ticket) toast(`Uložené: ${res.ticket.code}${res.ticket.plannedAt ? ' · ' + fmtTime(res.ticket.plannedAt) : ''} · ${res.ticket.homeRoomName || 'ktorákoľvek ambulancia'}`, 'ok');
  }

  /**
   * 2026-11-23 (Pali): zmena ambulancie vyvolaného pacienta (u sestry, u lekára, na ukončení) – napr. pacient
   * musí ísť k inému lekárovi. Pacient odíde z ambulancie do čakárne a zaradí sa do radu vybranej ambulancie.
   */
  async function moveRoomTicket(t) {
    if (!t) return;
    const finishedT = t.status !== 'called';
    const opts = roomsActive().filter((r) => r.id !== t.roomId && (finishedT || !isClosed(r.id)));
    if (!opts.length) return toast('⚠ Iná ambulancia nie je – nie je kam pacienta presunúť.', 'error');
    const cur = finishedT || t.stage === 'final' ? 'here' : t.stage === 'nurse' ? 'nurse' : 'doctor';
    const where = finishedT ? `bol ${t.status === 'done' ? 'ukončený' : 'označený ako neprítomný'}` : t.stage === 'doctor' ? 'je teraz u lekára' : t.stage === 'final' ? 'je teraz u sestry na ukončení' : 'je teraz u sestry';
    const docName = (id) => (S.staff.doctors || {})[id];
    const res = await modal({
      title: `Zmeniť ambulanciu – ${t.code}`,
      okText: 'Zmeniť ambulanciu',
      body: `<p>Pacient ${where} v ambulancii <b>${esc(t.roomName || t.homeRoomName || '–')}</b>.</p>
        <div class="field" style="margin-top:14px"><label for="m-room">Nová ambulancia</label><select id="m-room">${opts.map((r, i) => `<option value="${r.id}" ${i === 0 ? 'selected' : ''}>${esc(r.name)}${docName(r.id) ? ' – ' + esc(docName(r.id)) : ''}</option>`).join('')}</select></div>
        <div class="field" style="margin-top:14px"><label for="m-stage">Čo s pacientom</label><select id="m-stage">
          ${finishedT ? '' : `<option value="doctor" ${cur === 'doctor' ? 'selected' : ''}>ide do čakárne a čaká na lekára novej ambulancie</option>
          <option value="nurse" ${cur === 'nurse' ? 'selected' : ''}>ide do čakárne a čaká na sestru novej ambulancie</option>`}
          <option value="here" ${cur === 'here' ? 'selected' : ''}>${finishedT ? 'bol v novej ambulancii – opraviť záznam' : 'už je v novej ambulancii – len opraviť'}</option></select></div>
        <p class="hint">${finishedT ? 'Ambulancia sa opraví v histórii aj v štatistikách (lekár a sestra podľa dnešného obsadenia novej ambulancie).'
          : 'Pri čakaní pacienta vyvolá nová ambulancia – na obrazovke sa ukáže jej číslo. Na lekára čaká podľa času, kedy ho sestra poslala k lekárovi. Pri oprave sa ambulancia zmení na kartičke, na obrazovke, v histórii aj v štatistikách.'}</p>`,
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        return api(`/api/staff/tickets/${t.id}/room`, { body: { roomId: Number(root.querySelector('#m-room').value), stage: root.querySelector('#m-stage').value } });
      },
    });
    if (res && res.ticket) toast(res.ticket.status === 'waiting' ? `${res.ticket.code}: ${res.ticket.homeRoomName} – čaká na ${res.ticket.stage === 'doctor' ? 'lekára' : 'sestru'}`
      : `${res.ticket.code}: ambulancia opravená na ${res.ticket.roomName}`, 'ok');
  }

  /** Treba pri ukončení dôvod? – pacient nebol u lekára (u sestry, alebo v rade k lekárovi bez vyvolania). */
  const needsDoneReason = (t) => !!t && t.stage !== 'final' && t.wasAtDoctor === false;
  const doneReasons = () => (S.staff && S.staff.doneReasons) || [];
  /** Text dôvodu z uloženej poznámky („omyl“, „ine: …“). */
  function doneReasonText(note) {
    if (!note) return '';
    const i = String(note).indexOf(':'), id = (i < 0 ? note : note.slice(0, i)).trim(), txt = i < 0 ? '' : note.slice(i + 1).trim();
    const r = doneReasons().find((x) => x.id === id);
    if (!r) return '';
    return r.id === 'ine' && txt ? `${r.label}: ${txt}` : r.label;
  }

  /**
   * 2026-11-30 (Pali): odložený pacient – napr. pred zákrokom ide von počkať, aby sa stihol ďalší pacient.
   * Nevracia sa „späť k sestre“ (skreslilo by to štatistiku); ostáva vo svojom rade (na konci) a do časov sa nepočíta.
   */
  async function statsOffTicket(t) {
    if (!t) return;
    const reasons = (S.staff && S.staff.statsOffReasons) || [];
    const called = t.status === 'called' && t.stage !== 'final';
    const queue = t.stage === 'doctor' || t.stage === 'final' ? 'k lekárovi' : 'k sestre';
    const finishedT = t.status === 'done' || t.status === 'absent';
    const res = await modal({
      title: finishedT ? `Vyradiť zo štatistík – ${t.code}` : `Odložiť pacienta ${t.code}`,
      okText: finishedT ? 'Vyradiť zo štatistík' : 'Odložiť',
      body: `<p>${finishedT ? 'Pacient ostane v počte pacientov, ale jeho <b>časy sa do štatistík nebudú počítať</b>.'
        : `Pacient ${called ? `odíde von do čakárne a zaradí sa <b>na koniec radu ${queue}</b>` : `ostane v rade ${queue}, <b>na konci</b>`} – keď príde na rad, vyvoláte ho ako zvyčajne. Jeho <b>čakanie a časy sa do štatistík nebudú počítať</b> (v počte pacientov ostáva).`}</p>
        <div class="reason-list" role="radiogroup" aria-label="Prečo pacienta odkladáte">${reasons.map((r, i) => `<label class="reason-opt">
          <input type="radio" name="m-off" value="${esc(r.id)}" ${i === 0 ? 'checked' : ''}><span><b>${esc(r.label)}</b>${r.hint ? `<small>${esc(r.hint)}</small>` : ''}</span></label>`).join('')}</div>
        <div class="field reason-other" hidden><label for="m-off-text">Aký dôvod?</label><input id="m-off-text" maxlength="200" autocomplete="off" placeholder="napr. čaká na výsledok odberu"></div>
        <p class="hint">Dá sa vrátiť tlačidlom ▶ Do štatistík. Nič sa nemaže – v Histórii ostane záznam.</p>`,
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        const picked = root.querySelector('input[name="m-off"]:checked');
        if (!picked) throw new Error('Vyberte dôvod.');
        const reasonText = root.querySelector('#m-off-text').value.trim();
        if (picked.value === 'ine' && !reasonText) throw new Error('Napíšte, aký je iný dôvod.');
        return api(`/api/staff/tickets/${t.id}/stats-off`, { body: { reason: picked.value, reasonText: picked.value === 'ine' ? reasonText : undefined } });
      },
      onOpen: (root) => root.querySelectorAll('input[name="m-off"]').forEach((x) => x.addEventListener('change', () => {
        const other = root.querySelector('.reason-other');
        other.hidden = x.value !== 'ine' || !x.checked;
        if (!other.hidden) root.querySelector('#m-off-text').focus();
      })),
    });
    if (res && res.ticket) toast(`${res.ticket.code}: ${finishedT ? 'mimo štatistík' : 'odložený – čas sa do štatistík nepočíta'}`, 'ok');
  }

  /**
   * 2026-11-27 (Pali): ukončenie pacienta. Ak pacient nebol u lekára, sestra musí vybrať dôvod
   * (zabudla prekliknúť k lekárovi, omyl, …) – uloží sa do histórie a štatistík.
   */
  async function doneTicket(t) {
    if (!t) return;
    if (!needsDoneReason(t) || !doneReasons().length) return act(() => api(`/api/staff/tickets/${t.id}/done`, { body: {} }), `${t.code}: Ukončený`);
    const where = t.status === 'waiting' ? 'čaká na lekára, ale lekár ho ešte nevyvolal' : 'je u sestry a k lekárovi nebol poslaný';
    // 2026-12-04 (Pali): z radu k lekárovi pacient takmer vždy u lekára bol (lekár ho len nevyvolal) – predvolená prvá voľba
    const inDoctorQueue = t.stage === 'doctor';
    const res = await modal({
      title: `Ukončiť bez lekára – ${t.code}`,
      okText: '✓ Ukončiť',
      body: `<p>Pacient ${where}. <b>Vyberte, prečo ho ukončujete bez lekára</b> – dôvod sa uloží do histórie a štatistík.</p>
        <div class="reason-list" role="radiogroup" aria-label="Dôvod ukončenia bez lekára">${doneReasons().map((r) => `<label class="reason-opt">
          <input type="radio" name="m-reason" value="${esc(r.id)}" ${inDoctorQueue && r.id === 'zabudla' ? 'checked' : ''}><span><b>${esc(r.label)}</b>${r.hint ? `<small>${esc(r.hint)}</small>` : ''}</span></label>`).join('')}</div>
        <div class="field reason-other" hidden><label for="m-reason-text">Aký dôvod?</label><input id="m-reason-text" maxlength="200" autocomplete="off" placeholder="napr. išiel na pohotovosť"></div>
        <p class="hint">Ak lekár pacienta vyšetril, ale v systéme ho nevyvolal (alebo sa zabudlo prekliknúť), vyberte prvú možnosť – pacient sa započíta lekárovi. Pri omyle sa dá pacient vrátiť v zozname Ukončení (↩ Vrátiť).</p>`,
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        const picked = root.querySelector('input[name="m-reason"]:checked');
        if (!picked) throw new Error('Vyberte dôvod ukončenia bez lekára.');
        const reasonText = root.querySelector('#m-reason-text').value.trim();
        if (picked.value === 'ine' && !reasonText) throw new Error('Napíšte, aký je iný dôvod.');
        return api(`/api/staff/tickets/${t.id}/done`, { body: { reason: picked.value, reasonText: picked.value === 'ine' ? reasonText : undefined } });
      },
      onOpen: (root) => root.querySelectorAll('input[name="m-reason"]').forEach((x) => x.addEventListener('change', () => {
        const other = root.querySelector('.reason-other');
        other.hidden = x.value !== 'ine' || !x.checked;
        if (!other.hidden) root.querySelector('#m-reason-text').focus();
      })),
    });
    if (res && res.ticket) toast(`${res.ticket.code}: Ukončený bez lekára`, 'ok');
  }

  /** 2026-11-17: identifikátor aj pre vyvolaného pacienta (úprava čakajúceho je v ✎ Upraviť). */
  async function noteTicket(t) {
    if (!t) return;
    const res = await modal({
      title: `Typ a identifikátor – ${t.code}`,
      okText: 'Uložiť',
      body: identField(t),
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        return api(`/api/staff/tickets/${t.id}/note`, { body: identBody(root) });
      },
    });
    if (res && res.ticket) toast(hasPriv(res.ticket) ? `${res.ticket.code}: uložené` : `${res.ticket.code}: typ a identifikátor odstránené`, 'ok');
  }

  async function planTicket(t) {
    if (!t) return;
    const cur = t.plannedAt ? fmtTime(t.plannedAt) : '';
    const res = await modal({
      title: `Plánovaný čas – ${t.code}`,
      okText: 'Uložiť',
      body: `<div class="field"><label for="m-time">Plánovaný čas vyšetrenia</label><input id="m-time" type="time" step="300" value="${esc(cur)}"></div>
        <p class="hint">Prázdne pole = bez termínu (poradie podľa príchodu).</p>`,
      onOk: async (root) => api(`/api/staff/tickets/${t.id}/planned`, { body: { plannedTime: root.querySelector('#m-time').value || null } }),
    });
    if (res && res.ticket) toast(`${res.ticket.code}: ${res.ticket.plannedAt ? 'termín ' + fmtTime(res.ticket.plannedAt) : 'bez termínu'}`, 'ok');
  }

  async function callTicket(t) {
    if (!t) return;
    if (!S.roomId) { toast('Vyberte ambulanciu.', 'error'); return; }
    const st2 = t.stage === 'doctor' ? 'doctor' : 'nurse';
    const waiting = S.staff.tickets.filter((x) => x.status === 'waiting' && (x.stage || 'nurse') === st2 && (showAll() || mineFilter(x))).sort(st2 === 'doctor' ? byDocOrder : byOrder);
    const outOfOrder = waiting.length && waiting[0].id !== t.id;
    // 2026-11-23 (Pali): pacient patrí inej ambulancii – vyvolanie ponúkne jeho ambulanciu, aby sa nezapísal do cudzej
    const rooms = roomsOpen(S.roomId);
    const here = callRoomFor(t);   // 2026-12-04: sestra pre Amb. 3 aj 4 – pacient ide do svojej ambulancie bez otázky
    const other = t.homeRoomId && t.homeRoomId !== here && rooms.some((r) => r.id === t.homeRoomId) ? t.homeRoomId : null;
    if (!outOfOrder && !other) {
      return act(() => api(`/api/staff/tickets/${t.id}/call`, { body: { roomId: here } }), (r) => `Vyvolané ${r.ticket.code} – ${r.ticket.roomName}`);
    }
    const res = await modal({
      title: `Vyvolať ${t.code}`,
      okText: 'Vyvolať',
      body: `${outOfOrder ? `<p class="alert alert-info">Číslo nie je na rade (na rade je ${esc(waiting[0].code)}). Vyvolanie mimo poradia je v poriadku, napr. pre objednaného pacienta.</p>` : ''}
        ${other ? `<p class="alert alert-info">Pacient patrí do ambulancie <b>${esc(t.homeRoomName || '')}</b> – vyvolá sa tam. Ak ho naozaj prevezmete vy, vyberte svoju ambulanciu.</p>` : ''}
        <div class="field"><label for="m-room">Ambulancia</label><select id="m-room">${rooms.map((r) => `<option value="${r.id}" ${r.id === (other || here) ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>
        ${outOfOrder ? `<div class="field" style="margin-top:14px"><label for="m-note">Dôvod (nepovinné, vidí len personál)</label><textarea id="m-note" maxlength="200" placeholder="napr. objednaný na 9:30"></textarea></div>` : ''}`,
      onOk: async (root) => {
        if (S.conn !== 'online') throw new Error('Nie je spojenie so serverom.');
        const roomId = Number(root.querySelector('#m-room').value);
        const noteEl = root.querySelector('#m-note');
        try {
          return await api(`/api/staff/tickets/${t.id}/call`, { body: { roomId, note: noteEl ? noteEl.value : undefined } });
        } catch (e) {
          if (e.status === 409) { toast(e.message, 'error'); return null; }
          if (e.status === 401) { showLogin(); return null; }
          throw e;
        }
      },
    });
    if (res && res.ticket) toast(`Vyvolané ${res.ticket.code} – ${res.ticket.roomName}`, 'ok');
  }

  // čas čakania sa obnovuje každých 30 s
  setInterval(() => { if (S.view === 'queue' && S.staff && !document.getElementById('modal-root').children.length) renderQueue(); }, 30000);

  // ---------- história ----------
  const EV_TEXT = { created: 'Registrácia', planned: 'Plánovaný čas', call: 'Vyvolanie', recall: 'Zopakované vyvolanie', done: 'Ukončený', absent: 'Neprítomný',
    requeue: 'Vrátený medzi čakajúcich', to_doctor: 'Poslaný k lekárovi', to_nurse: 'Vrátený do radu k sestre', to_final: 'Od lekára k sestre na ukončenie', final_back: 'Z ukončenia späť k lekárovi', moved: 'Zmena ambulancie', edited: 'Zmena čísla', print: 'Tlač lístka', reprint: 'Opakovaná tlač', day_closed: 'Ukončenie dňa', auto_done: '⚠ Automaticky ukončený (zabudnuté ukončenie)', stats_off: 'Odložený – mimo časových štatistík', stats_on: '▶ Vrátený do časových štatistík', display_cleared: 'Vyčistenie obrazovky' };

  /**
   * 2026-11-18 (Pali): priebeh v histórii presnejšie – kto pacienta vyvolal (sestra / lekár) a kto ho kam poslal.
   * Mená sú mená personálu z udalosti; `prev` = predchádzajúce udalosti toho istého čísla.
   */
  function evLine(e, prev) {
    const who = (n) => (n ? ` (${esc(n)})` : '');
    const room = e.roomName ? ' – ' + esc(e.roomName) : '';
    const lastStage = () => { for (let i = prev.length - 1; i >= 0; i--) { const t = prev[i].type;
      if (t === 'to_final') return 'final'; if (t === 'final_back' || t === 'to_doctor') return 'doctor'; if (t === 'to_nurse') return 'nurse';
      if ((t === 'call' || t === 'recall') && prev[i].stage) return prev[i].stage; } return null; };
    const wasCalled = () => { for (let i = prev.length - 1; i >= 0; i--) { const t = prev[i].type; if (t === 'call' || t === 'recall') return true; if (t === 'to_doctor' || t === 'requeue' || t === 'to_nurse') return false; } return false; };
    switch (e.type) {
      case 'created': return e.note === 'sestra' ? 'Pridaný sestrou' : 'Registrácia (lístok)';
      case 'call': case 'recall': {
        const again = e.type === 'recall' ? 'Zopakované vyvolanie ' : 'Vyvolaný ';
        const txt = e.stage === 'nurse' ? `${again}sestrou${who(e.nurse)}` : e.stage === 'doctor' ? `${again}lekárom${who(e.doctor)}` : (e.type === 'recall' ? 'Zopakované vyvolanie' : 'Vyvolanie');
        return txt + room + (e.note && e.type === 'call' ? ` <span class="ev-note">(${esc(e.note)})</span>` : '');
      }
      case 'to_doctor': return e.note === 'bez sestry' ? 'Zaradený rovno k lekárovi (bez sestry)' : 'Poslaný k lekárovi sestrou – čaká na lekára';
      case 'to_nurse': return 'Vrátený do radu k sestre';
      case 'to_final': return 'Poslaný k sestre lekárom – na ukončenie';
      case 'final_back': return 'Vrátený od sestry späť k lekárovi';
      case 'done': { const st = lastStage(), c = wasCalled();
        return (st === 'final' ? 'Ukončený sestrou (po lekárovi)' : st === 'doctor' ? (c ? 'Ukončený u lekára' : 'Ukončený v rade k lekárovi (bez vyvolania)') : st === 'nurse' ? 'Ukončený sestrou (bez lekára)' : 'Ukončený')
          + (doneReasonText(e.note) ? ` <span class="ev-note ev-reason">– dôvod: ${esc(doneReasonText(e.note))}${e.nurse || e.doctor ? who(e.nurse || e.doctor) : ''}</span>` : ''); }
      case 'stats_off': { const r = ((S.staff && S.staff.statsOffReasons) || []).find((x) => x.id === String(e.note || '').split(':')[0].trim());
        const txt = r ? (r.id === 'ine' ? String(e.note).slice(String(e.note).indexOf(':') + 1).trim() || r.label : r.label) : e.note;
        return 'Odložený – mimo časových štatistík' + (txt ? ` <span class="ev-note ev-reason">– ${esc(txt)}</span>` : ''); }
      case 'requeue': return e.note === 'odložený' ? 'Odložený – odišiel do čakárne' : 'Vrátený medzi čakajúcich';
      case 'absent': { const st = lastStage(); return 'Neprítomný' + (st === 'doctor' ? ' (pri lekárovi)' : st ? ' (pri sestre)' : ''); }
      default: return esc(EV_TEXT[e.type] || e.type) + (e.note && (e.type === 'day_closed' || e.type === 'moved' || e.type === 'edited' || e.type === 'auto_done') ? ` <span class="ev-note">(${esc(e.note)})</span>` : '');
    }
  }

  async function renderHistory() {
    $view.innerHTML = '<div class="center-msg">Načítava sa história…</div>';
    let days;
    try { days = (await api('/api/staff/days')).days; } catch (e) { handleError(e); $view.innerHTML = `<div class="center-msg">${esc(e.message)}</div>`; return; }
    if (!S.historyDay) S.historyDay = days.length ? days[0].day : (S.staff && S.staff.day);
    $view.innerHTML = `<div class="grid2" style="grid-template-columns:280px minmax(0,1fr)">
      <section class="card"><h2>Dni</h2><div class="daylist">${days.length ? days.map((d) => `<button class="btn ${d.day === S.historyDay ? 'active' : ''}" data-day="${esc(d.day)}">
        <span>${esc(fmtDay(d.day))}</span><span class="hint">${d.total} čísel${(d.waiting + d.called) && d.day !== (S.staff && S.staff.day) ? ` · <span class="open-badge">${d.waiting + d.called} neukončené</span>` : ''}</span></button>`).join('') : '<div class="empty">Žiadne záznamy.</div>'}</div></section>
      <section class="card" id="hist-detail"><div class="center-msg">Načítava sa…</div></section></div>`;
    $view.querySelectorAll('.daylist button').forEach((b) => { b.onclick = () => { S.historyDay = b.dataset.day; renderHistory(); }; });
    if (!S.historyDay) { document.getElementById('hist-detail').innerHTML = '<div class="empty">Žiadne záznamy.</div>'; return; }
    try {
      const h = await api('/api/staff/history?day=' + encodeURIComponent(S.historyDay));
      const evBy = {};
      for (const e of h.events) (evBy[e.ticketId] = evBy[e.ticketId] || []).push(e);
      // 2026-11-24 (Pali): filter podľa ambulancie a semafor pri časoch vyvolania – zelená v čase (do 5 min), oranžová 6–15 min, červená tučne nad 15 min
      const roomOf = (t) => t.roomName || t.homeRoomName || '';
      const roomNames = [...new Set(h.tickets.map(roomOf).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'sk'));
      if (S.histRoom && !roomNames.includes(S.histRoom)) S.histRoom = '';
      const shown = S.histRoom ? h.tickets.filter((t) => roomOf(t) === S.histRoom) : h.tickets;
      const lateOf = (t, e) => Math.round((new Date(e.at).getTime() - Math.max(new Date(t.plannedAt || t.createdAt).getTime(), new Date(t.createdAt).getTime() || 0)) / 60000);
      const sem = (m) => (m > 15 ? 't-red' : m > 5 ? 't-amber' : 't-green');
      let nRed = 0, nAmber = 0, nGreen = 0;
      const evTime = (t, e, prev) => {
        const first = e.type === 'call' && !prev.some((p) => p.type === 'call' && (p.stage || '') === (e.stage || ''));
        if (!first || e.stage === 'final') return `<span class="ev-t">${esc(fmtTime(e.at))}</span>`;
        const m = lateOf(t, e), c = sem(m);
        if (e.stage === 'doctor' || !e.stage) { if (c === 't-red') nRed++; else if (c === 't-amber') nAmber++; else nGreen++; }
        const txt = m > 5 ? `+${fmtMin(m)}` : 'v čase';
        return `<span class="ev-t ${c}" title="${t.plannedAt ? 'Oproti termínu' : 'Od príchodu'} ${esc(fmtTime(t.plannedAt || t.createdAt))}">${esc(fmtTime(e.at))} (${txt})</span>`;
      };
      const rows = shown.map((t) => `<tr><td class="code">${esc(t.code)}</td><td><span class="badge b-${t.status}">${esc(STATUS_TEXT[t.status])}</span>${hasPriv(t) ? ' ' + identPill(t) : ''}</td>
        <td>${esc(fmtTime(t.createdAt))}</td><td>${t.roomName || t.homeRoomName ? ambPill(t.roomName ? t.roomId : t.homeRoomId, t.roomName || t.homeRoomName) : ''}</td><td>${printBadge(t.print)}</td>
        <td class="hint ev-list">${(evBy[t.id] || []).map((e, k, arr) => `${evTime(t, e, arr.slice(0, k))} ${ambColorText(evLine(e, arr.slice(0, k)))}`).join('<br>')}</td></tr>`).join('');
      const openPast = h.day !== (S.staff && S.staff.day) ? h.tickets.filter((t) => t.status === 'waiting' || t.status === 'called').length : 0;
      document.getElementById('hist-detail').innerHTML = `<div class="section-title"><h2>${esc(fmtDay(h.day))}</h2>
        <span class="hint">${shown.length} čísel${S.histRoom ? ` z ${h.tickets.length}` : ''}</span></div>
        ${roomNames.length > 1 ? `<div class="hist-filter" role="group" aria-label="Filter podľa ambulancie"><button class="btn ${!S.histRoom ? 'active' : ''}" data-hroom="">Všetky ambulancie</button>${roomNames.map((n) => `<button class="btn ${S.histRoom === n ? 'active' : ''}" data-hroom="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}
        <p class="hint hist-legend">Čas vyvolania oproti termínu (pri neskorom príchode alebo bez termínu od príchodu): <span class="t-green">zelená = v čase (do 5 min)</span> · <span class="t-amber">oranžová = mešká 6 – 15 min</span> · <span class="t-red">červená = mešká viac ako 15 min</span>.
          K lekárovi: <span class="t-green">${nGreen} v čase</span>, <span class="t-amber">${nAmber} s malým meškaním</span>, <span class="t-red">${nRed} s veľkým meškaním</span>.</p>
        ${openPast ? `<div class="alert alert-warn"><div class="grow"><b>${openPast} neukončené čísla</b> z tohto dňa ostali v stave Čaká alebo Vyvolaný.
          Do nového dňa sa neprenášajú. Uzavretím ich označíte ako Neprítomný.</div>
          <button class="btn btn-danger" id="btn-close-past">Uzavrieť neukončené…</button></div>` : ''}
        ${shown.length ? `<table><thead><tr><th>Číslo</th><th>Stav</th><th>Príchod</th><th>Ambulancia</th><th>Lístok</th><th>Priebeh</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="empty">V tento deň nie sú žiadne čísla.</div>'}`;
      document.querySelectorAll('#hist-detail [data-hroom]').forEach((b) => { b.onclick = () => { S.histRoom = b.dataset.hroom; renderHistory(); }; });
      const bc = document.getElementById('btn-close-past');
      if (bc) bc.onclick = () => modal({
        title: 'Uzavrieť neukončené čísla?', okText: 'Uzavrieť', okClass: 'btn-danger solid',
        body: `<p>${openPast} čísel z ${esc(fmtDay(h.day))} bude označených ako <b>Neprítomný</b>. Záznam o uzavretí ostane v histórii.</p>`,
        onOk: async () => {
          const r = await api('/api/staff/close-past-day', { body: { day: h.day } });
          toast(`Uzavretých čísel: ${r.closed} (označené ako Neprítomný).`, 'ok');
          renderHistory();
        },
      });
    } catch (e) { handleError(e); }
  }

  const KIND_TEXT = { staff: 'Sestra – konto ambulancie', nurse: 'Sestra – osobné konto', doctor: 'Lekár', admin: 'Správca' };
  const kindOf = (u) => (u.doctorName ? 'doctor' : u.nurseName ? 'nurse' : u.role === 'admin' ? 'admin' : 'staff');
  const kindSelect = (cls, cur, id) => `<select ${cls ? `class="${cls}"` : ''} ${id ? `id="${id}"` : ''} aria-label="Typ konta">${Object.entries(KIND_TEXT)
    .map(([k, t]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
  const docSelect = (cls, cur, list, id, what = 'doc') => {
    const names = [...new Set([...(list || []), ...(cur ? [cur] : [])])];
    return `<select ${cls ? `class="${cls} u-${what}"` : `class="u-${what}"`} ${id ? `id="${id}"` : ''} aria-label="${what === 'nurse' ? 'Sestra' : 'Lekár'}">${names
      .map((n) => `<option value="${esc(n)}" ${n === cur ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
  };

  // ---------- priebežný stav (2026-11-23) ----------
  const clock = () => new Date().toLocaleTimeString('sk-SK', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  /** Koľko pacientov je práve kde – z aktuálneho stavu, ktorý chodí cez WebSocket. */
  function liveNow() {
    const ts = (S.staff && S.staff.tickets) || [];
    const w = ts.filter((t) => t.status === 'waiting'), c = ts.filter((t) => t.status === 'called');
    const oldest = (list, f) => { const xs = list.filter((t) => !t.statsOff).map(f).filter(Boolean).sort(); return xs.length ? Math.max(0, Math.round((Date.now() - new Date(xs[0]).getTime()) / 60000)) : null; };
    const wn = w.filter((t) => (t.stage || 'nurse') === 'nurse'), wd = w.filter((t) => t.stage === 'doctor');
    const k = (n, label, extra) => `<div class="stats-kpi live"><b>${n}</b><span>${label}${extra != null && n ? `<br>najdlhšie ${fmtMin(extra)}` : ''}</span></div>`;
    return `<section class="card live-now" id="live-now"><h2>Práve teraz</h2><div class="stats-kpis">
      ${k(wn.length, 'čaká na sestru', oldest(wn, (t) => t.createdAt))}
      ${k(c.filter((t) => t.stage !== 'doctor' && t.stage !== 'final').length, 'u sestry')}
      ${k(wd.length, 'čaká na lekára', oldest(wd, (t) => t.toDoctorAt))}
      ${k(c.filter((t) => t.stage === 'doctor').length, 'u lekára')}
      ${k(c.filter((t) => t.stage === 'final').length, 'u sestry na ukončení')}
      ${k(ts.filter((t) => t.status === 'done').length, 'ukončených dnes')}</div>${liveRooms(w, c, ts)}${liveOnline()}</section>`;
  }
  /** 2026-12-01 (Pali): kto je práve prihlásený na ktorej ambulancii – sestry aj lekári (Prehľad v mobile sa nepočíta). */
  function liveOnline() {
    const st = S.staff || {}, on = st.online || [];
    const KIND = { doctor: 'lekár', nurse: 'sestra', staff: 'personál', room: 'počítač ambulancie', admin: 'správca' };
    const rooms = (st.rooms || []).filter((r) => r.active && !(st.roomsClosed || []).includes(r.id));
    const groups = rooms.map((r) => ({ name: r.name, list: on.filter((o) => o.roomId === r.id) }));
    const rest = on.filter((o) => !rooms.some((r) => r.id === o.roomId));
    if (rest.length) groups.push({ name: 'Bez ambulancie', list: rest });
    const who = (o) => `<span class="online-person"><span class="on-mark" aria-hidden="true">●</span> <b>${esc(o.kind === 'room' ? 'Konto ' + o.name : o.kind === 'admin' ? 'Správca (' + o.name + ')' : o.name)}</b>
      <span class="hint">${esc(KIND[o.kind] || '')}${/mobil/i.test(o.device) ? ' · v mobile' : ''} · od ${fmtTime(o.since)}</span></span>`;
    // lekár a sestra zadaní v ambulancii: prihlásení vlastným kontom, alebo cez počítač ambulancie (iné konto vybrané na tejto ambulancii)
    const staffOf = (r) => [['doctor', 'lekár', (st.doctors || {})[r.id]], ['nurse', 'sestra', (st.nurses || {})[r.id]]].filter((x) => x[2]).map(([k, l, n]) => {
      const own = on.some((o) => o.kind === k && o.name === n);
      const pc = on.find((o) => o.roomId === r.id && !(o.kind === k && o.name === n));
      return `<span class="online-person">${own || pc ? '<span class="on-mark" aria-hidden="true">●</span>' : '<span class="off-mark" aria-hidden="true">○</span>'} <b>${esc(n)}</b>
        <span class="hint">${l} · ${own ? 'prihlásený(á) vlastným kontom' : pc ? `pracuje v Sestre (konto ${esc(pc.name)})` : 'zadaný(á), v Sestre nikto neprihlásený'}</span></span>`;
    }).join('');
    const assigned = new Set(rooms.flatMap((r) => [(st.doctors || {})[r.id], (st.nurses || {})[r.id]]).filter(Boolean));
    // 2026-12-04 (Pali): ukazujú sa len ľudia – spoločné kontá počítačov (sestra1, sestra2, admin) nie sú osoby;
    // počítač sa spomenie len pri ambulancii, kde nie je zadaný lekár ani sestra
    const isPc = (o) => o.kind === 'room' || o.kind === 'admin';
    return `<h3 class="online-title" id="prihlaseni">Kto je prihlásený</h3><div class="stats-scroll"><table class="stats-table"><thead><tr><th>Ambulancia</th><th>Lekár a sestra</th><th>Ďalší prihlásení</th></tr></thead><tbody>
      ${groups.map((g) => { const r = rooms.find((x) => x.name === g.name); const pcs = g.list.filter(isPc);
        const list = g.list.filter((o) => !isPc(o) && !((o.kind === 'doctor' || o.kind === 'nurse') && assigned.has(o.name) && r));
        const sv = r ? staffOf(r) : '';
        if (!r && !list.length) return '';
        return `<tr><td class="doc">${esc(g.name)}</td><td>${r ? sv || (pcs.length ? `<span class="hint">Nezadaní – v Sestre je prihlásený počítač (konto ${esc(pcs.map((o) => o.name).join(', '))}).</span>` : '<span class="hint">Lekár a sestra nezadaní.</span>') : ''}</td><td>${list.length ? list.map(who).join('') : '<span class="hint">–</span>'}</td></tr>`; }).join('')}</tbody></table></div>
      <p class="hint">● = pracuje v aplikácii Sestra práve teraz – vlastným kontom, alebo na počítači, ktorý má vybranú túto ambulanciu. Prehľad v mobile sa nepočíta.</p>`;
  }
  /** 2026-11-24 (Pali): ktorá ambulancia je práve ako zaplnená a aké má aktuálne meškanie oproti termínom. */
  function liveRooms(w, c, all = []) {
    const room = (t) => t.roomName || t.homeRoomName || 'Bez ambulancie';
    // 2026-12-01 (Pali): „tu chýbajú čísla“ – pri ambulancii aj dnešné súčty (pacienti dnes, ukončení, neprítomní)
    const fin = all.filter((t) => t.status === 'done' || t.status === 'absent');
    const open = (S.staff && S.staff.rooms || []).filter((r) => r.active && !((S.staff.roomsClosed || []).includes(r.id))).map((r) => r.name);
    const names = [...new Set([...open, ...[...w, ...c, ...fin].map(room)])].sort((a, b) => a.localeCompare(b, 'sk'));
    if (!names.length) return '';
    const now = Date.now();
    // aktuálne meškanie = ako dlho po termíne (alebo po neskoršom príchode) ešte pacient čaká na vstup k lekárovi
    const late = (t) => { if (!t.plannedAt || t.statsOff) return null; const from = Math.max(new Date(t.plannedAt).getTime(), new Date(t.createdAt).getTime() || 0); return Math.round((now - from) / 60000); };
    const row = (n) => {
      const W = w.filter((t) => room(t) === n), C = c.filter((t) => room(t) === n);
      const wn = W.filter((t) => (t.stage || 'nurse') === 'nurse').length, wd = W.filter((t) => t.stage === 'doctor').length;
      const un = C.filter((t) => t.stage !== 'doctor' && t.stage !== 'final').length, ud = C.filter((t) => t.stage === 'doctor').length, uf = C.filter((t) => t.stage === 'final').length;
      const ls = [...W, ...C.filter((t) => t.stage !== 'doctor' && t.stage !== 'final')].map(late).filter((x) => x != null);
      const mx = ls.length ? Math.max(...ls) : null;
      const cell = (v) => `<td class="num">${v ? `<b>${v}</b>` : '<span class="hint">0</span>'}</td>`;
      const F = fin.filter((t) => room(t) === n), dn = F.filter((t) => t.status === 'done').length, ab = F.length - dn;
      return `<tr><td class="doc">${esc(n)} ${n === 'Bez ambulancie' ? '' : ud ? '<span class="badge-busy">obsadená – pacient u lekára</span>' : un || uf ? '<span class="badge-part">pacient u sestry</span>' : '<span class="badge-free">lekár voľný</span>'}</td>
        ${cell(wn)}${cell(un)}${cell(wd)}${cell(ud)}${cell(uf)}${cell(dn)}${cell(ab)}<td class="num"><b>${W.length + C.length + F.length}</b></td>
        <td class="num">${mx == null ? '–' : mx > 5 ? `<b class="d-late">mešká ${fmtMin(mx)}</b>` : '<b class="d-ok">v čase</b>'}</td></tr>`;
    };
    return `<div class="stats-scroll" style="margin-top:12px"><table class="stats-table"><thead><tr><th>Ambulancia</th><th class="num">Čaká na sestru</th><th class="num">U sestry</th>
      <th class="num">Čaká na lekára</th><th class="num">U lekára</th><th class="num">Na ukončení</th><th class="num">Ukončení dnes</th><th class="num">Neprítomní dnes</th><th class="num">Pacienti dnes spolu</th><th class="num">Aktuálne meškanie</th></tr></thead><tbody>${names.map(row).join('')}</tbody></table></div>
      <p class="hint">Pacienti dnes spolu = čakajúci, práve v ambulancii, ukončení aj neprítomní. Aktuálne meškanie = najdlhší čas po termíne, počas ktorého pacient tejto ambulancie ešte čaká na vstup k lekárovi (pri neskorom príchode sa počíta od príchodu).</p>`;
  }
  let liveTimer = null;
  function liveRefresh() {
    if (!S.user || document.hidden) return;
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    if (S.view === 'stats' && S.statsTo >= today && document.getElementById('stats-out')) loadStats(true);
    else if (S.view === 'today' && document.getElementById('btn-today-refresh')) renderToday(true);
  }
  function liveStatsSoon() { clearTimeout(liveTimer); liveTimer = setTimeout(liveRefresh, 1500); }
  setInterval(liveRefresh, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) liveStatsSoon(); });

  // ---------- dnešné štatistiky (sestra) ----------
  async function renderToday(silent) {
    if (silent !== true) $view.innerHTML = '<div class="center-msg">Načítava sa…</div>';
    let r;
    try { r = await api('/api/staff/today-stats'); }
    catch (e) { if (silent === true) return; handleError(e); $view.innerHTML = `<div class="alert alert-danger"><div class="grow">${esc(e.message)}</div></div>`; return; }
    if (S.view !== 'today') return;
    const t = r.total;
    $view.innerHTML = `<div class="stack">
      <section class="card"><div class="section-title"><h2>Dnešné štatistiky – ${esc(fmtDay(r.day))}</h2><button class="btn btn-sm" id="btn-today-refresh">Obnoviť</button></div>
        <p class="hint">Len dnešný deň. Údaje sa počítajú z vyvolaných pacientov. <span class="live-stamp" id="live-stamp">● Aktualizované ${esc(clock())} – obnovuje sa automaticky</span></p></section>
      ${liveNow()}
      <section class="stats-kpis">
        <div class="stats-kpi"><b>${t.patients}</b><span>vyvolaných pacientov (čaká ešte ${r.waiting})</span></div>
        <div class="stats-kpi"><b>${t.done}</b><span>ukončených · ${t.absent} neprítomných</span></div>
        <div class="stats-kpi"><b>${mins(t.avgWait)}</b><span>priemerné čakanie od príchodu po sestru</span></div>
        <div class="stats-kpi">${delayHtml(t)}<span>priemerné meškanie oproti plánu</span></div>
        <div class="stats-kpi"><b>${mins(t.avgDoctorWait)}</b><span>priemerné čakanie na lekára</span></div>
        <div class="stats-kpi"><b>${pct(t.onTime, t.planned)}</b><span>vyvolaných načas (do 5 min)</span></div>
      </section>
      ${r.rooms.length ? `<section class="card"><h2>Podľa ambulancie</h2><div class="stats-scroll"><table class="stats-table"><thead><tr>
        <th>Ambulancia</th><th class="num">Pacienti</th><th class="num">Ukončení</th><th class="num">Neprítomní</th><th class="num">Ø čakanie</th>
        <th class="num">Ø meškanie</th><th class="num">Max. meškanie</th><th class="num">Načas</th><th class="num">Ø u sestry</th><th class="num">Ø čakanie na lekára</th><th class="num">Ø u lekára</th><th class="num">Ø celá návšteva</th></tr></thead><tbody>
        ${r.rooms.map((d) => `<tr><td class="doc">${esc(d.name)}</td><td class="num">${d.patients}</td><td class="num">${d.done}</td><td class="num">${d.absent}</td>
          <td class="num">${mins(d.avgWait)}</td><td class="num">${delayHtml(d)}</td>
          <td class="num">${d.planned ? mins(d.maxDelay) : '–'}</td><td class="num">${pct(d.onTime, d.planned)}</td>
          <td class="num">${mins(d.avgNurse)}</td><td class="num">${mins(d.avgDoctorWait)}</td><td class="num">${mins(d.avgDoctor)}</td><td class="num">${mins(d.avgExam)}</td></tr>`).join('')}
        </tbody></table></div>
        <p class="hint">Čakanie a meškanie = po vstup k sestre (čas objednania je čas vstupu k sestre). U sestry = od vyvolania po „K lekárovi“. Čakanie na lekára = od „K lekárovi“ po vyvolanie lekárom (priamo k lekárovi = 0). Celá návšteva = od vstupu k sestre po „Ukončený“.</p></section>` : '<section class="card"><div class="empty">Dnes zatiaľ nebol vyvolaný žiadny pacient.</div></section>'}</div>`;
    document.getElementById('btn-today-refresh').onclick = () => renderToday();
  }

  // ---------- môj prehľad (osobné konto lekára, od 2026-11-24 aj sestry) ----------
  async function renderMe() {
    const isDoc = !!S.user.doctorName;
    const myName = S.user.doctorName || S.user.nurseName;
    if (!myName) { $view.innerHTML = '<div class="center-msg">Prehľad je pre osobné konto lekára alebo sestry.</div>'; return; }
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    if (!S.meTo) S.meTo = today;
    if (!S.meFrom) { const d = new Date(today + 'T12:00:00'); d.setDate(d.getDate() - 29); S.meFrom = isoDay(d); }
    $view.innerHTML = `<div class="stack">
      <section class="card stack"><div class="section-title"><h2>Môj prehľad – ${esc(myName)}</h2><span class="hint">Len pacienti, ktorých ste vybavili vy – aj keď sa v ambulancii počas dňa vystriedate s kolegom</span></div>
        <form class="stats-filter" id="me-form">
          <div class="field"><label for="me-from">Od</label><input type="date" id="me-from" value="${esc(S.meFrom)}" max="${esc(today)}"></div>
          <div class="field"><label for="me-to">Do</label><input type="date" id="me-to" value="${esc(S.meTo)}" max="${esc(today)}"></div>
          <button class="btn btn-primary" type="submit">Zobraziť</button>
          <button class="btn" type="button" data-range="0">Dnes</button>
          <button class="btn" type="button" data-range="6">7 dní</button>
          <button class="btn" type="button" data-range="29">30 dní</button>
        </form></section>
      <div id="me-out"><div class="center-msg">Načítava sa…</div></div></div>`;
    const form = document.getElementById('me-form');
    form.onsubmit = (e) => { e.preventDefault(); S.meFrom = val('me-from'); S.meTo = val('me-to'); renderMe(); };
    form.querySelectorAll('[data-range]').forEach((b) => { b.onclick = () => {
      const d = new Date(today + 'T12:00:00'); d.setDate(d.getDate() - Number(b.dataset.range));
      S.meFrom = isoDay(d); S.meTo = today; renderMe();
    }; });
    let r;
    try { r = await api(`/api/staff/my-stats?from=${encodeURIComponent(S.meFrom)}&to=${encodeURIComponent(S.meTo)}`); }
    catch (e) { handleError(e); document.getElementById('me-out').innerHTML = `<div class="alert alert-danger"><div class="grow">⚠ ${esc(e.message)}</div></div>`; return; }
    const out = document.getElementById('me-out');
    const t = r.summary;
    if (!t) { out.innerHTML = `<section class="card"><div class="empty">V tomto období ste zatiaľ ${isDoc ? 'nevyvolali' : 'neprijali'} žiadneho pacienta.</div></section>`; return; }
    const c = r.clinic;
    const kpis = isDoc ? `
        <div class="stats-kpi"><b>${t.patients}</b><span>vašich pacientov (ukončení ${t.done})<br>(všetci lekári spolu ${c.patients})</span></div>
        <div class="stats-kpi"><b>${mins(t.avgWait)}</b><span>priemerné čakanie pacienta na vás<br>(všetci spolu ${mins(c.avgWait)})</span></div>
        <div class="stats-kpi">${delayHtml(t)}<span>priemerné meškanie oproti termínu<br>(všetci spolu ${c.planned ? mins(c.avgDelay) : '–'})</span></div>
        <div class="stats-kpi"><b>${pct(t.onTime, t.planned)}</b><span>pacientov vyvolaných načas (do 5 min)</span></div>
        <div class="stats-kpi"><b>${mins(t.avgExam)}</b><span>priemerná dĺžka vyšetrenia u vás</span></div>` : `
        <div class="stats-kpi"><b>${t.patients}</b><span>vašich pacientov (ukončení ${t.done})<br>(všetky sestry spolu ${c.patients})</span></div>
        <div class="stats-kpi"><b>${mins(t.avgWait)}</b><span>priemerné čakanie pacienta na vás<br>(všetci spolu ${mins(c.avgWait)})</span></div>
        <div class="stats-kpi">${delayHtml(t)}<span>priemerné meškanie oproti termínu<br>(všetci spolu ${c.planned ? mins(c.avgDelay) : '–'})</span></div>
        <div class="stats-kpi"><b>${pct(t.onTime, t.planned)}</b><span>pacientov prijatých načas (do 5 min)</span></div>
        <div class="stats-kpi"><b>${mins(t.avgNurse)}</b><span>priemerný čas pacienta u vás</span></div>`;
    const cmpRow = (d, label, cls) => `<tr class="${cls || ''}"><td class="doc">${label}</td><td class="num">${d.patients}</td><td class="num">${mins(d.avgWait)}</td>
      <td class="num">${delayHtml(d)}</td><td class="num">${pct(d.onTime, d.planned)}</td><td class="num">${mins(d.avgExam)}</td></tr>`;
    const cmp = isDoc && r.othersAvg ? `<section class="card"><div class="section-title"><h2>Porovnanie s ostatnými lekármi</h2><span class="hint">Anonymne – mená ostatných lekárov nevidíte</span></div>
        <div class="stats-scroll"><table class="stats-table"><thead><tr><th>Lekár</th><th class="num">Pacienti</th><th class="num">Ø čakanie</th>
          <th class="num">Ø meškanie</th><th class="num">Načas</th><th class="num">Ø vyšetrenie</th></tr></thead><tbody>
          ${r.me ? cmpRow(r.me, 'Vy', 'me-row') : ''}
          ${cmpRow(r.othersAvg, `Ostatní lekári spolu <span class="hint">(${r.othersAvg.count})</span>`)}
          ${(r.comparison || []).length ? `<tr><td colspan="6" class="hint" style="padding-top:14px"><b>Jednotlivo</b> (poradie podľa meškania, najmenšie prvé)</td></tr>` + r.comparison.map((d) => cmpRow(d, `${d.rank}. ${esc(d.label)}`, d.me ? 'me-row' : '')).join('') : ''}
        </tbody></table></div>
        <p class="hint">„Ostatní lekári spolu“ = priemer za všetkých ich pacientov v tomto období. Jednotliví lekári (Lekár A, B…) sa ukazujú len vtedy, keď sú aspoň traja ďalší –
          pri menšom počte by sa dalo ľahko uhádnuť, o koho ide. Ambulancie sa neuvádzajú.</p>
      </section>` : '';
    out.innerHTML = `<div class="stack">
      <section class="stats-kpis">${kpis}</section>
      <section class="card"><h2>Po dňoch</h2><div class="stats-scroll"><table class="stats-table"><thead><tr>
        <th>Deň</th><th class="num">Pacienti</th><th class="num">Ukončení</th><th class="num">Neprítomní</th><th class="num">Ø čakanie</th>
        <th class="num">Ø meškanie</th><th class="num">Max. meškanie</th><th class="num">Načas</th><th class="num">${isDoc ? 'Ø vyšetrenie' : 'Ø u vás'}</th></tr></thead><tbody>
        ${r.days.map((d) => `<tr><td class="doc">${esc(fmtDay(d.day))}</td><td class="num">${d.patients}</td><td class="num">${d.done}</td><td class="num">${d.absent}</td>
          <td class="num">${mins(d.avgWait)}</td><td class="num">${delayHtml(d)}</td><td class="num">${d.planned ? mins(d.maxDelay) : '–'}</td>
          <td class="num">${pct(d.onTime, d.planned)}</td><td class="num">${mins(isDoc ? d.avgExam : d.avgNurse)}</td></tr>`).join('')}</tbody></table></div>
        <p class="hint">${isDoc ? `Čakanie = od chvíle, keď pacienta sestra poslala k lekárovi, po vaše vyvolanie (priamo k lekárovi = 0).
          Vyšetrenie = od vášho vyvolania po „Ukončený“. Meškanie = o koľko neskôr sestra vyvolala vášho pacienta oproti jeho objednanému času (napr. objednaný na 9:00, vyvolaný 9:06 = +6 min; ak prišiel neskôr, počíta sa od príchodu) – nie je to čakanie na vás.`
          : `Čakanie = od príchodu pacienta po vaše vyvolanie. Meškanie = o koľko neskôr ste pacienta vyvolali oproti jeho objednanému času (napr. objednaný na 9:00, vyvolaný 9:06 = +6 min; ak prišiel neskôr, počíta sa od príchodu).
          Čas u vás = od vyvolania po „K lekárovi“ (alebo „Ukončený“).`}
          Pacient sa počíta tomu, kto bol prihlásený, keď ho vyvolal – pri striedaní v tej istej ambulancii má každý svoje čísla.</p>
      </section>
      ${cmp}</div>`;
  }

  // ---------- štatistiky lekárov (len správca) ----------
  const isoDay = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Bratislava' }).format(d);
  /** 2026-11-23 (Pali): priemer oproti termínu – meškanie červeným, v čase čiernym, predstih (nadbehnuté) zeleným; vždy tučne a s textom. */
  const delayHtml = (d) => {
    if (!d || !d.planned) return '<b>–</b>';
    const v = d.avgDiff != null ? d.avgDiff : d.avgDelay;
    if (v > 0) return `<b class="d-late" title="Priemerné meškanie oproti termínu">mešká ${mins(v)}</b>`;
    if (v < 0) return `<b class="d-early" title="Priemerne skôr, než bol termín">predstih ${mins(-v)}</b>`;
    return '<b class="d-ok" title="Priemerne presne podľa termínu">v čase</b>';
  };
  const docDelayHtml = (d) => { if (!d || !d.docPlanned) return '<b>–</b>'; const v = d.avgDocDiff; return v > 0 ? `<b class="d-late" title="Priemerné meškanie vstupu k lekárovi oproti termínu">mešká ${mins(v)}</b>` : v < 0 ? `<b class="d-early">predstih ${mins(-v)}</b>` : '<b class="d-ok">v čase</b>'; };
  const mins = (m) => (m == null ? '–' : m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`);
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + ' %' : '–');

  // 2026-12-01 (Pali): štatistiky sa počítajú od ostrého štartu – skoršie obdobie sa posunie, aby bolo vidno, čo sa naozaj počíta
  const STATS_START = '2026-11-23';
  /** Obdobie podľa tlačidla (0 = dnes, 6 = 7 dní, 29 = 30 dní, month = tento mesiac). */
  const statsRange = (today, range) => {
    const d = new Date(today + 'T12:00:00');
    if (range === 'month') d.setDate(1); else d.setDate(d.getDate() - Number(range));
    return { from: isoDay(d) < STATS_START ? STATS_START : isoDay(d), to: today };
  };
  async function renderStats() {
    if (S.user.role !== 'admin') { $view.innerHTML = '<div class="center-msg">Štatistiky vidí len správca.</div>'; return; }
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    if (!S.statsTo) S.statsTo = today;
    if (!S.statsFrom) { S.statsFrom = statsRange(today, '29').from; }
    if (S.statsTo > today) S.statsTo = today;
    if (S.statsFrom < STATS_START) S.statsFrom = STATS_START;
    if (S.statsTo < S.statsFrom) S.statsTo = S.statsFrom;
    // zvýrazní tlačidlo, ktorého obdobie je práve zobrazené (napr. 1. deň v mesiaci je „Tento mesiac“ = „Dnes“)
    const activeRange = ['0', '6', '29', 'month'].filter((k) => { const r = statsRange(today, k); return r.from === S.statsFrom && r.to === S.statsTo; });
    const rbtn = (k, l) => `<button class="btn ${activeRange.includes(k) ? 'btn-active' : ''}" type="button" data-range="${k}" aria-pressed="${activeRange.includes(k)}">${l}</button>`;
    $view.innerHTML = `<div class="stack">
      <section class="card stack"><div class="section-title"><h2>Štatistiky</h2><span class="hint">Vidí len správca</span></div>
        <div class="row" role="group" aria-label="Zobraziť podľa" style="gap:8px;flex-wrap:wrap">${[['doctor', 'Lekári'], ['nurse', 'Sestry'], ['room', 'Ambulancie'], ['type', 'Výkony'], ['days', 'Odpracované dni']].map(([k, l]) =>
          `<button class="btn btn-sm ${(S.statsGroup || 'doctor') === k ? 'btn-primary' : ''}" type="button" data-group="${k}">${l}</button>`).join('')}</div>
        <form class="stats-filter" id="stats-form">
          <div class="field"><label for="st-from">Od</label><input type="date" id="st-from" value="${esc(S.statsFrom)}" min="${STATS_START}" max="${esc(today)}"></div>
          <div class="field"><label for="st-to">Do</label><input type="date" id="st-to" value="${esc(S.statsTo)}" min="${STATS_START}" max="${esc(today)}"></div>
          <button class="btn btn-primary" type="submit">Zobraziť</button>
          ${rbtn('0', 'Dnes')}${rbtn('6', '7 dní')}${rbtn('29', '30 dní')}${rbtn('month', 'Tento mesiac')}
        </form>
        <p class="hint stats-period" id="stats-period">Zobrazené obdobie: <b>${esc(S.statsFrom === S.statsTo ? fmtDay(S.statsFrom) : `${fmtDay(S.statsFrom)} – ${fmtDay(S.statsTo)}`)}</b>
          · štatistiky sa počítajú od ostrého štartu ${esc(fmtDay(STATS_START))}</p></section>
      <div id="stats-out"><div class="center-msg">Načítavajú sa štatistiky…</div></div></div>`;
    const form = document.getElementById('stats-form');
    form.onsubmit = (e) => { e.preventDefault(); const a = val('st-from'), b = val('st-to'); if (a && b) { S.statsFrom = a <= b ? a : b; S.statsTo = a <= b ? b : a; } renderStats(); };
    $view.querySelectorAll('[data-group]').forEach((b) => { b.onclick = () => { S.statsGroup = b.dataset.group; renderStats(); }; });
    const grp = S.statsGroup || 'doctor';
    form.querySelectorAll('[data-range]').forEach((b) => { b.onclick = () => {
      const r = statsRange(today, b.dataset.range);
      S.statsFrom = r.from; S.statsTo = r.to; renderStats();
    }; });
    await loadStats(false);
  }

  // ---------- 2026-12-02 (Pali): evidencia tržieb – všetky pokladne (ambulancie) spolu aj zvlášť, po dňoch, týždňoch, mesiacoch, graficky ----------
  let revT = null;
  function revenueSoon() { clearTimeout(revT); revT = setTimeout(() => { if (S.view === 'revenue') loadRevenue(true); }, 1500); }
  const REV_RANGES = [['today', 'Dnes'], ['week', 'Tento týždeň'], ['month', 'Tento mesiac'], ['prevMonth', 'Minulý mesiac'], ['d30', '30 dní'], ['year', 'Tento rok']];
  const revRange = (today, k) => {
    const d = new Date(today + 'T12:00:00Z');
    const iso = (x) => x.toISOString().slice(0, 10);
    if (k === 'today') return { from: today, to: today };
    if (k === 'week') { d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return { from: iso(d), to: today }; }
    if (k === 'month') return { from: today.slice(0, 8) + '01', to: today };
    if (k === 'prevMonth') { d.setUTCDate(0); return { from: iso(d).slice(0, 8) + '01', to: iso(d) }; }
    if (k === 'd30') { d.setUTCDate(d.getUTCDate() - 29); return { from: iso(d), to: today }; }
    return { from: today.slice(0, 4) + '-01-01', to: today };
  };
  const eur = (x) => (x == null ? '–' : Number(x).toLocaleString('sk-SK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €');
  const PAY = [['card', '💳 Karta', '#111111'], ['cash', '💶 Hotovosť', '#c8102e'], ['qr', '📱 QR kód', '#9a9a9a'], ['invoice', '🧾 Faktúra', '#e8939c']];
  async function renderRevenue() {
    if (S.user.role !== 'admin') { $view.innerHTML = '<div class="center-msg">Tržby vidí len správca.</div>'; return; }
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    if (!S.revFrom) { const r = revRange(today, 'month'); S.revFrom = r.from; S.revTo = r.to; }
    const act = REV_RANGES.filter(([k]) => { const r = revRange(today, k); return r.from === S.revFrom && r.to === S.revTo; }).map(([k]) => k);
    $view.innerHTML = `<div class="stack">
      <section class="card stack"><div class="section-title"><h2>Tržby</h2><span class="hint">Vidí len správca · zapisujú sestry pri „Ukončiť deň“</span></div>
        <form class="stats-filter" id="rev-form">
          <div class="field"><label for="rv-from">Od</label><input type="date" id="rv-from" value="${esc(S.revFrom)}" max="${esc(today)}"></div>
          <div class="field"><label for="rv-to">Do</label><input type="date" id="rv-to" value="${esc(S.revTo)}" max="${esc(today)}"></div>
          <button class="btn btn-primary" type="submit">Zobraziť</button>
          ${REV_RANGES.map(([k, l]) => `<button class="btn ${act.includes(k) ? 'btn-active' : ''}" type="button" data-rrange="${k}" aria-pressed="${act.includes(k)}">${l}</button>`).join('')}
        </form>
        <div class="row" style="gap:8px;flex-wrap:wrap"><button class="btn btn-sm" type="button" id="rv-add">+ Doplniť / opraviť tržbu</button>
          <button class="btn btn-sm" type="button" id="rv-csv">⬇ Export CSV</button></div></section>
      <div id="rev-out"><div class="center-msg">Načítavajú sa tržby…</div></div></div>`;
    document.getElementById('rev-form').onsubmit = (e) => { e.preventDefault(); const a = val('rv-from'), b = val('rv-to'); if (a && b) { S.revFrom = a <= b ? a : b; S.revTo = a <= b ? b : a; } renderRevenue(); };
    $view.querySelectorAll('[data-rrange]').forEach((b) => { b.onclick = () => { const r = revRange(today, b.dataset.rrange); S.revFrom = r.from; S.revTo = r.to; renderRevenue(); }; });
    document.getElementById('rv-add').onclick = () => adminRevenueDialog(null);
    document.getElementById('rv-csv').onclick = () => revenueCsv();
    await loadRevenue(false);
  }
  /** Stĺpcový graf (SVG) – každý stĺpec rozdelený na kartu / hotovosť / QR. */
  function revChart(items, labelFn) {
    if (!items.length) return '';
    const max = Math.max(...items.map((x) => x.total), 1);
    const W = Math.max(320, items.length * 44), H = 190, top = 14, base = H - 30, bw = Math.min(26, (W / items.length) * 0.7);
    const step = W / items.length;
    const bars = items.map((x, i) => {
      let y = base; const cx = i * step + step / 2;
      const segs = PAY.map(([k, l, c]) => { const h = (x[k] / max) * (base - top); y -= h; return h > 0 ? `<rect x="${cx - bw / 2}" y="${y.toFixed(1)}" width="${bw}" height="${h.toFixed(1)}" fill="${c}"><title>${esc(labelFn(x))} · ${l}: ${eur(x[k])}</title></rect>` : ''; }).join('');
      const showLbl = items.length <= 16 || i % Math.ceil(items.length / 16) === 0;
      return `${segs}<text x="${cx}" y="${y - 4}" text-anchor="middle" class="rv-val">${items.length <= 12 && x.total ? Math.round(x.total).toLocaleString('sk-SK') : ''}</text>
        ${showLbl ? `<text x="${cx}" y="${H - 10}" text-anchor="middle" class="rv-lbl">${esc(labelFn(x, true))}</text>` : ''}`;
    }).join('');
    return `<div class="rv-chart" role="img" aria-label="Graf tržieb"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
      <line x1="0" x2="${W}" y1="${base}" y2="${base}" stroke="#ccc"/>${bars}</svg></div>
      <div class="rv-legend">${PAY.map(([k, l, c]) => `<span><i style="background:${c}"></i>${l}</span>`).join('')}</div>`;
  }
  async function loadRevenue(silent) {
    let r;
    try { r = await api(`/api/admin/revenues?from=${encodeURIComponent(S.revFrom)}&to=${encodeURIComponent(S.revTo)}`); }
    catch (e) { if (silent) return; const o = document.getElementById('rev-out'); if (o) o.innerHTML = `<div class="alert alert-danger"><div class="grow">⚠ ${esc(e.message)}</div></div>`; return; }
    const out = document.getElementById('rev-out');
    if (S.view !== 'revenue' || !out) return;
    S.revData = r;
    const t = r.total;
    const share = (k) => (t.total ? Math.round((t[k] / t.total) * 100) + ' %' : '–');
    const dayLbl = (x, short) => { const d = new Date(x.day + 'T12:00:00Z'); return short ? `${d.getUTCDate()}.${d.getUTCMonth() + 1}.` : fmtDay(x.day); };
    const days = [...r.days].reverse();
    const span = (Date.parse(r.to) - Date.parse(r.from)) / 86400000;
    const MES = ['jan', 'feb', 'mar', 'apr', 'máj', 'jún', 'júl', 'aug', 'sep', 'okt', 'nov', 'dec'];
    const chart = span > 62
      ? revChart(r.months, (x) => `${MES[Number(x.key.slice(5, 7)) - 1]} ${x.key.slice(0, 4)}`)
      : revChart(days, dayLbl);
    const missing = r.missing.length ? `<div class="alert alert-warn" role="alert"><div class="grow"><b>Chýba zápis tržby (${r.missing.length}):</b>
      ${r.missing.map((m) => `${esc(fmtDay(m.day))} – ${esc(m.roomName)}${m.today ? ' (dnes ešte neukončené)' : ''}`).join(' · ')}</div></div>` : '';
    const roomRows = r.rooms.map((x) => `<tr><td><b>${esc(x.roomName)}</b></td><td class="num"><b>${eur(x.total)}</b></td><td class="num">${eur(x.card)}</td><td class="num">${eur(x.cash)}</td><td class="num">${eur(x.qr)}</td><td class="num">${eur(x.invoice)}</td><td class="num">${x.entries}</td></tr>`).join('');
    const perRows = (list, lbl) => list.map((x) => `<tr><td>${esc(lbl(x))}</td><td class="num"><b>${eur(x.total)}</b></td><td class="num">${eur(x.card)}</td><td class="num">${eur(x.cash)}</td><td class="num">${eur(x.qr)}</td><td class="num">${eur(x.invoice)}</td><td class="num">${x.entries}</td></tr>`).join('');
    const weekLbl = (x) => { const a = new Date(x.key + 'T12:00:00Z'); const b = new Date(a.getTime() + 6 * 86400000); return `${a.getUTCDate()}. ${a.getUTCMonth() + 1}. – ${b.getUTCDate()}. ${b.getUTCMonth() + 1}. ${b.getUTCFullYear()}`; };
    const monthLbl = (x) => `${['január', 'február', 'marec', 'apríl', 'máj', 'jún', 'júl', 'august', 'september', 'október', 'november', 'december'][Number(x.key.slice(5, 7)) - 1]} ${x.key.slice(0, 4)}`;
    const head = '<thead><tr><th></th><th class="num">Spolu</th><th class="num">Karta</th><th class="num">Hotovosť</th><th class="num">QR kód</th><th class="num">Faktúra</th><th class="num" title="Počet zápisov (pokladňa × deň)">Zápisov</th></tr></thead>';
    const dayRows = r.days.map((d) => `<tr class="rv-day"><td><b>${esc(fmtDay(d.day))}</b></td><td class="num"><b>${eur(d.total)}</b></td><td class="num">${eur(d.card)}</td><td class="num">${eur(d.cash)}</td><td class="num">${eur(d.qr)}</td><td class="num">${eur(d.invoice)}</td><td></td><td></td></tr>
      ${d.rooms.map((x) => `<tr class="rv-room"><td>${esc(x.roomName)}<div class="hint">uzávierka: <b>${esc(x.closedBy || '–')}</b> o ${esc(fmtTime(x.createdAt))}${x.updatedAt !== x.createdAt ? ` · opravené ${esc(fmtTime(x.updatedAt))} (${esc(x.updatedBy || '')})` : ''}${x.doctor ? ` · ${esc(x.doctor)}` : ''}${x.note ? ` · ${esc(x.note)}` : ''}${x.dayClosed === false ? ' · <b>uzavretá len smena, deň ešte beží</b>' : ''}</div>
          ${x.shifts && x.shifts.length ? `<div class="hint rv-shifts">${x.shifts.map((y) => `${y.shiftNo}. smena: <b>${eur(y.total)}</b> (karta ${eur(y.card)}, hotovosť ${eur(y.cash)}, QR ${eur(y.qr)}${y.invoice ? `, faktúra ${eur(y.invoice)}` : ''})${y.closedBy ? ` – ${esc(y.closedBy)}` : ''} o ${esc(fmtTime(y.createdAt))}`).join('<br>')}</div>` : ''}</td>
        <td class="num">${eur(x.total)}</td><td class="num">${eur(x.card)}</td><td class="num">${eur(x.cash)}</td><td class="num">${eur(x.qr)}</td><td class="num">${eur(x.invoice)}</td>
        <td><button class="btn btn-sm" type="button" data-rv-edit="${esc(x.day)}|${x.roomId}">Opraviť</button></td>
        <td><button class="btn btn-sm" type="button" data-rv-log="${esc(x.day)}|${x.roomId}">Záznam</button></td></tr>`).join('')}`).join('');
    out.innerHTML = `<div class="stack">${missing}
      <section class="card"><div class="rv-kpis">
        <div class="rv-kpi rv-main"><span>Spolu všetky pokladne</span><b>${eur(t.total)}</b><small>${esc(r.from === r.to ? fmtDay(r.from) : `${fmtDay(r.from)} – ${fmtDay(r.to)}`)}</small></div>
        ${PAY.map(([k, l]) => `<div class="rv-kpi"><span>${l}</span><b>${eur(t[k])}</b><small>${share(k)}</small></div>`).join('')}
        <div class="rv-kpi"><span>Priemer na deň</span><b>${eur(r.avgPerDay)}</b><small>${r.daysWithRevenue} ${r.daysWithRevenue === 1 ? 'deň' : 'dní'} s tržbou</small></div>
      </div>
      ${t.total ? `<div class="rv-split" aria-label="Podiel spôsobov platby">${PAY.map(([k, l, c]) => t[k] ? `<i style="width:${(t[k] / t.total) * 100}%;background:${c}" title="${l}: ${eur(t[k])}"></i>` : '').join('')}</div>` : ''}
      ${chart || '<div class="empty">V tomto období zatiaľ nie je zapísaná žiadna tržba.</div>'}</section>
      ${r.rooms.length ? `<section class="card"><div class="section-title"><h2>Po pokladniach (ambulanciách)</h2></div><div class="fin-wrap"><table>${head}<tbody>${roomRows}
        <tr class="rv-sum"><td><b>Spolu</b></td><td class="num"><b>${eur(t.total)}</b></td><td class="num">${eur(t.card)}</td><td class="num">${eur(t.cash)}</td><td class="num">${eur(t.qr)}</td><td class="num">${eur(t.invoice)}</td><td class="num">${t.entries}</td></tr></tbody></table></div></section>` : ''}
      ${r.months.length > 1 || span > 31 ? `<section class="card"><div class="section-title"><h2>Po mesiacoch</h2></div><div class="fin-wrap"><table>${head}<tbody>${perRows([...r.months].reverse(), monthLbl)}</tbody></table></div></section>` : ''}
      ${r.weeks.length > 1 ? `<section class="card"><div class="section-title"><h2>Po týždňoch</h2></div><div class="fin-wrap"><table>${head}<tbody>${perRows([...r.weeks].reverse(), weekLbl)}</tbody></table></div></section>` : ''}
      ${r.days.length ? `<section class="card"><div class="section-title"><h2>Po dňoch</h2><span class="hint">kto robil uzávierku, opravy a poznámky</span></div><div class="fin-wrap"><table id="tbl-revenue">
        <thead><tr><th></th><th class="num">Spolu</th><th class="num">Karta</th><th class="num">Hotovosť</th><th class="num">QR kód</th><th class="num">Faktúra</th><th></th><th></th></tr></thead><tbody>${dayRows}</tbody></table></div></section>` : ''}</div>`;
    out.querySelectorAll('[data-rv-edit]').forEach((b) => { b.onclick = () => { const [d, rid] = b.dataset.rvEdit.split('|'); adminRevenueDialog(r.days.flatMap((x) => x.rooms).find((x) => x.day === d && String(x.roomId) === rid)); }; });
    out.querySelectorAll('[data-rv-log]').forEach((b) => { b.onclick = async () => {
      const [d, rid] = b.dataset.rvLog.split('|');
      try {
        const lg = (await api(`/api/admin/revenues/${d}/${rid}/log`)).log;
        const A = { zapis: 'Zápis', oprava: 'Oprava', zmazanie: 'Zmazanie' };
        await modal({ title: 'Záznam zmien tržby', okText: 'Zavrieť', cancelText: 'Späť', body: `<div class="fin-wrap"><table><thead><tr><th>Kedy</th><th>Kto</th><th>Akcia</th><th class="num">Spolu</th><th class="num">Karta</th><th class="num">Hotov.</th><th class="num">QR</th><th class="num">Faktúra</th></tr></thead><tbody>
          ${lg.map((x) => `<tr><td>${esc(fmtTime(x.at))}</td><td>${esc(x.who || '')}${x.closedBy ? `<div class="hint">uzávierka: ${esc(x.closedBy)}</div>` : ''}</td><td>${esc(A[x.action] || x.action)}</td><td class="num">${eur(x.total)}</td><td class="num">${eur(x.card)}</td><td class="num">${eur(x.cash)}</td><td class="num">${eur(x.qr)}</td><td class="num">${eur(x.invoice)}</td></tr>`).join('')}</tbody></table></div>` });
      } catch (e) { handleError(e); }
    }; });
  }
  /** Správca: doplnenie zabudnutej tržby spätne alebo oprava / zmazanie záznamu. */
  async function adminRevenueDialog(rec) {
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    const rooms = (S.staff && S.staff.rooms || []).filter((r) => r.active !== false);
    const v = (k) => (rec ? String(rec[k] ?? 0).replace('.', ',') : '');
    const res = await modal({
      title: rec ? `Opraviť tržbu – ${rec.roomName}, ${fmtDay(rec.day)}` : 'Doplniť / opraviť tržbu',
      okText: 'Uložiť', okClass: 'btn-primary',
      body: `${rec ? '' : `<div class="row" style="gap:10px"><div class="field"><label for="ar-day">Deň</label><input type="date" id="ar-day" value="${esc(today)}" max="${esc(today)}"></div>
        <div class="field"><label for="ar-room">Pokladňa (ambulancia)</label><select id="ar-room">${rooms.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('')}</select></div></div>`}
        <div class="rev-grid">
          <div class="field rev-f"><label for="ar-total"><b>Celková tržba</b></label><div class="rev-in"><input id="ar-total" class="rev-total" inputmode="decimal" value="${esc(v('total'))}" placeholder="0,00"><span>€</span></div></div>
          ${PAY.map(([k, l]) => `<div class="field rev-f"><label for="ar-${k}">${l}</label><div class="rev-in"><input id="ar-${k}" inputmode="decimal" value="${esc(v(k))}" placeholder="0,00"><span>€</span></div></div>`).join('')}
        </div>
        <div class="field"><label for="ar-who">Kto robil uzávierku</label><input id="ar-who" maxlength="80" value="${esc(rec ? rec.closedBy || '' : '')}"></div>
        <div class="field"><label for="ar-note">Poznámka</label><input id="ar-note" maxlength="300" value="${esc(rec ? rec.note : '')}"></div>
        ${rec ? '<p><button type="button" class="btn btn-sm btn-danger" id="ar-del">Zmazať tento záznam</button></p>' : ''}`,
      onOpen: (root) => {
        const del = root.querySelector('#ar-del');
        if (del) del.onclick = async () => {
          if (!del.dataset.sure) { del.dataset.sure = '1'; del.textContent = '⚠ Naozaj zmazať? Kliknite znova'; return; }
          try { await api(`/api/admin/revenues/${rec.day}/${rec.roomId}`, { method: 'DELETE' }); root.querySelector('#m-cancel').click(); toast('Záznam tržby je zmazaný.', 'ok'); loadRevenue(true); } catch (e) { root.querySelector('#m-err').textContent = e.message; }
        };
      },
      onOk: async (root) => {
        const g = (k) => root.querySelector('#ar-' + k).value.trim();
        const day = rec ? rec.day : g('day'), roomId = rec ? rec.roomId : g('room');
        return api(`/api/admin/revenues/${day}/${roomId}`, { method: 'PUT', body: { total: g('total'), card: g('card'), cash: g('cash'), qr: g('qr'), invoice: g('invoice'), note: g('note'), closedBy: g('who') } });
      },
    });
    if (res) { toast('Tržba je uložená.', 'ok'); loadRevenue(true); }
  }
  function revenueCsv() {
    const r = S.revData; if (!r) return;
    const n = (x) => String(x).replace('.', ',');
    const lines = [['Deň', 'Pokladňa (ambulancia)', 'Spolu €', 'Karta €', 'Hotovosť €', 'QR kód €', 'Faktúra €', 'Uzávierku robil', 'Lekár', 'Poznámka'].join(';')];
    for (const d of [...r.days].reverse()) for (const x of d.rooms)
      lines.push([x.day, x.roomName, n(x.total), n(x.card), n(x.cash), n(x.qr), n(x.invoice ?? 0), x.closedBy || '', x.doctor || '', (x.note || '').replace(/[;\n]/g, ' ')].map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';'));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `trzby-${r.from}-${r.to}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** 2026-11-23 (Pali): priebežné štatistiky – keď obdobie siaha po dnešok, tabuľka sa obnovuje sama (pri každej zmene a raz za minútu). */
  async function loadStats(silent) {
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    const grp = S.statsGroup || 'doctor';
    const live = S.statsTo >= today;
    const key = `${S.statsFrom}|${S.statsTo}|${grp}`;
    if (grp === 'days') return loadWorkDays(silent, live, key);
    let r;
    try { r = await api(`/api/admin/stats?from=${encodeURIComponent(S.statsFrom)}&to=${encodeURIComponent(S.statsTo)}&groupBy=${grp}`); }
    catch (e) { if (silent) return; handleError(e); const o = document.getElementById('stats-out'); if (o) o.innerHTML = `<div class="alert alert-danger"><div class="grow">${esc(e.message)}</div></div>`; return; }
    const out = document.getElementById('stats-out');
    if (S.view !== 'stats' || !out || key !== `${S.statsFrom}|${S.statsTo}|${S.statsGroup || 'doctor'}`) return;
    const t = r.total;
    const head = live ? `<p class="hint live-stamp" id="live-stamp">● Aktualizované ${esc(clock())} – obnovuje sa automaticky</p>${liveNow()}` : '';
    if (!t.patients) { out.innerHTML = `<div class="stack">${head}<section class="card"><div class="empty">V tomto období nebol vyvolaný žiadny pacient.</div></section></div>`; return; }
    const row = (d, cls = '') => `<tr class="${cls}"><td class="doc">${esc(d.doctor)}${d.rooms && d.rooms.length && !cls ? `<div class="hint">${esc(d.rooms.join(', '))}</div>` : ''}</td>
      <td class="num">${d.days}</td><td class="num">${d.patients}</td><td class="num">${d.done}</td><td class="num">${d.absent}${d.open ? ` <span class="hint">(+${d.open} nevyb.)</span>` : ''}</td>
      <td class="num">${mins(d.avgWait)}</td><td class="num">${mins(d.medianWait)}</td>
      <td class="num">${d.planned}</td><td class="num" title="Odložení / vyradení pacienti – sú v počte, ale ich časy sa do štatistík nerátajú">${d.statsOff || 0}</td><td class="num">${Math.max(0, d.patients - (d.statsOff || 0) - d.planned)}</td><td class="num">${delayHtml(d)}</td><td class="num">${d.planned ? mins(d.maxDelay) : '–'}</td>
      <td class="num">${pct(d.onTime, d.planned)}</td><td class="num ${d.late15 ? 'bad' : ''}">${d.planned ? d.late15 : '–'}</td>
      ${grp !== 'nurse' ? `<td class="num">${docDelayHtml(d)}</td><td class="num">${d.docPlanned ? mins(d.maxDocDelay) : '–'}</td><td class="num ${d.docLate15 ? 'bad' : ''}">${d.docPlanned ? d.docLate15 : '–'}</td>` : ''}
      <td class="num">${mins(d.avgExam)}</td>${grp === 'room' ? `<td class="num">${mins(d.avgNurse)}</td><td class="num">${mins(d.avgDoctorWait)}</td><td class="num">${mins(d.avgDoctor)}</td>` : ''}
      <td class="num ${d.forgot ? 'bad' : ''}">${d.forgot ? '⚠ ' + d.forgot : '0'}</td></tr>`;
    const G = { doctor: { who: 'Lekár', wait: 'Ø čakanie na lekára', exam: 'Ø u lekára' }, nurse: { who: 'Sestra', wait: 'Ø čakanie', exam: 'Ø u sestry' },
      room: { who: 'Ambulancia', wait: 'Ø čakanie', exam: 'Ø celá návšteva' } }[grp];
    const planDiff = (d) => {
      if (d.plannedMin == null || d.medianExam == null) return '–';
      const x = d.medianExam - d.plannedMin;
      const over = d.examCount ? Math.round((d.overPlan / d.examCount) * 100) : 0;
      return `<span class="${x > 5 ? 'd-late' : x < -5 ? 'd-early' : 'd-ok'}">${x > 0 ? '+' : ''}${x} min</span><div class="hint">nad plán ${over} %</div>`;
    };
    if (grp === 'type') {
      // 2026-11-27 (Pali): skutočné časy podľa výkonu – podľa nich sa upraví časovanie pacientov (dĺžky služieb v Ambee)
      const tr = (d, cls = '') => `<tr class="${cls}"><td class="doc">${esc(d.doctor)}</td><td class="num">${d.patients}</td>
        <td class="num">${mins(d.avgNurse)}<div class="hint">medián ${mins(d.medianNurse)}</div></td>
        <td class="num">${mins(d.avgDoctorWait)}<div class="hint">medián ${mins(d.medianDoctorWait)}</div></td>
        <td class="num">${mins(d.avgDoctor)}<div class="hint">medián ${mins(d.medianDoctor)}</div></td>
        <td class="num">${mins(d.avgExam)}<div class="hint">medián ${mins(d.medianExam)}</div></td>
        <td class="num">${d.plannedMin != null ? mins(d.plannedMin) : '–'}</td><td class="num">${planDiff(d)}</td>
        <td class="num">${delayHtml(d)}</td><td class="num ${d.late15 ? 'bad' : ''}">${d.planned ? d.late15 : '–'}</td></tr>`;
      out.innerHTML = `<div class="stack">${head}<section class="card"><div class="stats-scroll"><table class="stats-table"><thead><tr>
        <th>Výkon (typ pacienta)</th><th class="num">Pacienti</th><th class="num">Ø u sestry</th><th class="num">Ø čakanie na lekára</th><th class="num">Ø u lekára</th>
        <th class="num">Ø celá návšteva</th><th class="num">Plánovaný čas služby</th><th class="num">Medián oproti plánu</th><th class="num">Ø mešk. k sestre</th><th class="num">K sestre &gt; 15 min</th></tr></thead>
        <tbody>${r.doctors.map((d) => tr(d)).join('')}${r.doctors.length > 1 ? tr({ ...t, doctor: 'Spolu' }, 'total') : ''}</tbody></table></div>
        <p class="hint"><b>Skutočné časy podľa výkonu</b> – podklad na nastavenie dĺžok služieb pri objednávaní. U sestry = od vyvolania sestrou po „K lekárovi“,
          čakanie na lekára = od „K lekárovi“ po vyvolanie lekárom, u lekára = od vyvolania lekárom po „K sestre na ukončenie“ (alebo „Ukončený“),
          celá návšteva = od vstupu k sestre po „Ukončený“ (celý priechod – s ním sa porovnáva plánovaný čas služby; ten sa nastavuje na karte Služby a návrhy). Medián je odolnejší voči výnimočne dlhým návštevám – na nastavenie časov je spoľahlivejší ako priemer.
          Meškanie k sestre = o koľko neskôr sestra vyvolala pacienta oproti jeho objednanému času (napr. objednaný na 9:00, vyvolaný 9:06 = +6 min; ak prišiel neskôr, počíta sa od príchodu). Typ pacienta zadáva sestra pri pacientovi; bez neho je pacient v riadku „Výkon nezadaný“.</p>
      </section></div>`;
      return;
    }
    out.innerHTML = `<div class="stack">${head}
      <section class="stats-kpis">
        <div class="stats-kpi"><b>${t.patients}</b><span>vyvolaných pacientov</span></div>
        <div class="stats-kpi"><b>${mins(t.avgWait)}</b><span>${grp === 'doctor' ? 'priemerné čakanie na lekára (od „K lekárovi“)' : 'priemerné čakanie od príchodu po sestru'}</span></div>
        <div class="stats-kpi">${delayHtml(t)}<span>priemerné meškanie vstupu k sestre oproti termínu</span></div>
        ${grp !== 'nurse' ? `<div class="stats-kpi">${docDelayHtml(t)}<span>priemerné meškanie vstupu k lekárovi oproti termínu${t.docPlanned ? ` (najviac ${mins(t.maxDocDelay)})` : ''}</span></div>` : ''}
        <div class="stats-kpi"><b>${pct(t.onTime, t.planned)}</b><span>pacientov s plánom vyvolaných načas (do 5 min)</span></div>
        <div class="stats-kpi"><b>${mins(t.avgExam)}</b><span>${grp === 'doctor' ? 'priemerný čas u lekára' : grp === 'nurse' ? 'priemerný čas u sestry' : 'priemerná celá návšteva'}</span></div>
      </section>
      <section class="card"><div class="stats-scroll"><table class="stats-table"><thead><tr>
        <th>${G.who}</th><th class="num">Dni</th><th class="num">Pacienti</th><th class="num">Ukončení</th><th class="num">Neprítomní</th>
        <th class="num">${G.wait}</th><th class="num">Medián čak.</th>
        <th class="num">S plán. časom</th><th class="num" title="Odložení / vyradení z časových štatistík">Vyradení</th><th class="num">Bez termínu</th><th class="num">Ø mešk. k sestre</th><th class="num">Max. k sestre</th><th class="num">Načas</th><th class="num">K sestre &gt; 15 min</th>
        ${grp !== 'nurse' ? '<th class="num">Ø mešk. k lekárovi</th><th class="num">Max. k lekárovi</th><th class="num">K lekárovi &gt; 15 min</th>' : ''}
        <th class="num">${G.exam}</th>${grp === 'room' ? '<th class="num">Ø u sestry</th><th class="num">Ø čak. na lekára</th><th class="num">Ø u lekára</th>' : ''}<th class="num" title="Pacient ostal neukončený a server ho po 2 hodinách ukončil sám">Zabudnuté ukončenie</th></tr></thead>
        <tbody>${r.doctors.map((d) => row(d)).join('')}${r.doctors.length > 1 ? row({ ...t, doctor: 'Spolu' }, 'total') : ''}</tbody></table></div>
        ${t.statsOff ? `<p class="nurse-only"><b>${t.statsOff} mimo časových štatistík</b> (odložení pacienti, napr. čakali na zákrok) – sú v počte pacientov, ale ich čakanie, meškanie a časy sa nepočítajú.</p>` : ''}
        ${r.nurseOnly ? `<p class="nurse-only"><b>+ ${r.nurseOnly} len u sestry</b> (k lekárovi nešli, lekárom sa nepočítajú)${(r.nurseOnlyReasons || []).length ? ' – prečo: ' + r.nurseOnlyReasons.map((x) => `${esc(x.reason)} <b>${x.count}</b>`).join(' · ') : ''}</p>` : ''}
        <p class="hint">${r.twoStepSince ? `Od ${esc(fmtDay(r.twoStepSince))} má návšteva dva kroky – najprv sestra (objednaný čas = kedy má ísť pacient k sestre), potom lekár.
          Lekárovi sa počíta čakanie od „K lekárovi“ po jeho vyvolanie a čas u neho. <b>Meškanie k sestre</b> = o koľko neskôr sestra vyvolala pacienta oproti jeho objednanému času (napr. objednaný na 9:00, vyvolaný 9:06 = +6 min), <b>meškanie k lekárovi</b> = vyvolanie lekárom oproti objednanému času (ak pacient prišiel neskôr, oboje od príchodu) – to je meškanie, ktoré pacient reálne pocíti. Priemer zahŕňa aj pacientov vzatých skôr (predstih ho znižuje), preto pozri aj maximum a počet nad 15 min.
          Pacient ukončený len u sestry sa lekárovi nepočíta. ` : ''}<b>Pacienti = S plán. časom + Vyradení + Bez termínu.</b> Staršie dni: čakanie = od príchodu (lístok/kartička) po prvé vyvolanie. Meškanie = prvé vyvolanie oproti plánovanému času (ak pacient prišiel neskôr, počíta sa od príchodu) – rovnako ako na TV.
          Vyšetrenie = od vyvolania po „Ukončený“. <b>Zabudnuté ukončenie</b> = pacient ostal neukončený a server ho po 2 h ukončil sám (sestre, ak ostal u nej alebo na ukončení; lekárovi, ak ho neposlal na ukončenie) – do časov sa nepočíta. Lekár sa berie z ambulancie, ktorú sestra mala v čase vyvolania nastavenú.
          ${r.doctorDataSince ? `Lekári sa ukladajú od ${esc(fmtDay(r.doctorDataSince))}; staršie vyvolania sú v riadku „Lekár nebol zadaný“.` : 'Pri vyvolaniach zatiaľ nebol zadaný lekár – nastavte ho v Zozname tlačidlom Lekár.'}</p>
      </section></div>`;
  }

  /** 2026-12-01 (Pali): koľko dní kto robil – lekári, sestry a ostatný personál (od 23. 11. 2026). */
  async function loadWorkDays(silent, live, key) {
    let r;
    try { r = await api(`/api/admin/work-days?from=${encodeURIComponent(S.statsFrom)}&to=${encodeURIComponent(S.statsTo)}`); }
    catch (e) { if (silent) return; handleError(e); const o = document.getElementById('stats-out'); if (o) o.innerHTML = `<div class="alert alert-danger"><div class="grow">⚠ ${esc(e.message)}</div></div>`; return; }
    const out = document.getElementById('stats-out');
    if (S.view !== 'stats' || !out || key !== `${S.statsFrom}|${S.statsTo}|${S.statsGroup || 'doctor'}`) return;
    const head = live ? `<p class="hint live-stamp" id="live-stamp">● Aktualizované ${esc(clock())} – obnovuje sa automaticky</p>${liveNow()}` : '';
    const range = r.from === r.to ? fmtDay(r.from) : `${fmtDay(r.from)} – ${fmtDay(r.to)}`;
    if (!r.people.length) { out.innerHTML = `<div class="stack">${head}<section class="card"><div class="empty">V období ${esc(range)} nikto nepracoval (nikto nebol zadaný ani prihlásený).</div></section></div>`; return; }
    const G = [['doctor', 'Lekári'], ['nurse', 'Sestry'], ['staff', 'Ostatný personál']];
    const rows = G.map(([k, l]) => {
      const xs = r.people.filter((p) => p.kind === k);
      if (!xs.length) return '';
      return `<tr class="grp-row"><th colspan="6">${l} <span class="hint">(${xs.length})</span></th></tr>` + xs.map((p) => `<tr><td class="doc">${esc(p.name)}</td>
        <td class="num"><b>${p.days}</b></td><td class="num">${p.patientDays}</td><td class="num">${p.assignedDays}</td><td class="num">${p.loginDays}</td>
        <td>${esc(p.rooms.join(', ') || '–')}<div class="hint">${p.firstDay === p.lastDay ? esc(fmtDay(p.firstDay)) : `${esc(fmtDay(p.firstDay))} – ${esc(fmtDay(p.lastDay))}`}</div></td></tr>`).join('');
    }).join('');
    out.innerHTML = `<div class="stack">${head}
      <section class="stats-kpis">
        <div class="stats-kpi"><b>${r.openDays}</b><span>dní, keď sa v ambulancii pracovalo (${esc(range)})</span></div>
        ${G.map(([k, l]) => { const xs = r.people.filter((p) => p.kind === k); return xs.length ? `<div class="stats-kpi"><b>${xs.reduce((a, p) => a + p.days, 0)}</b><span>odpracovaných dní spolu – ${l.toLowerCase()} (${xs.length})</span></div>` : ''; }).join('')}
      </section>
      <section class="card"><h2>Odpracované dni</h2><div class="stats-scroll"><table class="stats-table"><thead><tr>
        <th>Meno</th><th class="num">Odpracované dni</th><th class="num">Dni s pacientmi</th><th class="num">Zadaný(á) pri ambulancii</th><th class="num">Prihlásený(á)</th><th>Ambulancia · obdobie</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
        <p class="hint">Deň sa počíta, keď bol človek v ten deň zadaný pri ambulancii (lekár / sestra), prihlásil sa vlastným kontom v aplikácii Sestra, alebo bol pri vyvolaní pacienta.
          Dni s pacientmi = mal aspoň jedného vyvolaného pacienta. Prihlásenia sa zaznamenávajú od 1. 12. 2026, ostatné od ostrého štartu 23. 11. 2026.
          Spoločné kontá ambulancií a správca sa ako osoby nepočítajú; Prehľad v mobile sa nepočíta.</p></section></div>`;
  }

  // ---------- služby a návrhy agentov (2026-11-30, Pali) ----------
  const LEVEL = { navrh: ['Návrh', 'lvl-navrh', '✎'], pozor: ['Na pozornosť', 'lvl-pozor', '⚠'], info: ['Informácia', 'lvl-info', 'ℹ'], ok: ['V poriadku', 'lvl-ok', '✓'] };
  const STATUS = { novy: 'Čaká na rozhodnutie', pouzity: '✓ Použitý', odmietnuty: 'Odmietnutý' };
  async function renderAgents(reportId) {
    if (S.user.role !== 'admin') { $view.innerHTML = '<div class="center-msg">Služby a návrhy vidí len správca.</div>'; return; }
    if (!document.getElementById('agents-root')) $view.innerHTML = '<div class="center-msg" id="agents-root">Načítavajú sa služby a návrhy agentov…</div>';
    const today = (S.staff && S.staff.day) || isoDay(new Date());
    const d0 = new Date(today + 'T12:00:00'); d0.setDate(d0.getDate() - 59);
    const from = isoDay(d0) < '2026-11-23' ? '2026-11-23' : isoDay(d0);
    let a, services, stats, report, teams, bot, dz, ul;
    try {
      [a, services, stats, teams, bot, dz, ul] = await Promise.all([api('/api/admin/agents'), api('/api/admin/services').then((r) => r.services),
        api(`/api/admin/stats?from=${from}&to=${today}&groupBy=type`), api('/api/admin/agents/teams'), api('/api/admin/agents/teams-bot'), api('/api/admin/agents/dozor'),
        api('/api/admin/agents/ulohy').catch(() => ({ ulohy: [] }))]);
      report = reportId && reportId !== (a.latest && a.latest.id) ? (await api(`/api/admin/agents/reports/${reportId}`)).report : a.latest;
    } catch (e) { handleError(e); $view.innerHTML = `<div class="alert alert-danger"><div class="grow">${esc(e.message)}</div></div>`; return; }
    if (S.view !== 'agents') return;
    const real = new Map(stats.doctors.map((d) => [d.doctor, d]));
    const fl = report ? report.findings : [];
    const navrhy = fl.filter((f) => f.level === 'navrh');
    const ostatne = fl.filter((f) => f.level !== 'navrh');
    const pricinaDna = new Map((a.pricinyDni || []).map((p) => [p.day, p]));
    const causeForm = (day, guess, id) => `<form class="row day-cause" data-cause-day="${esc(day)}" style="gap:8px">
        <select class="dc-cause" aria-label="Príčina meškania ${esc(fmtDay(day))}">${Object.entries(a.priciny || {}).map(([k, v]) => `<option value="${k}" ${k === guess ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>
        <input type="text" class="dc-note" maxlength="200" placeholder="poznámka, napr. meškali vlaky (bez mien pacientov)" style="flex:1;min-width:200px" aria-label="Poznámka k príčine">
        <button class="btn btn-sm btn-primary" type="submit"${id ? ` id="${id}"` : ''}>Zapísať príčinu</button></form>`;
    const item = (f) => {
      const [lbl, cls, ico] = LEVEL[f.level] || LEVEL.info;
      const ag = (a.agents.find((x) => x.id === f.agent) || {}).name || '';
      const btns = f.action && f.action.type === 'pricina'
        ? (pricinaDna.has(f.action.day) ? `<span class="badge">Príčina zapísaná: ${esc(pricinaDna.get(f.action.day).label)}</span>` : causeForm(f.action.day, f.action.guess))
        : f.action && f.status === 'novy' && report.id === (a.latest && a.latest.id)
        ? `<div class="row" style="gap:8px"><button class="btn btn-sm btn-primary" type="button" data-finding="${f.id}" data-do="apply">Použiť – nastaviť ${f.action.to} min</button>
            <button class="btn btn-sm" type="button" data-finding="${f.id}" data-do="dismiss">Odmietnuť</button></div>`
        : f.status ? `<span class="badge">${esc(STATUS[f.status] || f.status)}</span>` : '';
      return `<div class="agent-item ${cls}"><div class="agent-ico" aria-hidden="true">${ico}</div><div class="grow">
        <div class="agent-title"><b>${esc(f.title)}</b> <span class="hint">· ${esc(lbl)} · ${esc(ag)}</span></div>
        <p>${esc(f.text)}</p>${btns}</div></div>`;
    };
    const trig = (t) => (t === 'auto' ? 'automaticky' : 'ručne');
    $view.innerHTML = `<div class="stack" id="agents-root">
      <section class="card stack"><div class="section-title"><h2>Návrhy hlavného agenta</h2><span class="hint">Vidí len správca</span></div>
        ${report ? `<p class="hint">Vyhodnotenie z ${esc(fmtDateTime(report.createdAt))} (${trig(report.trigger)}) · obdobie ${esc(fmtDay(report.from))} – ${esc(fmtDay(report.to))}
            ${a.latest && report.id !== a.latest.id ? ' · <b>staršie vyhodnotenie</b> <button class="btn btn-sm" type="button" data-report="">Zobraziť posledné</button>' : ''}</p>
          <p class="agent-summary">${esc(report.summary)}</p>`
          : '<div class="empty">Agenti ešte nič nevyhodnotili. Spustite prvé vyhodnotenie tlačidlom nižšie.</div>'}
        <div class="row" style="gap:12px"><button class="btn btn-primary" type="button" id="btn-agents-run">Vyhodnotiť teraz</button>
          <span class="hint">${esc(a.schedule)} Agenti návrh len pripravia – plánovaný čas služby sa zmení, až keď ho použijete.</span></div>
      </section>
      ${report ? `<section class="card stack"><h2>Návrhy na zmenu dĺžok služieb</h2>
        ${navrhy.length ? navrhy.map(item).join('') : `<div class="empty">Žiadny návrh na zmenu. ${report.summary.includes('skoro') ? `Návrh príde, keď bude mať služba aspoň ${a.minN} ukončených návštev so zadanou službou.` : 'Plánované časy zodpovedajú skutočnosti.'}</div>`}
      </section>
      <section class="card stack"><h2>Ďalšie zistenia agentov</h2>${ostatne.length ? ostatne.map(item).join('') : '<div class="empty">Bez ďalších zistení.</div>'}</section>` : ''}
      <section class="card stack" id="sec-dozor"><h2>Priebežný dozor prevádzky</h2>
        <p class="hint">Agent dozoru počas ordinačných hodín (${esc(dz.hours)}) každých 5 minút sleduje čakanie k sestre, rad u lekára, nečinné ambulancie,
          zabudnuté ukončenia a pripojenie TV a tabletu. Pri probléme hneď pošle do Teams upozornenie s odporúčaním – ten istý problém najviac raz za hodinu.
          Nič sám nemení.${dz.teams ? '' : ' <b>Teams nie je nastavené – upozornenia uvidíte len tu.</b>'}</p>
        <label class="row" style="gap:8px;align-items:center"><input type="checkbox" id="dozor-on" ${dz.enabled ? 'checked' : ''} style="width:20px;height:20px"> Dozor zapnutý</label>
        ${dz.today.length ? `<ul class="agent-list" id="dozor-list">${dz.today.map((u) => `<li><b>${esc(fmtTime(u.at))} ⚠ ${esc(u.title)}</b><div class="hint">${esc(u.text)}</div></li>`).join('')}</ul>`
          : '<div class="empty">Dnes zatiaľ bez upozornení.</div>'}
      </section>
      <section class="card stack" id="sec-days"><h2>Dni s meškaním – príčiny</h2>
        <p class="hint">Keď v niektorý deň výrazne meškáme, agent dní zistí, či pacienti prišli neskoro (vonkajšia príčina, napr. vlaky) alebo čakali až u nás.
          Príčinu zapíšte – deň s vonkajšou príčinou sa nepočíta do vyhodnotenia rozvrhu a agenti v Teams o ňom vedia. Zapísať sa dá aj hneď v ten deň.</p>
        <div class="row" style="gap:8px;align-items:center"><label for="dc-day">Deň</label><input type="date" id="dc-day" value="${esc(today)}" max="${esc(today)}" style="width:170px"></div>
        <div id="dc-new">${causeForm(today, 'vonkajsia', 'btn-day-cause')}</div>
        ${(a.pricinyDni || []).length ? `<div class="stats-scroll"><table class="stats-table" id="tbl-days"><thead><tr><th>Deň</th><th>Príčina</th><th>Poznámka</th><th></th></tr></thead><tbody>
          ${a.pricinyDni.map((p) => `<tr><td>${esc(fmtDay(p.day))}</td><td>${esc(p.label)}</td><td>${esc(p.note)}</td>
            <td class="actions"><button class="btn btn-sm" type="button" data-cause-del="${esc(p.day)}">Zmazať</button></td></tr>`).join('')}</tbody></table></div>`
          : '<div class="empty">Zatiaľ nie je zapísaná žiadna príčina.</div>'}
      </section>
      <section class="card stack" id="sec-services"><h2>Služby a plánované časy</h2>
        <p class="hint">Plánovaný čas = celý priechod pacienta: od vstupu k sestre, cez lekára a späť k sestre po „Ukončený“. Skutočnosť je medián za obdobie ${esc(fmtDay(from))} – ${esc(fmtDay(today))}
          (len pacienti so zadanou službou). Poisťovne sa nerozlišujú. Názov sa nedá meniť, lebo je uložený pri pacientoch – nepotrebnú službu skryte z ponuky.</p>
        <div class="stats-scroll"><table class="stats-table" id="tbl-services"><thead><tr><th>Služba</th><th class="num">Plánovaný čas (min)</th><th class="num">Skutočne (medián)</th>
          <th class="num">Návštev</th><th class="num">Poradie</th><th>V ponuke</th><th></th></tr></thead><tbody>
        ${services.map((sv) => { const d = real.get(sv.name); return `<tr data-service="${sv.id}" class="${sv.active ? '' : 'svc-off'}"><td class="doc">${esc(sv.name)}</td>
          <td class="num"><input type="number" class="sv-min" min="5" max="240" step="5" value="${sv.plannedMin ?? ''}" placeholder="–" style="width:90px" aria-label="Plánovaný čas – ${esc(sv.name)}"></td>
          <td class="num">${d && d.medianExam != null ? mins(d.medianExam) : '–'}</td><td class="num">${d ? d.examCount : 0}</td>
          <td class="num"><input type="number" class="sv-sort" min="0" max="999" value="${sv.sortOrder}" style="width:80px" aria-label="Poradie – ${esc(sv.name)}"></td>
          <td><input type="checkbox" class="sv-active" ${sv.active ? 'checked' : ''} style="width:20px;height:20px" aria-label="V ponuke – ${esc(sv.name)}"></td>
          <td class="actions"><button class="btn btn-sm btn-primary" type="button" data-service-save="${sv.id}">Uložiť</button></td></tr>`; }).join('')}
        </tbody></table></div>
        <form class="row" id="f-service"><input type="text" id="ns-name" placeholder="Nová služba, napr. Skleroterapia" maxlength="80" style="flex:1;min-width:260px">
          <input type="number" id="ns-min" min="5" max="240" step="5" placeholder="min" style="width:100px" aria-label="Plánovaný čas novej služby">
          <button class="btn btn-primary" type="submit">Pridať službu</button></form>
      </section>
      <section class="card stack" id="sec-teams"><h2>Microsoft Teams</h2>
        <p class="hint">Hlavný agent po týždennom vyhodnotení (piatok po 18:00) pošle zhrnutie a návrhy do kanála alebo chatu v Teams. Odchádzajú len súhrnné čísla
          (časy služieb, meškanie, návrhy) – nič o konkrétnych pacientoch. Adresu vytvoríte v Teams: v kanáli alebo chate ⋯ → <b>Workflows</b> →
          „Odoslať upozornenia do kanála/chatu, keď sa prijme požiadavka webhooku“ → skopírujte adresu a vložte ju sem.</p>
        ${teams.configured ? `<p><b>✓ Zapnuté</b> <span class="hint">(${esc(teams.host)})</span>${teams.lastAt ? ` · naposledy odoslané ${esc(fmtDateTime(teams.lastAt))}${teams.lastOk ? ' – v poriadku' : ''}` : ''}</p>` : '<p class="hint">Zatiaľ vypnuté – nič sa do Teams neposiela.</p>'}
        ${teams.lastError ? `<div class="alert alert-danger"><div class="grow">${esc(teams.lastError)}</div></div>` : ''}
        <form class="row" id="f-teams"><input type="url" id="teams-url" placeholder="${teams.configured ? 'nová adresa (ponechať prázdne = bez zmeny)' : 'https://…logic.azure.com/workflows/…'}" autocomplete="off" style="flex:1;min-width:280px">
          <button class="btn btn-primary" type="submit">Uložiť adresu</button>
          ${teams.configured ? '<button class="btn" type="button" id="btn-teams-test">Poslať skúšobnú správu</button><button class="btn btn-danger" type="button" id="btn-teams-off">Vypnúť</button>' : ''}</form>
      </section>
      <section class="card stack" id="sec-teams-bot"><h2>Otázky agentom v Teams</h2>
        <p class="hint">V kanáli napíšete <b>@Agenti</b> a otázku (napr. „Ktorá služba najviac prekračuje plán?“) a hlavný agent odpovie. Odpovedá jazykový model Claude
          (Anthropic) – dostane len súhrnné čísla o službách a posledné vyhodnotenie, nič o konkrétnych pacientoch. Rozhodnutia, ktoré mu napíšete, zrealizuje (pozri nižšie).
          Nastavenie: v Teams pri tíme ⋯ → Spravovať tím → Aplikácie → <b>Vytvoriť odchádzajúci webhook</b> (názov Agenti, adresa
          <code>https://vyvolavaci.adna.sk/api/teams/agenti</code>) – bezpečnostný token, ktorý Teams ukáže, vložte sem. Kľúč Anthropic vytvoríte na console.anthropic.com → API Keys.</p>
        <p>${bot.token ? '<b>✓ Token z Teams uložený</b>' : '<span class="hint">Token z Teams chýba</span>'} · ${bot.apiKey ? `<b>✓ Kľúč Anthropic uložený</b>${bot.apiKeyEnd ? ` <span class="hint">(…${esc(bot.apiKeyEnd)})</span>` : ''}` : '<span class="hint">Kľúč Anthropic chýba</span>'}
          ${bot.questions ? ` · otázok spolu: ${bot.questions}` : ''}${bot.lastAt ? ` · posledná odpoveď ${esc(fmtDateTime(bot.lastAt))}` : ''}</p>
        ${bot.lastError ? `<div class="alert alert-danger"><div class="grow">${esc(bot.lastError.replace(/^⚠\s*/, ''))}</div></div>` : ''}
        <form class="row" id="f-teams-bot"><input type="password" id="bot-token" placeholder="${bot.token ? 'nový token (prázdne = bez zmeny)' : 'bezpečnostný token z Teams'}" autocomplete="off" style="flex:1;min-width:220px">
          <input type="password" id="bot-key" placeholder="${bot.apiKey ? 'nový kľúč (prázdne = bez zmeny)' : 'kľúč Anthropic sk-ant-…'}" autocomplete="off" style="flex:1;min-width:220px">
          <button class="btn btn-primary" type="submit">Uložiť</button>
          ${bot.token || bot.apiKey ? '<button class="btn btn-danger" type="button" id="btn-bot-off">Vypnúť</button>' : ''}</form>
      </section>
      <section class="card stack" id="sec-ulohy"><h2>Rozhodnutia z Teams → úlohy</h2>
        <p class="hint">Keď v Teams napíšete <b>@Agenti</b> rozhodnutie alebo pokyn (napr. „Zmeň AVF na 40 minút“, „Rozhodli sme: v Sestre zvýrazniť pacienta, ktorý čaká nad 30 minút“
          alebo „áno“ na návrh agenta), agent ho zrealizuje: zmenu plánovaného času služby urobí hneď, ostatné zapíše ako úlohu. Do ~10 minút si ju
          vyzdvihne GitHub (<code>${esc(bot.githubRepo || '')}</code>, workflow Úloha z Teams) a založí z nej úlohu. Raz za hodinu ju naprogramuje Claude,
          po zelených testoch sa sama zlúči a nasadí a agent to ohlási v kanáli. Repozitár je verejný – do úlohy nejdú mená ani nič o pacientoch.</p>
        ${ul.ulohy.length ? `<div class="stats-scroll"><table class="stats-table"><thead><tr><th>Kedy</th><th>Rozhodnutie</th><th>Kto</th><th>Stav</th></tr></thead><tbody>
          ${ul.ulohy.map((u) => `<tr><td>${esc(fmtDateTime(u.kedy))}</td><td>${u.url ? `<a href="${esc(u.url)}" target="_blank" rel="noopener">#${u.issue}</a> ` : ''}${esc(u.nazov)}</td>
            <td>${esc(u.kto || '')}</td><td>${u.stav === 'nevyslo' ? '⚠ ' : u.stav === 'nasadena' ? '✓ ' : ''}${esc(u.stavText)}${u.poznamka ? `<div class="hint">${esc(u.poznamka)}</div>` : ''}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="hint">Zatiaľ žiadne rozhodnutia z Teams.</p>'}
      </section>
      <section class="card stack"><h2>Agenti</h2>
        <ul class="agent-list">${a.agents.map((x, i) => `<li><b>${esc(x.name)}</b>${i ? ' <span class="hint">· podlieha hlavnému agentovi</span>' : ' <span class="badge">hlavný</span>'}<div class="hint">${esc(x.role)}</div></li>`).join('')}</ul>
        ${a.history.length ? `<h3>História vyhodnotení</h3><div class="stats-scroll"><table class="stats-table"><thead><tr><th>Kedy</th><th>Spustenie</th><th>Obdobie</th><th class="num">Návrhy</th><th class="num">Čaká na rozhodnutie</th><th></th></tr></thead><tbody>
          ${a.history.map((r) => `<tr class="${report && r.id === report.id ? 'me-row' : ''}"><td>${esc(fmtDateTime(r.createdAt))}</td><td>${trig(r.trigger)}</td><td>${esc(fmtDay(r.from))} – ${esc(fmtDay(r.to))}</td>
            <td class="num">${r.proposals}</td><td class="num">${r.open}</td><td><button class="btn btn-sm" type="button" data-report="${r.id}">Zobraziť</button></td></tr>`).join('')}</tbody></table></div>` : ''}
      </section></div>`;
    document.getElementById('btn-agents-run').onclick = async () => {
      const r = await act(() => api('/api/admin/agents/run', { body: {} }), 'Agenti vyhodnotili služby.');
      if (r) renderAgents();
    };
    $view.querySelectorAll('[data-report]').forEach((b) => { b.onclick = () => renderAgents(b.dataset.report ? Number(b.dataset.report) : undefined); });
    $view.querySelectorAll('[data-finding]').forEach((b) => { b.onclick = async () => {
      const f = fl.find((x) => x.id === Number(b.dataset.finding));
      if (b.dataset.do === 'apply' && !(await confirmDialog('Použiť návrh?', `${f.service}: plánovaný čas ${f.action.from != null ? f.action.from + ' min → ' : ''}${f.action.to} min. Nezabudnite rovnako upraviť dĺžku služby aj v objednávacom systéme.`, 'Použiť'))) return;
      const r = await act(() => api(`/api/admin/agents/reports/${report.id}/findings/${f.id}`, { body: { action: b.dataset.do } }),
        b.dataset.do === 'apply' ? `${f.service}: plánovaný čas je ${f.action.to} min.` : 'Návrh odmietnutý.');
      if (r) renderAgents();
    }; });
    document.getElementById('dozor-on').onchange = async (e) => {
      const r = await act(() => api('/api/admin/agents/dozor', { method: 'PUT', body: { enabled: e.target.checked } }), e.target.checked ? 'Dozor prevádzky zapnutý.' : 'Dozor prevádzky vypnutý.');
      if (r) renderAgents(report && report.id);
    };
    $view.querySelectorAll('form.day-cause').forEach((fm) => { fm.onsubmit = async (e) => {
      e.preventDefault();
      const day = fm.closest('#dc-new') ? document.getElementById('dc-day').value : fm.dataset.causeDay;
      if (!day) { toast('⚠ Vyberte deň.', 'error'); return; }
      const r = await act(() => api(`/api/admin/agents/days/${day}`, { method: 'PUT', body: { cause: fm.querySelector('.dc-cause').value, note: fm.querySelector('.dc-note').value } }),
        `Príčina meškania ${fmtDay(day)} zapísaná.`);
      if (r) renderAgents(report && report.id);
    }; });
    $view.querySelectorAll('[data-cause-del]').forEach((b) => { b.onclick = async () => {
      const r = await act(() => api(`/api/admin/agents/days/${b.dataset.causeDel}`, { method: 'PUT', body: { cause: '' } }), 'Príčina zmazaná.');
      if (r) renderAgents(report && report.id);
    }; });
    $view.querySelectorAll('[data-service-save]').forEach((b) => { b.onclick = async () => {
      const tr = b.closest('tr');
      const v = tr.querySelector('.sv-min').value;
      const r = await act(() => api(`/api/admin/services/${b.dataset.serviceSave}`, { method: 'PUT', body: { plannedMin: v === '' ? null : Number(v),
        sortOrder: Number(tr.querySelector('.sv-sort').value), active: tr.querySelector('.sv-active').checked } }), 'Služba uložená.');
      if (r) renderAgents(report && report.id);
    }; });
    document.getElementById('f-teams').onsubmit = async (e) => {
      e.preventDefault();
      if (!val('teams-url')) { toast('Vložte adresu z Teams Workflows.', 'error'); return; }
      const r = await act(() => api('/api/admin/agents/teams', { method: 'PUT', body: { url: val('teams-url') } }), 'Adresa pre Teams uložená. Pošlite skúšobnú správu.');
      if (r) renderAgents(report && report.id);
    };
    const tt = document.getElementById('btn-teams-test');
    if (tt) tt.onclick = async () => {
      const r = await act(() => api('/api/admin/agents/teams/test', { body: {}, timeoutMs: 20000 }), 'Skúšobná správa odoslaná – pozrite sa do Teams.');
      renderAgents(report && report.id);
      return r;
    };
    const toff = document.getElementById('btn-teams-off');
    if (toff) toff.onclick = async () => {
      if (!(await confirmDialog('Vypnúť Teams?', 'Agenti prestanú posielať zhrnutia do Teams. Návrhy ostanú v Sestre.', 'Vypnúť', true))) return;
      const r = await act(() => api('/api/admin/agents/teams', { method: 'PUT', body: { url: '' } }), 'Teams vypnuté.');
      if (r) renderAgents(report && report.id);
    };
    document.getElementById('f-teams-bot').onsubmit = async (e) => {
      e.preventDefault();
      const b = {};
      if (val('bot-token')) b.token = val('bot-token');
      if (val('bot-key')) b.apiKey = val('bot-key');
      if (!Object.keys(b).length) { toast('Vložte token z Teams alebo kľúč Anthropic.', 'error'); return; }
      const r = await act(() => api('/api/admin/agents/teams-bot', { method: 'PUT', body: b }), 'Uložené. Vyskúšajte v Teams napísať @Agenti a otázku.');
      if (r) renderAgents(report && report.id);
    };
    const boff = document.getElementById('btn-bot-off');
    if (boff) boff.onclick = async () => {
      if (!(await confirmDialog('Vypnúť otázky v Teams?', 'Token aj kľúč Anthropic sa zo servera vymažú. Agenti prestanú odpovedať v Teams.', 'Vypnúť', true))) return;
      const r = await act(() => api('/api/admin/agents/teams-bot', { method: 'PUT', body: { token: '', apiKey: '' } }), 'Otázky v Teams vypnuté.');
      if (r) renderAgents(report && report.id);
    };
    document.getElementById('f-service').onsubmit = async (e) => {
      e.preventDefault();
      const v = val('ns-min');
      const r = await act(() => api('/api/admin/services', { body: { name: val('ns-name'), plannedMin: v === '' ? null : Number(v) } }), 'Služba pridaná.');
      if (r) renderAgents(report && report.id);
    };
  }

  // ---------- nastavenia ----------
  function refreshAdminBadges() {
    const el = document.getElementById('printer-last');
    if (el && S.staff && S.staff.printer.lastStatus) el.textContent = `Posledný stav: ${PRINT_TEXT[S.staff.printer.lastStatus] || S.staff.printer.lastStatus} – ${S.staff.printer.lastMessage || ''}`;
  }

  /** 2026-12-02: riadok výberu v kiosku (text + kam pacient pôjde). */
  function kioskRow(k, rooms) {
    const opts = [['tv:1', 'Spoločný rad Amb. 1 a 2 (TV 1)'], ['tv:2', 'Spoločný rad Amb. 3 a USG (TV 2)']]
      .concat(rooms.map((r) => ['room:' + r.id, r.name + (r.active ? '' : ' (vypnutá)')]));
    if (k.target && !opts.some(([v]) => v === k.target)) opts.push([k.target, k.target.startsWith('name:') ? `Ambulancia s názvom „${k.target.slice(5)}“` : k.target]);
    return `<tr data-kid="${esc(k.id || '')}"><td><input type="text" class="k-label" value="${esc(k.label || '')}" maxlength="60" style="width:100%"></td>
      <td><select class="k-target">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === (k.target || 'tv:1') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></td>
      <td><button class="btn btn-sm btn-danger" type="button" data-k-del title="Odstrániť možnosť">✕</button></td></tr>`;
  }
  async function renderAdmin() {
    if (S.user.role !== 'admin') { $view.innerHTML = '<div class="center-msg">Na nastavenia nemáte oprávnenie.</div>'; return; }
    $view.innerHTML = '<div class="center-msg">Načítavajú sa nastavenia…</div>';
    let s, rooms, users;
    try { [s, rooms, users] = await Promise.all([api('/api/admin/settings'), api('/api/admin/rooms').then((r) => r.rooms), api('/api/admin/users').then((r) => r.users)]); }
    catch (e) { handleError(e); return; }
    const p = s.printer;
    $view.innerHTML = `<div class="stack">
      <section class="card"><h2>Ambulancie a pracoviská</h2>
        <table id="tbl-rooms"><thead><tr><th>Názov (zobrazí sa na obrazovke)</th><th style="width:110px">Poradie</th><th style="width:150px">Smer šípky na TV</th><th style="width:150px">Obrazovka (TV)</th><th style="width:110px">Aktívna</th><th></th></tr></thead><tbody>
        ${rooms.map((r) => `<tr data-room="${r.id}"><td><input type="text" class="r-name" value="${esc(r.name)}" maxlength="60" style="width:100%"></td>
          <td><input type="number" class="r-sort" value="${r.sortOrder}" min="0" max="999" style="width:90px"></td>
          <td><select class="r-dir">${[['', 'bez šípky'], ['right', '→ vpravo'], ['left', '← vľavo'], ['straight', '↑ rovno']].map(([v, l]) => `<option value="${v}" ${r.direction === v ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
          <td><select class="r-screen">${[[1, 'TV 1 (Amb. 1, 2)'], [2, 'TV 2 (Amb. 3 USG, Amb. 4)']].map(([v, l]) => `<option value="${v}" ${(r.screen || 1) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
          <td><input type="checkbox" class="r-active" ${r.active ? 'checked' : ''} style="width:20px;height:20px"></td>
          <td class="actions"><button class="btn btn-sm btn-primary" data-room-save="${r.id}">Uložiť</button>
          <button class="btn btn-sm btn-danger" data-room-del="${r.id}">Odstrániť</button></td></tr>`).join('')}
        </tbody></table>
        <form class="row" id="f-room" style="margin-top:14px"><input type="text" id="new-room" placeholder="Nová ambulancia, napr. Ambulancia č. 3" maxlength="60" style="flex:1;min-width:240px">
          <button class="btn btn-primary" type="submit">Pridať</button></form>
        <div class="stack" style="margin-top:14px">
          <p class="hint"><b>Druhá čakáreň (TV 2):</b> Ambulancia č. 3 (USG) a Ambulancia č. 4 (výkony, prioritne hemoroidy) majú vlastnú obrazovku –
            na mini PC pri druhej TV sa otvára adresa <b>/obrazovka/?tv=2</b>. Ambulancie s „TV 1“ sa ukazujú len na doterajšej TV, s „TV 2“ len na druhej.
            Spoločný pacient (bez ambulancie) patrí k obrazovke ambulancie, z ktorej ho sestra pridala, alebo podľa výberu v kiosku.</p>
          <div class="row"><button class="btn" type="button" id="btn-second-room">Zapnúť druhú čakáreň (Amb. 3 USG a Amb. 4)…</button>
            <span class="hint">Z „USG pracovisko“ urobí „Ambulancia č. 3 (USG)“ a založí (alebo zapne) Ambulanciu č. 4 – obe na TV 2. Kým druhá TV nie je, vyvolanie sa nikde neukáže ani neozve.</span></div>
        </div>
      </section>

      <form class="card stack" id="f-kiosk"><h2>Kiosk – s čím pacient prichádza</h2>
        <p class="hint">Keď je výber zapnutý, pacient v kiosku (tablete) namiesto jedného tlačidla ťukne na to, s čím prichádza, a podľa toho ho systém zaradí:
          do spoločného radu Amb. 1 a 2 (TV 1), na konkrétnu ambulanciu (napr. USG → Ambulancia č. 3, hemoroidy → Ambulancia č. 4) alebo do spoločného radu TV 2.
          Ak cieľová ambulancia dnes neordinuje alebo v nej nie je zadaný lekár, pacient ide do spoločného radu Amb. 1 a 2. Výber vidí sestra pri čísle pacienta.</p>
        <label class="check"><input type="checkbox" id="k-on" ${s.kiosk && s.kiosk.reasonsEnabled ? 'checked' : ''}> Zapnúť výber v kiosku</label>
        <label class="check"><input type="checkbox" id="k-id" ${s.kiosk && s.kiosk.askId ? 'checked' : ''}> Pred vydaním lístka pýtať identifikátor – posledné 4 číslice rodného čísla</label>
        <p class="hint">Identifikátor sa uloží k číslu pacienta (vidí ho len personál, nie TV ani lístok) a po skončení dňa sa vymaže.</p>
        <table id="tbl-kiosk"><thead><tr><th>Text na tlačidle</th><th style="width:300px">Kam pacient pôjde</th><th style="width:60px"></th></tr></thead><tbody>
          ${((s.kiosk && s.kiosk.reasons) || []).map((k) => kioskRow(k, rooms)).join('')}
        </tbody></table>
        <div class="row"><button class="btn" type="button" id="k-add">+ Pridať možnosť</button>
          <button class="btn btn-primary" type="submit">Uložiť kiosk</button></div>
      </form>

      <section class="card stack" id="sec-users"><h2>Kontá personálu</h2>
        <p class="hint">Každá ambulancia má vlastné konto. Sestra po prihlásení vidí svojich pacientov a „Vyvolať ďalšieho“ volá len z nich.
          Obrazovka v čakárni je spoločná – zobrazí toho, koho ktorá sestra vyvolá ako prvá.</p>
        <p class="hint"><b>Typ konta:</b> Sestra – konto ambulancie – pridáva a vyvoláva pacientov, sestru treba vybrať tlačidlom „Zadať sestru“.
          Sestra – osobné konto – to isté, ale pacienti a štatistiky sa viažu na túto sestru a vidí „Môj prehľad“.
          Lekár – vyvoláva a vybavuje pacientov, nepridáva ich, vidí „Môj prehľad“ (svoje čísla a anonymné porovnanie s ostatnými lekármi).
          Keď sa lekári (sestry) počas dňa v ambulancii vystriedajú, každý má vlastné štatistiky – podľa toho, kto je prihlásený.
          Správca – navyše Nastavenia a Štatistiky všetkých lekárov.</p>
        <table id="tbl-users"><thead><tr><th>Konto</th><th>Typ</th><th>Meno (lekár / sestra)</th><th>Pracovisko</th><th>Aktívne</th><th>Nové heslo</th><th></th></tr></thead><tbody>
        ${users.map((u) => `<tr data-user="${u.id}"><td><b>${esc(u.username)}</b></td>
          <td>${kindSelect('u-kind', kindOf(u))}</td>
          <td>${docSelect('u-doc', u.doctorName, s.doctorList)}${docSelect('u-nurse', u.nurseName, s.nurseList, null, 'nurse')}</td>
          <td><select class="u-room"><option value="">všetky</option>${rooms.map((r) => `<option value="${r.id}" ${r.id === u.roomId ? 'selected' : ''}>${esc(r.name)}${r.active ? '' : ' (len tržba)'}</option>`).join('')}</select></td>
          <td><input type="checkbox" class="u-active" ${u.active ? 'checked' : ''} style="width:20px;height:20px"></td>
          <td><input type="password" class="u-pw" placeholder="${u.noPassword ? 'nastaviť heslo' : 'ponechať'}" autocomplete="new-password" style="width:150px">${u.noPassword ? '<div class="hint" style="margin:4px 0 0"><b>⚠ Bez hesla</b> – prihlásenie nejde, kým ho nenastavíte.</div>' : ''}</td>
          <td class="actions"><button class="btn btn-sm btn-primary" data-user-save="${u.id}">Uložiť</button></td></tr>`).join('')}
        </tbody></table>
        <form class="row" id="f-user">
          <input type="text" id="nu-name" placeholder="meno konta, napr. ambulancia1" title="Malé písmená bez diakritiky a medzier" maxlength="30" autocapitalize="none" style="min-width:220px">
          <select id="nu-room">${rooms.map((r) => `<option value="${r.id}">${esc(r.name)}${r.active ? '' : ' (len tržba)'}</option>`).join('')}<option value="">všetky pracoviská</option></select>
          <input type="password" id="nu-pw" placeholder="heslo (aspoň 10 znakov)" autocomplete="new-password">
          ${kindSelect('', 'staff', 'nu-kind')}
          ${docSelect('', null, s.doctorList, 'nu-doc')}
          ${docSelect('', null, s.nurseList, 'nu-nurse', 'nurse')}
          <button class="btn btn-primary" type="submit">Pridať konto</button></form>
        <div class="row"><button class="btn" type="button" id="btn-bulk-users">Založiť kontá pre ambulancie, lekárov a sestry…</button>
          <span class="hint">Vytvorí chýbajúce kontá (ambulancia1, ambulancia2 … a lekárov aj sestry podľa priezviska) s náhodnými heslami, ktoré uvidíte len vy.</span></div>
      </section>

      <form class="card stack" id="f-general"><h2>Všeobecné</h2>
        <div class="form-grid">
          <div class="field"><label for="s-name">Názov zariadenia</label><input type="text" id="s-name" value="${esc(s.clinicName)}" maxlength="60"></div>
          <div class="field"><label for="s-prefix">Predpona čísla</label><input type="text" id="s-prefix" value="${esc(s.ticketPrefix)}" maxlength="2"></div>
          <div class="field"><label for="s-secs">Čas zobrazenia čísla na tablete (s)</label><input type="number" id="s-secs" value="${s.ticketDisplaySeconds}" min="5" max="120"></div>
          <div class="field"><label for="s-recent">Počet naposledy vyvolaných na obrazovke</label><input type="number" id="s-recent" value="${s.recentCount}" min="0" max="10"></div>
        </div>
        <div class="field"><label for="s-instr">Pokyn pre pacienta (tablet a lístok)</label><input type="text" id="s-instr" value="${esc(s.ticketInstruction)}" maxlength="120"></div>
        <label class="check"><input type="checkbox" id="s-sound" ${s.soundEnabled ? 'checked' : ''}> Zvukový signál na obrazovke v čakárni</label>
        <div class="field vol-field"><label for="s-vol">Hlasitosť vyvolania na TV: <b id="s-vol-val">${s.soundVolume ?? 150} %</b></label>
          <div class="vol-row"><span aria-hidden="true">🔈</span><input type="range" id="s-vol" min="10" max="200" step="10" value="${s.soundVolume ?? 150}"><span aria-hidden="true">🔊</span>
            <button class="btn btn-sm" type="button" id="s-vol-test">Vyskúšať na TV</button></div>
          <span class="hint">100 % = pôvodná hlasitosť. Zvukový signál sa dá zosilniť až na 200 %, hlas hlásenia najviac na 100 % (viac nedovolí prehliadač) –
            ak je hlas stále tichý, zvýšte hlasitosť na televízore. „Vyskúšať na TV“ zahrá signál a hlásenie s hodnotou z posuvníka.</span></div>
        <div><button class="btn btn-primary" type="submit">Uložiť nastavenia</button></div>
      </form>

      <form class="card stack" id="f-tv"><h2>Obrazovka v čakárni (TV program a správy)</h2>
        <div class="form-grid">
          <div class="field"><label for="tv-queue">Počet čísel „Na rade“</label><input type="number" id="tv-queue" value="${s.queueCount}" min="0" max="15"></div>
          <div class="field"><label for="tv-tol">Tolerancia „načas“ (± min)</label><input type="number" id="tv-tol" value="${s.onTimeMinutes}" min="0" max="30"></div>
        </div>
        <div class="field"><label for="tv-src">Adresa TV prehrávača vo vloženom okne (nepovinné)</label><input type="text" id="tv-src" value="${esc(s.tvSource)}" placeholder="prázdne = TV zónu vyplní samostatné okno prehrávača alebo HDMI vstup">
          <span class="hint">Väčšina TV prehrávačov vloženie do cudzej stránky nepovoľuje – pozri návod k obrazovke.</span></div>
        <div class="field"><label for="tv-doctors">Lekári na výber (jeden na riadok) – sestra vyberie, kto dnes ordinuje</label>
          <textarea id="tv-doctors" rows="5">${esc((s.doctorList || []).join('\n'))}</textarea></div>
        <div class="field"><label for="tv-nurses">Sestry na výber (jedna na riadok) – fotka sa hľadá podľa priezviska v assets/doctors, inak ilustrácia „Sestra“</label>
          <textarea id="tv-nurses" rows="4">${esc((s.nurseList || []).join('\n'))}</textarea></div>
        <h3>Hlavička a informácie pre pacientov</h3>
        <div class="form-grid">
          <div class="field"><label for="sc-title">Nadpis</label><input type="text" id="sc-title" maxlength="60" value="${esc(s.screen.title)}"></div>
          <div class="field"><label for="sc-addr">Adresa</label><input type="text" id="sc-addr" maxlength="80" value="${esc(s.screen.address)}"></div>
          <div class="field"><label for="sc-phone">Telefón (červená pilulka)</label><input type="text" id="sc-phone" maxlength="60" value="${esc(s.screen.phone)}"></div>
          <div class="field"><label for="sc-tvlabel">Názov TV v lište</label><input type="text" id="sc-tvlabel" maxlength="40" value="${esc(s.screen.tvLabel)}"></div>
        </div>
        <div class="field"><label for="sc-info">Informácie pre pacientov (jedna na riadok, najviac 6; <code>**slovo**</code> = tučné)</label>
          <textarea id="sc-info" rows="5">${esc((s.screen.info || []).join('\n'))}</textarea></div>
        <div class="form-grid">
          <div class="field"><label for="sc-theme">Sezónna téma</label><select id="sc-theme">
            ${[['auto', 'Automaticky (Vianoce 1. – 31. 12.)'], ['default', 'Vždy základná'], ['christmas', 'Vianoce teraz']].map(([v, t]) => `<option value="${v}" ${s.screen.theme === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
          <div class="field"><label for="sc-city">Počasie – mesto</label><input type="text" id="sc-city" maxlength="40" value="${esc(s.screen.weather.city)}"></div>
          <div class="field"><label for="sc-lat">Zem. šírka</label><input type="number" step="0.01" id="sc-lat" value="${s.screen.weather.lat}"></div>
          <div class="field"><label for="sc-lon">Zem. dĺžka</label><input type="number" step="0.01" id="sc-lon" value="${s.screen.weather.lon}"></div>
        </div>
        <label class="check"><input type="checkbox" id="sc-weather" ${s.screen.weather.enabled ? 'checked' : ''}> Zobrazovať počasie v hlavičke (Open-Meteo)</label>
        <h3>Hlasové hlásenie</h3>
        <label class="check"><input type="checkbox" id="vo-on" ${s.voice.enabled ? 'checked' : ''}> Po zvukovom signáli hlásiť číslo alebo písmeno (napr. „Číslo dvadsaťpäť, prosím, môžete vstúpiť do ambulancie číslo jeden“)</label>
        <label class="check"><input type="checkbox" id="vo-room" ${s.voice.room ? 'checked' : ''}> Hlásiť aj ambulanciu</label>
        <div class="field"><label for="vo-style">Znenie hlásenia</label><select id="vo-style">
          ${[['nahodne', 'Náhodne striedať 12 viet (odporúčané)'], ['kratke', '„Číslo dvadsaťpäť, ambulancia číslo jeden.“'], ['prosimdo', '„…, prosím do ambulancie číslo jeden.“'], ['nechsapacido', '„…, nech sa páči do ambulancie číslo jeden.“'], ['prosim', '„…, prosím, môžete vstúpiť do ambulancie číslo jeden.“'], ['nechsapaci', '„…, nech sa páči, vstúpte do ambulancie číslo jeden.“'], ['pokracujte', '„…, prosím, pokračujte do ambulancie číslo jeden.“'], ['prid', '„…, prosím, príďte do ambulancie číslo jeden.“'], ['cakame', '„…, čakáme na vás v ambulancii číslo jeden.“'], ['narade', '„…, ste na rade. Prosím, vstúpte do ambulancie číslo jeden.“'], ['ocakava', '„…, ste na rade. Ambulancia číslo jeden vás očakáva.“'], ['dakujeme', '„…, ďakujeme za trpezlivosť, nech sa páči do ambulancie číslo jeden.“'], ['dobryden', '„…, dobrý deň, prosím, môžete vstúpiť do ambulancie číslo jeden.“']].map(([v, t]) => `<option value="${v}" ${(s.voice.style || 'nahodne') === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="field" style="max-width:320px"><label for="vo-rate">Rýchlosť reči</label><select id="vo-rate">
          ${[[0.8, 'pomalšie'], [0.9, 'pokojne (odporúčané)'], [1, 'normálne'], [1.1, 'rýchlejšie']].map(([v, t]) => `<option value="${v}" ${Number(s.voice.rate) === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
          <span class="hint">Hlas poskytuje prehliadač na obrazovke (Microsoft Edge: Viktória/Lukáš). Ak chýba, TV ukáže štítok „Chýba slovenský hlas“.</span></div>
        <h3>Lišta správ</h3>
        <label class="check"><input type="checkbox" id="tv-news" ${s.news.enabled ? 'checked' : ''}> Zobrazovať informačnú lištu so správami</label>
        <div class="field"><label for="tv-feeds">Zdroje správ (RSS) – jeden na riadok v tvare <code>Názov | štítok | adresa</code> (štítok napr. Slovensko, Svet, Košice, Zdravie)</label>
          <textarea id="tv-feeds" rows="8" style="font-family:monospace">${esc(s.news.feeds.map((f) => [f.name, f.tag || '', f.url].join(' | ')).join('\n'))}</textarea></div>
        <div class="field"><label for="tv-excl">Nezobrazovať titulky obsahujúce (oddelené čiarkou)</label><input type="text" id="tv-excl" value="${esc((s.news.exclude || []).join(', '))}"></div>
        <div class="row"><button class="btn btn-primary" type="submit">Uložiť obrazovku</button>
          <button class="btn" type="button" id="tv-news-check">Overiť zdroje správ</button></div>
        <div class="hint" id="tv-news-last"></div>
      </form>

      <form class="card stack" id="f-printer"><h2>Tlačiareň lístkov (sieťová ESC/POS)</h2>
        <p class="hint">Server posiela lístok priamo na sieťovú termálnu tlačiareň s podporou ESC/POS (TCP, zvyčajne port 9100). Tlačiareň musí mať pevnú IP adresu.</p>
        <label class="check"><input type="checkbox" id="p-enabled" ${p.enabled ? 'checked' : ''}> Tlačiť lístky</label>
        <div class="form-grid">
          <div class="field"><label for="p-host">IP adresa tlačiarne</label><input type="text" id="p-host" value="${esc(p.host)}" placeholder="192.168.1.50"></div>
          <div class="field"><label for="p-port">Port</label><input type="number" id="p-port" value="${p.port}" min="1" max="65535"></div>
          <div class="field"><label for="p-enc">Znaky</label><select id="p-enc">
            <option value="ascii" ${p.encoding === 'ascii' ? 'selected' : ''}>Bez diakritiky (funguje na každej tlačiarni)</option>
            <option value="cp852" ${p.encoding === 'cp852' ? 'selected' : ''}>S diakritikou – CP852 (podľa modelu)</option></select></div>
          <div class="field"><label for="p-cp">Číslo kódovej stránky CP852</label><input type="number" id="p-cp" value="${p.codePage}" min="0" max="255"><span class="hint">Epson: 18. Pozrite manuál tlačiarne.</span></div>
        </div>
        <div class="field"><label for="p-footer">Pätička lístka (nepovinné)</label><input type="text" id="p-footer" value="${esc(p.footer)}" maxlength="120"></div>
        <label class="check"><input type="checkbox" id="p-cut" ${p.cut ? 'checked' : ''}> Orezať papier po tlači</label>
        <label class="check"><input type="checkbox" id="p-status" ${p.statusCheck ? 'checked' : ''}> Zisťovať stav tlačiarne (papier, kryt) – DLE EOT</label>
        <div class="row"><button class="btn btn-primary" type="submit">Uložiť tlačiareň</button>
          <button class="btn" type="button" id="p-check">Overiť tlačiareň</button>
          <button class="btn" type="button" id="p-test">Skúšobná tlač</button></div>
        <div class="hint" id="printer-last"></div>
      </form>

      <form class="card stack" id="f-pw"><h2>Zmena hesla personálu</h2>
        <div class="form-grid">
          <div class="field"><label for="pw-cur">Súčasné heslo</label><input type="password" id="pw-cur" autocomplete="current-password"></div>
          <div class="field"><label for="pw-new">Nové heslo (aspoň 10 znakov)</label><input type="password" id="pw-new" autocomplete="new-password"></div>
          <div class="field"><label for="pw-new2">Zopakujte nové heslo</label><input type="password" id="pw-new2" autocomplete="new-password"></div>
        </div>
        <p class="hint">Po zmene hesla sa odhlásia všetky ostatné počítače.</p>
        <div><button class="btn btn-primary" type="submit">Zmeniť heslo</button></div>
      </form>

      <section class="card stack"><h2>Ukončenie dňa a údaje</h2>
        <p>Ukončenie dňa označí všetky dnešné čakajúce a vyvolané čísla ako <b>Neprítomný</b> a vyčistí obrazovku v čakárni.
          Číslovanie pokračuje – už vydané čísla sa dnes nezopakujú. Nový deň (od polnoci) začína automaticky od A001.</p>
        <p class="hint">Bežné „Ukončiť deň“ (tablet prestane vydávať čísla, TV ukáže oznam) je tlačidlo 🏁 v Zozname.</p>
        <div class="row"><button class="btn btn-danger" id="btn-close-day">Uzavrieť dnešné neukončené čísla…</button></div>
        <p>Vymazanie údajov je nevratné. Zvoľte rozsah: história (všetky dni okrem dneška) alebo všetky čísla vrátane dneška.</p>
        <div class="row"><button class="btn btn-danger" id="btn-purge">Vymazať údaje…</button></div>
      </section>
    </div>`;
    refreshAdminBadges();

    const saveSettings = async (patch, msg) => {
      try { await api('/api/admin/settings', { method: 'PUT', body: patch }); toast(msg, 'ok'); }
      catch (e) { handleError(e); }
    };
    document.getElementById('f-general').onsubmit = (e) => {
      e.preventDefault();
      saveSettings({
        clinicName: val('s-name'), ticketPrefix: val('s-prefix'), ticketDisplaySeconds: Number(val('s-secs')),
        recentCount: Number(val('s-recent')), ticketInstruction: val('s-instr'), soundEnabled: chk('s-sound'), soundVolume: Number(val('s-vol')),
      }, 'Nastavenia boli uložené.');
    };
    const vol = document.getElementById('s-vol');
    vol.oninput = () => { document.getElementById('s-vol-val').textContent = vol.value + ' %'; };
    document.getElementById('s-vol-test').onclick = async () => {
      try {
        const r = await api('/api/admin/sound-test', { body: { volume: Number(vol.value) } });
        toast(r.screens ? `Skúšobné vyvolanie zahrané na TV (${vol.value} %). Hodnotu uložte tlačidlom „Uložiť nastavenia“.` : '⚠ Obrazovka v čakárni nie je pripojená – skúšku nebolo kam poslať.', r.screens ? 'ok' : 'error');
      } catch (e) { handleError(e); }
    };
    const printerPatch = () => ({ printer: {
      enabled: chk('p-enabled'), host: val('p-host'), port: Number(val('p-port')), encoding: val('p-enc'),
      codePage: Number(val('p-cp')), footer: val('p-footer'), cut: chk('p-cut'), statusCheck: chk('p-status') } });
    document.getElementById('f-printer').onsubmit = (e) => { e.preventDefault(); saveSettings(printerPatch(), 'Nastavenia tlačiarne boli uložené.'); };
    const printerTest = async (print) => {
      try {
        await api('/api/admin/settings', { method: 'PUT', body: printerPatch() });
        const r = await api('/api/admin/printer/test', { body: { print }, timeoutMs: 20000 });
        toast(r.message, r.status === 'ok' ? 'ok' : r.status === 'failed' ? 'error' : '');
        document.getElementById('printer-last').textContent = `Výsledok: ${PRINT_TEXT[r.status] || r.status} – ${r.message}`;
      } catch (e) { handleError(e); }
    };
    document.getElementById('f-tv').onsubmit = (e) => {
      e.preventDefault();
      const feeds = val('tv-feeds').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
        const p = l.split('|').map((x) => x.trim());
        if (p.length >= 3) return { name: p[0], tag: p[1], url: p.slice(2).join('|') };
        return p.length === 2 ? { name: p[0], url: p[1] } : { name: l, url: l };
      });
      saveSettings({ doctorList: val('tv-doctors').split('\n').map((l) => l.trim()).filter(Boolean), nurseList: val('tv-nurses').split('\n').map((l) => l.trim()).filter(Boolean), queueCount: Number(val('tv-queue')), onTimeMinutes: Number(val('tv-tol')), tvSource: val('tv-src'),
        voice: { enabled: chk('vo-on'), room: chk('vo-room'), rate: Number(val('vo-rate')), style: val('vo-style') },
        screen: { title: val('sc-title'), address: val('sc-addr'), phone: val('sc-phone'), tvLabel: val('sc-tvlabel'), theme: val('sc-theme'),
          info: val('sc-info').split('\n').map((l) => l.trim()).filter(Boolean),
          weather: { enabled: chk('sc-weather'), city: val('sc-city'), lat: Number(val('sc-lat')), lon: Number(val('sc-lon')) } },
        news: { enabled: chk('tv-news'), feeds, exclude: val('tv-excl').split(',').map((w) => w.trim()).filter(Boolean) } }, 'Nastavenia obrazovky boli uložené.');
    };
    document.getElementById('tv-news-check').onclick = async () => {
      const out = document.getElementById('tv-news-last');
      out.textContent = 'Overujem zdroje…';
      try {
        const r = await api('/api/admin/news/refresh', { body: {}, timeoutMs: 30000 });
        out.innerHTML = `Na lište: ${r.items} titulkov. ` + r.feeds.map((f) => f.ok ? `✓ ${esc(f.name)} (${f.items})` : `⚠ ${esc(f.name)}: ${esc(f.error || 'nedostupný')}`).join(' · ');
      } catch (e2) { out.textContent = ''; handleError(e2); }
    };
    document.getElementById('p-check').onclick = () => printerTest(false);
    document.getElementById('p-test').onclick = () => printerTest(true);

    const nuName = document.getElementById('nu-name');
    nuName.oninput = () => { const c = cleanUsername(nuName.value); if (c !== nuName.value) nuName.value = c; };
    document.getElementById('f-user').onsubmit = async (e) => {
      e.preventDefault();
      if (val('nu-name').length < 3) { toast('Meno konta musí mať aspoň 3 znaky (napr. ambulancia1).', 'error'); nuName.focus(); return; }
      if (document.getElementById('nu-pw').value.length < 10) { toast('Heslo musí mať aspoň 10 znakov.', 'error'); document.getElementById('nu-pw').focus(); return; }
      try {
        await api('/api/admin/users', { body: { username: val('nu-name'), password: val('nu-pw'), roomId: val('nu-room') ? Number(val('nu-room')) : null, role: val('nu-kind') === 'admin' ? 'admin' : 'staff',
          doctorName: val('nu-kind') === 'doctor' ? val('nu-doc') : null, nurseName: val('nu-kind') === 'nurse' ? val('nu-nurse') : null } });
        toast('Konto bolo vytvorené.', 'ok'); renderAdmin();
      } catch (e2) { handleError(e2); }
    };
    document.getElementById('btn-bulk-users').onclick = () => bulkUsers(users, rooms.filter((r) => r.active), s.doctorList || [], s.nurseList || []);
    $view.querySelectorAll('[data-user-save]').forEach((b) => { b.onclick = async () => {
      const tr = b.closest('tr');
      const body = { roomId: tr.querySelector('.u-room').value ? Number(tr.querySelector('.u-room').value) : null,
        role: tr.querySelector('.u-kind').value === 'admin' ? 'admin' : 'staff', active: tr.querySelector('.u-active').checked,
        doctorName: tr.querySelector('.u-kind').value === 'doctor' ? tr.querySelector('.u-doc').value : null,
        nurseName: tr.querySelector('.u-kind').value === 'nurse' ? tr.querySelector('.u-nurse').value : null };
      const pw = tr.querySelector('.u-pw').value; if (pw) body.password = pw;
      try { await api('/api/admin/users/' + b.dataset.userSave, { method: 'PUT', body }); toast('Konto bolo uložené.', 'ok'); renderAdmin(); } catch (e2) { handleError(e2); }
    }; });
    // výber lekára má zmysel len pri type „Lekár“
    const syncDoc = (kindEl, docEl, nurseEl) => { const f = () => { docEl.hidden = kindEl.value !== 'doctor'; nurseEl.hidden = kindEl.value !== 'nurse'; }; kindEl.onchange = f; f(); };
    $view.querySelectorAll('#tbl-users tr[data-user]').forEach((tr) => syncDoc(tr.querySelector('.u-kind'), tr.querySelector('.u-doc'), tr.querySelector('.u-nurse')));
    syncDoc(document.getElementById('nu-kind'), document.getElementById('nu-doc'), document.getElementById('nu-nurse'));
    document.getElementById('f-room').onsubmit = async (e) => {
      e.preventDefault();
      const name = val('new-room');
      if (!name) return;
      try { await api('/api/admin/rooms', { body: { name } }); toast('Ambulancia bola pridaná.', 'ok'); renderAdmin(); } catch (e2) { handleError(e2); }
    };
    $view.querySelectorAll('[data-room-save]').forEach((b) => { b.onclick = async () => {
      const tr = b.closest('tr');
      try {
        await api('/api/admin/rooms/' + b.dataset.roomSave, { method: 'PUT', body: {
          name: tr.querySelector('.r-name').value, sortOrder: Number(tr.querySelector('.r-sort').value), active: tr.querySelector('.r-active').checked,
          direction: tr.querySelector('.r-dir').value, screen: Number(tr.querySelector('.r-screen').value) } });
        toast('Ambulancia bola uložená.', 'ok');
      } catch (e) { handleError(e); }
    }; });
    document.getElementById('btn-second-room').onclick = async () => {
      const ok = await confirmDialog('Zapnúť druhú čakáreň?', 'Ambulancia č. 3 (USG) a Ambulancia č. 4 sa zapnú a budú sa zobrazovať na druhej TV (adresa /obrazovka/?tv=2). '
        + 'Na doterajšej TV ostanú len Ambulancie č. 1 a 2. Dá sa to vrátiť v tabuľke vyššie (Obrazovka / Aktívna).', 'Zapnúť');
      if (!ok) return;
      try { const r = await api('/api/admin/rooms/second-screen', { body: {} }); toast(`Zapnuté: ${r.rooms.map((x) => x.name).join(', ')} – TV 2.`, 'ok'); renderAdmin(); } catch (e) { handleError(e); }
    };
    const kTbody = document.querySelector('#tbl-kiosk tbody');
    const kBind = () => kTbody.querySelectorAll('[data-k-del]').forEach((b) => { b.onclick = () => b.closest('tr').remove(); });
    kBind();
    document.getElementById('k-add').onclick = () => { kTbody.insertAdjacentHTML('beforeend', kioskRow({ id: '', label: '', target: 'tv:1' }, rooms)); kBind(); };
    document.getElementById('f-kiosk').onsubmit = async (e) => {
      e.preventDefault();
      const reasons = [...kTbody.querySelectorAll('tr')].map((tr) => ({ id: tr.dataset.kid || undefined, label: tr.querySelector('.k-label').value.trim(), target: tr.querySelector('.k-target').value }))
        .filter((r) => r.label);
      try { await api('/api/admin/settings', { method: 'PUT', body: { kiosk: { reasonsEnabled: document.getElementById('k-on').checked, askId: document.getElementById('k-id').checked, reasons } } }); toast('Kiosk bol uložený.', 'ok'); renderAdmin(); }
      catch (e2) { handleError(e2); }
    };
    $view.querySelectorAll('[data-room-del]').forEach((b) => { b.onclick = async () => {
      const name = b.closest('tr').querySelector('.r-name').value;
      const ok = await confirmDialog('Odstrániť ambulanciu?', `Ambulancia „${name}“ sa odstráni. Ak je použitá v histórii, iba sa deaktivuje.`, 'Odstrániť', true);
      if (!ok) return;
      try {
        const r = await api('/api/admin/rooms/' + b.dataset.roomDel, { method: 'DELETE' });
        toast(r.deactivated ? 'Ambulancia je v histórii – bola deaktivovaná.' : 'Ambulancia bola odstránená.', 'ok');
        renderAdmin();
      } catch (e) { handleError(e); }
    }; });

    document.getElementById('f-pw').onsubmit = async (e) => {
      e.preventDefault();
      if (val('pw-new') !== val('pw-new2')) { toast('Nové heslá sa nezhodujú.', 'error'); return; }
      try {
        await api('/api/admin/password', { body: { currentPassword: val('pw-cur'), newPassword: val('pw-new') } });
        toast('Heslo bolo zmenené.', 'ok');
        ['pw-cur', 'pw-new', 'pw-new2'].forEach((i) => { document.getElementById(i).value = ''; });
      } catch (e2) { handleError(e2); }
    };

    document.getElementById('btn-close-day').onclick = () => modal({
      title: 'Uzavrieť dnešné neukončené čísla?', okText: 'Uzavrieť', okClass: 'btn-danger solid',
      body: `<p>Všetky dnešné čakajúce a vyvolané čísla (${S.staff ? S.staff.counts.waiting + S.staff.counts.called : '?'}) budú označené ako Neprítomný a obrazovka v čakárni sa vyčistí.</p>
        <div class="field"><label for="m-confirm">Pre potvrdenie napíšte UKONČIŤ</label><input type="text" id="m-confirm" autocomplete="off"></div>`,
      onOk: async (root) => {
        const r = await api('/api/admin/close-day', { body: { confirm: root.querySelector('#m-confirm').value.trim().toUpperCase() } });
        toast(`Deň bol ukončený (${r.closed} čísel označených ako Neprítomný).`, 'ok');
      },
    });
    document.getElementById('btn-purge').onclick = () => modal({
      title: 'Vymazať údaje?', okText: 'Natrvalo vymazať', okClass: 'btn-danger solid',
      body: `<div class="field"><label for="m-scope">Rozsah</label><select id="m-scope">
          <option value="history">História – všetky dni okrem dneška</option><option value="all">Všetko – vrátane dnešného zoznamu</option></select></div>
        <div class="field" style="margin-top:12px"><label for="m-pw">Heslo personálu</label><input type="password" id="m-pw" autocomplete="current-password"></div>
        <div class="field" style="margin-top:12px"><label for="m-confirm">Pre potvrdenie napíšte VYMAZAŤ</label><input type="text" id="m-confirm" autocomplete="off"></div>
        <p class="hint">Vymazanie je nevratné.</p>`,
      onOk: async (root) => {
        const r = await api('/api/admin/purge', { body: { scope: root.querySelector('#m-scope').value, password: root.querySelector('#m-pw').value,
          confirm: root.querySelector('#m-confirm').value.trim().toUpperCase() } });
        toast(`Vymazaných čísel: ${r.deleted}.`, 'ok');
      },
    });
  }
  const val = (id) => document.getElementById(id).value.trim();
  const chk = (id) => document.getElementById(id).checked;

  boot();
})();
