// AdNa – „celá obrazovka“ prehrávača vo vloženom okne = celá TV zóna, nie celý monitor.
// Beží len vo vloženom okne (nie keď je webtv.sk otvorený samostatne). Tlačidlo roztiahnutia prehrávača
// zväčší obraz na celé vložené okno (TV zónu); Esc alebo to isté tlačidlo ho vráti späť.
// 1.3 (2026-12-01): roztiahnutie si pamätá (localStorage vloženého okna) a samo ho obnoví, keď sa prehrávač
// alebo celá obrazovka čakárne znova načíta, prehrávač vymení svoj prvok, alebo ho zmenší sám (bez kliknutia).
// Natrvalo ho vypne len človek – tlačidlom prehrávača alebo Esc.
(() => {
  if (window.top === window) return;
  const ATTR = 'data-adna-zona', PREDOK = 'data-adna-predok', KLUC = 'adna-zona';
  const css = document.createElement('style');
  css.textContent = `
    html.adna-zona-on, html.adna-zona-on body { overflow: hidden !important; background: #000 !important; }
    html.adna-zona-on body * { visibility: hidden !important; }
    html.adna-zona-on [${ATTR}], html.adna-zona-on [${ATTR}] * { visibility: visible !important; }
    [${PREDOK}] { transform: none !important; filter: none !important; perspective: none !important; contain: none !important; will-change: auto !important; }
    [${ATTR}] { position: fixed !important; inset: 0 !important; left: 0 !important; top: 0 !important; width: 100vw !important; height: 100vh !important;
      max-width: none !important; max-height: none !important; min-width: 0 !important; min-height: 0 !important; margin: 0 !important;
      z-index: 2147483647 !important; background: #000 !important; transform: none !important; border: 0 !important; }
    video[${ATTR}], [${ATTR}] video { object-fit: contain !important; }`;
  let el = null;

  // ---------- pamäť roztiahnutia ----------
  const pamat = {
    citaj() { try { return JSON.parse(localStorage.getItem(KLUC) || 'null'); } catch { return null; } },
    zapis(v) { try { if (v) localStorage.setItem(KLUC, JSON.stringify(v)); else localStorage.removeItem(KLUC); } catch {} },
  };
  /** Krátky popis prvku (selektor), podľa ktorého ho po novom načítaní stránky znova nájdeme. */
  function popis(e) {
    const casti = [];
    for (let x = e; x && x !== document.body && x !== document.documentElement && casti.length < 5; x = x.parentElement) {
      const s = x.tagName.toLowerCase();
      if (x.id && !/\d{4,}/.test(x.id)) { casti.unshift(s + '#' + CSS.escape(x.id)); break; }
      const cls = [...x.classList].filter((c) => !/active|hover|focus|play|paus|full|load|show|hide|\d{4,}/i.test(c)).slice(0, 2);
      casti.unshift(s + cls.map((c) => '.' + CSS.escape(c)).join(''));
    }
    return casti.join(' > ');
  }
  /** Prvok na obnovenie: podľa zapamätaného popisu, inak najväčšie video na stránke (prípadne jeho obal). */
  function najdi(z) {
    try { const e = z.sel && document.querySelector(z.sel); if (e) return e; } catch {}
    let naj = null, plocha = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect(), p = r.width * r.height;
      if (p > plocha) { naj = v; plocha = p; }
    }
    if (!naj) return null;
    return z.tag === 'video' || !naj.parentElement ? naj : naj.parentElement;
  }
  // Zmenšenie od človeka (klik/dotyk/kláves v tomto okne pred chvíľou, Esc) poslúchneme natrvalo; zmenšenie,
  // ktoré spravil prehrávač sám, sa vráti. (navigator.userActivation nestačí – Chromium ho drží aj po obnovení.)
  let poslednyDotyk = 0;
  for (const t of ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'click']) {
    window.addEventListener(t, (e) => { if (e.isTrusted) poslednyDotyk = Date.now(); }, true);
  }
  const odCloveka = () => Date.now() - poslednyDotyk < 3000;

  // ---------- roztiahnutie ----------
  function oznam() {
    for (const t of ['fullscreenchange', 'webkitfullscreenchange']) { (el || document).dispatchEvent(new Event(t, { bubbles: true })); document.dispatchEvent(new Event(t)); }
    setTimeout(() => window.dispatchEvent(new Event('resize')), 50);
  }
  function zapni(e) {
    if (!(e instanceof Element) || el === e) return;
    if (el) zrus();
    el = e;
    pamat.zapis({ sel: popis(e), tag: e.tagName.toLowerCase() });
    if (!css.isConnected) (document.head || document.documentElement).appendChild(css);
    e.setAttribute(ATTR, '');
    for (let p = e.parentElement; p; p = p.parentElement) p.setAttribute(PREDOK, '');
    document.documentElement.classList.add('adna-zona-on');
    window.parent.postMessage({ adnaZona: true }, '*');   // ak je prehrávač ešte vo vnorenom okne, roztiahne sa aj to
    setTimeout(oznam);
  }
  /** Zruší roztiahnutie na stránke (pamäť nechá). */
  function zrus() {
    if (el) el.removeAttribute(ATTR);
    for (const p of document.querySelectorAll(`[${PREDOK}]`)) p.removeAttribute(PREDOK);
    el = null;
    document.documentElement.classList.remove('adna-zona-on');
  }
  function vypni(natrvalo) {
    if (!el) return;
    zrus();
    if (natrvalo) { pamat.zapis(null); window.parent.postMessage({ adnaZona: false }, '*'); }
    setTimeout(oznam);
  }

  const ziadost = function () { zapni(this); return Promise.resolve(); };
  for (const n of ['requestFullscreen', 'webkitRequestFullscreen', 'webkitRequestFullScreen', 'mozRequestFullScreen', 'msRequestFullscreen']) Element.prototype[n] = ziadost;
  HTMLVideoElement.prototype.webkitEnterFullscreen = function () { zapni(this); };
  HTMLVideoElement.prototype.webkitEnterFullScreen = HTMLVideoElement.prototype.webkitEnterFullscreen;
  const koniec = function () { vypni(odCloveka()); return Promise.resolve(); };
  for (const n of ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen', 'mozCancelFullScreen', 'msExitFullscreen']) Document.prototype[n] = koniec;
  const vlastnost = (n, get) => { try { Object.defineProperty(Document.prototype, n, { configurable: true, get }); } catch {} };
  for (const n of ['fullscreenElement', 'webkitFullscreenElement', 'webkitCurrentFullScreenElement', 'mozFullScreenElement', 'msFullscreenElement']) vlastnost(n, () => el);
  for (const n of ['fullscreenEnabled', 'webkitFullscreenEnabled', 'mozFullScreenEnabled']) vlastnost(n, () => true);
  for (const n of ['fullscreen', 'webkitIsFullScreen', 'mozFullScreen']) vlastnost(n, () => !!el);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && el) vypni(true); }, true);
  // vnorené okno prehrávača (napr. iná doména vo webtv.sk) požiadalo o roztiahnutie → roztiahneme jeho rám
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d.adnaZona !== 'boolean') return;
    const f = [...document.querySelectorAll('iframe')].find((x) => x.contentWindow === e.source);
    if (!f) return;
    if (d.adnaZona) zapni(f); else if (el === f) vypni(true);
  });

  // Obnova: kým je roztiahnutie zapamätané a prehrávač nie je roztiahnutý (stránka sa znova načítala, prehrávač
  // vymenil prvok alebo sa sám zmenšil), raz za sekundu ho skúsime nájsť a roztiahnuť znova.
  setInterval(() => {
    const z = pamat.citaj();
    if (!z) return;
    if (el && el.isConnected) return;
    if (el) zrus();
    const e = najdi(z);
    if (e) zapni(e);
  }, 1000);
})();
