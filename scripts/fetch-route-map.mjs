// 路線図のデータ：OpenStreetMap の路線（route=train / subway / light_rail / monorail）ごとに、停車駅を順に並べて
// public/route-map.json に書き出す。駅の名前と位置は src/data/stations.json（scripts/fetch-stations.mjs）にそろえる。
// 使い方: node scripts/fetch-route-map.mjs（fetch-stations.mjs の後に実行）
// データ: © OpenStreetMap contributors (ODbL)
//
// 出力: { rings: [[円で描く路線の番号, 中心 x, y, 半径], ...], stations: [[名前, 緯度, 経度, 模式図の x, y（km）], ...], lines: [[路線名, 色（#rrggbb）, [駅の番号, ...]], ...] }
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { AREAS } from './lib/tiles.mjs';
import { BOUNDS, regionPath, SETTINGS } from './lib/region.mjs';

const OUT = regionPath('public/route-map.json');
const CACHE = regionPath('data/cache/route-map.json');
const ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
/** 停車位置を駅に当てはめる距離 (m) */
const SNAP = 400;
/** 色の無い路線に順に使う色 */
const PALETTE = ['#e60012', '#0079c2', '#f39700', '#009944', '#9b7cb6', '#e85298', '#00a7db', '#8f7e00', '#b5b5ac', '#d7c447'];

async function overpass(query) {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const endpoint of ENDPOINTS) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'User-Agent': 'sky-drive-dev/0.1 (route map script)' },
          body: new URLSearchParams({ data: query }),
          // 返事が来ないまま止まることがあるので4分で打ち切って次の取得先へ
          signal: AbortSignal.timeout(240000),
        });
        if (res.ok) return (await res.json()).elements;
        console.warn(`${endpoint} → ${res.status}`);
      } catch (e) {
        console.warn(`${endpoint} → ${e.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 20000));
  }
  throw new Error('Overpass API から取得できませんでした');
}

let elements = await readFile(CACHE, 'utf8').then(JSON.parse, () => null);
if (!elements) {
  elements = [];
  for (const area of AREAS) {
    const bbox = area.join(',');
    elements.push(
      ...(await overpass(`[out:json][timeout:250];
        rel["type"="route"]["route"~"^(train|subway|light_rail|monorail)$"](${bbox})->.r;
        .r out body;
        node(r.r);
        out skel qt;`)),
    );
    console.log(`${bbox}: ${elements.length} elements`);
  }
  await mkdir(new URL('./', CACHE), { recursive: true });
  await writeFile(CACHE, JSON.stringify(elements));
}

const nodes = new Map();
const relations = new Map();
for (const el of elements) {
  if (el.type === 'node') nodes.set(el.id, [el.lat, el.lon]);
  else if (el.type === 'relation') relations.set(el.id, el);
}

// 駅（src/data/stations.json）：格子で近いものを探す
const stations = JSON.parse(await readFile(regionPath('src/data/stations.json'), 'utf8'));
const K = Math.PI / 180;
const CELL = 0.005;
const grid = new Map();
stations.forEach((s, i) => {
  const k = `${Math.floor(s.lat / CELL)},${Math.floor(s.lon / CELL)}`;
  if (!grid.has(k)) grid.set(k, []);
  grid.get(k).push(i);
});
function nearestStation([lat, lon]) {
  const cy = Math.floor(lat / CELL);
  const cx = Math.floor(lon / CELL);
  let best = -1;
  let bestD = SNAP;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const i of grid.get(`${cy + dy},${cx + dx}`) ?? []) {
        const s = stations[i];
        const d = Math.hypot((s.lat - lat) * 111320, (s.lon - lon) * 111320 * Math.cos(lat * K));
        if (d < bestD) (bestD = d), (best = i);
      }
    }
  }
  return best;
}

// 路線名が「門司港 => 博多」のように行き先だけのリレーションは、路線記号から路線名を付ける
const REF_NAMES = { 'JR Kyushu': { JA: 'JR鹿児島本線' } };
// 路線（上り・下りの2つのリレーションがあるので、駅の多い方を使う）。路線名は ref か名前の「（…）」より前
const byLine = new Map();
for (const rel of relations.values()) {
  const t = rel.tags ?? {};
  const stops = [];
  for (const m of rel.members ?? []) {
    if (m.type !== 'node' || !/^(stop|stop_entry_only|stop_exit_only)$/.test(m.role)) continue;
    const p = nodes.get(m.ref);
    if (!p) continue;
    const i = nearestStation(p);
    if (i >= 0 && stops[stops.length - 1] !== i) stops.push(i);
  }
  if (stops.length < 2) continue;
  const raw = (REF_NAMES[t.operator]?.[t.ref] ?? t['name:ja'] ?? t.name ?? t.ref ?? '')
    .replace(/[（(].*$/, '')
    .replace(/\s*[:：].*$/, '')
    .replace(/\s+\S*(→|->|⇒).*$/, '')
    .replace(/(上り|下り|各駅)$/, '')
    // OpenStreetMap の綴りの誤り
    .replace(/^Osaka Metor/, 'Osaka Metro')
    .trim();
  // 列車の名前のリレーション（九州新幹線のつばめ・みずほ）は、路線の名前にまとめる（SETTINGS.renameLines。駅の多い方が残る）
  const rename = SETTINGS.renameLines?.[raw];
  const base = rename?.name ?? raw;
  if (rename?.colour) t.colour = rename.colour;
  if (!base) continue;
  // 環状線でないのに同じ駅へ戻ってくる並び（行きと帰りが1つのリレーションに入っている、終わりが遠くの駅へ飛ぶなど）は、
  // 戻ったところで切る。戻ったあと新しい駅へ進む（大江戸線の6の字）、近い駅で輪が閉じるものはそのまま。
  // 東京・大阪はこれで選ばれる路線が変わってしまう（相鉄など）ので、福岡だけ（SETTINGS.cutLoops）
  if (SETTINGS.cutLoops && !SETTINGS.ringLine.test(base)) {
    const gap = (a, b) => Math.hypot((stations[a].lat - stations[b].lat) * 111320, (stations[a].lon - stations[b].lon) * 91000);
    const gaps = stops.slice(1).map((i, k) => gap(stops[k], i)).sort((a, b) => a - b);
    const median = gaps[gaps.length >> 1];
    const seen = new Set();
    for (let k = 0; k < stops.length; k++) {
      if (!seen.has(stops[k])) {
        seen.add(stops[k]);
        continue;
      }
      const rest = stops.slice(k + 1);
      if (rest.length ? rest.every((i) => seen.has(i)) : gap(stops[k - 1], stops[k]) > 2.5 * median) {
        stops.length = k;
        break;
      }
    }
    if (stops.length < 2) continue;
  }
  const key = rename ? `|${base}` : `${t.operator ?? ''}|${base}`;
  const prev = byLine.get(key);
  if (!prev || stops.length > prev.stops.length) byLine.set(key, { name: base, operator: t.operator ?? '', colour: t.colour, stops });
}

// OpenStreetMap のリレーションに駅が抜けている・リレーションが無い路線は、設定の駅の並び（SETTINGS.extraLines）で置き換える・足す
// （愛知の近鉄名古屋線は烏森の次が佐古木に飛んでいる、JR関西本線は旅客のリレーションが無い）。範囲の外の駅は後で切る
for (const { name, operator, colour, stops: names } of SETTINGS.extraLines ?? []) {
  // 同じ名前の駅が2つ以上ある時（札幌の JR と地下鉄の白石など）は、並びの前後の駅にいちばん近いものを使う
  const candidates = names
    .map((n) => {
      const list = stations.flatMap((s, i) => (s.name === n ? [i] : []));
      if (list.length === 0) console.warn(`extraLines の駅が見つかりません（飛ばします）: ${n}`);
      return list;
    })
    .filter((list) => list.length > 0);
  const dist = (a, b) => Math.hypot(stations[a].lat - stations[b].lat, (stations[a].lon - stations[b].lon) * 0.75);
  const stops = candidates.map((list, k) => {
    if (list.length === 1) return list[0];
    const near = [candidates[k - 1], candidates[k + 1]].filter((c) => c?.length === 1).map((c) => c[0]);
    if (near.length === 0) return list[0];
    return list.reduce((best, i) => (Math.min(...near.map((j) => dist(i, j))) < Math.min(...near.map((j) => dist(best, j))) ? i : best));
  });
  for (const [key, line] of byLine) if (line.name.replace(/\s*(各駅停車|普通|各停)$/, '') === name) byLine.delete(key);
  byLine.set(`${operator}|${name}`, { name, operator, colour, stops });
}

// まとめる：快速・急行・直通運転などの種別は除き、各駅に止まる路線だけにする。
// 駅の多い路線から順に、まだ描いていない駅の間（隣どうしの駅の組）を半分以上持つものだけを残す
const SERVICE = /快速|区快|急行|準急|特急|特快|快特|通勤|直通|ライナー|シャトル|臨時|回送|列車$|エクスプレス$|S-Train|踊り子|こまち|しおさい|さざなみ|わかしお|あやめ|すいごう|ときわ|^ひたち$|むさし|ちちぶ|のぞみ|ひかり|こだま|はやて|はやぶさ|あずさ|かいじ|えのしま|ふじさん|小江戸|きぬがわ|スペーシア|成田エクスプレス|ロマンスカー|さがみ|^とき$|たにがわ|あさま|かがやき|はくたか|^ゆふ|^ソニック|^きらめき|^かもめ|^みどり|^ハウステンボス|^有明$|^はまかぜ$|ミュースカイ|^(北斗|すずらん|カムイ|ライラック|おおぞら|とかち|宗谷|サロベツ|オホーツク|大雪|ニセコ)$/;
// 載せる駅：データを取る範囲の中で、建物を作っている所（public/plateau のこの地域の区の、中身のある細かいタイルの範囲）にある駅だけ
const builtBoxes = [];
{
  const wards = JSON.parse(await readFile(new URL('../public/plateau/wards.json', import.meta.url), 'utf8').catch(() => '[]'));
  for (const ward of wards.filter((w) => SETTINGS.prefectures.some((p) => w.startsWith(p)))) {
    const tileset = JSON.parse(await readFile(new URL(`../public/plateau/${ward}/tileset.json`, import.meta.url), 'utf8').catch(() => 'null'));
    const walk = (node) => {
      const r = node.boundingVolume?.region;
      // 中身のあるタイルのうち、幅 0.03 度より細かいもの（区全体を覆う粗いタイルは使わない）
      if (node.content && r && (r[2] - r[0]) / K <= 0.03) builtBoxes.push(r.slice(0, 4).map((v) => v / K));
      for (const c of node.children ?? []) walk(c);
    };
    if (tileset) walk(tileset.root);
  }
}
const built = (lat, lon) => builtBoxes.some(([w, s, e, n]) => lat >= s && lat <= n && lon >= w && lon <= e);
const inArea = (i) =>
  AREAS.some(([s, w, n, e]) => stations[i].lat >= s && stations[i].lat <= n && stations[i].lon >= w && stations[i].lon <= e) &&
  built(stations[i].lat, stations[i].lon);
const edgeKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);
const drawn = new Set();
const kept = [];
for (const line of [...byLine.values()].filter((l) => !SERVICE.test(l.name)).sort((a, b) => b.stops.length - a.stops.length)) {
  const edges = [];
  for (let k = 1; k < line.stops.length; k++) edges.push(edgeKey(line.stops[k - 1], line.stops[k]));
  const fresh = edges.filter((e) => !drawn.has(e)).length;
  if (fresh < edges.length / 2) continue;
  for (const e of edges) drawn.add(e);
  // 名前の「各駅停車」「普通」は外す
  const name = line.name.replace(/\s*(各駅停車|普通|各停)$/, '').trim();
  kept.push({ ...line, name: name || line.operator });
}
// 各駅に止まる路線のリレーションが途中で終わっていて、その先の駅が快速などのリレーションにしか無い所
// （JR神戸線の普通は加古川まで、加古川〜姫路の宝殿・曽根・ひめじ別所・御着は快速のリレーションだけ）は、
// まだどの路線にも載っていない駅にかかる区間だけを、種別を外した名前の路線として足す
// （駅を飛ばす区間は、両端の駅がもう載っているので足さない）。今は大阪だけ（SETTINGS.serviceFill）
if (SETTINGS.serviceFill) {
  const onMap = new Set(kept.flatMap((l) => l.stops));
  for (const line of [...byLine.values()].filter((l) => SERVICE.test(l.name)).sort((a, b) => b.stops.length - a.stops.length)) {
    const name = line.name.split(/\s+/)[0];
    if (SERVICE.test(name)) continue;
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        kept.push({ ...line, name, stops: run });
        for (const i of run) onMap.add(i);
      }
      run = [];
    };
    for (let k = 1; k < line.stops.length; k++) {
      const [a, b] = [line.stops[k - 1], line.stops[k]];
      if (drawn.has(edgeKey(a, b)) || (onMap.has(a) && onMap.has(b))) {
        flush();
        continue;
      }
      if (run.length === 0) run.push(a);
      run.push(b);
      drawn.add(edgeKey(a, b));
    }
    flush();
  }
}

// 使う駅だけに番号を振り直す。範囲の外の駅は除く（路線はそこで切る）
const used = new Map();
const outStations = [];
const lines = [];
let paletteIndex = 0;
const colorOf = new Map();
for (const { name, colour, stops } of kept) {
  // 同じ名前の路線（別のリレーションから来た区間）は同じ色にする
  const color =
    colorOf.get(name) ?? (/^#[0-9a-f]{6}$/i.test(colour ?? '') ? colour.toLowerCase() : PALETTE[paletteIndex++ % PALETTE.length]);
  colorOf.set(name, color);
  let run = [];
  const flush = () => {
    if (run.length >= 2) lines.push([name, color, run]);
    run = [];
  };
  for (const i of stops) {
    if (!inArea(i)) {
      // 範囲が飛び飛びの地域（北海道：苫小牧〜函館の町ごとの範囲）は、範囲の外の駅を飛ばして線をつなげたままにする（SETTINGS.bridgeGaps）
      if (!SETTINGS.bridgeGaps) flush();
      continue;
    }
    if (!used.has(i)) {
      used.set(i, outStations.length);
      const s = stations[i];
      outStations.push([s.name, +s.lat.toFixed(5), +s.lon.toFixed(5)]);
    }
    run.push(used.get(i));
  }
  flush();
}
/**
 * 駅の間を実際の線路の形に沿わせる（SETTINGS.geoLayout の地域）。線路（railway=rail、側線などを除く）をつないだ網で
 * 隣の駅どうしの最短の道を探し、間引いて、路線の 4 つ目の要素 { k: [x, y, x, y, ...] }（ids[k-1] → ids[k] の間の点）にする。
 * 点の位置は駅と同じ「中心から外へ広げる」形にし、両端の駅が模式図で動いた分を、道の長さの割合でなめらかに足す
 */
/** 新幹線の路線（路線図の名前。九州はリレーションの名前が列車の名前） */
const HIGHSPEED_LINE = /新幹線|^(つばめ|みずほ|さくら|のぞみ|ひかり|こだま|はやぶさ|はやて|こまち|やまびこ|なすの|つばさ|とき|たにがわ|かがやき|はくたか|あさま|つるぎ)$/;
async function addTrackShapes(geo, pos, geoW) {
  const RAILS = regionPath('data/cache/route-map-rails.json');
  let rails = await readFile(RAILS, 'utf8').then(JSON.parse, () => null);
  if (!rails) {
    const [s, w, n, e] = BOUNDS;
    rails = await overpass(`[out:json][timeout:250];
      way["railway"="rail"][!"service"](${s - 0.15},${w - 0.15},${n + 0.15},${e + 0.15});
      out body;
      >;
      out skel qt;`);
    await mkdir(new URL('./', RAILS), { recursive: true });
    await writeFile(RAILS, JSON.stringify(rails));
  }
  const lat0 = SETTINGS.lat0;
  const cos0 = Math.cos(lat0 * K);
  const C = [SETTINGS.center[1] * 111.32 * cos0, -SETTINGS.center[0] * 110.95];
  const expand = (lat, lon) => {
    const x = lon * 111.32 * cos0 - C[0];
    const y = -lat * 110.95 - C[1];
    const r = Math.hypot(x, y) || 1e-6;
    const k = (6 * (r / 6) ** 0.7) / r;
    return [x * k, y * k];
  };
  // 線路の網：点（地理の km）と隣の点
  const pt = new Map();
  for (const el of rails) if (el.type === 'node') pt.set(el.id, [el.lon * 111.32 * cos0, -el.lat * 110.95, el.lat, el.lon]);
  // 新幹線と在来線は別の網にする（つながっていないので、駅を違う方の線路に合わせると道が見つからず、まっすぐな線になる）
  const isHighspeedWay = (t = {}) => t.highspeed === 'yes' || /新幹線/.test(t.name ?? '');
  const nets = [false, true].map(() => ({ adj: new Map(), cells: new Map() }));
  const link = (adj, a, b) => {
    const pa = pt.get(a);
    const pb = pt.get(b);
    if (!pa || !pb) return;
    const d = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a).push([b, d]);
    adj.get(b).push([a, d]);
  };
  for (const el of rails) {
    if (el.type !== 'way') continue;
    const { adj } = nets[isHighspeedWay(el.tags) ? 1 : 0];
    for (let k = 1; k < el.nodes.length; k++) link(adj, el.nodes[k - 1], el.nodes[k]);
  }
  // 駅のまわり（SNAP_KM 以内）の線路の点。全部を出発点・着く点にして、上下線や並んだ別の線路のどれからでも探せるようにする
  const SNAP_KM = 0.8;
  const SNAP_COST = 4;
  for (const { adj, cells } of nets) {
    for (const id of adj.keys()) {
      const [x, y] = pt.get(id);
      const key = `${Math.floor(x)},${Math.floor(y)}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(id);
    }
  }
  const snap = ([, lat, lon], { cells }) => {
    const x = lon * 111.32 * cos0;
    const y = -lat * 110.95;
    const near = new Map();
    for (let i = Math.floor(x) - 1; i <= Math.floor(x) + 1; i++) {
      for (let j = Math.floor(y) - 1; j <= Math.floor(y) + 1; j++) {
        for (const id of cells.get(`${i},${j}`) ?? []) {
          const d = Math.hypot(pt.get(id)[0] - x, pt.get(id)[1] - y);
          if (d < SNAP_KM) near.set(id, d);
        }
      }
    }
    return near.size > 0 ? near : null;
  };
  const snapped = nets.map((net) => outStations.map((s) => snap(s, net)));
  /** 最短の道（ダイクストラ。from・to は 点 → 駅からの距離。limit km より長くなったらあきらめる） */
  const path = (adj, from, to, limit) => {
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
    // 駅から離れた点は長く数える（なるべく駅のそばの点から出て、駅のそばの点に着く）
    for (const [id, d] of from) {
      dist.set(id, d * SNAP_COST);
      push([d * SNAP_COST, id]);
    }
    let best = null;
    let bestD = Infinity;
    while (heap.length > 0) {
      const [d, id] = pop();
      if (d > (dist.get(id) ?? Infinity)) continue;
      if (d >= bestD || d > limit) break;
      if (to.has(id) && d + to.get(id) * SNAP_COST < bestD) {
        bestD = d + to.get(id) * SNAP_COST;
        best = id;
      }
      for (const [nb, w] of adj.get(id) ?? []) {
        const nd = d + w;
        if (nd < (dist.get(nb) ?? Infinity)) {
          dist.set(nb, nd);
          prev.set(nb, id);
          push([nd, nb]);
        }
      }
    }
    if (best == null) return null;
    const out = [best];
    while (prev.has(out[out.length - 1])) out.push(prev.get(out[out.length - 1]));
    return out.reverse();
  };
  /** 間引き（ダグラス・ポイカー、広げた後の km） */
  const simplify = (p, tol) => {
    if (p.length <= 2) return p;
    const [ax, ay] = p[0];
    const [bx, by] = p[p.length - 1];
    const L = Math.hypot(bx - ax, by - ay) || 1e-9;
    let far = 0;
    let at = 0;
    for (let i = 1; i < p.length - 1; i++) {
      const d = Math.abs((bx - ax) * (ay - p[i][1]) - (ax - p[i][0]) * (by - ay)) / L;
      if (d > far) ((far = d), (at = i));
    }
    if (far <= tol) return [p[0], p[p.length - 1]];
    return [...simplify(p.slice(0, at + 1), tol).slice(0, -1), ...simplify(p.slice(at), tol)];
  };
  const done = new Map();
  let count = 0;
  for (const line of lines) {
    const ids = line[2];
    const via = {};
    for (let k = 1; k < ids.length; k++) {
      const a = ids[k - 1];
      const b = ids[k];
      const hs = HIGHSPEED_LINE.test(line[0]) ? 1 : 0;
      if (Math.max(geoW[a], geoW[b]) === 0 || snapped[hs][a] == null || snapped[hs][b] == null) continue;
      const key = `${hs}:${a}-${b}`;
      if (!done.has(key)) {
        const [, la, lo] = outStations[a];
        const [, lb, lob] = outStations[b];
        const straight = Math.hypot((lo - lob) * 111.32 * cos0, (la - lb) * 110.95);
        // 両方の駅のまわりにある点は、近い方の駅にだけ付ける（駅が近いと、同じ点から同じ点への長さ 0 の道になる）
        const near = (mine, other) => new Map([...mine].filter(([id, d]) => !(other.get(id) < d)));
        const nodesOnPath = path(nets[hs].adj, near(snapped[hs][a], snapped[hs][b]), near(snapped[hs][b], snapped[hs][a]), straight * 2 + 3);
        let pts = null;
        if (nodesOnPath && nodesOnPath.length > 2) {
          // 道の長さの割合 t で、両端の駅の模式図でのずれを足す
          const geoPts = nodesOnPath.map((id) => pt.get(id));
          const acc = [0];
          for (let i = 1; i < geoPts.length; i++) acc.push(acc[i - 1] + Math.hypot(geoPts[i][0] - geoPts[i - 1][0], geoPts[i][1] - geoPts[i - 1][1]));
          const total = acc[acc.length - 1] || 1;
          const da = [pos[a][0] - geo[a][0], pos[a][1] - geo[a][1]];
          const db = [pos[b][0] - geo[b][0], pos[b][1] - geo[b][1]];
          const ex = geoPts.map(([, , lat, lon], i) => {
            const [x, y] = expand(lat, lon);
            const t = acc[i] / total;
            return [x + da[0] * (1 - t) + db[0] * t, y + da[1] * (1 - t) + db[1] * t];
          });
          // 両端は駅の位置にする（線路の点と駅は少しずれている）
          ex[0] = pos[a].slice();
          ex[ex.length - 1] = pos[b].slice();
          const s = simplify(ex, 0.06);
          if (s.length > 2) pts = s.slice(1, -1).flatMap(([x, y]) => [+x.toFixed(3), +y.toFixed(3)]);
        }
        done.set(key, pts);
        done.set(`${hs}:${b}-${a}`, pts && reversePairs(pts));
      }
      const pts = done.get(key);
      if (pts) ((via[k] = pts), count++);
    }
    if (Object.keys(via).length > 0) line[3] = via;
  }
  console.log(`track shapes: ${count} segments, ${nets[0].adj.size} + ${nets[1].adj.size} rail nodes（在来線 + 新幹線）`);
}
const reversePairs = (pts) => {
  const out = [];
  for (let i = pts.length - 2; i >= 0; i -= 2) out.push(pts[i], pts[i + 1]);
  return out;
};

/** 円で描く路線：[路線の番号, 円の中心 x, y, 半径] */
const rings = [];
// ---- 模式図の位置：路線がなるべくまっすぐ・0/45/90 度の線・同じ間隔になるよう、駅を少しずつ動かす ----
{
  const lat0 = SETTINGS.lat0;
  // 都心は駅が密なので、東京駅から外へ広げてから整える（中心からの距離 r km を 6 × (r / 6)^0.7 に）
  const C = [SETTINGS.center[1] * 111.32 * Math.cos(lat0 * K), -SETTINGS.center[0] * 110.95];
  const geo = outStations.map(([, lat, lon]) => {
    const x = lon * 111.32 * Math.cos(lat0 * K) - C[0];
    const y = -lat * 110.95 - C[1];
    const r = Math.hypot(x, y) || 1e-6;
    const k = (6 * (r / 6) ** 0.7) / r;
    return [x * k, y * k];
  });
  const pos = geo.map((p) => p.slice());
  // 地理の位置へ寄せる強さ（0〜1）：SETTINGS.geoLayout [内, 外] (km) の間で 0 → 1。1 の駅は動かさない
  const geoW = outStations.map(([, lat, lon]) => {
    if (!SETTINGS.geoLayout) return 0;
    const [r0, r1] = SETTINGS.geoLayout;
    const r = Math.hypot(lon * 111.32 * Math.cos(lat0 * K) - C[0], -lat * 110.95 - C[1]);
    return Math.min(1, Math.max(0, (r - r0) / (r1 - r0)));
  });
  // 環状の路線（山手線）：駅を等間隔で円の上に並べて動かさない。円の中心と半径は駅の地理の位置から
  const fixed = new Set(geoW.flatMap((w, i) => (w >= 1 ? [i] : [])));
  for (const [index, [name, , ids]] of lines.entries()) {
    if (!SETTINGS.ringLine.test(name)) continue;
    const ring = [...new Set(ids)];
    if (ring.length < 8) continue;
    const cx = ring.reduce((a, i) => a + geo[i][0], 0) / ring.length;
    const cy = ring.reduce((a, i) => a + geo[i][1], 0) / ring.length;
    const r = Math.max(ring.reduce((a, i) => a + Math.hypot(geo[i][0] - cx, geo[i][1] - cy), 0) / ring.length, (ring.length * 1.3) / (Math.PI * 2));
    // 回る向き：駅の並びの角度が増えるか減るか
    const angle = (i) => Math.atan2(geo[i][1] - cy, geo[i][0] - cx);
    let turn = 0;
    for (let k = 1; k < ring.length; k++) turn += Math.atan2(Math.sin(angle(ring[k]) - angle(ring[k - 1])), Math.cos(angle(ring[k]) - angle(ring[k - 1])));
    const dir = turn >= 0 ? 1 : -1;
    const base = angle(ring[0]);
    ring.forEach((i, k) => {
      const a = base + (dir * k * Math.PI * 2) / ring.length;
      pos[i] = [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
      fixed.add(i);
    });
    rings.push([index, +cx.toFixed(3), +cy.toFixed(3), +r.toFixed(3)]);
  }
  const edges = new Map();
  const triples = [];
  for (const [, , ids] of lines) {
    for (let k = 1; k < ids.length; k++) {
      const a = ids[k - 1];
      const b = ids[k];
      if (a === b) continue;
      const key = a < b ? `${a}-${b}` : `${b}-${a}`;
      // 向きは、その路線の前後2駅ずつを結んだ向きで決める（1駅ずつのジグザグを向きの変化にしない）
      if (!edges.has(key)) edges.set(key, [a, b, 0, ids[Math.max(0, k - 3)], ids[Math.min(ids.length - 1, k + 2)]]);
      if (k >= 2) triples.push([ids[k - 2], a, b]);
    }
  }
  /** 駅の間の長さ：近い駅どうしは少し広げ、遠い駅どうしは縮めて、間隔をそろえる (km) */
  const target = () => 1.2;
  const MIN_GAP = 0.7;
  const move = pos.map(() => [0, 0, 0]);
  const add = (i, dx, dy, w) => {
    move[i][0] += dx * w;
    move[i][1] += dy * w;
    move[i][2] += w;
  };
  // 並びを保つ駅の組：実際の距離が近い（1.5 km 以内）、隣どうしでない駅。[i, j, i への向き x, y]
  const sides = [];
  // keepSides が [南, 西, 北, 東] の時は、その範囲の中の駅どうしだけ
  const box = Array.isArray(SETTINGS.keepSides) ? SETTINGS.keepSides : null;
  const inBox = (i) => !box || (outStations[i][1] >= box[0] && outStations[i][1] <= box[2] && outStations[i][2] >= box[1] && outStations[i][2] <= box[3]);
  if (SETTINGS.keepSides) {
    for (let i = 0; i < geo.length; i++) {
      for (let j = i + 1; j < geo.length; j++) {
        const dx = geo[i][0] - geo[j][0];
        const dy = geo[i][1] - geo[j][1];
        const d = Math.hypot(dx, dy);
        if (d < 1.5 && !edges.has(`${i}-${j}`) && inBox(i) && inBox(j)) sides.push([i, j, dx / d, dy / d]);
      }
    }
  }
  const ITER = 2500;
  for (let it = 0; it < ITER; it++) {
    for (const m of move) m.fill(0);
    // 後半は、向きを 0/45/90 度にそろえるのを優先する（まっすぐにする力は曲がり角とぶつかるので弱める）
    const late = it > ITER * 0.55;
    // まっすぐに：両隣の駅の中点へ（曲がり角の駅は弱く）
    for (const [a, b, c] of triples) {
      add(b, (pos[a][0] + pos[c][0]) / 2 - pos[b][0], (pos[a][1] + pos[c][1]) / 2 - pos[b][1], late ? 0.3 : 1.5);
    }
    for (const [a, b, len, p, q] of edges.values()) {
      const dx = pos[b][0] - pos[a][0];
      const dy = pos[b][1] - pos[a][1];
      const d = Math.hypot(dx, dy) || 1e-6;
      // 0/45/90 度の向き（前後の駅を結んだ向きに一番近いもの）と、そろえた長さ
      // 最後の 2 割は、その駅の間の向きのまま 0/45/90 度に合わせて仕上げる
      const final = it > ITER * 0.8;
      const vx = final ? dx : pos[q][0] - pos[p][0];
      const vy = final ? dy : pos[q][1] - pos[p][1];
      const ang = Math.round(Math.atan2(vy, vx) / (Math.PI / 4)) * (Math.PI / 4);
      // 長さ：前半はそろえ、後半は今の長さのまま向きだけ回す
      const L = late ? Math.max(d, MIN_GAP) : target(len);
      const tx = Math.cos(ang) * L;
      const ty = Math.sin(ang) * L;
      const ex = (tx - dx) / 2;
      const ey = (ty - dy) / 2;
      // 初めはゆるく、だんだん強く 0/45/90 度にそろえる
      const w = late ? 6 : 0.3 + 3 * (it / (ITER * 0.55));
      add(a, -ex, -ey, w);
      add(b, ex, ey, w);
      void d;
    }
    // 元の場所へ弱く
    pos.forEach((p, i) => add(i, geo[i][0] - p[0], geo[i][1] - p[1], 0.03 + 50 * geoW[i]));
    // 近くを並んで走る別の路線の駅どうしは、実際と同じ向きの並びを保つ（福岡の JR と西鉄が雑餉隈のあたりで入れ替わるのを残す）
    for (const [i, j, ux, uy] of sides) {
      const dx = pos[i][0] - pos[j][0];
      const dy = pos[i][1] - pos[j][1];
      const L = Math.max(Math.hypot(dx, dy), MIN_GAP);
      const ex = (ux * L - dx) / 2;
      const ey = (uy * L - dy) / 2;
      add(i, ex, ey, 2);
      add(j, -ex, -ey, 2);
    }
    // 近すぎる駅を押し離す
    const grid = new Map();
    pos.forEach(([x, y], i) => {
      const k = `${Math.floor(x / MIN_GAP)},${Math.floor(y / MIN_GAP)}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    });
    pos.forEach(([x, y], i) => {
      const gx = Math.floor(x / MIN_GAP);
      const gy = Math.floor(y / MIN_GAP);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (const j of grid.get(`${gx + ox},${gy + oy}`) ?? []) {
            if (j === i) continue;
            const dx = x - pos[j][0];
            const dy = y - pos[j][1];
            const d = Math.hypot(dx, dy) || 1e-6;
            if (d < MIN_GAP) add(i, (dx / d) * (MIN_GAP - d) * 0.5, (dy / d) * (MIN_GAP - d) * 0.5, 1);
          }
        }
      }
    });
    const step = 0.5;
    pos.forEach((p, i) => {
      if (move[i][2] === 0 || fixed.has(i)) return;
      p[0] += (move[i][0] / move[i][2]) * step;
      p[1] += (move[i][1] / move[i][2]) * step;
    });
  }
  outStations.forEach((s, i) => s.push(+pos[i][0].toFixed(3), +pos[i][1].toFixed(3)));
  if (SETTINGS.geoLayout) await addTrackShapes(geo, pos, geoW);
}
await writeFile(OUT, JSON.stringify({ stations: outStations, lines, rings }));
console.log(`${relations.size} routes → ${kept.length} lines (${lines.length} pieces), ${outStations.length} stations`);
