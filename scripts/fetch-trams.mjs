// 路面電車の線路（public/trams.json、ほかの地域は public/<地域>/trams.json）を作る。
// src/world/RoadNetwork.ts が道路のタイルを作る時に、道と同じ地面の高さで芝生の軌道とレールを描く。
// 使い方: node scripts/fetch-trams.mjs（REGION= で地域）
//
// - OpenStreetMap の railway=tram（1 本の way が 1 本の線路。複線なら 2 本ある）。トンネル・地下は除く
// - 橋の上の区間（bridge=yes）は印を付ける（道の橋の床の上に乗せる。床が無ければ描かない）
// - データを取る範囲（AREAS）の長方形ごとに取ってキャッシュする（範囲を足しても前の長方形は取り直さない）
//
// - SETTINGS.tramRoutes の地域は、系統（route=tram のリレーション。行きと帰りが別）の線路の並びと停留場も取って、
//   キャッシュの routes:<範囲> に入れる。scripts/build-train-routes.mjs が走る電車に足す
//
// 出力の形式: { "w": [[橋なら 1, [緯度, 経度, 緯度の差, 経度の差, ...]（1e-6 度）], ...] }
// データ: © OpenStreetMap contributors (ODbL)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { AREAS, BOUNDS, REGION_ID, regionPath, SETTINGS } from './lib/region.mjs';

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
// ---- 系統（SETTINGS.tramRoutes の地域だけ） ----
if (SETTINGS.tramRoutes) {
  const key = `routes:${BOUNDS.join(',')}`;
  if (!cache[key]) {
    const elements = await overpass(`[out:json][timeout:200];
      relation["route"="tram"](${BOUNDS.join(',')})->.r;
      .r out geom;
      node(r.r);
      out;`);
    const names = new Map(elements.filter((e) => e.type === 'node').map((e) => [e.id, e.tags?.name]));
    cache[key] = elements
      .filter((e) => e.type === 'relation')
      .map((r) => ({
        id: r.id,
        name: tramLineName(r.tags),
        colour: r.tags.colour ?? '#3c9a3c',
        path: chain(r.members.filter((m) => m.type === 'way' && ['', 'forward', 'backward'].includes(m.role) && m.geometry).map((m) => m.geometry.map((p) => [p.lat, p.lon]))),
        stops: r.members
          .filter((m) => m.type === 'node' && /^stop/.test(m.role) && names.get(m.ref))
          .map((m) => [names.get(m.ref), m.lat, m.lon]),
      }))
      .filter((r) => r.name && r.path.length >= 2 && r.stops.length >= 2);
    await writeFile(CACHE, JSON.stringify(cache));
    console.log(`${cache[key].length} tram routes: ${cache[key].map((r) => `${r.name}（${r.stops[0][0]}→${r.stops.at(-1)[0]}）`).join(' ')}`);
  }
}

/** 系統の名前：「鹿児島市電1系統」「熊本市電A系統」（network が「〇〇市電」ならそれ、無ければ「〇〇交通局」→「〇〇電」） */
function tramLineName(tags) {
  if (!tags.ref) return null;
  const base = /市電$/.test(tags.network ?? '') ? tags.network : (tags.operator ?? tags.network ?? '').replace(/交通局$/, '電');
  return `${base}${tags.ref}系統`;
}

/** リレーションの way の並びを 1 本の線にする（向きを前の way の終わりに合わせる） */
function chain(lines) {
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
  const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (out.length === 0) {
      // 最初の way：次の way につながる端を終わりにする
      const next = lines[i + 1];
      if (next && Math.min(d2(line[0], next[0]), d2(line[0], next.at(-1))) < Math.min(d2(line.at(-1), next[0]), d2(line.at(-1), next.at(-1)))) {
        line = [...line].reverse();
      }
      out.push(...line);
      continue;
    }
    const end = out.at(-1);
    if (d2(end, line.at(-1)) < d2(end, line[0])) line = [...line].reverse();
    out.push(...(same(end, line[0]) ? line.slice(1) : line));
  }
  return out;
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
