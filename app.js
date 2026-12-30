'use strict';
(() => {
const VERSION = '1.1';

// ───────────────────────── помощники ─────────────────────────
const $ = id => document.getElementById(id);

function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) for (const k in props) {
    const v = props[k];
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of kids) if (c != null) e.append(c);
  return e;
}

const LS = {
  get(k, d) {
    try { const v = localStorage.getItem('dp_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; }
  },
  set(k, v) { try { localStorage.setItem('dp_' + k, JSON.stringify(v)); } catch (e) { /* переполнено */ } },
};

const STATUS = {
  new: { name: 'Новое', color: '#2563eb' },
  called: { name: 'Позвонил', color: '#f59e0b' },
  good: { name: 'Интересно', color: '#16a34a' },
  bad: { name: 'Не подходит', color: '#9ca3af' },
};
const TYPES = { house: 'Дом', land: 'Участок', other: 'Другое' };

const pad = n => String(n).padStart(2, '0');
function fmtDate(t) {
  const d = new Date(t);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const km = m => (m / 1000).toFixed(m < 10000 ? 1 : 0);

let toastT;
function toast(msg, action, ms) {
  const t = $('toast');
  t.textContent = msg;
  if (action) {
    t.append(el('u', { text: action.label }));
    t.onclick = () => { t.hidden = true; action.fn(); };
  } else t.onclick = null;
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { t.hidden = true; }, ms || (action ? 7000 : 3200));
}

// расстояние в метрах между {lat,lng}
function dist(a, b) {
  const kx = 111320 * Math.cos(a.lat * Math.PI / 180);
  return Math.hypot((a.lng - b.lng) * kx, (a.lat - b.lat) * 110540);
}
const distPts = (p, q) => dist({ lat: p[0], lng: p[1] }, { lat: q[0], lng: q[1] });

// ───────────────────────── база данных ─────────────────────────
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('dompoisk', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('ads', { keyPath: 'id' });
      d.createObjectStore('photos');   // id фото → ArrayBuffer (полный кадр)
      d.createObjectStore('thumbs');   // id фото → ArrayBuffer (миниатюра)
      d.createObjectStore('tracks', { keyPath: 'id' });
      d.createObjectStore('ways', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const reqP = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbAll = s => reqP(db.transaction(s).objectStore(s).getAll());
const dbGet = (s, k) => reqP(db.transaction(s).objectStore(s).get(k));
function dbTx(stores, fn) {
  return new Promise((res, rej) => {
    const t = db.transaction(stores, 'readwrite');
    t.oncomplete = () => res();
    t.onerror = t.onabort = () => rej(t.error || new Error('Ошибка записи'));
    fn(...[].concat(stores).map(s => t.objectStore(s)));
  });
}
const dbPut = (s, v, k) => dbTx(s, st => { if (k === undefined) st.put(v); else st.put(v, k); });
const dbDel = (s, k) => dbTx(s, st => { st.delete(k); });

// ───────────────────────── карта ─────────────────────────
const savedView = LS.get('view', null);
const map = L.map('map', { zoomControl: false, preferCanvas: true });
map.setView(savedView ? [savedView[0], savedView[1]] : [41.311, 69.28], savedView ? savedView[2] : 12);
map.attributionControl.setPrefix(false);

const tiles = {
  osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    { maxZoom: 20, maxNativeZoom: 19, attribution: '© OpenStreetMap' }),
  sat: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    { maxZoom: 20, maxNativeZoom: 18, attribution: '© Esri' }),
};
let layerName = LS.get('layer', 'osm');
tiles[layerName].addTo(map);
function setLayer(n) {
  map.removeLayer(tiles[layerName]);
  layerName = n; LS.set('layer', n);
  tiles[n].addTo(map);
  $('btnLayer').classList.toggle('on', n === 'sat');
}
$('btnLayer').classList.toggle('on', layerName === 'sat');
$('btnLayer').onclick = () => setLayer(layerName === 'osm' ? 'sat' : 'osm');

for (const [name, z] of [['streets', 410], ['tracks', 420], ['me', 430]]) {
  const p = map.createPane(name);
  p.style.zIndex = z;
  p.style.pointerEvents = 'none';
}
const lineOpt = (pane, color, weight, opacity) => ({ pane, color, weight, opacity, interactive: false, smoothFactor: 1.2 });
const uncLayer = L.polyline([], lineOpt('streets', '#ef4444', 4, 0.6)).addTo(map);
const covLayer = L.polyline([], lineOpt('streets', '#16a34a', 4, 0.85)).addTo(map);
const tracksLine = L.polyline([], lineOpt('tracks', '#2563eb', 5, 0.45)).addTo(map);
const liveLine = L.polyline([], lineOpt('tracks', '#2563eb', 5, 0.7)).addTo(map);
const meAcc = L.circle([0, 0], { pane: 'me', radius: 1, color: '#2563eb', weight: 1, fillOpacity: 0.1, interactive: false });
const meDot = L.circleMarker([0, 0], { pane: 'me', radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1, interactive: false });

let viewT;
map.on('moveend', () => {
  clearTimeout(viewT);
  viewT = setTimeout(() => {
    const c = map.getCenter();
    LS.set('view', [+c.lat.toFixed(5), +c.lng.toFixed(5), map.getZoom()]);
    updateCovChip();
  }, 400);
});

let follow = true;
function setFollow(v) { follow = v; $('btnLocate').classList.toggle('on', v); }
map.on('dragstart', () => setFollow(false));
$('btnLocate').onclick = () => {
  if (!lastFix) { toast('Нет сигнала GPS. Проверьте, что сайту разрешена геолокация.'); startGeo(); return; }
  setFollow(true);
  map.setView([lastFix.lat, lastFix.lng], Math.max(map.getZoom(), 16));
};
map.on('click', () => { if (openId) closeSheet(); });

// ───────────────────────── геолокация и трек ─────────────────────────
let lastFix = null;      // {lat,lng,acc,t}
let watchId = null;
let recording = LS.get('rec', true);
let showTrack = LS.get('showTrack', true);
let segs = [];           // сохранённые отрезки [{id, pts:[[lat,lng,tсек],…]}]
let cur = null;          // текущий отрезок
let curDirty = false;
let lastRec = null;      // последняя записанная точка
let todayM = 0;          // метров за сегодня
let geoErr = '';

function startGeo() {
  if (!navigator.geolocation) { geoErr = 'GPS недоступен'; updateGpsChip(); return; }
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(
    p => handleFix({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy || 999, t: Date.now() }),
    e => { geoErr = e.code === 1 ? 'Геолокация запрещена' : 'Нет сигнала GPS'; updateGpsChip(); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

function handleFix(fix) {
  const first = !lastFix;
  lastFix = fix; geoErr = '';
  const ll = [fix.lat, fix.lng];
  meDot.setLatLng(ll); meAcc.setLatLng(ll); meAcc.setRadius(Math.min(fix.acc, 300));
  if (first) { meAcc.addTo(map); meDot.addTo(map); }
  if (follow) {
    if (first && map.getZoom() < 15) map.setView(ll, 16);
    else map.panTo(ll, { animate: true, duration: 0.5 });
  }
  updateGpsChip();
  if (!recording || fix.acc > 35) return;
  if (lastRec) {
    const d = dist(lastRec, fix), dt = fix.t - lastRec.t;
    if (dt > 120000 || d > 500 || (dt > 20000 && d > 120)) endSeg();      // разрыв — новый отрезок
    else if (d < Math.max(8, fix.acc * 0.6)) return;                      // стоим на месте, дрожание GPS
  }
  addPoint(fix);
}

function addPoint(fix) {
  const pt = [+fix.lat.toFixed(6), +fix.lng.toFixed(6), Math.round(fix.t / 1000)];
  if (!cur) { cur = { id: fix.t, pts: [] }; liveLine.setLatLngs([]); }
  const prev = cur.pts[cur.pts.length - 1];
  cur.pts.push(pt); curDirty = true;
  liveLine.addLatLng([pt[0], pt[1]]);
  if (prev) {
    todayM += distPts(prev, pt);
    if (P) markSeg(prev, pt);
    updateRecChip();
  }
  lastRec = fix;
  if (cur.pts.length >= 400) {   // длинный отрезок режем, чтобы запись в базу оставалась быстрой
    const done = cur;
    flushCur();
    segs.push(done);
    cur = { id: Date.now(), pts: [pt] };
    drawTracks();
    liveLine.setLatLngs([[pt[0], pt[1]]]);
  }
}

function flushCur() {
  if (cur && curDirty && cur.pts.length > 1) {
    curDirty = false;
    dbPut('tracks', { id: cur.id, pts: cur.pts }).catch(() => { curDirty = true; });
  }
}
function endSeg() {
  if (cur) {
    flushCur();
    if (cur.pts.length > 1) segs.push(cur);
    cur = null;
    drawTracks();
    liveLine.setLatLngs([]);
  }
  lastRec = null;
}
function allSegs() { return cur && cur.pts.length > 1 ? segs.concat([cur]) : segs.slice(); }
function drawTracks() {
  tracksLine.setLatLngs(showTrack ? segs.map(s => s.pts.map(p => [p[0], p[1]])) : []);
  if (showTrack) { if (!map.hasLayer(liveLine)) liveLine.addTo(map); } else map.removeLayer(liveLine);
  const thin = !!P && showStreets;   // поверх раскраски улиц трек рисуем тонкой линией
  tracksLine.setStyle({ weight: thin ? 2 : 5, opacity: thin ? 0.8 : 0.45 });
  liveLine.setStyle({ weight: thin ? 2 : 5, opacity: thin ? 0.9 : 0.7 });
}
function totalTrackM() {
  let m = 0;
  for (const s of allSegs()) for (let i = 1; i < s.pts.length; i++) m += distPts(s.pts[i - 1], s.pts[i]);
  return m;
}

setInterval(() => { flushCur(); updateGpsChip(); }, 8000);

function updateGpsChip() {
  const c = $('chipGps');
  c.className = 'chip';
  const dot = el('span', { class: 'dot' });
  let text;
  if (geoErr) { c.classList.add('bad'); text = geoErr; }
  else if (!lastFix) text = 'GPS: ищу…';
  else if (Date.now() - lastFix.t > 20000) { c.classList.add('bad'); text = 'GPS: нет сигнала'; }
  else {
    c.classList.add(lastFix.acc <= 15 ? 'ok' : lastFix.acc <= 40 ? 'mid' : 'bad');
    text = `GPS ±${Math.round(lastFix.acc)} м`;
  }
  c.replaceChildren(dot, text);
}
function updateRecChip() {
  const c = $('chipRec');
  c.className = 'chip' + (recording ? ' rec' : '');
  c.replaceChildren(el('span', { class: 'dot' }), recording ? `Запись · ${km(todayM)} км` : 'Запись выключена');
}
function setRecording(v) {
  recording = v; LS.set('rec', v);
  if (!v) endSeg();
  updateRecChip(); keepAwake();
  $('optRec').checked = v;
}
$('chipRec').onclick = () => {
  setRecording(!recording);
  toast(recording ? 'Запись трека включена' : 'Запись трека выключена');
};

// не даём экрану гаснуть, пока идёт запись
let wakeLock = null;
async function keepAwake() {
  if (!recording || document.visibilityState !== 'visible') {
    if (wakeLock) { try { await wakeLock.release(); } catch (e) { /* уже снят */ } wakeLock = null; }
    return;
  }
  if (wakeLock || !('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) { wakeLock = null; }
}
document.addEventListener('click', () => { if (!wakeLock) keepAwake(); }, true);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { startGeo(); keepAwake(); scheduleSync(3000); }
  else flushCur();
});
window.addEventListener('pagehide', flushCur);

// ───────────────────────── улицы: проехал / не проехал ─────────────────────────
// Каждая улица режется на кусочки ≤ 20 м. Кусочек считается проеханным,
// если трек прошёл не дальше R метров от него и примерно вдоль него.
const KY = 110540;
let refLat = LS.get('refLat', null);
let KX = 111320 * Math.cos((refLat == null ? 41.3 : refLat) * Math.PI / 180);
const CELL = 40, R = 18, PIECE = 20;
let ways = [];            // [{id, name, pts:[[lat,lng],…]}]
let P = null;             // кусочки улиц
let covDirty = false;
let showStreets = LS.get('showStreets', true);

const cellKey = (x, y) => (Math.floor(x / CELL) + 1e6) * 4e6 + Math.floor(y / CELL) + 1e6;

function buildPieces() {
  if (!ways.length) { P = null; return; }
  const ax = [], ay = [], bx = [], by = [], way = [];
  ways.forEach((w, wi) => {
    for (let k = 1; k < w.pts.length; k++) {
      const x1 = w.pts[k - 1][1] * KX, y1 = w.pts[k - 1][0] * KY, x2 = w.pts[k][1] * KX, y2 = w.pts[k][0] * KY;
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len < 0.5) continue;
      const n = Math.ceil(len / PIECE);
      for (let j = 0; j < n; j++) {
        ax.push(x1 + (x2 - x1) * j / n); ay.push(y1 + (y2 - y1) * j / n);
        bx.push(x1 + (x2 - x1) * (j + 1) / n); by.push(y1 + (y2 - y1) * (j + 1) / n);
        way.push(wi);
      }
    }
  });
  const n = ax.length;
  P = {
    n, ax: Float64Array.from(ax), ay: Float64Array.from(ay), bx: Float64Array.from(bx), by: Float64Array.from(by),
    way: Int32Array.from(way), len: new Float32Array(n), cov: new Uint8Array(n), grid: new Map(),
  };
  for (let i = 0; i < n; i++) {
    P.len[i] = Math.hypot(P.bx[i] - P.ax[i], P.by[i] - P.ay[i]);
    const key = cellKey((P.ax[i] + P.bx[i]) / 2, (P.ay[i] + P.by[i]) / 2);
    const cell = P.grid.get(key);
    if (cell) cell.push(i); else P.grid.set(key, [i]);
  }
}

function markPoint(x, y, dx, dy, hasDir) {
  for (let ox = -CELL; ox <= CELL; ox += CELL) for (let oy = -CELL; oy <= CELL; oy += CELL) {
    const cell = P.grid.get(cellKey(x + ox, y + oy));
    if (!cell) continue;
    for (const i of cell) {
      if (P.cov[i]) continue;
      const px = P.bx[i] - P.ax[i], py = P.by[i] - P.ay[i], pl = P.len[i];
      if (hasDir && Math.abs(dx * px + dy * py) / pl < 0.4) continue;      // едем поперёк этой улицы
      let t = ((x - P.ax[i]) * px + (y - P.ay[i]) * py) / (pl * pl);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      if (Math.hypot(x - (P.ax[i] + px * t), y - (P.ay[i] + py * t)) <= R) { P.cov[i] = 1; covDirty = true; }
    }
  }
}
// отметить проеханное вдоль отрезка трека между двумя точками [lat,lng]
function markSeg(a, b) {
  const x1 = a[1] * KX, y1 = a[0] * KY, x2 = b[1] * KX, y2 = b[0] * KY;
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (len < 1) { markPoint(x2, y2, 0, 0, false); return; }
  const dx = (x2 - x1) / len, dy = (y2 - y1) / len, n = Math.ceil(len / 8);
  for (let i = 0; i <= n; i++) markPoint(x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n, dx, dy, true);
}
function rebuildCoverage() {
  buildPieces();
  if (P) for (const s of allSegs()) for (let i = 1; i < s.pts.length; i++) markSeg(s.pts[i - 1], s.pts[i]);
  drawStreets(); drawTracks(); updateCovChip();
}
function drawStreets() {
  covDirty = false;
  if (!P || !showStreets) { covLayer.setLatLngs([]); uncLayer.setLatLngs([]); return; }
  const cov = [], unc = [];
  let line = null, lw = -1, lc = -1;
  for (let i = 0; i < P.n; i++) {
    const c = P.cov[i], w = P.way[i];
    const a = [P.ay[i] / KY, P.ax[i] / KX];
    const last = line && line[line.length - 1];
    if (w !== lw || c !== lc || !last || Math.abs(last[0] - a[0]) > 1e-7 || Math.abs(last[1] - a[1]) > 1e-7) {
      line = [a]; (c ? cov : unc).push(line); lw = w; lc = c;
    }
    line.push([P.by[i] / KY, P.bx[i] / KX]);
  }
  covLayer.setLatLngs(cov); uncLayer.setLatLngs(unc);
}
function covStats(bounds) {
  let tot = 0, cv = 0;
  if (!P) return { tot, cv };
  let w, e, s, n;
  if (bounds) { w = bounds.getWest() * KX; e = bounds.getEast() * KX; s = bounds.getSouth() * KY; n = bounds.getNorth() * KY; }
  for (let i = 0; i < P.n; i++) {
    if (bounds) {
      const mx = (P.ax[i] + P.bx[i]) / 2, my = (P.ay[i] + P.by[i]) / 2;
      if (mx < w || mx > e || my < s || my > n) continue;
    }
    tot += P.len[i]; if (P.cov[i]) cv += P.len[i];
  }
  return { tot, cv };
}
function updateCovChip() {
  const c = $('chipCov');
  if (!P || !showStreets) { c.hidden = true; return; }
  const s = covStats(map.getBounds());
  c.hidden = false;
  c.textContent = s.tot < 50 ? 'Улицы: здесь не загружены' : `Улицы ${Math.round(100 * s.cv / s.tot)}% · осталось ${km(s.tot - s.cv)} км`;
}
$('chipCov').onclick = () => {
  const v = covStats(map.getBounds()), a = covStats(null);
  toast(`На экране: проехано ${km(v.cv)} из ${km(v.tot)} км. Всего загружено: ${km(a.cv)} из ${km(a.tot)} км.`, null, 6000);
};
setInterval(() => { if (covDirty) { drawStreets(); updateCovChip(); } }, 2500);

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
async function loadStreets() {
  const b = map.getBounds();
  const kx = 111320 * Math.cos(b.getCenter().lat * Math.PI / 180);
  const areaKm2 = (b.getEast() - b.getWest()) * kx * (b.getNorth() - b.getSouth()) * KY / 1e6;
  if (areaKm2 > 40) { toast('Слишком большой район. Приблизьте карту и загрузите по частям.', null, 5000); return; }
  const btn = $('btnLoadStreets');
  btn.disabled = true; btn.textContent = 'Загружаю улицы…';
  const q = '[out:json][timeout:40];way["highway"~"^(residential|living_street|unclassified|tertiary|tertiary_link|secondary|secondary_link|service|track|road)$"]'
    + '["service"!~"^(parking_aisle|driveway|drive-through|emergency_access)$"]["access"!~"^(private|no)$"]["area"!="yes"]'
    + `(${b.getSouth().toFixed(5)},${b.getWest().toFixed(5)},${b.getNorth().toFixed(5)},${b.getEast().toFixed(5)});out geom qt;`;
  try {
    let json = null, lastErr = null;
    for (const url of OVERPASS) {
      try {
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (!r.ok) throw new Error('сервер ответил ' + r.status);
        json = await r.json();
        break;
      } catch (e) { lastErr = e; }
    }
    if (!json) throw lastErr || new Error('нет ответа');
    const fresh = [];
    for (const w of json.elements || []) {
      if (w.type !== 'way' || !w.geometry || w.geometry.length < 2) continue;
      fresh.push({ id: w.id, name: (w.tags && w.tags.name) || '', pts: w.geometry.map(g => [+g.lat.toFixed(6), +g.lon.toFixed(6)]) });
    }
    if (!fresh.length) { toast('В этой области улиц не найдено'); return; }
    if (refLat == null) {
      refLat = Math.round(b.getCenter().lat * 10) / 10; LS.set('refLat', refLat);
      KX = 111320 * Math.cos(refLat * Math.PI / 180);
    }
    await dbTx('ways', st => { for (const w of fresh) st.put(w); });
    const byId = new Map(ways.map(w => [w.id, w]));
    for (const w of fresh) byId.set(w.id, w);
    ways = [...byId.values()];
    showStreets = true; LS.set('showStreets', true); $('optShowStreets').checked = true;
    rebuildCoverage(); fillMenu();
    closePage('menu');
    toast(`Загружено улиц: ${fresh.length}. Красные — ещё не проехали.`, null, 4500);
  } catch (e) {
    toast('Не удалось загрузить улицы: ' + e.message + '. Проверьте интернет и попробуйте ещё раз.', null, 6000);
  } finally {
    btn.disabled = false; btn.textContent = 'Загрузить улицы в видимой области';
  }
}

// ───────────────────────── объявления ─────────────────────────
let ads = [];
const markers = new Map();
const thumbUrls = new Map();
let adsVer = 0;

const adById = id => ads.find(a => a.id === id);
function touchAds() { adsVer++; LS.set('adsDirty', true); scheduleSync(5000); }
async function saveAd(ad, quiet) { await dbPut('ads', ad); if (!quiet) touchAds(); }

function refreshMarker(ad) {
  const old = markers.get(ad.id);
  if (old) { map.removeLayer(old); markers.delete(ad.id); }
  if (ad.lat == null) return;
  const icon = L.divIcon({
    className: 'pin-wrap', iconSize: [30, 38], iconAnchor: [15, 36],
    html: `<div class="pin" style="--c:${(STATUS[ad.status] || STATUS.new).color}"></div>`,
  });
  const m = L.marker([ad.lat, ad.lng], { icon }).addTo(map);
  m.on('click', () => openSheet(ad.id));
  markers.set(ad.id, m);
}
function updateCount() { $('adCount').textContent = ads.length ? String(ads.length) : ''; }

async function thumbUrl(pid) {
  if (thumbUrls.has(pid)) return thumbUrls.get(pid);
  const buf = await dbGet('thumbs', pid);
  if (!buf) return '';
  const u = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
  thumbUrls.set(pid, u);
  return u;
}

// фото → уменьшенный JPEG + миниатюра
async function toJpegs(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('не удалось прочитать снимок')); img.src = url; });
    const make = (max, q) => new Promise((res, rej) => {
      const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * s));
      c.height = Math.max(1, Math.round(img.naturalHeight * s));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob(b => (b ? b.arrayBuffer().then(res, rej) : rej(new Error('не удалось сжать снимок'))), 'image/jpeg', q);
    });
    return { full: await make(2048, 0.85), thumb: await make(360, 0.72) };
  } finally { URL.revokeObjectURL(url); }
}

const freshFix = () => (lastFix && Date.now() - lastFix.t < 120000 ? lastFix : null);
function oneShotFix() {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      p => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy || 999, t: Date.now() }),
      () => res(null), { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 });
  });
}

let shoot = null;   // что снимаем: {adId|null, fix}
function openCam(adId) {
  shoot = { adId: adId || null, fix: freshFix() };
  const c = $('cam');
  c.value = '';
  c.click();
}
$('btnShoot').onclick = () => openCam(null);

$('cam').addEventListener('change', async e => {
  const f = e.target.files && e.target.files[0];
  const ctx = shoot; shoot = null;
  if (!f || !ctx) return;
  try {
    await addPhoto(f, ctx);
  } catch (err) {
    toast('Фото не сохранено: ' + (err && err.message ? err.message : err), null, 6000);
  }
});

async function addPhoto(file, ctx) {
  toast('Сохраняю…');
  const { full, thumb } = await toJpegs(file);
  if (ctx.adId) {                         // ещё одно фото к существующему объявлению
    const ad = adById(ctx.adId);
    if (!ad) return;
    ad.n = (ad.n || ad.photos.length) + 1;
    const pid = `${ad.id}_${ad.n}`;
    await dbTx(['photos', 'thumbs'], (p, t) => { p.put(full, pid); t.put(thumb, pid); });
    ad.photos.push({ id: pid, up: 0 });
    await saveAd(ad);
    if (openId === ad.id) renderPhotos(ad);
    toast('Фото добавлено');
    return;
  }
  // точка: самая точная из «в момент нажатия» и «сейчас»
  const now = freshFix();
  let fix = ctx.fix && now ? (now.acc <= ctx.fix.acc ? now : ctx.fix) : (now || ctx.fix);
  if (!fix) fix = await oneShotFix();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const pid = id + '_1';
  const ad = {
    id, t: Date.now(), lat: fix ? +fix.lat.toFixed(6) : null, lng: fix ? +fix.lng.toFixed(6) : null, acc: fix ? Math.round(fix.acc) : null,
    status: 'new', type: '', phone: '', price: '', note: '', photos: [{ id: pid, up: 0 }], n: 1,
  };
  await dbTx(['ads', 'photos', 'thumbs'], (a, p, t) => { a.put(ad); p.put(full, pid); t.put(thumb, pid); });
  ads.push(ad);
  refreshMarker(ad); updateCount(); touchAds();
  if (fix) toast(`Сохранено · точность ±${Math.round(fix.acc)} м`, { label: 'Открыть', fn: () => openSheet(id) });
  else toast('Сохранено без точки: GPS не готов.', { label: 'Указать место', fn: () => startMove(ad) }, 10000);
}

// ───────────────────────── карточка объявления ─────────────────────────
let openId = null, saveT = null;

function telHref(s) {
  const first = String(s || '').split(/[,;/]/)[0];
  const d = first.replace(/\D/g, '');
  if (d.length < 5) return '';
  if (d.length === 9) return 'tel:+998' + d;
  return 'tel:' + (d.length >= 11 ? '+' : '') + d;
}

function segButtons(box, items, current, onPick) {
  box.replaceChildren(...items.map(([key, label, color]) => {
    const b = el('button', { type: 'button', text: label, class: key === current ? 'on' : '' });
    if (color) b.style.setProperty('--c', color);
    b.onclick = () => onPick(key);
    return b;
  }));
}

function renderPhotos(ad) {
  const box = $('shPhotos');
  box.replaceChildren();
  for (const ph of ad.photos) {
    const img = el('img', { alt: 'Фото объявления' });
    img.onclick = () => openViewer(ph.id);
    const wrap = el('div', { class: 'ph' }, img);
    if (ad.photos.length > 1) {
      wrap.append(el('button', { class: 'phdel', type: 'button', text: '✕', 'aria-label': 'Удалить фото', onclick: () => delPhoto(ad, ph.id) }));
    }
    box.append(wrap);
    thumbUrl(ph.id).then(u => { if (u) img.src = u; });
  }
}

function renderSheet(ad) {
  $('shTitle').textContent = fmtDate(ad.t)
    + (ad.lat == null ? ' · без точки на карте' : ad.acc ? ` · точность ±${ad.acc} м` : '');
  renderPhotos(ad);
  segButtons($('shStatus'), Object.entries(STATUS).map(([k, v]) => [k, v.name, v.color]), ad.status, k => {
    ad.status = k; saveAd(ad); refreshMarker(ad); renderSheet(ad);
  });
  segButtons($('shType'), Object.entries(TYPES), ad.type, k => {
    ad.type = ad.type === k ? '' : k; saveAd(ad); renderSheet(ad);
  });
  $('shPhone').value = ad.phone || '';
  $('shPrice').value = ad.price || '';
  $('shNote').value = ad.note || '';
  updateCall(ad);
  const ocr = $('shOcr');
  ocr.hidden = !ad.ocrText;
  if (ad.ocrText) ocr.replaceChildren(el('b', { text: 'Текст с фото (распознано)' }), ad.ocrText);
  const has = ad.lat != null;
  $('shYa').hidden = $('shGg').hidden = !has;
  if (has) {
    $('shYa').href = `https://yandex.ru/maps/?rtext=~${ad.lat},${ad.lng}&rtt=auto`;
    $('shGg').href = `https://www.google.com/maps/dir/?api=1&destination=${ad.lat},${ad.lng}`;
  }
  $('shMove').textContent = has ? 'Переместить точку' : 'Указать место на карте';
}
function updateCall(ad) {
  const href = telHref(ad.phone);
  $('shCall').hidden = !href;
  if (href) $('shCall').href = href;
}

function openSheet(id) {
  const ad = adById(id);
  if (!ad) return;
  flushSheet();
  openId = id;
  renderSheet(ad);
  const sh = $('sheet');
  sh.hidden = false; sh.scrollTop = 0;
  if (ad.lat != null) {   // сдвигаем карту, чтобы метка была видна над карточкой
    setFollow(false);
    const p = map.latLngToContainerPoint([ad.lat, ad.lng]);
    const targetY = Math.max(90, (window.innerHeight - sh.offsetHeight) / 2);
    if (p.y > window.innerHeight - sh.offsetHeight - 30 || p.y < 60 || p.x < 20 || p.x > window.innerWidth - 20) {
      map.panBy([p.x - window.innerWidth / 2, p.y - targetY], { animate: true });
    }
  }
}
function flushSheet() {
  if (saveT) { clearTimeout(saveT); saveT = null; const ad = adById(openId); if (ad) saveAd(ad); }
}
function closeSheet() { flushSheet(); openId = null; $('sheet').hidden = true; }
$('shClose').onclick = closeSheet;

for (const [inputId, field] of [['shPhone', 'phone'], ['shPrice', 'price'], ['shNote', 'note']]) {
  $(inputId).addEventListener('input', e => {
    const ad = adById(openId);
    if (!ad) return;
    ad[field] = e.target.value;
    if (field === 'phone') updateCall(ad);
    clearTimeout(saveT);
    saveT = setTimeout(() => { saveT = null; saveAd(ad); }, 600);
  });
}

$('shAddPhoto').onclick = () => { if (openId) openCam(openId); };
$('shMove').onclick = () => { const ad = adById(openId); if (ad) startMove(ad); };
$('shDel').onclick = async () => {
  const ad = adById(openId);
  if (!ad || !confirm('Удалить это объявление вместе с фото?')) return;
  closeSheet();
  await dbTx(['ads', 'photos', 'thumbs'], (a, p, t) => {
    a.delete(ad.id);
    for (const ph of ad.photos) { p.delete(ph.id); t.delete(ph.id); }
  });
  queueRemoteDelete(ad.photos);
  ads = ads.filter(a => a.id !== ad.id);
  const m = markers.get(ad.id);
  if (m) { map.removeLayer(m); markers.delete(ad.id); }
  updateCount(); touchAds();
  toast('Удалено');
};
async function delPhoto(ad, pid) {
  if (ad.photos.length < 2 || !confirm('Удалить это фото?')) return;
  queueRemoteDelete(ad.photos.filter(p => p.id === pid));
  ad.photos = ad.photos.filter(p => p.id !== pid);
  await dbTx(['photos', 'thumbs'], (p, t) => { p.delete(pid); t.delete(pid); });
  await saveAd(ad);
  if (openId === ad.id) renderPhotos(ad);
}

// перемещение точки: карта двигается под неподвижным крестиком
let moving = null;
function startMove(ad) {
  closeSheet(); closePage('listView');
  moving = ad; setFollow(false);
  $('cross').hidden = false; $('moveBar').hidden = false;
  document.querySelector('.bottom').hidden = true;
  if (ad.lat != null) map.setView([ad.lat, ad.lng], Math.max(map.getZoom(), 18), { animate: false });
  else if (lastFix) map.setView([lastFix.lat, lastFix.lng], Math.max(map.getZoom(), 17), { animate: false });
}
function endMove() {
  moving = null;
  $('cross').hidden = true; $('moveBar').hidden = true;
  document.querySelector('.bottom').hidden = false;
}
$('moveCancel').onclick = endMove;
$('moveOk').onclick = async () => {
  const ad = moving, c = map.getCenter();
  endMove();
  if (!ad) return;
  ad.lat = +c.lat.toFixed(6); ad.lng = +c.lng.toFixed(6); ad.acc = null;
  await saveAd(ad);
  refreshMarker(ad);
  toast('Точка сохранена');
};

// просмотр фото во весь экран, нажатие — увеличить
let viewerUrl = null;
async function openViewer(pid) {
  const buf = await dbGet('photos', pid);
  if (!buf) { toast('Фото не найдено'); return; }
  viewerUrl = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
  $('viewerImg').src = viewerUrl;
  $('viewer').classList.remove('zoom');
  $('viewer').hidden = false;
}
$('viewerClose').onclick = () => {
  $('viewer').hidden = true;
  $('viewerImg').removeAttribute('src');
  if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; }
};
$('viewerImg').onclick = e => {
  const v = $('viewer'), im = e.target;
  if (v.classList.contains('zoom')) { v.classList.remove('zoom'); return; }
  const bw = im.clientWidth, bh = im.clientHeight, r = im.naturalWidth / im.naturalHeight || 1;
  let w = bw, h = bw / r;
  if (h > bh) { h = bh; w = bh * r; }
  const clamp = x => Math.min(1, Math.max(0, x));
  const fx = clamp((e.offsetX - (bw - w) / 2) / w), fy = clamp((e.offsetY - (bh - h) / 2) / h);
  v.classList.add('zoom');
  requestAnimationFrame(() => {
    v.scrollLeft = im.clientWidth * fx - v.clientWidth / 2;
    v.scrollTop = im.clientHeight * fy - v.clientHeight / 2;
  });
};

// ───────────────────────── список ─────────────────────────
let listFilter = 'all';
function openPage(id) { $(id).hidden = false; }
function closePage(id) { $(id).hidden = true; }

function renderList() {
  const counts = { all: ads.length };
  for (const a of ads) counts[a.status] = (counts[a.status] || 0) + 1;
  const items = [['all', `Все ${counts.all}`]].concat(
    Object.entries(STATUS).map(([k, v]) => [k, `${v.name} ${counts[k] || 0}`, v.color]));
  segButtons($('listFilter'), items, listFilter, k => { listFilter = k; renderList(); });
  const body = $('listBody');
  const shown = ads.filter(a => listFilter === 'all' || a.status === listFilter).sort((a, b) => b.t - a.t);
  if (!shown.length) {
    body.replaceChildren(el('div', { class: 'empty', text: ads.length ? 'В этом статусе пусто' : 'Пока нет объявлений. Нажмите красную кнопку на карте, чтобы снять первое.' }));
    return;
  }
  body.replaceChildren(...shown.map(ad => {
    const st = STATUS[ad.status] || STATUS.new;
    const img = el('img', { alt: '' });
    if (ad.photos[0]) thumbUrl(ad.photos[0].id).then(u => { if (u) img.src = u; });
    const badge = el('span', { class: 'badge', text: st.name });
    badge.style.setProperty('--c', st.color);
    const l1 = [ad.phone, ad.price].filter(Boolean).join(' · ') || (ad.ocr ? 'Телефон не найден на фото' : 'Телефон ещё не внесён');
    const l2 = [TYPES[ad.type], ad.note].filter(Boolean).join(' · ');
    const l3 = fmtDate(ad.t) + (ad.lat == null ? ' · нет точки на карте' : '');
    return el('div', { class: 'card', onclick: () => showAd(ad) }, img,
      el('div', { class: 'body' }, badge, el('div', { class: 'l1', text: l1 }), l2 ? el('div', { class: 'l2', text: l2 }) : null, el('div', { class: 'l3', text: l3 })));
  }));
}
function showAd(ad) {
  closePage('listView');
  if (ad.lat != null) { setFollow(false); map.setView([ad.lat, ad.lng], Math.max(map.getZoom(), 17), { animate: false }); }
  openSheet(ad.id);
}
$('btnList').onclick = () => { closeSheet(); renderList(); openPage('listView'); };
$('listClose').onclick = () => closePage('listView');

// ───────────────────────── меню ─────────────────────────
function fillMenu() {
  $('optRec').checked = recording;
  $('optShowTrack').checked = showTrack;
  $('optShowStreets').checked = showStreets;
  $('trackStat').textContent = `Сегодня: ${km(todayM)} км. Всего записано: ${km(totalTrackM())} км.`;
  const note = $('awakeNote');
  note.hidden = 'wakeLock' in navigator;
  note.textContent = 'Этот iPhone не даёт сайту держать экран включённым. На время поездки поставьте: Настройки → Экран и яркость → Автоблокировка → Никогда. Трек пишется, только пока приложение открыто на экране.';
  const a = covStats(null);
  $('streetStat').textContent = P ? `Загружено улиц: ${km(a.tot)} км, проехано ${km(a.cv)} км (${a.tot ? Math.round(100 * a.cv / a.tot) : 0}%).` : 'Улицы ещё не загружены.';
  $('ghRepo').value = LS.get('ghRepo', '');
  $('ghToken').value = LS.get('ghToken', '');
  updateSyncStat();
  $('ver').textContent = 'ДомПоиск · версия ' + VERSION;
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(s => {
      $('storeStat').textContent = `Объявлений: ${ads.length}. Занято в телефоне: ${(s.usage / 1048576).toFixed(0)} МБ.`;
    }).catch(() => {});
  }
}
$('btnMenu').onclick = () => { closeSheet(); fillMenu(); openPage('menu'); };
$('menuClose').onclick = () => closePage('menu');
$('optRec').onchange = e => setRecording(e.target.checked);
$('optShowTrack').onchange = e => { showTrack = e.target.checked; LS.set('showTrack', showTrack); drawTracks(); };
$('optShowStreets').onchange = e => {
  showStreets = e.target.checked; LS.set('showStreets', showStreets);
  drawStreets(); drawTracks(); updateCovChip();
};
$('btnLoadStreets').onclick = loadStreets;
$('btnDelStreets').onclick = async () => {
  if (!ways.length || !confirm('Убрать загруженные улицы? Трек останется, улицы можно загрузить заново.')) return;
  await dbTx('ways', st => { st.clear(); });
  ways = []; rebuildCoverage(); fillMenu();
};
$('btnDelTracks').onclick = async () => {
  if (!confirm('Удалить все записанные треки? Улицы снова станут «не проеханными». Отменить нельзя.')) return;
  cur = null; lastRec = null; segs = []; todayM = 0;
  await dbTx('tracks', st => { st.clear(); });
  liveLine.setLatLngs([]);
  rebuildCoverage(); updateRecChip(); fillMenu();
};

// ───────────────────────── синхронизация с GitHub ─────────────────────────
// Телефон кладёт в приватный репозиторий: photos/<id>.jpg, ads.json, tracks.json.
// С компьютера в репозиторий добавляется recognized.json — оттуда берутся телефоны.
function b64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
const ghCfg = () => ({ repo: LS.get('ghRepo', '').trim(), token: LS.get('ghToken', '').trim() });
const ghReady = () => { const c = ghCfg(); return /^[\w.-]+\/[\w.-]+$/.test(c.repo) && c.token.length > 10; };

async function ghApi(method, path, body, raw) {
  const { repo, token } = ghCfg();
  const r = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method, cache: 'no-store',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) throw new Error('GitHub не принял токен');
  if (r.status === 403) throw new Error('у токена нет прав на запись в репозиторий');
  return r;
}
async function ghPutJson(path, obj) {
  const meta = await ghApi('GET', path);
  let sha;
  if (meta.ok) sha = (await meta.json()).sha;
  else if (meta.status !== 404) throw new Error('GitHub ответил ' + meta.status);
  const content = b64(new TextEncoder().encode(JSON.stringify(obj)).buffer);
  const r = await ghApi('PUT', path, { message: 'update ' + path, content, sha });
  if (!r.ok) throw new Error(r.status === 404 ? 'репозиторий не найден или нет доступа' : 'GitHub ответил ' + r.status);
}
// фото удалённых объявлений убираем и из репозитория
function queueRemoteDelete(photos) {
  const ids = photos.filter(p => p.up).map(p => p.id);
  if (ids.length) LS.set('ghDel', LS.get('ghDel', []).concat(ids));
}
async function ghDeleteQueued() {
  for (const pid of LS.get('ghDel', [])) {
    const path = `photos/${pid}.jpg`;
    const meta = await ghApi('GET', path);
    if (meta.ok) {
      const r = await ghApi('DELETE', path, { message: 'delete ' + pid, sha: (await meta.json()).sha });
      if (!r.ok && r.status !== 404) throw new Error('GitHub ответил ' + r.status);
    } else if (meta.status !== 404) throw new Error('GitHub ответил ' + meta.status);
    LS.set('ghDel', LS.get('ghDel', []).filter(x => x !== pid));
  }
}
const pendingPhotos = () => ads.reduce((n, a) => n + a.photos.filter(p => !p.up).length, 0);

function applyRecognized(rec) {
  let changed = 0;
  for (const ad of ads) {
    const r = rec[ad.id];
    if (!r) continue;
    const key = (r.photos || []).join(',') || 'done';
    if (ad.ocrKey === key) continue;
    const phones = (r.phones || []).join(', ');
    if (!ad.phone && phones) ad.phone = phones;
    if (!ad.price && r.price) ad.price = String(r.price);
    if (!ad.type && TYPES[r.type]) ad.type = r.type;
    ad.ocrText = r.text ? String(r.text) : '';
    ad.ocr = 1; ad.ocrKey = key;
    dbPut('ads', ad);
    changed++;
    if (openId === ad.id) renderSheet(ad);
  }
  if (changed) { adsVer++; LS.set('adsDirty', true); }
  return changed;
}

let syncing = false, syncT = null, syncMsg = '';
function updateSyncStat() {
  const last = LS.get('lastSync', 0);
  const parts = [];
  if (!ghReady()) parts.push('Не настроено.');
  else {
    const n = pendingPhotos();
    parts.push(n ? `Не выгружено фото: ${n}.` : 'Все фото выгружены.');
    const wait = ads.filter(a => !a.ocr).length;
    if (wait) parts.push(`Ждут распознавания: ${wait}.`);
    if (last) parts.push('Последняя синхронизация: ' + fmtDate(last) + '.');
  }
  if (syncMsg) parts.push(syncMsg);
  $('syncStat').textContent = parts.join(' ');
}
function scheduleSync(ms) {
  if (!ghReady() || !navigator.onLine) return;
  clearTimeout(syncT);
  syncT = setTimeout(() => sync(false), ms);
}
window.addEventListener('online', () => scheduleSync(2000));

async function sync(manual) {
  if (syncing) return;
  if (!ghReady()) { if (manual) toast('Сначала укажите репозиторий и токен'); return; }
  syncing = true; syncMsg = 'Идёт синхронизация…'; updateSyncStat();
  const btn = $('btnSync'); btn.disabled = true;
  try {
    for (const ad of ads.slice()) {
      for (const ph of ad.photos) {
        if (ph.up) continue;
        const buf = await dbGet('photos', ph.id);
        if (!buf) { ph.up = 1; continue; }
        const r = await ghApi('PUT', `photos/${ph.id}.jpg`, { message: 'photo ' + ph.id, content: b64(buf) });
        if (!r.ok && r.status !== 422) throw new Error(r.status === 404 ? 'репозиторий не найден или нет доступа' : 'GitHub ответил ' + r.status);
        ph.up = 1;                          // 422 — файл уже лежит в репозитории
        if (adById(ad.id)) await dbPut('ads', ad);
        syncMsg = `Выгружаю фото… осталось ${pendingPhotos()}`; updateSyncStat();
      }
    }
    await ghDeleteQueued();
    const rr = await ghApi('GET', 'recognized.json', null, true);
    let got = 0;
    if (rr.ok) got = applyRecognized(await rr.json());
    else if (rr.status !== 404) throw new Error('GitHub ответил ' + rr.status);
    if (manual || LS.get('adsDirty', true)) {
      const ver = adsVer;
      await ghPutJson('ads.json', {
        updated: new Date().toISOString(),
        ads: ads.map(a => ({ id: a.id, t: a.t, lat: a.lat, lng: a.lng, acc: a.acc, status: a.status, type: a.type,
          phone: a.phone, price: a.price, note: a.note, ocr: a.ocr || 0, photos: a.photos.map(p => p.id) })),
      });
      if (ver === adsVer) LS.set('adsDirty', false);
    }
    if (manual) await ghPutJson('tracks.json', { updated: new Date().toISOString(), tracks: allSegs() });
    LS.set('lastSync', Date.now());
    syncMsg = '';
    if (got) toast(`Распознано объявлений: ${got}`);
    else if (manual) toast('Синхронизация завершена');
  } catch (e) {
    syncMsg = 'Ошибка: ' + e.message + '.';
    if (manual) toast('Синхронизация не удалась: ' + e.message, null, 6000);
  } finally {
    syncing = false; btn.disabled = false; updateSyncStat();
  }
}
$('ghRepo').onchange = e => { LS.set('ghRepo', e.target.value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '')); fillMenu(); };
$('ghToken').onchange = e => { LS.set('ghToken', e.target.value.trim()); updateSyncStat(); };
$('btnSync').onclick = () => sync(true);

// ───────────────────────── резервная копия (zip без сжатия) ─────────────────────────
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let off = 0, cdSize = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), sz = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, sz, true); lh.setUint32(22, sz, true); lh.setUint16(26, name.length, true);
    parts.push(lh.buffer, name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, sz, true); ch.setUint32(24, sz, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, off, true);
    central.push(ch.buffer, name);
    off += 30 + name.length + sz;
    cdSize += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}
async function zipOpen(file) {
  const size = file.size, tailLen = Math.min(size, 66000);
  const tail = new DataView(await file.slice(size - tailLen).arrayBuffer());
  let p = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { p = i; break; }
  if (p < 0) throw new Error('это не файл резервной копии');
  const n = tail.getUint16(p + 10, true), cdSize = tail.getUint32(p + 12, true), cdOff = tail.getUint32(p + 16, true);
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dec = new TextDecoder(), entries = new Map();
  let o = 0;
  for (let i = 0; i < n && o + 46 <= cdSize; i++) {
    if (cd.getUint32(o, true) !== 0x02014b50) break;
    const nl = cd.getUint16(o + 28, true);
    entries.set(dec.decode(new Uint8Array(cd.buffer, o + 46, nl)),
      { method: cd.getUint16(o + 10, true), sz: cd.getUint32(o + 20, true), lo: cd.getUint32(o + 42, true) });
    o += 46 + nl + cd.getUint16(o + 30, true) + cd.getUint16(o + 32, true);
  }
  return {
    names: [...entries.keys()],
    async read(name) {
      const e = entries.get(name);
      if (!e) return null;
      if (e.method !== 0) throw new Error('архив пересжат другой программой');
      const lh = new DataView(await file.slice(e.lo, e.lo + 30).arrayBuffer());
      const start = e.lo + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
      return file.slice(start, start + e.sz).arrayBuffer();
    },
  };
}

let backupFile = null;
function download(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 30000);
}
async function shareBackup() {
  const f = backupFile;
  if (!f) return;
  backupFile = null; $('btnExport').textContent = 'Сохранить копию';
  if ('ontouchstart' in window && navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  download(f, f.name);
}
$('btnExport').onclick = async () => {
  if (backupFile) return shareBackup();     // второй тап: iPhone открывает «Поделиться» только сразу по нажатию
  const btn = $('btnExport');
  btn.disabled = true; btn.textContent = 'Собираю копию…';
  try {
    flushCur();
    const files = [{ name: 'data.json', data: new TextEncoder().encode(JSON.stringify({ v: 1, exported: new Date().toISOString(), ads, tracks: allSegs() })) }];
    for (const ad of ads) for (const ph of ad.photos) {
      const full = await dbGet('photos', ph.id), th = await dbGet('thumbs', ph.id);
      if (full) files.push({ name: `photos/${ph.id}.jpg`, data: new Uint8Array(full) });
      if (th) files.push({ name: `thumbs/${ph.id}.jpg`, data: new Uint8Array(th) });
    }
    const blob = zipStore(files);
    const d = new Date();
    const name = `dompoisk-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`;
    backupFile = new File([blob], name, { type: 'application/zip' });
    btn.textContent = `Копия готова (${(blob.size / 1048576).toFixed(1)} МБ) — нажмите, чтобы сохранить`;
  } catch (e) {
    btn.textContent = 'Сохранить копию';
    toast('Не удалось собрать копию: ' + e.message, null, 6000);
  } finally { btn.disabled = false; }
};
$('btnImport').onclick = () => { const i = $('importFile'); i.value = ''; i.click(); };
$('importFile').addEventListener('change', async e => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  try {
    const zip = await zipOpen(f);
    const raw = await zip.read('data.json');
    if (!raw) throw new Error('в архиве нет data.json');
    const data = JSON.parse(new TextDecoder().decode(raw));
    if (!confirm(`В копии объявлений: ${(data.ads || []).length}. Добавить их к тому, что уже есть в телефоне?`)) return;
    toast('Загружаю копию…', null, 60000);
    for (const ad of data.ads || []) {
      if (!ad || !ad.id || !Array.isArray(ad.photos)) continue;
      for (const ph of ad.photos) {
        const full = await zip.read(`photos/${ph.id}.jpg`), th = await zip.read(`thumbs/${ph.id}.jpg`);
        if (full) await dbPut('photos', full, ph.id);
        if (th) await dbPut('thumbs', th, ph.id);
      }
      await dbPut('ads', ad);
    }
    await dbTx('tracks', st => { for (const s of data.tracks || []) if (s && s.id && Array.isArray(s.pts)) st.put({ id: s.id, pts: s.pts }); });
    LS.set('adsDirty', true);
    location.reload();
  } catch (err) {
    toast('Не удалось загрузить копию: ' + err.message, null, 6000);
  }
});

// ───────────────────────── запуск ─────────────────────────
async function init() {
  updateRecChip(); updateGpsChip(); setFollow(true);
  try {
    db = await openDB();
  } catch (e) {
    toast('Не удалось открыть хранилище телефона. В режиме «Частный доступ» приложение не работает.', null, 20000);
    return;
  }
  const [a, t, w] = await Promise.all([dbAll('ads'), dbAll('tracks'), dbAll('ways')]);
  ads = a; segs = t.sort((x, y) => x.id - y.id); ways = w;
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  for (const s of segs) if (s.id >= midnight.getTime()) for (let i = 1; i < s.pts.length; i++) todayM += distPts(s.pts[i - 1], s.pts[i]);
  ads.forEach(refreshMarker);
  updateCount(); updateRecChip();
  rebuildCoverage();
  startGeo(); keepAwake();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  scheduleSync(3000);
}

// для проверки без настоящего GPS
window.DomPoisk = { handleFix, addPhoto, loadStreets, zipStore, zipOpen, map, state: () => ({ ads, segs, cur, P, lastFix }) };

init();
})();
