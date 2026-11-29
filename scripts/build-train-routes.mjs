// 電車の走る道（路線ごと）を作る：public/train-routes.json（大阪などは public/<地域>/train-routes.json）。src/world/Trains.ts が読む。
// 使い方: REGION=kanto node scripts/build-train-routes.mjs（fetch-railways.mjs・fetch-route-map.mjs の後に実行）
// データ: © OpenStreetMap contributors (ODbL)
//
// - 路線と駅の並びは路線図（public/route-map.json）のもの。線路の形は fetch-railways.mjs が取った区画のキャッシュ
//   （data/cache/railways。名前などのタグ付き）から、トンネルの外の線路（側線・車庫の線は除く）をつないだ網にする
// - 隣の駅どうしを、網の上の最短の道で結ぶ。次の区間は前の区間で着いた線路の点から続ける（上下線の線路を行き来しない）。
//   行きと帰りを別に作り、帰りは行きの線路を少し長く数えて、並んだ反対向きの線路を通りやすくする。その路線の名前の線路（「JR山手線」なら「山手線」）は短く、
//   ほかの路線の線路は長く数えて、なるべく自分の線路を通る（並んで走る京浜東北線と山手線を取り違えない）
// - 停車位置：駅ごとに、道のすぐ横（PLATFORM_NEAR m 以内）にあるその駅のホーム（public/station-roofs のホームの面）を探し、
//   ホームの真ん中を道に下ろした所を停車位置にする（列車の真ん中をそこに止める）。ホームが見つからない駅は、駅の点に近い道の点のまま
// - 道の見つからない区間（地下・トンネル）は、駅と駅をまっすぐ結んで「見えない区間」にする（電車はそこを通る間は描かない）
//
// 出力: { lines: [{ n: 路線名（急行は「〇〇（急行）」）, c: 色, k: 種類, d: 向き（0 = 駅の並びの順、1 = 逆）, loop: 環状なら 1, x: 急行なら 1, p: [緯度, 経度, ...（1e-6度、先頭以外は差分）],
//         st: [[駅名, 点の番号], ...], g: [[見えない区間の始めの点, 終わりの点], ...] }] }
// - 路面電車の系統（SETTINGS.tramRoutes の地域。fetch-trams.mjs がキャッシュに取った、行きと帰りが別のリレーション）は、
//   リレーションの線路の並びをそのまま道にし、停留場を道に下ろした所に止める（路線図には出さない）
// 種類：train（JR・私鉄）・express（特急・快速。北海道の SETTINGS.trainLines）・subway（地下鉄の地上区間）・shinkansen・monorail・agt（新交通）・tram（路面電車・小さな電車）
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { BOUNDS, REGION_ID, regionPath, SETTINGS } from './lib/region.mjs';

const CACHE_DIR = new URL('../data/cache/railways/', import.meta.url);
const OUT = regionPath('public/train-routes.json');
/** 駅を線路に当てはめる距離 (m) */
const SNAP = 350;
/** ほかの路線の線路・渡り線・側線の長さの数え方（倍） */
const OTHER_LINE = 1.6;
const CROSSOVER = 3;
const SIDING = 2.5;
/** 駅で隣の線路に乗り換える時に足す長さ (m) */
const JUMP = 400;
/** 間引きの許容 (m) */
const SIMPLIFY = 0.4;

const route = JSON.parse(await readFile(regionPath('public/route-map.json'), 'utf8'));
/** 道の中心線からホームの真ん中までの距離の上限 (m)。島式ホームの幅の半分 + 線路の間を見込む */
const PLATFORM_NEAR = 12;

// ---- ホーム（駅の名前 → ホームの真ん中の [緯度, 経度] と長さ） ----
const stationList = JSON.parse(await readFile(regionPath('src/data/stations.json'), 'utf8'));
const platforms = new Map();
{
  const ROOFS = regionPath('public/station-roofs/15/');
  for (const x of await readdir(ROOFS).catch(() => [])) {
    for (const f of await readdir(new URL(`${x}/`, ROOFS))) {
      for (const [kind, , station, coords] of JSON.parse(await readFile(new URL(`${x}/${f}`, ROOFS), 'utf8'))) {
        if (kind !== 2 || !stationList[station]) continue;
        let lat = 0;
        let lon = 0;
        const ring = [];
        for (let i = 0; i < coords.length; i += 2) {
          lat += coords[i];
          lon += coords[i + 1];
          ring.push([lat / 1e6, lon / 1e6]);
        }
        if (ring.length < 3) continue;
        const c = ring.reduce((a, p) => [a[0] + p[0] / ring.length, a[1] + p[1] / ring.length], [0, 0]);
        const name = stationList[station].name;
        if (!platforms.has(name)) platforms.set(name, []);
        platforms.get(name).push(c);
      }
    }
  }
}

// ---- 線路の網 ----
const ways = new Map();
for (const f of await readdir(CACHE_DIR)) {
  const [s, w, n, e] = f.replace(/\.json$/, '').split(',').map(Number);
  if (n < BOUNDS[0] - 0.02 || s > BOUNDS[2] + 0.02 || e < BOUNDS[1] - 0.02 || w > BOUNDS[3] + 0.02) continue;
  const elements = JSON.parse(await readFile(new URL(f, CACHE_DIR), 'utf8'));
  for (const el of Array.isArray(elements) ? elements : (elements.elements ?? [])) {
    if (el.type === 'way' && el.geometry && el.geometry.length >= 2) ways.set(el.id, el);
  }
}

const K = Math.PI / 180;
const COS = Math.cos(((BOUNDS[0] + BOUNDS[2]) / 2) * K);
const meters = (la1, lo1, la2, lo2) => Math.hypot((la1 - la2) * 110950, (lo1 - lo2) * 111320 * COS);

/** 点（緯度経度を 1e-7 度で丸めた値で同じ点にする） */
const nodeIndex = new Map();
const nodeLat = [];
const nodeLon = [];
/** 隣の点：[点, 長さ (m), 線路の番号] */
const adj = [];
const wayList = [];
const nodeOf = (lat, lon) => {
  const key = `${Math.round(lat * 1e7)},${Math.round(lon * 1e7)}`;
  let i = nodeIndex.get(key);
  if (i === undefined) {
    i = nodeLat.length;
    nodeIndex.set(key, i);
    nodeLat.push(lat);
    nodeLon.push(lon);
    adj.push([]);
  }
  return i;
};
for (const way of ways.values()) {
  const t = way.tags ?? {};
  if (t.service === 'yard' || t.service === 'spur') continue;
  const w = wayList.length;
  wayList.push({
    name: t.name ?? '',
    service: t.service ?? '',
    monorail: t.railway === 'monorail',
    gauge: parseInt(t.gauge ?? '1067', 10) || 1067,
  });
  const g = way.geometry;
  let prev = nodeOf(g[0].lat, g[0].lon);
  for (let k = 1; k < g.length; k++) {
    const cur = nodeOf(g[k].lat, g[k].lon);
    if (cur === prev) continue;
    const d = meters(g[k - 1].lat, g[k - 1].lon, g[k].lat, g[k].lon);
    adj[prev].push([cur, d, w]);
    adj[cur].push([prev, d, w]);
    prev = cur;
  }
}

// 点の格子（駅に近い点を探す）
const CELL = 0.002;
const grid = new Map();
nodeLat.forEach((lat, i) => {
  if (adj[i].length === 0) return;
  const key = `${Math.floor(lat / CELL)},${Math.floor(nodeLon[i] / CELL)}`;
  if (!grid.has(key)) grid.set(key, []);
  grid.get(key).push(i);
});

// ---- 路線名と線路の名前の照合 ----
const STRIP = /JR|ＪＲ|東京メトロ|都営|東急電鉄|東急|京王電鉄|小田急電鉄|西武鉄道|東武鉄道|京成電鉄|京浜急行電鉄|相模鉄道|横浜市営地下鉄|Osaka Metro|大阪市営地下鉄|Subway|神戸市営地下鉄|京都市営地下鉄|近畿日本鉄道|阪急電鉄|阪神電気鉄道|南海電気鉄道|京阪電気鉄道|山陽電気鉄道|電鉄|鉄道|本線|各駅|線|\(.*?\)|（.*?）|[\s・]/g;
const bigrams = (s) => {
  const t = s.replace(STRIP, '');
  const out = new Set();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  if (t.length === 1) out.add(t);
  return out;
};
const wayGrams = wayList.map((w) => bigrams(w.name));
/** 線路の名前がこの路線のものか（路線名の 2 文字の組の 6 割以上が線路の名前にある、または逆） */
function matcher(lineName) {
  // 「中央・総武緩行線」は「中央緩行線」「総武緩行線」のどちらにも当てはまるよう、・で分けた名前も見る
  const names = [lineName, ...lineName.split(/[・／/]/).filter((p) => p.length >= 2)];
  const sets = names.map(bigrams).filter((s) => s.size > 0);
  const cache = new Map();
  return (w) => {
    let hit = cache.get(w);
    if (hit !== undefined) return hit;
    const g = wayGrams[w];
    hit = false;
    if (g.size > 0) {
      for (const s of sets) {
        let common = 0;
        for (const x of s) if (g.has(x)) common++;
        if (common / Math.min(s.size, g.size) >= 0.6) {
          hit = true;
          break;
        }
      }
    }
    cache.set(w, hit);
    return hit;
  };
}

function nearNodes(lat, lon) {
  const out = [];
  const r = Math.ceil(SNAP / 111000 / CELL);
  const ci = Math.floor(lat / CELL);
  const cj = Math.floor(lon / CELL);
  for (let i = ci - r; i <= ci + r; i++) {
    for (let j = cj - r; j <= cj + r; j++) {
      for (const n of grid.get(`${i},${j}`) ?? []) {
        const d = meters(lat, lon, nodeLat[n], nodeLon[n]);
        if (d < SNAP) out.push([n, d]);
      }
    }
  }
  return out;
}

/** 駅のまわりの、この路線の線路の点（無ければ、どの線路でも）と駅からの距離 */
function stationNodes(lat, lon, isMine) {
  const near = nearNodes(lat, lon);
  const mine = near.filter(([n]) => adj[n].some(([, , w]) => isMine(w)));
  return mine.length > 0 ? mine : near;
}

/**
 * 最短の道（ダイクストラ）。sources の点から始め、targets（[点, 駅からの距離]）のどれかで終わる。
 * 終わりの点は「道の長さ + 駅からの距離 × 2」がいちばん小さいもの（駅の真ん中に近い所に止まる）。
 * penalty の辺（行きの向きが使った線路）は長く数える。limit より長くなったらあきらめる。点の並びか null
 */
function shortest(sources, targets, isMine, limit, penalty) {
  const goal = new Map(targets.map(([n, d]) => [n, d * 2]));
  const dist = new Map();
  const prev = new Map();
  const heap = [];
  const push = (item) => {
    heap.push(item);
    for (let i = heap.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const [n, d] of sources) {
    dist.set(n, d);
    push([d, n]);
  }
  let best = null;
  let bestCost = Infinity;
  while (heap.length > 0) {
    const [d, n] = pop();
    if (d > (dist.get(n) ?? Infinity)) continue;
    if (d >= bestCost || d > limit) break;
    const g = goal.get(n);
    if (g !== undefined && d + g < bestCost) ((bestCost = d + g), (best = n));
    for (const [nb, len, w] of adj[n]) {
      const info = wayList[w];
      let k = isMine(w) ? 1 : info.service === 'crossover' ? CROSSOVER : info.service === 'siding' ? SIDING : OTHER_LINE;
      if (penalty?.has(edgeKey(n, nb))) k *= 1.4;
      const nd = d + len * k;
      if (nd < (dist.get(nb) ?? Infinity)) {
        dist.set(nb, nd);
        prev.set(nb, n);
        push([nd, nb]);
      }
    }
  }
  if (best === null) return null;
  const out = [best];
  while (prev.has(out[out.length - 1])) out.push(prev.get(out[out.length - 1]));
  return out.reverse();
}
const edgeKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

/** 間引き（ダグラス・ポイカー、m） */
function simplify(pts) {
  if (pts.length <= 2) return pts;
  const [alat, alon] = pts[0];
  const [blat, blon] = pts[pts.length - 1];
  const bx = (blon - alon) * 111320 * COS;
  const by = (blat - alat) * 110950;
  const L = Math.hypot(bx, by) || 1e-9;
  let far = 0;
  let at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const px = (pts[i][1] - alon) * 111320 * COS;
    const py = (pts[i][0] - alat) * 110950;
    const d = Math.abs(bx * py - by * px) / L;
    if (d > far) ((far = d), (at = i));
  }
  if (far <= SIMPLIFY) return [pts[0], pts[pts.length - 1]];
  return [...simplify(pts.slice(0, at + 1)).slice(0, -1), ...simplify(pts.slice(at))];
}

function kindOf(name, monorailShare) {
  if (/新幹線/.test(name)) return 'shinkansen';
  if (/^(特急|快速)/.test(name)) return 'express';
  if (monorailShare > 0.5 || /モノレール/.test(name)) return 'monorail';
  if (/ゆりかもめ|シーサイドライン|ニューシャトル|伊奈線|ディズニーリゾートライン|山口線|舎人ライナー|ニュートラム|南港ポートタウン線|ポートライナー|六甲ライナー/.test(name)) return 'agt';
  if (/世田谷線|荒川線|江ノ島電鉄|江ノ電|阪堺|嵐電|市電/.test(name)) return 'tram';
  if (/メトロ|Metro|Subway|都営|地下鉄|市営/.test(name)) return 'subway';
  return 'train';
}

// ---- 路線ごとの道 ----
const q = (v) => Math.round(v * 1e6);
const out = [];
let segments = 0;
let found = 0;

/**
 * 駅の並びに沿った道。次の区間は前の区間で着いた線路の点から続けて探す（上下線の線路を行き来しない）。
 * 戻り値：点 [緯度, 経度]・各駅の点の番号・見えない区間・使った辺・モノレールの割合
 */
function buildPath(stops, isMine, penalty) {
  const pts = [];
  const st = [];
  const gaps = [];
  const used = new Set();
  let monorail = 0;
  let total = 0;
  let at = null;
  for (let k = 0; k < stops.length; k++) {
    const [sname, slat, slon] = stops[k];
    const targets = stationNodes(slat, slon, isMine);
    if (k === 0) {
      const first = targets.sort((a, b) => a[1] - b[1])[0];
      pts.push(first ? [nodeLat[first[0]], nodeLon[first[0]]] : [slat, slon]);
      st.push([sname, 0]);
      at = first ? first[0] : null;
      continue;
    }
    segments++;
    const [, plat, plon] = stops[k - 1];
    const straight = meters(plat, plon, slat, slon);
    // 前の区間で着いた点から続ける。その線路が反対向き・途中で切れている時のため、前の駅のまわりのほかの線路の点からも
    // 始められるようにする（乗り換えは JUMP m 長く数えるので、ふだんは同じ線路を続ける）
    const around = stationNodes(plat, plon, isMine).map(([n, d]) => [n, d * 2 + (at !== null ? JUMP : 0)]);
    const sources = at !== null ? [[at, 0], ...around.filter(([n]) => n !== at)] : around;
    const path = sources.length > 0 && targets.length > 0 ? shortest(sources, targets, isMine, straight * 2 + 1500, penalty) : null;
    if (path && path.length >= 2) {
      found++;
      if (pts.length > 0 && path[0] !== at) pts.push([nodeLat[path[0]], nodeLon[path[0]]]);
      for (let i = 1; i < path.length; i++) {
        used.add(edgeKey(path[i - 1], path[i]));
        const e = adj[path[i - 1]].find(([nb]) => nb === path[i]);
        if (e && wayList[e[2]].monorail) monorail++;
        total++;
      }
      pts.push(...simplify(path.map((n) => [nodeLat[n], nodeLon[n]])).slice(1));
      at = path[path.length - 1];
    } else {
      // 見えない区間：前の駅の点から、この駅のいちばん近い線路の点（無ければ駅の位置）へまっすぐ
      const start = pts.length - 1;
      const near = targets.sort((a, b) => a[1] - b[1])[0];
      pts.push(near ? [nodeLat[near[0]], nodeLon[near[0]]] : [slat, slon]);
      gaps.push([start, pts.length - 1]);
      at = near ? near[0] : null;
    }
    st.push([sname, pts.length - 1]);
  }
  return { pts, st, gaps, used, monorail: total > 0 ? monorail / total : 0 };
}

/**
 * 停車位置をホームに合わせる：駅ごとに、前後の駅の間の道で、その駅のホームの真ん中にいちばん近い所（PLATFORM_NEAR m 以内）に
 * 点を足して、そこを停車位置にする。見えない区間の点の番号も付け直す
 */
function alignStops(r) {
  const { pts, st, gaps } = r;
  const toXY = ([lat, lon]) => [lon * 111320 * COS, lat * 110950];
  const inserts = [];
  for (let k = 0; k < st.length; k++) {
    const list = platforms.get(st[k][0]);
    if (!list) continue;
    const lo = k > 0 ? st[k - 1][1] : 0;
    const hi = k < st.length - 1 ? st[k + 1][1] : pts.length - 1;
    let best = null;
    for (const c of list) {
      const [cx, cy] = toXY(c);
      for (let j = Math.max(lo, 0); j < Math.min(hi, pts.length - 1); j++) {
        // 見えない区間（まっすぐ結んだ所）には止めない
        if (gaps.some(([a, b]) => j >= a && j < b)) continue;
        const [ax, ay] = toXY(pts[j]);
        const [bx, by] = toXY(pts[j + 1]);
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy || 1e-9;
        const t = Math.min(1, Math.max(0, ((cx - ax) * dx + (cy - ay) * dy) / len2));
        const d = Math.hypot(ax + dx * t - cx, ay + dy * t - cy);
        if (d < PLATFORM_NEAR && (!best || d < best.d)) best = { j, t, d, k };
      }
    }
    if (best) inserts.push(best);
  }
  if (inserts.length === 0) return r;
  // 点を足す（後ろから足すと前の番号がずれない）
  const out = pts.slice();
  const newIndex = pts.map((_, i) => i);
  const stopAt = new Map();
  inserts.sort((a, b) => b.j - a.j || b.t - a.t);
  for (const { j, t, k } of inserts) {
    if (t <= 1e-6) {
      stopAt.set(k, j);
      continue;
    }
    if (t >= 1 - 1e-6) {
      stopAt.set(k, j + 1);
      continue;
    }
    const [alat, alon] = pts[j];
    const [blat, blon] = pts[j + 1];
    out.splice(j + 1, 0, [alat + (blat - alat) * t, alon + (blon - alon) * t]);
    for (let i = j + 1; i < newIndex.length; i++) newIndex[i]++;
    // 後ろから足しているので、これより後ろの駅の番号もずらす
    for (const [kk, idx] of stopAt) if (idx > j) stopAt.set(kk, idx + 1);
    stopAt.set(k, j + 1);
  }
  const map = (i) => newIndex[i];
  return {
    ...r,
    pts: out,
    st: st.map(([name, i], k) => [name, stopAt.has(k) ? stopAt.get(k) : map(i)]),
    gaps: gaps.map(([a, b]) => [map(a), map(b)]),
  };
}

const encode = (pts) => {
  const p = [];
  let plat = 0;
  let plon = 0;
  for (const [lat, lon] of pts) {
    p.push(q(lat) - plat, q(lon) - plon);
    plat = q(lat);
    plon = q(lon);
  }
  return p;
};

/** 特急・観光列車（路線図に路線として入っていることがある）。各駅停車だけ走らせるので除く */
const EXPRESS = /^(こうのとり|サンダーバード|まいづる|みずほ|はるか|くろしお|きのさき|はしだて|スーパーはくと|ひかり|のぞみ|さくら|しらさぎ|しなの|ひだ|南紀|つばめ|ソニック|かもめ|みどり|ハウステンボス|きらめき|有明|九州新幹線)$|観光/;

// 路線図に無い列車（北海道の特急・快速エアポート。SETTINGS.trainLines）を、止まる駅の並びで足す
const stationIndex = new Map(route.stations.map(([name], i) => [name, i]));
const extra = (SETTINGS.trainLines ?? []).map(({ name, colour, stops }) => {
  const ids = stops.map((n) => stationIndex.get(n)).filter((i) => i !== undefined);
  if (ids.length !== stops.length) console.warn(`trainLines の駅が路線図にありません（飛ばします）: ${stops.filter((n) => !stationIndex.has(n)).join(' ')}`);
  return [name, colour, ids];
});

// 急行：乗り換えのある駅（路線図で 2 路線以上が通る駅）と終点にだけ止まる列車を、私鉄と JR の主な路線に足す。
// 各停と同じ道を通り、止まる駅だけを減らす。各停しか走らない路線・地下鉄・環状線・短い路線、特急を別に足す地域（北海道）は除く
const linesAt = new Map();
for (const [, , ids] of route.lines) for (const i of new Set(ids)) linesAt.set(i, (linesAt.get(i) ?? 0) + 1);
const transfer = new Set(route.stations.map((_, i) => i).filter((i) => (linesAt.get(i) ?? 0) >= 2).map((i) => route.stations[i][0]));
const LOCAL_ONLY = /山手線|中央・総武|総武緩行|大阪環状線|熊本電鉄|^(快速|特急)/;
function expressOf(r, kind, loop) {
  if (SETTINGS.trainLines || kind !== 'train' || loop || r.st.length < 10) return null;
  const st = r.st.filter(([name], k) => k === 0 || k === r.st.length - 1 || transfer.has(name));
  if (st.length < 3 || st.length > r.st.length * 0.7) return null;
  return { ...r, st };
}

for (const [name, color, ids] of [...route.lines, ...extra]) {
  if (EXPRESS.test(name)) continue;
  const isMine = matcher(name);
  const loop = ids.length > 2 && ids[0] === ids[ids.length - 1];
  const stops = ids.map((i) => route.stations[i]);
  // 行きと帰り。帰りは行きの線路を少し長く数えて、並んだもう 1 本の線路（反対向きの線路）を通りやすくする
  const go = alignStops(buildPath(stops, isMine, null));
  const back = alignStops(buildPath([...stops].reverse(), isMine, go.used));
  if (go.pts.length < 2) continue;
  const kind = kindOf(name, go.monorail);
  for (const [dir, r] of [[0, go], [1, back]]) {
    out.push({ n: name, c: color, k: kind, d: dir, loop: loop ? 1 : 0, p: encode(r.pts), st: r.st, g: r.gaps });
  }
  if (!LOCAL_ONLY.test(name)) {
    for (const [dir, r] of [[0, go], [1, back]]) {
      const ex = expressOf(r, kind, loop);
      if (ex) out.push({ n: `${name}（急行）`, c: color, k: kind, d: dir, loop: 0, x: 1, p: encode(ex.pts), st: ex.st, g: ex.gaps });
    }
  }
}

// ---- 路面電車の系統 ----
if (SETTINGS.tramRoutes) {
  const cache = JSON.parse(await readFile(new URL(`../data/cache/trams-${REGION_ID}.json`, import.meta.url), 'utf8').catch(() => '{}'));
  const routes = Object.entries(cache).find(([k]) => k.startsWith('routes:'))?.[1];
  if (!routes) console.warn('路面電車の系統がありません（先に fetch-trams.mjs）');
  const byName = new Map();
  for (const r of [...(routes ?? [])].sort((a, b) => a.id - b.id)) {
    if (!byName.has(r.name)) byName.set(r.name, []);
    byName.get(r.name).push(r);
  }
  for (const [name, dirs] of byName) {
    dirs.slice(0, 2).forEach((r, dir) => {
      const { pts, st } = placeStops(r.path, r.stops);
      out.push({ n: name, c: r.colour, k: 'tram', d: dir, loop: 0, p: encode(pts), st, g: [] });
    });
  }
  console.log(`路面電車：${[...byName.keys()].join(' ')}`);
}

/** 停留場を、前の停留場より先の道のいちばん近い所に下ろして、道に点を足す。戻り値：道の点と [停留場の名前, 点の番号] */
function placeStops(path, stops) {
  const pts = path.map((p) => [...p]);
  const st = [];
  let from = 0;
  for (const [name, lat, lon] of stops) {
    let best = Infinity;
    let at = -1;
    let point = null;
    for (let i = from; i < pts.length - 1; i++) {
      const [la0, lo0] = pts[i];
      const [la1, lo1] = pts[i + 1];
      const ax = (lo1 - lo0) * 111320 * COS;
      const ay = (la1 - la0) * 110950;
      const px = (lon - lo0) * 111320 * COS;
      const py = (lat - la0) * 110950;
      const t = Math.min(1, Math.max(0, (px * ax + py * ay) / (ax * ax + ay * ay || 1e-9)));
      const d = Math.hypot(px - ax * t, py - ay * t);
      if (d < best) [best, at, point] = [d, i, [la0 + (la1 - la0) * t, lo0 + (lo1 - lo0) * t]];
    }
    if (at < 0 || best > 60) continue;
    // 線の上の点に重なるならそれを使い、そうでなければ間に点を足す
    let index;
    if (meters(...point, ...pts[at]) < 0.5) index = at;
    else if (meters(...point, ...pts[at + 1]) < 0.5) index = at + 1;
    else {
      pts.splice(at + 1, 0, point);
      index = at + 1;
    }
    st.push([name, index]);
    from = index;
  }
  return { pts, st };
}

const json = JSON.stringify({ lines: out });
await writeFile(OUT, json);
console.log(
  `${ways.size} ways, ${nodeLat.length} nodes → ${out.length} lines, ${found}/${segments} segments on tracks, ${(json.length / 1e6).toFixed(2)} MB → ${OUT.pathname}`,
);
