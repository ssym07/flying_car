// 道路の橋の高さ（立体交差の空き）と、橋へ上がる坂を決めて public/roads/15 に書き込む。
// 使い方: node scripts/build-road-heights.mjs（fetch-road-network.mjs・build-rail-heights.mjs・build-expressways.mjs の後に実行。何度実行してもよい）
//
// 方針：
// - 交差点から交差点までのひと続きの道（タイルの境目・橋の区間の切れ目を越えてつなぐ）ごとに、高さの形を 1 本で決める。
//   橋が何本かの区間に分かれていても、継ぎ目で地面まで下がらない
// - 基本の形：橋は両端の地面を結んだ線に小さな反り、橋でない所は均した地面
// - 道路の橋が上を通るもの（地上の道路・地上の線路・地上の高速道路）：桁の下に CLEAR_ROAD m（線路は CLEAR_RAIL m）の空きを取る高さ以上
// - 道路の橋が下をくぐるもの（高架の線路・モノレール・高架の高速道路）：路面がその桁の下 CLEAR_ROAD m より下（基本の形より下げはしない）
// - 川：橋の中ほど（両端 15% を除く）は水面から WATER_CLEAR m（短い橋は長さに応じて低く、WATER_CLEAR_SHORT m まで）。
//   これは橋の中だけで満たす（つながる道は上げない。続いた橋は継ぎ目で下げない）
// - 上の条件を勾配 GRADE の坂で満たす。橋の中で上がりきらなければ、つながる道（交差点の手前 JUNCTION_MARGIN m まで）を坂にして上げる
//   （地形は描画側で道の高さにそろうので、盛土になる）。それでも足りない時だけ勾配 GRADE_STEEP まで急にする。最後に SMOOTH m の幅でならして、坂の始まりと終わりをなめらかにする
//
// 出力（道路のタイルに足す）:
// - 橋：橋の情報の [8] に、各点の「橋全体の両端の地面を結んだ線」からの高さ（0.1m 単位）
// - 橋でない道：[6] に、各点の地面からの持ち上げ（0.1m 単位）。持ち上げが無ければ書かない
// - 坂の形を表せるよう、橋と持ち上げた道は点を DENSIFY m おきに補う（交差点の点の番号も付け直す）
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { prepareDem, smoothGround, heightAt } from './lib/dem.mjs';
import { regionPath } from './lib/region.mjs';

const ROAD_DIR = regionPath('public/roads/15/');
const RAIL_DIR = regionPath('public/rail-tracks/15/');
const EXP_DIR = regionPath('public/expressways/15/');

/** 坂の勾配の上限 */
const GRADE = 0.06;
/** 交差点が近くて GRADE では上がりきらない時の勾配の上限 */
const GRADE_STEEP = 0.1;
/** 桁の下の空き (m)：道路・高速道路の上、線路の上（車両と架線） */
const CLEAR_ROAD = 4.7;
const CLEAR_RAIL = 5.2;
/** ならしで頂上が少し下がる分の余裕 (m) */
const MARGIN = 0.5;
/** 桁の厚さ (m)：道路の橋（config の BRIDGES.girderDepth）、線路の高架（RAILWAYS.viaductDepth）、高速道路（EXPRESSWAYS.girderDepth） */
const GIRDER_ROAD = 1.8;
const GIRDER_RAIL = 1.6;
const GIRDER_EXP = 2.2;
/** 路面を地面・中心線から浮かせる高さ (m)：道路の種別ごと（ROADS.classes の lift）、線路（RAILWAYS.lift）、高速道路（EXPRESSWAYS.lift） */
const ROAD_LIFT = [0.45, 0.35, 0.25];
const RAIL_LIFT = 0.3;
const EXP_LIFT = 0.35;
/** これより高い（地面から m）線路・高速道路は高架とみなし、道路の橋はその下をくぐる */
const ELEVATED = 4;
/** 上を越えるために上げる高さの上限 (m)。これより多いのは食い違いとして飛ばす（高速道路の側で直す） */
const MAX_RAISE = 12;
/** 川：水面の高さ (m) と、橋の中ほどの水面からの高さ (m)。LONG_BRIDGE m より短い橋は短い方 */
const WATER_SURFACE = 0.8;
const WATER_CLEAR = 7;
const WATER_CLEAR_SHORT = 2.8;
/** 短い橋の水面からの高さ：1m + 長さ × これ（WATER_CLEAR_SHORT まで）。小川・水路の短い橋はほぼ平らにする */
const WATER_CLEAR_PER_M = 0.03;
const LONG_BRIDGE = 60;
/** 橋の反り：長さに対する割合と最大 (m)（勾配が GRADE を超えないようにもする） */
const CAMBER_RATIO = 0.03;
const MAX_CAMBER = 3;
/** 橋の端からこの距離 (m) 以内で交わる地上の道は数えない（橋の端の交差点が少しずれているだけのもの） */
const END_SKIP = 4;
/** 交差とみなす向きの違い（これより平行に近いものは並んで走っているだけ） */
const MIN_ANGLE = (20 * Math.PI) / 180;
/** 坂を交差点の面にかけない：交差点の手前のこの距離 (m) は持ち上げない */
const JUNCTION_MARGIN = 20;
/** 高さの形を求める間隔 (m)、ならしの半分の幅 (m)、書き出す点の間隔 (m) */
const STEP = 2;
const SMOOTH = 12;
const DENSIFY = 8;
/** 地面を均す半径 (m)：道路（ROADS.smoothRadius）・線路（RAILWAYS.smoothRadius）・高速道路（EXPRESSWAYS.smoothRadius） */
const SMOOTH_ROAD = 24;
const SMOOTH_RAIL = 60;
const SMOOTH_EXP = 80;

const K = Math.PI / 180;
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
const keyOf = (p) => `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)}`;
async function readTiles(dir) {
  const out = [];
  for (const x of await readdir(dir).catch(() => [])) {
    for (const f of await readdir(new URL(`${x}/`, dir))) {
      if (!f.endsWith('.json')) continue;
      out.push({ x, y: f.replace('.json', ''), data: JSON.parse(await readFile(new URL(`${x}/${f}`, dir), 'utf8')) });
    }
  }
  return out;
}

const roadTiles = await readTiles(ROAD_DIR);
const railTiles = await readTiles(RAIL_DIR);
const expTiles = await readTiles(EXP_DIR);
// 地形：道のタイルとそのまわり（均す範囲がタイルの外へ出る）
const demKeys = new Set();
for (const { x, y } of roadTiles) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) demKeys.add(`${+x + dx}/${+y + dy}`);
await prepareDem(demKeys);

const lat0 = roadTiles.length > 0 ? decode(roadTiles[0].data.w[0]?.[3] ?? [0, 0])[0][0] : 35;
const MX = 111320 * Math.cos(lat0 * K);
const MY = 110950;
const dist = (a, b) => Math.hypot((a[0] - b[0]) * MY, (a[1] - b[1]) * MX);
const groundCache = new Map();
const ground = (lat, lon, radius) => {
  const k = `${radius}:${Math.round(lat * 2e5)},${Math.round(lon * 2e5)}`;
  let v = groundCache.get(k);
  if (v === undefined) groundCache.set(k, (v = smoothGround(lat, lon, radius) ?? heightAt(lat, lon) ?? 0));
  return v;
};

// ---- 道（タイルごとの区間）。前に書いた結果は消してから作り直す ----
const pieces = [];
for (const tile of roadTiles) {
  tile.data.w.forEach((w, index) => {
    w.length = Math.min(w.length, 6);
    if (w[5]) w[5].length = Math.min(w[5].length, 8);
    const pts = decode(w[3]);
    if (pts.length < 2) return;
    const s = [0];
    for (let i = 1; i < pts.length; i++) s.push(s[i - 1] + dist(pts[i - 1], pts[i]));
    pieces.push({ tile, index, w, cls: w[0], pts, s, bridge: w[5] || null, a: keyOf(pts[0]), b: keyOf(pts.at(-1)) });
  });
}
// 点の次数（端は 1、途中の点は 2 と数える）。2 なら道がそのまま続く
const ends = new Map();
for (const [id, p] of pieces.entries()) {
  for (const [end, k] of [[0, p.a], [1, p.b]]) {
    if (!ends.has(k)) ends.set(k, []);
    ends.get(k).push([id, end]);
  }
}
const degree = new Map([...ends].map(([k, list]) => [k, list.length]));
for (const p of pieces) {
  for (let i = 1; i + 1 < p.pts.length; i++) {
    const k = keyOf(p.pts[i]);
    if (degree.has(k)) degree.set(k, degree.get(k) + 2);
  }
}

// ---- 交わりを探す線分の格子 ----
const CELL = 50;
const cellOf = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
function makeGrid(lines) {
  const grid = new Map();
  lines.forEach((line, li) => {
    for (let i = 0; i + 1 < line.pts.length; i++) {
      const a = line.pts[i];
      const b = line.pts[i + 1];
      const x0 = Math.floor((Math.min(a[1], b[1]) * MX) / CELL);
      const x1 = Math.floor((Math.max(a[1], b[1]) * MX) / CELL);
      const y0 = Math.floor((Math.min(a[0], b[0]) * MY) / CELL);
      const y1 = Math.floor((Math.max(a[0], b[0]) * MY) / CELL);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const k = `${x},${y}`;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push([li, i]);
        }
      }
    }
  });
  return grid;
}
/** 線分 a0-a1 と b0-b1 の交点：[a の割合, b の割合]、交わらなければ null。平行に近いものも null */
function intersect(a0, a1, b0, b1) {
  const adx = (a1[1] - a0[1]) * MX;
  const ady = (a1[0] - a0[0]) * MY;
  const bdx = (b1[1] - b0[1]) * MX;
  const bdy = (b1[0] - b0[0]) * MY;
  const den = adx * bdy - ady * bdx;
  if (Math.abs(den) < 1e-9) return null;
  const ex = (b0[1] - a0[1]) * MX;
  const ey = (b0[0] - a0[0]) * MY;
  const t = (ex * bdy - ey * bdx) / den;
  const u = (ex * ady - ey * adx) / den;
  if (t <= 1e-6 || t >= 1 - 1e-6 || u <= 1e-6 || u >= 1 - 1e-6) return null;
  const sin = Math.abs(den) / Math.hypot(adx, ady) / Math.hypot(bdx, bdy);
  if (sin < Math.sin(MIN_ANGLE)) return null;
  return [t, u];
}

const groundRoads = pieces.filter((p) => !p.bridge);
const groundGrid = makeGrid(groundRoads);
const rails = [];
for (const { data } of railTiles) {
  for (const t of data.t) rails.push({ gauge: t[0], pts: decode(t[1]), rel: t[2].map((v) => v / 10), cut: t[3] === 1 });
}
const railGrid = makeGrid(rails);
const exps = [];
for (const { data } of expTiles) {
  for (const w of data.w) exps.push({ pts: decode(w[4]), rel: w[5].map((v) => v / 10), cut: w[2] === 1 });
}
const expGrid = makeGrid(exps);

// ---- ひと続きの道（橋を含むものだけ） ----
const visited = new Set();
/** 区間の端 end（0 か 1）から、そのまま続く次の区間：[id, その区間の入る側の端]。続かなければ null */
function next(id, end) {
  const k = end === 0 ? pieces[id].a : pieces[id].b;
  if (degree.get(k) !== 2) return null;
  const list = ends.get(k);
  if (list.length !== 2) return null;
  const other = list.find(([j, e]) => j !== id || e !== end);
  return other && other[0] !== id ? other : null;
}
const chains = [];
for (const [id, p] of pieces.entries()) {
  if (!p.bridge || visited.has(id)) continue;
  // 先頭までさかのぼってから、後ろへたどる
  let cur = [id, 0];
  const back = new Set([id]);
  for (;;) {
    const n = next(cur[0], cur[1]);
    if (!n || back.has(n[0])) break;
    back.add(n[0]);
    cur = [n[0], 1 - n[1]];
  }
  // cur：[先頭の区間, 鎖の外を向いた端]。そこから反対の端へ進む
  const chain = [];
  let [pid, outEnd] = cur;
  for (;;) {
    if (visited.has(pid)) break;
    visited.add(pid);
    chain.push({ id: pid, rev: outEnd === 1 });
    const n = next(pid, 1 - outEnd);
    if (!n) break;
    [pid, outEnd] = n;
  }
  chains.push(chain);
}

// ---- 鎖ごとに高さの形を決める ----
let crossingsUp = 0;
let crossingsUnder = 0;
let unmet = 0;
const unmetAt = [];
const conflicts = [];
let rampedPieces = 0;
const liftsOf = new Map(); // 区間 id → [各点の鎖の上の距離, 高さの形（関数）]

for (const chain of chains) {
  // 鎖の点と距離。各区間の点の鎖の上の距離を覚える
  const pts = [];
  const cs = [];
  const pieceS = new Map();
  for (const { id, rev } of chain) {
    const p = pieces[id];
    const order = p.pts.map((_, i) => (rev ? p.pts.length - 1 - i : i));
    const base = cs.length > 0 ? cs.at(-1) : 0;
    const local = [];
    for (const [n, i] of order.entries()) {
      const along = base + (rev ? p.s.at(-1) - p.s[i] : p.s[i]);
      local[i] = along;
      if (n === 0 && pts.length > 0) continue;
      pts.push(p.pts[i]);
      cs.push(along);
    }
    pieceS.set(id, local);
  }
  const total = cs.at(-1);
  if (!(total > 1)) continue;
  const n = Math.max(2, Math.ceil(total / STEP) + 1);
  const ds = total / (n - 1);
  // 標本：位置・その区間・区間の中の距離
  const sample = [];
  {
    let seg = 0;
    for (let i = 0; i < n; i++) {
      const sc = i * ds;
      while (seg < pts.length - 2 && cs[seg + 1] < sc) seg++;
      const t = Math.min(1, Math.max(0, (sc - cs[seg]) / Math.max(1e-9, cs[seg + 1] - cs[seg])));
      sample.push([pts[seg][0] + (pts[seg + 1][0] - pts[seg][0]) * t, pts[seg][1] + (pts[seg + 1][1] - pts[seg][1]) * t]);
    }
  }
  /** 鎖の上の距離 sc が区間 id の中のどこか（区間の向きの距離） */
  const pieceAt = [];
  for (const { id, rev } of chain) {
    const local = pieceS.get(id);
    const lo = Math.min(...local);
    const hi = Math.max(...local);
    pieceAt.push({ id, rev, lo, hi, len: pieces[id].s.at(-1) });
  }
  const findPiece = (sc) => pieceAt.find((q) => sc <= q.hi + 1e-6) ?? pieceAt.at(-1);
  // 橋の両端の地面と、基本の形（橋は線 + 反り、それ以外は均した地面）
  const bridgeLine = (bridge, wayS) => {
    const [aLat, aLon, bLat, bLon, length] = bridge;
    const hA = ground(aLat / 1e6, aLon / 1e6, SMOOTH_ROAD);
    const hB = ground(bLat / 1e6, bLon / 1e6, SMOOTH_ROAD);
    const L = Math.max(length, 1);
    const u = Math.min(1, Math.max(0, wayS / L));
    return { line: hA + (hB - hA) * u, u, L };
  };
  const wayS = (q, sc) => {
    const local = q.rev ? q.hi - sc : sc - q.lo;
    return pieces[q.id].bridge[5] + local;
  };
  const floor = new Float64Array(n);
  const need = new Float64Array(n).fill(-Infinity);
  /** 川の上の高さ（橋の中だけで満たす。橋の外の道は上げない） */
  const water = new Float64Array(n).fill(-Infinity);
  const cap = new Float64Array(n).fill(Infinity);
  const isBridge = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const q = findPiece(i * ds);
    const p = pieces[q.id];
    if (p.bridge) {
      const { line, u, L } = bridgeLine(p.bridge, wayS(q, i * ds));
      const rise = Math.min(MAX_CAMBER, L * CAMBER_RATIO, (GRADE * L) / Math.PI);
      floor[i] = line + rise * Math.sin(Math.PI * u);
      isBridge[i] = 1;
      if (u > 0.15 && u < 0.85) water[i] = WATER_SURFACE + (L > LONG_BRIDGE ? WATER_CLEAR : Math.min(WATER_CLEAR_SHORT, 1 + L * WATER_CLEAR_PER_M));
    } else {
      floor[i] = ground(sample[i][0], sample[i][1], SMOOTH_ROAD);
    }
  }
  const debugAt = process.env.DEBUG?.split(',').map(Number);
  const debugChain = debugAt && sample.some((q) => dist(q, debugAt) < 30);
  if (debugChain) console.log('chain', chain.length, 'pieces', total.toFixed(0), 'm', chain.map((e) => (pieces[e.id].bridge ? 'B' : 'g')).join(''));
  // 交わり：橋の区間の線分ごとに
  const checks = [];
  for (const q of pieceAt) {
    const p = pieces[q.id];
    if (!p.bridge) continue;
    const local = pieceS.get(q.id);
    const lift = ROAD_LIFT[p.cls] ?? 0.3;
    for (let i = 0; i + 1 < p.pts.length; i++) {
      const a0 = p.pts[i];
      const a1 = p.pts[i + 1];
      const cells = new Set();
      const x0 = Math.floor((Math.min(a0[1], a1[1]) * MX) / CELL);
      const x1 = Math.floor((Math.max(a0[1], a1[1]) * MX) / CELL);
      const y0 = Math.floor((Math.min(a0[0], a1[0]) * MY) / CELL);
      const y1 = Math.floor((Math.max(a0[0], a1[0]) * MY) / CELL);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) cells.add(`${x},${y}`);
      const seen = new Set();
      const visit = (grid, lines, kind) => {
        for (const c of cells) {
          for (const [li, j] of grid.get(c) ?? []) {
            const sk = `${kind}:${li}:${j}`;
            if (seen.has(sk)) continue;
            seen.add(sk);
            const line = lines[li];
            if (kind === 'road' && chain.some((e) => pieces[e.id] === line)) continue;
            const hit = intersect(a0, a1, line.pts[j], line.pts[j + 1]);
            if (!hit) continue;
            const [t, u] = hit;
            const sc = local[i] + (local[i + 1] - local[i]) * t;
            const ws = p.bridge[5] + p.s[i] + (p.s[i + 1] - p.s[i]) * t;
            const lat = a0[0] + (a1[0] - a0[0]) * t;
            const lon = a0[1] + (a1[1] - a0[1]) * t;
            let top;
            let rel = 0;
            let girder;
            let clear = CLEAR_ROAD;
            if (kind === 'road') {
              if (ws < END_SKIP || ws > p.bridge[4] - END_SKIP) continue;
              top = ground(lat, lon, SMOOTH_ROAD) + (ROAD_LIFT[line.cls] ?? 0.3);
            } else {
              rel = line.rel[j] + (line.rel[j + 1] - line.rel[j]) * u;
              if (kind === 'rail') {
                top = ground(lat, lon, SMOOTH_RAIL) + RAIL_LIFT + rel;
                girder = GIRDER_RAIL;
                clear = CLEAR_RAIL;
                // 掘割の線路は地面より下を通るので、橋は地面から少し上で足りる
                if (line.cut) top -= CLEAR_RAIL;
              } else {
                top = ground(lat, lon, SMOOTH_EXP) + EXP_LIFT + rel;
                girder = GIRDER_EXP;
                if (line.cut) top -= CLEAR_ROAD;
              }
            }
            const k = Math.min(n - 1, Math.max(0, Math.round(sc / ds)));
            if (debugChain) console.log('crossing', kind, 'at', lat.toFixed(6), lon.toFixed(6), 'rel', rel, 'top', top.toFixed(1), 'floor', floor[k].toFixed(1), 'bridge', p.bridge[6], p.bridge[4]);
            // 上下：高架（線路・高速道路）の下をくぐれるならくぐる。くぐれなければ上を越える。
            // 越えるのに MAX_RAISE m より多く上げる所は、地形の均し方の違いなどの食い違いとみなして飛ばす
            const under = top - girder - CLEAR_ROAD - lift - 0.3;
            const over = top + clear + GIRDER_ROAD + MARGIN;
            if (kind !== 'road' && rel >= ELEVATED && under >= floor[k] - 0.5) {
              cap[k] = Math.min(cap[k], under);
              crossingsUnder++;
              checks.push({ k, v: under, under: true });
            } else if (over - floor[k] <= MAX_RAISE && top <= floor[k] + 2) {
              need[k] = Math.max(need[k], over);
              crossingsUp++;
              checks.push({ k, v: over, under: false });
            } else {
              conflicts.push([kind, +lat.toFixed(6), +lon.toFixed(6), +(over - floor[k]).toFixed(1)]);
            }
          }
        }
      };
      visit(groundGrid, groundRoads, 'road');
      visit(railGrid, rails, 'rail');
      visit(expGrid, exps, 'exp');
    }
  }
  // 鎖の両端：交差点の手前 JUNCTION_MARGIN m は持ち上げない（橋の端の交差点は面を作らないので 0 m）
  const endMargin = (end) => {
    const e = end === 0 ? chain[0] : chain.at(-1);
    const p = pieces[e.id];
    const k = (end === 0) !== e.rev ? p.a : p.b;
    if (p.bridge || degree.get(k) === 1) return 0;
    return JUNCTION_MARGIN;
  };
  const m0 = endMargin(0);
  const m1 = endMargin(1);
  const loop = chain.length > 1 && keyOf(pts[0]) === keyOf(pts.at(-1));
  const needLift = Float64Array.from(need, (v, i) => v - floor[i]);
  const capLift = Float64Array.from(cap, (v, i) => v - floor[i]);
  const waterLift = Float64Array.from(water, (v, i) => v - floor[i]);
  /** 続いた橋の中の、橋の端までの距離 (m)。橋でない所は 0 */
  const bridgeDepth = new Float64Array(n);
  {
    let last = loop ? Infinity : 0;
    for (let i = 0; i < n; i++) bridgeDepth[i] = isBridge[i] ? (last = Math.min(last + ds, Infinity)) - ds : (last = 0);
    last = loop ? Infinity : 0;
    for (let i = n - 1; i >= 0; i--) {
      if (!isBridge[i]) last = 0;
      else {
        bridgeDepth[i] = Math.min(bridgeDepth[i], last);
        last += ds;
      }
    }
  }
  /** 勾配 grade で高さの形を作る。満たせない交わりの数も返す */
  const shape = (grade) => {
    // 地面（基本の形）からの持ち上げで広げる：路面の勾配は、地面の勾配 + grade までに収まる
    const spread = (src, sign) => {
      const out = Float64Array.from(src);
      for (let i = 1; i < n; i++) out[i] = sign > 0 ? Math.max(out[i], out[i - 1] - grade * ds) : Math.min(out[i], out[i - 1] + grade * ds);
      for (let i = n - 2; i >= 0; i--) out[i] = sign > 0 ? Math.max(out[i], out[i + 1] - grade * ds) : Math.min(out[i], out[i + 1] + grade * ds);
      return out;
    };
    const up = spread(needLift, 1);
    const low = spread(capLift, -1);
    // 川：続いた橋の中だけ。橋の端（橋でない所との境・鎖の端）から勾配 grade で上げられる分まで
    const wet = spread(waterLift, 1);
    const endCap = (i) => (loop ? Infinity : grade * Math.max(0, Math.min(i * ds - m0, total - i * ds - m1)));
    const raw = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const w = isBridge[i] ? Math.min(wet[i], grade * bridgeDepth[i]) : 0;
      raw[i] = Math.min(Math.max(0, up[i], w), Math.max(0, low[i]), endCap(i));
    }
    // ならす（両端の外は 0）
    const r = Math.max(1, Math.round(SMOOTH / ds));
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) {
        const j = i + k;
        sum += j < 0 || j >= n ? (loop ? raw[(j + n) % n] : 0) : raw[j];
      }
      out[i] = Math.min(sum / (2 * r + 1), endCap(i));
    }
    const miss = checks.filter(({ k, v, under }) => {
      const h = floor[k] + out[k];
      return under ? h > v + 0.3 : h < v - MARGIN - 0.3;
    });
    return { lift: out, miss };
  };
  // ふつうは GRADE。交差点が近くて上がりきらない時だけ GRADE_STEEP まで急にする
  let { lift, miss } = shape(GRADE);
  if (miss.length > 0) ({ lift, miss } = shape(GRADE_STEEP));
  unmet += miss.length;
  for (const { k, v, under } of miss) unmetAt.push([...sample[k], +(under ? floor[k] + lift[k] - v : v - MARGIN - floor[k] - lift[k]).toFixed(1)]);
  // 区間ごとの各点の高さ（鎖の上の距離で補間）
  const liftAt = (sc) => {
    const x = Math.min(n - 1, Math.max(0, sc / ds));
    const i = Math.min(n - 2, Math.floor(x));
    const t = x - i;
    return lift[i] * (1 - t) + lift[i + 1] * t;
  };
  const floorAt = (sc) => {
    const x = Math.min(n - 1, Math.max(0, sc / ds));
    const i = Math.min(n - 2, Math.floor(x));
    const t = x - i;
    return floor[i] * (1 - t) + floor[i + 1] * t;
  };
  for (const q of pieceAt) {
    const local = pieceS.get(q.id);
    const p = pieces[q.id];
    const any = p.bridge || local.some((sc) => liftAt(sc) > 0.05) || (q.hi - q.lo > DENSIFY && liftAt((q.lo + q.hi) / 2) > 0.05);
    if (!any) continue;
    liftsOf.set(q.id, { local, q, liftAt, floorAt });
  }
}

// ---- 書き出し：点を補い、各点の高さを入れる ----
for (const [id, { local, q, liftAt, floorAt }] of liftsOf) {
  const p = pieces[id];
  const newPts = [];
  const newS = [];
  const remap = [];
  for (let i = 0; i < p.pts.length; i++) {
    if (i > 0) {
      const steps = Math.max(1, Math.ceil((p.s[i] - p.s[i - 1]) / DENSIFY));
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        newPts.push([p.pts[i - 1][0] + (p.pts[i][0] - p.pts[i - 1][0]) * t, p.pts[i - 1][1] + (p.pts[i][1] - p.pts[i - 1][1]) * t]);
        newS.push(local[i - 1] + (local[i] - local[i - 1]) * t);
      }
    }
    remap[i] = newPts.length;
    newPts.push(p.pts[i]);
    newS.push(local[i]);
  }
  const w = p.w;
  w[3] = encode(newPts);
  w[4] = w[4].map((i) => remap[i]);
  if (p.bridge) {
    // 橋：両端の地面を結んだ線からの高さ（反り + 持ち上げ）
    const [aLat, aLon, bLat, bLon, length, offset] = p.bridge;
    const hA = ground(aLat / 1e6, aLon / 1e6, SMOOTH_ROAD);
    const hB = ground(bLat / 1e6, bLon / 1e6, SMOOTH_ROAD);
    const L = Math.max(length, 1);
    let along = 0;
    p.bridge[8] = newS.map((sc, i) => {
      if (i > 0) along += dist(newPts[i - 1], newPts[i]);
      const u = Math.min(1, Math.max(0, (offset + along) / L));
      return Math.round((floorAt(sc) + liftAt(sc) - (hA + (hB - hA) * u)) * 10);
    });
    // [6] 名前・[7] 跨線橋の高さ（build-rail-heights.mjs。[8] があれば使わない）の空きを埋める
    if (p.bridge[6] === undefined || p.bridge[6] === null) p.bridge[6] = '';
    if (p.bridge[7] === undefined || p.bridge[7] === null) p.bridge[7] = 0;
  } else {
    const lifts = newS.map((sc) => Math.round(liftAt(sc) * 10));
    if (lifts.some((v) => v > 0)) {
      w[5] = w[5] || 0;
      w[6] = lifts;
      rampedPieces++;
    }
  }
}
if (process.env.UNMET) await writeFile(process.env.UNMET, JSON.stringify({ unmet: unmetAt, conflicts }));
for (const { x, y, data } of roadTiles) await writeFile(new URL(`${x}/${y}.json`, ROAD_DIR), JSON.stringify(data));
console.log(
  `${chains.length} chains with bridges: ${crossingsUp} crossings to clear, ${crossingsUnder} under viaducts, ${unmet} not met, ${conflicts.length} skipped, ${rampedPieces} ramped road pieces`,
);
