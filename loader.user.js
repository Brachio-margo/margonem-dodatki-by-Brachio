// ==UserScript==
// @name         Margonem – Dodatki (loader)
// @namespace    brachio.nubes
// @version      1.26
// @description  Jeden skrypt do wszystkich dodatków: w grze pojawia się przycisk „Dodatki”, w którym włączasz i wyłączasz dodatki. Dodatki pobierają się z GitHuba, więc aktualizacje przychodzą same.
// @match        https://*.margonem.pl/*
// @match        https://*.margonem.com/*
// @exclude      https://forum.margonem.pl/*
// @exclude      https://commons.margonem.pl/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addElement
// @grant        GM_registerMenuCommand
// @connect      raw.githubusercontent.com
// @connect      www.margonem.pl
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/Brachio-margo/margonem-dodatki-by-Brachio/main/loader.user.js
// @downloadURL  https://raw.githubusercontent.com/Brachio-margo/margonem-dodatki-by-Brachio/main/loader.user.js
// ==/UserScript==

(function () {
  'use strict';

  const BASE = 'https://raw.githubusercontent.com/Brachio-margo/margonem-dodatki-by-Brachio/main/';
  const ENABLED_KEY = 'enabled';   // { id: true/false }
  const CACHE_KEY = 'cache';       // { id: { version, meta, code } } – zapas i szybki start
  const POS_KEY = 'btnPos';
  const SETTINGS_KEY = 'settings'; // { id: { klucz: wartość } } – ustawienia dodatków z zębatki

  const IS_TOP = window.top === window;
  const IS_MAIN_SITE = location.hostname === 'www.margonem.pl' || location.hostname === 'margonem.pl';

  const enabled = GM_getValue(ENABLED_KEY, {});
  // „def” na liście = włączony od razu; gdy ktoś sam użył przełącznika, liczy się jego wybór
  const isOn = (id, def) => (enabled[id] === undefined ? !!def : !!enabled[id]);
  const cache = GM_getValue(CACHE_KEY, {});
  const userSettings = GM_getValue(SETTINGS_KEY, {});
  const status = {};               // id -> 'działa' | 'z zapasu' | 'błąd: …'

  // Relogawka przełącza konto przez stronę główną i zasłania ją ciemnym ekranem. Sama startuje dopiero
  // po sprawdzeniu listy dodatków (do 2 s), więc strona główna na chwilę mignęłaby. Dlatego loader zakłada
  // taki sam ekran od razu, zanim strona się narysuje – gdy relogawka ma rozpoczęte przełączanie (ostatnia minuta).
  // Gdy relogawka założy już swój ekran, nasz znika; najpóźniej po 8 s znika i tak.
  if (IS_TOP && IS_MAIN_SITE && enabled.relog) {
    try {
      const job = GM_getValue('a:relog:switchJob', null);
      if (job && job.ts && Date.now() - job.ts < 60 * 1000) {
        const ov = document.createElement('div');
        ov.id = 'mdl-relog-cover';
        ov.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:#120d05;display:flex;align-items:center;' +
          'justify-content:center;color:#f0d68a;font:18px Arial,sans-serif';
        ov.textContent = 'Przełączam na ' + (job.nick || 'postać') + '…';
        const t0 = Date.now();
        const put = () => { const root = document.documentElement; if (root && !root.contains(ov)) root.appendChild(ov); };
        put();
        const iv = setInterval(() => {
          if (document.getElementById('mr-overlay') || Date.now() - t0 > 8000) { clearInterval(iv); ov.remove(); }
          else put();                                               // strona dopiero powstaje – pilnujemy, żeby zasłona była
        }, 10);
      }
    } catch (e) { /* bez zasłony – relogawka i tak założy swoją */ }
  }
  const injected = new Set();
  let manifest = null, manifestError = null, changed = false;

  function get(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 15000,
        headers: { 'Cache-Control': 'no-cache' },
        onload: r => (r.status >= 200 && r.status < 300) ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status)),
        onerror: () => reject(new Error('brak połączenia')),
        ontimeout: () => reject(new Error('przekroczono czas')),
      });
    });
  }

  const domReady = () => new Promise(r => {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => r(), { once: true });
    else r();
  });

  // gdzie dodatek ma działać: strona gry / strona główna margonem.pl / ukryte ramki
  function appliesHere(meta) {
    if (!IS_TOP && !meta.frames) return false;
    if (IS_MAIN_SITE && !meta.mainSite) return false;
    return true;
  }

  function inject(text) {
    // GM_addElement omija blokady strony na skrypty; kod działa w kontekście gry (window.Engine itd.)
    let el;
    if (typeof GM_addElement === 'function') el = GM_addElement('script', { textContent: text });
    else {
      el = document.createElement('script');
      el.textContent = text;
      (document.head || document.documentElement).appendChild(el);
    }
    if (el && el.remove) el.remove(); // nie zostawiamy kodu w drzewie strony
  }

  // ---- Most GM_* dla dodatków, które ich potrzebują (np. relog) -----------------------------------
  // Dodatek działa w kontekście strony, a pamięć Tampermonkeya, menu i zapytania do www.margonem.pl
  // obsługuje loader. Każdy dodatek ma własną część pamięci („a:<id>:…”), a zapytania tylko do swoich adresów.
  const TOKEN = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const EV_IN = 'mdl-in-' + TOKEN, EV_OUT = 'mdl-out-' + TOKEN;
  const granted = new Map(); // id -> meta
  let bridgeOn = false;

  const vkey = (id, k) => 'a:' + id + ':' + k;
  const sendOut = m => document.dispatchEvent(new CustomEvent(EV_OUT, { detail: JSON.stringify(m) }));

  function setupBridge() {
    if (bridgeOn) return;
    bridgeOn = true;
    document.addEventListener(EV_IN, e => {
      let m;
      try { m = JSON.parse(e.detail); } catch (er) { return; }
      const meta = granted.get(m && m.addon);
      if (!meta) return;
      const id = m.addon;
      if (m.op === 'set') GM_setValue(vkey(id, m.k), m.v);
      else if (m.op === 'del') GM_deleteValue(vkey(id, m.k));
      else if (m.op === 'menu') GM_registerMenuCommand(m.name, () => sendOut({ op: 'menu', addon: id, id: m.id }));
      else if (m.op === 'xhr') {
        let host = '';
        try { host = new URL(m.url, location.href).hostname; } catch (er) { /* zły adres */ }
        const reply = (type, r) => sendOut(Object.assign({ op: 'xhr', addon: id, id: m.id, type }, r || {}));
        if (!(meta.connect || []).includes(host)) return reply('error');
        GM_xmlhttpRequest({
          method: m.method || 'GET', url: m.url, timeout: m.timeout || 0, headers: m.headers, data: m.data,
          onload: r => reply('load', { status: r.status, responseText: r.responseText, finalUrl: r.finalUrl }),
          onerror: () => reply('error'),
          ontimeout: () => reply('timeout'),
        });
      }
    });
  }

  function wrapWithGM(id, code) {
    const pre = 'a:' + id + ':';
    const snap = {};
    (GM_listValues() || []).forEach(k => { if (k.startsWith(pre)) snap[k.slice(pre.length)] = GM_getValue(k); });
    const J = JSON.stringify;
    const shim = `(function(){var ID=${J(id)},IN=${J(EV_IN)},OUT=${J(EV_OUT)},S=${J(snap)};
var send=function(m){m.addon=ID;document.dispatchEvent(new CustomEvent(IN,{detail:JSON.stringify(m)}));};
var cl=function(v){return v===undefined?undefined:JSON.parse(JSON.stringify(v));};
var menus={},xhrs={},n=0;
document.addEventListener(OUT,function(e){var m;try{m=JSON.parse(e.detail);}catch(x){return;}if(!m||m.addon!==ID)return;
if(m.op==='menu'&&menus[m.id])menus[m.id]();
if(m.op==='xhr'&&xhrs[m.id]){var o=xhrs[m.id];delete xhrs[m.id];
if(m.type==='load'){if(o.onload)o.onload({status:m.status,responseText:m.responseText,finalUrl:m.finalUrl,readyState:4});}
else if(m.type==='timeout'){if(o.ontimeout)o.ontimeout({});}else if(o.onerror)o.onerror({});}});
return{
getValue:function(k,d){return Object.prototype.hasOwnProperty.call(S,k)?cl(S[k]):d;},
setValue:function(k,v){S[k]=cl(v);send({op:'set',k:k,v:S[k]});},
deleteValue:function(k){delete S[k];send({op:'del',k:k});},
listValues:function(){return Object.keys(S);},
addStyle:function(css){var s=document.createElement('style');s.textContent=css;(document.head||document.documentElement).appendChild(s);return s;},
registerMenuCommand:function(name,fn){var id=++n;menus[id]=fn;send({op:'menu',id:id,name:name});return id;},
xmlhttpRequest:function(o){var id=++n;xhrs[id]=o;send({op:'xhr',id:id,method:o.method,url:o.url,timeout:o.timeout,headers:o.headers,data:o.data});}
};})()`;
    return '(function(GM_getValue,GM_setValue,GM_deleteValue,GM_listValues,GM_addStyle,GM_registerMenuCommand,GM_xmlhttpRequest,unsafeWindow){\n' +
      code + '\n}).apply(window,(function(G){return[G.getValue,G.setValue,G.deleteValue,G.listValues,G.addStyle,' +
      'G.registerMenuCommand,G.xmlhttpRequest,window];})(' + shim + '));';
  }

  // Ustawienia dodatku: wartości domyślne z manifest.json + to, co ktoś zmienił w zębatce
  function settingsFor(id, meta) {
    const out = {};
    (meta.settings || []).forEach(st => { out[st.key] = st.default; });
    const mine = userSettings[id] || {}; Object.assign(out, mine);
    (meta.settings || []).forEach(st => { if (st.from && mine[st.key] == null) { const o = st.from.find(q => mine[q[0]]); if (o) out[st.key] = o[1]; } });      // przejęte ze starszych ustawień
    return out;
  }

  // Dodatek dostaje ustawienia jako MDL_SETTINGS; zmiany w zębatce przychodzą na bieżąco zdarzeniem „mdl-settings”
  function withSettings(id, meta, code) {
    return '(function(MDL_SETTINGS){\n' + code + '\n})(' + JSON.stringify(settingsFor(id, meta)) + ');';
  }

  function pushSettings(id, meta) {
    document.dispatchEvent(new CustomEvent('mdl-settings', { detail: JSON.stringify({ id, settings: settingsFor(id, meta) }) }));
  }

  function run(id, meta, code, how) {
    if (injected.has(id)) return;
    injected.add(id);
    try {
      const c = withSettings(id, meta, code);
      if (meta.gm) { setupBridge(); granted.set(id, meta); inject(wrapWithGM(id, c)); }
      else inject(c);
      status[id] = how || 'działa';
    } catch (e) {
      status[id] = 'błąd: ' + e.message;
    }
  }

  function metaOf(a) {
    return { name: a.name, description: a.description, warning: a.warning, runAt: a.runAt || 'idle', frames: !!a.frames,
      mainSite: !!a.mainSite, gm: !!a.gm, connect: a.connect || [], settings: a.settings || [],
      group: a.group, short: a.short, icon: a.icon, def: !!a.def, owner: a.owner };
  }

  async function loadAddons() {
    // 1. lista z GitHuba. Dodatki startowe (np. relog) czekają na nią najwyżej 2 s – dzięki temu nowa wersja
    //    działa już po pierwszym odświeżeniu. Gdy GitHub nie zdąży, ruszają od razu z zapasu.
    const manifestP = get(BASE + 'manifest.json?t=' + Date.now())
      .then(t => { const m = JSON.parse(t); m.addons = (m.addons || []).concat(m.own || []); return m; })      // „own” = dodatki tylko dla autora; starszy panel ich nie zna, więc ich nie pokaże
      .catch(e => { manifestError = e.message; return null; });
    const TIMEOUT = {};
    const first = await Promise.race([manifestP, new Promise(r => setTimeout(() => r(TIMEOUT), 2000))]);
    if (first === TIMEOUT) {
      for (const id in cache) {
        const c = cache[id];
        if (c.meta && isOn(id, c.meta.def) && c.meta.runAt === 'start' && appliesHere(c.meta)) run(id, c.meta, c.code);
      }
      manifest = await manifestP;
    } else manifest = first;
    checkLoaderUpdate();

    // 2. aktualna lista (albo zapas, gdy GitHub nie odpowiada)
    const list = manifest ? (manifest.addons || []) :
      Object.keys(cache).map(id => Object.assign({ id, version: cache[id].version }, cache[id].meta));

    const later = [];
    for (const a of list) {
      if (!isOn(a.id, a.def)) continue;
      const meta = metaOf(a);
      if (!appliesHere(meta)) continue;
      let code = null, how = 'działa';
      const c = cache[a.id];
      if (c && c.version === a.version) code = c.code;
      else if (manifest) {
        try {
          code = await get(BASE + 'addons/' + a.file + '?v=' + encodeURIComponent(a.version));
          cache[a.id] = { version: a.version, meta, code };
          GM_setValue(CACHE_KEY, cache);
        } catch (e) {
          if (c) { code = c.code; how = 'z zapasu'; } else status[a.id] = 'błąd: ' + e.message;
        }
      }
      if (!manifest && code) how = 'z zapasu';
      if (c && code && c.version === a.version && !c.meta) { c.meta = meta; GM_setValue(CACHE_KEY, cache); }
      if (!code) continue;
      if (meta.runAt === 'start') run(a.id, meta, code, how); // nowa wersja, jeśli już działa stara, ruszy po odświeżeniu
      else later.push([a.id, meta, code, how]);
    }

    // 3. pozostałe dodatki – gdy strona jest gotowa (jak „document-idle”)
    await domReady();
    later.forEach(([id, meta, code, how]) => run(id, meta, code, how));
    render();
  }

  // ---- Nowa wersja loadera ---------------------------------------------------------------------------
  // manifest.json podaje aktualną wersję loadera („loader”). Gdy jest nowsza niż zainstalowana, logo dostaje
  // czerwoną kropkę, w oknie jest czerwony pasek, a pod logo dymek „kliknij, żeby zaktualizować”.
  const MY_VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '0';
  const UPD_SEEN_KEY = 'updSeen';
  let updateTo = null;
  const newer = (a, b) => { // czy wersja a > b
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d > 0;
    }
    return false;
  };
  function checkLoaderUpdate() {
    if (manifest && manifest.loader && newer(manifest.loader, MY_VERSION)) updateTo = String(manifest.loader);
    showUpdate();
  }
  function doUpdate() {
    // Tampermonkey sam pokaże stronę z przyciskiem „Aktualizuj”
    window.open(BASE + 'loader.user.js', '_blank');
  }
  let bubble = null;
  function showUpdate() {
    const a = anchor();
    if (!a || !updateTo) return;
    if (!a.querySelector('.mdl-dot')) { const d = document.createElement('span'); d.className = 'mdl-dot'; a.appendChild(d); }
    if (GM_getValue(UPD_SEEN_KEY, '') === updateTo) { if (bubble) bubble.remove(); return; }
    const L = document.querySelector('.game-layer');
    if (!L) return;
    if (!bubble) {
      bubble = document.createElement('div');
      bubble.id = 'mdl-upd';
      bubble.innerHTML = '<span class="t"></span><span class="u" data-act="update">Aktualizuj</span><span class="x" data-act="upd-close">✕</span>';
    }
    bubble.querySelector('.t').textContent = 'Nowa wersja dodatków (' + updateTo + ')';
    if (bubble.parentElement !== L) L.appendChild(bubble);
    const b = a.getBoundingClientRect(), p = L.getBoundingClientRect();
    bubble.style.left = Math.max(4, Math.round(b.left - p.left)) + 'px';
    bubble.style.top = Math.max(4, Math.round(b.bottom - p.top + 4)) + 'px';
  }

  // ---- okno „Dodatki” (tylko w grze) ------------------------------------------------------------
  const LOGO = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0MCA0MCIgd2lkdGg9IjQwIiBoZWlnaHQ9IjQwIj4gPGRlZnM+IDxyYWRpYWxHcmFkaWVudCBpZD0iYmciIGN4PSI1MCUiIGN5PSIzOCUiIHI9IjY1JSI+IDxzdG9wIG9mZnNldD0iMCIgc3RvcC1jb2xvcj0iIzJmNmI0ZiIvPiA8c3RvcCBvZmZzZXQ9IjAuNiIgc3RvcC1jb2xvcj0iIzE0MzgyYSIvPiA8c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMwNzE1MGYiLz4gPC9yYWRpYWxHcmFkaWVudD4gPGxpbmVhckdyYWRpZW50IGlkPSJnb2xkIiB4MT0iMCIgeTE9IjAiIHgyPSIwIiB5Mj0iMSI+IDxzdG9wIG9mZnNldD0iMCIgc3RvcC1jb2xvcj0iI2ZmZjFiMCIvPiA8c3RvcCBvZmZzZXQ9IjAuNDUiIHN0b3AtY29sb3I9IiNmMGM3NWUiLz4gPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjYTg3NDFmIi8+IDwvbGluZWFyR3JhZGllbnQ+IDxsaW5lYXJHcmFkaWVudCBpZD0icmluZyIgeDE9IjAiIHkxPSIwIiB4Mj0iMSIgeTI9IjEiPiA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiNmNmQ3N2EiLz4gPHN0b3Agb2Zmc2V0PSIwLjUiIHN0b3AtY29sb3I9IiM5YzZiMWMiLz4gPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjZjNjZjZhIi8+IDwvbGluZWFyR3JhZGllbnQ+IDwvZGVmcz4gPGNpcmNsZSBjeD0iMjAiIGN5PSIyMCIgcj0iMTguMiIgZmlsbD0idXJsKCNiZykiIHN0cm9rZT0idXJsKCNyaW5nKSIgc3Ryb2tlLXdpZHRoPSIyLjQiLz4gPGNpcmNsZSBjeD0iMjAiIGN5PSIyMCIgcj0iMTUuMyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZjBjNzVlIiBzdHJva2Utb3BhY2l0eT0iLjM1IiBzdHJva2Utd2lkdGg9Ii44Ii8+IDx0ZXh0IHg9IjIwLjQiIHk9IjI4LjgiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJHZW9yZ2lhLCAnVGltZXMgTmV3IFJvbWFuJywgc2VyaWYiIGZvbnQtd2VpZ2h0PSJib2xkIiBmb250LXNpemU9IjI1IiBmaWxsPSJ1cmwoI2dvbGQpIiBzdHJva2U9IiMyYjFhMDUiIHN0cm9rZS13aWR0aD0iMS4xIiBwYWludC1vcmRlcj0ic3Ryb2tlIj5CPC90ZXh0PiA8L3N2Zz4="; // logo „B” (Brachio)

  const css = `
    #mdl-btn.mdl-float { position:absolute; z-index:2000; pointer-events:auto; padding:3px 9px; cursor:pointer; user-select:none;
      background:rgba(0,0,0,.53); border-radius:7px; box-shadow:rgb(8,47,61) 0 0 0 1px, rgb(8,47,61) 0 0 4px 1px;
      color:#7CFC7C; font:bold 12px Arimo, Arial, sans-serif; }
    .widget-button .icon.brachio_addons { background:url('${LOGO}') center/contain no-repeat !important; }
    .widget-button.widget-brachio_addons:hover .icon.brachio_addons { filter:drop-shadow(0 0 4px rgba(255,215,110,.8)) brightness(1.12); }
    .mdl-dot { position:absolute; right:3px; top:3px; width:9px; height:9px; border-radius:50%; z-index:3; pointer-events:none;
      background:#ff3b3b; box-shadow:0 0 0 1px #000, 0 0 6px #ff3b3b; }
    #mdl-btn.mdl-float .mdl-dot { right:-3px; top:-3px; }
    #mdl-upd { position:absolute; z-index:2002; pointer-events:auto; display:flex; gap:8px; align-items:center; padding:5px 8px;
      background:rgba(40,0,0,.92); border-radius:7px; box-shadow:0 0 0 1px #ff3b3b, 0 2px 8px rgba(0,0,0,.6);
      color:#fff; font:12px Arimo, Arial, sans-serif; white-space:nowrap; }
    #mdl-upd .u, #mdl-win .upd .u { cursor:pointer; padding:1px 8px; border-radius:4px; background:#c62828; color:#fff; font-weight:bold; }
    #mdl-upd .u:hover, #mdl-win .upd .u:hover { background:#e53935; }
    #mdl-upd .x { cursor:pointer; color:#bbb; }
    #mdl-win { position:absolute; z-index:2001; pointer-events:auto; width:640px; max-width:calc(100% - 8px); height:570px; max-height:calc(100% - 16px);
      flex-direction:column; box-sizing:border-box; background:#0a1013; border-radius:9px; overflow:hidden;
      box-shadow:#0f3f50 0 0 0 1px, 0 8px 24px rgba(0,0,0,.6);
      color:#dfe6ea; font:12.5px/1.35 Arimo, Calibri, Segoe, "Segoe UI", Arial, sans-serif; text-align:left; display:none; }
    #mdl-win * { box-sizing:border-box; }
    #mdl-win .hd { flex:none; display:flex; align-items:center; gap:12px; height:32px; padding:0 12px; cursor:move; user-select:none;
      background:#0c222b; border-bottom:1px solid #0f3f50; }
    #mdl-win .hd .ti { flex:1; font:700 11.5px/1 "Trajan Pro", Cinzel, Georgia, serif; letter-spacing:1.2px; color:#fff; white-space:nowrap; }
    #mdl-win .hd b { color:#f0c75e; }
    #mdl-win .hd .cnt { color:#9fb6c0; font-size:11.5px; white-space:nowrap; }
    #mdl-win .hd .onl { display:flex; align-items:center; gap:6px; color:#8df0a0; font-size:11.5px; white-space:nowrap; cursor:help; }
    #mdl-win .hd .onl::before { content:""; width:7px; height:7px; border-radius:50%; background:#4be36a; box-shadow:0 0 5px #4be36a; }
    #mdl-win .hd .x { cursor:pointer; color:#b9c8cf; font:15px/32px Arial, sans-serif; padding:0 2px; }
    #mdl-win .hd .x:hover { color:#fff; }
    #mdl-win .upd { flex:none; display:flex; justify-content:space-between; align-items:center; gap:8px; padding:6px 12px; background:#3a1214; color:#ff9d92; font-weight:bold; }
    #mdl-win .cols { flex:1; min-height:0; display:flex; }
    #mdl-win .left { flex:none; width:284px; display:flex; flex-direction:column; min-height:0; background:#0d161a; border-right:1px solid #17323d; }
    #mdl-win .mdl-q { flex:none; height:26px; margin:9px 12px 3px; padding:0 9px; color:#fff; font:12px Arimo, Arial, sans-serif; background:#0a1013;
      border:1px solid #1a4657; border-radius:6px; outline:none; }
    #mdl-win .mdl-q:focus { border-color:#2f8fd0; }
    #mdl-win .mdl-q::placeholder { color:#8ba3ad; }
    #mdl-win .lst, #mdl-win .det { overflow-y:auto; scrollbar-width:thin; scrollbar-color:#1e5f78 transparent; }
    #mdl-win .lst { flex:1; min-height:0; padding-bottom:8px; }
    #mdl-win .gr { padding:9px 12px 3px; font-size:11px; font-weight:bold; color:#f0c75e; }
    #mdl-win .it { display:flex; align-items:center; gap:9px; height:29px; padding:0 12px; cursor:pointer; color:#a3b5bd; }
    #mdl-win .it:hover { background:rgba(94,200,255,.08); }
    #mdl-win .it.sel { background:#16384a; }
    #mdl-win .it.on { color:#fff; }
    #mdl-win .ic { flex:none; width:17px; height:17px; display:flex; align-items:center; justify-content:center; color:#7f949d; font:bold 13px Georgia, serif; }
    #mdl-win .it.on .ic { color:#5ec8ff; }
    #mdl-win .ic svg, #mdl-win .big svg { width:100%; height:100%; }
    #mdl-win .nm .tst { display:block; font-size:10px; line-height:1.2; font-weight:bold; }
    #mdl-win .nm { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    #mdl-win .bad { flex:none; width:7px; height:7px; border-radius:50%; background:#ff7070; } #mdl-win .bad.warn { background:#ffd84d; }
    #mdl-win .sw { flex:none; position:relative; width:32px; height:18px; border-radius:9px; cursor:pointer; background:#3b4a51; transition:background .15s; }
    #mdl-win .sw::after { content:""; position:absolute; left:2px; top:2px; width:14px; height:14px; border-radius:50%; background:#fff; transition:left .15s; }
    #mdl-win .sw.on { background:#2f8fd0; } #mdl-win .sw.on::after { left:16px; }
    #mdl-win .sw:hover { box-shadow:0 0 0 2px rgba(94,200,255,.35); }
    #mdl-win .det { flex:1; min-width:0; padding:18px 20px; display:flex; flex-direction:column; gap:13px; }
    #mdl-win .det > * { flex:none; }
    #mdl-win .top { display:flex; align-items:center; gap:13px; }
    #mdl-win .big { flex:none; width:46px; height:46px; padding:11px; border-radius:9px; background:#11303d; color:#5ec8ff; display:flex; align-items:center; justify-content:center; font:bold 22px Georgia, serif; }
    #mdl-win .n { font-size:15.5px; line-height:1.25; font-weight:bold; color:#fff; }
    #mdl-win .s { margin-top:3px; font-size:11.5px; color:#a3b5bd; }
    #mdl-win .s.ok { color:#5ec8ff; } #mdl-win .s.err { color:#ff8d80; } #mdl-win .s.warn { color:#ffd84d; }
    #mdl-win .d { line-height:1.5; color:#c3d0d6; }
    #mdl-win .w { color:#ff8d80; }
    #mdl-win .set { padding:11px 13px 12px; border-radius:8px; background:#0f1d23; display:flex; flex-direction:column; gap:8px; }
    #mdl-win .set .h { font-size:12px; font-weight:bold; color:#f0c75e; }
    #mdl-win .set label { display:flex; align-items:center; gap:8px; color:#e6eef1; cursor:pointer; }
    #mdl-win .set label span { flex:1; min-width:0; }
    #mdl-win .set input[type=checkbox] { flex:none; width:14px; height:14px; margin:0; accent-color:#2f8fd0; cursor:pointer; }
    #mdl-win .set input[type=number] { flex:none; width:64px; height:23px; background:#0a1013; color:#fff; border:1px solid #1a4657; border-radius:5px; padding:0 5px; outline:none; font:12px Arimo, Arial, sans-serif; }
    #mdl-win .set input[type=number]:focus { border-color:#2f8fd0; }
    #mdl-win .set .unit { flex:none; width:16px; color:#9fb6c0; font-size:11.5px; }
    #mdl-win .set .hint { margin-top:-5px; color:#8ba3ad; font-size:11px; }
    #mdl-win .set .one { display:flex; flex-direction:column; gap:8px; }
    #mdl-win .set .sec { display:flex; flex-direction:column; gap:8px; }
    #mdl-win .set.gset { background:none; padding:0; gap:8px; }
    #mdl-win .set.gset .sec { padding:10px 12px 11px; border-radius:8px; background:#0f1d23; }
    #mdl-win .set.gset .hint { margin-top:-5px; }
    #mdl-win .set select { flex:none; width:148px; height:25px; background:#0a1013; color:#fff; border:1px solid #1a4657; border-radius:5px; padding:0 4px; outline:none; font:12px Arimo, Arial, sans-serif; cursor:pointer; }
    #mdl-win .set select:focus { border-color:#2f8fd0; }
    #mdl-win .set input[type=range] { flex:none; width:108px; accent-color:#2f8fd0; color-scheme:dark; cursor:pointer; }
    #mdl-win .set .unit.val { width:32px; text-align:right; color:#e6eef1; }
    #mdl-win .set input.sw2 { appearance:none; -webkit-appearance:none; flex:none; width:32px; height:18px; border-radius:9px; background:#3b4a50; position:relative; transition:background .15s; }
    #mdl-win .set input.sw2::after { content:''; position:absolute; left:2px; top:2px; width:14px; height:14px; border-radius:50%; background:#fff; transition:left .15s; }
    #mdl-win .set input.sw2:checked { background:#2f8fd0; } #mdl-win .set input.sw2:checked::after { left:16px; }
    #mdl-win .set .one.dim { opacity:.45; }
    #mdl-win .mut { color:#8ba3ad; } #mdl-win .empty, #mdl-win .note { color:#9fb6c0; padding:10px 12px; } #mdl-win .note { color:#ffd84d; }
    #mdl-win .f { flex:none; display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 12px; color:#ffd84d; background:#2e2608; }
    #mdl-win .r { flex:none; padding:5px 12px; border-radius:6px; cursor:pointer; color:#fff; font-weight:bold; background:#1f6fa6; }
    #mdl-win .r:hover { background:#2a86c4; }
    /* wąski ekran (telefon): lista na górze, szczegóły pod nią */
    #mdl-win.nar .cols { flex-direction:column; }
    #mdl-win.nar .left { width:auto; flex:1 1 55%; border-right:0; border-bottom:1px solid #17323d; }
    #mdl-win.nar .det { flex:1 1 45%; padding:12px; gap:9px; }
  `;

  let btn, win, winDrag = null;

  function build() {
    const L = document.querySelector('.game-layer');
    if (!L || !document.head) return false;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    btn = document.createElement('div'); btn.id = 'mdl-btn';
    win = document.createElement('div'); win.id = 'mdl-win';
    attach();
    window.addEventListener('resize', () => { if (isOpen()) moveTo(win.offsetLeft, win.offsetTop); });
    // Logo „B” jako prawdziwy kafelek gry (jak przyciski innych dodatków). Gdy gra nie pozwoli go dodać,
    // po 15 s pokazujemy zapasowy, pływający napis „Dodatki” (można go przeciągać).
    let tries = 0;
    const reg = setInterval(() => {
      if (registerWidget() || ++tries > 30) {
        clearInterval(reg);
        if (!widgetOK) {
          btn.className = 'mdl-float'; btn.textContent = 'Dodatki';
          const pos = GM_getValue(POS_KEY, { left: 8, top: 40 });
          btn.style.left = pos.left + 'px'; btn.style.top = pos.top + 'px';
          L.appendChild(btn);
        }
      }
    }, 500);
    setInterval(() => {
      // kafelek pojawił się później niż zapasowy napis – chowamy napis
      if (!widgetOK && registerWidget() && btn.isConnected) btn.remove();
      showUpdate();
    }, 1000);

    // kliknięcie otwiera okno; przeciągnięcie przesuwa przycisk (miejsce jest zapamiętywane).
    // Zdarzenia wskaźnika na window w fazie przechwytywania – gra nie zdąży ich zatrzymać ani wyłączyć.
    let drag = null, suppressClick = false;
    const onBtn = e => btn && e.target instanceof Node && btn.contains(e.target);
    window.addEventListener('pointerdown', e => {
      if (!onBtn(e) || e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, l: btn.offsetLeft, t: btn.offsetTop, moved: false };
      e.preventDefault(); e.stopPropagation();
    }, true);
    window.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) { btn.style.left = Math.max(0, drag.l + dx) + 'px'; btn.style.top = Math.max(0, drag.t + dy) + 'px'; }
    }, true);
    window.addEventListener('pointerup', e => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      e.stopPropagation();
      if (moved) { suppressClick = true; GM_setValue(POS_KEY, { left: btn.offsetLeft, top: btn.offsetTop }); }
      else { suppressClick = true; toggleWin(); }      // otwieramy już przy puszczeniu przycisku myszy
    }, true);
    window.addEventListener('click', e => {
      if (!onBtn(e)) return;
      e.stopPropagation();
      if (suppressClick) { suppressClick = false; return; }
      toggleWin();                                      // zapas, gdyby mousedown/mouseup nie dotarły
    }, true);
    // klikanie w oknie (przełączniki, „Odśwież grę”) nie może trafić do gry
    // Zatrzymujemy je już na window (przed grą), więc przyciski okna („✕”, „Odśwież grę”) obsługujemy tutaj.
    ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'keypress'].forEach(t =>
      window.addEventListener(t, e => {
        if (!(e.target instanceof Element)) return;
        const inWin = win && win.contains(e.target), inBubble = bubble && bubble.contains(e.target);
        if (!inWin && !inBubble) return;
        e.stopPropagation();
        if (t === 'pointerdown' && e.button === 0 && e.target.closest('[data-drag]') && !e.target.closest('[data-act]')) {
          winDrag = { x: e.clientX, y: e.clientY, l: win.offsetLeft, t: win.offsetTop };
          e.preventDefault();
        }
        if (t !== 'click') return;
        const act = e.target.closest('[data-act]');
        if (!act) return;
        if (act.dataset.act === 'close') win.style.display = 'none';
        else if (act.dataset.act === 'reload') location.reload();
        else if (act.dataset.act === 'update') { doUpdate(); GM_setValue(UPD_SEEN_KEY, updateTo); showUpdate(); }
        else if (act.dataset.act === 'upd-close') { GM_setValue(UPD_SEEN_KEY, updateTo); showUpdate(); }
        else if (act.dataset.act === 'toggle') {
          const id = act.dataset.id;
          const a = ((manifest && manifest.addons) || []).find(z => z.id === id) || (cache[id] && cache[id].meta) || {};
          enabled[id] = !isOn(id, a.def); GM_setValue(ENABLED_KEY, enabled); changed = true; selected = id; render();
        }
        else if (act.dataset.act === 'pick') { if (selected !== act.dataset.id) detScroll = 0; selected = act.dataset.id; render(); }
      }, true));
    // przesuwanie okna za nagłówek
    window.addEventListener('pointermove', e => {
      if (!winDrag) return;
      const sc = win.getBoundingClientRect().width / win.offsetWidth || 1;
      moveTo(winDrag.l + (e.clientX - winDrag.x) / sc, winDrag.t + (e.clientY - winDrag.y) / sc);
    }, true);
    const endDrag = () => { winDrag = null; };
    window.addEventListener('pointerup', endDrag, true);
    window.addEventListener('pointercancel', endDrag, true);
    render();
    liveTick();
    setInterval(liveTick, 5000);
    return true;
  }

  // Logo „B” rejestrujemy w systemie kafelków gry – tak jak robią to inne dodatki. Gra sama wstawia je w wolne
  // miejsce, pozwala je przeciągać jak każdy kafelek i zapamiętuje, gdzie je ktoś ustawił.
  const WIDGET_KEY = 'brachio_addons';
  let widgetOK = false;
  // Loader działa w osobnym „pudełku” Tampermonkeya i nie widzi window.Engine gry. Rejestrację robi więc mały
  // skrypt wstrzyknięty do strony, a kliknięcie kafelka wraca do loadera zdarzeniem „mdl-widget-click”.
  let widgetInjected = false;
  function registerWidget() {
    if (!widgetInjected) {
      widgetInjected = true;
      document.addEventListener('mdl-widget-click', () => toggleWin());
      inject(`(function () {
        var KEY = ${JSON.stringify(WIDGET_KEY)}, LS = 'mdl-widget-autopos', tries = 0;
        var ADDONS = ['vaddonz', 'maddonz_addonsManager', 'daddons'];
        function stored(wm) {
          try { return Engine.serverStorage.get(wm.getPathToHotWidgetVersion()) || null; } catch (e) { return null; }
        }
        // miejsce zaraz po prawej od kafelków innych dodatków (vaddonz, MZ, darro); gdy zajęte – najbliższe wolne obok
        function target(wm, set, st, self, onlyAddons) {
          var slots = wm.getWidgetsSlots().widgets, occ = {}, by = {}, pref = null, c, i;
          for (c in slots) occ[c] = slots[c].map(function (v) { return v !== ''; });
          // paski, których gra akurat nie liczy (np. zwinięty dodatkowy pasek na telefonie), ale są w zapisie – też bierzemy pod uwagę
          for (var sk in st) if (Array.isArray(st[sk]) && !occ[st[sk][1]] && set[sk]) occ[st[sk][1]] = [false, false, false, false, false, false, false];
          function mark(p, v) { if (p && occ[p[1]] && p[0] >= 0 && p[0] < occ[p[1]].length) occ[p[1]][p[0]] = v; }
          // zajęte też przez kafelki, które gra zna, ale jeszcze ich nie narysowała (stare wpisy po usuniętych dodatkach pomijamy)
          for (var k in st) if (k !== KEY && set[k] && Array.isArray(st[k])) mark(st[k], true);
          if (self) mark(self, false);
          Object.keys(set).concat(Object.keys(st)).forEach(function (k) {
            if (k === KEY || (ADDONS.indexOf(k) < 0 && !(set[k] && set[k].addon === true))) return;
            var p = Array.isArray(st[k]) ? st[k] : (st[k] === false ? null : (set[k] && set[k].default ? [set[k].index, set[k].pos] : null));
            if (!p || !occ[p[1]]) return;
            by[p[1]] = by[p[1]] || [];
            if (by[p[1]].indexOf(+p[0]) < 0) by[p[1]].push(+p[0]);
            if (!pref && (k === 'vaddonz' || k === 'maddonz_addonsManager')) pref = p[1];
          });
          var best = pref;
          if (!best) for (c in by) if (!best || by[c].length > by[best].length) best = c;
          if (best && by[best]) {
            var arr = occ[best], mx = Math.max.apply(null, by[best]), mn = Math.min.apply(null, by[best]);
            for (i = mx + 1; i < arr.length; i++) if (!arr[i]) return [i, best];
            for (i = mn - 1; i >= 0; i--) if (!arr[i]) return [i, best];
            for (i = 0; i < arr.length; i++) if (!arr[i]) return [i, best];
          }
          if (onlyAddons) return best ? [-1, best] : null; // przy dodatkach brak miejsca – podajemy tylko, który to pasek
          for (c in occ) for (i = 0; i < occ[c].length; i++) if (!occ[c][i]) return [i, c];
          return null;
        }
        function reg() {
          var E = window.Engine, wm = E && E.widgetManager;
          if (!wm || typeof wm.addKeyToDefaultWidgetSet !== 'function' || typeof wm.getDefaultWidgetSet !== 'function') return false;
          var set = wm.getDefaultWidgetSet();
          if (!set[KEY]) {
            var t = null;
            try { t = target(wm, set, stored(wm) || {}, null); } catch (e) { t = null; }
            wm.addKeyToDefaultWidgetSet(KEY, t ? t[0] : 6, t ? t[1] : 'top-left', 'Dodatki (Brachio)', 'green',
              function () { document.dispatchEvent(new CustomEvent('mdl-widget-click')); });
            var d = wm.getDefaultWidgetSet()[KEY];
            d.default = true; d.alwaysExist = true; d.addon = false;
            if (typeof wm.rebuildWidgetButtons === 'function') wm.rebuildWidgetButtons();
          }
          document.documentElement.setAttribute('data-mdl-widget', '1');
          setTimeout(place, 3000); // gdy wczytają się już inne dodatki
          return true;
        }
        // Gra zapamiętuje miejsce kafelka osobno na komputerze i na telefonie. Jeśli „B” stoi tam, gdzie postawił je
        // loader (albo starsza wersja), przestawiamy je obok innych dodatków. Jeśli ktoś przeciągnął je sam – zostawiamy.
        function place() {
          try {
            var wm = Engine.widgetManager, set = wm.getDefaultWidgetSet(), path = wm.getPathToHotWidgetVersion(), st = stored(wm);
            if (!st || typeof wm.saveNewPosWidgetsToServerStorage !== 'function') return;
            var cur = Array.isArray(st[KEY]) ? st[KEY] : null, all = {};
            try { all = JSON.parse(localStorage.getItem(LS) || '{}'); } catch (e) { all = {}; }
            var rec = all[path];
            if (cur && rec && (cur[0] !== rec[0] || cur[1] !== rec[1])) return; // przeciągnięte ręcznie
            var t = target(wm, set, st, cur, true);
            if (!t) return;                                   // gra nie zna innych dodatków – nic nie ruszamy
            if (cur && cur[1] === t[1]) { all[path] = cur; localStorage.setItem(LS, JSON.stringify(all)); return; } // już przy nich
            if (t[0] < 0) { if (cur) { all[path] = cur; localStorage.setItem(LS, JSON.stringify(all)); } return; } // brak miejsca – zostaje
            all[path] = t;
            localStorage.setItem(LS, JSON.stringify(all));
            var copy = JSON.parse(JSON.stringify(st));
            copy[KEY] = t;
            wm.saveNewPosWidgetsToServerStorage(copy, true);
          } catch (e) { /* nie psujemy gry */ }
        }
        window.__mdlPlace = place;
        var t = setInterval(function () { if (reg() || ++tries > 60) clearInterval(t); }, 500);
      })();`);
    }
    widgetOK = document.documentElement.getAttribute('data-mdl-widget') === '1';
    return widgetOK;
  }
  // element, pod którym otwiera się okno i dymek: kafelek gry albo zapasowy napis
  function anchor() {
    const w = document.querySelector('.main-buttons-container .widget-' + WIDGET_KEY);
    if (w && w.getBoundingClientRect().width) return w;
    return btn && btn.isConnected ? btn : null;
  }

  // ---- Ile osób używa teraz dodatków --------------------------------------------------------------------
  // Każda przeglądarka z włączonym choć jednym dodatkiem zapisuje co 90 s we wspólnej bazie (tej od aur) sam czas pod
  // losowym numerem – z nickiem postaci (od 1.24), bez świata i konta. „Teraz” = zapis z ostatnich 4 minut. Listę czytamy tylko przy otwartym oknie.
  const DB = 'https://aury-28435-default-rtdb.europe-west1.firebasedatabase.app', LIVE_KEY = 'online';
  const live = { n: null, sentAt: 0, tryAt: 0, readAt: 0, busy: false };
  function liveId() {
    let v = GM_getValue(LIVE_KEY, null);
    if (!v || !/^[1-9]\d{9}$/.test(v.id) || !/^[a-z0-9]{16}$/.test(v.k)) {
      const b = crypto.getRandomValues(new Uint8Array(26));
      v = { id: Array.from(b.slice(0, 10), (x, i) => i ? x % 10 : 1 + x % 9).join(''),
        k: Array.from(b.slice(10), x => 'abcdefghijkmnpqrstuvwxyz23456789'[x & 31]).join('') };
      GM_setValue(LIVE_KEY, v);
    }
    return v;
  }
  function dbFetch(path, o) {
    const c = new AbortController(), t = setTimeout(() => c.abort(), 12000);
    return fetch(DB + path, Object.assign({ signal: c.signal, credentials: 'omit' }, o)).finally(() => clearTimeout(t));
  }
  // Panel nie widzi window.Engine, więc nick bierzemy przez mały wstrzyknięty skrypt, który wpisuje go do atrybutu <html>.
  let nickInjected = false;
  function nickBridge() {
    if (nickInjected) return; nickInjected = true;
    inject('(function(){function u(){try{var d=window.Engine&&Engine.hero&&Engine.hero.d,n=d&&d.nick,k=d&&d.account;if(k)document.documentElement.setAttribute(\'data-mdl-konto\',String(k));if(n)document.documentElement.setAttribute(\'data-mdl-nick\',String(n))}catch(e){}}setInterval(u,5000);u()})();');
  }
  // Dodatek z polem „owner” widać w panelu tylko na tym jednym koncie (i nie u kogoś, kto gra na nim jako zastępca).
  const forMe = a => { if (!a.owner) return true; const o = String(a.owner), k = (document.cookie.match(/(?:^|;\s*)mdl_konta=([^;]*)/) || [])[1] || '';
    return document.documentElement.getAttribute('data-mdl-konto') === o && !k.split('.').includes('s' + o); };
  let shownOwn = null;
  const ownCheck = () => { nickBridge(); const v = ((manifest && manifest.addons) || []).filter(a => a.owner && forMe(a)).length; if (v !== shownOwn) { shownOwn = v; if (isOpen()) render(); } };
  const myNick = () => { const n = document.documentElement.getAttribute('data-mdl-nick') || ''; return n ? n.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 24) : ''; };

  // Zamknięcie gry: od razu zapisujemy „wyszedł” (bez nicku), żeby nie wisieć na liście jeszcze 4 minuty. Po zwykłym odświeżeniu
  // strony nowy zapis „jest” idzie kilka sekund później, dlatego „wyszedł” liczy się dopiero po 15 sekundach.
  window.addEventListener('pagehide', () => {
    if (!live.sentAt) return; const me = liveId(), t = { '.sv': 'timestamp' }; live.tryAt = 0; live.nk = '';
    try { navigator.sendBeacon(DB + '/.json?x-http-method-override=PATCH&print=silent', JSON.stringify({ ['k/online/' + me.id]: { k: me.k, t }, ['a/online/' + me.id]: { a: 'off', t } })); } catch (e) { /* zniknie samo po 4 minutach */ }
  });
  const here = (v, srv) => !!v && srv - v.t < (v.a === 'off' ? 15000 : 240000);

  const isOpen = () => !!win && win.style.display === 'flex';
  async function liveTick() {
    ownCheck(); if (live.busy) return;
    const now = Date.now(), active = injected.size > 0, nk = myNick();
    const send = active && (now - live.tryAt >= 90000 || (!!nk && nk !== live.nk)),      // nowy nick (gra właśnie się wczytała) wysyłamy od razu
      read = isOpen() && !document.hidden && now - live.readAt >= 30000;
    if (!send && !read) return;
    live.busy = true;
    try {
      const me = liveId();
      if (send) {
        live.tryAt = now; live.nk = nk;
        const t = { '.sv': 'timestamp' };
        const a = { a: 'on', t }; if (nk) a.n = nk;
        const put = x => dbFetch('/.json?print=silent', { method: 'PATCH',
          body: JSON.stringify({ ['k/online/' + me.id]: { k: me.k, t }, ['a/online/' + me.id]: x }) });
        let res = await put(a);
        if (!res.ok && a.n) res = await put({ a: 'on', t });      // reguły bazy bez pola z nickiem: licznik ma działać mimo to
        if (res.ok) live.sentAt = Date.now();
      }
      if (read) {
        live.readAt = now;
        const res = await dbFetch('/a/online.json');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const j = await res.json() || {}, mine = j[me.id];
        // czas liczymy zegarem bazy (z własnego wpisu), bo zegar w komputerze może się spieszyć albo spóźniać
        const srv = mine && live.sentAt ? mine.t + (Date.now() - live.sentAt) : Date.now();
        live.n = Object.values(j).filter(v => here(v, srv)).length;
        showLive();
      }
    } catch (e) { if (read) { live.n = null; showLive(); } }
    live.busy = false;
  }
  function showLive() {
    const e = win && win.querySelector('.onl');
    if (!e) return;
    const n = live.n, d = n % 10, h = n % 100;
    e.style.display = n ? '' : 'none';
    e.textContent = n + (win.classList.contains('nar') ? '' : n === 1 ? ' osoba' : d > 1 && d < 5 && (h < 12 || h > 14) ? ' osoby' : ' osób') + ' online';
  }

  // Okno wisi w tej samej warstwie co okna gry – nad mapą, ekwipunkiem i paskami. W polu samej mapy boczne kolumny by je przycinały.
  function attach() {
    const home = document.querySelector('.alerts-layer') || document.querySelector('.game-layer');
    if (home && win.parentElement !== home) home.appendChild(win);
  }
  // obszar całej gry w układzie okna (gra bywa przeskalowana na telefonach)
  function gameBox() {
    const o = win.offsetParent || win.parentElement, a = o.getBoundingClientRect(), sc = a.width / o.offsetWidth || 1;
    const b = (document.querySelector('.game-window-positioner') || o).getBoundingClientRect();
    const l = Math.max(0, b.left), t = Math.max(0, b.top), r = Math.min(innerWidth, b.right), d = Math.min(innerHeight, b.bottom);
    return { l: (l - a.left) / sc, t: (t - a.top) / sc, w: (r - l) / sc, h: (d - t) / sc };
  }
  // przesuwanie najdalej do krawędzi gry – całe okno zostaje zawsze widoczne
  function moveTo(x, y) {
    const g = gameBox();
    win.style.left = Math.round(Math.max(g.l, Math.min(x, g.l + g.w - win.offsetWidth))) + 'px';
    win.style.top = Math.round(Math.max(g.t, Math.min(y, g.t + g.h - win.offsetHeight))) + 'px';
  }

  function toggleWin() {
    if (win.style.display === 'flex') { win.style.display = 'none'; return; }
    attach();
    win.style.display = 'flex';
    liveTick();
    render();
    const g = gameBox();                                   // zawsze otwiera się na środku gry
    moveTo(g.l + (g.w - win.offsetWidth) / 2, g.t + (g.h - win.offsetHeight) / 2);
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  let selected = null, detScroll = 0;                             // dodatek pokazany po prawej

  // Zwykły dodatek: lista jak dotąd. Gdy ustawienia mają „group”, każda grupa dostaje swój nagłówek i ramkę, a w niej:
  // short/tip = krótszy napis i opis (label/hint widzą starsze wersje panelu), options = wybór z listy, range = suwak,
  // need = przygaś, gdy inne ustawienie jest wyłączone.
  function settingsBox(a) {
    const meta = metaOf(a), cur = settingsFor(a.id, meta), box = el('div', 'set'), rows = [];
    const parts = []; meta.settings.forEach(st => { const g = st.group || ''; let p = parts.find(x => x.g === g); if (!p) parts.push(p = { g, l: [] }); p.l.push(st); });
    const plain = parts.length === 1 && !parts[0].g; if (plain) box.appendChild(el('div', 'h', 'Ustawienia')); else box.classList.add('gset');
    const show = () => rows.forEach(([st, w]) => w.classList.toggle('dim', !!st.need && !cur[st.need]));
    const save = (st, v) => {
      cur[st.key] = v; userSettings[a.id] = Object.assign({}, userSettings[a.id], { [st.key]: v });
      GM_setValue(SETTINGS_KEY, userSettings); pushSettings(a.id, meta); show(); // działa od razu, bez odświeżania
    };
    parts.forEach(p => {
      const sec = el('div', 'sec'); box.appendChild(sec); if (p.g) sec.appendChild(el('div', 'h', p.g));
      p.l.forEach(st => {
        const w = el('div', 'one'), r = el('label'), name = el('span', null, (!plain && st.short) || st.label || st.key); let inp;
        if (st.type === 'checkbox') {
          inp = el('input'); inp.type = 'checkbox'; inp.checked = !!cur[st.key];
          if (plain) r.append(inp, name); else { inp.className = 'sw2'; r.append(name, inp); }
          inp.addEventListener('change', () => save(st, inp.checked));
        } else if (st.options) {
          inp = el('select'); const l = st.options.slice(), now = cur[st.key] == null ? l[0][0] : cur[st.key];
          if (!l.some(o => o[0] === now)) l.push([now, now + (st.unit ? ' ' + st.unit : '')]);       // własna wartość wpisana w starszej wersji zostaje na liście
          l.forEach(([v, t]) => { const o = el('option', null, t); o.value = String(v); o.selected = v === now; inp.appendChild(o); });
          inp.addEventListener('change', () => { const o = l.find(q => String(q[0]) === inp.value); if (o) save(st, o[0]); });
          r.append(name, inp);
        } else {
          inp = el('input'); inp.type = st.range ? 'range' : 'number';
          if (st.min != null) inp.min = st.min;
          if (st.max != null) inp.max = st.max;
          inp.step = st.step || 1; inp.value = cur[st.key] != null ? cur[st.key] : '';
          const u = el('em', 'unit' + (st.range ? ' val' : ''), st.range ? inp.value + (st.unit || '') : st.unit || ''); u.style.fontStyle = 'normal'; r.append(name, inp, u);
          if (st.range) inp.addEventListener('input', () => { u.textContent = inp.value + (st.unit || ''); });
          inp.addEventListener('change', () => {
            let v = Number(inp.value); if (!isFinite(v)) v = st.default;
            if (st.min != null) v = Math.max(st.min, v);
            if (st.max != null) v = Math.min(st.max, v);
            inp.value = v; save(st, v);
          });
        }
        w.appendChild(r); const h = plain ? st.hint : st.tip; if (h) w.appendChild(el('div', 'hint', h));
        sec.appendChild(w); rows.push([st, w]);
      });
    });
    show(); return box;
  }

  // Ikona i grupa przychodzą z listy na GitHubie, więc nowe dodatki nie wymagają aktualizacji loadera.
  // Ikona to sam kształt (ścieżka SVG); bez niej dodatek dostaje pierwszą literę nazwy.
  const GROUPS = ['E2 i łupy', 'Postać i mapa', 'Przedmioty'], OTHER = 'Inne';
  // dopisek w tytule („(nowy)”, „(testowy)”) na pomarańczowo, reszta tytułu bez zmian
  function titled(node, text) {
    String(text || '').split(/(\((?:nowy|nowe|testowy|TESTOWY[^()]*)\))/).forEach(t => {
      if (/^\(TESTOWY/.test(t)) { const q = el('span', 'tst', t); q.style.setProperty('color', '#ff4b3e', 'important'); node.appendChild(q); return; }      // ostrzeżenie na czerwono, na liście w drugim wierszu
      if (!/^\((?:nowy|nowe|testowy)\)$/.test(t)) { if (t) node.appendChild(document.createTextNode(t)); return; }
      const m = el('span', null, t); m.style.setProperty('color', '#ff9a2e', 'important'); node.appendChild(m);
    });
    return node;
  }
  function putIcon(box, a) {
    if (typeof a.icon === 'string' && /^[MmLlHhVvCcSsQqTtAaZz0-9\s.,-]{3,600}$/.test(a.icon)) {
      const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
      Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }).forEach(([k, v]) => svg.setAttribute(k, v));
      path.setAttribute('d', a.icon);
      svg.appendChild(path);
      box.appendChild(svg);
    } else box.textContent = String(a.name || '?').trim().charAt(0).toUpperCase();
    return box;
  }
  function stateOf(a) {
    const st = status[a.id];
    if (!isOn(a.id, a.def)) return st && !/^błąd/.test(st) ? ['wyłączy się po odświeżeniu', 'warn'] : ['wyłączony', ''];
    if (!st) return ['zadziała po odświeżeniu', 'warn'];
    return [st, st === 'działa' ? 'ok' : st === 'z zapasu' ? 'warn' : 'err'];
  }

  let query = '';
  function applyFilter() {
    if (!win) return;
    const q = query.trim().toLowerCase();
    let shown = 0;
    win.querySelectorAll('.grp').forEach(g => {
      let n = 0;
      g.querySelectorAll('.it').forEach(c => {
        const ok = !q || c.dataset.search.includes(q);
        c.style.display = ok ? '' : 'none';
        if (ok) n++;
      });
      g.style.display = n ? '' : 'none';
      shown += n;
    });
    const e = win.querySelector('.empty');
    if (e) e.style.display = shown ? 'none' : '';
  }

  function render() {
    if (!win) return;
    const hadFocus = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('mdl-q');
    const oldList = win.querySelector('.lst'), scroll = oldList ? oldList.scrollTop : 0;
    const list = manifest ? (manifest.addons || []).slice() :
      Object.keys(cache).filter(id => cache[id].meta).map(id => Object.assign({ id, version: cache[id].version }, cache[id].meta));
    for (let i = list.length - 1; i >= 0; i--) if (!forMe(list[i])) list.splice(i, 1);
    if (!list.some(a => a.id === selected)) selected = list.length ? (list.find(a => isOn(a.id, a.def)) || list[0]).id : null;
    const host = win.offsetParent || win.parentElement;
    win.classList.toggle('nar', !!host && host.clientWidth > 0 && host.clientWidth < 560);
    win.textContent = '';

    const h = el('div', 'hd');
    h.dataset.drag = '1';
    const ti = el('div', 'ti');
    ti.innerHTML = '<b>B</b>RACHIO · DODATKI';
    h.appendChild(ti);
    const onl = el('span', 'onl');
    onl.title = 'Tyle osób ma teraz włączoną grę z tymi dodatkami.';
    h.appendChild(onl);
    const nOn = list.filter(a => isOn(a.id, a.def)).length;
    h.appendChild(el('span', 'cnt', win.classList.contains('nar') ? nOn + '/' + list.length : nOn + ' z ' + list.length + ' włączonych'));
    const x = el('span', 'x', '✕');
    x.dataset.act = 'close';
    h.appendChild(x);
    win.appendChild(h);
    if (updateTo) {
      const u = el('div', 'upd');
      u.appendChild(el('span', null, 'Nowa wersja loadera: ' + updateTo + ' (masz ' + MY_VERSION + ')'));
      const ub = el('span', 'u', 'Aktualizuj');
      ub.dataset.act = 'update';
      u.appendChild(ub);
      win.appendChild(u);
    }

    const cols = el('div', 'cols'), left = el('div', 'left');
    const q = el('input', 'mdl-q');
    q.type = 'text';
    q.placeholder = 'Szukaj dodatku…';
    q.value = query;
    q.addEventListener('input', () => { query = q.value; applyFilter(); });
    left.appendChild(q);
    const lst = el('div', 'lst');
    if (manifestError) lst.appendChild(el('div', 'note', 'Nie udało się pobrać listy z GitHuba (' + manifestError + '). Działają kopie zapasowe.'));
    else if (!manifest) lst.appendChild(el('div', 'note', 'Wczytywanie listy…'));

    // grupy w stałej kolejności; nieznane grupy z listy i dodatki bez grupy na końcu
    const names = GROUPS.slice();
    list.forEach(a => { if (a.group && !names.includes(a.group)) names.push(a.group); });
    names.push(OTHER);
    names.forEach(name => {
      const mine = list.filter(a => (a.group || OTHER) === name);
      if (!mine.length) return;
      const g = el('div', 'grp');
      g.appendChild(el('div', 'gr', name));
      mine.forEach(a => {
        const on = isOn(a.id, a.def), st = stateOf(a);
        const it = el('div', 'it' + (on ? ' on' : '') + (a.id === selected ? ' sel' : ''));
        it.dataset.search = (a.name + ' ' + (a.description || '')).toLowerCase();
        it.dataset.act = 'pick'; it.dataset.id = a.id; it.title = a.name;
        it.appendChild(putIcon(el('div', 'ic'), a));
        it.appendChild(titled(el('div', 'nm'), a.short || a.name));
        if (st[1] === 'err' || st[1] === 'warn') { const b = el('div', 'bad ' + st[1]); b.title = st[0]; it.appendChild(b); }
        const sw = el('div', 'sw' + (on ? ' on' : ''));
        sw.dataset.act = 'toggle'; sw.dataset.id = a.id; sw.title = on ? 'Wyłącz' : 'Włącz';
        it.appendChild(sw);
        g.appendChild(it);
      });
      lst.appendChild(g);
    });
    lst.appendChild(el('div', 'empty', 'Nie ma takiego dodatku'));
    left.appendChild(lst);
    cols.appendChild(left);

    const det = el('div', 'det'), a = list.find(z => z.id === selected);
    if (a) {
      const top = el('div', 'top'), inf = el('div'), st = stateOf(a);
      top.appendChild(putIcon(el('div', 'big'), a));
      inf.appendChild(titled(el('div', 'n'), a.name));
      inf.appendChild(el('div', 's ' + st[1], st[0] + ' · wersja ' + a.version));
      top.appendChild(inf);
      det.appendChild(top);
      if (a.description) det.appendChild(el('div', 'd', a.description));
      if (a.warning) det.appendChild(el('div', 'w', a.warning));   // np. „Na własną odpowiedzialność”
      if ((a.settings || []).length) det.appendChild(settingsBox(a));
      else det.appendChild(el('div', 'mut', 'Ten dodatek nie ma tu ustawień.'));
    }
    det.addEventListener('scroll', () => { detScroll = det.scrollTop; });
    cols.appendChild(det);
    win.appendChild(cols);
    if (changed) {
      const f = el('div', 'f');
      f.appendChild(el('span', null, 'Zmiany zadziałają po odświeżeniu gry.'));
      const r = el('span', 'r', 'Odśwież grę');
      r.dataset.act = 'reload';
      f.appendChild(r);
      win.appendChild(f);
    }
    showLive();
    applyFilter();
    lst.scrollTop = scroll;
    det.scrollTop = detScroll;
    if (hadFocus) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  }

  loadAddons();
  if (IS_TOP && !IS_MAIN_SITE) {
    const wait = setInterval(() => { if (build()) clearInterval(wait); }, 500);
  }
})();
