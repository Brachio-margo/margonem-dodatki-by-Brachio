// ==UserScript==
// @name         Margonem – Dodatki (loader)
// @namespace    brachio.nubes
// @version      1.16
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
    return Object.assign(out, userSettings[id] || {});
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
      mainSite: !!a.mainSite, gm: !!a.gm, connect: a.connect || [], settings: a.settings || [] };
  }

  async function loadAddons() {
    // 1. lista z GitHuba. Dodatki startowe (np. relog) czekają na nią najwyżej 2 s – dzięki temu nowa wersja
    //    działa już po pierwszym odświeżeniu. Gdy GitHub nie zdąży, ruszają od razu z zapasu.
    const manifestP = get(BASE + 'manifest.json?t=' + Date.now())
      .then(t => JSON.parse(t))
      .catch(e => { manifestError = e.message; return null; });
    const TIMEOUT = {};
    const first = await Promise.race([manifestP, new Promise(r => setTimeout(() => r(TIMEOUT), 2000))]);
    if (first === TIMEOUT) {
      for (const id in cache) {
        const c = cache[id];
        if (enabled[id] && c.meta && c.meta.runAt === 'start' && appliesHere(c.meta)) run(id, c.meta, c.code);
      }
      manifest = await manifestP;
    } else manifest = first;
    checkLoaderUpdate();

    // 2. aktualna lista (albo zapas, gdy GitHub nie odpowiada)
    const list = manifest ? (manifest.addons || []) :
      Object.keys(cache).map(id => Object.assign({ id, version: cache[id].version }, cache[id].meta));

    const later = [];
    for (const a of list) {
      if (!enabled[a.id]) continue;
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
    #mdl-win { position:absolute; z-index:2001; pointer-events:auto; width:360px; max-width:calc(100% - 8px); max-height:72%;
      flex-direction:column; box-sizing:border-box; background:rgba(0,0,0,.86); border-radius:7px;
      box-shadow:rgb(8,47,61) 0 0 0 1px, rgb(8,47,61) 0 0 6px 2px, 0 6px 18px rgba(0,0,0,.6);
      color:#ddd; font:11px/1.3 Arimo, Calibri, Segoe, "Segoe UI", Arial, sans-serif; text-shadow:1px 1px 1px #000; display:none; }
    #mdl-win * { box-sizing:border-box; }
    #mdl-win .hd { position:relative; flex:none; height:26px; cursor:move; user-select:none; text-align:center;
      font:700 10px/26px "Trajan Pro", Georgia, serif; letter-spacing:1px; color:#fff;
      border-bottom:1px solid rgba(8,47,61,.9); background:linear-gradient(rgba(8,47,61,.55), rgba(8,47,61,.15)); border-radius:7px 7px 0 0; }
    #mdl-win .hd b { color:#f0c75e; }
    #mdl-win .hd .x { position:absolute; right:9px; top:0; cursor:pointer; color:#aaa; font:14px/26px Arial, sans-serif; }
    #mdl-win .hd .x:hover { color:#fff; }
    #mdl-win .bar { flex:none; display:flex; gap:5px; padding:6px 7px; }
    #mdl-win .bar input { flex:1; min-width:0; height:24px; padding:0 8px; color:#fff; font:11px Arimo, Arial, sans-serif; text-align:center;
      background:rgba(255,255,255,.04); border:0; border-radius:5px; outline:none; box-shadow:rgba(8,47,61,.9) 0 0 0 1px inset; }
    #mdl-win .bar input:focus { box-shadow:rgb(30,110,130) 0 0 0 1px inset, rgba(30,110,130,.5) 0 0 6px; }
    #mdl-win .bar input::placeholder { color:#777; }
    #mdl-win .cnt { flex:none; min-width:24px; height:24px; padding:0 5px; border-radius:5px; text-align:center; font:bold 11px/24px Arimo, Arial, sans-serif;
      color:#5ec8ff; background:rgba(8,47,61,.6); box-shadow:rgba(30,110,130,.8) 0 0 0 1px inset; }
    #mdl-win .lst { flex:1; overflow-y:auto; padding:0 7px 7px; display:flex; flex-direction:column; gap:5px;
      scrollbar-width:thin; scrollbar-color:rgb(30,110,130) rgba(255,255,255,.04); }
    #mdl-win .lst::-webkit-scrollbar { width:7px; } #mdl-win .lst::-webkit-scrollbar-thumb { background:rgb(30,110,130); border-radius:4px; }
    #mdl-win .upd { flex:none; display:flex; justify-content:space-between; align-items:center; gap:8px; margin:6px 7px 0; padding:5px 8px;
      border-radius:5px; background:rgba(198,40,40,.22); box-shadow:rgba(255,59,59,.6) 0 0 0 1px inset; color:#ff8a80; font-weight:bold; }
    #mdl-win .card { border-radius:5px; background:rgba(255,255,255,.035); box-shadow:rgba(8,47,61,.9) 0 0 0 1px inset; transition:background .15s; }
    #mdl-win .card:hover { background:rgba(255,255,255,.06); }
    #mdl-win .card.on { box-shadow:rgba(94,200,255,.3) 0 0 0 1px inset; }
    #mdl-win .card .top { display:flex; align-items:center; gap:8px; padding:6px 7px; }
    #mdl-win .ico { flex:none; width:30px; height:30px; border-radius:5px; cursor:pointer; display:flex; align-items:center; justify-content:center;
      color:#666; background:rgba(255,255,255,.05); box-shadow:rgba(255,255,255,.12) 0 0 0 1px inset; transition:all .15s; }
    #mdl-win .ico svg { width:17px; height:17px; }
    #mdl-win .ico:hover { color:#aaa; box-shadow:rgba(255,255,255,.3) 0 0 0 1px inset; }
    #mdl-win .card.on .ico { color:#5ec8ff; background:rgba(30,110,170,.35); box-shadow:rgba(94,200,255,.75) 0 0 0 1px inset, 0 0 8px rgba(94,200,255,.35); }
    #mdl-win .inf { flex:1; min-width:0; }
    #mdl-win .n { color:#fff; font-weight:bold; text-transform:uppercase; letter-spacing:.3px; }
    #mdl-win .card:not(.on) .n { color:#bbb; }
    #mdl-win .v { color:#777; font-weight:normal; text-transform:none; margin-left:4px; font-size:10px; }
    #mdl-win .d { color:#999; margin-top:1px; }
    #mdl-win .w { color:#ff3b3b; font-weight:bold; margin-top:2px; }
    #mdl-win .s { margin-top:2px; font-size:10px; font-weight:bold; }
    #mdl-win .s.ok { color:#5ec8ff; } #mdl-win .s.err { color:#ff7070; } #mdl-win .s.warn { color:#FFE14D; } #mdl-win .s.off { color:#777; }
    #mdl-win .gear { flex:none; width:24px; height:24px; border-radius:5px; cursor:pointer; display:flex; align-items:center; justify-content:center;
      color:#bbb; background:rgba(255,255,255,.06); box-shadow:rgba(255,255,255,.15) 0 0 0 1px inset; }
    #mdl-win .gear svg { width:13px; height:13px; }
    #mdl-win .gear:hover { color:#fff; background:rgba(8,47,61,.8); }
    #mdl-win .gear.on { color:#5ec8ff; box-shadow:rgba(94,200,255,.75) 0 0 0 1px inset; background:rgba(30,110,170,.3); }
    #mdl-win .gear.none { opacity:.25; cursor:default; pointer-events:none; }
    #mdl-win .set { margin:0 7px 7px 45px; padding:5px 8px; border-radius:5px; background:rgba(0,0,0,.45); box-shadow:rgba(94,200,255,.35) 0 0 0 1px inset; }
    #mdl-win .set .row { display:flex; align-items:center; gap:6px; margin:4px 0 1px; }
    #mdl-win .set .row span { flex:1; color:#ddd; }
    #mdl-win .set input[type=number] { width:60px; height:20px; background:rgba(255,255,255,.05); color:#fff; border:0; border-radius:4px; padding:0 5px;
      box-shadow:rgba(30,110,130,.9) 0 0 0 1px inset; outline:none; font:11px Arimo, Arial, sans-serif; }
    #mdl-win .set input[type=checkbox] { width:13px; height:13px; accent-color:#2f8fd0; cursor:pointer; }
    #mdl-win .set .unit { color:#999; font-size:10px; flex:0 0 auto; }
    #mdl-win .set .hint { color:#888; font-size:10px; margin-bottom:3px; }
    #mdl-win .empty { color:#777; text-align:center; padding:12px 0; }
    #mdl-win .f { flex:none; display:flex; align-items:center; justify-content:space-between; gap:8px; margin:0 7px 7px; padding:5px 8px;
      border-radius:5px; color:#FFA500; background:rgba(255,165,0,.1); box-shadow:rgba(255,165,0,.5) 0 0 0 1px inset; }
    #mdl-win .r { flex:none; padding:3px 10px; border-radius:4px; cursor:pointer; color:#fff; font-weight:bold;
      background:rgba(30,110,170,.8); box-shadow:rgba(94,200,255,.6) 0 0 0 1px inset; }
    #mdl-win .r:hover { background:rgba(40,140,210,.9); }
    #mdl-win .tip { flex:none; color:#666; font-size:9px; text-align:center; padding:0 7px 5px; }
  `;

  let btn, win, winDrag = null, winMoved = false;

  function build() {
    const L = document.querySelector('.game-layer');
    if (!L || !document.head) return false;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    btn = document.createElement('div'); btn.id = 'mdl-btn';
    win = document.createElement('div'); win.id = 'mdl-win';
    L.appendChild(win);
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
          enabled[id] = !enabled[id]; GM_setValue(ENABLED_KEY, enabled); changed = true; render();
        }
        else if (act.dataset.act === 'gear') {
          const id = act.dataset.id;
          if (openSettings.has(id)) openSettings.delete(id); else openSettings.add(id);
          render();
        }
      }, true));
    // przesuwanie okna za nagłówek (miejsce zapamiętane do końca sesji gry)
    window.addEventListener('pointermove', e => {
      if (!winDrag) return;
      const p = win.parentElement.getBoundingClientRect();
      const sc = win.getBoundingClientRect().width / win.offsetWidth || 1;
      const l = winDrag.l + (e.clientX - winDrag.x) / sc, t = winDrag.t + (e.clientY - winDrag.y) / sc;
      win.style.left = Math.round(Math.max(0, Math.min(l, p.width / sc - 60))) + 'px';
      win.style.top = Math.round(Math.max(0, Math.min(t, p.height / sc - 30))) + 'px';
      winMoved = true;
    }, true);
    const endDrag = () => { winDrag = null; };
    window.addEventListener('pointerup', endDrag, true);
    window.addEventListener('pointercancel', endDrag, true);
    render();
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

  function toggleWin() {
    if (win.style.display === 'flex') { win.style.display = 'none'; return; }
    win.style.display = 'flex';
    render();
    if (winMoved) return; // okno przesunięte ręcznie – otwiera się tam, gdzie je zostawiono
    const a = anchor(), p = (win.offsetParent || win.parentElement).getBoundingClientRect();
    const b = a ? a.getBoundingClientRect() : { left: p.left + 8, top: p.top + 12, bottom: p.top + 36 };
    win.style.left = Math.max(4, Math.round(Math.min(b.left - p.left, p.width - win.offsetWidth - 4))) + 'px';
    // kafelek w dolnej części ekranu – okno otwiera się nad nim
    const below = Math.round(b.bottom - p.top + 4), above = Math.round(b.top - p.top - win.offsetHeight - 4);
    win.style.top = Math.max(4, b.top > p.top + p.height / 2 ? above : below) + 'px';
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const openSettings = new Set();

  function settingsBox(a) {
    const meta = metaOf(a);
    const cur = settingsFor(a.id, meta);
    const box = el('div', 'set');
    meta.settings.forEach(st => {
      const r = el('div', 'row');
      r.appendChild(el('span', null, st.label || st.key));
      const inp = el('input');
      if (st.type === 'checkbox') {
        inp.type = 'checkbox';
        inp.checked = !!cur[st.key];
      } else {
        inp.type = 'number';
        if (st.min != null) inp.min = st.min;
        if (st.max != null) inp.max = st.max;
        inp.step = st.step || 1;
        inp.value = cur[st.key] != null ? cur[st.key] : '';
      }
      inp.addEventListener('change', () => {
        let v = st.type === 'checkbox' ? inp.checked : Number(inp.value);
        if (st.type !== 'checkbox') {
          if (!isFinite(v)) v = st.default;
          if (st.min != null) v = Math.max(st.min, v);
          if (st.max != null) v = Math.min(st.max, v);
          inp.value = v;
        }
        userSettings[a.id] = Object.assign({}, userSettings[a.id], { [st.key]: v });
        GM_setValue(SETTINGS_KEY, userSettings);
        pushSettings(a.id, meta); // działa od razu, bez odświeżania
      });
      r.appendChild(inp);
      if (st.unit) r.appendChild(el('span', 'unit', st.unit));
      box.appendChild(r);
      if (st.hint) box.appendChild(el('div', 'hint', st.hint));
    });
    return box;
  }

  // ikonki dodatków (kolor = włączony/wyłączony); nieznany dodatek dostaje pierwszą literę nazwy
  const ICONS = {
    'e2-timer': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M9 2h6M12 2v3"/></svg>',
    'relog': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h13l-3-3M20 16H7l3 3"/><circle cx="20" cy="8" r="1.2" fill="currentColor"/><circle cx="4" cy="16" r="1.2" fill="currentColor"/></svg>',
    'minutnik-ll': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2h12M6 22h12M7 2v4l5 6-5 6v4M17 2v4l-5 6 5 6v4"/></svg>',
    'skip-dialog': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 5l9 7-9 7zM12 5l9 7-9 7z"/></svg>',
    'tytani-pasek': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 18h18l-1.5-10-4.5 4-3-7-3 7-4.5-4z"/><rect x="3" y="19.5" width="18" height="2" rx="1"/></svg>',
  };
  const GEAR = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.4 13a7.6 7.6 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.3 7.3 0 0 0-1.7-1L15 3h-4l-.4 2.7a7.3 7.3 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.6 7.6 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.3 7.3 0 0 0 1.7 1L11 21h4l.4-2.7a7.3 7.3 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" transform="translate(-1 0)"/></svg>';

  let query = '';
  function applyFilter() {
    if (!win) return;
    const q = query.trim().toLowerCase();
    let shown = 0;
    win.querySelectorAll('.card').forEach(c => {
      const ok = !q || c.dataset.search.includes(q);
      c.style.display = ok ? '' : 'none';
      if (ok) shown++;
    });
    const e = win.querySelector('.empty');
    if (e) e.style.display = shown ? 'none' : '';
  }

  function render() {
    if (!win) return;
    const hadFocus = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('mdl-q');
    const oldList = win.querySelector('.lst'), scroll = oldList ? oldList.scrollTop : 0;
    win.textContent = '';
    const h = el('div', 'hd');
    h.dataset.drag = '1';
    h.innerHTML = '<b>B</b>RACHIO · DODATKI';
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

    const list = manifest ? (manifest.addons || []) :
      Object.keys(cache).filter(id => cache[id].meta).map(id => Object.assign({ id, version: cache[id].version }, cache[id].meta));

    // wyszukiwarka i liczba dodatków (jak w vaddonz)
    const bar = el('div', 'bar');
    const q = el('input', 'mdl-q');
    q.type = 'text';
    q.placeholder = 'Szukaj dodatku…';
    q.value = query;
    q.addEventListener('input', () => { query = q.value; applyFilter(); });
    bar.appendChild(q);
    const cnt = el('span', 'cnt', String(list.length));
    cnt.title = 'Włączone: ' + list.filter(a => enabled[a.id]).length + ' z ' + list.length;
    bar.appendChild(cnt);
    win.appendChild(bar);

    const lst = el('div', 'lst');
    if (manifestError) lst.appendChild(el('div', 's warn', 'Nie udało się pobrać listy z GitHuba (' + manifestError + '). Działają kopie zapasowe.'));
    else if (!manifest) lst.appendChild(el('div', 's warn', 'Wczytywanie listy…'));

    for (const a of list) {
      const on = !!enabled[a.id];
      const card = el('div', 'card' + (on ? ' on' : ''));
      card.dataset.search = (a.name + ' ' + (a.description || '')).toLowerCase();
      const top = el('div', 'top');
      const ico = el('div', 'ico');
      ico.title = on ? 'Kliknij, żeby wyłączyć' : 'Kliknij, żeby włączyć';
      if (ICONS[a.id]) ico.innerHTML = ICONS[a.id];
      else { ico.textContent = String(a.name || '?').trim().charAt(0).toUpperCase(); ico.style.font = 'bold 14px Georgia, serif'; }
      ico.dataset.act = 'toggle';
      ico.dataset.id = a.id;
      top.appendChild(ico);
      const inf = el('div', 'inf');
      const n = el('div', 'n', a.name);
      n.appendChild(el('span', 'v', 'v' + a.version));
      inf.appendChild(n);
      if (a.description) inf.appendChild(el('div', 'd', a.description));
      if (a.warning) inf.appendChild(el('div', 'w', a.warning));   // np. „Na własną odpowiedzialność” na czerwono
      const st = status[a.id];
      if (!on) inf.appendChild(el('div', 's off', 'wyłączony'));
      else if (st) inf.appendChild(el('div', 's ' + (st === 'działa' ? 'ok' : st === 'z zapasu' ? 'warn' : 'err'), st));
      else inf.appendChild(el('div', 's warn', 'włączony – zadziała po odświeżeniu'));
      top.appendChild(inf);
      const settings = a.settings || [];
      const g = el('div', 'gear' + (settings.length ? (openSettings.has(a.id) ? ' on' : '') : ' none'));
      g.innerHTML = GEAR;
      g.title = settings.length ? 'Ustawienia' : 'Brak ustawień';
      g.dataset.act = 'gear';
      g.dataset.id = a.id;
      top.appendChild(g);
      card.appendChild(top);
      if (settings.length && openSettings.has(a.id)) card.appendChild(settingsBox(a));
      lst.appendChild(card);
    }
    lst.appendChild(el('div', 'empty', 'Brak dodatków pasujących do wyszukiwania'));
    win.appendChild(lst);
    if (changed) {
      const f = el('div', 'f');
      f.appendChild(el('span', null, 'Zmiany zadziałają po odświeżeniu gry.'));
      const r = el('span', 'r', 'Odśwież grę');
      r.dataset.act = 'reload';
      f.appendChild(r);
      win.appendChild(f);
    }
    win.appendChild(el('div', 'tip', 'Kliknij ikonkę, żeby włączyć lub wyłączyć dodatek · ⚙ – ustawienia'));
    applyFilter();
    lst.scrollTop = scroll;
    if (hadFocus) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  }

  loadAddons();
  if (IS_TOP && !IS_MAIN_SITE) {
    const wait = setInterval(() => { if (build()) clearInterval(wait); }, 500);
  }
})();
