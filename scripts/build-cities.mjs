// Erzeugt public/geo/cities.json aus Natural Earth (Public Domain):
//   ne_10m_populated_places.geojson + ne_110m_admin_0_countries.geojson (für Kontinente)
// Aufruf: node scripts/build-cities.mjs places.geojson countries.geojson public/geo/cities.json
import { readFile, writeFile } from 'node:fs/promises';
const [placesF, countriesF, out = 'public/geo/cities.json'] = process.argv.slice(2);
const places = JSON.parse(await readFile(placesF, 'utf8'));
const countries = JSON.parse(await readFile(countriesF, 'utf8'));
const CONT = { 'Africa': 'Afrika', 'Europe': 'Europa', 'Asia': 'Asien', 'North America': 'Nordamerika',
  'South America': 'Südamerika', 'Oceania': 'Ozeanien', 'Antarctica': 'Antarktis', 'Seven seas (open ocean)': 'Ozeanien' };
const continents = {};
for (const f of countries.features) {
  const p = f.properties;
  for (const iso of [p.ISO_A2, p.ISO_A2_EH, p.WB_A2]) if (iso && iso.length === 2 && iso !== '-9' && iso !== '-99') continents[iso] = CONT[p.CONTINENT] || p.CONTINENT;
}
Object.assign(continents, { XK: 'Europa', EH: 'Afrika', SS: 'Afrika', PS: 'Asien', TW: 'Asien', HK: 'Asien', MO: 'Asien', SG: 'Asien',
  MT: 'Europa', AD: 'Europa', MC: 'Europa', SM: 'Europa', VA: 'Europa', LI: 'Europa', GI: 'Europa', BH: 'Asien', MV: 'Asien', MU: 'Afrika',
  CV: 'Afrika', ST: 'Afrika', KM: 'Afrika', SC: 'Afrika', RE: 'Afrika', YT: 'Afrika', SH: 'Afrika', IO: 'Asien',
  JE: 'Europa', GG: 'Europa', IM: 'Europa', AX: 'Europa', FO: 'Europa' });
for (const c of ['VI', 'AI', 'KY', 'BM', 'VG', 'TC', 'MS', 'VC', 'LC', 'KN', 'AW', 'CW', 'GD', 'PM', 'MF', 'BL', 'DM', 'BB', 'AG', 'SX']) continents[c] = 'Nordamerika';
for (const c of ['FM', 'MH', 'MP', 'GU', 'AS', 'PN', 'TO', 'WS', 'PW', 'NU', 'CK', 'NR', 'KI', 'WF', 'PF', 'NF', 'HM', 'GS']) continents[c] = 'Ozeanien';
const rows = [];
for (const f of places.features) {
  const p = f.properties, [lon, lat] = f.geometry.coordinates;
  const pop = Math.max(p.POP_MAX || 0, p.POP_MIN || 0);
  const cap = /capital/i.test(p.FEATURECLA || '');
  if (pop < 15000 && !cap) continue;
  const iso = p.ISO_A2 && p.ISO_A2.length === 2 ? p.ISO_A2 : '';
  rows.push([p.NAME_DE || p.NAME, iso, Math.round(lat * 1e4) / 1e4, Math.round(lon * 1e4) / 1e4, pop]);
}
rows.sort((a, b) => b[4] - a[4]);
await writeFile(out, JSON.stringify({ src: 'Natural Earth (Public Domain)', cols: ['name', 'iso', 'lat', 'lon', 'pop'], cities: rows, continents }));
console.log(rows.length, 'Städte,', Object.keys(continents).length, 'Länder mit Kontinent →', out);
