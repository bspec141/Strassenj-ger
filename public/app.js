'use strict';
(() => {
// ───────────────────────── Konfiguration ─────────────────────────
const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const ROADS_URL = 'data/roads.json';
const CENTER = [8.65, 47.40];

const CLASS_LABEL = ['Autobahn', 'Autostrasse', 'Hauptstrasse', 'Hauptstrasse', 'Verbindungsstrasse',
  'Gemeindestrasse', 'Quartierstrasse', 'Begegnungszone'];
const GROUPS = [
  ['Autobahnen & Autostrassen', [0, 1]],
  ['Hauptstrassen', [2, 3]],
  ['Verbindungs- & Gemeindestrassen', [4, 5]],
  ['Quartierstrassen', [6, 7]],
];

// Lokale Projektion (Meter) – je Strassengebiet neu gesetzt (Zürich oder ein weltweit geladenes Gebiet)
let LON0 = 8.65, LAT0 = 47.40, KX = 75489;
const KY = 111180;
function setProj(lon0, lat0) { LON0 = lon0; LAT0 = lat0; KX = 111320 * Math.cos(lat0 * Math.PI / 180); }
const px = lon => (lon - LON0) * KX, py = lat => (lat - LAT0) * KY;
const ux = x => x / KX + LON0, uy = y => y / KY + LAT0;

const SUB = 25;          // max. Länge eines Teilsegments (m)
const CHUNK = 50;        // Länge eines "Erkundungs-Stücks" (m)
const CELL = 50;         // Rastergrösse Suchindex (m)
const MATCH_R = 20;      // GPS-Punkt muss so nah an der Strasse sein (m)
const MIN_SPEED = 2.2;   // m/s – langsamer = zu Fuss/Stillstand, zählt nicht
const MAX_SPEED = 75;    // m/s – schneller = GPS-Sprung
const MAX_ACC = 40;      // m – ungenauere Punkte ignorieren
const STEP = 8;          // Interpolationsschritt (m)
const MAX_GAP_T = 180e3, MAX_GAP_D = 1500;
const TRIP_GAP = 10 * 60e3;
const COS_HEADING = Math.cos(40 * Math.PI / 180);

// Zu Fuss vs. Fahrzeug
const FAST_V = 4.0;      // m/s – über ~30 s gemittelt schneller = Fahrzeug (Auto, Töff, Velo)
const STILL_V = 0.45;    // m/s – langsamer = Stillstand / GPS-Zittern
const WALK_STEP = 20;    // m – beim Gehen nur Punkte mit so viel Abstand verwenden (gegen Zittern)
const DRIVE_P = { minV: MIN_SPEED, maxV: MAX_SPEED, gapT: MAX_GAP_T, gapD: MAX_GAP_D };
const WALK_P = { minV: 0.25, maxV: 6, gapT: 300e3, gapD: 600 };
const PRM = [null, DRIVE_P, WALK_P];   // Modus 1 = Fahrzeug, 2 = zu Fuss

// Welt-Erkundung: Raster mit ~50 m-Zellen; Strecke zählt nur in Zellen, in denen du noch nie warst
const CELLM = 50;
const ALG = 2;           // Version der Berechnung (für den Cache)

const COL_DRIVE = '#4ea8ff', COL_WALK = '#7fcf5a';

// ───────────────────────── Zustand ─────────────────────────
let cfg = loadCfg();
let ROADS = null;        // Rohdaten
let R = null;            // Index (Strassen, Stücke, Segmente, Raster)
let CF = null;           // Float64Array: Zeitpunkt der ersten Befahrung je Stück (0 = nie)
let batches = [];        // gespeicherte Punkt-Pakete
let P = emptyPoints();   // sortierte, deduplizierte Punkte
let tags = {};           // Fahrt-Start → 'car' | 'moto'; negative Schlüssel: ausgeblendete Zeiträume ('hide:Ende')
let HIDE = [];           // sortierte ausgeblendete Zeiträume [[von, bis], …]
let MODE = new Uint8Array(0); // je Punkt: 0 = ignorieren, 1 = Fahrzeug, 2 = zu Fuss
let CM = null;           // Uint8Array: je Stück Bits 1 = gefahren, 2 = gelaufen
let WORLD = null;        // Welt-Erkundung (Zellen, Länder, Spuren)
let map = null, geo = null, mapReady = false;
let lastSync = 0;
let explore = { excludeWays: new Set(), excludeNames: new Set(), origin: null };

const $ = id => document.getElementById(id);

// ───────────────────────── Hilfsfunktionen ─────────────────────────
function loadCfg() {
  const d = { url: '', token: '', ingest: '', gmApp: true, motorway: false, network: true, region: false, fog: false, layer: 'normal' };
  try { return { ...d, ...JSON.parse(localStorage.getItem('erkunder-cfg') || '{}') }; } catch { return d; }
}
function saveCfg() { try { localStorage.setItem('erkunder-cfg', JSON.stringify(cfg)); } catch {} }

const nf1 = new Intl.NumberFormat('de-CH', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat('de-CH', { maximumFractionDigits: 0 });
const km = m => (m >= 100000 ? nf0 : nf1).format(m / 1000);
const pct = (a, b) => nf1.format(b > 0 ? 100 * a / b : 0);
function dur(ms) {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} Min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}
const dateFmt = new Intl.DateTimeFormat('de-CH', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('de-CH', { hour: '2-digit', minute: '2-digit' });
function ago(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 90) return 'gerade eben';
  if (s < 3600) return `vor ${Math.round(s / 60)} Min`;
  if (s < 86400) return `vor ${Math.round(s / 3600)} h`;
  return `vor ${Math.round(s / 86400)} Tagen`;
}
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function lowerBound(arr, n, v) { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; } return lo; }

let toastTimer;
function toast(msg, ms = 3500) {
  const el = $('toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}
function setLoading(text) {
  if (text == null) { $('loading').classList.add('hidden'); return; }
  $('loading').classList.remove('hidden'); $('loadingText').textContent = text;
}
const tick = () => new Promise(r => setTimeout(r, 0));

// ───────────────────────── IndexedDB ─────────────────────────
const idb = {
  db: null,
  open() {
    return new Promise((res) => {
      try {
        const r = indexedDB.open('erkunder', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('batches', { autoIncrement: true }); r.result.createObjectStore('kv'); };
        r.onsuccess = () => { this.db = r.result; res(); };
        r.onerror = () => res();
      } catch { res(); }
    });
  },
  run(store, mode, fn) {
    if (!this.db) return Promise.resolve(undefined);
    return new Promise((res) => {
      try {
        const t = this.db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => res(req ? req.result : undefined);
        t.onerror = t.onabort = () => res(undefined);
      } catch { res(undefined); }
    });
  },
  get(k) { return this.run('kv', 'readonly', s => s.get(k)); },
  set(k, v) { return this.run('kv', 'readwrite', s => s.put(v, k)); },
  addBatch(b) { return this.run('batches', 'readwrite', s => s.add(b)); },
  getBatch(k) { return this.run('batches', 'readonly', s => s.get(k)); },
  allKeys() { return this.run('batches', 'readonly', s => s.getAllKeys()).then(r => r || []); },
  allBatches() { return this.run('batches', 'readonly', s => s.getAll()).then(r => r || []); },
  async clear() { await this.run('batches', 'readwrite', s => s.clear()); await this.run('kv', 'readwrite', s => s.clear()); },
};

// ───────────────────────── GPS-Punkte ─────────────────────────
function emptyPoints() { return { n: 0, t: new Float64Array(0), lat: new Float64Array(0), lon: new Float64Array(0), acc: new Float32Array(0), spd: new Float32Array(0) }; }

// Rekonstruierte Punkte (Foto-Import, Lücken, manuell): Genauigkeit 15 m, kein Tempo
const isSynth = (acc, spd) => acc === 15 && !(spd >= 0);

// Ausgeblendete Zeiträume aus den Tags
function buildHide() {
  HIDE = Object.keys(tags).filter(k => +k < 0 && /^hide:\d+$/.test(tags[k])).map(k => [-k, +tags[k].slice(5)]).sort((a, b) => a[0] - b[0]);
}
function hiddenOverlap(a, b) { for (const [x, y] of HIDE) if (x < b && y > a) return true; return false; }
function hiddenAt(t) {
  let lo = 0, hi = HIDE.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (HIDE[m][0] <= t) lo = m + 1; else hi = m; }
  for (let k = lo - 1; k >= 0 && k >= lo - 8; k--) if (t <= HIDE[k][1]) return true;
  return false;
}

function buildPoints(list) {
  let total = 0;
  for (const b of list) total += b.t.length;
  const T = new Float64Array(total), LA = new Float64Array(total), LO = new Float64Array(total),
    AC = new Float32Array(total), SP = new Float32Array(total);
  let k = 0;
  for (const b of list) {
    for (let i = 0; i < b.t.length; i++, k++) {
      T[k] = b.t[i]; LA[k] = b.lat[i]; LO[k] = b.lon[i];
      AC[k] = b.acc[i] == null ? NaN : b.acc[i];
      SP[k] = b.spd[i] == null ? NaN : b.spd[i];
    }
  }
  // Doppelt rekonstruierte Strecken (z. B. Foto-Import zweimal mit anderen Fotos): eine spätere rekonstruierte
  // Teilstrecke, die zeitlich grösstenteils über einer früheren liegt, wird verworfen – sonst springt die Spur hin und her.
  const drop = new Uint8Array(total), runs = [];
  let rs = -1;
  const flush = e => {
    if (rs >= 0 && e - rs >= 5 && T[e - 1] > T[rs]) runs.push([T[rs], T[e - 1], rs, e]);
    rs = -1;
  };
  for (let i = 0; i < total; i++) {
    const syn = isSynth(AC[i], SP[i]);
    if (syn && rs >= 0 && T[i] >= T[i - 1] && T[i] - T[i - 1] <= 600e3) continue;
    flush(i);
    if (syn) rs = i;
  }
  flush(total);
  if (runs.length > 1) {
    const ok = [];
    for (const [a, b, i0, i1] of runs) {
      let ov = 0;
      for (const [x, y] of ok) { const o = Math.min(b, y) - Math.max(a, x); if (o > 0) ov += o; }
      if (ov > 0.5 * (b - a)) drop.fill(1, i0, i1); else ok.push([a, b]);
    }
  }
  const idx = new Uint32Array(total);
  for (let i = 0; i < total; i++) idx[i] = i;
  idx.sort((a, b) => T[a] - T[b]);
  const out = { n: 0, t: new Float64Array(total), lat: new Float64Array(total), lon: new Float64Array(total),
    acc: new Float32Array(total), spd: new Float32Array(total) };
  let last = -Infinity;
  const hide = HIDE.length > 0;
  for (let j = 0; j < total; j++) {
    const i = idx[j];
    if (drop[i] || T[i] === last || !Number.isFinite(T[i])) continue;
    if (hide && hiddenAt(T[i])) continue;
    last = T[i];
    const n = out.n++;
    out.t[n] = T[i]; out.lat[n] = LA[i]; out.lon[n] = LO[i]; out.acc[n] = AC[i]; out.spd[n] = SP[i];
  }
  WB = null; // Welt muss komplett neu berechnet werden
  return out;
}

// Schneller Weg, wenn alle neuen Punkte nach dem letzten bekannten liegen (normaler Sync)
function appendPoints(b) {
  const last = P.n ? P.t[P.n - 1] : -Infinity;
  const ord = [];
  for (let i = 0; i < b.t.length; i++) if (Number.isFinite(b.t[i]) && b.t[i] > last && !(HIDE.length && hiddenAt(b.t[i]))) ord.push(i);
  ord.sort((x, y) => b.t[x] - b.t[y]);
  const n0 = P.n, cap = n0 + ord.length;
  const grow = (A, C) => { if (A.length >= cap) return A; const a = new C(Math.max(cap, Math.ceil(A.length * 1.25))); a.set(A.subarray(0, n0)); return a; };
  const out = { n: n0, t: grow(P.t, Float64Array), lat: grow(P.lat, Float64Array), lon: grow(P.lon, Float64Array), acc: grow(P.acc, Float32Array), spd: grow(P.spd, Float32Array) };
  let prev = last;
  for (const i of ord) {
    if (b.t[i] === prev) continue;
    prev = b.t[i];
    const n = out.n++;
    out.t[n] = b.t[i]; out.lat[n] = b.lat[i]; out.lon[n] = b.lon[i];
    out.acc[n] = b.acc[i] == null ? NaN : b.acc[i]; out.spd[n] = b.spd[i] == null ? NaN : b.spd[i];
  }
  return out;
}
function canAppend(b) {
  if (!P.n) return false;
  const last = P.t[P.n - 1];
  for (let i = 0; i < b.t.length; i++) if (b.t[i] <= last) return false;
  return true;
}

// Erkennt für jeden Punkt, ob du zu Fuss oder im Fahrzeug unterwegs warst
// from > 0: nur ab einem Abschnittsbeginn (Pause > 10 Min) neu rechnen, davor das alte Ergebnis übernehmen
function classifyModes(from = 0, old = null) {
  const { t, lat, lon, acc, n } = P;
  const mode = new Uint8Array(n);
  if (from > 0 && old) mode.set(old.subarray(0, Math.min(from, old.length)));
  else from = 0;
  const V = [];
  for (let i = from; i < n; i++) if (!(acc[i] > MAX_ACC)) V.push(i);
  const m = V.length;
  if (!m) return mode;
  // Geschwindigkeit über ~30 s gemittelt: 0 = still, 1 = langsam, 2 = schnell; brk = neuer Abschnitt
  const lab = new Uint8Array(m), brk = new Uint8Array(m);
  brk[0] = 1;
  let k0 = 0;
  for (let j = 1; j < m; j++) {
    const i = V[j], ip = V[j - 1], dt = t[i] - t[ip];
    const d = haversine(lat[ip], lon[ip], lat[i], lon[i]);
    if (dt > TRIP_GAP || d > 5000 || (dt > 0 && d / (dt / 1000) > MAX_SPEED)) { brk[j] = 1; k0 = j; continue; }
    while (k0 < j - 1 && t[i] - t[V[k0 + 1]] >= 30e3) k0++;
    const a = V[k0], wdt = (t[i] - t[a]) / 1000;
    const v = wdt > 0 ? haversine(lat[a], lon[a], lat[i], lon[i]) / wdt : 0;
    lab[j] = v >= FAST_V ? 2 : v >= STILL_V ? 1 : 0;
  }
  // Läufe gleicher Kategorie
  const runs = [];
  let sec = 0;
  for (let j = 0; j < m; j++) {
    if (brk[j]) sec++;
    const r = runs[runs.length - 1];
    if (r && !brk[j] && r.lab === lab[j]) r.b = j;
    else runs.push({ lab: lab[j], a: j, b: j, sec, res: 0 });
  }
  const dur = r => t[V[r.b]] - t[V[r.a]];
  // nächster bewegter Lauf in Richtung dir (kurze Stopps überspringen, lange Stopps/Brüche beenden die Suche)
  const neighbour = (k, dir) => {
    for (let q = k + dir; q >= 0 && q < runs.length; q += dir) {
      const r = runs[q];
      if (r.sec !== runs[k].sec) return null;
      if (r.lab === 0) { if (dur(r) >= 90e3) return null; continue; }
      return r;
    }
    return null;
  };
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k];
    if (r.lab === 2) r.res = 1;
    else if (r.lab === 1) {
      const p = neighbour(k, -1), q = neighbour(k, 1);
      const pf = p?.lab === 2, qf = q?.lab === 2;
      // Stau zwischen zwei Fahrten oder kurzes Rangieren am Anfang/Ende einer Fahrt
      r.res = (pf && qf && dur(r) < 5 * 60e3) || ((pf || qf) && dur(r) < 60e3) ? 1 : 2;
    }
  }
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k];
    if (r.lab !== 0) continue;
    const p = runs[k - 1], q = runs[k + 1];
    r.res = p && p.sec === r.sec && p.res ? p.res : q && q.sec === r.sec && q.lab !== 0 ? q.res : 0;
  }
  for (const r of runs) for (let j = r.a; j <= r.b; j++) mode[V[j]] = r.res;
  // Beim Gehen nur Punkte mit genug Abstand (sonst zählt GPS-Zittern als Spaziergang)
  let anchor = -1;
  for (let j = 0; j < m; j++) {
    const i = V[j];
    if (mode[i] !== 2 || brk[j]) { anchor = mode[i] === 2 ? i : -1; continue; }
    if (anchor < 0) { anchor = i; continue; }
    const a = acc[i] > 0 ? acc[i] : 0;
    if (haversine(lat[anchor], lon[anchor], lat[i], lon[i]) >= Math.max(WALK_STEP, 1.5 * a)) anchor = i;
    else mode[i] = 0;
  }
  return mode;
}

// ───────────────────────── Strassennetz ─────────────────────────
function buildRoads(data) {
  const W = data.ways.length;
  const wayClass = new Uint8Array(W), wayOne = new Uint8Array(W), wayName = new Uint32Array(W), wayLen = new Float32Array(W);
  const wayVert0 = new Uint32Array(W + 1);
  const vKey = [], vX = [], vY = [], vSeg = [];
  const wayChunk0 = new Uint32Array(W + 1);
  const lines = new Array(W);
  const sax = [], say = [], sbx = [], sby = [], segChunk = [];
  const chunkWay = [], chunkLen = [], chunkSeg0 = [];
  const classLen = new Float64Array(data.classes.length);
  const wayZH = new Uint8Array(W);
  let outerLen = 0;

  for (let w = 0; w < W; w++) {
    const row = data.ways[w];
    const cls = row[0] & 15;
    wayClass[w] = cls; wayOne[w] = (row[0] >> 4) & 3; wayName[w] = row[1];
    wayZH[w] = data.v >= 3 ? (row[0] >> 6) & 1 : 1;
    wayVert0[w] = vKey.length;
    wayChunk0[w] = chunkWay.length;
    const coords = [], X = [], Y = [];
    let ix = 0, iy = 0;
    for (let i = 2; i < row.length; i += 2) {
      ix += row[i]; iy += row[i + 1];
      const lon = ix / 1e5, lat = iy / 1e5;
      coords.push([lon, lat]); X.push(px(lon)); Y.push(py(lat));
      vKey.push(ix * 1e7 + iy);
    }
    lines[w] = coords;

    let acc = 0, total = 0, startSeg = sax.length;
    for (let i = 0; i < X.length; i++) { vX.push(X[i]); vY.push(Y[i]); }
    for (let i = 1; i < X.length; i++) {
      vSeg.push(sax.length);
      const ax = X[i - 1], ay = Y[i - 1], dx = X[i] - ax, dy = Y[i] - ay;
      const L = Math.hypot(dx, dy);
      if (L === 0) continue;
      const n = Math.max(1, Math.ceil(L / SUB));
      for (let k = 0; k < n; k++) {
        sax.push(ax + dx * k / n); say.push(ay + dy * k / n);
        sbx.push(ax + dx * (k + 1) / n); sby.push(ay + dy * (k + 1) / n);
        segChunk.push(chunkWay.length);
        acc += L / n; total += L / n;
        if (acc >= CHUNK) {
          chunkWay.push(w); chunkLen.push(acc); chunkSeg0.push(startSeg);
          startSeg = sax.length; acc = 0;
        }
      }
    }
    if (sax.length > startSeg) {
      const hasPrev = chunkWay.length > wayChunk0[w];
      if (hasPrev && acc < CHUNK / 2) {
        const last = chunkWay.length - 1;
        chunkLen[last] += acc;
        for (let s = startSeg; s < sax.length; s++) segChunk[s] = last;
      } else {
        chunkWay.push(w); chunkLen.push(acc); chunkSeg0.push(startSeg);
      }
    }
    vSeg.push(sax.length);
    wayLen[w] = total;
    if (wayZH[w]) classLen[cls] += total; else outerLen += total;
  }
  wayChunk0[W] = chunkWay.length;
  wayVert0[W] = vKey.length;
  chunkSeg0.push(sax.length);

  const S = sax.length;
  const SAX = Float32Array.from(sax), SAY = Float32Array.from(say), SBX = Float32Array.from(sbx), SBY = Float32Array.from(sby);
  const grid = new Map();
  for (let s = 0; s < S; s++) {
    const x0 = Math.floor((Math.min(SAX[s], SBX[s]) - MATCH_R) / CELL), x1 = Math.floor((Math.max(SAX[s], SBX[s]) + MATCH_R) / CELL);
    const y0 = Math.floor((Math.min(SAY[s], SBY[s]) - MATCH_R) / CELL), y1 = Math.floor((Math.max(SAY[s], SBY[s]) + MATCH_R) / CELL);
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const key = cellKey(cx, cy);
      let a = grid.get(key);
      if (!a) grid.set(key, a = []);
      a.push(s);
    }
  }
  let totalLen = 0;
  for (const l of classLen) totalLen += l;

  return {
    W, C: chunkWay.length, S, wayClass, wayOne, wayName, wayVert0,
    vKey: Float64Array.from(vKey), vX: Float32Array.from(vX), vY: Float32Array.from(vY), vSeg: Uint32Array.from(vSeg), wayLen, wayChunk0, lines, names: data.names,
    SAX, SAY, SBX, SBY, segChunk: Uint32Array.from(segChunk),
    chunkWay: Uint32Array.from(chunkWay), chunkLen: Float32Array.from(chunkLen), chunkSeg0: Uint32Array.from(chunkSeg0),
    grid, classLen, totalLen, outerLen, wayZH, version: data.generated, box: bbox(vX, vY),
  };
}
function bbox(X, Y) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < X.length; i++) { if (X[i] < x0) x0 = X[i]; if (X[i] > x1) x1 = X[i]; if (Y[i] < y0) y0 = Y[i]; if (Y[i] > y1) y1 = Y[i]; }
  return { x0, y0, x1, y1 };
}
// Liegt der Punkt im Gebiet mit Strassendaten? (margin in m)
function inRoadArea(lon, lat, margin = 0) {
  const x = px(lon), y = py(lat), b = R.box;
  return x >= b.x0 - margin && x <= b.x1 + margin && y >= b.y0 - margin && y <= b.y1 + margin;
}
function cellKey(cx, cy) { return (cx + 5000) * 10000 + (cy + 5000); }

// ───────────────────────── Strassengebiete (Zürich + weltweit nachgeladen) ─────────────────────────
// Ein Gebiet = Strassen-Index R + erkundete Stücke (CF/CM) + Routing-Graph G + eigene Projektion.
// Zürich ist fest geladen; anderswo werden die Strassen bei Bedarf von OpenStreetMap (Overpass) geholt.
let ZHC = null, CUR = null, REGION = null, regionLock = false;
function makeCtx(R0, lon0, lat0, kx, kind) { return { R: R0, CF: new Float64Array(R0.C), CM: new Uint8Array(R0.C), G: null, lon0, lat0, kx, kind }; }
function saveCtx() { if (CUR) { CUR.R = R; CUR.CF = CF; CUR.CM = CM; CUR.G = G; } }
function useCtx(c) { saveCtx(); CUR = c; R = c.R; CF = c.CF; CM = c.CM; G = c.G; LON0 = c.lon0; LAT0 = c.lat0; KX = c.kx; }
function inZh(lon, lat, margin = 0) {
  if (!ZHC) return false;
  const b = ZHC.R.box, x = (lon - ZHC.lon0) * ZHC.kx, y = (lat - ZHC.lat0) * KY;
  return x >= b.x0 - margin && x <= b.x1 + margin && y >= b.y0 - margin && y <= b.y1 + margin;
}
const zhActive = () => CUR === ZHC;

const OVP = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const OSM_TILE = 0.1;          // Kachelgrösse in Grad (~11 km)
const OSM_MAX_AGE = 120 * 864e5;
const HW_RE = '^((motorway|trunk|primary|secondary|tertiary)(_link)?|unclassified|residential|living_street)$';
const HW_CLASSES = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street'];

// Eine Kachel von Overpass holen (oder aus dem Speicher) → [[id, flags, name, dx, dy, …], …]
async function osmTile(key) {
  const hit = await idb.get('osm:' + key);
  if (hit && Date.now() - hit.at < OSM_MAX_AGE) return hit.ways;
  const [a, b] = key.split('_').map(Number);
  const s0 = (a * OSM_TILE).toFixed(4), w0 = (b * OSM_TILE).toFixed(4), n0 = ((a + 1) * OSM_TILE).toFixed(4), e0 = ((b + 1) * OSM_TILE).toFixed(4);
  const q = `[out:json][timeout:120];way(${s0},${w0},${n0},${e0})["highway"~"${HW_RE}"]["area"!="yes"]["access"!~"^(no|private)$"]["motor_vehicle"!~"^(no|private)$"];out tags geom qt;`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of OVP) {
      try {
        const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 90000);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
        clearTimeout(to);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!Array.isArray(j.elements) || (j.remark && /error|timeout|runtime/i.test(j.remark))) throw new Error(j.remark || 'ungültig');
        const ways = [];
        for (const el of j.elements) {
          if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
          const hw = (el.tags?.highway || '').replace(/_link$/, ''), c = HW_CLASSES.indexOf(hw);
          if (c < 0) continue;
          const ow = el.tags.oneway;
          let one = 0;
          if (ow === 'yes' || ow === 'true' || ow === '1') one = 1;
          else if (ow === '-1' || ow === 'reverse') one = 2;
          else if (ow !== 'no' && (el.tags.highway === 'motorway' || el.tags.highway === 'motorway_link' || el.tags.junction === 'roundabout' || el.tags.junction === 'circular')) one = 1;
          const row = [el.id, c | (one << 4) | (1 << 6), el.tags.name || el.tags.ref || ''];
          let qx = 0, qy = 0, first = true;
          for (const g of el.geometry) {
            if (!g) continue;
            const x = Math.round(g.lon * 1e5), y = Math.round(g.lat * 1e5);
            if (!first && x === qx && y === qy) continue;
            row.push(x - qx, y - qy); qx = x; qy = y; first = false;
          }
          if (row.length >= 7) ways.push(row);
        }
        await idb.set('osm:' + key, { at: Date.now(), ways });
        return ways;
      } catch (e) { lastErr = e; }
    }
    await new Promise(r => setTimeout(r, 4000));
  }
  if (hit) return hit.ways; // lieber alte Daten als keine
  throw lastErr || new Error('Overpass nicht erreichbar');
}

function tilesAround(lon, lat, radius) {
  const dLat = radius / 111320, dLon = radius / (111320 * Math.cos(lat * Math.PI / 180));
  const keys = [];
  for (let a = Math.floor((lat - dLat) / OSM_TILE); a <= Math.floor((lat + dLat) / OSM_TILE); a++)
    for (let b = Math.floor((lon - dLon) / OSM_TILE); b <= Math.floor((lon + dLon) / OSM_TILE); b++) keys.push(`${a}_${b}`);
  return keys;
}

// Strassen rund um (lon, lat) laden und als Gebiet aufbereiten (inkl. erkundeter Stücke aus allen GPS-Punkten)
async function getRegion(lon, lat, radius) {
  let keys = tilesAround(lon, lat, radius);
  while (keys.length > 9 && radius > 3000) { radius *= 0.8; keys = tilesAround(lon, lat, radius); }
  const sig = keys.join(',');
  if (REGION && REGION.sig === sig && REGION.n === P.n && REGION.hide === HIDE.length) return REGION;
  const rows = new Map();
  for (let i = 0; i < keys.length; i++) {
    if (keys.length > 1) toast(`Strassen laden … ${i + 1}/${keys.length}`, 20000);
    for (const w of await osmTile(keys[i])) rows.set(w[0], w);
  }
  if (keys.length > 1) $('toast').classList.add('hidden');
  if (!rows.size) return null;
  const names = [''], nameIdx = new Map([['', 0]]), ways = [];
  for (const w of rows.values()) {
    let n = nameIdx.get(w[2]);
    if (n === undefined) { n = names.length; names.push(w[2]); nameIdx.set(w[2], n); }
    ways.push([w[1], n, ...w.slice(3)]);
  }
  // Gebiet aufbauen: kurz auf die Projektion des Gebiets umschalten (synchron, ohne await dazwischen)
  const prev = CUR;
  const kx = 111320 * Math.cos(lat * Math.PI / 180);
  const tmp = { R, CF, CM, G, lon0: lon, lat0: lat, kx };
  useCtx(tmp);
  const ctx = makeCtx(buildRoads({ v: 3, generated: new Date().toISOString(), classes: HW_CLASSES, names, ways }), lon, lat, kx, 'region');
  CUR = null; useCtx(ctx);
  processRegion();
  saveCtx(); CUR = null; useCtx(prev);
  Object.assign(ctx, { sig, n: P.n, hide: HIDE.length });
  REGION = ctx;
  return ctx;
}

// Erkundete Stücke im aktiven (Welt-)Gebiet aus allen Punkten in der Nähe berechnen
function processRegion() {
  const { t, lat, lon, n } = P;
  const b = R.box, m = 3000;
  const inB = i => { const x = px(lon[i]), y = py(lat[i]); return x >= b.x0 - m && x <= b.x1 + m && y >= b.y0 - m && y <= b.y1 + m; };
  let prev = -1, bit = 1;
  const mark = (c, ts) => { CM[c] |= bit; if (!CF[c] || ts < CF[c]) CF[c] = ts; };
  for (let i = 0; i < n; i++) {
    const md = MODE[i];
    if (!md) continue;
    if (prev >= 0 && (inB(i) || inB(prev))) { bit = md; matchPair(t[prev], lat[prev], lon[prev], t[i], lat[i], lon[i], PRM[md], mark); }
    prev = i;
  }
}

// Führt fn im Gebiet um (lon, lat) aus – in Zürich direkt, sonst mit nachgeladenen Strassen
async function withArea(lon, lat, radius, fn) {
  if (inZh(lon, lat, 1500)) return fn(ZHC);
  let ctx;
  try { ctx = await getRegion(lon, lat, radius); }
  catch (e) { toast(`Strassen konnten nicht geladen werden (${e.message})`, 5000); return null; }
  if (!ctx) { toast('Keine Strassen in der Nähe gefunden', 4000); return null; }
  while (regionLock) await new Promise(r => setTimeout(r, 100));
  regionLock = true;
  useCtx(ctx);
  try { return await fn(ctx); }
  finally { useCtx(ZHC); regionLock = false; }
}

// Nächstes Segment zu (x,y); optional mit Fahrtrichtung (hx,hy)
function nearestSeg(x, y, hx, hy, r, wide) {
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  let best = -1, bd = r * r;
  const span = wide ? 1 : 0;
  for (let ox = -span; ox <= span; ox++) for (let oy = -span; oy <= span; oy++) {
    const arr = R.grid.get(cellKey(cx + ox, cy + oy));
    if (!arr) continue;
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i];
      const ax = R.SAX[s], ay = R.SAY[s], dx = R.SBX[s] - ax, dy = R.SBY[s] - ay;
      const L2 = dx * dx + dy * dy;
      let u = L2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const ex = ax + u * dx - x, ey = ay + u * dy - y, d2 = ex * ex + ey * ey;
      if (d2 >= bd) continue;
      if ((hx || hy) && L2 > 0 && Math.abs(dx * hx + dy * hy) / Math.sqrt(L2) < COS_HEADING) continue;
      bd = d2; best = s;
    }
  }
  return best;
}

// ───────────────────────── Abdeckung berechnen ─────────────────────────
// Verarbeitet alle Punktpaare ab Zeitpunkt tFrom. Idempotent: CF = frühester Zeitpunkt.
function processFrom(tFrom) {
  const { t, lat, lon, n } = P;
  let i = Number.isFinite(tFrom) ? lowerBound(t, n, tFrom) : 0;
  let prev = -1;
  for (let k = i - 1; k >= 0; k--) if (MODE[k]) { prev = k; break; }
  let newly = 0, bit = 1;
  const mark = (c, ts) => {
    CM[c] |= bit;
    const cur = CF[c];
    if (cur === 0) { newly += R.chunkLen[c]; CF[c] = ts; }
    else if (ts < cur) CF[c] = ts;
  };
  for (; i < n; i++) {
    const m = MODE[i];
    if (!m) continue;
    if (prev >= 0) { bit = m; matchPair(t[prev], lat[prev], lon[prev], t[i], lat[i], lon[i], PRM[m], mark); }
    prev = i;
  }
  return newly;
}

// Ordnet die Strecke zwischen zwei GPS-Punkten den Strassenstücken zu
function matchPair(t0, lat0, lon0, t1, lat1, lon1, p, mark) {
  const dt = t1 - t0;
  const ax = px(lon0), ay = py(lat0), bx = px(lon1), by = py(lat1);
  const d = Math.hypot(bx - ax, by - ay);
  const v = d / (dt / 1000);
  if (!(dt > 0 && dt <= p.gapT && d <= p.gapD && v >= p.minV && v <= p.maxV)) return;
  const hx = (bx - ax) / d, hy = (by - ay) / d;
  const steps = Math.max(1, Math.ceil(d / STEP));
  for (let k = 0; k <= steps; k++) {
    const f = k / steps;
    const s = nearestSeg(ax + (bx - ax) * f, ay + (by - ay) * f, hx, hy, MATCH_R, false);
    if (s >= 0) mark(R.segChunk[s], t0 + dt * f);
  }
}

async function saveCoverage() {
  if (!zhActive()) return;
  await idb.set('coverage', { version: R.version, alg: ALG, n: P.n, cf: CF.buffer.slice(0), cm: CM.buffer.slice(0) });
}

// ───────────────────────── Fahrten & Statistik ─────────────────────────
function computeTrips() {
  const { t, lat, lon, acc, spd, n } = P;
  const trips = [];
  let cur = null, prev = -1;
  const close = () => { if (cur && cur.dist >= (cur.mode === 2 ? 200 : 500)) trips.push(cur); cur = null; };
  for (let i = 0; i < n; i++) {
    const m = MODE[i];
    if (!m) continue;
    if (!cur || t[i] - t[prev] > TRIP_GAP || m !== cur.mode) {
      close();
      cur = { mode: m, start: t[i], end: t[i], dist: 0, moving: 0, maxSpd: 0, newLen: 0 };
    } else {
      const p = PRM[m], dt = t[i] - t[prev];
      const d = haversine(lat[prev], lon[prev], lat[i], lon[i]);
      const v = d / (dt / 1000);
      if (dt > 0 && v >= p.minV && v <= p.maxV) { cur.dist += d; cur.moving += dt; }
      cur.end = t[i];
    }
    if (m === 1 && spd[i] > 0 && spd[i] < MAX_SPEED && !(acc[i] > 25) && spd[i] > cur.maxSpd) cur.maxSpd = spd[i];
    prev = i;
  }
  close();
  // Höchstgeschwindigkeit nur aus echter GPS-Geschwindigkeit (Overland). Bei GPX/Foto-Import ohne Tempo-Angabe
  // ist das berechnete Tempo zu unzuverlässig (Sprünge, rekonstruierte Strecken) → dort nur Durchschnitt zeigen.
  for (const tr of trips) { tr.gps = tr.maxSpd > 0; tr.top = tr.gps ? tr.maxSpd : 0; }
  // Neu erkundete Strecke je Fahrt (weltweit, aus den Rasterzellen)
  for (const tr of trips) tr.newLen = sumNew(tr.start - 1000, tr.end + 1000);
  return trips;
}

// Fahrzeug einer Fahrt (Schlüssel = Startzeit; tolerant falls sich die Fahrtgrenzen verschoben haben)
function tagKeys(tr) { return Object.keys(tags).filter(k => +k >= tr.start && +k <= tr.end); }
function tagFor(tr) { return tags[tr.start] || tags[tagKeys(tr)[0]] || null; }

function coverageStats() {
  const classDriven = new Float64Array(R.classLen.length);
  let driven = 0, drivenOuter = 0, drivenWeek = 0, walked = 0;
  const weekAgo = Date.now() - 7 * 864e5;
  for (let c = 0; c < R.C; c++) {
    const f = CF[c];
    if (!f) continue;
    const L = R.chunkLen[c];
    const w = R.chunkWay[c];
    if (R.wayZH[w]) {
      driven += L; classDriven[R.wayClass[w]] += L;
      if (f >= weekAgo) drivenWeek += L;
      if (CM[c] === 2) walked += L;
    } else drivenOuter += L;
  }
  return { driven, drivenOuter, drivenWeek, walked, classDriven };
}

// Welt-Statistik aus den Rasterzellen
function worldStats() {
  const W = WORLD || { total: 0, byMode: [0, 0, 0], newT: [], newL: [], countries: [] };
  const nt = W.newT, N = nt.length, now = Date.now();
  const since = ms => sumNew(now - ms, Infinity);
  const monday = new Date(); monday.setHours(0, 0, 0, 0); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const w0 = monday.getTime() - 11 * 7 * 864e5;
  const weeks = new Float64Array(12);
  for (let k = lowerBound(nt, N, w0); k < N; k++) weeks[Math.min(11, Math.floor((nt[k] - w0) / (7 * 864e5)))] += W.newL[k];
  return { total: W.total, drive: W.byMode[1], walk: W.byMode[2],
    week: since(7 * 864e5), month: since(30 * 864e5), weeks, w0, countries: W.countries.length };
}

// Neu erkundete Meter im Zeitraum [a, b)
function sumNew(a, b) {
  if (!WORLD) return 0;
  const nt = WORLD.newT, N = nt.length;
  let s = 0;
  for (let k = lowerBound(nt, N, a), e = b === Infinity ? N : lowerBound(nt, N, b); k < e; k++) s += WORLD.newL[k];
  return s;
}

// Level nach erkundeten km: Level L ab 25·(L-1)² km → LVL 10 ≈ 2'000 km, LVL 30 ≈ 21'000 km,
// LVL 50 ≈ 60'000 km (1½× um die Erde), LVL 100 (Endboss) ≈ 245'000 km – zwei Drittel des Wegs zum Mond.
const LVL_K = 25;
const RANKS = [[1, 'Frischling'], [3, 'Pendler'], [6, 'Pfadfinder'], [10, 'Entdecker'], [15, 'Kartograf'],
  [22, 'Weltenbummler'], [30, 'Grenzgänger'], [40, 'Legende'], [55, 'Mythos'], [75, 'Titan'], [100, 'Endboss']];
function level(m) {
  const k = m / 1000, L = Math.floor(Math.sqrt(k / LVL_K)) + 1;
  const lo = LVL_K * (L - 1) ** 2, hi = LVL_K * L ** 2;
  let rank = RANKS[0][1], nextRank = null;
  for (const [l, r] of RANKS) { if (L >= l) rank = r; else if (!nextRank) nextRank = [l, r, LVL_K * (l - 1) ** 2 - k]; }
  return { L, frac: (k - lo) / (hi - lo), rank, next: hi - k, nextRank };
}

// ───────────────────────── Karte ─────────────────────────
async function initMap() {
  let style;
  try {
    const r = await fetch(STYLE_URL);
    if (!r.ok) throw 0;
    style = await r.json();
    for (const l of style.layers) {
      if (l.type === 'line' && l['source-layer'] === 'transportation') {
        l.paint = { ...(l.paint || {}), 'line-opacity': 0.55 };
      }
    }
  } catch {
    style = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0e121a' } }] };
  }
  map = new maplibregl.Map({
    container: 'map', style, center: CENTER, zoom: 9.6, minZoom: 1.5, maxZoom: 19,
    dragRotate: false, pitchWithRotate: false, attributionControl: { compact: true },
  });
  map.touchZoomRotate.disableRotation();
  geo = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: false });
  map.addControl(geo, 'top-right');
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: '© OpenStreetMap' }));

  await new Promise(res => map.on('load', res));
  const before = map.getStyle().layers.find(l => l.type === 'symbol')?.id;
  map.addSource('network', { type: 'geojson', data: empty(), tolerance: 0.5 });
  map.addSource('driven', { type: 'geojson', data: empty(), tolerance: 0.3 });
  map.addSource('target', { type: 'geojson', data: empty() });

  const w = (a, b, c, d) => ['interpolate', ['exponential', 1.6], ['zoom'], 8, a, 12, b, 15, c, 18, d];
  const cf = ['match', ['get', 'c'], [0, 1], 1.6, [2, 3], 1.3, 1];
  const wc = (a, b, c, d) => ['interpolate', ['exponential', 1.6], ['zoom'], 8, ['*', cf, a], 12, ['*', cf, b], 15, ['*', cf, c], 18, ['*', cf, d]];
  map.addLayer({ id: 'network', type: 'line', source: 'network',
    layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': '#6f7a8c', 'line-opacity': 0.55,
      'line-width': wc(0.3, 0.9, 2.2, 6) } }, before);
  const col = ['match', ['get', 'm'], 2, COL_WALK, COL_DRIVE];
  map.addLayer({ id: 'driven-glow', type: 'line', source: 'driven', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': col, 'line-opacity': 0.35, 'line-blur': w(2, 3, 5, 8), 'line-width': w(3, 5, 11, 26) } }, before);
  map.addLayer({ id: 'driven', type: 'line', source: 'driven', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': col, 'line-width': w(0.9, 1.8, 3.6, 9) } }, before);
  map.addLayer({ id: 'target-line', type: 'line', source: 'target', filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-cap': 'round' }, paint: { 'line-color': '#f59e0b', 'line-width': w(3, 5, 9, 16), 'line-opacity': 0.85, 'line-dasharray': [1.5, 1] } });
  map.addLayer({ id: 'target-pt', type: 'circle', source: 'target', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 9, 'circle-color': '#f59e0b', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } });

  map.addSource('sat', { type: 'raster', tileSize: 256, maxzoom: 18, attribution: 'Esri, Maxar, Earthstar Geographics',
    tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'] });
  map.addLayer({ id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' },
    paint: { 'raster-brightness-max': 0.72, 'raster-saturation': -0.15, 'raster-fade-duration': 150 } }, before);
  map.on('render', () => { if (story.on) drawStory(); });
  map.addSource('tracks', { type: 'geojson', data: empty(), tolerance: 0.6 });
  map.addSource('live', { type: 'geojson', data: empty() });
  for (const src of ['tracks', 'live']) {
    map.addLayer({ id: `${src}-glow`, type: 'line', source: src, layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': col, 'line-opacity': 0.35, 'line-blur': w(2, 3, 5, 8), 'line-width': w(3, 5, 11, 26) } }, 'driven-glow');
    map.addLayer({ id: src, type: 'line', source: src, layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': col, 'line-width': w(1.2, 2, 3.6, 9) } }, 'driven-glow');
  }
  map.addSource('route', { type: 'geojson', data: empty() });
  map.addLayer({ id: 'route-casing', type: 'line', source: 'route', filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#2a0a2a', 'line-width': w(4, 6, 10, 18), 'line-opacity': 0.8 } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#f59e0b', 'line-width': w(2, 3.5, 6, 11) } });
  map.addLayer({ id: 'route-stops', type: 'circle', source: 'route', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 6, 'circle-color': '#fff', 'circle-stroke-color': '#f59e0b', 'circle-stroke-width': 3 } });
  // Länder- & Städtekarte
  map.addSource('countries', { type: 'geojson', data: empty(), tolerance: 1 });
  map.addSource('cities', { type: 'geojson', data: empty() });
  map.addLayer({ id: 'countries-fill', type: 'fill', source: 'countries', layout: { visibility: 'none' },
    paint: { 'fill-color': ['interpolate', ['linear'], ['get', 'e'], 0, '#1b3a6b', 100, '#2a62c9', 1000, '#00b8e6', 5000, '#00e5ff', 15000, '#b6ff3b'], 'fill-opacity': 0.38 } }, 'tracks-glow');
  map.addLayer({ id: 'countries-line', type: 'line', source: 'countries', layout: { visibility: 'none' }, paint: { 'line-color': '#7cf8ff', 'line-width': 1, 'line-opacity': 0.6 } }, 'tracks-glow');
  map.addLayer({ id: 'cities-pt', type: 'circle', source: 'cities', layout: { visibility: 'none' },
    paint: { 'circle-radius': ['interpolate', ['linear'], ['get', 'e'], 0, 3, 50, 6, 500, 10], 'circle-color': '#ffc53d', 'circle-stroke-color': '#1a1200', 'circle-stroke-width': 1.5 } });
  // Zeitreise & ausgewählte Tour
  map.addSource('tt', { type: 'geojson', data: empty(), tolerance: 0.5 });
  map.addSource('tthead', { type: 'geojson', data: empty() });
  map.addSource('sel', { type: 'geojson', data: empty() });
  map.addLayer({ id: 'tt-glow', type: 'line', source: 'tt', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': col, 'line-opacity': 0.35, 'line-blur': w(2, 3, 5, 8), 'line-width': w(3, 5, 11, 26) } });
  map.addLayer({ id: 'tt', type: 'line', source: 'tt', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': col, 'line-width': w(1.2, 2, 3.6, 9) } });
  map.addLayer({ id: 'tt-head', type: 'circle', source: 'tthead', layout: { visibility: 'none' },
    paint: { 'circle-radius': 8, 'circle-color': '#f59e0b', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
  map.addLayer({ id: 'sel-casing', type: 'line', source: 'sel', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': w(4, 6, 9, 16), 'line-opacity': 0.9 } });
  map.addLayer({ id: 'sel', type: 'line', source: 'sel', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['coalesce', ['get', 'c'], ['match', ['get', 'm'], 2, COL_WALK, '#f59e0b']], 'line-width': w(2, 3.5, 6, 11) } });
  map.on('click', 'cities-pt', e => {
    const f = e.features[0]; if (!f) return;
    new maplibregl.Popup({ closeButton: false }).setLngLat(f.geometry.coordinates).setHTML(`<b>${esc(f.properties.n)}</b><br>${km(f.properties.e * 1000)} km erkundet`).addTo(map);
  });
  map.on('move', scheduleFog);
  window.addEventListener('resize', () => { scheduleFog(); if (story.on) sizeStoryCanvas(); });
  map.addSource('me', { type: 'geojson', data: empty() });
  map.addLayer({ id: 'me-halo', type: 'circle', source: 'me', paint: { 'circle-radius': 18, 'circle-color': '#3d8bff', 'circle-opacity': 0.2 } });
  map.addLayer({ id: 'me', type: 'circle', source: 'me', paint: { 'circle-radius': 8, 'circle-color': '#3d8bff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
  map.on('dragstart', () => { if (drive.on) drive.followPause = Date.now() + 15000; });
  map.on('click', onMapClick);
  mapReady = true;
}
const empty = () => ({ type: 'FeatureCollection', features: [] });

function renderNetwork() {
  return; // Eigenes Strassennetz wird nicht mehr gezeichnet – die Hintergrundkarte zeigt überall die Strassen
  if (!mapReady) return;
  const feats = new Array(R.W);
  for (let w = 0; w < R.W; w++) feats[w] = { type: 'Feature', properties: { c: R.wayClass[w] }, geometry: { type: 'LineString', coordinates: R.lines[w] } };
  map.getSource('network').setData({ type: 'FeatureCollection', features: feats });
}

function renderDriven() {
  if (!mapReady || !zhActive()) return;
  const feats = [];
  const recent = Date.now() - 7 * 864e5;
  for (let w = 0; w < R.W; w++) {
    const c0 = R.wayChunk0[w], c1 = R.wayChunk0[w + 1];
    let runStart = -1, runKey = 0;
    for (let c = c0; c <= c1; c++) {
      const on = c < c1 && CF[c] > 0;
      const key = on ? (CF[c] >= recent ? 4 : 0) | (CM[c] & 1 ? 1 : 2) : 0;
      if (runStart >= 0 && (!on || key !== runKey)) {
        feats.push(chunkLine(runStart, c, runKey & 4, runKey & 3));
        runStart = -1;
      }
      if (on && runStart < 0) { runStart = c; runKey = key; }
    }
  }
  map.getSource('driven').setData({ type: 'FeatureCollection', features: feats });
}
function chunkLine(cFrom, cTo, recent, m = 1) {
  const s0 = R.chunkSeg0[cFrom], s1 = R.chunkSeg0[cTo];
  const coords = [[ux(R.SAX[s0]), uy(R.SAY[s0])]];
  for (let s = s0; s < s1; s++) coords.push([ux(R.SBX[s]), uy(R.SBY[s])]);
  return { type: 'Feature', properties: { r: !!recent, m }, geometry: { type: 'LineString', coordinates: coords } };
}

function onMapClick(e) {
  const { lng, lat } = e.lngLat;
  if (fog.tt) return;
  if (!zhActive()) return;
  if (!inZh(lng, lat, 200)) return worldPopup(e);
  const s = nearestSeg(px(lng), py(lat), 0, 0, 35, true);
  let html;
  let dest = [lat, lng];
  if (s >= 0) {
    const c = R.segChunk[s], w = R.chunkWay[c];
    const name = R.names[R.wayName[w]] || CLASS_LABEL[R.wayClass[w]];
    const f = CF[c];
    const how = CM[c] & 1 ? (CM[c] & 2 ? '🚗🚶' : '🚗') : '🚶';
    const status = f ? `<span class="ok">${how} Erkundet am ${new Date(f).toLocaleDateString('de-CH')}</span>` : '<span style="color:#e0b04a">Noch nicht erkundet</span>';
    dest = [uy((R.SAY[s] + R.SBY[s]) / 2), ux((R.SAX[s] + R.SBX[s]) / 2)];
    html = `<b>${esc(name)}</b><br><span style="color:#8a93a3">${CLASS_LABEL[R.wayClass[w]]}</span><br>${status}`;
  } else {
    html = '<b>Kein erfasster Strassenabschnitt</b>';
  }
  html += `<br><a class="btn primary" style="margin-top:8px;padding:7px 10px" href="${navUrl(dest[0], dest[1])}" target="_blank" rel="noopener">Hierhin navigieren</a>`;
  new maplibregl.Popup({ closeButton: false, maxWidth: '260px' }).setLngLat(e.lngLat).setHTML(html).addTo(map);
}

// ───────────────────────── Fahrspuren (weltweit) & Länder ─────────────────────────
let COUNTRIES = null, countriesLoading = null;
function loadCountries() {
  if (!countriesLoading) countriesLoading = fetch('geo/countries.json').then(r => r.json()).then(d => { COUNTRIES = d; return d; }).catch(() => null);
  return countriesLoading;
}
function inRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inCountry(c, lon, lat) {
  if (lon < c.b[0] || lon > c.b[2] || lat < c.b[1] || lat > c.b[3]) return false;
  for (const poly of c.p) {
    if (!inRing(poly[0], lon, lat)) continue;
    let hole = false;
    for (let k = 1; k < poly.length; k++) if (inRing(poly[k], lon, lat)) { hole = true; break; }
    if (!hole) return true;
  }
  return false;
}
function countryAt(lon, lat, hint) {
  if (!COUNTRIES) return null;
  if (hint && inCountry(hint, lon, lat)) return hint;
  for (const c of COUNTRIES) if (inCountry(c, lon, lat)) return c;
  return null;
}
const flag = c => c && c.length === 2 ? String.fromCodePoint(...[...c.toUpperCase()].map(ch => 0x1F1A5 + ch.charCodeAt(0))) : '🏳️';

// Rasterzelle (~50 m) eines Punkts – Längenmass je Breitenband, damit die Zellen überall etwa gleich gross sind
function worldCell(lat, lon) {
  const yi = Math.floor(lat * 111320 / CELLM);
  const c = Math.cos(((yi + 0.5) * CELLM / 111320) * Math.PI / 180);
  const xi = Math.floor(lon * 111320 * Math.max(0.01, c) / CELLM);
  return (yi + 300000) * 2e6 + (xi + 1e6);
}
// Läuft die Strecke in kleinen Schritten ab; cb(t, m) für Meter in bisher unbesuchten Zellen.
// st = { seen: Set, cur: Zelle, die gerade zum ersten Mal durchquert wird }
function walkCells(st, t0, lat0, lon0, t1, lat1, lon1, d, cb) {
  const steps = Math.max(1, Math.ceil(d / (CELLM * 0.3))), len = d / steps;
  for (let k = 1; k <= steps; k++) {
    const f = k / steps, key = worldCell(lat0 + (lat1 - lat0) * f, lon0 + (lon1 - lon0) * f);
    if (!st.seen.has(key)) { st.seen.add(key); st.cur = key; cb(t0 + (t1 - t0) * f, len); }
    else if (key === st.cur) cb(t0 + (t1 - t0) * f, len);
    else st.cur = -1;
  }
}

// Welt: einmalig besuchte Zellen (= erkundete km), Länder, Spuren für die Karte.
// Wird inkrementell gerechnet: Der "Basis"-Zustand reicht bis zum Beginn des letzten Abschnitts (Pause > 10 Min) –
// davor ändert sich nichts mehr. Bei einem Sync wird die Basis nur verlängert und der letzte Abschnitt neu gerechnet.
const TZ = new Date().getTimezoneOffset() * 60000;
const dayOf = t => Math.floor((t - TZ) / 864e5);   // lokaler Kalendertag (Sommerzeit egal)
const BIN = 0.02; // Grob-Raster (~2 km) für Städte, Nebel bei kleinem Zoom, Jahresbilder
const binKey = (lat, lon) => (Math.floor(lat / BIN) + 5000) * 20000 + (Math.floor(lon / BIN) + 10000);
const binLat = k => (Math.floor(k / 20000) - 5000 + 0.5) * BIN, binLon = k => (k % 20000 - 10000 + 0.5) * BIN;
let WB = null; // { st, S } – Basis-Zustand bis Punkt-Index S (exklusiv)

function worldInit() {
  return { lines: [], countries: new Map(), seen: new Set(), cur: -1, newT: [], newL: [], byMode: [0, 0, 0], total: 0,
    line: null, lastAdded: -1, prev: -1, trip: 0, prevMode: 0, cHint: null, cAcc: 1e9, curC: null, ce: null,
    x0: 180, y0: 90, x1: -180, y1: -90, bins: new Map(), years: new Map(), dayC: new Map() };
}
function cloneCountry(c) { return { ...c, trips: new Set(c.trips) }; }
// Kopie der Basis für den letzten (noch veränderlichen) Abschnitt; neue Zellen landen in einem eigenen Set
function worldFork(base) {
  const bs = base.seen, ov = new Set();
  const countries = new Map();
  for (const [k, c] of base.countries) countries.set(k, cloneCountry(c));
  const years = new Map();
  for (const [y, m] of base.years) years.set(y, new Map(m));
  const dayC = new Map();
  for (const [d, set] of base.dayC) dayC.set(d, new Set(set));
  return { ...base, seen: { has: k => bs.has(k) || ov.has(k), add: k => ov.add(k) }, cur: -1,
    lines: [], newT: [], newL: [], byMode: base.byMode.slice(), countries, years, dayC, bins: new Map(), line: null, lastAdded: -1,
    ce: base.ce ? countries.get(base.ce.code || base.ce.name) || null : null };
}
function worldRun(st, from, to) {
  const { t, lat, lon } = P;
  const endLine = () => { if (st.line && st.line.c.length > 1) st.lines.push(st.line); st.line = null; st.lastAdded = -1; };
  let m = 0;
  const credit = (ts, L) => {
    st.newT.push(ts); st.newL.push(L); st.byMode[m] += L; st.total += L;
    if (st.ce) st.ce.explored += L;
  };
  for (let i = from; i < to; i++) {
    m = MODE[i];
    if (!m) continue;
    const prev = st.prev;
    if (prev >= 0) {
      const dt = t[i] - t[prev], p = PRM[m];
      if (dt > TRIP_GAP || m !== st.prevMode) st.trip++;
      const d = haversine(lat[prev], lon[prev], lat[i], lon[i]);
      const v = d / (dt / 1000);
      const moving = dt > 0 && dt <= Math.max(p.gapT, 5 * 60e3) && d <= Math.max(p.gapD, 5000) && v >= p.minV && v <= p.maxV;
      if (moving) {
        if (lon[i] < st.x0) st.x0 = lon[i]; if (lon[i] > st.x1) st.x1 = lon[i]; if (lat[i] < st.y0) st.y0 = lat[i]; if (lat[i] > st.y1) st.y1 = lat[i];
        st.cAcc += d;
        if (st.cAcc >= 500 || !st.curC) {
          st.curC = countryAt(lon[i], lat[i], st.cHint) || st.curC; st.cHint = st.curC; st.cAcc = 0;
          st.ce = null;
          if (st.curC) {
            const key = st.curC.c || st.curC.n;
            st.ce = st.countries.get(key);
            if (!st.ce) st.countries.set(key, st.ce = { name: st.curC.n, code: st.curC.c, dist: 0, explored: 0, walk: 0, drive: 0, trips: new Set(), first: t[i] });
          }
        }
        if (st.ce) {
          st.ce.dist += d; st.ce[m === 2 ? 'walk' : 'drive'] += d; st.ce.trips.add(st.trip);
          const y = new Date(t[i]).getFullYear();
          let ym = st.years.get(y);
          if (!ym) st.years.set(y, ym = new Map());
          ym.set(st.ce.code || st.ce.name, (ym.get(st.ce.code || st.ce.name) || 0) + d);
          const dk = dayOf(t[i]);
          let ds = st.dayC.get(dk);
          if (!ds) st.dayC.set(dk, ds = new Set());
          ds.add(st.ce.code || st.ce.name);
        }
        const before = st.total;
        walkCells(st, t[prev], lat[prev], lon[prev], t[i], lat[i], lon[i], d, credit);
        if (st.total > before) { const bk = binKey(lat[i], lon[i]); st.bins.set(bk, (st.bins.get(bk) || 0) + st.total - before); }
        // Spur zeichnen: Spaziergänge überall, Fahrten ausserhalb des Zürcher Strassennetzes
        const show = m === 2 || !(ZHC && inZh(lon[prev], lat[prev]) && inZh(lon[i], lat[i]));
        if (show) {
          if (st.line && st.line.m !== m) endLine();
          if (!st.line) { st.line = { m, t: t[prev], c: [[lon[prev], lat[prev]]] }; st.lastAdded = prev; }
          if (haversine(lat[st.lastAdded], lon[st.lastAdded], lat[i], lon[i]) >= (m === 2 ? 10 : 25)) { st.line.c.push([lon[i], lat[i]]); st.lastAdded = i; }
        } else endLine();
      } else { st.cur = -1; if (!(dt > 0 && dt <= 5 * 60e3 && d <= 5000)) { endLine(); st.curC = null; st.ce = null; } }
    }
    st.prev = i; st.prevMode = m;
  }
}
// Index ab dem sich die Berechnung noch ändern kann: Beginn des letzten Abschnitts nach einer Pause > 10 Min
function stableIndex() {
  const { t, n } = P;
  for (let i = n - 1; i > 0; i--) if (t[i] - t[i - 1] > TRIP_GAP) return i;
  return 0;
}
function computeWorld() {
  if (!WB) WB = { st: worldInit(), S: 0 };
  const S = Math.min(stableIndex(), P.n);
  if (S > WB.S) { worldRun(WB.st, WB.S, S); WB.S = S; }
  const base = WB.st, tail = worldFork(base);
  worldRun(tail, WB.S, P.n);
  // offene Linie der Basis gehört dazu (sie wird erst beim nächsten Abschnitt abgeschlossen)
  const lines = base.lines.concat(base.line && base.line.c.length > 1 ? [base.line] : [], tail.lines, tail.line && tail.line.c.length > 1 ? [tail.line] : []);
  let bins = base.bins;
  if (tail.bins.size) { bins = new Map(base.bins); for (const [k, v] of tail.bins) bins.set(k, (bins.get(k) || 0) + v); }
  // newT ist zeitlich sortiert (Punkte sind sortiert) → Binärsuche möglich
  return { lines, cells: tail, newT: base.newT.concat(tail.newT), newL: base.newL.concat(tail.newL), byMode: tail.byMode, total: tail.total,
    countries: [...tail.countries.values()].sort((a, b) => b.explored - a.explored || b.dist - a.dist), years: tail.years, dayC: tail.dayC, bins,
    bounds: tail.x1 >= tail.x0 ? [[tail.x0, tail.y0], [tail.x1, tail.y1]] : null };
}
function haversine(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 12742018 * Math.asin(Math.sqrt(a));
}
function renderTracks() {
  WORLD = computeWorld();
  if (!mapReady) return;
  map.getSource('tracks').setData({ type: 'FeatureCollection', features: WORLD.lines.map(l => ({ type: 'Feature', properties: { m: l.m }, geometry: { type: 'LineString', coordinates: l.c } })) });
}
function renderLive() {
  if (!mapReady) return;
  const b = drive.buf, c = [];
  if (b) for (let i = 0; i < b.t.length; i++) c.push([b.lon[i], b.lat[i]]);
  map.getSource('live').setData(c.length > 1 ? { type: 'Feature', properties: { m: drive.mode || 1 }, geometry: { type: 'LineString', coordinates: c } } : empty());
}
function showAllTrips() {
  if (!WORLD?.bounds) { toast('Noch keine Fahrten'); return; }
  document.querySelectorAll('.sheet').forEach(s => s.classList.add('hidden'));
  map.fitBounds(WORLD.bounds, { padding: { top: 210, bottom: 120, left: 40, right: 40 }, maxZoom: 14, duration: 900 });
}

// ───────────────────────── Erkunden ─────────────────────────
function navUrl(lat, lon) {
  const ll = `${lat.toFixed(6)},${lon.toFixed(6)}`;
  return cfg.gmApp
    ? `comgooglemaps://?daddr=${ll}&directionsmode=driving`
    : `https://www.google.com/maps/dir/?api=1&destination=${ll}&travelmode=driving`;
}

function getPosition() {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      p => res([p.coords.longitude, p.coords.latitude]),
      () => res(null), { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  });
}

function findTarget(lon, lat) {
  const wayDriven = new Float64Array(R.W);
  for (let c = 0; c < R.C; c++) if (CF[c]) wayDriven[R.chunkWay[c]] += R.chunkLen[c];
  const x = px(lon), y = py(lat);
  let best = -1, bd = Infinity;
  for (let c = 0; c < R.C; c++) {
    if (CF[c]) continue;
    const w = R.chunkWay[c];
    if (!cfg.motorway && R.wayClass[w] === 0) continue;
    if (explore.excludeWays.has(w)) continue;
    const nm = R.names[R.wayName[w]];
    if (nm && explore.excludeNames.has(nm)) continue;
    const L = R.wayLen[w], open = L - wayDriven[w];
    if (L < 40 || open < Math.min(150, L * 0.8)) continue;
    const s = R.chunkSeg0[c];
    const d2 = (R.SAX[s] - x) ** 2 + (R.SAY[s] - y) ** 2;
    if (d2 < bd) { bd = d2; best = c; }
  }
  if (best < 0) return null;
  const w = R.chunkWay[best];
  return { c: best, w, dist: Math.sqrt(bd), open: R.wayLen[w] - wayDriven[w] };
}

async function startExplore(next) {
  if (!ZHC) return;
  if (!next) {
    explore = { excludeWays: new Set(), excludeNames: new Set(), origin: null };
    toast('Suche unerkundete Strasse …', 2000);
    const pos = await getPosition();
    explore.origin = pos || [map.getCenter().lng, map.getCenter().lat];
    if (!pos) toast('Kein Standort – verwende Kartenmitte', 2500);
  }
  await withArea(explore.origin[0], explore.origin[1], 6000, () => showTarget());
}

function showTarget() {
  const t = findTarget(explore.origin[0], explore.origin[1]);
  if (!t) { toast('Keine unerkundete Strasse in der Nähe'); return; }
  explore.excludeWays.add(t.w);
  const name = R.names[R.wayName[t.w]];
  if (name) explore.excludeNames.add(name);

  // ganze Strasse (alle Stücke des Wegs) hervorheben
  const c0 = R.wayChunk0[t.w], c1 = R.wayChunk0[t.w + 1];
  const line = chunkLine(c0, c1, false);
  const s0 = R.chunkSeg0[t.c], s1 = R.chunkSeg0[t.c + 1];
  const sm = (s0 + s1) >> 1;
  const dLat = uy(R.SAY[sm]), dLon = ux(R.SAX[sm]);
  map.getSource('target').setData({ type: 'FeatureCollection', features: [line,
    { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [dLon, dLat] } }] });

  const b = new maplibregl.LngLatBounds(explore.origin, explore.origin);
  for (const p of line.geometry.coordinates) b.extend(p);
  map.fitBounds(b, { padding: { top: 210, bottom: 240, left: 50, right: 50 }, maxZoom: 16, duration: 900 });

  $('exKicker').textContent = `Unerkundet · ${CLASS_LABEL[R.wayClass[t.w]]}`;
  $('exTitle').textContent = name || 'Strasse ohne Namen';
  $('exSub').textContent = `${km(t.dist)} km Luftlinie · ${nf0.format(t.open)} m neu`;
  $('exNav').href = navUrl(dLat, dLon);
  $('exploreCard').classList.remove('hidden');
}

function closeExplore() {
  $('exploreCard').classList.add('hidden');
  if (mapReady) map.getSource('target').setData(empty());
}

// ───────────────────────── Routenplanung ─────────────────────────
// Geschätzte Fahrgeschwindigkeit je Strassenklasse (m/s) – bewusst eher vorsichtig
const SPEED = [25, 20, 13, 12.5, 11.5, 9.5, 8, 4.5];
const EDGE_PENALTY = 4;    // s je Kante (Kreuzungen, Abbiegen)
const MIN_NEW = 40;        // m – kürzere unerkundete Reste lohnen keinen Umweg
const STOPS_PER_LEG = 9;   // Google Maps: max. ~9 Stopps pro Route
let G = null;
let route = null;          // aktuelle Route
let routeUi = { mode: 'time', minutes: 45, radius: 3 };

function buildGraph() {
  const { W, wayVert0, vKey, vX, vY, vSeg } = R;
  const deg = new Map();
  for (let w = 0; w < W; w++) {
    const a = wayVert0[w], b = wayVert0[w + 1];
    for (let i = a; i < b; i++) deg.set(vKey[i], (deg.get(vKey[i]) || 0) + (i === a || i === b - 1 ? 2 : 1));
  }
  const nodeId = new Map(), nX = [], nY = [];
  const node = i => {
    let id = nodeId.get(vKey[i]);
    if (id === undefined) { id = nX.length; nodeId.set(vKey[i], id); nX.push(vX[i]); nY.push(vY[i]); }
    return id;
  };
  const eU = [], eV = [], eW = [], eS0 = [], eS1 = [], eLen = [], eCost = [], eDir = [], eC0 = [], eC1 = [];
  for (let w = 0; w < W; w++) {
    const a = wayVert0[w], b = wayVert0[w + 1];
    let start = a;
    for (let i = a + 1; i < b; i++) {
      if (i !== b - 1 && deg.get(vKey[i]) < 2) continue;
      const s0 = vSeg[start], s1 = vSeg[i];
      if (s1 > s0) {
        let len = 0;
        for (let s = s0; s < s1; s++) len += Math.hypot(R.SBX[s] - R.SAX[s], R.SBY[s] - R.SAY[s]);
        eU.push(node(start)); eV.push(node(i)); eW.push(w); eS0.push(s0); eS1.push(s1); eLen.push(len);
        eCost.push(len / SPEED[R.wayClass[w]] + EDGE_PENALTY); eDir.push(R.wayOne[w]);
        eC0.push(R.segChunk[s0]); eC1.push(R.segChunk[s1 - 1]);
      }
      start = i;
    }
  }
  const N = nX.length, E = eU.length;
  // Gerichtete Kanten (Arcs) als CSR, vorwärts und rückwärts
  const fwdCnt = new Uint32Array(N + 1), revCnt = new Uint32Array(N + 1);
  const arcs = []; // [from, to, edge, rev]
  for (let e = 0; e < E; e++) {
    if (eDir[e] !== 2) arcs.push(eU[e], eV[e], e, 0);
    if (eDir[e] !== 1) arcs.push(eV[e], eU[e], e, 1);
  }
  const A = arcs.length / 4;
  for (let k = 0; k < A; k++) { fwdCnt[arcs[4 * k] + 1]++; revCnt[arcs[4 * k + 1] + 1]++; }
  for (let n = 0; n < N; n++) { fwdCnt[n + 1] += fwdCnt[n]; revCnt[n + 1] += revCnt[n]; }
  const mk = cnt => ({ start: cnt, to: new Uint32Array(A), edge: new Uint32Array(A), rev: new Uint8Array(A) });
  const fwd = mk(fwdCnt), bwd = mk(revCnt);
  const fp = fwdCnt.slice(0, N), bp = revCnt.slice(0, N);
  for (let k = 0; k < A; k++) {
    const f = arcs[4 * k], t = arcs[4 * k + 1], e = arcs[4 * k + 2], r = arcs[4 * k + 3];
    let i = fp[f]++; fwd.to[i] = t; fwd.edge[i] = e; fwd.rev[i] = r;
    i = bp[t]++; bwd.to[i] = f; bwd.edge[i] = e; bwd.rev[i] = r;
  }
  const segLen = new Float32Array(R.S);
  for (let k = 0; k < R.S; k++) segLen[k] = Math.hypot(R.SBX[k] - R.SAX[k], R.SBY[k] - R.SAY[k]);
  return {
    segLen, N, E, nX: Float32Array.from(nX), nY: Float32Array.from(nY), fwd, bwd,
    eU: Uint32Array.from(eU), eV: Uint32Array.from(eV), eW: Uint32Array.from(eW), eS0: Uint32Array.from(eS0), eS1: Uint32Array.from(eS1),
    eLen: Float32Array.from(eLen), eCost: Float32Array.from(eCost), eDir: Uint8Array.from(eDir),
    eC0: Uint32Array.from(eC0), eC1: Uint32Array.from(eC1),
    dist: new Float64Array(N), stamp: new Uint32Array(N), gen: 0,
    prevNode: new Int32Array(N), prevEdge: new Int32Array(N), prevRev: new Uint8Array(N),
  };
}

// Binärer Min-Heap (Kosten, Knoten)
class Heap {
  constructor() { this.c = []; this.n = []; }
  get size() { return this.c.length; }
  push(cost, node) {
    const c = this.c, n = this.n; let i = c.length; c.push(cost); n.push(node);
    while (i > 0) { const p = (i - 1) >> 1; if (c[p] <= cost) break; c[i] = c[p]; n[i] = n[p]; i = p; }
    c[i] = cost; n[i] = node;
  }
  pop() {
    const c = this.c, n = this.n, top = n[0], lc = c.pop(), ln = n.pop(), len = c.length;
    if (len) {
      let i = 0;
      for (;;) { let k = 2 * i + 1; if (k >= len) break; if (k + 1 < len && c[k + 1] < c[k]) k++; if (c[k] >= lc) break; c[i] = c[k]; n[i] = n[k]; i = k; }
      c[i] = lc; n[i] = ln;
    }
    return top;
  }
  peekCost() { return this.c[0]; }
}

// Dijkstra; visit(node, dist) → true = abbrechen
function dijkstra(src, adj, limit, visit) {
  const g = G, gen = ++g.gen, dist = g.dist, stamp = g.stamp;
  const D = n => stamp[n] === gen ? dist[n] : Infinity;
  const h = new Heap();
  stamp[src] = gen; dist[src] = 0; g.prevNode[src] = -1; h.push(0, src);
  while (h.size) {
    const dc = h.peekCost(), n = h.pop();
    if (dc > D(n)) continue;
    if (dc > limit) break;
    if (visit && visit(n, dc)) break;
    for (let k = adj.start[n], ke = adj.start[n + 1]; k < ke; k++) {
      const m = adj.to[k], nd = dc + g.eCost[adj.edge[k]];
      if (nd < D(m)) {
        stamp[m] = gen; dist[m] = nd; g.prevNode[m] = n; g.prevEdge[m] = adj.edge[k]; g.prevRev[m] = adj.rev[k];
        h.push(nd, m);
      }
    }
  }
  return D;
}

function tracePath(target) {
  const steps = [];
  for (let n = target; G.prevNode[n] >= 0; n = G.prevNode[n]) steps.push({ e: G.prevEdge[n], rev: G.prevRev[n] });
  return steps.reverse();
}

async function planRoute(startLonLat, opts) {
  if (!G) { setLoading('Strassengraph wird aufgebaut …'); await tick(); G = buildGraph(); }
  setLoading('Route wird berechnet …'); await tick();
  const T = opts.mode === 'time' ? opts.minutes * 60 : 3 * 3600;
  const sx = px(startLonLat[0]), sy = py(startLonLat[1]);
  let sNode = -1, bd = Infinity;
  for (let n = 0; n < G.N; n++) {
    const d2 = (G.nX[n] - sx) ** 2 + (G.nY[n] - sy) ** 2;
    if (d2 < bd && G.fwd.start[n + 1] > G.fwd.start[n]) { bd = d2; sNode = n; }
  }
  if (sNode < 0 || bd > 2000 ** 2) return { error: 'Kein Strassennetz in deiner Nähe gefunden.' };

  // Erlaubte Zielkanten (im Umkreis, ohne Autobahn falls nicht gewünscht)
  const maxR2 = opts.mode === 'radius' ? (opts.radius * 1000) ** 2 : (T * 9 / 2) ** 2;
  const allowed = new Uint8Array(G.E);
  for (let e = 0; e < G.E; e++) {
    if (!cfg.motorway && R.wayClass[G.eW[e]] <= 1) continue;
    const s = (G.eS0[e] + G.eS1[e]) >> 1;
    if ((R.SAX[s] - sx) ** 2 + (R.SAY[s] - sy) ** 2 <= maxR2) allowed[e] = 1;
  }
  // metergenau auf Segmentebene: unerkundet und noch nicht eingeplant
  const planned = new Uint8Array(R.S);
  let gained = 0;
  const newLen = e => { let s = 0; for (let k = G.eS0[e]; k < G.eS1[e]; k++) if (!planned[k] && !CF[R.segChunk[k]]) s += G.segLen[k]; return s; };
  const mark = e => { for (let k = G.eS0[e]; k < G.eS1[e]; k++) if (!planned[k]) { planned[k] = 1; if (!CF[R.segChunk[k]]) gained += G.segLen[k]; } };
  let maxNew = 0;
  for (let e = 0; e < G.E; e++) if (allowed[e] && G.eLen[e] > maxNew) maxNew = G.eLen[e];

  // Distanz zurück zum Start (rückwärts-Dijkstra), als Kopie
  let toStart = null;
  if (opts.back) {
    const D = dijkstra(sNode, G.bwd, T);
    toStart = new Float64Array(G.N);
    for (let n = 0; n < G.N; n++) toStart[n] = D(n);
  }

  const steps = [];
  let cur = sNode, t = 0, iter = 0, lastYield = performance.now();
  for (; iter < 600; iter++) {
    let best = -1, bestRev = 0, bestScore = 0, bestFrom = -1, bestTT = 0;
    const remain = T - t;
    dijkstra(cur, G.fwd, remain, (n, dn) => {
      if (bestScore > 0 && bestScore * (dn + 30) >= maxNew) return true; // weiter weg kann nicht besser werden
      for (let k = G.fwd.start[n], ke = G.fwd.start[n + 1]; k < ke; k++) {
        const e = G.fwd.edge[k];
        if (!allowed[e]) continue;
        const nl = newLen(e);
        if (nl < MIN_NEW) continue;
        const tt = dn + G.eCost[e];
        if (tt > remain) continue;
        if (toStart && tt + toStart[G.fwd.to[k]] > remain) continue;
        const score = nl / (tt + 30);
        if (score > bestScore) { bestScore = score; best = e; bestRev = G.fwd.rev[k]; bestFrom = n; bestTT = tt; }
      }
      return false;
    });
    if (best < 0) break;
    // bestFrom wurde von Dijkstra endgültig besucht → Vorgängerkette ist gültig
    for (const st of tracePath(bestFrom)) { steps.push({ ...st, target: false }); mark(st.e); }
    steps.push({ e: best, rev: bestRev, target: true }); mark(best);
    t += bestTT;
    cur = bestRev ? G.eU[best] : G.eV[best];
    if (performance.now() - lastYield > 150) { await tick(); lastYield = performance.now(); }
  }
  if (opts.back && cur !== sNode) {
    const D = dijkstra(cur, G.fwd, Infinity, n => n === sNode);
    if (D(sNode) < Infinity) { for (const st of tracePath(sNode)) { steps.push({ ...st, target: false }); mark(st.e); } t += D(sNode); }
  }
  if (!steps.some(s => s.target)) return { error: 'Keine unerkundeten Strassen in Reichweite gefunden.' };

  // Ergebnis aufbereiten
  const coords = [];
  let totalLen = 0;
  for (const st of steps) {
    const pts = edgeCoords(st.e, st.rev);
    if (coords.length) pts.shift();
    coords.push(...pts);
    totalLen += G.eLen[st.e];
  }
  return { coords, steps, time: t, totalLen, gained, stops: routeStops(steps, opts.back ? startLonLat : null), leg: 0 };
}

function edgeCoords(e, rev) {
  const s0 = G.eS0[e], s1 = G.eS1[e];
  const pts = [[ux(R.SAX[s0]), uy(R.SAY[s0])]];
  for (let s = s0; s < s1; s++) pts.push([ux(R.SBX[s]), uy(R.SBY[s])]);
  return rev ? pts.reverse() : pts;
}

// Wegpunkte für Google Maps: je zusammenhängendem Abschnitt neuer Strassen ein Punkt (bei langen alle ~1.2 km)
function routeStops(steps, backTo) {
  const stops = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const pts = [];
    for (const st of run) { const c = edgeCoords(st.e, st.rev); if (pts.length) c.shift(); pts.push(...c); }
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(px(pts[i][0]) - px(pts[i - 1][0]), py(pts[i][1]) - py(pts[i - 1][1]));
    const n = Math.max(1, Math.round(len / 1200));
    for (let k = 0; k < n; k++) {
      const goal = len * (k + 0.5) / n;
      let acc = 0;
      for (let i = 1; i < pts.length; i++) {
        acc += Math.hypot(px(pts[i][0]) - px(pts[i - 1][0]), py(pts[i][1]) - py(pts[i - 1][1]));
        if (acc >= goal) { stops.push(pts[i]); break; }
      }
    }
    run = [];
  };
  for (const st of steps) { if (st.target) run.push(st); else flush(); }
  flush();
  if (backTo) stops.push(backTo);
  return stops;
}

function legCount(r) { return Math.max(1, Math.ceil(r.stops.length / STOPS_PER_LEG)); }

function legUrl(r, leg) {
  const part = r.stops.slice(leg * STOPS_PER_LEG, (leg + 1) * STOPS_PER_LEG);
  const f = p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`;
  const dest = part[part.length - 1], via = part.slice(0, -1);
  if (cfg.gmApp) return `comgooglemaps://?daddr=${[...via, dest].map(f).join('+to:')}&directionsmode=driving`;
  return `https://www.google.com/maps/dir/?api=1&destination=${f(dest)}${via.length ? `&waypoints=${encodeURIComponent(via.map(f).join('|'))}` : ''}&travelmode=driving`;
}

// ── UI ──
function openRoutePanel() {
  closeExplore();
  $('routeResult').classList.add('hidden');
  renderRouteChips();
  $('routeCard').classList.remove('hidden');
}
function renderRouteChips() {
  document.querySelectorAll('#rtMode button').forEach(b => b.classList.toggle('on', b.dataset.mode === routeUi.mode));
  const opts = routeUi.mode === 'time' ? [15, 30, 45, 60, 90, 120] : [1, 2, 3, 5, 10];
  const cur = routeUi.mode === 'time' ? routeUi.minutes : routeUi.radius;
  $('rtChips').innerHTML = opts.map(v => `<button class="chip${v === cur ? ' on' : ''}" data-v="${v}">${routeUi.mode === 'time' ? (v < 60 ? `${v} Min` : `${v / 60} h`).replace('1.5 h', '1½ h') : `${v} km`}</button>`).join('');
}
async function runPlanner() {
  $('routeCard').classList.add('hidden');
  const pos = await getPosition();
  const start = pos || [map.getCenter().lng, map.getCenter().lat];
  if (!pos) toast('Kein Standort – plane ab Kartenmitte', 2500);
  let r;
  const radius = routeUi.mode === 'radius' ? routeUi.radius * 1000 + 1500 : Math.min(15000, routeUi.minutes * 60 * 9 / 2 + 1500);
  try { r = await withArea(start[0], start[1], radius, () => planRoute(start, { ...routeUi, back: $('rtBack').checked })); }
  finally { setLoading(null); }
  if (!r) { $('routeCard').classList.remove('hidden'); return; }
  if (r.error) { toast(r.error, 4000); $('routeCard').classList.remove('hidden'); return; }
  route = r;
  map.getSource('route').setData({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: r.coords } },
    ...r.stops.map((p, i) => ({ type: 'Feature', properties: { n: i + 1 }, geometry: { type: 'Point', coordinates: p } })),
  ] });
  const b = new maplibregl.LngLatBounds(start, start);
  for (const p of r.coords) b.extend(p);
  map.fitBounds(b, { padding: { top: 210, bottom: 260, left: 40, right: 40 }, duration: 900 });
  showRouteResult();
}
function showRouteResult() {
  if (!route) return;
  const legs = legCount(route);
  $('rtTitle').textContent = `${dur(route.time * 1000)} · ${km(route.totalLen)} km`;
  $('rtSub').textContent = `${km(route.gained)} km neue Strassen (${nf0.format(100 * route.gained / Math.max(1, route.totalLen))} %) · ${route.stops.length} Stopps`;
  $('rtNav').textContent = legs > 1 ? `Google Maps · Etappe ${route.leg + 1}/${legs}` : 'Navigieren mit Google Maps';
  $('rtNav').href = legUrl(route, route.leg);
  $('rtLegPrev').classList.toggle('hidden', legs < 2);
  $('rtLegNext').classList.toggle('hidden', legs < 2);
  $('routeResult').classList.remove('hidden');
}
function clearRoute() {
  route = null;
  $('routeResult').classList.add('hidden');
  if (mapReady) map.getSource('route').setData(empty());
}
function bindRouteUi() {
  $('routeBtn').addEventListener('click', openRoutePanel);
  $('rtClose').addEventListener('click', () => $('routeCard').classList.add('hidden'));
  $('rtMode').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { routeUi.mode = b.dataset.mode; renderRouteChips(); } });
  $('rtChips').addEventListener('click', e => {
    const b = e.target.closest('[data-v]'); if (!b) return;
    if (routeUi.mode === 'time') routeUi.minutes = +b.dataset.v; else routeUi.radius = +b.dataset.v;
    renderRouteChips();
  });
  $('rtGo').addEventListener('click', runPlanner);
  $('rtDiscard').addEventListener('click', clearRoute);
  $('rtDrive').addEventListener('click', () => { $('routeResult').classList.add('hidden'); startDrive(); });
  // Nach dem Öffnen von Google Maps automatisch zur nächsten Etappe weiterschalten
  $('rtNav').addEventListener('click', () => setTimeout(() => {
    if (route && route.leg < legCount(route) - 1) { route.leg++; showRouteResult(); }
  }, 1500));
  $('rtLegPrev').addEventListener('click', () => { if (route.leg > 0) { route.leg--; showRouteResult(); } });
  $('rtLegNext').addEventListener('click', () => { if (route.leg < legCount(route) - 1) { route.leg++; showRouteResult(); } });
}

// ───────────────────────── Fahrmodus ─────────────────────────
const drive = { on: false, watch: null, wake: null, last: null, anchor: null, buf: null, newLen: 0, followPause: 0, lastRender: 0, lastNameT: 0, speed: null, vEma: null, mode: 1 };

async function startDrive() {
  if (!R || !mapReady || drive.on) return;
  if (!navigator.geolocation) { toast('Kein GPS verfügbar'); return; }
  Object.assign(drive, { on: true, last: null, anchor: null, buf: { t: [], lat: [], lon: [], acc: [], spd: [] }, newLen: 0, followPause: 0, speed: null, vEma: null, mode: 0, slowSince: 0 });
  $('exploreCard').classList.add('hidden');
  document.body.classList.add('driving');
  updateDriveBar();
  await requestWake();
  drive.watch = navigator.geolocation.watchPosition(onDrivePos, onDriveErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  // Zwischenstand alle 20 s sichern – falls iOS die App killt oder du sie wegwischst, geht die Tour nicht verloren
  drive.saveTimer = setInterval(() => { if (drive.buf?.t.length) idb.set('liveBuf', drive.buf); }, 20000);
}

async function requestWake() {
  try {
    if ('wakeLock' in navigator) { drive.wake = await navigator.wakeLock.request('screen'); return; }
  } catch {}
  toast('Bildschirm bleibt evtl. nicht an', 5000);
}

function onDrivePos(pos) {
  if (!drive.on) return;
  const c = pos.coords, t = pos.timestamp || Date.now();
  const lon = c.longitude, lat = c.latitude, acc = c.accuracy;
  drive.speed = c.speed != null && c.speed >= 0 ? c.speed : null;
  if (drive.speed == null && drive.last && t - drive.last.t >= 500) {
    drive.speed = Math.hypot(px(lon) - px(drive.last.lon), py(lat) - py(drive.last.lat)) / ((t - drive.last.t) / 1000);
  }
  map.getSource('me').setData({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lon, lat] } });
  if (Date.now() > drive.followPause) map.easeTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 15), duration: 900 });

  if (!(acc > MAX_ACC)) {
    const b = drive.buf;
    b.t.push(t); b.lat.push(lat); b.lon.push(lon); b.acc.push(acc ?? null); b.spd.push(drive.speed);
    // zu Fuss oder Fahrzeug? (geglättete Geschwindigkeit)
    const sp = drive.speed ?? 0;
    drive.vEma = drive.vEma == null ? sp : drive.vEma * 0.8 + sp * 0.2;
    // Mit Trägheit: einmal als Fahrt erkannt, bleibt es eine Fahrt (Ampeln, Kreisel, Stadtverkehr),
    // bis du mind. 2 Min. fast stillstehst bzw. Schritttempo gehst.
    let m = drive.mode;
    if (drive.vEma >= FAST_V) { m = 1; drive.slowSince = 0; }
    else if (m === 1) {
      if (drive.vEma < 2) { if (!drive.slowSince) drive.slowSince = t; if (t - drive.slowSince > 120e3) m = 2; }
      else drive.slowSince = 0;
    } else m = 2;
    if (m === 2 && drive.mode === 1) drive.anchor = { t, lat, lon };
    drive.mode = m;
    let from = null;
    if (m === 1) { if (drive.last && t > drive.last.t) from = drive.last; drive.anchor = { t, lat, lon }; }
    else if (!drive.anchor) drive.anchor = { t, lat, lon };
    else if (haversine(drive.anchor.lat, drive.anchor.lon, lat, lon) >= Math.max(WALK_STEP, 1.5 * (acc || 0))) { from = drive.anchor; drive.anchor = { t, lat, lon }; }
    if (from && t > from.t) {
      let gained = 0, firstNew = -1, cells = 0;
      if (zhActive()) matchPair(from.t, from.lat, from.lon, t, lat, lon, PRM[m], (ci, ts) => {
        CM[ci] |= m;
        if (CF[ci] === 0) { CF[ci] = ts; gained += R.chunkLen[ci]; if (firstNew < 0) firstNew = ci; }
        else if (ts < CF[ci]) CF[ci] = ts;
      });
      // Welt-Zellen (zählt überall, nicht nur in Zürich)
      const d = haversine(from.lat, from.lon, lat, lon), v = d / ((t - from.t) / 1000), p = PRM[m];
      if (WORLD && v >= p.minV && v <= p.maxV && d <= Math.max(p.gapD, 5000)) {
        walkCells(WORLD.cells, from.t, from.lat, from.lon, t, lat, lon, d, (ts, L) => { WORLD.newT.push(ts); WORLD.newL.push(L); WORLD.byMode[m] += L; WORLD.total += L; cells += L; });
      } else if (WORLD) WORLD.cells.cur = -1;
      drive.newLen += cells;
      const now = Date.now();
      if ((gained || cells) && now - drive.lastRender > 3000) { drive.lastRender = now; if (gained) renderDriven(); renderHud(); }
      const name = firstNew >= 0 && R.names[R.wayName[R.chunkWay[firstNew]]];
      if (name && now - drive.lastNameT > 5000) { drive.lastNameT = now; toast(`Neu: ${name}`, 2500); }
    }
    drive.last = { t, lat, lon };
    if (Date.now() - (drive.lastLive || 0) > 3000) { drive.lastLive = Date.now(); renderLive(); }
  }
  updateDriveBar();
}

function onDriveErr(e) {
  if (e.code === 1) { toast('Standortzugriff verweigert'); stopDrive(); }
}

function updateDriveBar() {
  $('drvSpeed').textContent = drive.speed == null ? '–' : nf0.format(drive.speed * 3.6);
  $('drvMode').textContent = drive.mode === 2 ? '🚶 km/h' : '🚗 km/h';
  $('drvNew').textContent = km(drive.newLen);
}

async function stopDrive() {
  if (!drive.on) return;
  drive.on = false;
  if (drive.watch != null) navigator.geolocation.clearWatch(drive.watch);
  try { await drive.wake?.release(); } catch {}
  drive.wake = null;
  document.body.classList.remove('driving');
  map.getSource('me').setData(empty());
  clearInterval(drive.saveTimer);
  if (drive.buf.t.length) {
    const key = await idb.addBatch(drive.buf);
    const fast = canAppend(drive.buf);
    batches.push(drive.buf);
    P = fast ? appendPoints(drive.buf) : buildPoints(batches);
    MODE = classifyModes();
    queueUpload(key, drive.buf);
  }
  await idb.set('liveBuf', null);
  await saveCoverage();
  drive.buf = null; renderLive();
  renderDriven(); renderTracks(); renderHud(); renderDataInfo();
  toast(`Live beendet · +${km(drive.newLen)} km neu erkundet`, 4000);
  if (route) showRouteResult();
}

// ───────────────────────── HUD & Statistik ─────────────────────────
let lastCov = null;
function renderHud() {
  const st = zhActive() ? (lastCov = coverageStats()) : lastCov || { driven: 0 }, ws = worldStats(), lv = level(ws.total);
  $('hudKm').textContent = km(ws.total);
  $('hudLvl').textContent = `Level ${lv.L}`;
  $('hudRank').textContent = lv.rank;
  $('hudXp').style.width = `${Math.min(100, 100 * lv.frac)}%`;
  $('hudCountries').textContent = nf0.format(ws.countries);
  $('hudDrive').textContent = km(ws.drive);
  $('hudWalk').textContent = km(ws.walk);
  $('hudZh').classList.toggle('hidden', !cfg.region);
  $('hudPct').textContent = `${pct(st.driven, R.totalLen)} %`;
  $('hudBar').style.width = `${Math.min(100, 100 * st.driven / R.totalLen)}%`;
  const syncTxt = cfg.url ? (lastSync ? `Sync ${ago(lastSync)}` : 'nicht synchronisiert') : 'Empfänger nicht eingerichtet';
  $('hudSub').textContent = `+${km(ws.week)} km diese Woche · ${syncTxt}`;
  return st;
}

function renderStats() {
  const tabs = [['overview', 'Übersicht'], ['badges', 'Abzeichen'], ['places', 'Orte'], ['year', 'Rückblick']];
  $('statsTabs').innerHTML = tabs.map(([id, l]) => `<button data-tab="${id}" class="${id === statsTab ? 'on' : ''}">${l}</button>`).join('');
  $('statsBody').innerHTML = statsTab === 'badges' ? renderBadges() : statsTab === 'places' ? renderPlaces() : statsTab === 'year' ? renderYear() : renderOverview();
}
function renderOverview() {
  const st = zhActive() ? coverageStats() : lastCov, ws = worldStats(), lv = level(ws.total);
  const trips = computeTrips();
  let dist = 0, walkDist = 0, moving = 0, walkTime = 0, top = 0, longest = 0, car = 0, moto = 0, nDrive = 0, nWalk = 0;
  for (const tr of trips) {
    if (tr.mode === 2) { walkDist += tr.dist; walkTime += tr.moving; nWalk++; continue; }
    nDrive++;
    dist += tr.dist; moving += tr.moving; top = Math.max(top, tr.top); longest = Math.max(longest, tr.dist);
    if (tagFor(tr) === 'moto') moto += tr.dist; else car += tr.dist;
  }
  const tile = (v, unit, l, cls = '') => `<div class="tile ${cls}"><div class="v">${v}${unit ? `<small>${unit}</small>` : ''}</div><div class="l">${l}</div></div>`;
  let h = `<div class="hero">
    <div class="hero-top"><span class="lvl">Level ${lv.L}</span><span class="rank">· ${lv.rank}</span><span class="hero-next">noch ${km(Math.max(0, lv.next) * 1000)} km</span></div>
    <div class="hero-num">${km(ws.total)}<small>km erkundet</small></div>
    <div class="xp"><div class="xp-fill" style="width:${Math.min(100, 100 * lv.frac)}%"></div></div>
    <div class="hero-split">
      <div class="split drive"><b>${km(ws.drive)} km</b><span>gefahren</span></div>
      <div class="split walk"><b>${km(ws.walk)} km</b><span>zu Fuss</span></div>
      <div class="split"><b>${nf0.format(ws.countries)}</b><span>${ws.countries === 1 ? 'Land' : 'Länder'}</span></div>
    </div>
  </div>`;
  h += '<div class="tiles">';
  h += tile(`+${km(ws.week)}`, 'km', 'letzte 7 Tage');
  h += tile(`+${km(ws.month)}`, 'km', 'letzte 30 Tage');
  if (cfg.region && st) h += tile(`${pct(st.driven, R.totalLen)}`, '%', `Kanton Zürich · ${km(st.driven)} von ${km(R.totalLen)} km`, 'big');
  if (cfg.region && st && R.outerLen > 0) h += tile(`${pct(st.drivenOuter, R.outerLen)}`, '%', `Umgebung ZH · ${km(st.drivenOuter)} von ${km(R.outerLen)} km`, 'big outer');
  h += tile(km(dist), 'km', `${nf0.format(nDrive)} ${nDrive === 1 ? 'Fahrt' : 'Fahrten'}`, 'drive');
  h += tile(km(walkDist), 'km', `${nf0.format(nWalk)} ${nWalk === 1 ? 'Spaziergang' : 'Spaziergänge'}`, 'walk');
  h += tile(dur(moving), '', 'Fahrzeit', 'drive');
  h += tile(dur(walkTime), '', 'Gehzeit', 'walk');
  h += tile(km(longest), 'km', 'längste Fahrt');
  h += tile(nf0.format(top * 3.6), 'km/h', 'Höchstgeschw.');
  if (moto >= 100) { h += tile(km(car), 'km', 'Auto'); h += tile(km(moto), 'km', 'Motorrad'); }
  h += '</div>';

  h += '<h3>Länder</h3>';
  if (!COUNTRIES) { h += '<div class="empty">Länder werden geladen …</div>'; loadCountries().then(() => { WB = null; renderTracks(); renderHud(); renderStats(); }); }
  else if (!WORLD?.countries.length) h += '<div class="empty">Noch nichts erkundet.</div>';
  else {
    const maxC = Math.max(1, WORLD.countries[0].explored);
    for (const c of WORLD.countries.slice(0, 3)) {
      h += `<div class="cls"><div class="cls-top"><span>${flag(c.code)} ${esc(c.name)}</span><span><b>${km(c.explored)} km</b></span></div>
        <div class="bar"><div class="bar-fill" style="width:${100 * c.explored / maxC}%"></div></div></div>`;
    }
  }
  h += '<div class="row"><button class="btn" data-tab="places" style="flex:1">Alle Länder</button><button class="btn" id="showAll" style="flex:1">Karte</button><button class="btn" id="openTT" style="flex:1">Zeitreise</button></div>';

  h += '<h3>Pro Woche (km neu)</h3><div class="weeks">';
  const maxW = Math.max(1, ...ws.weeks);
  for (let i = 0; i < 12; i++) {
    const d = new Date(ws.w0 + i * 7 * 864e5);
    h += `<div class="week"><div class="wv">${ws.weeks[i] >= 50 ? nf0.format(ws.weeks[i] / 1000) : ''}</div>
      <div class="col" style="height:${80 * ws.weeks[i] / maxW}%"></div><div class="wl">${d.getDate()}.${d.getMonth() + 1}.</div></div>`;
  }
  h += '</div>';

  if (cfg.region) h += '<h3>Nach Strassentyp (Kanton Zürich)</h3>';
  if (cfg.region && st) for (const [label, cls] of GROUPS) {
    let tot = 0, drv = 0;
    for (const c of cls) { tot += R.classLen[c]; drv += st.classDriven[c]; }
    h += `<div class="cls"><div class="cls-top"><span>${label}</span><span>${pct(drv, tot)} % · ${km(drv)}/${km(tot)} km</span></div>
      <div class="bar"><div class="bar-fill" style="width:${tot ? 100 * drv / tot : 0}%"></div></div></div>`;
  }

  h += '<h3>Touren</h3>';
  if (!trips.length) h += '<div class="empty">Noch keine Touren.</div>';
  for (const tr of trips.slice().reverse().slice(0, 150)) {
    const walk = tr.mode === 2, moto = !walk && tagFor(tr) === 'moto';
    const icon = walk ? '🚶' : moto ? '🏍️' : '🚗';
    const meta = walk
      ? `${km(tr.dist)} km · ${dur(tr.moving)} · ${tr.moving ? nf1.format(tr.dist / tr.moving * 3600) : '–'} km/h`
      : `${km(tr.dist)} km · ${dur(tr.moving)} · ${tr.gps ? `max ${nf0.format(tr.top * 3.6)}` : `Ø ${tr.moving ? nf0.format(tr.dist / tr.moving * 3600) : '–'}`} km/h`;
    h += `<div class="trip ${walk ? 'walk' : 'drive'}">${walk ? `<span class="veh">${icon}</span>` : `<button class="veh" data-trip="${tr.start}" data-end="${tr.end}" title="Fahrzeug wechseln">${icon}</button>`}
      <div class="trip-main" data-open="${tr.start}"><div class="trip-date">${dateFmt.format(tr.start)}</div>
      <div class="trip-meta">${timeFmt.format(tr.start)}–${timeFmt.format(tr.end)} · ${meta}</div></div>
      <div class="trip-new" data-open="${tr.start}">${tr.newLen >= 10 ? `+${km(tr.newLen)} km` : '–'}</div></div>`;
  }
  return h;
}

async function toggleVehicle(start, end) {
  const tr = { start: +start, end: +end || +start };
  const v = tagFor(tr) === 'moto' ? null : 'moto';
  const old = tagKeys(tr).filter(k => +k !== tr.start);
  for (const k of old) delete tags[k];
  if (v) tags[tr.start] = v; else delete tags[tr.start];
  await idb.set('tags', tags);
  if (!$('panel-stats').classList.contains('hidden')) renderStats();
  if (cfg.url && cfg.token) {
    const put = (s, veh) => api('/api/tags', { method: 'PUT', body: JSON.stringify({ start: s, vehicle: veh }) });
    Promise.all([put(tr.start, v), ...old.map(k => put(+k, null))]).catch(() => toast('Fahrzeug konnte nicht synchronisiert werden'));
  }
}

// ───────────────────────── Sync mit dem Worker ─────────────────────────
async function api(path, opts = {}) {
  const base = cfg.url.trim().replace(/\/+$/, '');
  let r;
  // schwaches Mobilnetz: bei Verbindungsfehlern bis zu 3x versuchen
  for (let attempt = 0; ; attempt++) {
    try { r = await fetch(base + path, { ...opts, headers: { Authorization: `Bearer ${cfg.token.trim()}`, 'Content-Type': 'application/json' } }); break; }
    catch (e) { if (attempt >= 2) throw new Error(`Keine Verbindung zum Empfänger (${e.message})`); await new Promise(res => setTimeout(res, 2000 * (attempt + 1))); }
  }
  if (!r.ok) throw new Error(r.status === 401 ? 'Token falsch' : `HTTP ${r.status}`);
  return r.json();
}

let syncing = false;
async function sync(manual) {
  if (!cfg.url || !cfg.token || syncing) return;
  syncing = true;
  let hideChanged = false;
  try {
    await migrateUploads();
    flushUploads();
    let after = (await idb.get('lastId')) || 0;
    const got = [];
    for (;;) {
      const { points } = await api(`/api/points?after=${after}&limit=5000`);
      if (!points.length) break;
      got.push(...points);
      after = points[points.length - 1][0];
      if (points.length < 5000) break;
    }
    // Neue Paket-Speicherung (Worker Version 2)
    let afterChunk = (await idb.get('lastChunk')) || 0, gotChunks = false;
    try {
      for (;;) {
        const { chunks } = await api(`/api/chunks?after=${afterChunk}`);
        if (!chunks?.length) break;
        for (const c of chunks) for (const p of c.points) got.push([0, ...p]);
        afterChunk = chunks[chunks.length - 1].id; gotChunks = true;
        if (chunks.length < 50) break;
      }
    } catch {} // alter Worker ohne /api/chunks
    try {
      const r = await api('/api/tags');
      const oldHide = JSON.stringify(HIDE);
      tags = r.tags || {};
      await idb.set('tags', tags);
      buildHide();
      if (JSON.stringify(HIDE) !== oldHide) hideChanged = true;
    } catch {}
    lastSync = Date.now();
    if (got.length) {
      const b = { t: [], lat: [], lon: [], acc: [], spd: [] };
      for (const p of got) { b.t.push(p[1]); b.lat.push(p[2]); b.lon.push(p[3]); b.acc.push(p[4]); b.spd.push(p[5]); }
      b.src = 'srv';
      await idb.addBatch(b);
      await idb.set('lastId', after);
      if (gotChunks) await idb.set('lastChunk', afterChunk);
      await ingest(b);
    } else if (manual) toast('Keine neuen Punkte');
    if (hideChanged) await rebuildAll();
    renderHud();
  } catch (e) {
    if (manual) toast(`Sync fehlgeschlagen: ${e.message}`);
    $('cfgStatus').innerHTML = `<span class="err">Sync fehlgeschlagen: ${esc(e.message)}</span>`;
  } finally { syncing = false; }
  setTimeout(fillGaps, 500);
}

async function ingest(b) {
  while (regionLock) await new Promise(r => setTimeout(r, 200));
  const fast = canAppend(b), from = fast ? stableIndex() : 0, oldMode = MODE;
  batches.push(b);
  P = fast ? appendPoints(b) : buildPoints(batches);
  MODE = classifyModes(from, oldMode);
  let minT = Infinity;
  for (const t of b.t) if (t < minT) minT = t;
  const newly = processFrom(minT - 60e3);
  await saveCoverage();
  const before = WORLD ? WORLD.total : 0;
  renderDriven(); renderTracks(); renderHud();
  if (!$('panel-stats').classList.contains('hidden')) renderStats();
  renderDataInfo();
  const gained = WORLD.total - before;
  if (gained >= 50) toast(`+${km(gained)} km neu`, 5000);
  SEGS = null; scheduleFog(); if (cfg.layer === 'countries') renderCountryLayer();
  setTimeout(checkBadges, 6000);
  return newly;
}

// ───────────────────────── GPX-Import ─────────────────────────
async function importGpx(files) {
  let total = 0;
  for (const f of files) {
    const xml = new DOMParser().parseFromString(await f.text(), 'application/xml');
    const b = { t: [], lat: [], lon: [], acc: [], spd: [] };
    for (const pt of xml.querySelectorAll('trkpt, rtept')) {
      const timeEl = [...pt.children].find(c => c.localName === 'time');
      const t = timeEl ? Date.parse(timeEl.textContent.trim()) : NaN;
      const lat = parseFloat(pt.getAttribute('lat')), lon = parseFloat(pt.getAttribute('lon'));
      if (!Number.isFinite(t) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const spEl = pt.getElementsByTagNameNS('*', 'speed')[0];
      const sp = spEl ? parseFloat(spEl.textContent) : NaN;
      b.t.push(t); b.lat.push(lat); b.lon.push(lon); b.acc.push(null); b.spd.push(Number.isFinite(sp) ? sp : null);
    }
    if (!b.t.length) { toast(`${f.name}: keine Punkte mit Zeitstempel`); continue; }
    total += b.t.length;
    const key = await idb.addBatch(b);
    await ingest(b);
    queueUpload(key, b);
  }
  if (total) toast(`${nf0.format(total)} Punkte importiert`);
}

// Warteschlange: lokal entstandene Pakete (Live, Import, Lücken) bis zum erfolgreichen Upload merken
let upBusy = false;
async function queueUpload(key, b) {
  if (key == null) return;
  const q = (await idb.get('pendingUp')) || [];
  if (!q.includes(key)) { q.push(key); await idb.set('pendingUp', q); }
  flushUploads(b && { key, b });
}
async function flushUploads(known) {
  if (!cfg.url || !cfg.token || upBusy) return;
  upBusy = true;
  try {
    for (const key of [...((await idb.get('pendingUp')) || [])]) {
      const b = known?.key === key ? known.b : await idb.getBatch(key);
      if (b?.t?.length) await uploadBatch(b);
      const q = ((await idb.get('pendingUp')) || []).filter(k => k !== key);
      await idb.set('pendingUp', q);
    }
  } catch { /* nächster Sync versucht es wieder */ }
  finally { upBusy = false; }
}
// Einmalig: Live-Touren aus älteren Versionen wurden nie hochgeladen. Erkennbar an Zeitstempeln mit Millisekunden
// (Overland sendet ganze Sekunden). Doppelt hochgeladene Punkte schaden nicht (gleicher Zeitstempel = ein Punkt).
async function migrateUploads() {
  if ((await idb.get('upMig')) === 1) return;
  const keys = await idb.allKeys(), q = (await idb.get('pendingUp')) || [];
  let found = 0;
  for (const key of keys) {
    const b = await idb.getBatch(key);
    if (!b || b.src || b.t.length < 10 || q.includes(key)) continue;
    let ms = 0, syn = 0;
    for (let i = 0; i < b.t.length; i++) { if (b.t[i] % 1000) ms++; if (isSynth(b.acc[i], b.spd[i])) syn++; }
    if (ms >= 0.6 * b.t.length && syn < 0.5 * b.t.length) { q.push(key); found += b.t.length; }
  }
  await idb.set('pendingUp', q);
  await idb.set('upMig', 1);
  if (found) { toast(`${nf0.format(found)} Punkte werden hochgeladen`, 4000); flushUploads(); }
}

// ── Touren ausblenden (synchronisiert über die Fahrzeug-Tags, negativer Schlüssel) ──
async function hideRange(a, b, silent) {
  a = Math.round(a); b = Math.round(b);
  tags[-a] = `hide:${b}`;
  await idb.set('tags', tags);
  if (cfg.url && cfg.token) api('/api/tags', { method: 'PUT', body: JSON.stringify({ start: -a, vehicle: `hide:${b}` }) }).catch(() => toast('Ausblenden nur lokal (Server nicht erreichbar)'));
  if (!silent) await rebuildAll();
}
async function unhideRange(a) {
  delete tags[-a];
  await idb.set('tags', tags);
  if (cfg.url && cfg.token) api('/api/tags', { method: 'PUT', body: JSON.stringify({ start: -a, vehicle: null }) }).catch(() => {});
  await rebuildAll();
}
async function rebuildAll() {
  while (regionLock) await new Promise(r => setTimeout(r, 100));
  setLoading('Wird neu berechnet …'); await tick();
  try {
    buildHide();
    P = buildPoints(batches); MODE = classifyModes();
    CF = ZHC.CF = new Float64Array(R.C); CM = ZHC.CM = new Uint8Array(R.C); processFrom(-Infinity); await saveCoverage();
    REGION = null; SEGS = null;
    renderDriven(); renderTracks(); renderHud(); renderDataInfo();
    if (!$('panel-stats').classList.contains('hidden')) renderStats();
  } finally { setLoading(null); }
}

async function uploadBatch(b) {
  for (let i = 0; i < b.t.length; i += 1000) {
    const locations = [];
    for (let k = i; k < Math.min(b.t.length, i + 1000); k++) {
      locations.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [b.lon[k], b.lat[k]] },
        properties: { timestamp: new Date(b.t[k]).toISOString(), speed: b.spd[k] ?? -1, horizontal_accuracy: b.acc[k] ?? -1 } });
    }
    await api('/api/overland', { method: 'POST', body: JSON.stringify({ locations }) });
  }
}

// ───────────────────────── Foto-Import (Fahrten aus Foto-Orten rekonstruieren) ─────────────────────────
const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const PHOTO = { stayR: 400, minLeg: 2000, maxGap: 4 * 864e5, maxLeg: 1500e3, maxDetour: 2.5, slack: 1.15 };

function parsePhotos(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().split(/[;,\t]/);
    if (m.length < 3) continue;
    const t = Date.parse(m[0]), lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (!Number.isFinite(t) || !Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) continue;
    out.push({ t, lat, lon });
  }
  out.sort((a, b) => a.t - b.t);
  return out.filter((p, i) => i === 0 || p.t !== out[i - 1].t);
}

// Aufenthalte (Fotos am selben Ort) und daraus mögliche Fahrten
function photoLegs(photos) {
  const stays = [];
  for (const p of photos) {
    const s = stays[stays.length - 1];
    if (s && haversine(s.lat, s.lon, p.lat, p.lon) < PHOTO.stayR) s.end = p.t;
    else stays.push({ lat: p.lat, lon: p.lon, start: p.t, end: p.t });
  }
  const legs = [], skipped = { walk: 0, gap: 0, far: 0 };
  for (let i = 1; i < stays.length; i++) {
    const A = stays[i - 1], B = stays[i];
    const d = haversine(A.lat, A.lon, B.lat, B.lon), dt = B.start - A.end;
    if (d < PHOTO.minLeg) { skipped.walk++; continue; }
    if (dt <= 0 || dt > PHOTO.maxGap) { skipped.gap++; continue; }
    if (d > PHOTO.maxLeg) { skipped.far++; continue; }
    legs.push({ A, B, d, dt });
  }
  return { legs, skipped, stays: stays.length };
}

async function routeLeg(leg) {
  const url = `${OSRM}${leg.A.lon.toFixed(5)},${leg.A.lat.toFixed(5)};${leg.B.lon.toFixed(5)},${leg.B.lat.toFixed(5)}?overview=full&geometries=geojson`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url);
      if (r.status === 429) { await new Promise(res => setTimeout(res, 3000)); continue; }
      const j = await r.json();
      if (j.code !== 'Ok' || !j.routes?.length) return { why: 'noroute' };
      const rt = j.routes[0];
      if (rt.distance > PHOTO.maxDetour * leg.d + 5000) return { why: 'detour' };
      if (rt.duration > leg.dt * PHOTO.slack) return { why: 'slow' };
      return { coords: rt.geometry.coordinates, dist: rt.distance, dur: rt.duration };
    } catch { await new Promise(res => setTimeout(res, 2000)); }
  }
  return { why: 'error' };
}

// Route → künstliche GPS-Punkte mit plausiblen Zeitstempeln (Fahrt mittig in der Lücke)
function routeToPoints(leg, rt, b) {
  const pts = [];
  for (let i = 0; i < rt.coords.length; i++) {
    const [lon, lat] = rt.coords[i];
    if (i) {
      const [plon, plat] = rt.coords[i - 1];
      const d = haversine(plat, plon, lat, lon), n = Math.ceil(d / 200);
      for (let k = 1; k < n; k++) pts.push([plon + (lon - plon) * k / n, plat + (lat - plat) * k / n]);
    }
    pts.push([lon, lat]);
  }
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversine(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]));
  const L = cum[cum.length - 1] || 1, dur = Math.min(rt.dur, leg.dt * 0.95) * 1000;
  const start = leg.A.end + Math.max(0, (leg.dt - dur) / 2);
  for (let i = 0; i < pts.length; i++) {
    b.t.push(Math.round(start + dur * cum[i] / L)); b.lat.push(pts[i][1]); b.lon.push(pts[i][0]); b.acc.push(15); b.spd.push(null);
  }
}

// ───────────────────────── Backup ─────────────────────────
// Datei mit allen Punkten (+ Fahrzeug-Zuordnungen), gzip-komprimiert wenn der Browser es kann.
async function renderBackupInfo() {
  const last = await idb.get('lastBackup');
  $('backupInfo').textContent = last ? `Letztes Backup: ${ago(last)}` : 'Noch kein Backup';
}

async function saveBackup() {
  if (!P.n) { toast('Noch keine Daten'); return; }
  setLoading('Backup wird erstellt …'); await tick();
  try {
    const pts = new Array(P.n);
    const r6 = x => Math.round(x * 1e6) / 1e6;
    for (let i = 0; i < P.n; i++) {
      const a = P.acc[i], s = P.spd[i];
      pts[i] = [P.t[i], r6(P.lat[i]), r6(P.lon[i]), Number.isFinite(a) ? Math.round(a) : null, Number.isFinite(s) ? Math.round(s * 100) / 100 : null];
    }
    const json = JSON.stringify({ app: 'strassenjaeger', v: 1, exported: new Date().toISOString(), tags, points: pts });
    let blob = new Blob([json], { type: 'application/json' }), ext = 'json';
    if ('CompressionStream' in window) {
      blob = await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
      ext = 'json.gz';
    }
    const name = `strassenjaeger-backup-${new Date().toISOString().slice(0, 10)}.${ext}`;
    const file = new File([blob], name, { type: ext === 'json' ? 'application/json' : 'application/gzip' });
    setLoading(null);
    let shared = false;
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Strassenjäger-Backup' }); shared = true; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
    if (!shared) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    await idb.set('lastBackup', Date.now());
    renderBackupInfo();
    toast(`Backup gespeichert (${nf1.format(blob.size / 1e6)} MB)`, 5000);
  } finally { setLoading(null); }
}

async function loadBackup(file) {
  setLoading('Backup wird gelesen …'); await tick();
  let data;
  try {
    let stream = file.stream();
    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (head[0] === 0x1f && head[1] === 0x8b) {
      if (!('DecompressionStream' in window)) throw new Error('Browser kann gzip nicht entpacken');
      stream = stream.pipeThrough(new DecompressionStream('gzip'));
    }
    data = JSON.parse(await new Response(stream).text());
    if (data.app !== 'strassenjaeger' || !Array.isArray(data.points)) throw new Error('keine Strassenjäger-Backup-Datei');
  } catch (e) { setLoading(null); toast(`Backup nicht lesbar: ${e.message}`, 5000); return; }
  const b = { t: [], lat: [], lon: [], acc: [], spd: [] };
  for (const p of data.points) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
    b.t.push(p[0]); b.lat.push(p[1]); b.lon.push(p[2]); b.acc.push(p[3] ?? null); b.spd.push(p[4] ?? null);
  }
  const before = P.n;
  try {
    await idb.addBatch(b);
    await ingest(b);
    if (data.tags) { tags = { ...data.tags, ...tags }; await idb.set('tags', tags); }
  } finally { setLoading(null); }
  const added = P.n - before;
  toast(`Backup geladen · ${nf0.format(added)} neue Punkte`, 5000);
  // Nach einem Server-Verlust: Punkte wieder hochladen
  if (added > 0 && cfg.url && cfg.token && confirm(`${nf0.format(added)} Punkte waren noch nicht auf diesem Gerät. Auch auf den Server hochladen? (nötig, wenn der Server leer ist)`)) {
    try {
      for (let i = 0; i < b.t.length; i += 50000) {
        setLoading(`Hochladen … ${Math.round(100 * i / b.t.length)} %`);
        const part = { t: b.t.slice(i, i + 50000), lat: b.lat.slice(i, i + 50000), lon: b.lon.slice(i, i + 50000), acc: b.acc.slice(i, i + 50000), spd: b.spd.slice(i, i + 50000) };
        await uploadBatch(part);
      }
      toast('Backup auf den Server hochgeladen', 4000);
    } catch (e) { toast(`Upload abgebrochen: ${e.message}`, 5000); }
    finally { setLoading(null); }
  }
}

// ───────────────────────── Lücken füllen ─────────────────────────
// iOS drosselt Overland manchmal (Stromsparmodus, wenig Akku): dann kommt nur alle paar Minuten ein Punkt,
// teils km auseinander. Solche Lücken werden mit der Strassenroute (OSRM) ergänzt, wenn Zeit und Tempo passen.
const GAP = { minD: 1500, maxD: 400e3, minDt: 60e3, maxDt: 3 * 3600e3, minV: 20 / 3.6, maxV: 150 / 3.6, maxAcc: 50, perRun: 60 };
let gapBusy = false;

function findGaps(done) {
  const { t, lat, lon, acc, n } = P;
  const out = [];
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (acc[i] > GAP.maxAcc) continue;
    if (prev >= 0) {
      const dt = t[i] - t[prev];
      if (dt >= GAP.minDt && dt <= GAP.maxDt && !done.has(t[prev]) && !hiddenOverlap(t[prev], t[i])) {
        const d = haversine(lat[prev], lon[prev], lat[i], lon[i]), v = d / (dt / 1000);
        if (d >= GAP.minD && d <= GAP.maxD && v >= GAP.minV && v <= GAP.maxV)
          out.push({ t0: t[prev], t1: t[i], a: [lon[prev], lat[prev]], b: [lon[i], lat[i]], d });
      }
    }
    prev = i;
  }
  return out;
}

async function routeGap(g) {
  const url = `${OSRM}${g.a[0].toFixed(5)},${g.a[1].toFixed(5)};${g.b[0].toFixed(5)},${g.b[1].toFixed(5)}?overview=full&geometries=geojson`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url);
      if (r.status === 429) { await new Promise(res => setTimeout(res, 3000)); continue; }
      const j = await r.json();
      if (j.code !== 'Ok' || !j.routes?.length) return { why: 'noroute' };
      const rt = j.routes[0];
      if (rt.distance > 1.6 * g.d + 3000) return { why: 'detour' };               // Umweg → wohl keine Strassenfahrt
      if (rt.duration > 1.3 * (g.t1 - g.t0) / 1000) return { why: 'tooFast' };   // schneller als per Auto möglich (Zug/Flug)
      return { coords: rt.geometry.coordinates, dist: rt.distance };
    } catch { await new Promise(res => setTimeout(res, 2000)); }
  }
  return { why: 'error' };
}

// Routenpunkte alle ~100 m, Zeit gleichmässig über die Lücke verteilt (ohne die beiden echten Endpunkte)
function gapPoints(g, rt, b) {
  const pts = [];
  for (let i = 0; i < rt.coords.length; i++) {
    const [lo, la] = rt.coords[i];
    if (i) {
      const [plo, pla] = rt.coords[i - 1];
      const n = Math.ceil(haversine(pla, plo, la, lo) / 100);
      for (let k = 1; k < n; k++) pts.push([plo + (lo - plo) * k / n, pla + (la - pla) * k / n]);
    }
    pts.push([lo, la]);
  }
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversine(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]));
  const L = cum[cum.length - 1] || 1;
  for (let i = 1; i < pts.length - 1; i++) {
    const ts = Math.round(g.t0 + (g.t1 - g.t0) * cum[i] / L);
    if (ts <= g.t0 || ts >= g.t1) continue;
    b.t.push(ts); b.lat.push(pts[i][1]); b.lon.push(pts[i][0]); b.acc.push(15); b.spd.push(null);
  }
}

async function fillGaps() {
  if (gapBusy || !R || !P.n || drive.on) return;
  gapBusy = true;
  try {
    const done = new Set((await idb.get('gapsDone')) || []);
    const gaps = findGaps(done);
    if (!gaps.length) return;
    const todo = gaps.slice(0, GAP.perRun);
    const b = { t: [], lat: [], lon: [], acc: [], spd: [] };
    let ok = 0, dist = 0, last = 0;
    for (let k = 0; k < todo.length; k++) {
      const wait = 1100 - (Date.now() - last);
      if (wait > 0) await new Promise(r => setTimeout(r, wait)); // Routendienst: max. ~1 Anfrage/s
      last = Date.now();
      if (todo.length > 3) toast(`Lücken füllen … ${k + 1}/${todo.length}`, 1500);
      const rt = await routeGap(todo[k]);
      if (rt.why === 'error') continue;  // Netzfehler → später nochmal versuchen
      done.add(todo[k].t0);
      if (rt.why) continue;
      gapPoints(todo[k], rt, b); ok++; dist += rt.dist;
    }
    await idb.set('gapsDone', [...done]);
    if (!b.t.length) return;
    const key = await idb.addBatch(b);
    await ingest(b);
    queueUpload(key, b);
    toast(`${ok} ${ok === 1 ? 'Lücke' : 'Lücken'} gefüllt (${km(dist)} km)`, 5000);
    if (gaps.length > todo.length) setTimeout(fillGaps, 3000);
  } finally { gapBusy = false; }
}

async function importPhotos(file) {
  const photos = parsePhotos(await file.text());
  if (photos.length < 2) { toast('Keine Foto-Orte in der Datei gefunden', 4000); return; }
  const { legs, skipped, stays } = photoLegs(photos);
  if (!legs.length) { toast('Keine Fahrten erkennbar', 4000); return; }
  const b = { t: [], lat: [], lon: [], acc: [], spd: [] };
  const why = { noroute: 0, detour: 0, slow: 0, error: 0 };
  let ok = 0, dist = 0, last = 0;
  try {
    for (let i = 0; i < legs.length; i++) {
      setLoading(`Fahrten aus Fotos rekonstruieren … ${i + 1}/${legs.length}\n(${ok} gefunden)`);
      const wait = 1100 - (Date.now() - last);
      if (wait > 0) await new Promise(r => setTimeout(r, wait)); // Routendienst: max. ~1 Anfrage/s
      last = Date.now();
      const rt = await routeLeg(legs[i]);
      if (rt.why) { why[rt.why]++; continue; }
      routeToPoints(legs[i], rt, b);
      ok++; dist += rt.dist;
    }
  } finally { setLoading(null); }
  if (!b.t.length) { toast('Keine plausiblen Autofahrten gefunden', 4000); return; }
  const key = await idb.addBatch(b);
  await ingest(b);
  queueUpload(key, b);
  const skip = skipped.walk + skipped.gap + skipped.far + why.noroute + why.detour + why.slow + why.error;
  const msg = `${photos.length} Fotos · ${stays} Orte → ${ok} Fahrten (${km(dist)} km) rekonstruiert, ${skip} übersprungen`;
  $('photoInfo').textContent = msg;
  toast(`${ok} Fahrten aus Fotos rekonstruiert`, 5000);
}

// ───────────────────────── Städte & Kontinente ─────────────────────────
let CITIES = null, citiesLoading = null, CITY_VISITS = null;
function loadCities() {
  if (!citiesLoading) citiesLoading = fetch('geo/cities.json').then(r => r.json()).then(d => {
    CITIES = { list: d.cities.map((c, i) => ({ id: i, name: c[0], iso: c[1], lat: c[2], lon: c[3], pop: c[4], r: cityR(c[4]) })), continents: d.continents };
    CITY_VISITS = null;
    return CITIES;
  }).catch(() => null);
  return citiesLoading;
}
// Stadtradius (m) aus der Einwohnerzahl: 50'000 → ~2 km, 1 Mio → ~7 km, 10 Mio → 15 km
function cityR(pop) { return Math.min(15000, Math.max(1800, 700 * Math.sqrt(pop / 1e4) + 900)); }
// Besuchte Städte: erkundete Meter in Grob-Rasterfeldern innerhalb des Stadtradius
function cityVisits() {
  if (!CITIES || !WORLD) return [];
  if (CITY_VISITS && CITY_VISITS.total === WORLD.total) return CITY_VISITS.list;
  const grid = new Map();
  for (const c of CITIES.list) {
    const k = Math.floor(c.lat * 2) * 1000 + Math.floor(c.lon * 2);
    let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(c);
  }
  const acc = new Map();
  for (const [bk, m] of WORLD.bins) {
    const la = binLat(bk), lo = binLon(bk), gy = Math.floor(la * 2), gx = Math.floor(lo * 2);
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
      const a = grid.get((gy + oy) * 1000 + gx + ox); if (!a) continue;
      for (const c of a) if (haversine(la, lo, c.lat, c.lon) <= c.r + 700) acc.set(c, (acc.get(c) || 0) + m);
    }
  }
  const list = [...acc].filter(([, m]) => m >= 300).map(([c, m]) => ({ c, m })).sort((a, b) => b.m - a.m);
  CITY_VISITS = { total: WORLD.total, list };
  return list;
}
function continentsOf(countries) {
  const set = new Set();
  if (CITIES) for (const c of countries) { const k = CITIES.continents[c.code]; if (k) set.add(k); }
  return set;
}
// Anteil erkundeter Strassen einer Stadt (lädt die Strassen von OpenStreetMap, Ergebnis wird gespeichert)
async function cityPct(c) {
  const res = await withArea(c.lon, c.lat, c.r, () => {
    let tot = 0, got = 0;
    for (let k = 0; k < R.C; k++) {
      const s0 = R.chunkSeg0[k];
      const lon = ux(R.SAX[s0]), lat = uy(R.SAY[s0]);
      if (haversine(lat, lon, c.lat, c.lon) > c.r) continue;
      tot += R.chunkLen[k]; if (CF[k]) got += R.chunkLen[k];
    }
    return { tot, got };
  });
  if (!res || !res.tot) return null;
  const v = { pct: 100 * res.got / res.tot, tot: res.tot, got: res.got, at: Date.now() };
  const all = (await idb.get('cityPct')) || {};
  all[c.id] = v; await idb.set('cityPct', all);
  return v;
}

// ───────────────────────── Abzeichen ─────────────────────────
const BADGES = [
  { id: 'km', icon: '🛣️', name: 'Strassenfresser', unit: 'km', desc: 'neue km erkundet', tiers: [10, 100, 1000, 5000, 10000, 40075, 100000, 245000], v: S => S.km },
  { id: 'countries', icon: '🌍', name: 'Grenzgänger', desc: 'Länder bereist', tiers: [2, 5, 10, 25, 50, 100], v: S => S.countries },
  { id: 'continents', icon: '🗺️', name: 'Kontinentalspringer', desc: 'Kontinente', tiers: [2, 3, 4, 5, 6], v: S => S.continents },
  { id: 'land', icon: '🏁', name: 'Landeskenner', unit: 'km', desc: 'km erkundet in einem einzigen Land', tiers: [100, 1000, 5000, 10000, 25000], v: S => S.maxCountry },
  { id: 'cities', icon: '🏙️', name: 'Städtesammler', desc: 'Städte besucht', tiers: [5, 25, 100, 250, 500], v: S => S.cities },
  { id: 'walk', icon: '🚶', name: 'Fusssoldat', unit: 'km', desc: 'km zu Fuss erkundet', tiers: [10, 50, 100, 500, 1000], v: S => S.walk },
  { id: 'longwalk', icon: '🥾', name: 'Langstreckenläufer', unit: 'km', desc: 'km in einem Spaziergang', tiers: [5, 10, 21.1, 42.2], v: S => S.longWalk },
  { id: 'roadtrip', icon: '🚀', name: 'Roadtrip', unit: 'km', desc: 'km in einer einzigen Fahrt', tiers: [300, 600, 1000], v: S => S.longDrive },
  { id: 'week', icon: '🔥', name: 'Wochenkrieger', unit: 'km', desc: 'neue km in 7 Tagen', tiers: [100, 500, 1000, 2500, 5000], v: S => S.bestWeek },
  { id: 'streak', icon: '📆', name: 'Dranbleiber', desc: 'Tage in Folge mit neuen km', tiers: [3, 7, 14, 30, 60], v: S => S.streak },
  { id: 'triple', icon: '🛂', name: 'Dreiländereck', desc: 'Länder an einem Tag', tiers: [2, 3, 4], v: S => S.dayCountries },
  { id: 'night', icon: '🌙', name: 'Nachteule', desc: 'Fahrten zwischen 0 und 4 Uhr', tiers: [1, 10, 50], v: S => S.night },
  { id: 'early', icon: '🌅', name: 'Frühaufsteher', desc: 'Touren vor 6 Uhr gestartet', tiers: [1, 10, 50], v: S => S.early },
  { id: 'tropic', icon: '🌴', name: 'Wendekreis', desc: 'südlich des nördlichen Wendekreises (23,4° N)', tiers: [1], v: S => S.minLat < 23.44 ? 1 : 0 },
  { id: 'south', icon: '🧭', name: 'Südhalbkugel', desc: 'südlich des Äquators', tiers: [1], v: S => S.minLat < 0 ? 1 : 0 },
  { id: 'polar', icon: '🐧', name: 'Polarkreis', desc: 'nördlich des Polarkreises (66,6° N)', tiers: [1], v: S => S.maxLat > 66.56 ? 1 : 0 },
  { id: 'meridian', icon: '📍', name: 'Nullmeridian', desc: 'östlich und westlich von Greenwich', tiers: [1], v: S => S.minLon < 0 && S.maxLon > 0 ? 1 : 0 },
  { id: 'zh', icon: '🏔️', name: 'Zürich-Kenner', unit: '%', desc: '% der Strassen im Kanton Zürich', tiers: [10, 25, 50, 75, 90], v: S => S.zhPct, region: true },
];

function badgeStats() {
  const W = WORLD, ws = worldStats(), trips = computeTrips();
  const S = { km: ws.total / 1000, countries: W?.countries.length || 0, continents: continentsOf(W?.countries || []).size,
    maxCountry: (W?.countries[0]?.explored || 0) / 1000, cities: cityVisits().length, walk: ws.walk / 1000,
    longWalk: 0, longDrive: 0, night: 0, early: 0, bestWeek: 0, streak: 0, dayCountries: 0,
    minLat: W?.bounds ? W.bounds[0][1] : 90, maxLat: W?.bounds ? W.bounds[1][1] : -90,
    minLon: W?.bounds ? W.bounds[0][0] : 180, maxLon: W?.bounds ? W.bounds[1][0] : -180,
    zhPct: ZHC && lastCov ? 100 * lastCov.driven / ZHC.R.totalLen : 0 };
  for (const tr of trips) {
    const h = new Date(tr.start).getHours();
    if (tr.mode === 2) S.longWalk = Math.max(S.longWalk, tr.dist / 1000);
    else { S.longDrive = Math.max(S.longDrive, tr.dist / 1000); if (h < 4) S.night++; }
    if (h >= 3 && h < 6) S.early++;
  }
  // neue km pro Tag → beste 7 Tage, längste Serie
  const days = new Map();
  if (W) for (let k = 0; k < W.newT.length; k++) { const d = dayOf(W.newT[k]); days.set(d, (days.get(d) || 0) + W.newL[k]); }
  const ds = [...days.keys()].sort((a, b) => a - b);
  let run = 0, prevD = null;
  for (const d of ds) {
    if (days.get(d) < 1000) { run = 0; prevD = null; continue; }
    run = prevD != null && d === prevD + 1 ? run + 1 : 1; prevD = d;
    S.streak = Math.max(S.streak, run);
    let w = 0; for (let k = 0; k < 7; k++) w += days.get(d - k) || 0;
    S.bestWeek = Math.max(S.bestWeek, w / 1000);
  }
  if (W) for (const set of W.dayC.values()) S.dayCountries = Math.max(S.dayCountries, set.size);
  return S;
}
function badgeState(S) {
  return BADGES.filter(b => !b.region || cfg.region).map(b => {
    const v = b.v(S) || 0;
    let tier = 0; while (tier < b.tiers.length && v >= b.tiers[tier]) tier++;
    const lo = tier ? b.tiers[tier - 1] : 0, hi = b.tiers[tier];
    return { b, v, tier, max: b.tiers.length, frac: hi == null ? 1 : (v - lo) / (hi - lo), next: hi };
  });
}
const fmtB = (v, b) => b.unit === 'km' ? `${nf0.format(v)} km` : b.unit === '%' ? `${nf1.format(v)} %` : nf0.format(v);
// Neu erreichte Stufen melden (beim ersten Mal still speichern)
async function checkBadges() {
  if (!WORLD || !COUNTRIES) return;
  await loadCities();
  const st = badgeState(badgeStats());
  const saved = await idb.get('badges');
  const now = {};
  for (const x of st) now[x.b.id] = x.tier;
  await idb.set('badges', now);
  if (!saved) return;
  const up = st.filter(x => x.tier > (saved[x.b.id] || 0));
  if (up.length) {
    const x = up[0];
    toast(`${x.b.icon} ${x.b.name}${x.max > 1 ? ` · Stufe ${x.tier}` : ''}${up.length > 1 ? ` (+${up.length - 1})` : ''}`, 5000);
  }
}

// ───────────────────────── Spur-Segmente (Zeitreise, Nebel, Tour, Jahresbild) ─────────────────────────
let SEGS = null;
function buildSegs() {
  if (SEGS && SEGS.n === P.n) return SEGS;
  const { t, lat, lon, n } = P;
  const list = [];
  let seg = null, prev = -1, last = -1;
  const close = () => { if (seg && seg.c.length > 1) list.push(seg); seg = null; };
  for (let i = 0; i < n; i++) {
    const m = MODE[i];
    if (!m) continue;
    if (prev >= 0) {
      const dt = t[i] - t[prev], p = PRM[m], d = haversine(lat[prev], lon[prev], lat[i], lon[i]), v = d / (dt / 1000);
      const moving = dt > 0 && dt <= Math.max(p.gapT, 5 * 60e3) && d <= Math.max(p.gapD, 5000) && v >= p.minV && v <= p.maxV;
      if (!moving || (seg && seg.m !== m) || (seg && seg.c.length >= 80)) {
        const keep = moving && seg ? seg.c[seg.c.length - 1] : null;
        close();
        if (keep) { seg = { m, t: t[prev], c: [keep], b: [keep[0], keep[1], keep[0], keep[1]] }; last = prev; }
      }
      if (moving) {
        if (!seg) { seg = { m, t: t[prev], c: [[lon[prev], lat[prev]]], b: [lon[prev], lat[prev], lon[prev], lat[prev]] }; last = prev; }
        if (haversine(lat[last], lon[last], lat[i], lon[i]) >= (m === 2 ? 10 : 25)) {
          seg.c.push([lon[i], lat[i]]); last = i; seg.te = t[i];
          const b = seg.b; if (lon[i] < b[0]) b[0] = lon[i]; if (lat[i] < b[1]) b[1] = lat[i]; if (lon[i] > b[2]) b[2] = lon[i]; if (lat[i] > b[3]) b[3] = lat[i];
        }
      }
    }
    prev = i;
  }
  close();
  SEGS = { n: P.n, list };
  return SEGS;
}

// ───────────────────────── Nebel-Modus ─────────────────────────
// Die Welt ist dunkel – nur wo du warst, ist sie aufgedeckt (Canvas über der Karte, "ausradiert" entlang der Spuren)
const fog = { on: false, cv: null, raf: 0, tt: false };
function mPerPx(lat, z) { return 40075016.7 * Math.cos(lat * Math.PI / 180) / (512 * 2 ** z); }
function setFog(on) {
  fog.on = on;
  if (!fog.cv) { fog.cv = document.createElement('canvas'); fog.cv.id = 'fog'; document.body.appendChild(fog.cv); }
  fog.cv.classList.toggle('hidden', !on);
  if (on) drawFog();
}
function scheduleFog() { if (fog.on && !fog.raf) fog.raf = requestAnimationFrame(() => { fog.raf = 0; drawFog(); }); }
function drawFog() {
  if (!fog.on || !mapReady) return;
  const cv = fog.cv, dpr = Math.min(2, window.devicePixelRatio || 1), W = innerWidth, H = innerHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.globalCompositeOperation = 'source-over';
  g.clearRect(0, 0, W, H);
  const grad = g.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.75);
  grad.addColorStop(0, 'rgba(10,14,26,0.86)'); grad.addColorStop(1, 'rgba(4,6,12,0.95)');
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
  g.globalCompositeOperation = 'destination-out';
  const z = map.getZoom(), c = map.getCenter(), mpp = mPerPx(c.lat, z);
  const bnd = map.getBounds(), pad = 0.2 * (bnd.getEast() - bnd.getWest());
  const x0 = bnd.getWest() - pad, x1 = bnd.getEast() + pad, y0 = bnd.getSouth() - pad, y1 = bnd.getNorth() + pad;
  if (z < 9 && WORLD) {
    const r = Math.max(2.5, 1600 / mpp);
    g.fillStyle = '#000';
    for (const k of WORLD.bins.keys()) {
      const la = binLat(k), lo = binLon(k);
      if (lo < x0 || lo > x1 || la < y0 || la > y1) continue;
      const p = map.project([lo, la]);
      g.beginPath(); g.arc(p.x, p.y, r, 0, 6.2832); g.fill();
    }
  } else {
    const segs = buildSegs().list;
    g.lineCap = 'round'; g.lineJoin = 'round';
    const passes = [[Math.max(10, 260 / mpp), 'rgba(0,0,0,0.35)'], [Math.max(5, 120 / mpp), '#000']];
    for (const [w, col] of passes) {
      g.lineWidth = w; g.strokeStyle = col;
      g.beginPath();
      for (const s of segs) {
        if (s.b[2] < x0 || s.b[0] > x1 || s.b[3] < y0 || s.b[1] > y1) continue;
        for (let i = 0; i < s.c.length; i++) { const p = map.project(s.c[i]); if (i) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y); }
      }
      g.stroke();
    }
  }
}

// ───────────────────────── Karten-Ebenen: Länder & Städte ─────────────────────────
function setLayerMode(mode) {
  cfg.layer = mode; saveCfg();
  setFog(mode === 'fog');
  const showC = mode === 'countries';
  if (mapReady) for (const id of ['countries-fill', 'countries-line', 'cities-pt']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', showC ? 'visible' : 'none');
  if (showC) renderCountryLayer();
  document.querySelectorAll('#layerCard [data-layer]').forEach(b => b.classList.toggle('on', b.dataset.layer === mode));
}
async function renderCountryLayer() {
  if (!mapReady) return;
  await loadCountries(); await loadCities();
  if (!WORLD || !COUNTRIES) return;
  const ex = new Map(WORLD.countries.map(c => [c.code || c.name, c.explored]));
  const feats = [];
  for (const c of COUNTRIES) {
    const e = ex.get(c.c || c.n);
    if (!e) continue;
    feats.push({ type: 'Feature', properties: { n: c.n, e: e / 1000 }, geometry: { type: 'MultiPolygon', coordinates: c.p } });
  }
  map.getSource('countries').setData({ type: 'FeatureCollection', features: feats });
  map.getSource('cities').setData({ type: 'FeatureCollection', features: cityVisits().map(v => ({ type: 'Feature',
    properties: { n: v.c.name, e: v.m / 1000, id: v.c.id }, geometry: { type: 'Point', coordinates: [v.c.lon, v.c.lat] } })) });
}
function worldPopup(e) {
  const { lng, lat } = e.lngLat;
  let seen = false;
  if (WORLD) {
    const d = 40 / 111320;
    for (const oy of [-d, 0, d]) for (const ox of [-d, 0, d]) if (WORLD.cells.seen.has(worldCell(lat + oy, lng + ox / Math.cos(lat * Math.PI / 180)))) seen = true;
  }
  const c = countryAt(lng, lat);
  const html = `<b>${c ? `${flag(c.c)} ${esc(c.n)}` : 'Unbekanntes Gebiet'}</b><br>${seen ? '<span class="ok">Hier warst du schon</span>' : '<span style="color:#e0b04a">Noch nicht erkundet</span>'}
    <br><a class="btn primary" style="margin-top:8px;padding:7px 10px" href="${navUrl(lat, lng)}" target="_blank" rel="noopener">Hierhin navigieren</a>`;
  new maplibregl.Popup({ closeButton: false, maxWidth: '260px' }).setLngLat(e.lngLat).setHTML(html).addTo(map);
}

// ───────────────────────── Zeitreise ─────────────────────────
const tt = { on: false, play: false, T: 0, a: 0, b: 0, speed: 1, raf: 0, lastF: 0, follow: true };
function openTimeTravel(a, b) {
  const segs = buildSegs().list;
  if (!segs.length) { toast('Noch keine Spuren'); return; }
  closePanels();
  tt.on = true; fog.tt = true;
  tt.a = a ?? segs[0].t; tt.b = b ?? (segs[segs.length - 1].te || segs[segs.length - 1].t);
  tt.T = a != null ? tt.a : tt.a; tt.speed = 1;
  map.getSource('tt').setData({ type: 'FeatureCollection', features: segs.filter(s => (s.te || s.t) >= tt.a && s.t <= tt.b)
    .map(s => ({ type: 'Feature', properties: { t: s.t, m: s.m }, geometry: { type: 'LineString', coordinates: s.c } })) });
  for (const id of ['tracks', 'tracks-glow', 'driven', 'driven-glow']) map.setLayoutProperty(id, 'visibility', 'none');
  for (const id of ['tt', 'tt-glow', 'tt-head']) map.setLayoutProperty(id, 'visibility', 'visible');
  document.body.classList.add('timetravel');
  $('ttSpeed').textContent = '1×';
  ttSet(tt.a);
  ttPlay(true);
}
function closeTimeTravel() {
  ttPlay(false);
  tt.on = false; fog.tt = false;
  for (const id of ['tracks', 'tracks-glow', 'driven', 'driven-glow']) map.setLayoutProperty(id, 'visibility', 'visible');
  for (const id of ['tt', 'tt-glow', 'tt-head']) map.setLayoutProperty(id, 'visibility', 'none');
  document.body.classList.remove('timetravel');
}
function ttSet(T) {
  tt.T = Math.max(tt.a, Math.min(tt.b, T));
  map.setFilter('tt', ['<=', ['get', 't'], tt.T]);
  map.setFilter('tt-glow', ['<=', ['get', 't'], tt.T]);
  const i = Math.min(P.n - 1, Math.max(0, lowerBound(P.t, P.n, tt.T) - 1));
  const head = [P.lon[i], P.lat[i]];
  map.getSource('tthead').setData({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: head } });
  $('ttDate').textContent = `${dateFmt.format(tt.T)} · ${timeFmt.format(tt.T)}`;
  $('ttRange').value = Math.round(1000 * (tt.T - tt.a) / Math.max(1, tt.b - tt.a));
  return head;
}
function ttPlay(on) {
  tt.play = on; $('ttPlay').textContent = on ? '❚❚' : '▶';
  cancelAnimationFrame(tt.raf);
  if (!on) return;
  tt.lastF = performance.now();
  const step = now => {
    if (!tt.play) return;
    const dtf = (now - tt.lastF) / 1000; tt.lastF = now;
    // Grundtempo: ganze Spanne in ~40 s, aber nie langsamer als 1 Tag/s bei langen Spannen
    const span = tt.b - tt.a, base = Math.max(span / 40, 600e3);
    const T = tt.T + base * tt.speed * dtf;
    const head = ttSet(T);
    if (tt.follow && now - (tt.lastPan || 0) > 400) { tt.lastPan = now; map.easeTo({ center: head, duration: 400 }); }
    if (T >= tt.b) { ttPlay(false); return; }
    tt.raf = requestAnimationFrame(step);
  };
  tt.raf = requestAnimationFrame(step);
}

// ───────────────────────── Story (animierter Rückblick) ─────────────────────────
const ST_COL = ['#4ea8ff', '#ff5d8f', '#9b7bff', '#35d0ba', '#ffb347', '#7fcf5a', '#ff7a45', '#4dd9ff', '#e879f9', '#facc15', '#60a5fa', '#f87171'];
const ST_DUR = { year: 36, month: 24, week: 16, trip: 12 };
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const story = { on: false };
let storyPick = { mode: 'year', i: -1 };
const mercX = lon => (lon + 180) / 360;
const mercY = lat => { const s = Math.sin(lat * Math.PI / 180); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const unMercY = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
function weekStart(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return d.getTime(); }
function isoWeek(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + 3 - (d.getDay() + 6) % 7); const w1 = new Date(d.getFullYear(), 0, 4); return 1 + Math.round(((d - w1) / 864e5 - 3 + (w1.getDay() + 6) % 7) / 7); }

// Zeiträume mit Touren, neueste zuletzt
function storyPeriods(mode) {
  const m = new Map();
  for (const tr of computeTrips()) {
    const d = new Date(tr.start);
    const a = mode === 'year' ? new Date(d.getFullYear(), 0, 1).getTime() : mode === 'month' ? new Date(d.getFullYear(), d.getMonth(), 1).getTime() : weekStart(tr.start);
    m.set(a, (m.get(a) || 0) + tr.dist);
  }
  return [...m].filter(([, dist]) => dist >= 1000).map(([a]) => {
    const d = new Date(a);
    const b = mode === 'year' ? new Date(d.getFullYear() + 1, 0, 1).getTime() : mode === 'month' ? new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() : a + 7 * 864e5;
    return { mode, a, b };
  }).sort((p, q) => p.a - q.a);
}
function periodLabel(p) {
  const d = new Date(p.a);
  if (p.mode === 'year') return `${d.getFullYear()}`;
  if (p.mode === 'month') return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  if (p.mode === 'week') { const e = new Date(p.b - 864e5); return `${d.getDate()}.${d.getMonth() === e.getMonth() ? '' : ` ${MONTHS[d.getMonth()].slice(0, 3)}.`} – ${e.getDate()}. ${MONTHS[e.getMonth()].slice(0, 3)}. ${e.getFullYear()}`; }
  return dateFmt.format(p.a);
}

function buildStory(p) {
  const spacing = p.mode === 'year' ? 60 : p.mode === 'month' ? 25 : 10;
  const segs = buildSegs().list.filter(s => (s.te || s.t) >= p.a && s.t < p.b);
  const X = [], Y = [], T = [], C = [], K = [], B = [];
  let cum = 0, minX = 1, minY = 1, maxX = 0, maxY = 0;
  const bucketOf = t => {
    const d = new Date(t);
    if (p.mode === 'year') return d.getMonth();
    if (p.mode === 'month') return Math.floor((d.getDate() - 1 + (new Date(d.getFullYear(), d.getMonth(), 1).getDay() + 6) % 7) / 7);
    if (p.mode === 'week') return (d.getDay() + 6) % 7;
    return 0;
  };
  for (const s of segs) {
    const n = s.c.length, te = s.te || s.t;
    let lx = null, ly = null;
    for (let k = 0; k < n; k++) {
      const t = s.t + (te - s.t) * (n > 1 ? k / (n - 1) : 0);
      if (t < p.a || t >= p.b) continue;
      const [lon, lat] = s.c[k];
      if (lx !== null && k < n - 1 && haversine(ly, lx, lat, lon) < spacing) continue;
      if (lx !== null) cum += haversine(ly, lx, lat, lon);
      const x = mercX(lon), y = mercY(lat);
      X.push(x); Y.push(y); T.push(t); C.push(cum); K.push(lx === null ? 1 : 0); B.push(bucketOf(t));
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      lx = lon; ly = lat;
    }
  }
  const order = X.map((_, i) => i).sort((i, j) => T[i] - T[j] || i - j);
  const sorted = order.every((v, i) => v === i);
  const pick = a => sorted ? a : order.map(i => a[i]);
  const trips = computeTrips().filter(tr => tr.start >= p.a && tr.start < p.b).map(tr => tr.start).sort((x, y) => x - y);
  let nb = 1, firstB = 0;
  if (p.mode === 'year') nb = 12;
  else if (p.mode === 'week') nb = 7;
  else if (p.mode === 'month') { const d = new Date(p.a); nb = bucketOf(new Date(d.getFullYear(), d.getMonth() + 1, 0).getTime()) + 1; }
  return { p, X: Float64Array.from(pick(X)), Y: Float64Array.from(pick(Y)), T: Float64Array.from(pick(T)), C: Float64Array.from(pick(C)),
    K: Uint8Array.from(pick(K)), B: Uint8Array.from(pick(B)), n: X.length, total: cum, trips, days: new Set(trips.map(t => new Date(t).toDateString())).size, nb, firstB, box: [minX, minY, maxX, maxY] };
}

function insets() {
  const pr = $('saProbe');
  return pr ? [pr.offsetTop, pr.offsetHeight] : [0, 0];
}
const STORY_HIDE = ['tracks', 'tracks-glow', 'driven', 'driven-glow', 'live', 'live-glow', 'sel', 'sel-casing', 'me', 'me-halo', 'countries-fill', 'countries-line', 'cities-pt', 'tt', 'tt-glow', 'tt-head', 'target-line', 'target-pt', 'route', 'route-casing', 'route-stops'];

function openStory(p, record = false) {
  const S = buildStory(p);
  if (S.n < 2) { toast('Keine Spuren in diesem Zeitraum'); return; }
  closePanels();
  if (tt.on) closeTimeTravel();
  story.S = S; story.on = true; story.prog = 0; story.hold = 0; story.playing = true; story.speed = 1; story.rec = null; story.file = null;
  story.vis = {};
  for (const id of STORY_HIDE) if (map.getLayer(id)) { story.vis[id] = map.getLayoutProperty(id, 'visibility') || 'visible'; map.setLayoutProperty(id, 'visibility', 'none'); }
  if (map.getLayer('sat')) map.setLayoutProperty('sat', 'visibility', cfg.storySat === false ? 'none' : 'visible');
  $('stSat').classList.toggle('on', cfg.storySat !== false);
  document.body.classList.add('story');
  $('story').classList.remove('hidden');
  sizeStoryCanvas();
  story.cam = null;
  storyCam(0, true);
  updateStoryUi();
  if (record) startRecording();
  story.last = performance.now();
  cancelAnimationFrame(story.raf);
  story.raf = requestAnimationFrame(storyTick);
}
function closeStory() {
  if (!story.on) return;
  if (story.rec) stopRecording(true);
  story.on = false;
  cancelAnimationFrame(story.raf);
  for (const [id, v] of Object.entries(story.vis || {})) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', v);
  if (map.getLayer('sat')) map.setLayoutProperty('sat', 'visibility', 'none');
  document.body.classList.remove('story');
  $('story').classList.add('hidden');
  map.triggerRepaint();
}
function sizeStoryCanvas() {
  const cv = $('storyCv'), dpr = Math.min(2, devicePixelRatio || 1);
  cv.width = Math.round(innerWidth * dpr); cv.height = Math.round(innerHeight * dpr);
  cv.style.width = innerWidth + 'px'; cv.style.height = innerHeight + 'px';
  story.dpr = dpr;
}
function storyIndex(S, prog) {
  const D = prog * S.total;
  let lo = 0, hi = S.n - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (S.C[mid] <= D) lo = mid; else hi = mid - 1; }
  let f = 0;
  if (lo < S.n - 1 && !S.K[lo + 1]) { const dd = S.C[lo + 1] - S.C[lo]; f = dd > 0 ? Math.min(1, (D - S.C[lo]) / dd) : 0; }
  return { i: lo, f, D };
}
// Kamera: Ausschnitt um die letzten Kilometer, weich nachgeführt
function storyCam(dt, snap) {
  const S = story.S, W = innerWidth, H = innerHeight, [sat, sab] = insets();
  const top = sat + 150, bot = sab + 90, pad = 36;
  let bx0, by0, bx1, by1, hx = null, hy = null;
  if (story.prog >= 1) [bx0, by0, bx1, by1] = S.box;
  else {
    const { i, f } = storyIndex(S, story.prog);
    hx = S.X[i] + (i < S.n - 1 ? (S.X[i + 1] - S.X[i]) * f : 0), hy = S.Y[i] + (i < S.n - 1 ? (S.Y[i + 1] - S.Y[i]) * f : 0);
    const win = Math.min(400e3, Math.max(S.p.mode === 'trip' ? S.total * 0.35 : 15e3, S.total * 0.07)), Dmin = S.C[i] - win;
    bx0 = bx1 = hx; by0 = by1 = hy;
    const step = Math.max(1, Math.floor((i + 1) / 4000));
    for (let j = i; j >= 0 && S.C[j] >= Dmin; j -= step) { const x = S.X[j], y = S.Y[j]; if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
    const minSpan = { year: 40e3, month: 18e3, week: 8e3, trip: 3e3 }[S.p.mode] / 40075e3 / Math.cos(unMercY(hy) * Math.PI / 180);
    const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
    if (bx1 - bx0 < minSpan) { bx0 = cx - minSpan / 2; bx1 = cx + minSpan / 2; }
    if (by1 - by0 < minSpan) { by0 = cy - minSpan / 2; by1 = cy + minSpan / 2; }
  }
  const aw = W - 2 * pad, ah = H - top - bot;
  let z = Math.log2(Math.min(aw / ((bx1 - bx0) * 512 || 1e-9), ah / ((by1 - by0) * 512 || 1e-9)));
  z = Math.max(2, Math.min(story.prog >= 1 ? 13 : 14, z));
  const scale = 512 * 2 ** z, cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2 - ((top - bot) / 2) / scale;
  if (!story.cam || snap) story.cam = { x: cx, y: cy, z };
  else {
    const k = 1 - Math.exp(-dt / 0.6), kz = 1 - Math.exp(-dt / 1.1);
    story.cam.x += (cx - story.cam.x) * k; story.cam.y += (cy - story.cam.y) * k; story.cam.z += (z - story.cam.z) * kz;
    // Kopf nie aus dem Bild laufen lassen
    if (hx !== null) {
      const sc = 512 * 2 ** story.cam.z, m = 40;
      const sx = (hx - story.cam.x) * sc + W / 2, sy = (hy - story.cam.y) * sc + H / 2;
      if (sx < m) story.cam.x -= (m - sx) / sc; else if (sx > W - m) story.cam.x += (sx - W + m) / sc;
      if (sy < top) story.cam.y -= (top - sy) / sc; else if (sy > H - bot) story.cam.y += (sy - H + bot) / sc;
    }
  }
  map.jumpTo({ center: [story.cam.x * 360 - 180, unMercY(story.cam.y)], zoom: story.cam.z });
}
function storyTick(now) {
  if (!story.on) return;
  const dt = Math.min(0.1, (now - story.last) / 1000); story.last = now;
  const S = story.S;
  if (story.playing) {
    if (story.prog < 1) story.prog = Math.min(1, story.prog + dt * story.speed / ST_DUR[S.p.mode]);
    else {
      story.hold += dt;
      if (story.hold > 3.5) { story.playing = false; if (story.rec) stopRecording(false); updateStoryUi(); }
    }
  }
  storyCam(dt, false);
  map.triggerRepaint();
  story.raf = requestAnimationFrame(storyTick);
}
function updateStoryUi() {
  $('stPlay').textContent = story.playing ? '❚❚' : story.prog >= 1 ? '↺' : '▶';
  $('stSpeed').textContent = `${story.speed}×`;
  $('story').classList.toggle('paused', !story.playing || story.prog >= 1 && story.hold > 3.5);
  $('story').classList.toggle('recording', !!story.rec);
  $('stShare').classList.toggle('hidden', !story.file || !!story.rec);
}
// Zeichnet Spuren + Beschriftung – im render-Event der Karte, damit beides im selben Bild ist
function drawStory() {
  if (!story.on || !story.S) return;
  const S = story.S, cv = $('storyCv'), g = cv.getContext('2d'), dpr = story.dpr, W = innerWidth, H = innerHeight;
  const c = map.getCenter(), z = map.getZoom(), scale = 512 * 2 ** z, cx = mercX(c.lng), cy = mercY(c.lat);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const { i: cur, f } = storyIndex(S, story.prog);
  const paths = new Map(), P2 = b => { let p = paths.get(b); if (!p) paths.set(b, p = new Path2D()); return p; };
  let lx = -1e9, ly = -1e9, lb = -1;
  for (let i = 0; i <= cur; i++) {
    const sx = (S.X[i] - cx) * scale + W / 2, sy = (S.Y[i] - cy) * scale + H / 2, b = S.B[i];
    if (S.K[i]) { P2(b).moveTo(sx, sy); lx = sx; ly = sy; lb = b; continue; }
    if (i < cur && Math.abs(sx - lx) + Math.abs(sy - ly) < 1.2 && b === lb) continue;
    P2(lb).lineTo(sx, sy);
    if (b !== lb) P2(b).moveTo(sx, sy);
    lx = sx; ly = sy; lb = b;
  }
  let hx = (S.X[cur] - cx) * scale + W / 2, hy = (S.Y[cur] - cy) * scale + H / 2;
  if (f > 0 && cur < S.n - 1) { hx += (S.X[cur + 1] - S.X[cur]) * scale * f; hy += (S.Y[cur + 1] - S.Y[cur]) * scale * f; P2(lb).lineTo(hx, hy); }
  const col = b => S.p.mode === 'trip' ? ST_COL[0] : ST_COL[b % ST_COL.length];
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const [b, p] of paths) { g.strokeStyle = col(b); g.globalAlpha = 0.22; g.lineWidth = 7; g.stroke(p); }
  g.globalAlpha = 1;
  for (const [b, p] of paths) { g.strokeStyle = col(b); g.lineWidth = 2.4; g.stroke(p); }
  // Kopf
  if (story.prog < 1) {
    const hc = col(S.B[cur]), rg = g.createRadialGradient(hx, hy, 0, hx, hy, 16);
    rg.addColorStop(0, hc); rg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = rg; g.globalAlpha = 0.8; g.beginPath(); g.arc(hx, hy, 16, 0, 7); g.fill();
    g.globalAlpha = 1; g.fillStyle = '#fff'; g.beginPath(); g.arc(hx, hy, 4.5, 0, 7); g.fill();
  }
  // Beschriftung
  const [sat, sab] = insets(), FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  let gr = g.createLinearGradient(0, 0, 0, sat + 190); gr.addColorStop(0, 'rgba(0,0,0,.6)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr; g.fillRect(0, 0, W, sat + 190);
  gr = g.createLinearGradient(0, H - sab - 120, 0, H); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,.6)');
  g.fillStyle = gr; g.fillRect(0, H - sab - 120, W, sab + 120);
  g.textAlign = 'center'; g.textBaseline = 'alphabetic'; g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = 8;
  const km0 = Math.min(S.total, story.prog * S.total) / 1000;
  g.fillStyle = '#fff'; g.font = `700 42px ${FONT}`;
  g.fillText(`${km0 >= 100 ? '≈ ' : ''}${km0 >= 100 ? nf0.format(km0) : nf1.format(km0)} km`, W / 2, sat + 62);
  const tNow = story.prog >= 1 ? S.p.b - 1 : S.T[cur], dN = new Date(tNow);
  const sub = story.prog >= 1 ? (S.p.mode === 'trip' ? `${timeFmt.format(S.p.a + 1000)}–${timeFmt.format(S.p.b - 1000)}` : `${S.days} ${S.days === 1 ? 'Tag' : 'Tage'} unterwegs`) : S.p.mode === 'year' ? `${MONTHS[dN.getMonth()]} ${dN.getFullYear()}` : S.p.mode === 'trip' ? timeFmt.format(tNow) : dN.toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'long' });
  g.fillStyle = story.prog >= 1 ? '#fff' : col(S.B[cur]); g.font = `600 17px ${FONT}`;
  g.fillText(sub, W / 2, sat + 90);
  g.fillStyle = 'rgba(255,255,255,.85)'; g.font = `500 22px ${FONT}`;
  g.fillText(S.p.mode === 'year' ? `Mein Jahr ${new Date(S.p.a).getFullYear()}` : S.p.mode === 'trip' ? dateFmt.format(S.p.a) : periodLabel(S.p), W / 2, sat + 124);
  // unten: Touren + Fortschritt
  let nt = 0; { let lo = 0, hi = S.trips.length; while (lo < hi) { const m = (lo + hi) >> 1; if (S.trips[m] <= tNow) lo = m + 1; else hi = m; } nt = lo; }
  g.fillStyle = '#fff'; g.font = `600 17px ${FONT}`;
  g.fillText(S.p.mode === 'trip' ? durFmt(tNow - S.p.a) : `${nf0.format(nt)} ${nt === 1 ? 'Tour' : 'Touren'}`, W / 2, H - sab - 44);
  g.shadowBlur = 0;
  const bx = 20, bw = W - 40, by = H - sab - 26, gap = S.nb > 1 ? 4 : 0, sw = (bw - gap * (S.nb - 1)) / S.nb;
  const curB = story.prog >= 1 ? S.nb : S.B[cur];
  for (let b = 0; b < S.nb; b++) {
    const x = bx + b * (sw + gap);
    g.fillStyle = 'rgba(255,255,255,.25)'; g.fillRect(x, by, sw, 3);
    let fill = b < curB ? 1 : b > curB ? 0 : 0;
    if (b === curB && story.prog < 1) {
      if (S.nb === 1) fill = story.prog;
      else { const bs = bucketStart(S.p, b), be = bucketStart(S.p, b + 1); fill = Math.max(0, Math.min(1, (tNow - bs) / Math.max(1, be - bs))); }
    }
    if (fill > 0) { g.fillStyle = col(b); g.fillRect(x, by, sw * fill, 3); }
  }
  g.fillStyle = 'rgba(255,255,255,.5)'; g.font = `500 11px ${FONT}`; g.textAlign = 'left';
  g.fillText('Strassenjäger', bx, H - sab - 8);
  g.textAlign = 'right'; g.fillText(map.getLayoutProperty('sat', 'visibility') === 'visible' ? '© Esri, Maxar · OpenStreetMap' : '© OpenStreetMap', bx + bw, H - sab - 8);
  if (story.rec) {
    const r = story.rec, mc = map.getCanvas();
    r.g.drawImage(mc, 0, 0, r.cv.width, r.cv.height);
    r.g.drawImage(cv, 0, 0, r.cv.width, r.cv.height);
  }
}
function durFmt(ms) { const m = Math.round(ms / 60000); return m < 60 ? `${m} Min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; }
function bucketStart(p, b) {
  const d = new Date(p.a);
  if (p.mode === 'year') return new Date(d.getFullYear(), b, 1).getTime();
  if (p.mode === 'week') return p.a + b * 864e5;
  if (p.mode === 'month') { const off = (d.getDay() + 6) % 7; return Math.min(p.b, Math.max(p.a, new Date(d.getFullYear(), d.getMonth(), 1 + b * 7 - off).getTime())); }
  return b ? p.b : p.a;
}

// Video: Karte + Beschriftung in eine Leinwand, per MediaRecorder aufnehmen
function startRecording() {
  const src = $('storyCv'), cv = document.createElement('canvas');
  const k = Math.min(1, 1080 / src.width);
  cv.width = Math.round(src.width * k / 2) * 2; cv.height = Math.round(src.height * k / 2) * 2;
  const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  const type = window.MediaRecorder ? types.find(t => MediaRecorder.isTypeSupported(t)) : null;
  if (!type || !cv.captureStream) { toast('Video wird von diesem Browser nicht unterstützt'); return; }
  const rec = new MediaRecorder(cv.captureStream(30), { mimeType: type, videoBitsPerSecond: 8e6 });
  const chunks = [];
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  story.rec = { cv, g: cv.getContext('2d'), rec, chunks, type };
  rec.start(1000);
  updateStoryUi();
}
function stopRecording(cancel) {
  const r = story.rec;
  if (!r) return;
  story.rec = null;
  r.rec.onstop = () => {
    if (cancel || !r.chunks.length) { updateStoryUi(); return; }
    const ext = r.type.includes('mp4') ? 'mp4' : 'webm';
    const name = `strassenjaeger-${periodLabel(story.S.p).replace(/[^\w\d]+/g, '-').replace(/^-|-$/g, '')}.${ext}`;
    story.file = new File(r.chunks, name, { type: r.type.split(';')[0] });
    updateStoryUi();
  };
  r.rec.stop();
}
function renderStoryPick() {
  const list = storyPeriods(storyPick.mode);
  if (!list.length) return '';
  if (storyPick.i < 0 || storyPick.i >= list.length) storyPick.i = list.length - 1;
  const p = list[storyPick.i];
  return `<div class="story-pick"><div class="seg">${[['year', 'Jahr'], ['month', 'Monat'], ['week', 'Woche']].map(([m, l]) => `<button data-smode="${m}" class="${m === storyPick.mode ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="row st-nav"><button class="btn" id="stPrev" ${storyPick.i ? '' : 'disabled'}>‹</button><span class="st-label">${periodLabel(p)}</span><button class="btn" id="stNext" ${storyPick.i < list.length - 1 ? '' : 'disabled'}>›</button></div>
    <div class="row"><button class="btn primary" id="stGo" style="flex:1">Abspielen</button><button class="btn" id="stVid" style="flex:1">Als Video</button></div></div>`;
}
// Teilen braucht auf iOS einen Tipp – deshalb eigener Knopf statt automatisch
async function shareStoryFile() {
  const f = story.file;
  if (!f) return;
  if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
}
function currentPick() { const list = storyPeriods(storyPick.mode); return list[Math.max(0, Math.min(list.length - 1, storyPick.i))]; }

// ───────────────────────── Tour-Details ─────────────────────────
let selTrip = null;
function tripPoints(tr) {
  const i0 = lowerBound(P.t, P.n, tr.start), i1 = lowerBound(P.t, P.n, tr.end + 1);
  const idx = [];
  for (let i = i0; i < i1; i++) if (MODE[i] === tr.mode) idx.push(i);
  return idx;
}
function openTrip(start) {
  const tr = computeTrips().find(x => x.start === +start);
  if (!tr) return;
  closePanels();
  selTrip = tr;
  const idx = tripPoints(tr), { t, lat, lon, spd, acc } = P;
  const coords = idx.map(i => [lon[i], lat[i]]);
  map.getSource('sel').setData({ type: 'Feature', properties: { m: tr.mode }, geometry: { type: 'LineString', coordinates: coords } });
  const bb = new maplibregl.LngLatBounds(coords[0], coords[0]);
  for (const c of coords) bb.extend(c);
  map.fitBounds(bb, { padding: { top: 200, bottom: 330, left: 40, right: 40 }, maxZoom: 15, duration: 800 });
  // Tempo-Verlauf, Pausen, Länder, rekonstruierte Teile
  const sp = [], countries = new Set();
  let still = 0, pauses = 0, pauseT = 0, synth = 0, synthD = 0, cAcc = 1e9, hint = null;
  for (let k = 1; k < idx.length; k++) {
    const i = idx[k], j = idx[k - 1], dt = (t[i] - t[j]) / 1000, d = haversine(lat[j], lon[j], lat[i], lon[i]);
    const v = spd[i] >= 0 && !isSynth(acc[i], spd[i]) ? spd[i] : dt > 0 ? d / dt : 0;
    if (dt > 0 && v < 80) sp.push([t[i], v]);
    if (v < 0.7 || dt > 90) { still += dt; } else { if (still >= 120) { pauses++; pauseT += still; } still = 0; }
    if (isSynth(acc[i], spd[i])) { synth++; synthD += d; }
    cAcc += d;
    if (cAcc > 2000) { cAcc = 0; const c = countryAt(lon[i], lat[i], hint); if (c) { hint = c; countries.add(c.c || c.n); } }
  }
  const walk = tr.mode === 2, veh = walk ? '🚶' : tagFor(tr) === 'moto' ? '🏍️' : '🚗';
  $('tpKicker').textContent = `${veh} ${walk ? 'Spaziergang' : 'Fahrt'} · ${[...countries].map(flag).join(' ')}`;
  $('tpTitle').textContent = `${dateFmt.format(tr.start)}`;
  $('tpSub').textContent = `${timeFmt.format(tr.start)}–${timeFmt.format(tr.end)} Uhr`;
  const avg = tr.moving ? tr.dist / tr.moving * 3600 : 0;
  const cell = (v, l) => `<div><b>${v}</b><span>${l}</span></div>`;
  $('tpStats').innerHTML = [cell(`${km(tr.dist)} km`, 'Strecke'), cell(`+${km(tr.newLen)} km`, 'neu erkundet'), cell(dur(tr.end - tr.start), 'Dauer'),
    cell(dur(tr.moving), walk ? 'Gehzeit' : 'Fahrzeit'), cell(`${nf0.format(avg)} km/h`, 'Ø Tempo'),
    cell(tr.gps ? `${nf0.format(tr.top * 3.6)} km/h` : '–', 'max'), cell(`${pauses}`, pauses === 1 ? `Pause · ${dur(pauseT * 1000)}` : `Pausen${pauses ? ` · ${dur(pauseT * 1000)}` : ''}`),
    cell(synth ? `${km(synthD)} km` : '–', 'rekonstruiert')].join('');
  $('tpChart').innerHTML = speedChart(sp, tr);
  $('tpVeh').classList.toggle('hidden', walk);
  $('tpVeh').textContent = tagFor(tr) === 'moto' ? 'War Auto' : 'War Motorrad';
  $('tpSynth').classList.toggle('hidden', !synth);
  clearLimMarkers();
  $('tpLimit').innerHTML = '';
  showLimits(tr, idx, false);
  $('tripCard').classList.remove('hidden');
}
function speedChart(sp, tr) {
  if (sp.length < 3) return '';
  const N = 90, bins = new Float64Array(N), span = Math.max(1, tr.end - tr.start);
  for (const [ts, v] of sp) { const k = Math.min(N - 1, Math.floor(N * (ts - tr.start) / span)); if (v > bins[k]) bins[k] = v; }
  const mx = Math.max(...bins) || 1, H = 56;
  const pts = [...bins].map((v, k) => `${(k / (N - 1) * 300).toFixed(1)},${(H - 4 - (v / mx) * (H - 10)).toFixed(1)}`).join(' ');
  const col = tr.mode === 2 ? 'var(--walk)' : 'var(--accent)';
  return `<svg viewBox="0 0 300 ${H}" preserveAspectRatio="none"><polyline points="0,${H} ${pts} 300,${H}" fill="${col}" fill-opacity=".15" stroke="none"/>
    <polyline points="${pts}" fill="none" stroke="${col}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>
    <div class="chart-l"><span>Tempo</span><span>max ${nf0.format(mx * 3.6)} km/h</span></div>`;
}
function closeTrip() {
  selTrip = null;
  clearLimMarkers();
  $('tripCard').classList.add('hidden');
  if (mapReady) map.getSource('sel').setData(empty());
}
// Nur die rekonstruierten Teile (Lücken-Füllungen) einer Tour ausblenden – echte GPS-Punkte bleiben
async function removeSynth(tr) {
  const idx = tripPoints(tr), { t, acc, spd } = P;
  const ranges = [];
  let a = -1;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k], syn = isSynth(acc[i], spd[i]);
    if (syn && a < 0) a = t[i];
    if (!syn && a >= 0) { ranges.push([a, t[idx[k - 1]]]); a = -1; }
  }
  if (a >= 0) ranges.push([a, t[idx[idx.length - 1]]]);
  if (!ranges.length) return;
  for (const [x, y] of ranges) await hideRange(x, y, true);
  closeTrip();
  await rebuildAll();
  toast(`${ranges.length} ${ranges.length === 1 ? 'Teilstrecke' : 'Teilstrecken'} entfernt`, 4000);
}

// ───────────────────────── Tempo vs. Limit ─────────────────────────
// Allgemeine Limits je Land: [innerorts, ausserorts, Autobahn (null = unbegrenzt), Autostrasse]
const LIM_ZONE = {
  CH: [50, 80, 120, 100], LI: [50, 80, 120, 80], DE: [50, 100, null, 100], AT: [50, 100, 130, 100], FR: [50, 80, 130, 110],
  IT: [50, 90, 130, 110], ES: [50, 90, 120, 100], PT: [50, 90, 120, 100], MA: [60, 100, 120, 100], PL: [50, 90, 140, 120],
  CZ: [50, 90, 130, 110], SK: [50, 90, 130, 90], HU: [50, 90, 130, 110], SI: [50, 90, 130, 110], HR: [50, 90, 130, 110],
  RS: [50, 80, 130, 100], BA: [50, 80, 130, 100], ME: [50, 80, 130, 100], AL: [40, 80, 110, 90], MK: [50, 80, 130, 100],
  GR: [50, 90, 130, 110], NL: [50, 80, 100, 100], BE: [50, 90, 120, 120], LU: [50, 90, 130, 90], DK: [50, 80, 130, 80],
  XK: [50, 80, 130, 100], BG: [50, 90, 140, 120], RO: [50, 90, 130, 100], TR: [50, 90, 120, 110], SE: [50, 70, 110, 90], NO: [50, 80, 110, 90],
};
const LIM_COL = ['#5cc46a', '#e8c547', '#f0903e', '#e5484d'], LIM_UNK = '#6b7280';
let limMarkers = [];

// OSM-maxspeed lesen → km/h, 0 = unbegrenzt, undefined = nichts Brauchbares
function parseLim(v, cc) {
  if (v == null || v === '') return undefined;
  v = String(v).trim().toLowerCase().split(';')[0];
  if (v === 'none') return 0;
  if (v === 'walk') return 7;
  let m = v.match(/^(\d+(?:\.\d+)?)\s*(mph|knots)?$/);
  if (m) return Math.round(+m[1] * (m[2] === 'mph' ? 1.609 : m[2] === 'knots' ? 1.852 : 1));
  m = v.match(/^([a-z]{2}):(.+)$/);
  if (!m) return undefined;
  const z = LIM_ZONE[m[1].toUpperCase()] || LIM_ZONE[cc], k = m[2].replace(/\s/g, '');
  const zn = k.match(/^zone:?(\d+)$/) || k.match(/^(\d+)$/);
  if (zn) return +zn[1];
  if (k === 'living_street' || k === 'bicycle_road') return k === 'living_street' ? 20 : 30;
  if (!z) return undefined;
  if (k === 'urban') return z[0];
  if (k === 'rural') return z[1];
  if (k === 'motorway') return z[2] ?? 0;
  if (k === 'trunk' || k === 'expressway' || k === 'motorroad') return z[3];
  return undefined;
}
// Limit einer Strasse in Fahrtrichtung → [km/h (0 = unbegrenzt, -1 = unbekannt), geschätzt?]
function wayLimit(tags, fwd, cc) {
  let lim = parseLim(tags[fwd ? 'maxspeed:forward' : 'maxspeed:backward'], cc);
  if (lim === undefined) lim = parseLim(tags.maxspeed, cc);
  if (lim !== undefined) return [lim, 0];
  for (const k of ['maxspeed:type', 'source:maxspeed', 'zone:maxspeed', 'zone:traffic']) {
    lim = parseLim(tags[k], cc);
    if (lim !== undefined) return [lim, 0];
  }
  const hw = (tags.highway || '').replace(/_link$/, ''), z = LIM_ZONE[cc];
  if (hw === 'living_street') return [20, 1];
  if (!z) return [-1, 1];
  if (hw === 'motorway') return [z[2] ?? 0, 1];
  if (tags.motorroad === 'yes') return [z[3], 1];
  if (hw === 'residential') return [z[0], 1];
  return [-1, 1];
}
async function ovpJson(q) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const url of OVP) {
      try {
        const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 90000);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
        clearTimeout(to);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!Array.isArray(j.elements) || (j.remark && /error|timeout|runtime/i.test(j.remark))) throw new Error(j.remark || 'ungültig');
        return j;
      } catch (e) { lastErr = e; }
    }
  }
  throw lastErr || new Error('OpenStreetMap nicht erreichbar');
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let u = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
  u = u < 0 ? 0 : u > 1 ? 1 : u;
  return Math.hypot(px - ax - u * dx, py - ay - u * dy);
}
// Linie vereinfachen (Douglas-Peucker) → behaltene Indizes
function rdp(X, Y, eps) {
  const n = X.length, keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const st = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { const d = segDist(X[i], Y[i], X[a], Y[a], X[b], Y[b]); if (d > md) { md = d; mi = i; } }
    if (md > eps) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}
const LIM_V = 2;
function limKey(tr, idx) { return `lim:${tr.start}:${idx.length}:${P.t[idx[idx.length - 1]]}`; }

// Tempolimits entlang einer Tour holen und jedem GPS-Punkt zuordnen
async function tripLimits(tr, idx, onProgress) {
  const { lat, lon, spd, acc } = P;
  const key = limKey(tr, idx);
  const hit = await idb.get(key);
  if (hit && hit.v === LIM_V) return hit;
  const V = [];
  for (let k = 0; k < idx.length; k++) { const i = idx[k]; if (spd[i] >= 0 && !isSynth(acc[i], spd[i]) && !(acc[i] > 50)) V.push(k); }
  if (V.length < 10) throw new Error('Kein GPS-Tempo für diese Tour.');
  const i0 = idx[V[0]], lat0 = lat[i0], lon0 = lon[i0], kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const X = V.map(k => (lon[idx[k]] - lon0) * kx), Y = V.map(k => (lat[idx[k]] - lat0) * ky);
  const keep = rdp(X, Y, 12);
  const chunks = [];
  for (let s = 0; s < keep.length - 1; s += 180) chunks.push(keep.slice(s, s + 181));
  if (chunks.length > 60) throw new Error('Tour zu lang für die Prüfung.');
  const ways = new Map();
  for (let c = 0; c < chunks.length; c++) {
    if (onProgress) onProgress(c, chunks.length);
    const pts = chunks[c].map(j => { const i = idx[V[j]]; return `${lat[i].toFixed(5)},${lon[i].toFixed(5)}`; }).join(',');
    const q = `[out:json][timeout:90];way(around:30,${pts})["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road)(_link)?$"];out tags geom;`;
    const j = await ovpJson(q);
    for (const el of j.elements) if (el.type === 'way' && el.geometry && el.geometry.length >= 2) ways.set(el.id, el);
  }
  // Strassen-Segmente in ein Raster (40 m) legen
  const W = [...ways.values()], segs = [], grid = new Map(), G = 40;
  W.forEach((w, wi) => {
    const g = w.geometry;
    for (let k = 1; k < g.length; k++) {
      if (!g[k] || !g[k - 1]) continue;
      const ax = (g[k - 1].lon - lon0) * kx, ay = (g[k - 1].lat - lat0) * ky, bx = (g[k].lon - lon0) * kx, by = (g[k].lat - lat0) * ky;
      const si = segs.length;
      segs.push([ax, ay, bx, by, wi]);
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (G / 2))), seen = new Set();
      for (let s = 0; s <= n; s++) {
        const ck = Math.floor((ax + (bx - ax) * s / n) / G) * 1e6 + Math.floor((ay + (by - ay) * s / n) / G);
        if (seen.has(ck)) continue;
        seen.add(ck);
        let arr = grid.get(ck);
        if (!arr) grid.set(ck, arr = []);
        arr.push(si);
      }
    }
  });
  const n = idx.length, lim = new Array(n).fill(-1), est = new Array(n).fill(0), way = new Array(n).fill(-1);
  const lcache = new Map(), used = new Map();
  let prevW = -1, hint = null, cc = null;
  for (let v = 0; v < V.length; v++) {
    const k = V[v], i = idx[k];
    if (v % 60 === 0) { const c = countryAt(lon[i], lat[i], hint); if (c) { hint = c; cc = c.c; } }
    const px = X[v], py = Y[v], a = Math.max(0, v - 2), b = Math.min(V.length - 1, v + 2);
    const hx = X[b] - X[a], hy = Y[b] - Y[a], hl = Math.hypot(hx, hy), hasH = hl > 8;
    const cx = Math.floor(px / G), cy = Math.floor(py / G);
    let best = -1, bs = 1e9, bf = true;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const arr = grid.get((cx + dx) * 1e6 + cy + dy);
      if (!arr) continue;
      for (const si of arr) {
        const s = segs[si], d = segDist(px, py, s[0], s[1], s[2], s[3]);
        if (d > 30) continue;
        let score = d, fwd = true;
        if (hasH) {
          const sx = s[2] - s[0], sy = s[3] - s[1], cos = (sx * hx + sy * hy) / ((Math.hypot(sx, sy) || 1) * hl);
          fwd = cos >= 0;
          if (Math.abs(cos) < 0.7) score += 25;
          const ow = W[s[4]].tags.oneway;
          if ((ow === 'yes' && !fwd) || (ow === '-1' && fwd)) score += 20;
        }
        if (s[4] === prevW) score -= 6;
        if (score < bs) { bs = score; best = si; bf = fwd; }
      }
    }
    if (best < 0) { prevW = -1; continue; }
    const wi = segs[best][4];
    prevW = wi;
    const lk = wi * 2 + (bf ? 1 : 0);
    let L = lcache.get(lk);
    if (!L) { L = wayLimit(W[wi].tags, bf, cc); lcache.set(lk, L); }
    if (!used.has(wi)) used.set(wi, used.size);
    lim[k] = L[0]; est[k] = L[1]; way[k] = used.get(wi);
  }
  const names = [], hw = [];
  for (const [wi] of used) { const tg = W[wi].tags; names.push(tg.name || tg.ref || ''); hw.push(tg.highway || ''); }
  const res = { v: LIM_V, lim, est, way, names, hw, cc: hint && hint.c };
  await idb.set(key, res);
  return res;
}

// Spass-Rechnung nach dem Bussgeldkatalog des Landes (ca., Stand 2025; Pkw, Ersttäter)
// Stufen: [Überschreitung bis km/h, Betrag, Folge] – Folge: fs = Führerschein weg/Fahrverbot, anz = Anzeige/Strafverfahren, pkt = Punkte
const INF = 1e9;
const FINES = {
  CH: { cur: 'CHF', tol: 'ch',
    urban: [[5, 40], [10, 120], [15, 250], [24, 0, 'anz'], [INF, 0, 'fs']],
    rural: [[5, 40], [10, 100], [15, 160], [20, 240], [29, 0, 'anz'], [INF, 0, 'fs']],
    mw: [[5, 20], [10, 60], [15, 120], [20, 180], [25, 260], [34, 0, 'anz'], [INF, 0, 'fs']] },
  DE: { cur: '€', tol: [3, 0.03],
    urban: [[10, 30], [15, 50], [20, 70], [25, 115, 'pkt'], [30, 180, 'pkt'], [40, 260, 'fs'], [50, 400, 'fs'], [60, 560, 'fs'], [70, 700, 'fs'], [INF, 800, 'fs']],
    rural: [[10, 20], [15, 40], [20, 60], [25, 100, 'pkt'], [30, 150, 'pkt'], [40, 200, 'pkt'], [50, 320, 'fs'], [60, 480, 'fs'], [70, 600, 'fs'], [INF, 700, 'fs']] },
  AT: { cur: '€', tol: [3, 0.03],
    urban: [[10, 35], [20, 70], [30, 150, 'anz'], [40, 300, 'fs'], [INF, 500, 'fs']],
    rural: [[10, 35], [20, 70], [30, 150, 'anz'], [40, 200, 'anz'], [50, 300, 'fs'], [INF, 500, 'fs']] },
  FR: { cur: '€', tol: [5, 0.05],
    urban: [[19, 135, 'pkt'], [39, 135, 'pkt'], [49, 135, 'fs'], [INF, 1500, 'fs']],
    rural: [[19, 68, 'pkt'], [39, 135, 'pkt'], [49, 135, 'fs'], [INF, 1500, 'fs']] },
  IT: { cur: '€', tol: [5, 0.05],
    urban: [[10, 42], [40, 173, 'pkt'], [60, 543, 'fs'], [INF, 845, 'fs']] },
  ES: { cur: '€', tol: [7, 0.07],
    urban: [[20, 100], [30, 300, 'pkt'], [40, 400, 'pkt'], [50, 500, 'pkt'], [60, 600, 'pkt'], [INF, 600, 'anz']],
    rural: [[30, 100], [50, 300, 'pkt'], [60, 400, 'pkt'], [70, 500, 'pkt'], [80, 600, 'pkt'], [INF, 600, 'anz']] },
  PT: { cur: '€', tol: [5, 0.05],
    urban: [[20, 60], [40, 120], [INF, 300, 'fs']],
    rural: [[30, 60], [60, 120], [INF, 300, 'fs']] },
  MA: { cur: 'MAD', tol: [3, 0.03],
    urban: [[19, 300], [29, 500], [49, 700], [INF, 1500, 'anz']] },
  PL: { cur: 'zł', tol: [3, 0.03],
    urban: [[10, 50], [15, 100], [20, 200], [25, 300], [30, 400], [40, 800], [50, 1000], [60, 1500, 'fs'], [70, 2000, 'fs'], [INF, 2500, 'fs']],
    rural: [[10, 50], [15, 100], [20, 200], [25, 300], [30, 400], [40, 800], [50, 1000], [60, 1500], [70, 2000], [INF, 2500]] },
  CZ: { cur: 'Kč', tol: [3, 0.03],
    urban: [[19, 1000], [39, 2500, 'pkt'], [INF, 5000, 'fs']],
    rural: [[29, 1000], [49, 2500, 'pkt'], [INF, 5000, 'fs']] },
  HU: { cur: 'Ft', tol: [3, 0.03],
    urban: [[15, 30000], [25, 45000], [35, 60000], [45, 80000], [55, 100000], [65, 200000], [INF, 300000, 'fs']] },
  SI: { cur: '€', tol: [3, 0.03],
    urban: [[10, 40], [20, 250], [30, 500, 'pkt'], [50, 1000, 'pkt'], [INF, 1200, 'fs']],
    rural: [[10, 40], [20, 80], [30, 160], [50, 500, 'pkt'], [INF, 1000, 'fs']] },
  HR: { cur: '€', tol: [3, 0.03],
    urban: [[10, 60], [20, 130], [30, 260], [50, 660, 'pkt'], [INF, 1320, 'fs']] },
  RS: { cur: 'RSD', tol: [3, 0.03],
    urban: [[10, 3000], [20, 5000], [30, 10000, 'pkt'], [50, 20000, 'pkt'], [INF, 30000, 'anz']],
    rural: [[10, 3000], [20, 5000], [30, 10000, 'pkt'], [40, 20000, 'pkt'], [INF, 30000, 'anz']] },
};
FINES.LI = FINES.CH;
const FINE_LAND = { CH: 'Schweizer', LI: 'Liechtensteiner', DE: 'deutschem', AT: 'österreichischem', FR: 'französischem', IT: 'italienischem', ES: 'spanischem',
  PT: 'portugiesischem', MA: 'marokkanischem', PL: 'polnischem', CZ: 'tschechischem', HU: 'ungarischem', SI: 'slowenischem', HR: 'kroatischem', RS: 'serbischem' };
// → null = keine Busse, undefined = kein Katalog für dieses Land
function fineFor(cc, v, lim, hw) {
  const F = FINES[cc];
  if (!F) return undefined;
  const tol = F.tol === 'ch' ? (v <= 100 ? 5 : v <= 150 ? 6 : 7) : v <= 100 ? F.tol[0] : v * F.tol[1];
  const e = Math.floor(v - tol - lim);
  if (e < 1) return null;
  const mw = /^motorway/.test(hw || ''), urban = !mw && lim <= 50;
  const tab = (mw && F.mw) || (urban ? F.urban : F.rural || F.urban);
  const [, amt, fl] = tab.find(r => e <= r[0]);
  const raser = cc === 'CH' || cc === 'LI' ? (lim <= 30 && e >= 40) || (lim > 30 && lim <= 50 && e >= 50) || (lim > 50 && lim <= 80 && e >= 60) || (lim > 80 && e >= 80) : false;
  return { e, cc, cur: F.cur, amt, fs: fl === 'fs' || raser, anz: fl === 'anz' || fl === 'fs' && !amt || raser, pkt: fl === 'pkt', raser };
}
const money = (cur, v) => `${cur} ${nf0.format(v)}`;
function fineLabel(f) {
  if (!f) return '';
  if (f.raser) return 'Raser';
  const p = [];
  if (f.amt) p.push(money(f.cur, f.amt));
  if (f.fs) p.push('Ausweis weg');
  else if (f.anz && !f.amt) p.push('Anzeige');
  return p.join(' · ');
}
function limBucket(v, l) {
  if (l < 0) return -1;
  if (l === 0) return 0;
  const d = v - l;
  return d <= 3 ? 0 : d <= 10 ? 1 : d <= 20 ? 2 : 3;
}
function limitAnalysis(idx, L) {
  const { t, spd } = P;
  const buckets = [0, 0, 0, 0], events = [];
  let unk = 0, tot = 0, ev = null;
  const closeEv = () => { if (ev && ev.t1 - ev.t0 >= 3000) events.push(ev); ev = null; };
  for (let k = 1; k < idx.length; k++) {
    const i = idx[k], dt = Math.min(10, (t[i] - t[idx[k - 1]]) / 1000), v = spd[i] >= 0 ? spd[i] * 3.6 : NaN;
    if (!(v >= 5)) { closeEv(); continue; }
    tot += dt;
    const l = L.lim[k], bk = limBucket(v, l);
    if (bk < 0) { unk += dt; closeEv(); continue; }
    buckets[bk] += dt;
    if (l > 0 && v - l > 5) {
      if (!ev || ev.lim !== l) { closeEv(); ev = { k, lim: l, max: v - l, v, t0: t[i], t1: t[i], way: L.way[k], est: L.est[k] }; }
      else { ev.t1 = t[i]; if (v - l > ev.max) { ev.max = v - l; ev.k = k; ev.v = v; } }
    } else closeEv();
  }
  closeEv();
  // Busse nach dem Land, in dem die Überschreitung passiert ist
  const byCc = new Map(), noTab = new Set();
  let fs = 0, anz = 0, raser = 0, hint = null;
  for (const e of events) {
    const i = idx[e.k], c = countryAt(P.lon[i], P.lat[i], hint);
    if (c) hint = c;
    e.cc = c ? c.c : L.cc;
    e.fine = fineFor(e.cc, e.v, e.lim, L.hw[e.way]);
    if (e.fine === undefined) { if (e.cc) noTab.add(e.cc); continue; }
    if (!e.fine) continue;
    const g = byCc.get(e.cc) || { cur: e.fine.cur, amt: 0 };
    g.amt += e.fine.amt; byCc.set(e.cc, g);
    if (e.fine.fs) fs++;
    else if (e.fine.anz) anz++;
    if (e.fine.raser) raser++;
  }
  events.sort((a, b) => b.max - a.max);
  const known = buckets.reduce((s, x) => s + x, 0);
  return { buckets, known, unk, tot, events, byCc, noTab, fs, anz, raser };
}
function limitChart(tr, idx, L) {
  const { t, spd } = P, N = 120, span = Math.max(1, tr.end - tr.start);
  const vmax = new Float64Array(N).fill(-1), lb = new Int16Array(N).fill(-1);
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    if (!(spd[i] >= 0)) continue;
    const b = Math.min(N - 1, Math.floor(N * (t[i] - tr.start) / span)), v = spd[i] * 3.6;
    if (v > vmax[b]) { vmax[b] = v; lb[b] = L.lim[k]; }
  }
  let top = 30;
  for (let b = 0; b < N; b++) top = Math.max(top, vmax[b], lb[b]);
  top *= 1.08;
  const H = 74, xs = b => (b / (N - 1) * 300).toFixed(1), ys = v => (H - 3 - v / top * (H - 8)).toFixed(1);
  let sp = '', lp = '', prev = -1;
  for (let b = 0; b < N; b++) {
    if (vmax[b] < 0) { prev = -1; continue; }
    if (prev >= 0) {
      const bk = limBucket(vmax[b], lb[b]);
      sp += `<line x1="${xs(prev)}" y1="${ys(vmax[prev])}" x2="${xs(b)}" y2="${ys(vmax[b])}" stroke="${bk < 0 ? LIM_UNK : LIM_COL[bk]}"/>`;
    }
    prev = b;
  }
  let open = false;
  for (let b = 0; b < N; b++) {
    const l = lb[b];
    if (l > 0) { lp += `${open ? 'L' : 'M'}${xs(Math.max(0, b - 0.5))},${ys(l)}L${xs(Math.min(N - 1, b + 0.5))},${ys(l)}`; open = true; }
    else open = false;
  }
  return `<svg viewBox="0 0 300 ${H}" preserveAspectRatio="none" class="limchart">
    <path d="${lp}" fill="none" stroke="#fff" stroke-opacity=".75" stroke-width="1.4" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>
    <g stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke">${sp}</g></svg>
    <div class="chart-l"><span>— Tempo &nbsp;┅ Limit</span><span>max ${nf0.format(Math.max(...vmax))} km/h</span></div>`;
}
function clearLimMarkers() { for (const m of limMarkers) m.remove(); limMarkers = []; }
function limitMapData(tr, idx, L) {
  const { lat, lon, spd } = P, feats = [];
  let cur = null, col = null;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k], v = spd[i] >= 0 ? spd[i] * 3.6 : NaN;
    const bk = v >= 0 ? limBucket(v, L.lim[k]) : -1, c = bk < 0 ? LIM_UNK : LIM_COL[bk], p = [lon[i], lat[i]];
    if (c !== col) {
      if (cur) cur.geometry.coordinates.push(p);
      cur = { type: 'Feature', properties: { m: tr.mode, c }, geometry: { type: 'LineString', coordinates: [p] } };
      feats.push(cur); col = c;
    } else cur.geometry.coordinates.push(p);
  }
  return { type: 'FeatureCollection', features: feats.filter(f => f.geometry.coordinates.length > 1) };
}
function renderLimits(tr, idx, L) {
  const A = limitAnalysis(idx, L), box = $('tpLimit');
  if (!A.known) { box.innerHTML = `<div class="lim-head">Tempo vs. Limit</div><p class="hint">Keine Limits bekannt.</p>`; return; }
  const pct = j => 100 * A.buckets[j] / A.known, lbl = ['im Limit', '+10', '+20', 'mehr'];
  const obey = pct(0);
  const top = [];
  for (const e of A.events) {
    if (top.length >= 3) break;
    const nm = L.names[e.way] || '';
    if (top.some(o => o.lim === e.lim && (L.names[o.way] || '') === nm && Math.abs(o.t0 - e.t0) < 20 * 60000)) continue;
    top.push(e);
  }
  const sins = top.map(e => {
    const i = idx[e.k], nm = L.names[e.way] || 'Strasse ohne Namen', f = e.fine;
    const fine = fineLabel(f);
    return `<button class="sin" data-lk="${e.k}"><span class="sign">${e.lim}</span><span class="sin-m"><b>${nf0.format(e.v)} km/h</b> <em>+${nf0.format(e.max)}</em><small>${esc(nm)} · ${timeFmt.format(P.t[i])}${e.est ? ' · Limit geschätzt' : ''}</small></span><span class="fine">${fine}</span></button>`;
  }).join('');
  const groups = [...A.byCc].filter(([, g]) => g.amt > 0), one = A.byCc.size === 1 ? [...A.byCc.keys()][0] : null;
  const extras = [A.fs ? `<b>${A.fs}× Ausweis weg</b>` : '', A.anz ? `<b>${A.anz}× Anzeige</b>` : ''].filter(Boolean);
  let fineLine;
  if (groups.length || extras.length) {
    const amounts = groups.map(([cc, g]) => `${groups.length > 1 ? flag(cc) + ' ' : ''}<b>${money(g.cur, g.amt)}</b>`).join(' · ');
    fineLine = `<div class="fine-sum">Bussen${one ? ` ${flag(one)}` : ''}: ${[amounts, ...extras].filter(Boolean).join(' + ')}</div>`;
  } else if (A.noTab.size && A.events.length) fineLine = `<div class="fine-sum">Bussen: kein Tarif für ${[...A.noTab].map(flag).join(' ')}</div>`;
  else fineLine = `<div class="fine-sum">Keine Bussen</div>`;
  if (A.noTab.size && (groups.length || extras.length)) fineLine += `<p class="hint">Ohne Tarif: ${[...A.noTab].map(flag).join(' ')}</p>`;
  box.innerHTML = `<div class="lim-head">Tempo vs. Limit</div>
    <div class="lim-big" style="--lc:${LIM_COL[obey >= 80 ? 0 : obey >= 60 ? 1 : obey >= 40 ? 2 : 3]}"><b>${nf0.format(obey)} %</b><span>im Limit</span></div>
    <div class="lbar">${A.buckets.map((b, j) => `<i style="width:${pct(j)}%;background:${LIM_COL[j]}"></i>`).join('')}</div>
    <div class="lleg">${lbl.map((l, j) => `<span><i style="background:${LIM_COL[j]}"></i>${l} ${nf0.format(pct(j))} %</span>`).join('')}</div>
    ${limitChart(tr, idx, L)}
    ${sins ? `<div class="lim-sub">Schlimmste Stellen</div>${sins}` : ''}
    ${fineLine}
    <p class="hint">Limits: OpenStreetMap · Bussen ca.</p>`;
  if (!mapReady || selTrip !== tr) return;
  map.getSource('sel').setData(limitMapData(tr, idx, L));
  clearLimMarkers();
  for (const e of top) {
    const i = idx[e.k], el = document.createElement('div');
    el.className = 'sinmk';
    el.innerHTML = `<span class="sign">${e.lim}</span><span class="sinv">${nf0.format(e.v)}</span>`;
    el.addEventListener('click', ev => { ev.stopPropagation(); map.flyTo({ center: [P.lon[i], P.lat[i]], zoom: 16 }); });
    limMarkers.push(new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([P.lon[i], P.lat[i]]).addTo(map));
  }
}
async function showLimits(tr, idx, fetchIt) {
  const box = $('tpLimit');
  if (tr.mode === 2 || !tr.gps) { box.innerHTML = ''; return; }
  const hit = await idb.get(limKey(tr, idx));
  if (selTrip !== tr) return;
  if (hit && hit.v === LIM_V) return renderLimits(tr, idx, hit);
  if (!fetchIt) { box.innerHTML = `<button class="btn lim-go" id="limGo">Tempo vs. Limit</button>`; return; }
  box.innerHTML = `<div class="lim-head">Lade Limits …</div>`;
  try {
    const L = await tripLimits(tr, idx, (c, n) => { if (selTrip === tr) box.innerHTML = `<div class="lim-head">Lade Limits … ${c + 1}/${n}</div>`; });
    if (selTrip === tr) renderLimits(tr, idx, L);
  } catch (e) {
    if (selTrip === tr) box.innerHTML = `<p class="hint">${esc(e.message)}</p><button class="btn lim-go" id="limGo">Nochmal</button>`;
  }
}

// ───────────────────────── Jahresrückblick ─────────────────────────
let statsTab = 'overview', reviewYear = null;
function yearStats(y) {
  const a = new Date(y, 0, 1).getTime(), b = new Date(y + 1, 0, 1).getTime();
  const months = new Float64Array(12), days = new Map();
  const nt = WORLD.newT;
  for (let k = lowerBound(nt, nt.length, a); k < nt.length && nt[k] < b; k++) {
    const d = new Date(nt[k]); months[d.getMonth()] += WORLD.newL[k];
    const dk = dayOf(nt[k]); days.set(dk, (days.get(dk) || 0) + WORLD.newL[k]);
  }
  const trips = computeTrips().filter(tr => tr.start >= a && tr.start < b);
  let drive = 0, walk = 0, longest = null, top = 0, nDrive = 0, nWalk = 0;
  for (const tr of trips) {
    if (tr.mode === 2) { walk += tr.dist; nWalk++; } else { drive += tr.dist; nDrive++; if (!longest || tr.dist > longest.dist) longest = tr; top = Math.max(top, tr.top); }
  }
  let bestDay = null;
  for (const [d, m] of days) if (!bestDay || m > bestDay[1]) bestDay = [d, m];
  const ym = WORLD.years.get(y) || new Map();
  const countries = [...ym].sort((p, q) => q[1] - p[1]).map(([code, d]) => ({ code, d, name: WORLD.countries.find(c => (c.code || c.name) === code)?.name || code }));
  const firstTime = WORLD.countries.filter(c => c.first >= a && c.first < b);
  return { y, a, b, total: months.reduce((s, v) => s + v, 0), months, activeDays: [...days.values()].filter(m => m >= 500).length,
    bestDay, trips, drive, walk, nDrive, nWalk, longest, top, countries, firstTime };
}
function renderYear() {
  const years = [...new Set(WORLD.newT.length ? [new Date(WORLD.newT[0]).getFullYear(), new Date(WORLD.newT[WORLD.newT.length - 1]).getFullYear()] : [])];
  const all = []; if (years.length) for (let y = years[years.length - 1]; y >= years[0]; y--) all.push(y);
  if (!all.length) return '<div class="empty">Noch keine Daten.</div>';
  if (!reviewYear || !all.includes(reviewYear)) reviewYear = all[0];
  const Y = yearStats(reviewYear), mx = Math.max(1, ...Y.months);
  const MON = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
  let h = `<div class="chips">${all.map(y => `<button class="chip${y === reviewYear ? ' on' : ''}" data-year="${y}">${y}</button>`).join('')}</div>`;
  h += `<div class="hero"><div class="hero-num">${km(Y.total)}<small>km neu in ${Y.y}</small></div>
    <div class="hero-split"><div class="split"><b>${Y.countries.length}</b><span>${Y.countries.length === 1 ? 'Land' : 'Länder'}</span></div>
    <div class="split"><b>${Y.activeDays}</b><span>Tage unterwegs</span></div><div class="split"><b>${Y.trips.length}</b><span>Touren</span></div></div></div>`;
  h += '<h3>Pro Monat</h3><div class="weeks">';
  for (let m = 0; m < 12; m++) h += `<div class="week"><div class="wv">${Y.months[m] >= 1000 ? nf0.format(Y.months[m] / 1000) : ''}</div><div class="col" style="height:${80 * Y.months[m] / mx}%"></div><div class="wl">${MON[m]}</div></div>`;
  h += '</div><div class="tiles" style="margin-top:12px">';
  const tile = (v, unit, l, cls = '') => `<div class="tile ${cls}"><div class="v">${v}${unit ? `<small>${unit}</small>` : ''}</div><div class="l">${l}</div></div>`;
  h += tile(km(Y.drive), 'km', `${Y.nDrive} Fahrten`, 'drive');
  h += tile(km(Y.walk), 'km', `${Y.nWalk} Spaziergänge`, 'walk');
  if (Y.longest) h += tile(km(Y.longest.dist), 'km', `längste Fahrt · ${new Date(Y.longest.start).toLocaleDateString('de-CH')}`);
  if (Y.bestDay) h += tile(`+${km(Y.bestDay[1])}`, 'km', `bester Tag · ${new Date(Y.bestDay[0] * 864e5 + TZ + 43200e3).toLocaleDateString('de-CH')}`);
  if (Y.top) h += tile(nf0.format(Y.top * 3.6), 'km/h', 'Höchstgeschw.');
  h += tile(nf0.format(Y.firstTime.length), '', `${Y.firstTime.length === 1 ? 'neues Land' : 'neue Länder'}`);
  h += '</div>';
  if (Y.countries.length) {
    h += '<h3>Länder</h3><div class="flags">';
    for (const c of Y.countries) h += `<span class="flagchip${Y.firstTime.some(f => (f.code || f.name) === c.code) ? ' new' : ''}">${flag(c.code)} ${esc(c.name)} <small>${km(c.d)} km</small></span>`;
    h += '</div>';
  }
  h += `<div class="row" style="margin-top:14px"><button class="btn" id="yrShare" style="flex:1">Als Bild teilen</button></div>`;
  const sp = renderStoryPick();
  if (sp) h += `<h3>Story</h3>${sp}`;
  return h;
}
async function shareYear() {
  const Y = yearStats(reviewYear);
  const cv = document.createElement('canvas'); cv.width = 1080; cv.height = 1350;
  const g = cv.getContext('2d');
  g.fillStyle = '#111317'; g.fillRect(0, 0, 1080, 1350);
  // Karte des Jahres
  const segs = buildSegs().list.filter(s => s.t >= Y.a && s.t < Y.b);
  const box = [60, 250, 1020, 900];
  if (segs.length) {
    let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
    for (const s of segs) { x0 = Math.min(x0, s.b[0]); y0 = Math.min(y0, s.b[1]); x1 = Math.max(x1, s.b[2]); y1 = Math.max(y1, s.b[3]); }
    const k = Math.cos(((y0 + y1) / 2) * Math.PI / 180);
    const sc = Math.min((box[2] - box[0]) / Math.max(1e-4, (x1 - x0) * k), (box[3] - box[1]) / Math.max(1e-4, y1 - y0));
    const ox = (box[0] + box[2]) / 2 - (x0 + x1) / 2 * k * sc, oy = (box[1] + box[3]) / 2 + (y0 + y1) / 2 * sc;
    g.lineCap = 'round'; g.lineJoin = 'round';
    for (const [w, a] of [[3, 1]]) {
      for (const m of [1, 2]) {
        g.strokeStyle = m === 2 ? COL_WALK : COL_DRIVE; g.globalAlpha = a; g.lineWidth = w; g.beginPath();
        for (const s of segs) { if (s.m !== m) continue; s.c.forEach((p, i) => { const X = ox + p[0] * k * sc, Yy = oy - p[1] * sc; if (i) g.lineTo(X, Yy); else g.moveTo(X, Yy); }); }
        g.stroke();
      }
    }
    g.globalAlpha = 1;
  }
  g.fillStyle = '#e9eaec'; g.font = '700 60px -apple-system, Helvetica, Arial, sans-serif';
  g.fillText(`${Y.y}`, 60, 120);
  g.fillStyle = '#8f959f'; g.font = '500 34px -apple-system, Helvetica, Arial, sans-serif';
  g.fillText('Strassenjäger', 60, 170);
  g.fillStyle = '#e9eaec'; g.font = '700 110px -apple-system, Helvetica, Arial, sans-serif';
  g.fillText(`${km(Y.total)} km`, 60, 1050);
  g.fillStyle = '#8f959f'; g.font = '500 36px -apple-system, Helvetica, Arial, sans-serif';
  g.fillText('neu erkundet', 60, 1100);
  g.fillStyle = '#e9eaec'; g.font = '500 40px -apple-system, Helvetica, Arial, sans-serif';
  g.fillText(`${Y.countries.length} Länder · ${Y.activeDays} Tage · ${Y.trips.length} Touren`, 60, 1180);
  g.font = '48px -apple-system, Helvetica, Arial, sans-serif';
  g.fillText(Y.countries.slice(0, 16).map(c => flag(c.code)).join(' '), 60, 1260);
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  const file = new File([blob], `strassenjaeger-${Y.y}.png`, { type: 'image/png' });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: `Strassenjäger ${Y.y}` }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
}

// ───────────────────────── Statistik: Abzeichen & Orte ─────────────────────────
function renderBadges() {
  if (!CITIES) { loadCities().then(() => { if (statsTab === 'badges') renderStats(); }); }
  const st = badgeState(badgeStats());
  const got = st.reduce((s, x) => s + x.tier, 0), all = st.reduce((s, x) => s + x.max, 0);
  let h = `<div class="hero"><div class="hero-num">${got}<small>von ${all}</small></div><div class="xp"><div class="xp-fill" style="width:${100 * got / all}%"></div></div></div><div class="badges">`;
  for (const x of st.sort((p, q) => (q.tier > 0) - (p.tier > 0) || q.frac - p.frac)) {
    const done = x.tier >= x.max;
    h += `<div class="badge${x.tier ? ' got' : ''}${done ? ' done' : ''}"><div class="b-icon">${x.b.icon}</div><div class="b-main">
      <div class="b-name">${esc(x.b.name)}${x.max > 1 ? ` <span class="b-tier">${'★'.repeat(x.tier)}${'☆'.repeat(x.max - x.tier)}</span>` : ''}</div>
      <div class="b-desc">${done ? esc(x.b.desc) : `${fmtB(x.v, x.b)} / ${fmtB(x.next, x.b)} · ${esc(x.b.desc)}`}</div>
      ${done ? '' : `<div class="bar"><div class="bar-fill" style="width:${Math.min(100, 100 * x.frac)}%"></div></div>`}</div></div>`;
  }
  return h + '</div>';
}
function renderPlaces() {
  if (!CITIES || !COUNTRIES) { Promise.all([loadCities(), loadCountries()]).then(() => { if (statsTab === 'places') renderStats(); }); return '<div class="empty">Orte werden geladen …</div>'; }
  const cs = WORLD?.countries || [];
  const conts = continentsOf(cs), cv = cityVisits();
  let h = `<div class="tiles"><div class="tile"><div class="v">${cs.length}</div><div class="l">Länder</div></div>
    <div class="tile"><div class="v">${conts.size}<small>/ 7</small></div><div class="l">${[...conts].join(', ') || 'Kontinente'}</div></div>
    <div class="tile big"><div class="v">${cv.length}</div><div class="l">Städte</div></div></div>`;
  h += `<button class="btn" id="showCountriesMap" style="width:100%;margin-top:10px">Auf der Karte</button>`;
  h += '<h3>Länder</h3>';
  if (!cs.length) h += '<div class="empty">Noch nichts erkundet.</div>';
  const maxC = Math.max(1, cs[0]?.explored || 1);
  for (const c of cs) {
    h += `<div class="cls" data-country="${esc(c.code || c.name)}"><div class="cls-top"><span>${flag(c.code)} ${esc(c.name)}</span><span><b>${km(c.explored)} km</b></span></div>
      <div class="bar"><div class="bar-fill" style="width:${100 * c.explored / maxC}%"></div></div>
      <div class="cls-sub">seit ${new Date(c.first).toLocaleDateString('de-CH', { month: 'short', year: 'numeric' })} · ${c.trips.size} ${c.trips.size === 1 ? 'Tour' : 'Touren'}</div></div>`;
  }
  h += '<h3>Städte</h3>';
  if (!cv.length) h += '<div class="empty">Noch keine Stadt besucht.</div>';
  const pcts = placesPct || {};
  for (const v of cv.slice(0, 200)) {
    const p = pcts[v.c.id];
    h += `<div class="city" data-city="${v.c.id}"><span class="c-name">${flag(v.c.iso)} ${esc(v.c.name)}</span>
      <span class="c-km">${km(v.m)} km</span>
      ${p ? `<span class="c-pct">${nf1.format(p.pct)} %</span>` : `<button class="c-btn" data-citypct="${v.c.id}">%</button>`}</div>`;
  }
  return h;
}
let placesPct = null;
idbReady().then(async () => { placesPct = (await idb.get('cityPct')) || {}; });
function idbReady() { return new Promise(r => { const k = () => idb.db ? r() : setTimeout(k, 200); k(); }); }

function closePanels() {
  document.querySelectorAll('.sheet').forEach(s => s.classList.add('hidden'));
  closeExplore(); $('routeCard').classList.add('hidden'); $('layerCard').classList.add('hidden');
  if (selTrip) closeTrip();
}

// ───────────────────────── Einstellungen ─────────────────────────
function overlandUrl() {
  if (!cfg.url || !cfg.token) return '';
  return `${cfg.url.trim().replace(/\/+$/, '')}/api/overland?token=${encodeURIComponent((cfg.ingest || cfg.token).trim())}`;
}
function fillSettings() {
  $('cfgUrl').value = cfg.url; $('cfgToken').value = cfg.token; $('cfgIngest').value = cfg.ingest;
  $('overlandUrl').value = overlandUrl() || '';
  $('optGmApp').checked = cfg.gmApp; $('optMotorway').checked = cfg.motorway; $('optRegion').checked = cfg.region;
  renderBackupInfo();
  renderDataInfo();
  renderHidden();
}
function renderHidden() {
  $('hiddenList').innerHTML = HIDE.length ? HIDE.map(([a, b]) => `<div class="hid"><span>${new Date(a).toLocaleString('de-CH', { dateStyle: 'short', timeStyle: 'short' })} – ${timeFmt.format(b)}${dayOf(a) !== dayOf(b) ? ` (${new Date(b).toLocaleDateString('de-CH')})` : ''}</span><button class="btn" data-unhide="${a}">Wiederherstellen</button></div>`).join('')
    : '<p class="hint">Keine.</p>';
}
function renderDataInfo() {
  const last = P.n ? `, letzter ${new Date(P.t[P.n - 1]).toLocaleString('de-CH')}` : '';
  $('dataInfo').textContent = `${nf0.format(P.n)} Punkte${last}`;
}
function randomToken() {
  const a = new Uint8Array(24); crypto.getRandomValues(a);
  return Array.from(a, x => 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[x % 56]).join('');
}

function bindUi() {
  document.querySelectorAll('[data-panel]').forEach(b => b.addEventListener('click', () => {
    const id = b.dataset.panel;
    closePanels();
    if (tt.on) closeTimeTravel();
    if (id === 'stats') renderStats();
    if (id === 'settings') fillSettings();
    $(`panel-${id}`).classList.remove('hidden');
  }));
  document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('.sheet').classList.add('hidden')));
  $('exploreBtn').addEventListener('click', () => startExplore(false));
  $('exNext').addEventListener('click', () => startExplore(true));
  $('exClose').addEventListener('click', closeExplore);
  $('locateBtn').addEventListener('click', () => geo && geo.trigger());
  $('driveBtn').addEventListener('click', startDrive);
  bindRouteUi();
  $('drvStop').addEventListener('click', stopDrive);
  $('drvCenter').addEventListener('click', () => { drive.followPause = 0; if (drive.last) map.easeTo({ center: [drive.last.lon, drive.last.lat], zoom: 16 }); });
  $('statsTabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) { statsTab = b.dataset.tab; renderStats(); $('statsBody').scrollTop = 0; } });
  $('statsBody').addEventListener('click', async e => {
    if (e.target.closest('#showAll')) return showAllTrips();
    if (e.target.closest('#openTT')) return openTimeTravel();
    if (e.target.closest('#yrShare')) return shareYear();
    const sm = e.target.closest('[data-smode]'); if (sm) { storyPick = { mode: sm.dataset.smode, i: -1 }; return renderStats(); }
    if (e.target.closest('#stPrev')) { storyPick.i--; return renderStats(); }
    if (e.target.closest('#stNext')) { storyPick.i++; return renderStats(); }
    if (e.target.closest('#stGo')) return openStory(currentPick());
    if (e.target.closest('#stVid')) return openStory(currentPick(), true);
    if (e.target.closest('#showCountriesMap')) { closePanels(); setLayerMode('countries'); if (WORLD?.bounds) map.fitBounds(WORLD.bounds, { padding: 60, duration: 900 }); return; }
    const tb = e.target.closest('[data-tab]'); if (tb) { statsTab = tb.dataset.tab; renderStats(); $('statsBody').scrollTop = 0; return; }
    const yb = e.target.closest('[data-year]'); if (yb) { reviewYear = +yb.dataset.year; renderStats(); return; }
    const pb = e.target.closest('[data-citypct]');
    if (pb) {
      const c = CITIES.list[+pb.dataset.citypct]; pb.textContent = '…'; pb.disabled = true;
      const v = await cityPct(c);
      placesPct = (await idb.get('cityPct')) || {};
      if (v) { pb.outerHTML = `<span class="c-pct">${nf1.format(v.pct)} %</span>`; toast(`${c.name}: ${nf1.format(v.pct)} %`, 5000); }
      else pb.textContent = 'nochmal';
      return;
    }
    const cb = e.target.closest('[data-city]');
    if (cb) { const c = CITIES.list[+cb.dataset.city]; closePanels(); setLayerMode('countries'); map.flyTo({ center: [c.lon, c.lat], zoom: 12, duration: 1200 }); return; }
    const co = e.target.closest('[data-country]');
    if (co) { const c = COUNTRIES.find(x => (x.c || x.n) === co.dataset.country); if (c) { closePanels(); setLayerMode('countries'); map.fitBounds([[c.b[0], c.b[1]], [c.b[2], c.b[3]]], { padding: 50, duration: 1200 }); } return; }
    const ob = e.target.closest('[data-open]'); if (ob) return openTrip(ob.dataset.open);
    const b = e.target.closest('[data-trip]'); if (b) toggleVehicle(b.dataset.trip, b.dataset.end);
  });
  // Karten-Ebenen
  $('layerBtn').addEventListener('click', () => { const c = $('layerCard'); const show = c.classList.contains('hidden'); closePanels(); c.classList.toggle('hidden', !show); });
  $('layerCard').addEventListener('click', e => {
    const b = e.target.closest('[data-layer]'); if (b) { setLayerMode(b.dataset.layer); return; }
    if (e.target.closest('#lyTT')) { $('layerCard').classList.add('hidden'); openTimeTravel(); }
    if (e.target.closest('#lyClose')) $('layerCard').classList.add('hidden');
  });
  // Zeitreise
  $('ttPlay').addEventListener('click', () => { if (tt.T >= tt.b) ttSet(tt.a); ttPlay(!tt.play); });
  $('ttRange').addEventListener('input', e => { ttPlay(false); const head = ttSet(tt.a + (tt.b - tt.a) * e.target.value / 1000); map.easeTo({ center: head, duration: 200 }); });
  $('ttSpeed').addEventListener('click', () => { tt.speed = tt.speed >= 16 ? 1 : tt.speed * 4; $('ttSpeed').textContent = `${tt.speed}×`; });
  $('ttFollow').addEventListener('click', () => { tt.follow = !tt.follow; $('ttFollow').classList.toggle('on', tt.follow); });
  $('ttClose').addEventListener('click', closeTimeTravel);
  // Tour-Details
  $('tpClose').addEventListener('click', closeTrip);
  $('tpLimit').addEventListener('click', e => {
    if (!selTrip) return;
    if (e.target.closest('#limGo')) return showLimits(selTrip, tripPoints(selTrip), true);
    const s = e.target.closest('[data-lk]');
    if (s) { const i = tripPoints(selTrip)[+s.dataset.lk]; if (i != null) map.flyTo({ center: [P.lon[i], P.lat[i]], zoom: 16 }); }
  });
  $('tpVeh').addEventListener('click', async () => { if (!selTrip) return; await toggleVehicle(selTrip.start, selTrip.end); openTrip(selTrip.start); });
  $('tpPlay').addEventListener('click', () => { if (!selTrip) return; const tr = selTrip; closeTrip(); openStory({ mode: 'trip', a: tr.start - 1000, b: tr.end + 1000 }); });
  $('story').addEventListener('click', e => {
    if (e.target.closest('#stClose')) return closeStory();
    if (e.target.closest('#stSpeed')) { story.speed = story.speed === 1 ? 2 : story.speed === 2 ? 4 : 1; return updateStoryUi(); }
    if (e.target.closest('#stSat')) { cfg.storySat = cfg.storySat === false; saveCfg(); map.setLayoutProperty('sat', 'visibility', cfg.storySat ? 'visible' : 'none'); $('stSat').classList.toggle('on', cfg.storySat); return; }
    if (e.target.closest('#stRec')) { const p = story.S.p; closeStory(); return openStory(p, true); }
    if (e.target.closest('#stShare')) return shareStoryFile();
    if (story.prog >= 1 && !story.playing) { story.prog = 0; story.hold = 0; story.cam = null; storyCam(0, true); }
    if (story.rec) return;
    story.playing = !story.playing; story.last = performance.now(); updateStoryUi();
  });
  $('tpSynth').addEventListener('click', () => { if (selTrip && confirm('Rekonstruierte (ergänzte) Teile dieser Tour entfernen? Echte GPS-Punkte bleiben.')) removeSynth(selTrip); });
  $('tpHide').addEventListener('click', async () => {
    if (!selTrip || !confirm('Diese Tour ausblenden? Sie zählt dann nirgends mehr. (Rückgängig unter ⚙ Optionen → Ausgeblendet)')) return;
    const tr = selTrip; closeTrip(); await hideRange(tr.start, tr.end); toast('Tour ausgeblendet', 3000);
  });
  $('hiddenList').addEventListener('click', e => { const b = e.target.closest('[data-unhide]'); if (b) unhideRange(+b.dataset.unhide).then(renderHidden); });

  $('genToken').addEventListener('click', () => { $('cfgToken').value = randomToken(); });
  $('genIngest').addEventListener('click', () => { $('cfgIngest').value = randomToken(); });
  $('saveCfg').addEventListener('click', async () => {
    cfg.url = $('cfgUrl').value.trim(); cfg.token = $('cfgToken').value.trim(); cfg.ingest = $('cfgIngest').value.trim(); saveCfg();
    $('overlandUrl').value = overlandUrl();
    $('cfgStatus').textContent = 'Teste Verbindung …';
    try {
      const r = await api('/api/ping');
      const ing = cfg.ingest && !r.ingest ? ' <span class="err">INGEST_TOKEN fehlt im Worker.</span>' : '';
      $('cfgStatus').innerHTML = `<span class="ok">Verbunden (${nf0.format(r.count)} Punkte)</span>${ing}`;
      sync(true);
    } catch (e) { $('cfgStatus').innerHTML = `<span class="err">${esc(e.message)}</span>`; }
  });
  $('syncNow').addEventListener('click', () => sync(true));
  $('copyOverland').addEventListener('click', async () => {
    const u = overlandUrl(); if (!u) return;
    try { await navigator.clipboard.writeText(u); toast('Kopiert'); } catch { $('overlandUrl').select(); }
  });
  $('optGmApp').addEventListener('change', e => { cfg.gmApp = e.target.checked; saveCfg(); });
  $('optMotorway').addEventListener('change', e => { cfg.motorway = e.target.checked; saveCfg(); });
  $('optRegion').addEventListener('change', e => { cfg.region = e.target.checked; saveCfg(); renderHud(); });
  $('backupSave').addEventListener('click', saveBackup);
  $('backupLoad').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await loadBackup(f); });
  $('photoInput').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await importPhotos(f); });
  $('gpxInput').addEventListener('change', async e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) await importGpx(f); });
  $('recompute').addEventListener('click', async () => {
    setLoading('Berechne neu …'); await tick();
    P = buildPoints(batches); MODE = classifyModes(); CF = ZHC.CF = new Float64Array(R.C); CM = ZHC.CM = new Uint8Array(R.C); processFrom(-Infinity); await saveCoverage(); REGION = null;
    renderDriven(); renderTracks(); renderHud(); setLoading(null); toast('Neu berechnet');
  });
  $('wipe').addEventListener('click', async () => {
    if (!confirm('Alle lokal gespeicherten GPS-Punkte löschen? (Daten auf dem Server bleiben erhalten und werden beim nächsten Sync neu geladen.)')) return;
    await idb.clear(); location.reload();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && drive.on) requestWake();
    if (document.visibilityState === 'visible' && Date.now() - lastSync > 60e3) sync(false);
  });
}

// ───────────────────────── Start ─────────────────────────
async function main() {
  bindUi();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  await idb.open();
  const mapP = initMap();

  setLoading('Strassennetz wird geladen …');
  try {
    const r = await fetch(ROADS_URL, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    ROADS = await r.json();
  } catch (e) {
    setLoading(`Strassendaten konnten nicht geladen werden (${e.message}). Bitte später erneut öffnen.`);
    return;
  }
  setLoading('Strassennetz wird aufbereitet …'); await tick();
  R = buildRoads(ROADS);
  ROADS = null;
  ZHC = makeCtx(R, LON0, LAT0, KX, 'zh');
  CUR = ZHC;

  setLoading('Fahrten werden geladen …'); await tick();
  tags = (await idb.get('tags')) || {};
  buildHide();
  batches = await idb.allBatches();
  P = buildPoints(batches);
  MODE = classifyModes();

  const cov = await idb.get('coverage');
  if (cov && cov.version === R.version && cov.alg === ALG && cov.n === P.n && cov.cf && cov.cf.byteLength === R.C * 8 && cov.cm?.byteLength === R.C) {
    CF = ZHC.CF = new Float64Array(cov.cf);
    CM = ZHC.CM = new Uint8Array(cov.cm);
  } else {
    setLoading('Erkundete Strassen werden berechnet …'); await tick();
    CF = ZHC.CF = new Float64Array(R.C);
    CM = ZHC.CM = new Uint8Array(R.C);
    processFrom(-Infinity);
    await saveCoverage();
  }

  await mapP;
  renderNetwork(); renderDriven(); renderTracks(); renderHud();
  loadCountries().then(() => { WB = null; renderTracks(); renderHud(); if (!$('panel-stats').classList.contains('hidden')) renderStats(); });
  setLoading(null);
  if (cfg.layer && cfg.layer !== 'normal') setLayerMode(cfg.layer);
  if (!cfg.url) toast('Empfänger unter Optionen einrichten', 5000);
  const lost = await idb.get('liveBuf');
  if (lost?.t?.length) {
    await idb.set('liveBuf', null);
    const key = await idb.addBatch(lost);
    await ingest(lost);
    queueUpload(key, lost);
    toast(`Abgebrochene Live-Tour wiederhergestellt (${nf0.format(lost.t.length)} Punkte)`, 5000);
  }
  sync(false);
  setTimeout(fillGaps, 3000);
  setTimeout(async () => {
    const last = await idb.get('lastBackup');
    if (P.n > 1000 && (!last || Date.now() - last > 30 * 864e5)) toast('Mal wieder ein Backup machen (Optionen)', 5000);
  }, 8000);
  setInterval(() => { if (document.visibilityState === 'visible') { renderHud(); if (Date.now() - lastSync > 5 * 60e3) sync(false); } }, 60e3);
}

// Für Tests
window.__erkunder = { get R() { return R; }, get CF() { return CF; }, get P() { return P; }, computeTrips, coverageStats, findTarget, importGpx, drive, onDrivePos, planRoute, computeWorld, worldStats, classifyModes, get MODE() { return MODE; }, get CM() { return CM; }, parsePhotos, photoLegs, routeToPoints, importPhotos, get WORLD() { return WORLD; }, findGaps, fillGaps, get route() { return route; }, get G() { return G; },
  get ZHC() { return ZHC; }, get CUR() { return CUR; }, get REGION() { return REGION; }, getRegion, withArea, startExplore, badgeStats, badgeState, cityVisits, loadCities,
  buildSegs, openTimeTravel, closeTimeTravel, openTrip, setLayerMode, yearStats, hideRange, unhideRange, get HIDE() { return HIDE; }, buildPoints, get tags() { return tags; },
  migrateUploads, flushUploads, get statsTab() { return statsTab; }, set statsTab(v) { statsTab = v; }, renderStats, level, get WB() { return WB; }, idb, rebuildAll, get batches() { return batches; }, set batches(v) { batches = v; }, ingest, set P(v) { P = v; }, set MODE(v) { MODE = v; }, renderTracks, processRegion, get map() { return map; }, parseLim, wayLimit, fineFor, renderLimits, tripLimits, limitAnalysis, tripPoints, get selTrip() { return selTrip; } };

main();
})();
