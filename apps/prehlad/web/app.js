// AdNa – Prehľad: živý stav ambulancie na diaľku (mobil, Android appka „AdNa Prehľad“). Len na čítanie –
// nič nevyvoláva ani nemení. 2026-11-27 (Pali): „chcem mať prehľad o aktuálnom stave ambulancie, aj keď nie som tam“.
// Ochrana údajov: zobrazujú sa len poradové čísla, typ návštevy a časy – identifikátor pacienta (meno/poznámka sestry)
// sa na diaľku nezobrazuje a v telefóne sa nič neukladá (service worker drží len súbory aplikácie).
(function () {
  'use strict';
  const { api, connect, fmtTime, fmtDay, esc } = window.AdNa;
  const $ = (s, r = document) => r.querySelector(s);
  const S = { user: null, staff: null, conn: null, today: null, todayErr: null, week: null, lastAt: 0, statsTimer: null,
    // obdobie tabuľky lekárov (správca): dnes / tyzden / mesiac / rok / vlastne – pamätá sa v telefóne
    period: (() => { try { return JSON.parse(localStorage.getItem('adna-prehlad-obdobie')) || { p: 'dnes' }; } catch { return { p: 'dnes' }; } })(), weekErr: null, docToday: null,
    // obdobie štatistík tržieb (správca) – pamätá sa v telefóne
    finPeriod: (() => { try { return JSON.parse(localStorage.getItem('adna-prehlad-trzby')) || { p: 'mesiac' }; } catch { return { p: 'mesiac' }; } })(), fin: null, finErr: null, finToday: null, finDaysOpen: null };
  const view = $('#view');

  const fmtMin = (m) => (m == null ? '–' : m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`);
  const minsSince = (iso) => (iso ? Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000)) : null);
  const isoDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava' }).format(d);
  const err = (m) => `<p class="err" role="alert">⚠ ${esc(m)}</p>`;

  // ---------- prihlásenie ----------
  async function start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    try { S.user = (await api('/api/auth/me')).user; }
    catch (e) { if (e.status === 401) return showLogin(); return showFatal(e.message); }
    showApp();
  }
  function showFatal(msg) {
    $('#topbar').hidden = true;
    view.innerHTML = `<section class="card login">${err(msg)}<button class="btn btn-primary" id="retry">Skúsiť znova</button></section>`;
    $('#retry').onclick = start;
  }
  function showLogin(msg) {
    if (S.conn) { S.conn.stop(); S.conn = null; }
    clearInterval(S.statsTimer);
    S.user = null; S.staff = null; S.today = null; S.todayErr = null; S.week = null; S.weekErr = null; S.docToday = null; S.nurseWeek = null; S.work = null; S.workErr = null; S.fin = null; S.finErr = null; S.finToday = null;   // po odhlásení nič z predchádzajúceho konta
    $('#topbar').hidden = true;
    view.innerHTML = `<section class="card login">
      <img class="login-logo" src="adna-logo.png" alt="AdNa s.r.o.">
      <h1>Prehľad ambulancie</h1>
      <p class="hint">Prihláste sa rovnakým kontom ako v aplikácii Sestra.</p>
      ${msg ? err(msg) : ''}
      <form id="login-form" autocomplete="on">
        <label>Meno konta<input id="un" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
        <label>Heslo<span class="pw-row"><input id="pw" name="password" type="password" autocomplete="current-password" required>
          <button type="button" class="btn btn-sm" id="pw-toggle" aria-label="Zobraziť heslo">Zobraziť</button></span></label>
        <div id="login-err"></div>
        <button class="btn btn-primary btn-block" id="btn-login">Prihlásiť sa</button>
      </form></section>`;
    $('#pw-toggle').onclick = () => { const p = $('#pw'); const show = p.type === 'password'; p.type = show ? 'text' : 'password'; $('#pw-toggle').textContent = show ? 'Skryť' : 'Zobraziť'; };
    $('#login-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const b = $('#btn-login'); b.disabled = true; $('#login-err').innerHTML = '';
      try {
        S.user = (await api('/api/auth/login', { body: { username: $('#un').value.trim(), password: $('#pw').value, deviceLabel: 'Prehľad (mobil)' } })).user;
        showApp();
      } catch (e) { $('#login-err').innerHTML = err(e.message); b.disabled = false; }
    };
    $('#un').focus();
  }
  $('#btn-logout').onclick = async () => { try { await api('/api/auth/logout', { body: {} }); } catch {} showLogin(); };

  // ---------- živé údaje ----------
  function showApp() {
    $('#topbar').hidden = false;
    $('#brand-sub').textContent = S.user.doctorName || S.user.nurseName || S.user.username;
    view.innerHTML = '<div class="center-msg">Načítava sa…</div>';
    S.conn = connect('staff', {
      onMessage: (m) => { if (m.type === 'staff.state') { S.staff = m.state; S.lastAt = Date.now(); render(); statsSoon(); } },
      onStatus: (s) => {
        const c = $('#conn');
        c.className = 'conn conn-' + s;
        c.textContent = s === 'online' ? 'Živé údaje' : s === 'connecting' ? 'Pripája sa…' : '⚠ Bez spojenia';
        if (s === 'offline' && S.staff) render();
      },
      onUnauthorized: () => showLogin('Prihlásenie vypršalo. Prihláste sa znova.'),
    });
    loadStats();
    clearInterval(S.statsTimer);
    S.statsTimer = setInterval(() => { if (!document.hidden) { loadStats(); render(); } }, 60000);
  }
  let statsT = null;
  function statsSoon() { clearTimeout(statsT); statsT = setTimeout(loadStats, 1500); }
  // 2026-12-01: starší (pomalší) dopyt nesmie prepísať novší – inak po prepnutí obdobia ostalo „Načítavam…“ alebo staré obdobie
  let statsSeq = 0;
  async function loadStats() {
    if (!S.user) return;
    const seq = ++statsSeq;
    // dnešné štatistiky – sestra a správca (lekárske konto ich nemá, vidí len živý stav)
    if (!S.user.doctorName) {
      try { S.today = await api('/api/staff/today-stats'); S.todayErr = null; } catch (e) { if (e.status === 401) return showLogin('Prihlásenie vypršalo. Prihláste sa znova.'); S.todayErr = e.status === 403 ? null : e.message; }
    }
    if (S.user.role === 'admin') {
      const td = isoDay(new Date());
      const { from, to } = periodRange();
      const fr = finRange();
      let docToday = null, nurseWeek = null, week = null, weekErr = null, work = null, workErr = null, finToday = null, fin = null, finErr = null;
      [docToday, nurseWeek, week, work, finToday, fin] = await Promise.all([
        api(`/api/admin/stats?from=${td}&to=${td}&groupBy=doctor`).catch(() => null),
        api(`/api/admin/stats?from=${from}&to=${to}&groupBy=nurse`).catch(() => null),
        api(`/api/admin/stats?from=${from}&to=${to}&groupBy=doctor`).catch((e) => { weekErr = e.message; return null; }),
        api(`/api/admin/work-days?from=${from}&to=${to}`).catch((e) => { workErr = e.message; return null; }),
        api(`/api/admin/revenues?from=${td}&to=${td}`).catch(() => null),
        api(`/api/admin/revenues?from=${fr.from}&to=${fr.to}`).catch((e) => { finErr = e.message; return null; })]);
      if (seq !== statsSeq) return;   // medzitým sa prepnulo obdobie – výsledok patrí novšiemu dopytu
      Object.assign(S, { docToday, nurseWeek, week, weekErr, work, workErr, finToday, fin, finErr });
    }
    if (seq !== statsSeq) return;
    render();
  }

  // ---------- vykreslenie ----------
  function render() {
    const st = S.staff;
    if (!st || !S.user) return;
    if (document.activeElement && document.activeElement.matches && document.activeElement.matches('#view input[type=date]')) return;
    const y = window.scrollY;
    const ts = st.tickets || [];
    const w = ts.filter((t) => t.status === 'waiting'), c = ts.filter((t) => t.status === 'called');
    const wn = w.filter((t) => (t.stage || 'nurse') === 'nurse'), wd = w.filter((t) => t.stage === 'doctor');
    const oldest = (list, f) => { const xs = list.map(f).filter(Boolean).sort(); return xs.length ? minsSince(xs[0]) : null; };
    const offline = $('#conn').classList.contains('conn-offline');
    const kpi = (n, label, sub, cls = '') => `<div class="kpi ${cls}"><b>${n}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ''}</div>`;
    view.innerHTML = `
      ${offline ? `<div class="banner warn" role="alert">⚠ Spojenie so serverom je prerušené – údaje nižšie môžu byť staré (naposledy ${fmtTime(new Date(S.lastAt).toISOString())}). Obnovuje sa automaticky.</div>` : ''}
      <section class="card head-card">
        <div><h1>${esc(fmtDay(st.day))}</h1><p class="hint">Aktualizované ${fmtTime(st.serverTime)} · obnovuje sa samo</p></div>
        ${st.dayEnd ? `<span class="pill pill-dark">Deň ukončený o ${fmtTime(st.dayEnd.at)}</span>` : ''}
        ${S.user.role === 'admin' ? '<a class="btn btn-sm" href="#financie">💶 Tržby</a>' : ''}
      </section>
      ${(st.autoDone || []).map((a) => `<div class="banner warn" role="alert">⚠ Pacient č. <b>${esc(a.code)}</b>${a.room ? ` (${esc(a.room)})` : ''} bol o ${fmtTime(a.at)} ukončený automaticky – ${esc(a.note || 'zabudnuté ukončenie')}${a.who ? `: <b>${esc(a.who)}</b>` : ''} (od ${fmtTime(a.since)}).</div>`).join('')}
      ${st.announcement ? `<div class="banner info">Oznam na TV: ${esc(st.announcement.text || '')}</div>` : ''}
      <section class="card"><h2>Práve teraz</h2><div class="kpis">
        ${kpi(wn.length, 'čaká na sestru', wn.length ? 'najdlhšie ' + fmtMin(oldest(wn, (t) => t.createdAt)) : '')}
        ${kpi(c.filter((t) => t.stage !== 'doctor' && t.stage !== 'final').length, 'u sestry')}
        ${kpi(wd.length, 'čaká na lekára', wd.length ? 'najdlhšie ' + fmtMin(oldest(wd, (t) => t.toDoctorAt)) : '')}
        ${kpi(c.filter((t) => t.stage === 'doctor').length, 'u lekára')}
        ${kpi(c.filter((t) => t.stage === 'final').length, 'na ukončení')}
        ${kpi(st.counts.done || 0, 'ukončených dnes', '', 'kpi-ok')}
        ${st.counts.absent ? kpi(st.counts.absent, 'neprišli / odišli') : ''}
      </div></section>
      ${renderOnline(st)}
      ${renderRooms(st, w, c)}
      ${renderWaiting(st, w)}
      ${renderFinance(st)}
      ${renderToday()}
      ${renderWeek()}
      ${renderWork()}
      ${S.user.role === 'admin' ? '<p class="foot"><a class="btn" href="/sestra/">Otvoriť plnú aplikáciu Sestra (história, štatistiky za obdobie)</a></p>' : ''}
      <p class="foot hint">Prehľad je len na čítanie. Identifikátory pacientov sa tu nezobrazujú.</p>`;
    window.scrollTo(0, y);
  }

  const pac = (n) => (n === 1 ? 'pacienta' : 'pacientov');

  // ---------- 2026-12-02 (Pali): Tržby – „doplň mi tam aj štatistiky tržieb“: dnešný stav pokladní + štatistiky za obdobie
  // (spolu, karta / hotovosť / QR, priemer na deň, graf, po pokladniach, mesiacoch, týždňoch a dňoch so smenami). Len správca. ----------
  const eur = (x) => (x == null ? '–' : Number(x).toLocaleString('sk-SK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €');
  const PAY = [['card', '💳 Karta', '#1A1A1A'], ['cash', '💶 Hotovosť', '#BC1A21'], ['qr', '📱 QR kód', '#9a9a9a'], ['invoice', '🧾 Faktúra', '#e8939c']];
  const FIN_PERIODS = [['dnes', 'Dnes'], ['tyzden', 'Týždeň'], ['mesiac', 'Mesiac'], ['minuly', 'Minulý mesiac'], ['d30', '30 dní'], ['rok', 'Rok'], ['vlastne', 'Od – do']];
  const MES = ['január', 'február', 'marec', 'apríl', 'máj', 'jún', 'júl', 'august', 'september', 'október', 'november', 'december'];
  function finRange() {
    const today = isoDay(new Date()), P = S.finPeriod || { p: 'mesiac' };
    const d = new Date(today + 'T12:00:00Z'), iso = (x) => x.toISOString().slice(0, 10);
    let from = today, to = today;
    if (P.p === 'tyzden') { d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); from = iso(d); }
    else if (P.p === 'mesiac') from = today.slice(0, 8) + '01';
    else if (P.p === 'minuly') { d.setUTCDate(0); to = iso(d); from = to.slice(0, 8) + '01'; }
    else if (P.p === 'd30') { d.setUTCDate(d.getUTCDate() - 29); from = iso(d); }
    else if (P.p === 'rok') from = today.slice(0, 5) + '01-01';
    else if (P.p === 'vlastne') { from = P.from || today; to = P.to || today; if (to > today) to = today; if (from > to) from = to; }
    return { from, to };
  }
  function setFinPeriod(p) {
    S.finPeriod = p;
    try { localStorage.setItem('adna-prehlad-trzby', JSON.stringify(p)); } catch {}
    S.fin = null; render(); loadStats();
  }
  view.addEventListener('click', (e) => {
    const b = e.target.closest('[data-fper]');
    if (!b) return;
    const p = b.dataset.fper;
    if (p === 'vlastne') { const r = finRange(); setFinPeriod({ p, from: S.finPeriod.from || r.from, to: S.finPeriod.to || r.to }); }
    else setFinPeriod({ p });
  });
  view.addEventListener('change', (e) => {
    if (!e.target.matches('input[data-fod], input[data-fdo]')) return;
    const from = view.querySelector('input[data-fod]').value, to = view.querySelector('input[data-fdo]').value;
    if (from && to) { e.target.blur(); setFinPeriod({ p: 'vlastne', from: from <= to ? from : to, to: from <= to ? to : from }); }
  });
  // rozbalené „Po dňoch“ sa pamätá aj pri živom prekresľovaní
  view.addEventListener('click', (e) => { const sm = e.target.closest('details[data-fin-days] > summary'); if (sm) S.finDaysOpen = !sm.parentElement.open; });

  /** Stĺpcový graf (SVG) – každý stĺpec rozdelený na kartu / hotovosť / QR; na mobile sa dá posúvať do strany. */
  function finChart(items, labelFn) {
    if (!items.length) return '';
    const max = Math.max(...items.map((x) => x.total), 1);
    const step = 40, W = Math.max(300, items.length * step), H = 200, top = 18, base = H - 28, bw = Math.min(26, step * 0.68);
    const st = W / items.length;
    const bars = items.map((x, i) => {
      let y = base; const cx = i * st + st / 2;
      const segs = PAY.map(([k, l, c]) => { const h = (x[k] / max) * (base - top); y -= h; return h > 0 ? `<rect x="${(cx - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw}" height="${h.toFixed(1)}" fill="${c}"><title>${esc(labelFn(x))} · ${l}: ${eur(x[k])}</title></rect>` : ''; }).join('');
      const lbl = items.length <= 14 || i % Math.ceil(items.length / 14) === 0;
      const v = x.total ? (x.total >= 10000 ? (x.total / 1000).toLocaleString('sk-SK', { maximumFractionDigits: 1 }) + ' k' : Math.round(x.total).toLocaleString('sk-SK')) : '';
      return `${segs}${items.length <= 16 ? `<text x="${cx}" y="${(y - 5).toFixed(1)}" text-anchor="middle" class="fin-val">${v}</text>` : ''}
        ${lbl ? `<text x="${cx}" y="${H - 9}" text-anchor="middle" class="fin-lbl">${esc(labelFn(x, true))}</text>` : ''}`;
    }).join('');
    return `<div class="fin-chart" role="img" aria-label="Graf tržieb"><svg viewBox="0 0 ${W} ${H}" style="min-width:${W}px">
      <line x1="0" x2="${W}" y1="${base}" y2="${base}" stroke="#d9cfcf"/>${bars}</svg></div>
      <div class="fin-legend">${PAY.map(([, l, c]) => `<span><i style="background:${c}"></i>${l}</span>`).join('')}</div>`;
  }
  const payLine = (x) => `💳 ${eur(x.card)} · 💶 ${eur(x.cash)} · 📱 ${eur(x.qr)}${x.invoice ? ` · 🧾 ${eur(x.invoice)}` : ''}`;

  function renderFinance(st) {
    if (!S.user || S.user.role !== 'admin') return '';
    const P = S.finPeriod || { p: 'mesiac' }, { from, to } = finRange(), today = isoDay(new Date());
    // dnes – stav pokladní (ktorá už urobila uzávierku, ktorá ešte pracuje)
    let todayBox = '';
    if (S.finToday) {
      const t = S.finToday, rooms = t.days.length ? t.days[0].rooms : [];
      const ended = st.revenueDone || {}, intake = st.intakeEnded || {};
      const active = (st.rooms || []).filter((r) => ended[r.id] || rooms.some((y) => y.roomId === r.id) || (r.active !== false && !(st.roomsClosed || []).includes(r.id) && ((st.doctors || {})[r.id] || intake[r.id])));
      const rows = active.map((r) => { const x = rooms.find((y) => y.roomId === r.id);
        const sh = x && x.shifts && x.shifts.length > 1 ? `<div class="hint">${x.shifts.map((y) => `${y.shiftNo}. smena ${eur(y.total)}${y.closedBy ? ` (${esc(y.closedBy)})` : ''}`).join(' · ')}</div>` : '';
        return `<tr><td><b>${esc(r.name)}</b>${x ? `<div class="hint fin-pay">${payLine(x)}</div>` : ''}${x && x.closedBy ? `<div class="hint">uzávierka: ${esc(x.closedBy)}${x.dayClosed === false ? ' · uzavretá len smena, deň ešte beží' : ''}</div>` : ''}${sh}</td>
          <td class="num">${x ? `<b>${eur(x.total)}</b>` : intake[r.id] ? '<span class="hint">prijímanie ukončené</span>' : '<span class="hint">ešte pracuje</span>'}</td></tr>`; }).join('');
      todayBox = `<div class="fin-today">
        <div class="fin-today-head"><h3>Dnes</h3><b>${eur(t.total.total)}</b><span class="hint">${rooms.length} z ${Math.max(active.length, rooms.length)} pokladní uzavretých</span></div>
        ${rows ? `<div class="scroll"><table class="tbl"><tbody>${rows}</tbody></table></div>` : '<p class="hint">Dnes zatiaľ žiadna pokladňa neordinuje.</p>'}</div>`;
    }
    const chips = FIN_PERIODS.map(([k, l]) => `<button type="button" class="chip${P.p === k ? ' chip-on' : ''}" data-fper="${k}" aria-pressed="${P.p === k}">${l}</button>`).join('');
    const custom = P.p === 'vlastne' ? `<div class="range"><label>Od <input type="date" data-fod max="${today}" value="${esc(from)}"></label>
      <label>Do <input type="date" data-fdo max="${today}" value="${esc(to)}"></label></div>` : '';
    const r = S.fin && S.fin.from === from && S.fin.to === to ? S.fin : null;
    let body;
    if (S.finErr) body = err('Tržby sa nepodarilo načítať: ' + S.finErr);
    else if (!r) body = '<p class="hint">Načítavam…</p>';
    else {
      const t = r.total, share = (k) => (t.total ? Math.round((t[k] / t.total) * 100) + ' %' : '–');
      const span = (Date.parse(r.to) - Date.parse(r.from)) / 86400000;
      const dayLbl = (x, short) => { const [, m, d] = x.day.split('-'); return short ? `${+d}.${+m}.` : fmtDay(x.day); };
      const monLbl = (x, short) => short ? `${MES[Number(x.key.slice(5, 7)) - 1].slice(0, 3)} ${x.key.slice(2, 4)}` : `${MES[Number(x.key.slice(5, 7)) - 1]} ${x.key.slice(0, 4)}`;
      const weekLbl = (x) => { const a = new Date(x.key + 'T12:00:00Z'), b = new Date(a.getTime() + 6 * 86400000); return `${a.getUTCDate()}. ${a.getUTCMonth() + 1}. – ${b.getUTCDate()}. ${b.getUTCMonth() + 1}.`; };
      const chart = span > 62 ? finChart(r.months, monLbl) : finChart([...r.days].reverse(), dayLbl);
      const sumRows = (list, lbl) => list.map((x) => `<tr><td>${esc(lbl(x))}<div class="hint fin-pay">${payLine(x)}</div></td><td class="num"><b>${eur(x.total)}</b></td></tr>`).join('');
      const missing = r.missing.filter((m) => !m.today);
      const dayRows = r.days.map((d) => `<tr class="fin-day"><td><b>${esc(fmtDay(d.day))}</b></td><td class="num"><b>${eur(d.total)}</b></td></tr>
        ${d.rooms.map((x) => `<tr class="fin-room"><td>${esc(x.roomName)}<div class="hint fin-pay">${payLine(x)}</div><div class="hint">uzávierka: ${esc(x.closedBy || '–')}${x.doctor ? ` · ${esc(x.doctor)}` : ''}${x.dayClosed === false ? ' · <b>uzavretá len smena, deň ešte beží</b>' : ''}${x.note ? ` · ${esc(x.note)}` : ''}</div>
          ${x.shifts && x.shifts.length > 1 ? `<div class="hint">${x.shifts.map((y) => `${y.shiftNo}. smena: <b>${eur(y.total)}</b>${y.invoice ? ` (faktúra ${eur(y.invoice)})` : ''}${y.closedBy ? ` – ${esc(y.closedBy)}` : ''}`).join('<br>')}</div>` : ''}</td>
          <td class="num">${eur(x.total)}</td></tr>`).join('')}`).join('');
      body = `<p class="hint">${from === to ? esc(fmtDay(from)) : `${esc(fmtDay(from))} – ${esc(fmtDay(to))}`}</p>
        ${missing.length ? `<div class="banner warn" role="alert">⚠ Chýba zápis tržby: ${missing.map((m) => `${esc(fmtDay(m.day))} – ${esc(m.roomName)}`).join(' · ')}</div>` : ''}
        <div class="kpis fin-kpis">
          <div class="kpi fin-main"><b>${eur(t.total)}</b><span>spolu všetky pokladne</span><small>${r.daysWithRevenue} ${r.daysWithRevenue === 1 ? 'deň' : r.daysWithRevenue >= 2 && r.daysWithRevenue <= 4 ? 'dni' : 'dní'} s tržbou</small></div>
          <div class="kpi kpi-soft"><b>${eur(r.avgPerDay)}</b><span>priemer na deň</span></div>
          ${PAY.map(([k, l]) => `<div class="kpi kpi-soft"><b>${eur(t[k])}</b><span>${l}</span><small>${share(k)}</small></div>`).join('')}
        </div>
        ${t.total ? `<div class="fin-split" aria-label="Podiel spôsobov platby">${PAY.map(([k, l, c]) => t[k] ? `<i style="width:${(t[k] / t.total) * 100}%;background:${c}" title="${l}: ${eur(t[k])}"></i>` : '').join('')}</div>` : ''}
        ${chart || '<p class="hint">V tomto období nie je zapísaná žiadna tržba.</p>'}
        ${r.rooms.length ? `<h3 class="fin-h">Po pokladniach</h3><div class="scroll"><table class="tbl"><tbody>${sumRows(r.rooms, (x) => x.roomName)}
          <tr class="fin-sum"><td><b>Spolu</b></td><td class="num"><b>${eur(t.total)}</b></td></tr></tbody></table></div>` : ''}
        ${r.months.length > 1 ? `<h3 class="fin-h">Po mesiacoch</h3><div class="scroll"><table class="tbl"><tbody>${sumRows([...r.months].reverse(), monLbl)}</tbody></table></div>` : ''}
        ${r.weeks.length > 1 ? `<h3 class="fin-h">Po týždňoch</h3><div class="scroll"><table class="tbl"><tbody>${sumRows([...r.weeks].reverse(), weekLbl)}</tbody></table></div>` : ''}
        ${r.days.length ? `<details class="fin-days" data-fin-days ${S.finDaysOpen ?? r.days.length <= 7 ? 'open' : ''}><summary>Po dňoch – kto robil uzávierku, smeny (${r.days.length})</summary>
          <div class="scroll"><table class="tbl"><tbody>${dayRows}</tbody></table></div></details>` : ''}`;
    }
    return `<section class="card" id="financie"><h2>💶 Tržby</h2>${todayBox}
      <h3 class="fin-h">Štatistiky tržieb</h3>
      <div class="chips" role="group" aria-label="Obdobie tržieb">${chips}</div>${custom}${body}
      <p class="hint">Tržbu zapisuje sestra pri „Striedanie smien“ / „Ukončiť deň“. Opraviť alebo doplniť ju vie správca v Sestre → Tržby.</p></section>`;
  }

  // ---------- 2026-12-01 (Pali): kto je práve prihlásený na ambulancii (sestry aj lekári) ----------
  const KIND = { doctor: 'lekár', nurse: 'sestra', staff: 'personál', room: 'počítač ambulancie', admin: 'správca' };
  // prihlásený vlastným kontom, alebo pracuje na počítači, ktorý má vybranú jeho ambulanciu (iné konto, napr. admin / sestra2)
  const presence = (st, kind, name, roomId) => {
    const on = st.online || [];
    if (on.some((o) => o.kind === kind && o.name === name)) return { on: true, text: 'prihlásený(á) vlastným kontom' };
    const pc = on.find((o) => o.roomId === roomId && !(o.kind === kind && o.name === name));
    return pc ? { on: true, text: `pracuje v Sestre (konto ${pc.name})` } : { on: false, text: 'v Sestre nikto neprihlásený' };
  };
  const onDot = (st, kind, name, roomId) => { const p = presence(st, kind, name, roomId);
    return p.on ? ` <span class="on-dot" title="${esc(p.text)}">● prihlásený</span>` : ' <span class="off-dot">neprihlásený</span>'; };
  function renderOnline(st) {
    const on = st.online || [];
    const rooms = (st.rooms || []).filter((r) => r.active && !(st.roomsClosed || []).includes(r.id));
    const person = (o) => `<li><span class="on-mark" aria-hidden="true">●</span> <b>${esc(o.kind === 'room' ? 'Konto ' + o.name : o.kind === 'admin' ? 'Správca (' + o.name + ')' : o.name)}</b>
      <span class="hint">${esc(KIND[o.kind] || '')}${/mobil/i.test(o.device) ? ' · v mobile' : ''} · od ${fmtTime(o.since)}</span></li>`;
    const assigned = new Set(rooms.flatMap((r) => [st.doctors?.[r.id], st.nurses?.[r.id]]).filter(Boolean));
    const staffOf = (r) => [['doctor', 'lekár', st.doctors?.[r.id]], ['nurse', 'sestra', st.nurses?.[r.id]]].filter((x) => x[2]).map(([k, l, n]) => {
      const p = presence(st, k, n, r.id);
      return `<li><span class="${p.on ? 'on-mark' : 'off-dot'}" aria-hidden="true">${p.on ? '●' : '○'}</span> <b>${esc(n)}</b> <span class="hint">${l} · ${esc(p.text)}</span></li>`;
    }).join('');
    // 2026-12-04 (Pali): „pracuje len Brejdová“ – ukazujú sa len ľudia; spoločné kontá počítačov (sestra1, sestra2, admin) nie sú osoby.
    // Počítač sa spomenie len pri ambulancii, kde nie je zadaný nikto („prihlásený počítač, lekár a sestra nezadaní“).
    const isPc = (o) => o.kind === 'room' || o.kind === 'admin';
    const groups = rooms.map((r) => ({ name: r.name, room: r, pcs: on.filter((o) => o.roomId === r.id && isPc(o)),
      list: on.filter((o) => o.roomId === r.id && !isPc(o) && !((o.kind === 'doctor' || o.kind === 'nurse') && assigned.has(o.name))) }));
    const rest = on.filter((o) => !isPc(o) && !rooms.some((r) => r.id === o.roomId));
    if (rest.length) groups.push({ name: 'Bez ambulancie', list: rest });
    // počet ľudí, ktorí práve pracujú: zadaní lekári/sestry s ● + iné osobné kontá prihlásené mimo zadania
    const people = rooms.reduce((n, r) => n + [['doctor', st.doctors?.[r.id]], ['nurse', st.nurses?.[r.id]]].filter(([k, x]) => x && presence(st, k, x, r.id).on).length, 0)
      + on.filter((o) => ['doctor', 'nurse', 'staff'].includes(o.kind) && !assigned.has(o.name)).length;
    return `<section class="card" id="prihlaseni"><h2>Kto je prihlásený <span class="count">${people}</span></h2>
      <p class="hint">● = pracuje v aplikácii Sestra práve teraz – vlastným kontom, alebo na počítači, ktorý má vybranú túto ambulanciu. Prehľad v mobile sa nepočíta.</p>
      <div class="online">${groups.map((g) => { const sv = g.room ? staffOf(g.room) : '';
        return `<div class="online-room"><h3>${esc(g.name)}</h3>
        ${sv || g.list.length ? `<ul>${sv}${g.list.map(person).join('')}</ul>`
          : g.pcs && g.pcs.length ? `<p class="hint">Lekár a sestra nie sú zadaní – v Sestre je prihlásený počítač (konto ${esc(g.pcs.map((o) => o.name).join(', '))}).</p>`
          : '<p class="hint">Nikto nie je prihlásený.</p>'}</div>`; }).join('')}</div></section>`;
  }
  function renderRooms(st, w, c) {
    const rooms = (st.rooms || []).filter((r) => r.active);
    if (!rooms.length) return '';
    const closed = st.roomsClosed || [];
    const rid = (t) => t.roomId ?? t.homeRoomId;
    const now = Date.now();
    const late = (t) => { if (!t.plannedAt) return null; return Math.round((now - Math.max(new Date(t.plannedAt).getTime(), new Date(t.createdAt).getTime() || 0)) / 60000); };
    const card = (r) => {
      const W = w.filter((t) => rid(t) === r.id || (rid(t) == null && rooms.length === 1));
      const C = c.filter((t) => t.roomId === r.id);
      const atNurse = C.filter((t) => t.stage !== 'doctor' && t.stage !== 'final'), atDoc = C.filter((t) => t.stage === 'doctor'), atFinal = C.filter((t) => t.stage === 'final');
      const wn = W.filter((t) => (t.stage || 'nurse') === 'nurse'), wd = W.filter((t) => t.stage === 'doctor');
      const ls = [...W, ...atNurse].map(late).filter((x) => x != null);
      const mx = ls.length ? Math.max(...ls) : null;
      const isClosed = closed.includes(r.id);
      const badge = isClosed ? '<span class="pill pill-grey">Dnes neordinuje</span>'
        : atDoc.length ? '<span class="pill pill-red">Pacient u lekára</span>'
        : atNurse.length || atFinal.length ? '<span class="pill pill-blush">Pacient u sestry</span>' : '<span class="pill pill-ok">Voľná</span>';
      const who = (list, label) => list.map((t) => `<li>Pacient č. <b class="code">${esc(t.code)}</b> – ${label} <span class="hint">od ${fmtTime(t.calledAt)} (${fmtMin(minsSince(t.calledAt))})</span></li>`).join('');
      const people = [st.doctors?.[r.id] && `Lekár: <b>${esc(st.doctors[r.id])}</b>${onDot(st, 'doctor', st.doctors[r.id], r.id)}`, st.nurses?.[r.id] && `Sestra: <b>${esc(st.nurses[r.id])}</b>${onDot(st, 'nurse', st.nurses[r.id], r.id)}`].filter(Boolean).join(' · ');
      // koľko pacientov dnes lekár tejto ambulancie vyšetril (správca: podľa lekára, inak podľa ambulancie)
      const dn = st.doctors?.[r.id];
      const dRow = S.docToday && dn ? (S.docToday.doctors || []).find((x) => x.doctor === dn) : null;
      const rRow = !S.docToday && S.today ? (S.today.rooms || []).find((x) => x.name === r.name) : null;
      const examined = dRow ? `<p class="room-count">Lekár dnes vyšetril: <b>${dRow.patients}</b> ${pac(dRow.patients)}</p>`
        : S.docToday && dn ? '<p class="room-count">Lekár dnes vyšetril: <b>0</b> pacientov</p>'
        : rRow ? `<p class="room-count">Dnes v ambulancii: <b>${rRow.patients}</b> ${pac(rRow.patients)}</p>` : '';
      return `<article class="room">
        <div class="room-head"><h3>${esc(r.name)}</h3>${badge}</div>
        ${people ? `<p class="room-people">${people}</p>` : '<p class="room-people hint">Lekár a sestra dnes zatiaľ nezadaní</p>'}
        ${examined}
        ${C.length ? `<ul class="room-now">${who(atNurse, 'u sestry')}${who(atDoc, 'u lekára')}${who(atFinal, 'na ukončení u sestry')}</ul>` : ''}
        <div class="room-nums">
          <span><b>${wn.length}</b> čaká na sestru</span><span><b>${wd.length}</b> čaká na lekára</span>
          <span><b>${(st.tickets || []).filter((t) => t.status === 'done' && t.roomId === r.id).length}</b> ukončených dnes</span>
          <span>${mx == null ? 'meškanie –' : mx > 5 ? `<b class="late">⏱ mešká ${fmtMin(mx)}</b>` : '<b class="ok">v čase</b>'}</span>
        </div></article>`;
    };
    return `<section class="card"><h2>Ambulancie</h2><div class="rooms">${rooms.map(card).join('')}</div></section>`;
  }

  function renderWaiting(st, w) {
    if (!w.length) return '<section class="card"><h2>Čakáreň</h2><p class="hint">Nikto nečaká.</p></section>';
    const order = (t) => (t.stage === 'doctor' ? '1' + (t.toDoctorAt || t.createdAt) : '0' + (t.plannedAt || t.createdAt));
    const rows = [...w].sort((a, b) => order(a).localeCompare(order(b))).map((t) => {
      const since = t.stage === 'doctor' ? t.toDoctorAt || t.createdAt : t.createdAt;
      const l = t.plannedAt ? Math.round((Date.now() - Math.max(new Date(t.plannedAt).getTime(), new Date(t.createdAt).getTime())) / 60000) : null;
      return `<tr><td><b class="code">${esc(t.code)}</b>${t.patientType ? `<br><span class="tag">${esc(t.patientType)}</span>` : ''}</td>
        <td>${t.stage === 'doctor' ? 'na lekára' : 'na sestru'}<br><span class="hint">${esc(t.homeRoomName || t.roomName || '–')}</span></td>
        <td class="num">${t.plannedAt ? fmtTime(t.plannedAt) : '–'}${l != null && l > 5 && t.stage !== 'doctor' ? `<br><span class="late">+${fmtMin(l)}</span>` : ''}</td>
        <td class="num"><b>${fmtMin(minsSince(since))}</b></td></tr>`;
    }).join('');
    return `<section class="card"><h2>Čakáreň <span class="count">${w.length}</span></h2>
      <div class="scroll"><table class="tbl"><thead><tr><th>Číslo</th><th>Čaká</th><th class="num">Termín</th><th class="num">Čaká už</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  }

  function diffText(m) { return m == null ? '–' : m > 0 ? `<span class="late">+${fmtMin(m)}</span>` : m < 0 ? `<span class="ok">−${fmtMin(-m)}</span>` : 'v čase'; }
  function renderToday() {
    if (S.user.doctorName) return '';
    if (S.todayErr) return `<section class="card"><h2>Dnes spolu</h2>${err(S.todayErr)}</section>`;
    const d = S.today;
    if (!d) return '';
    const t = d.total || {};
    const pct = t.planned ? Math.round((t.onTime / t.planned) * 100) + ' %' : '–';
    const tile = (v, l) => `<div class="kpi kpi-soft"><b>${v}</b><span>${l}</span></div>`;
    const rows = (d.rooms || []).map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.patients}</td><td class="num">${r.done}</td>
      <td class="num">${fmtMin(r.avgWait)}</td><td class="num">${diffText(r.avgDiff)}</td><td class="num">${fmtMin(r.avgDoctor ?? r.avgExam)}</td></tr>`).join('');
    return `<section class="card"><h2>Dnes spolu</h2>
      ${t.patients ? `<div class="kpis">
        ${tile(t.patients, 'vyvolaných pacientov')}${tile(t.done, 'ukončených')}
        ${tile(fmtMin(t.avgWait), 'priem. čakanie na sestru')}${tile(fmtMin(t.avgDoctorWait), 'priem. čakanie na lekára')}
        ${tile(fmtMin(t.avgNurse), 'priem. čas u sestry')}${tile(fmtMin(t.avgDoctor), 'priem. čas u lekára')}
        ${tile(pct, 'načas k sestre (do 5 min)')}${tile(t.late15 || 0, 'meškanie viac ako 15 min')}
      </div>
      ${rows ? `<div class="scroll"><table class="tbl"><thead><tr><th>Ambulancia</th><th class="num">Pac.</th><th class="num">Hotovo</th><th class="num" title="Od príchodu pacienta po vyvolanie sestrou">Čakanie</th><th class="num" title="O koľko neskôr sestra vyvolala pacienta oproti jeho objednanému času">Mešk.</th><th class="num" title="Priemerný čas u lekára">U lek.</th></tr></thead><tbody>${rows}</tbody></table></div><p class="hint">Pac. = všetci pacienti ambulancie, aj tí, čo boli len u sestry. Čakanie = od príchodu pacienta po vyvolanie sestrou. Mešk. = o koľko neskôr sestra vyvolala pacienta oproti jeho objednanému času (napr. objednaný na 9:00, vyvolaný sestrou 9:06 = +6 min; ak prišiel neskôr ako objednaný, počíta sa od príchodu; mínus = vzatý skôr). Nie je to čakanie na lekára. U lek. = priemerný čas u lekára.</p>` : ''}`
      : '<p class="hint">Dnes ešte nikto nebol vyvolaný.</p>'}</section>`;
  }

  // ---------- lekári za obdobie (len správca) ----------
  const STATS_START = '2026-11-23';   // ostrý štart štatistík
  const PERIODS = [['dnes', 'Dnes'], ['tyzden', 'Týždeň'], ['mesiac', 'Mesiac'], ['rok', 'Rok'], ['vlastne', 'Od – do']];
  function periodRange() {
    const now = new Date(), today = isoDay(now), P = S.period || { p: 'dnes' };
    let from = today, to = today;
    if (P.p === 'tyzden') from = isoDay(new Date(now.getTime() - ((now.getDay() + 6) % 7) * 86400000));
    else if (P.p === 'mesiac') from = today.slice(0, 8) + '01';
    else if (P.p === 'rok') from = today.slice(0, 5) + '01-01';
    else if (P.p === 'vlastne') { from = P.from || today; to = P.to || today; if (to > today) to = today; if (from > to) from = to; }
    if (from < STATS_START) from = STATS_START;
    if (to < from) to = from;
    return { from, to };
  }
  function setPeriod(p) {
    S.period = p;
    try { localStorage.setItem('adna-prehlad-obdobie', JSON.stringify(p)); } catch {}
    S.week = null; render(); loadStats();
  }
  view.addEventListener('click', (e) => {
    const b = e.target.closest('[data-period]');
    if (!b) return;
    const p = b.dataset.period;
    if (p === 'vlastne') { const r = periodRange(); setPeriod({ p, from: S.period.from || r.from, to: S.period.to || r.to }); }
    else setPeriod({ p });
  });
  view.addEventListener('change', (e) => {
    if (!e.target.matches('input[data-od], input[data-do]')) return;
    const from = view.querySelector('input[data-od]').value, to = view.querySelector('input[data-do]').value;
    if (from && to) { e.target.blur(); setPeriod({ p: 'vlastne', from: from <= to ? from : to, to: from <= to ? to : from }); }
  });

  function renderWeek() {
    if (!S.user || S.user.role !== 'admin') return '';
    const P = S.period || { p: 'dnes' }, { from, to } = periodRange(), d = S.week, today = isoDay(new Date());
    const title = { dnes: 'Lekári dnes', tyzden: 'Lekári tento týždeň', mesiac: 'Lekári tento mesiac', rok: 'Lekári tento rok', vlastne: 'Lekári za obdobie' }[P.p] || 'Lekári';
    const chips = PERIODS.map(([k, l]) => `<button type="button" class="chip${P.p === k ? ' chip-on' : ''}" data-period="${k}" aria-pressed="${P.p === k}">${l}</button>`).join('');
    const custom = P.p === 'vlastne' ? `<div class="range"><label>Od <input type="date" data-od min="${STATS_START}" max="${today}" value="${esc(from)}"></label>
      <label>Do <input type="date" data-do min="${STATS_START}" max="${today}" value="${esc(to)}"></label></div>` : '';
    let rows = d && d.from === from && d.to === to ? d.doctors.slice() : null;
    // dnes ukáž aj lekárov zadaných pri ambulanciách, ktorí ešte nemali pacienta
    if (rows && P.p === 'dnes' && S.staff && S.staff.doctors) {
      for (const n of Object.values(S.staff.doctors)) if (n && !rows.some((r) => r.doctor === n)) rows.push({ doctor: n, patients: 0, done: 0, days: 0 });
    }
    const oneDay = from === to;
    const anyForgot = !!(rows && rows.some((r) => r.forgot));
    const body = S.weekErr ? `<p class="banner warn" role="alert">⚠ Štatistiky sa nepodarilo načítať: ${esc(S.weekErr)}</p>`
      : !rows ? '<p class="hint">Načítavam…</p>'
      : !rows.length ? '<p class="hint">Za toto obdobie nie sú žiadni pacienti.</p>'
      : `<p class="hint">${oneDay ? esc(fmtDay(from)) : `${esc(fmtDay(from))} – ${esc(fmtDay(to))}`} · u lekárov: <b>${d.total.patients}</b> pacientov (ukončených ${d.total.done})${d.nurseOnly ? ` + <b>${d.nurseOnly}</b> len u sestry (k lekárovi nešli) = <b>${d.total.patients + d.nurseOnly}</b> v ambulanciách spolu` : ''}</p>
      ${d.nurseOnly && d.nurseOnlyReasons && d.nurseOnlyReasons.length ? `<p class="hint nurse-only">Len u sestry – prečo: ${d.nurseOnlyReasons.map((x) => `${esc(x.reason)} <b>${x.count}</b>`).join(' · ')}</p>` : ''}
      <div class="scroll"><table class="tbl"><thead><tr><th>Lekár</th><th class="num">Pac.</th><th class="num">Ukonč.</th>${oneDay ? '' : '<th class="num">Dní</th>'}<th class="num" title="Od „K lekárovi“ po vyvolanie lekárom">Čakanie</th><th class="num" title="O koľko neskôr sestra vyvolala pacienta oproti jeho objednanému času">Mešk.</th><th class="num" title="Priemerný čas u lekára">U lek.</th>${anyForgot ? '<th class="num">Zabudnuté</th>' : ''}</tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.doctor)}</td><td class="num">${r.patients}</td><td class="num">${r.done ?? '–'}</td>${oneDay ? '' : `<td class="num">${r.days ?? '–'}</td>`}
        <td class="num">${r.patients ? fmtMin(r.avgWait) : '–'}</td><td class="num">${r.patients ? diffText(r.avgDiff) : '–'}</td><td class="num">${r.patients ? fmtMin(r.avgExam) : '–'}</td>${anyForgot ? `<td class="num">${r.forgot ? `<b class="late">⚠ ${r.forgot}</b>` : '0'}</td>` : ''}</tr>`).join('')}
      </tbody></table></div><p class="hint">Pac. = pacienti, ktorí boli u lekára. Čakanie = čakanie na lekára, od „K lekárovi“ po vyvolanie lekárom. Mešk. = o koľko neskôr sestra vyvolala pacientov tohto lekára oproti ich objednanému času (napr. 9:00 → 9:06 = +6 min), nie čakanie na lekára. U lek. = priemerný čas u lekára. ${anyForgot ? ' Zabudnuté = pacient, ktorého lekár neposlal na ukončenie a server ho ukončil sám po 2 h.' : ''} Štatistiky sa počítajú od 23. 11. 2026.</p>`;
    // zabudnuté ukončenia (pacient ostal na ukončení u sestry alebo u sestry) – podľa sestier
    const nf = S.nurseWeek && S.nurseWeek.from === from && S.nurseWeek.to === to ? (S.nurseWeek.doctors || []).filter((r) => r.forgot) : [];
    const df = rows ? rows.filter((r) => r.forgot) : [];
    const forgotBox = nf.length || df.length ? `<div class="banner warn" role="status">⚠ <b>Zabudnuté ukončenia</b> (server pacienta ukončil sám po 2 h):
      ${[...nf.map((r) => `${esc(r.doctor)} ${r.forgot}×`), ...df.map((r) => `${esc(r.doctor)} ${r.forgot}× (neposlal na ukončenie)`)].join(', ')}</div>` : '';
    return `<section class="card" id="lekari"><h2>${title}</h2><div class="chips" role="group" aria-label="Obdobie">${chips}</div>${custom}${forgotBox}${body}</section>`;
  }

  // ---------- 2026-12-01 (Pali): koľko dní kto robil – lekári, sestry, ostatný personál (len správca) ----------
  function renderWork() {
    if (!S.user || S.user.role !== 'admin') return '';
    const { from, to } = periodRange(), d = S.work;
    const head = `<p class="hint">${from === to ? esc(fmtDay(from)) : `${esc(fmtDay(from))} – ${esc(fmtDay(to))}`} · obdobie sa mení tlačidlami pri lekároch vyššie</p>`;
    let body;
    if (S.workErr) body = err('Odpracované dni sa nepodarilo načítať: ' + S.workErr);
    else if (!d || d.from !== from || d.to !== to) body = '<p class="hint">Načítavam…</p>';
    else if (!d.people.length) body = '<p class="hint">Za toto obdobie nikto nepracoval (nikto nebol zadaný ani prihlásený).</p>';
    else {
      const G = [['doctor', 'Lekári'], ['nurse', 'Sestry'], ['staff', 'Ostatný personál']];
      body = `<div class="scroll"><table class="tbl"><thead><tr><th>Meno</th><th class="num">Dní</th><th class="num">S pacientmi</th><th>Ambulancia</th></tr></thead><tbody>
        ${G.map(([k, l]) => { const xs = d.people.filter((p) => p.kind === k); return xs.length ? `<tr class="grp"><th colspan="4">${l}</th></tr>` + xs.map((p) => `<tr><td>${esc(p.name)}</td>
          <td class="num"><b>${p.days}</b></td><td class="num">${p.patientDays}</td><td class="hint">${esc(p.rooms.join(', ') || '–')}</td></tr>`).join('') : ''; }).join('')}
        </tbody></table></div>
        <p class="hint">Deň sa počíta, keď bol človek v ten deň ráno zadaný pri ambulancii, prihlásil sa vlastným kontom v aplikácii Sestra, alebo bol pri vyvolaní pacienta. S pacientmi = dni, keď mal aspoň jedného pacienta. Dní, keď sa v ambulancii pracovalo: <b>${d.openDays}</b>. Počíta sa od 23. 11. 2026, prihlásenia od 1. 12. 2026.</p>`;
    }
    return `<section class="card" id="odpracovane"><h2>Odpracované dni</h2>${head}${body}</section>`;
  }

  // 2026-12-04 (Pali): po aktualizácii servera sa Prehľad načíta znova sám (inak v mobile ostal starý vzhľad, kým sa appka nezavrela)
  let bootId = null;
  async function checkBoot() {
    try {
      const h = await (await fetch('/api/health', { cache: 'no-store' })).json();
      if (!h.boot) return;
      if (bootId && h.boot !== bootId) {
        const a = document.activeElement;
        if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.value) return;   // práve niečo píše – skúsi neskôr
        location.reload(); return;
      }
      bootId = h.boot;
    } catch {}
  }
  checkBoot(); setInterval(() => { if (!document.hidden) checkBoot(); }, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkBoot(); if (!document.hidden && S.user) { loadStats(); render(); } });
  start();
})();
