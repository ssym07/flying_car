// 高速道路の元データ（data/osm/expressways.json）に各点の「地面からの高さ」を付け、
// 地形チャンクと同じタイル（ズーム15）ごとに public/expressways/15/{x}/{y}.json に書き出す。
// 使い方: node scripts/build-expressways.mjs（fetch-expressways.mjs の後に実行）
//
// 方針：
// - 高架は地面から VIADUCT m。OSM の layer が1つ上がるごとに STACK m 上げる（ジャンクションの立体交差）
// - 短い橋（川をまたぐだけの地上区間の橋）は地上扱い
// - 掘割（cutting、または layer が負）は高さ 0（地形を削って底に置くのは描画側）
// - 地上・掘割と高架の間は勾配 GRADE の坂でつなぐ（つながりをたどって高さを決める）
// - 出入口（連絡路）の行き止まり、一般道の点につながる行き止まり、トンネルの入口・掘割は坂の起点にし、
//   そこから勾配 GRADE で上がる・下がる範囲に高さを収める（高架のまま空中で途切れない・高架の隣が崖にならないように）。
//   一般道につながる端は一般道の路面の高さ（高速道路は広く均した地面に置くので、0m のままだと継ぎ目に段差ができる）
// - 立体交差の空き：線路・ほかの高速道路・地上の一般道と交わる所は、上を通るなら桁の下に空きを取る高さまで上げ、
//   高架の線路・一般道の橋（跨道橋）の下は空きが残るまで下げて（地面より下は掘割のように描く。MAX_DIP m まで）、高さを決め直す
// - 最後に、隣の点との平均を何度か取って坂の折れ目をならす（坂の起点と交わる所の条件は守る）
// - 一般道・線路と交わる所は橋脚を立てない（x）
// - 隣に高さのほぼ同じ別の道が並ぶ側（点ごと・左右ごと）：同じ向き（合流・分岐）なら縁を付けずに路面をつなぎ、
//   逆向き（上下線）なら間に分離帯の壁を置く。外側だけに壁高欄が立つようにする
// - 分岐・合流の付け根で同じ向きの路面が重なる・くっつく間は、本線（順位の高い道）の高さにそろえ、坂は離れてから始める
//
// 出力の形式（1タイル）:
// { "w": [[連絡路(0/1), 車線数, 掘割(0/1), 名前, [緯度,経度,...（1e-6度、先頭以外は差分）], [各点の高さ（0.1m）...],
//          [各点の左の隣], [各点の右の隣]], ...],
//   隣：0 = 無し（壁高欄）、正 = 同じ向きの道（1 + 譲る(0/1)×1000 + (路面の縁どうしのすき間 + 50m) を 0.1m で。
//   負のすき間は重なり）、負 = 逆向きの道（-(1 + すき間 0.1m)）
//   "x": [[緯度, 経度（1e-6度）, 半径(m)], ...] }
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { regionPath, SETTINGS } from './lib/region.mjs';

const RAW = regionPath('data/osm/expressways.json');
const ROAD_DIR = regionPath('public/roads/15/');
const RAIL_DIR = regionPath('public/rail-tracks/15/');
const OUT_DIR = regionPath('public/expressways/15/');

const VIADUCT = 10;
const STACK = 7;
const GRADE = 0.05;
const MIN_VIADUCT_LENGTH = 100;
const ZOOM = 15;
const ROAD_HALF = [11, 6, 2.5];

const K = Math.PI / 180;
const meters = (a, b) =>
  Math.hypot((b[1] - a[1]) * K * Math.cos(((a[0] + b[0]) / 2) * K), (b[0] - a[0]) * K) * 6371000;
const key = (p) => `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)}`;
const tileOf = (lat, lon) => {
  const n = 2 ** ZOOM;
  return `${Math.floor(((lon + 180) / 360) * n)}/${Math.floor(((1 - Math.asinh(Math.tan(lat * K)) / Math.PI) / 2) * n)}`;
};
const decode = (c) => {
  const out = [];
  let lat = 0;
  let lon = 0;
  for (let i = 0; i < c.length; i += 2) {
    lat += c[i];
    lon += c[i + 1];
    out.push([lat / 1e6, lon / 1e6]);
  }
  return out;
};
const encode = (pts) => {
  const out = [];
  let plat = 0;
  let plon = 0;
  for (const [lat, lon] of pts) {
    const a = Math.round(lat * 1e6);
    const b = Math.round(lon * 1e6);
    out.push(a - plat, b - plon);
    plat = a;
    plon = b;
  }
  return out;
};

// ---- 道と点のグラフ ----
const raw = JSON.parse(await readFile(RAW, 'utf8'));
/** トンネルの端（fetch-expressways.mjs）。ここで終わる道はトンネルの入口へ下りる */
const tunnelEnds = new Set(
  JSON.parse(await readFile(regionPath('data/osm/expressway-tunnels.json'), 'utf8').catch(() => '[]')).map(
    (p) => `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)}`,
  ),
);
/** 道の点の間を DENSIFY m ごとに区切る（隣の道の判定・分岐の付け根の高さを、点の粗さに左右されないように） */
const DENSIFY = 10;
const densify = (pts) => {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const n = Math.max(1, Math.round(meters(pts[i - 1], pts[i]) / DENSIFY));
    for (let k = 1; k < n; k++) {
      const t = k / n;
      out.push([pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]);
    }
    out.push(pts[i]);
  }
  return out;
};
const ways = raw.map(([link, bridge, cutting, layer, lanes, name, rawPts]) => ({
  link,
  bridge,
  // トンネルの入口につながる地上の道は掘割にする（地形を削って入口へ下りる）
  cut:
    cutting === 1 ||
    (layer < 0 && !bridge) ||
    (!bridge && [rawPts[0], rawPts[rawPts.length - 1]].some((p) => tunnelEnds.has(key(p)))),
  layer,
  lanes,
  name,
  pts: densify(rawPts),
}));
for (const w of ways) w.keys = w.pts.map(key);
const nodes = new Map();
for (const w of ways) {
  w.pts.forEach((p, i) => {
    if (!nodes.has(w.keys[i])) nodes.set(w.keys[i], { base: 0, offset: 0, cut: false, edges: [] });
  });
  for (let i = 1; i < w.pts.length; i++) {
    const d = meters(w.pts[i - 1], w.pts[i]);
    nodes.get(w.keys[i - 1]).edges.push([w.keys[i], d]);
    nodes.get(w.keys[i]).edges.push([w.keys[i - 1], d]);
  }
}

// 橋のつながりの長さ
const parent = ways.map((_, i) => i);
const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
const bridgeAt = new Map();
ways.forEach((w, i) => {
  if (!w.bridge) return;
  for (const k of [w.keys[0], w.keys[w.keys.length - 1]]) {
    if (bridgeAt.has(k)) parent[find(i)] = find(bridgeAt.get(k));
    else bridgeAt.set(k, i);
  }
});
const compLength = new Map();
ways.forEach((w, i) => {
  if (!w.bridge) return;
  let len = 0;
  for (let k = 1; k < w.pts.length; k++) len += meters(w.pts[k - 1], w.pts[k]);
  compLength.set(find(i), (compLength.get(find(i)) ?? 0) + len);
});

for (const [i, w] of ways.entries()) {
  const elevated = w.bridge && (compLength.get(find(i)) >= MIN_VIADUCT_LENGTH || w.layer >= 2);
  const base = elevated ? VIADUCT + STACK * Math.max(0, w.layer - 1) : 0;
  for (const k of w.keys) {
    const n = nodes.get(k);
    n.base = Math.max(n.base, base);
    if (w.cut) n.cut = true;
  }
}

// ---- 一般道（地上へのつながりを調べるのと、橋脚を立てない所に使う） ----
async function readTiles(dir) {
  const out = [];
  for (const x of await readdir(dir).catch(() => [])) {
    for (const f of await readdir(new URL(`${x}/`, dir))) out.push(JSON.parse(await readFile(new URL(`${x}/${f}`, dir), 'utf8')));
  }
  return out;
}
const roadLines = [];
/** 地上の一般道の点 → [種別, 持ち上げ (m)]（出入口の端を一般道の路面の高さに合わせる） */
const roadPoints = new Map();
for (const t of await readTiles(ROAD_DIR)) {
  for (const w of t.w) {
    const pts = decode(w[3]);
    roadLines.push([pts, ROAD_HALF[w[0]] ?? 3]);
    // 橋の上の一般道は地上ではないので除く
    if (!w[5]) pts.forEach((p, i) => roadPoints.set(key(p), [w[0], w[6] ? w[6][i] / 10 : 0]));
  }
}

// 地上に固定する点：行き止まり（1本の道にしか使われない端）のうち、連絡路のものか、一般道の点と一致するもの
const usage = new Map();
for (const w of ways) for (const k of w.keys) usage.set(k, (usage.get(k) ?? 0) + 1);
const pinned = new Set();
for (const w of ways) {
  for (const k of [w.keys[0], w.keys[w.keys.length - 1]]) {
    if (usage.get(k) === 1 && (w.link || roadPoints.has(k) || tunnelEnds.has(k))) pinned.add(k);
    // トンネルの入口は掘割の底（坂で高架から下りてくる）
    if (tunnelEnds.has(k)) nodes.get(k).cut = true;
  }
}

// 坂：高い所から、つながった点へ「勾配ぶん下げた高さ」を広げる
const heap = [];
const push = (k, v) => {
  heap.push([v, k]);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heap[p][0] >= heap[i][0]) break;
    [heap[p], heap[i]] = [heap[i], heap[p]];
    i = p;
  }
};
const pop = () => {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && heap[l][0] > heap[m][0]) m = l;
      if (r < heap.length && heap[r][0] > heap[m][0]) m = r;
      if (m === i) break;
      [heap[m], heap[i]] = [heap[i], heap[m]];
      i = m;
    }
  }
  return top;
};
// ---- 一般道・線路と交わる所（橋脚を立てない） ----
const lines = []; // [[pts], 半径]
for (const pts of roadLines) lines.push(pts);
for (const t of await readTiles(RAIL_DIR)) for (const r of t.t) lines.push([decode(r[1]), 3]);
const CELL = 0.002;
const grid = new Map();
lines.forEach(([pts], idx) => {
  for (let j = 1; j < pts.length; j++) {
    const c = `${Math.floor(pts[j][0] / CELL)},${Math.floor(pts[j][1] / CELL)}`;
    if (!grid.has(c)) grid.set(c, []);
    grid.get(c).push([idx, j]);
  }
});
function intersect(p1, p2, q1, q2) {
  const d = (p2[0] - p1[0]) * (q2[1] - q1[1]) - (p2[1] - p1[1]) * (q2[0] - q1[0]);
  if (d === 0) return null;
  const t = ((q1[0] - p1[0]) * (q2[1] - q1[1]) - (q1[1] - p1[1]) * (q2[0] - q1[0])) / d;
  const u = ((q1[0] - p1[0]) * (p2[1] - p1[1]) - (q1[1] - p1[1]) * (p2[0] - p1[0])) / d;
  return t > 0 && t < 1 && u > 0 && u < 1 ? t : null;
}
const noPier = new Map();
for (const w of ways) {
  for (let i = 1; i < w.pts.length; i++) {
    const a = w.pts[i - 1];
    const b = w.pts[i];
    const seen = new Set();
    for (const p of [a, b]) {
      const cy = Math.floor(p[0] / CELL);
      const cx = Math.floor(p[1] / CELL);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          for (const [idx, j] of grid.get(`${cy + dy},${cx + dx}`) ?? []) {
            if (seen.has(`${idx}/${j}`)) continue;
            seen.add(`${idx}/${j}`);
            const [pts, r] = lines[idx];
            const t = intersect(a, b, pts[j - 1], pts[j]);
            if (t === null) continue;
            const lat = a[0] + (b[0] - a[0]) * t;
            const lon = a[1] + (b[1] - a[1]) * t;
            const tile = tileOf(lat, lon);
            if (!noPier.has(tile)) noPier.set(tile, []);
            noPier.get(tile).push([Math.round(lat * 1e6), Math.round(lon * 1e6), r]);
          }
        }
      }
    }
  }
}

// ---- 各点の左右の隣の道 ----
const LANE_WIDTH = 3.5;
const SHOULDER = 1.0;
/** 同じ向きの道は、路面の縁どうしがこれより近ければつなぐ (m)。逆向きはこれより近ければ間に分離帯 */
const JOIN_GAP = 1.5;
const MEDIAN_GAP = 8;
/** 隣とみなす高さの差 (m)：つなぐ所・分離帯 */
const SAME_LEVEL = 0.3;
const MEDIAN_LEVEL = 1.0;
/**
 * 付け根をそろえる時に拾う高さの差 (m) と回数。差の小さい所からそろえ、坂を広げてから次の点を拾う、を繰り返して
 * 付け根から少しずつ伸ばす（一度に大きな差を拾うと、2層の高架の別の層にそろえてしまう）
 */
const LEVEL_SEARCH = 1.5;
const LEVEL_ROUNDS = 6;
/** 左右の隣の判定の、短い途切れ・短い区間をならす長さ (m)、すき間をならす範囲（前後 m） */
const FILL_SHORT = 30;
const DROP_SHORT = 10;
const SMOOTH_GAP = 15;
/** 付け根をそろえた後の坂の上限（足りない所は少し急にする） */
const GRADE_MAX = 0.08;
const MX = 111320 * Math.cos(SETTINGS.lat0 * K);
const MY = 111320;
const halfOf = (w) => (w.lanes * LANE_WIDTH) / 2 + SHOULDER;
/** 譲る順：本線 > 連絡路、車線の多い方、同じなら番号の小さい方。順位の低い方が重なる所で路面を切り、高さを合わせる */
const rank = (wi) => [ways[wi].link ? 0 : 1, ways[wi].lanes, -wi];
const outranks = (a, b) => {
  const ra = rank(a);
  const rb = rank(b);
  for (let k = 0; k < 3; k++) if (ra[k] !== rb[k]) return ra[k] > rb[k];
  return false;
};
const SCELL = 60;
const segs = new Map();
ways.forEach((w, wi) => {
  w.xy = w.pts.map((p) => [p[1] * MX, p[0] * MY]);
  for (let j = 1; j < w.xy.length; j++) {
    const [ax, ay] = w.xy[j - 1];
    const [bx, by] = w.xy[j];
    const cells = new Set();
    const n = Math.ceil(Math.hypot(bx - ax, by - ay) / SCELL) + 1;
    for (let k = 0; k <= n; k++) {
      cells.add(`${Math.floor((ax + ((bx - ax) * k) / n) / SCELL)},${Math.floor((ay + ((by - ay) * k) / n) / SCELL)}`);
    }
    for (const c of cells) {
      if (!segs.has(c)) segs.set(c, []);
      segs.get(c).push([wi, j]);
    }
  }
});

/** 各点の左右（1 = 進行方向の左、-1 = 右）で一番近い隣：{ oi, gap, kind（1 同じ向き / -1 逆向き）, oh（隣の高さ） } */
function neighbors(joinLevel, medianLevel) {
  for (const w of ways) w.h = w.keys.map((k) => nodes.get(k).offset);
  return ways.map((w, wi) => {
    const hw = halfOf(w);
    return w.xy.map(([px, py], i) => {
      const a = w.xy[Math.max(0, i - 1)];
      const b = w.xy[Math.min(w.xy.length - 1, i + 1)];
      const tl = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const tx = (b[0] - a[0]) / tl;
      const ty = (b[1] - a[1]) / tl;
      const best = { 1: null, '-1': null };
      const cx = Math.floor(px / SCELL);
      const cy = Math.floor(py / SCELL);
      const seen = new Set();
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (const [oi, j] of segs.get(`${cx + dx},${cy + dy}`) ?? []) {
            if (oi === wi || seen.has(`${oi}/${j}`)) continue;
            seen.add(`${oi}/${j}`);
            const o = ways[oi];
            const [ax, ay] = o.xy[j - 1];
            const [bx, by] = o.xy[j];
            const sx = bx - ax;
            const sy = by - ay;
            const sl = Math.hypot(sx, sy) || 1;
            const t = Math.max(0, Math.min(1, ((px - ax) * sx + (py - ay) * sy) / (sl * sl)));
            const qx = ax + sx * t - px;
            const qy = ay + sy * t - py;
            const along = qx * tx + qy * ty;
            const across = -qx * ty + qy * tx;
            if (Math.abs(along) > 6 || Math.abs(across) < 0.3) continue;
            const dot = (sx * tx + sy * ty) / sl;
            if (Math.abs(dot) < 0.7) continue;
            const kind = dot > 0 ? 1 : -1;
            const oh = o.h[j - 1] + (o.h[j] - o.h[j - 1]) * t;
            if (Math.abs(oh - w.h[i]) > (kind === 1 ? joinLevel : medianLevel)) continue;
            const side = across > 0 ? 1 : -1;
            const gap = Math.abs(across) - hw - halfOf(o);
            if ((kind === 1 && gap > JOIN_GAP) || (kind === -1 && gap > MEDIAN_GAP)) continue;
            if (!best[side] || gap < best[side].gap) best[side] = { oi, gap, kind, oh };
          }
        }
      }
      return best;
    });
  });
}


// ---- 高さを決める（交わる所の条件を足して、何度か決め直す） ----
/** 上限：地上に固定した点からの坂（出入口）。分岐の付け根をそろえた点 */
const ceil = new Map();
const fixed = new Map();
/** 交わる所の上限（高架の線路・高速道路の下をくぐる点の高さの上限）を、勾配 GRADE で広げたもの */
let capBound = new Map();
/** 交わる所で上を通るための下限 */
const crossMin = new Map();
/** 仕上げにならす回数（1回で隣の点との平均。点の間は約 DENSIFY m なので、12回で前後 30 m ほどの曲線になる） */
const SMOOTH_ITER = 12;
function applyCaps() {
  for (const [k, v] of capBound) {
    const n = nodes.get(k);
    n.offset = Math.min(n.offset, v);
  }
}
// ---- 地形（出入口の端を一般道に合わせる・交わる所の高さを比べる） ----
const { prepareDem, smoothGround, heightAt } = await import('./lib/dem.mjs');
{
  const demKeys = new Set();
  for (const w of ways) {
    for (const p of w.pts) {
      const [x, y] = tileOf(p[0], p[1]).split('/').map(Number);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) demKeys.add(`${x + dx}/${y + dy}`);
    }
  }
  await prepareDem(demKeys);
}
const gCache = new Map();
const ground = (lat, lon, r) => {
  const k = `${r}:${Math.round(lat * 2e5)},${Math.round(lon * 2e5)}`;
  let v = gCache.get(k);
  if (v === undefined) gCache.set(k, (v = smoothGround(lat, lon, r) ?? heightAt(lat, lon) ?? 0));
  return v;
};
/** 地面を均す半径 (m)（EXPRESSWAYS・RAILWAYS・ROADS の smoothRadius）、路面を浮かせる高さ (m)（EXPRESSWAYS.lift・ROADS.classes の lift） */
const SMOOTH = { exp: 80, rail: 60, road: 24 };
const EXP_LIFT = 0.35;
const ROAD_LIFT = [0.45, 0.35, 0.25];
/**
 * 坂の起点（高さを決めた点）：地上に固定した出入口の端は一般道の路面の高さ（高速道路は広く均した地面に置くので、
 * 0 m のままだと一般道との継ぎ目に段差ができる）、トンネルの入口・掘割（高架の基本の高さの無い所）は 0 m。
 * ここから勾配 GRADE で上がる高さを上限、下がる高さを下限にする（高架の隣がいきなり掘割でも崖にならない）
 */
const anchors = new Map();
for (const k of pinned) {
  const n = nodes.get(k);
  const road = roadPoints.get(k);
  if (!road || n.cut) {
    anchors.set(k, 0);
    continue;
  }
  const [lat, lon] = k.split(',').map((v) => Number(v) / 1e6);
  anchors.set(k, ground(lat, lon, SMOOTH.road) + (ROAD_LIFT[road[0]] ?? 0.3) + road[1] - ground(lat, lon, SMOOTH.exp) - EXP_LIFT);
}
for (const [k, n] of nodes) if (n.cut && n.base === 0 && !anchors.has(k)) anchors.set(k, 0);
/** 起点から勾配 grade で広げた上限（sign = 1）・下限（sign = -1） */
function spreadFrom(seeds, grade, sign) {
  const bound = new Map();
  const h = [];
  const better = (a, b) => (sign > 0 ? a < b : a > b);
  const up = (i) => {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!better(h[i][0], h[p][0])) break;
      [h[p], h[i]] = [h[i], h[p]];
      i = p;
    }
  };
  const down = (i) => {
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < h.length && better(h[l][0], h[m][0])) m = l;
      if (r < h.length && better(h[r][0], h[m][0])) m = r;
      if (m === i) break;
      [h[m], h[i]] = [h[i], h[m]];
      i = m;
    }
  };
  for (const [k, v] of seeds) {
    bound.set(k, v);
    h.push([v, k]);
    up(h.length - 1);
  }
  while (h.length > 0) {
    const top = h[0];
    const last = h.pop();
    if (h.length > 0) {
      h[0] = last;
      down(0);
    }
    const [v, k] = top;
    if (better(bound.get(k), v)) continue;
    for (const [nk, d] of nodes.get(k).edges) {
      const nv = v + sign * grade * d;
      if (!bound.has(nk) || better(nv, bound.get(nk))) {
        bound.set(nk, nv);
        h.push([nv, nk]);
        up(h.length - 1);
      }
    }
  }
  return bound;
}
const ceilSteep = spreadFrom(anchors, GRADE_MAX, 1);
const floorBound = spreadFrom(anchors, GRADE, -1);
function computeHeights() {
  for (const [k, n] of nodes) {
    n.offset = n.base;
    if (n.base > 0) push(k, n.base);
  }
  while (heap.length > 0) {
    const [v, k] = pop();
    if (v < nodes.get(k).offset) continue;
    for (const [nk, d] of nodes.get(k).edges) {
      const m = nodes.get(nk);
      const h = v - GRADE * d;
      if (h > m.offset && !(m.cut && m.base === 0)) {
        m.offset = h;
        push(nk, h);
      }
    }
  }

  // 上限・下限：坂の起点（出入口の端・トンネルの入口・掘割）から、つながりをたどって「勾配 × 距離」の範囲に収める
  ceil.clear();
  for (const [k, v] of spreadFrom(anchors, GRADE, 1)) ceil.set(k, v);
  for (const [k, n] of nodes) {
    if (ceil.has(k)) n.offset = Math.min(n.offset, ceil.get(k));
    if (floorBound.has(k)) n.offset = Math.max(n.offset, floorBound.get(k));
  }
  applyCaps();


  // 分岐・合流の付け根：同じ向きの道と路面が重なる・くっつく間は、順位の高い道の高さにそろえる（坂は離れてから）
  fixed.clear();
  for (let round = 0; round < LEVEL_ROUNDS; round++) {
    const before = fixed.size;
    const found = neighbors(LEVEL_SEARCH, 0);
    ways.forEach((w, wi) => {
      found[wi].forEach((best, i) => {
        for (const side of [1, -1]) {
          const n = best[side];
          if (!n || n.kind !== 1 || !outranks(n.oi, wi)) continue;
          const k = w.keys[i];
          // 2本以上の道にそろえる時は高い方
          fixed.set(k, Math.max(fixed.get(k) ?? -Infinity, n.oh));
        }
      });
    });
    for (const [k, v] of fixed) nodes.get(k).offset = v;
    // そろえた点から、つながった点を勾配 GRADE_MAX の範囲に収める（上と下の両方から）
    const spread = (sign) => {
      const bound = new Map();
      const heapB = [];
      const pushB = (k, v) => {
        heapB.push([v, k]);
        let i = heapB.length - 1;
        while (i > 0) {
          const pi = (i - 1) >> 1;
          if (sign * heapB[pi][0] <= sign * heapB[i][0]) break;
          [heapB[pi], heapB[i]] = [heapB[i], heapB[pi]];
          i = pi;
        }
      };
      const popB = () => {
        const top = heapB[0];
        const last = heapB.pop();
        if (heapB.length > 0) {
          heapB[0] = last;
          let i = 0;
          for (;;) {
            const l = i * 2 + 1;
            const r = l + 1;
            let m = i;
            if (l < heapB.length && sign * heapB[l][0] < sign * heapB[m][0]) m = l;
            if (r < heapB.length && sign * heapB[r][0] < sign * heapB[m][0]) m = r;
            if (m === i) break;
            [heapB[m], heapB[i]] = [heapB[i], heapB[m]];
            i = m;
          }
        }
        return top;
      };
      for (const [k, v] of fixed) {
        bound.set(k, v);
        pushB(k, v);
      }
      while (heapB.length > 0) {
        const [v, k] = popB();
        if (sign * v > sign * bound.get(k)) continue;
        for (const [nk, d] of nodes.get(k).edges) {
          const h = v + sign * GRADE_MAX * d;
          if (!bound.has(nk) || sign * h < sign * bound.get(nk)) {
            bound.set(nk, h);
            pushB(nk, h);
          }
        }
      }
      return bound;
    };
    const upper = spread(1);
    const lower = spread(-1);
    // 本線（連絡路でない道）の点は動かさない（低い連絡路にそろえた点から坂が広がって、本線の高架まで下がらないように）
    const onMain = new Set();
    for (const w of ways) if (!w.link) for (const k of w.keys) onMain.add(k);
    for (const [k, n] of nodes) {
      if (fixed.has(k) || onMain.has(k)) continue;
      if (upper.has(k)) n.offset = Math.min(n.offset, upper.get(k));
      if (lower.has(k)) n.offset = Math.max(n.offset, lower.get(k));
      // 地上に固定した点からの坂（行き止まりの出入口）は、そろえた高さより優先
      if (ceilSteep.has(k)) n.offset = Math.min(n.offset, ceilSteep.get(k));
    }
    if (fixed.size === before) break;
  }
  applyCaps();
}
computeHeights();
// ---- 立体交差の空き：線路・ほかの高速道路・地上の一般道と交わる所 ----
// 1回目の高さで上下を決め、上を通る時は桁の下に空きを取る高さ以上、下をくぐる時は相手の桁の下に空きが残る高さ以下にして、
// 高さを決め直す（上げた所から勾配 GRADE の坂が広がる）。上げすぎになる所（MAX_RAISE m より多い）は食い違いとして飛ばす
{
  /** 線路の路面の浮き (m)（RAILWAYS.lift）、桁の厚さ (m) */
  const RAIL_LIFT = 0.3;
  const GIRDER_EXP = 2.2;
  const GIRDER_RAIL = 1.6;
  /** 桁の下の空き (m)：道路の上・線路の上（車両と架線）、ならしの余裕 */
  const CLEAR_ROAD = 4.7;
  const CLEAR_RAIL = 5.2;
  const MARGIN = 0.3;
  const MAX_RAISE = 10;
  /** 一般道の橋の下：高速道路を地面より下げてよい深さ (m)（掘割の印の無い掘割。描画側が地形を削る）。足りない分は橋の側で上げる */
  const MAX_DIP = 6;
  const MIN_SIN = Math.sin((20 * Math.PI) / 180);

  const rails = [];
  for (const t of await readTiles(RAIL_DIR)) for (const r of t.t) if (r[3] !== 1) rails.push({ pts: decode(r[1]), rel: r[2].map((v) => v / 10) });
  const roads = [];
  /** 一般道の橋：橋全体の両端の地面を結んだ線（反りは数えない）の高さを、橋の上の距離から求める */
  const roadBridges = [];
  for (const t of await readTiles(ROAD_DIR)) {
    for (const w of t.w) {
      const pts = decode(w[3]);
      if (!w[5]) {
        roads.push({ pts, cls: w[0], lift: w[6] ? w[6].map((v) => v / 10) : null });
        continue;
      }
      const [aLat, aLon, bLat, bLon, total, offset] = w[5];
      const s = [offset];
      for (let i = 1; i < pts.length; i++) s.push(s[i - 1] + meters(pts[i - 1], pts[i]));
      roadBridges.push({ pts, s, a: [aLat / 1e6, aLon / 1e6], b: [bLat / 1e6, bLon / 1e6], total: Math.max(total, 1) });
    }
  }
  const CC = 60;
  const gridOf = (list) => {
    const g = new Map();
    list.forEach((l, li) => {
      for (let j = 1; j < l.pts.length; j++) {
        const a = l.pts[j - 1];
        const b = l.pts[j];
        for (let x = Math.floor((Math.min(a[1], b[1]) * MX) / CC); x <= Math.floor((Math.max(a[1], b[1]) * MX) / CC); x++) {
          for (let y = Math.floor((Math.min(a[0], b[0]) * MY) / CC); y <= Math.floor((Math.max(a[0], b[0]) * MY) / CC); y++) {
            const k = `${x},${y}`;
            if (!g.has(k)) g.set(k, []);
            g.get(k).push([li, j]);
          }
        }
      }
    });
    return g;
  };
  const railGrid = gridOf(rails);
  const bridgeGrid = gridOf(roadBridges);
  const roadGrid = gridOf(roads);
  const expGrid = gridOf(ways);
  const cross = (a0, a1, b0, b1) => {
    const adx = (a1[1] - a0[1]) * MX;
    const ady = (a1[0] - a0[0]) * MY;
    const bdx = (b1[1] - b0[1]) * MX;
    const bdy = (b1[0] - b0[0]) * MY;
    const den = adx * bdy - ady * bdx;
    if (Math.abs(den) < 1e-9 || Math.abs(den) / Math.hypot(adx, ady) / Math.hypot(bdx, bdy) < MIN_SIN) return null;
    const ex = (b0[1] - a0[1]) * MX;
    const ey = (b0[0] - a0[0]) * MY;
    const t = (ex * bdy - ey * bdx) / den;
    const u = (ex * ady - ey * adx) / den;
    return t > 0 && t < 1 && u > 0 && u < 1 ? [t, u] : null;
  };
  const at = (arr, j, u) => arr[j - 1] + (arr[j] - arr[j - 1]) * u;
  const offAt = (w, j, t) => at(w.keys.map((k) => nodes.get(k).offset), j, t);

  let raised = 0;
  let capped = 0;
  let skipped = 0;
  const caps = new Map();
  for (let round = 0; round < 3; round++) {
    const reqs = new Map();
    const want = (k, v) => {
      if (v > nodes.get(k).offset + 0.2) reqs.set(k, Math.max(reqs.get(k) ?? -Infinity, v));
    };
    let newCaps = 0;
    const capAt = (k, v) => {
      if (v < (caps.get(k) ?? Infinity) - 0.2) {
        caps.set(k, v);
        newCaps++;
      }
    };
    ways.forEach((w, wi) => {
      if (w.cut) return;
      const offs = w.keys.map((k) => nodes.get(k).offset);
      for (let j = 1; j < w.pts.length; j++) {
        const a0 = w.pts[j - 1];
        const a1 = w.pts[j];
        const cells = new Set();
        for (let x = Math.floor((Math.min(a0[1], a1[1]) * MX) / CC); x <= Math.floor((Math.max(a0[1], a1[1]) * MX) / CC); x++) {
          for (let y = Math.floor((Math.min(a0[0], a1[0]) * MY) / CC); y <= Math.floor((Math.max(a0[0], a1[0]) * MY) / CC); y++) cells.add(`${x},${y}`);
        }
        const ends = [w.keys[j - 1], w.keys[j]];
        const visit = (grid, list, fn) => {
          const seen = new Set();
          for (const c of cells) {
            for (const [li, k] of grid.get(c) ?? []) {
              if (seen.has(`${li}/${k}`)) continue;
              seen.add(`${li}/${k}`);
              const hit = cross(a0, a1, list[li].pts[k - 1], list[li].pts[k]);
              if (hit) fn(list[li], li, k, hit[0], hit[1]);
            }
          }
        };
        const point = (t) => [a0[0] + (a1[0] - a0[0]) * t, a0[1] + (a1[1] - a0[1]) * t];
        const raise = (top, clear, g, off) => {
          const v = top + clear + GIRDER_EXP + MARGIN - g - EXP_LIFT;
          if (v - off > MAX_RAISE) {
            skipped++;
            return;
          }
          for (const k of ends) want(k, v);
        };
        // 線路
        visit(railGrid, rails, (r, li, k, t, u) => {
          const [lat, lon] = point(t);
          const g = ground(lat, lon, SMOOTH.exp);
          const off = offs[j - 1] + (offs[j] - offs[j - 1]) * t;
          const top = ground(lat, lon, SMOOTH.rail) + RAIL_LIFT + at(r.rel, k, u);
          const expTop = g + off + EXP_LIFT;
          if (expTop < top - 1) {
            // 下をくぐる：路面が線路の桁の下 CLEAR_ROAD m より下。地面より下になるなら上を越える
            const c = top - GIRDER_RAIL - CLEAR_ROAD - MARGIN - g - EXP_LIFT;
            if (c >= 0) {
              if (off > c + 0.2) for (const key of ends) capAt(key, c);
              return;
            }
          }
          raise(top, CLEAR_RAIL, g, off);
        });
        // ほかの高速道路（番号の大きい方とだけ見る。上になる方を上げる）
        visit(expGrid, ways, (o, oi, k, t, u) => {
          if (oi <= wi || o.cut) return;
          const [lat, lon] = point(t);
          const g = ground(lat, lon, SMOOTH.exp);
          const off = offs[j - 1] + (offs[j] - offs[j - 1]) * t;
          const oOff = offAt(o, k, u);
          // 同じくらいの高さなら、layer の高い方・本線の方を上にする
          const meUp = Math.abs(off - oOff) > 1 ? off > oOff : w.layer !== o.layer ? w.layer > o.layer : w.link !== o.link ? !w.link : off >= oOff;
          if (meUp) raise(g + oOff + EXP_LIFT, CLEAR_ROAD, g, off);
          else {
            const v = g + off + EXP_LIFT + CLEAR_ROAD + GIRDER_EXP + MARGIN - g - EXP_LIFT;
            if (v - oOff > MAX_RAISE) skipped++;
            else for (const key of [o.keys[k - 1], o.keys[k]]) want(key, v);
          }
        });
        // 一般道の橋（跨道橋）の下：高速道路が高架でなければ、橋の下に空きが残るまで下げる（橋の側は build-road-heights.mjs が上げる）
        visit(bridgeGrid, roadBridges, (r, li, k, t, u) => {
          const [lat, lon] = point(t);
          const g = ground(lat, lon, SMOOTH.exp);
          const off = offs[j - 1] + (offs[j] - offs[j - 1]) * t;
          if (off >= 4) return;
          const along = Math.min(1, Math.max(0, at(r.s, k, u) / r.total));
          const deck = ground(...r.a, SMOOTH.road) * (1 - along) + ground(...r.b, SMOOTH.road) * along;
          if (g + off + EXP_LIFT > deck + 2) return;
          // 下げきれない分は橋の側で上げる
          const c = Math.max(-MAX_DIP, deck - 1.8 - CLEAR_ROAD - MARGIN - g - EXP_LIFT);
          if (c >= off - 0.2) return;
          for (const key of ends) capAt(key, c);
        });
        // 地上の一般道（高速道路が地上・掘割でなく上を通る所）
        visit(roadGrid, roads, (r, li, k, t, u) => {
          const [lat, lon] = point(t);
          const g = ground(lat, lon, SMOOTH.exp);
          const off = offs[j - 1] + (offs[j] - offs[j - 1]) * t;
          const top = ground(lat, lon, SMOOTH.road) + (ROAD_LIFT[r.cls] ?? 0.3) + (r.lift ? at(r.lift, k, u) : 0);
          if (g + off + EXP_LIFT < top - 1) return;
          raise(top, CLEAR_ROAD, g, off);
        });
      }
    });
    if (reqs.size === 0 && newCaps === 0) break;
    for (const [k, v] of reqs) {
      nodes.get(k).base = Math.max(nodes.get(k).base, v);
      crossMin.set(k, Math.max(crossMin.get(k) ?? -Infinity, v));
    }
    raised += reqs.size;
    capped += newCaps;
    // 上限を勾配 GRADE で広げる
    capBound = new Map(caps);
    const queue = [...caps].map(([k, v]) => [v, k]);
    while (queue.length > 0) {
      queue.sort((a, b) => b[0] - a[0]);
      const [v, k] = queue.pop();
      if (v > capBound.get(k)) continue;
      for (const [nk, d] of nodes.get(k).edges) {
        const h = v + GRADE * d;
        if (h < (capBound.get(nk) ?? Infinity)) {
          capBound.set(nk, h);
          queue.push([h, nk]);
        }
      }
    }
    computeHeights();
  }
  // ---- ならす：坂の始まり・終わりの折れ目を曲線にする ----
  // 隣の点との平均を何度か取る（点の間は約 DENSIFY m）。坂の起点は動かさず、交わる所の下限・上限は毎回守る
  for (let iter = 0; iter < SMOOTH_ITER; iter++) {
    const next = new Map();
    for (const [k, n] of nodes) {
      if (anchors.has(k)) continue;
      let sum = n.offset * 2;
      let wsum = 2;
      for (const [nk] of n.edges) {
        sum += nodes.get(nk).offset;
        wsum++;
      }
      let v = sum / wsum;
      if (crossMin.has(k)) v = Math.max(v, crossMin.get(k));
      if (capBound.has(k)) v = Math.min(v, capBound.get(k));
      if (ceilSteep.has(k)) v = Math.min(v, ceilSteep.get(k));
      next.set(k, v);
    }
    for (const [k, v] of next) nodes.get(k).offset = v;
  }
  console.log(`crossings: raised ${raised} points, capped ${capped} points under viaducts, skipped ${skipped}`);
}
console.log(`levelled ${fixed.size} points where lanes in the same direction overlap`);


// 描く時の左右の隣（高さをそろえた後）。join の値に「譲る（重なる所で自分の路面を切る）」を足す
{
  const found = neighbors(SAME_LEVEL, MEDIAN_LEVEL);
  // 道に沿ってならす：隣のある区間の間の短い途切れは埋め、短すぎる区間は外す。すき間は前後でならす
  ways.forEach((w, wi) => {
    const along = [0];
    for (let i = 1; i < w.xy.length; i++) along.push(along[i - 1] + Math.hypot(w.xy[i][0] - w.xy[i - 1][0], w.xy[i][1] - w.xy[i - 1][1]));
    for (const side of [1, -1]) {
      const list = found[wi].map((b) => b[side]);
      const kindOf = (n) => (n ? n.kind : 0);
      // 区間（同じ種類の続き）に分ける
      const runs = [];
      for (let i = 0; i < list.length; i++) {
        const k = kindOf(list[i]);
        if (runs.length && runs[runs.length - 1].k === k) runs[runs.length - 1].end = i;
        else runs.push({ k, start: i, end: i });
      }
      const len = (r) => along[r.end] - along[r.start];
      // 両側が同じ種類の隣で挟まれた短い途切れ（隣無し）は、その種類で埋める
      for (let r = 1; r < runs.length - 1; r++) {
        const run = runs[r];
        if (run.k !== 0 || runs[r - 1].k !== runs[r + 1].k || len(run) > FILL_SHORT) continue;
        const a = list[runs[r - 1].end];
        const b = list[runs[r + 1].start];
        for (let i = run.start; i <= run.end; i++) {
          const t = (along[i] - along[run.start - 1]) / (along[run.end + 1] - along[run.start - 1] || 1);
          list[i] = { ...a, gap: a.gap + (b.gap - a.gap) * t };
        }
      }
      // 短すぎる隣の区間は外す（道の端の点だけ拾った、などのちらつき）
      for (const run of runs) {
        if (run.k === 0 || len(run) >= DROP_SHORT) continue;
        const touchesEnd = run.start === 0 || run.end === list.length - 1;
        if (touchesEnd && run.end > run.start) continue;
        for (let i = run.start; i <= run.end; i++) if (kindOf(list[i]) === run.k) list[i] = null;
      }
      // すき間をならす（同じ種類が続く所だけ）
      const gaps = list.map((n) => n?.gap);
      for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        let sum = 0;
        let cnt = 0;
        for (let j = i; j >= 0 && along[i] - along[j] <= SMOOTH_GAP && kindOf(list[j]) === list[i].kind; j--) (sum += gaps[j]), cnt++;
        for (let j = i + 1; j < list.length && along[j] - along[i] <= SMOOTH_GAP && kindOf(list[j]) === list[i].kind; j++) (sum += gaps[j]), cnt++;
        list[i] = { ...list[i], gap: sum / cnt };
      }
      list.forEach((n, i) => (found[wi][i] = { ...found[wi][i], [side]: n }));
    }
  });
  // 分離帯は両側にそろえる：ある道が「逆向きの隣」と判定した点では、相手の道の向かい合う点にも同じすき間の分離帯を付ける
  // （すき間が MEDIAN_GAP に近いと、ならした後に片側の道だけ判定が残り、反対側は壁高欄だけになって間に溝が開いていた）
  {
    /** 相手の道 → 点の番号 → { 側, すき間, 判定した道 } */
    const marks = new Map();
    ways.forEach((w, wi) => {
      found[wi].forEach((best, i) => {
        for (const side of [1, -1]) {
          const n = best[side];
          if (!n || n.kind !== -1) continue;
          const o = ways[n.oi];
          // 相手の道の一番近い点と、その点から見てこちらがどちら側か
          let j = 0;
          let bestD = Infinity;
          o.xy.forEach(([x, y], k) => {
            const d = (x - w.xy[i][0]) ** 2 + (y - w.xy[i][1]) ** 2;
            if (d < bestD) (bestD = d), (j = k);
          });
          const a = o.xy[Math.max(0, j - 1)];
          const b = o.xy[Math.min(o.xy.length - 1, j + 1)];
          const across = -(w.xy[i][0] - o.xy[j][0]) * (b[1] - a[1]) + (w.xy[i][1] - o.xy[j][1]) * (b[0] - a[0]);
          const oside = across > 0 ? 1 : -1;
          if (!marks.has(n.oi)) marks.set(n.oi, new Map());
          const m = marks.get(n.oi);
          if (!m.has(j)) m.set(j, { side: oside, gap: n.gap, oi: wi, oh: w.h[i] });
        }
      });
    });
    let added = 0;
    for (const [oi, m] of marks) {
      const js = [...m.keys()].sort((x, y) => x - y);
      const set = (j, mark) => {
        const cur = found[oi][j][mark.side];
        if (cur && cur.kind === -1) return;
        // 同じ向きの道とつながっている側はそのまま
        if (cur && cur.kind === 1) return;
        found[oi][j] = { ...found[oi][j], [mark.side]: { oi: mark.oi, gap: mark.gap, kind: -1, oh: mark.oh } };
        added++;
      };
      js.forEach((j, k) => {
        const mark = m.get(j);
        set(j, mark);
        // 相手の点の間引きで飛んだ点（3点まで）も埋める
        const next = js[k + 1];
        if (next !== undefined && next - j <= 3 && m.get(next).side === mark.side) {
          for (let t = j + 1; t < next; t++) set(t, mark);
        }
      });
    }
    console.log(`medians mirrored to ${added} points on the other carriageway`);
  }
  let joined = 0;
  let medians = 0;
  ways.forEach((w, wi) => {
    w.left = [];
    w.right = [];
    found[wi].forEach((best) => {
      for (const [side, list] of [
        [1, w.left],
        [-1, w.right],
      ]) {
        const n = best[side];
        if (!n) list.push(0);
        else if (n.kind === 1) {
          joined++;
          list.push(encodeJoin(n.gap, outranks(n.oi, wi)));
        } else {
          medians++;
          list.push(-(1 + Math.round(Math.max(0, n.gap) * 10)));
        }
      }
    });
  });
  console.log(`sides: ${joined} joined to a lane in the same direction, ${medians} next to the opposite direction`);
}
/** 同じ向きの隣：1 + 譲る(0/1) × 1000 + (すき間 + 50) × 10。すき間は負（重なり）も -50m まで */
function encodeJoin(gap, yields) {
  return 1 + (yields ? 1000 : 0) + Math.round((Math.max(-50, Math.min(JOIN_GAP, gap)) + 50) * 10);
}

// ---- タイルに分けて書き出す（線分の中点が入るタイル） ----
const tiles = new Map();
const tile = (k) => {
  if (!tiles.has(k)) tiles.set(k, { w: [], x: noPier.get(k) ?? [] });
  return tiles.get(k);
};
for (const w of ways) {
  let run = null;
  const flush = () => {
    if (!run || run.idx.length < 2) return;
    tile(run.key).w.push([
      w.link,
      w.lanes,
      w.cut ? 1 : 0,
      w.name,
      encode(run.idx.map((i) => w.pts[i])),
      run.idx.map((i) => Math.round(nodes.get(w.keys[i]).offset * 10)),
      run.idx.map((i) => w.left[i]),
      run.idx.map((i) => w.right[i]),
    ]);
  };
  for (let k = 1; k < w.pts.length; k++) {
    const t = tileOf((w.pts[k - 1][0] + w.pts[k][0]) / 2, (w.pts[k - 1][1] + w.pts[k][1]) / 2);
    if (!run || run.key !== t) {
      flush();
      run = { key: t, idx: [k - 1] };
    }
    run.idx.push(k);
  }
  flush();
}
await rm(OUT_DIR, { recursive: true, force: true });
let bytes = 0;
for (const [k, data] of tiles) {
  const [x, y] = k.split('/');
  await mkdir(new URL(`${x}/`, OUT_DIR), { recursive: true });
  const json = JSON.stringify(data);
  bytes += json.length;
  await writeFile(new URL(`${x}/${y}.json`, OUT_DIR), json);
}
const elevatedPts = [...nodes.values()].filter((n) => n.offset > 3).length;
console.log(
  `${ways.length} ways, ${nodes.size} points (${elevatedPts} elevated), ${pinned.size} ends pinned to the ground → ${tiles.size} tiles, ${(bytes / 1e6).toFixed(2)} MB`,
);
