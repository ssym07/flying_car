// 路面電車の線路（public/trams.json、ほかの地域は public/<地域>/trams.json）を作る。
// src/world/RoadNetwork.ts が道路のタイルを作る時に、道と同じ地面の高さで芝生の軌道とレールを描く。
// 使い方: node scripts/fetch-trams.mjs（REGION= で地域）
//
// - OpenStreetMap の railway=tram（1 本の way が 1 本の線路。複線なら 2 本ある）。トンネル・地下は除く
// - 橋の上の区間（bridge=yes）は印を付ける（道の橋の上の高さが分からないので、今は描かない）
// - データを取る範囲（AREAS）の長方形ごとに取ってキャッシュする（範囲を足しても前の長方形は取り直さない）
//
// 出力の形式: { "w": [[橋なら 1, [緯度, 経度, 緯度の差, 経度の差, ...]（1e-6 度）], ...] }
// データ: © OpenStreetMap contributors (ODbL)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { AREAS, REGION_ID, regionPath } from './lib/region.mjs';

const OUT = regionPath('public/trams.json');
const CACHE = new URL(`../data/cache/trams-${REGION_ID}.json`, import.meta.url);
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

async function overpass(query) {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const endpoint of ENDPOINTS) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'User-Agent': 'sky-drive-dev/0.1 (tram script)' },
          body: new URLSearchParams({ data: query }),
          signal: AbortSignal.timeout(240000),
        });
        if (res.ok) return (await res.json()).elements;
        console.warn(`${endpoint} → ${res.status}`);
      } catch (e) {
        console.warn(`${endpoint} → ${e.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 60000));
  }
  throw new Error('Overpass API から取得できませんでした');
}

const cache = await readFile(CACHE, 'utf8').then(JSON.parse, () => ({}));
const ways = new Map();
for (const area of AREAS) {
  const key = area.join(',');
  if (!cache[key]) {
    const elements = await overpass(`[out:json][timeout:200];
      way["railway"="tram"]["tunnel"!~"^(yes|building_passage|covered)$"]["location"!="underground"](${key});
      out tags geom;`);
    cache[key] = elements.map((e) => ({ id: e.id, bridge: e.tags?.bridge && e.tags.bridge !== 'no' ? 1 : 0, g: e.geometry.map((p) => [p.lat, p.lon]) }));
    await mkdir(new URL('./', CACHE), { recursive: true });
    await writeFile(CACHE, JSON.stringify(cache));
    console.log(`${key}: ${cache[key].length} ways`);
  }
  for (const w of cache[key]) ways.set(w.id, w);
}
const out = [];
let length = 0;
for (const w of ways.values()) {
  const coords = [];
  let plat = 0;
  let plon = 0;
  w.g.forEach(([lat, lon], i) => {
    const a = Math.round(lat * 1e6);
    const b = Math.round(lon * 1e6);
    coords.push(a - plat, b - plon);
    plat = a;
    plon = b;
    if (i > 0) {
      const [la0, lo0] = w.g[i - 1];
      length += Math.hypot((lat - la0) * 111320, (lon - lo0) * 111320 * Math.cos((lat * Math.PI) / 180));
    }
  });
  out.push([w.bridge, coords]);
}
await writeFile(OUT, JSON.stringify({ w: out }));
console.log(`${out.length} tram ways, ${(length / 1000).toFixed(1)} km → ${OUT.pathname}`);
