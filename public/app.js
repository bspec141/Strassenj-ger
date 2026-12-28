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

// Lokale Projektion (Meter), genau genug für den Kanton Zürich
const LON0 = 8.65, LAT0 = 47.40, KX = 75489, KY = 111180;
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

const COL_DRIVE = '#00e5ff', COL_WALK = '#b6ff3b';

// ───────────────────────── Zustand ─────────────────────────
let cfg = loadCfg();
let ROADS = null;        // Rohdaten
let R = null;            // Index (Strassen, Stücke, Segmente, Raster)
let CF = null;           // Float64Array: Zeitpunkt der ersten Befahrung je Stück (0 = nie)
let batches = [];        // gespeicherte Punkt-Pakete
let P = emptyPoints();   // sortierte, deduplizierte Punkte
let tags = {};           // Fahrt-Start → 'car' | 'moto'
let MODE = new Uint8Array(0); // je Punkt: 0 = ignorieren, 1 = Fahrzeug, 2 = zu Fuss
let CM = null;           // Uint8Array: je Stück Bits 1 = gefahren, 2 = gelaufen
let WORLD = null;        // Welt-Erkundung (Zellen, Länder, Spuren)
let map = null, geo = null, mapReady = false;
let lastSync = 0;
let explore = { excludeWays: new Set(), excludeNames: new Set(), origin: null };

const $ = id => document.getElementById(id);

// ───────────────────────── Hilfsfunktionen ─────────────────────────
function loadCfg() {
  const d = { url: '', token: '', gmApp: true, motorway: false, network: true, region: false };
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
  allBatches() { return this.run('batches', 'readonly', s => s.getAll()).then(r => r || []); },
  async clear() { await this.run('batches', 'readwrite', s => s.clear()); await this.run('kv', 'readwrite', s => s.clear()); },
};

// ───────────────────────── GPS-Punkte ─────────────────────────
function emptyPoints() { return { n: 0, t: new Float64Array(0), lat: new Float64Array(0), lon: new Float64Array(0), acc: new Float32Array(0), spd: new Float32Array(0) }; }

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
  const idx = new Uint32Array(total);
  for (let i = 0; i < total; i++) idx[i] = i;
  idx.sort((a, b) => T[a] - T[b]);
  const out = { n: 0, t: new Float64Array(total), lat: new Float64Array(total), lon: new Float64Array(total),
    acc: new Float32Array(total), spd: new Float32Array(total) };
  let last = -Infinity;
  for (let j = 0; j < total; j++) {
    const i = idx[j];
    if (T[i] === last || !Number.isFinite(T[i])) continue;
    last = T[i];
    const n = out.n++;
    out.t[n] = T[i]; out.lat[n] = LA[i]; out.lon[n] = LO[i]; out.acc[n] = AC[i]; out.spd[n] = SP[i];
  }
  return out;
}

// Erkennt für jeden Punkt, ob du zu Fuss oder im Fahrzeug unterwegs warst
function classifyModes() {
  const { t, lat, lon, acc, n } = P;
  const mode = new Uint8Array(n);
  const V = [];
  for (let i = 0; i < n; i++) if (!(acc[i] > MAX_ACC)) V.push(i);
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

// Level nach erkundeten km (Level L ab 2·(L-1)² km)
const RANKS = [[1, 'Frischling'], [4, 'Pendler'], [8, 'Pfadfinder'], [14, 'Entdecker'], [22, 'Kartograf'],
  [32, 'Weltenbummler'], [45, 'Legende'], [60, 'Endboss']];
function level(m) {
  const k = m / 1000, L = Math.floor(Math.sqrt(k / 2)) + 1;
  const lo = 2 * (L - 1) ** 2, hi = 2 * L ** 2;
  let rank = RANKS[0][1];
  for (const [l, r] of RANKS) if (L >= l) rank = r;
  return { L, frac: (k - lo) / (hi - lo), rank, next: hi - k };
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
    layout: { 'line-cap': 'round' }, paint: { 'line-color': '#ff3df2', 'line-width': w(3, 5, 9, 16), 'line-opacity': 0.85, 'line-dasharray': [1.5, 1] } });
  map.addLayer({ id: 'target-pt', type: 'circle', source: 'target', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 9, 'circle-color': '#ff3df2', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } });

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
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ff3df2', 'line-width': w(2, 3.5, 6, 11) } });
  map.addLayer({ id: 'route-stops', type: 'circle', source: 'route', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 6, 'circle-color': '#fff', 'circle-stroke-color': '#ff3df2', 'circle-stroke-width': 3 } });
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
  if (!mapReady) return;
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
  const s = nearestSeg(px(lng), py(lat), 0, 0, 35, true);
  let html;
  let dest = [lat, lng];
  if (s >= 0) {
    const c = R.segChunk[s], w = R.chunkWay[c];
    const name = R.names[R.wayName[w]] || CLASS_LABEL[R.wayClass[w]];
    const f = CF[c];
    const how = CM[c] & 1 ? (CM[c] & 2 ? '🚗🚶' : '🚗') : '🚶';
    const status = f ? `<span class="ok">${how} Erkundet am ${new Date(f).toLocaleDateString('de-CH')}</span>` : '<span style="color:#ffb300">Noch nicht erkundet</span>';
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

// Welt: einmalig besuchte Zellen (= erkundete km), Länder, Spuren für die Karte
function computeWorld() {
  const { t, lat, lon, n } = P;
  const lines = [], countries = new Map(), cells = { seen: new Set(), cur: -1 }, newT = [], newL = [], byMode = [0, 0, 0];
  let total = 0;
  let line = null, lastAdded = null, prev = -1, trip = 0, prevMode = 0, cHint = null, cAcc = 1e9, curC = null, ce = null;
  let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
  const endLine = () => { if (line && line.c.length > 1) lines.push(line); line = null; lastAdded = null; };
  for (let i = 0; i < n; i++) {
    const m = MODE[i];
    if (!m) continue;
    if (prev >= 0) {
      const dt = t[i] - t[prev], p = PRM[m];
      if (dt > TRIP_GAP || m !== prevMode) trip++;
      const d = haversine(lat[prev], lon[prev], lat[i], lon[i]);
      const v = d / (dt / 1000);
      const moving = dt > 0 && dt <= Math.max(p.gapT, 5 * 60e3) && d <= Math.max(p.gapD, 5000) && v >= p.minV && v <= p.maxV;
      if (moving) {
        if (lon[i] < x0) x0 = lon[i]; if (lon[i] > x1) x1 = lon[i]; if (lat[i] < y0) y0 = lat[i]; if (lat[i] > y1) y1 = lat[i];
        cAcc += d;
        if (cAcc >= 500 || !curC) {
          curC = countryAt(lon[i], lat[i], cHint) || curC; cHint = curC; cAcc = 0;
          ce = null;
          if (curC) {
            ce = countries.get(curC.c || curC.n);
            if (!ce) countries.set(curC.c || curC.n, ce = { name: curC.n, code: curC.c, dist: 0, explored: 0, walk: 0, drive: 0, trips: new Set() });
          }
        }
        if (ce) { ce.dist += d; ce[m === 2 ? 'walk' : 'drive'] += d; ce.trips.add(trip); }
        walkCells(cells, t[prev], lat[prev], lon[prev], t[i], lat[i], lon[i], d, (ts, L) => { newT.push(ts); newL.push(L); byMode[m] += L; total += L; if (ce) ce.explored += L; });
        // Spur zeichnen: Spaziergänge überall, Fahrten ausserhalb des Strassennetzes
        const show = m === 2 || !(R && inRoadArea(lon[prev], lat[prev]) && inRoadArea(lon[i], lat[i]));
        if (show) {
          if (line && line.m !== m) endLine();
          if (!line) { line = { m, c: [[lon[prev], lat[prev]]] }; lastAdded = prev; }
          if (haversine(lat[lastAdded], lon[lastAdded], lat[i], lon[i]) >= (m === 2 ? 10 : 25)) { line.c.push([lon[i], lat[i]]); lastAdded = i; }
        } else endLine();
      } else { cells.cur = -1; if (!(dt > 0 && dt <= 5 * 60e3 && d <= 5000)) { endLine(); curC = null; ce = null; } }
    }
    prev = i; prevMode = m;
  }
  endLine();
  // newT ist zeitlich sortiert (Punkte sind sortiert) → Binärsuche möglich
  return { lines, cells, newT, newL, byMode, total,
    countries: [...countries.values()].sort((a, b) => b.explored - a.explored || b.dist - a.dist),
    bounds: x1 >= x0 ? [[x0, y0], [x1, y1]] : null };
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
  if (!R) return;
  if (!next) {
    explore = { excludeWays: new Set(), excludeNames: new Set(), origin: null };
    toast('Suche unerkundete Strasse …', 2000);
    const pos = await getPosition();
    explore.origin = pos || [map.getCenter().lng, map.getCenter().lat];
    if (!pos) toast('Kein Standort – verwende Kartenmitte', 2500);
  }
  if (!inRoadArea(explore.origin[0], explore.origin[1], 5000)) { toast('Erkunden geht vorerst nur in Zürich + Umgebung', 4000); return; }
  const t = findTarget(explore.origin[0], explore.origin[1]);
  if (!t) { toast('Keine unerkundete Strasse gefunden 🎉'); return; }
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
  if (sNode < 0 || bd > 2000 ** 2) return { error: 'Routenplanung geht vorerst nur in Zürich + Umgebung.' };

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
  try { r = await planRoute(start, { ...routeUi, back: $('rtBack').checked }); }
  finally { setLoading(null); }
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
  toast('Bildschirm bleibt evtl. nicht an – ggf. automatische Sperre ausschalten', 5000);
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
      matchPair(from.t, from.lat, from.lon, t, lat, lon, PRM[m], (ci, ts) => {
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
      if (name && now - drive.lastNameT > 5000) { drive.lastNameT = now; toast(`✦ Neu: ${name}`, 2500); }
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
    await idb.addBatch(drive.buf);
    batches.push(drive.buf);
    P = buildPoints(batches);
    MODE = classifyModes();
    const buf = drive.buf;
    if (cfg.url && cfg.token) uploadBatch(buf).catch(() => toast('Live-Tour nur lokal gespeichert (Upload fehlgeschlagen)'));
  }
  await idb.set('liveBuf', null);
  await saveCoverage();
  drive.buf = null; renderLive();
  renderDriven(); renderTracks(); renderHud(); renderDataInfo();
  toast(`Live beendet · +${km(drive.newLen)} km neu erkundet`, 4000);
  if (route) showRouteResult();
}

// ───────────────────────── HUD & Statistik ─────────────────────────
function renderHud() {
  const st = coverageStats(), ws = worldStats(), lv = level(ws.total);
  $('hudKm').textContent = km(ws.total);
  $('hudLvl').textContent = `LVL ${lv.L}`;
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
  const st = coverageStats(), ws = worldStats(), lv = level(ws.total);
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
    <div class="hero-top"><span class="lvl">LVL ${lv.L}</span><span class="rank">${lv.rank}</span><span class="hero-next">noch ${km(Math.max(0, lv.next) * 1000)} km bis LVL ${lv.L + 1}</span></div>
    <div class="hero-num">${km(ws.total)}<small>km erkundet</small></div>
    <div class="xp"><div class="xp-fill" style="width:${Math.min(100, 100 * lv.frac)}%"></div></div>
    <div class="hero-split">
      <div class="split drive"><b>🚗 ${km(ws.drive)} km</b><span>gefahren</span></div>
      <div class="split walk"><b>🚶 ${km(ws.walk)} km</b><span>zu Fuss</span></div>
      <div class="split"><b>🌍 ${nf0.format(ws.countries)}</b><span>${ws.countries === 1 ? 'Land' : 'Länder'}</span></div>
    </div>
  </div>`;
  h += '<div class="tiles">';
  h += tile(`+${km(ws.week)}`, 'km', 'neu erkundet (7 Tage)');
  h += tile(`+${km(ws.month)}`, 'km', 'neu erkundet (30 Tage)');
  if (cfg.region) h += tile(`${pct(st.driven, R.totalLen)}`, '%', `Kanton Zürich · ${km(st.driven)} von ${km(R.totalLen)} km Strassen${st.walked >= 100 ? ` (${km(st.walked)} km nur zu Fuss)` : ''}`, 'big');
  if (cfg.region && R.outerLen > 0) h += tile(`${pct(st.drivenOuter, R.outerLen)}`, '%', `Umgebung (10 km um ZH) · ${km(st.drivenOuter)} von ${km(R.outerLen)} km`, 'big outer');
  h += tile(km(dist), 'km', `gefahren · ${nf0.format(nDrive)} ${nDrive === 1 ? 'Fahrt' : 'Fahrten'}`, 'drive');
  h += tile(km(walkDist), 'km', `gelaufen · ${nf0.format(nWalk)} ${nWalk === 1 ? 'Spaziergang' : 'Spaziergänge'}`, 'walk');
  h += tile(dur(moving), '', 'Fahrzeit', 'drive');
  h += tile(dur(walkTime), '', 'Gehzeit', 'walk');
  h += tile(km(longest), 'km', 'längste Fahrt');
  h += tile(nf0.format(top * 3.6), 'km/h', 'Höchstgeschw. (GPS)');
  h += tile(`🚗 ${km(car)}`, 'km', 'Auto');
  h += tile(`🏍️ ${km(moto)}`, 'km', 'Motorrad');
  h += '</div>';

  h += '<h3>Länder</h3>';
  if (!COUNTRIES) { h += '<div class="empty">Länder werden geladen …</div>'; loadCountries().then(() => { renderTracks(); renderHud(); renderStats(); }); }
  else if (!WORLD?.countries.length) h += '<div class="empty">Noch nichts erkundet.</div>';
  else {
    const maxC = Math.max(1, WORLD.countries[0].explored);
    for (const c of WORLD.countries) {
      h += `<div class="cls"><div class="cls-top"><span>${flag(c.code)} ${esc(c.name)}</span><span><b>${km(c.explored)} km</b> erkundet</span></div>
        <div class="bar"><div class="bar-fill" style="width:${100 * c.explored / maxC}%"></div></div>
        <div class="cls-sub">${[c.drive >= 50 && `🚗 ${km(c.drive)} km`, c.walk >= 50 && `🚶 ${km(c.walk)} km`].filter(Boolean).join(' · ')} unterwegs · ${c.trips.size} ${c.trips.size === 1 ? 'Tour' : 'Touren'}</div></div>`;
    }
  }
  h += '<button class="btn" id="showAll" style="width:100%;margin-top:10px">🗺️ Alles auf der Karte zeigen</button>';

  h += '<h3>Neu erkundet pro Woche (km)</h3><div class="weeks">';
  const maxW = Math.max(1, ...ws.weeks);
  for (let i = 0; i < 12; i++) {
    const d = new Date(ws.w0 + i * 7 * 864e5);
    h += `<div class="week"><div class="wv">${ws.weeks[i] >= 50 ? nf0.format(ws.weeks[i] / 1000) : ''}</div>
      <div class="col" style="height:${80 * ws.weeks[i] / maxW}%"></div><div class="wl">${d.getDate()}.${d.getMonth() + 1}.</div></div>`;
  }
  h += '</div>';

  if (cfg.region) h += '<h3>Nach Strassentyp (Kanton Zürich)</h3>';
  if (cfg.region) for (const [label, cls] of GROUPS) {
    let tot = 0, drv = 0;
    for (const c of cls) { tot += R.classLen[c]; drv += st.classDriven[c]; }
    h += `<div class="cls"><div class="cls-top"><span>${label}</span><span>${pct(drv, tot)} % · ${km(drv)}/${km(tot)} km</span></div>
      <div class="bar"><div class="bar-fill" style="width:${tot ? 100 * drv / tot : 0}%"></div></div></div>`;
  }

  h += '<h3>Touren</h3>';
  if (!trips.length) h += '<div class="empty">Noch keine Touren. Richte Overland ein oder importiere GPX-Dateien.</div>';
  for (const tr of trips.slice().reverse().slice(0, 150)) {
    const walk = tr.mode === 2, moto = !walk && tagFor(tr) === 'moto';
    const icon = walk ? '🚶' : moto ? '🏍️' : '🚗';
    const meta = walk
      ? `${km(tr.dist)} km · ${dur(tr.moving)} · ${tr.moving ? nf1.format(tr.dist / tr.moving * 3600) : '–'} km/h`
      : `${km(tr.dist)} km · ${dur(tr.moving)} · ${tr.gps ? `max ${nf0.format(tr.top * 3.6)}` : `Ø ${tr.moving ? nf0.format(tr.dist / tr.moving * 3600) : '–'}`} km/h`;
    h += `<div class="trip ${walk ? 'walk' : 'drive'}">${walk ? `<span class="veh">${icon}</span>` : `<button class="veh" data-trip="${tr.start}" data-end="${tr.end}" title="Fahrzeug wechseln">${icon}</button>`}
      <div class="trip-main"><div class="trip-date">${dateFmt.format(tr.start)}</div>
      <div class="trip-meta">${timeFmt.format(tr.start)}–${timeFmt.format(tr.end)} · ${meta}</div></div>
      <div class="trip-new">${tr.newLen >= 10 ? `+${km(tr.newLen)} km` : '–'}</div></div>`;
  }
  $('statsBody').innerHTML = h;
}

async function toggleVehicle(start, end) {
  const tr = { start: +start, end: +end || +start };
  const v = tagFor(tr) === 'moto' ? null : 'moto';
  const old = tagKeys(tr).filter(k => +k !== tr.start);
  for (const k of old) delete tags[k];
  if (v) tags[tr.start] = v; else delete tags[tr.start];
  await idb.set('tags', tags);
  renderStats();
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
  try {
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
      tags = r.tags || {};
      await idb.set('tags', tags);
    } catch {}
    lastSync = Date.now();
    if (got.length) {
      const b = { t: [], lat: [], lon: [], acc: [], spd: [] };
      for (const p of got) { b.t.push(p[1]); b.lat.push(p[2]); b.lon.push(p[3]); b.acc.push(p[4]); b.spd.push(p[5]); }
      await idb.addBatch(b);
      await idb.set('lastId', after);
      if (gotChunks) await idb.set('lastChunk', afterChunk);
      await ingest(b);
    } else if (manual) toast('Keine neuen Punkte');
    renderHud();
  } catch (e) {
    if (manual) toast(`Sync fehlgeschlagen: ${e.message}`);
    $('cfgStatus').innerHTML = `<span class="err">Sync fehlgeschlagen: ${esc(e.message)}</span>`;
  } finally { syncing = false; }
  setTimeout(fillGaps, 500);
}

async function ingest(b) {
  batches.push(b);
  P = buildPoints(batches);
  MODE = classifyModes();
  let minT = Infinity;
  for (const t of b.t) if (t < minT) minT = t;
  const newly = processFrom(minT - 60e3);
  await saveCoverage();
  const before = WORLD ? WORLD.total : 0;
  renderDriven(); renderTracks(); renderHud();
  if (!$('panel-stats').classList.contains('hidden')) renderStats();
  renderDataInfo();
  const gained = WORLD.total - before;
  if (gained >= 50) toast(`✦ +${km(gained)} km neu erkundet!`, 5000);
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
    await idb.addBatch(b);
    await ingest(b);
    if (cfg.url && cfg.token) uploadBatch(b).catch(() => toast('GPX nur lokal gespeichert (Upload fehlgeschlagen)'));
  }
  if (total) toast(`${nf0.format(total)} Punkte importiert`);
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
  $('backupInfo').textContent = last ? `Letztes Backup: ${new Date(last).toLocaleString('de-CH')} (${ago(last)})` : 'Noch kein Backup gespeichert.';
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
    toast(`💾 Backup gespeichert · ${nf0.format(P.n)} Punkte · ${nf1.format(blob.size / 1e6)} MB`, 5000);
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
      if (dt >= GAP.minDt && dt <= GAP.maxDt && !done.has(t[prev])) {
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
      if (todo.length > 3) toast(`🧩 Lücken in der Aufzeichnung füllen … ${k + 1}/${todo.length}`, 1500);
      const rt = await routeGap(todo[k]);
      if (rt.why === 'error') continue;  // Netzfehler → später nochmal versuchen
      done.add(todo[k].t0);
      if (rt.why) continue;
      gapPoints(todo[k], rt, b); ok++; dist += rt.dist;
    }
    await idb.set('gapsDone', [...done]);
    if (!b.t.length) return;
    await idb.addBatch(b);
    await ingest(b);
    if (cfg.url && cfg.token) uploadBatch(b).catch(() => {});
    toast(`🧩 ${ok} ${ok === 1 ? 'Lücke' : 'Lücken'} gefüllt · ${km(dist)} km ergänzt`, 5000);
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
  await idb.addBatch(b);
  await ingest(b);
  if (cfg.url && cfg.token) uploadBatch(b).catch(() => toast('Nur lokal gespeichert (Upload fehlgeschlagen)'));
  const skip = skipped.walk + skipped.gap + skipped.far + why.noroute + why.detour + why.slow + why.error;
  const msg = `${photos.length} Fotos · ${stays} Orte → ${ok} Fahrten (${km(dist)} km) rekonstruiert, ${skip} übersprungen`;
  $('photoInfo').textContent = `${msg}. Übersprungen: ${skipped.walk} zu kurz, ${skipped.gap} zu lange Pause, ${skipped.far + why.detour} zu weit/Umweg, ${why.slow} zu schnell für Auto (Flug/Zug), ${why.noroute + why.error} ohne Route.`;
  toast(`${ok} Fahrten aus Fotos rekonstruiert`, 5000);
}

// ───────────────────────── Einstellungen ─────────────────────────
function overlandUrl() {
  if (!cfg.url || !cfg.token) return '';
  return `${cfg.url.trim().replace(/\/+$/, '')}/api/overland?token=${encodeURIComponent(cfg.token.trim())}`;
}
function fillSettings() {
  $('cfgUrl').value = cfg.url; $('cfgToken').value = cfg.token;
  $('overlandUrl').value = overlandUrl() || '(zuerst Worker-URL und Token speichern)';
  $('optGmApp').checked = cfg.gmApp; $('optMotorway').checked = cfg.motorway; $('optRegion').checked = cfg.region;
  renderBackupInfo();
  renderDataInfo();
}
function renderDataInfo() {
  const last = P.n ? `, letzter ${new Date(P.t[P.n - 1]).toLocaleString('de-CH')}` : '';
  $('dataInfo').textContent = `${nf0.format(P.n)} GPS-Punkte gespeichert${last}. Strassendaten vom ${R ? new Date(R.version).toLocaleDateString('de-CH') : '–'}.`;
}
function randomToken() {
  const a = new Uint8Array(24); crypto.getRandomValues(a);
  return Array.from(a, x => 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'[x % 56]).join('');
}

function bindUi() {
  document.querySelectorAll('[data-panel]').forEach(b => b.addEventListener('click', () => {
    const id = b.dataset.panel;
    closeExplore();
    $('routeCard').classList.add('hidden');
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
  $('statsBody').addEventListener('click', e => {
    if (e.target.closest('#showAll')) return showAllTrips();
    const b = e.target.closest('[data-trip]'); if (b) toggleVehicle(b.dataset.trip, b.dataset.end);
  });

  $('genToken').addEventListener('click', () => { $('cfgToken').value = randomToken(); });
  $('saveCfg').addEventListener('click', async () => {
    cfg.url = $('cfgUrl').value.trim(); cfg.token = $('cfgToken').value.trim(); saveCfg();
    $('overlandUrl').value = overlandUrl();
    $('cfgStatus').textContent = 'Teste Verbindung …';
    try {
      const r = await api('/api/ping');
      $('cfgStatus').innerHTML = `<span class="ok">✓ Verbunden – ${nf0.format(r.count)} Punkte auf dem Server.</span>`;
      sync(true);
    } catch (e) { $('cfgStatus').innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; }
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
    MODE = classifyModes(); CF = new Float64Array(R.C); CM = new Uint8Array(R.C); processFrom(-Infinity); await saveCoverage();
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

  setLoading('Fahrten werden geladen …'); await tick();
  batches = await idb.allBatches();
  P = buildPoints(batches);
  MODE = classifyModes();
  tags = (await idb.get('tags')) || {};

  const cov = await idb.get('coverage');
  if (cov && cov.version === R.version && cov.alg === ALG && cov.n === P.n && cov.cf && cov.cf.byteLength === R.C * 8 && cov.cm?.byteLength === R.C) {
    CF = new Float64Array(cov.cf);
    CM = new Uint8Array(cov.cm);
  } else {
    setLoading('Erkundete Strassen werden berechnet …'); await tick();
    CF = new Float64Array(R.C);
    CM = new Uint8Array(R.C);
    processFrom(-Infinity);
    await saveCoverage();
  }

  await mapP;
  renderNetwork(); renderDriven(); renderTracks(); renderHud();
  loadCountries().then(() => { renderTracks(); renderHud(); if (!$('panel-stats').classList.contains('hidden')) renderStats(); });
  setLoading(null);
  if (!cfg.url) toast('Tipp: Empfänger unter ⚙ Optionen einrichten', 5000);
  const lost = await idb.get('liveBuf');
  if (lost?.t?.length) {
    await idb.set('liveBuf', null);
    await idb.addBatch(lost);
    await ingest(lost);
    if (cfg.url && cfg.token) uploadBatch(lost).catch(() => {});
    toast(`Abgebrochene Live-Tour wiederhergestellt (${nf0.format(lost.t.length)} Punkte)`, 5000);
  }
  sync(false);
  setTimeout(fillGaps, 3000);
  setTimeout(async () => {
    const last = await idb.get('lastBackup');
    if (P.n > 1000 && (!last || Date.now() - last > 30 * 864e5)) toast('💾 Tipp: unter ⚙ Optionen ein Backup speichern', 5000);
  }, 8000);
  setInterval(() => { if (document.visibilityState === 'visible') { renderHud(); if (Date.now() - lastSync > 5 * 60e3) sync(false); } }, 60e3);
}

// Für Tests
window.__erkunder = { get R() { return R; }, get CF() { return CF; }, get P() { return P; }, computeTrips, coverageStats, findTarget, importGpx, drive, onDrivePos, planRoute, computeWorld, worldStats, classifyModes, get MODE() { return MODE; }, get CM() { return CM; }, parsePhotos, photoLegs, routeToPoints, importPhotos, get WORLD() { return WORLD; }, findGaps, fillGaps, get route() { return route; }, get G() { return G; } };

main();
})();
