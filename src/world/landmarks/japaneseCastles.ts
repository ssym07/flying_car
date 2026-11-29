import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * 日本の城：大阪城・熊本城・名古屋城。写真と OpenStreetMap・PLATEAU の外形と高さを参考に、手続き的に作る。
 * 座標：x = 東（から北へ deg 度回した向き）、y = 上、z = 南。建物ごとに中心を (cx, 0, 0) に置き、
 * 部品の位置は中心からの (東 e, 北 n) で書く（z = -n）。
 *
 * 部品：
 * - 石垣（天守台）：下ほど外へ広がる反りのある石の壁（扇の勾配。熊本は武者返しで強く反る）
 * - 層：各層の壁（白い漆喰に窓。熊本は黒い下見板と上の白い漆喰）と、軒の反り上がった屋根（照り屋根）。
 *   屋根の下の軒先（鼻先の板）と軒裏も描く。最上層は入母屋（下が寄棟、上が切妻で、両端に妻の三角）
 * - 破風：千鳥破風（屋根の斜面に立つ三角の妻）と唐破風（軒先の真ん中の弓なりの屋根）
 * - 鯱：棟の両端の、頭を下に尾を反り上げた魚
 * - 御殿：長方形の棟ごとの入母屋屋根の低い建物
 */
export type CastleKey =
  | 'stone'
  | 'stoneTop'
  | 'wall'
  | 'topWall'
  | 'roof'
  | 'ridge'
  | 'fascia'
  | 'soffit'
  | 'gable'
  | 'barge'
  | 'shachi'
  | 'gold'
  | 'dark'
  | 'palaceWall'
  | 'palaceRoof'
  | 'palaceRidge'
  | 'palaceGable';
export type CastleParts = Partial<Record<CastleKey, THREE.BufferGeometry>>;
export type CastleStyle = 'osaka' | 'nagoya' | 'kumamoto';

type Out = Partial<Record<CastleKey, THREE.BufferGeometry[]>>;
type V3 = [number, number, number];

/** 三角形を溜める（裏表は両面の材質で描くので気にしない） */
class Tris {
  readonly pos: number[] = [];
  readonly uv: number[] = [];
  tri(a: V3, b: V3, c: V3, ua: [number, number], ub: [number, number], uc: [number, number]): void {
    this.pos.push(...a, ...b, ...c);
    this.uv.push(...ua, ...ub, ...uc);
  }
  /** a-b-c-d の順に回る四角形 */
  quad(a: V3, b: V3, c: V3, d: V3, ua: [number, number], ub: [number, number], uc: [number, number], ud: [number, number]): void {
    this.tri(a, b, c, ua, ub, uc);
    this.tri(a, c, d, ua, uc, ud);
  }
  flush(out: Out, key: CastleKey): void {
    if (this.pos.length === 0) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.computeVertexNormals();
    (out[key] ??= []).push(g);
  }
}

/** 屋根まわりの材質の名前（天守と御殿で替える） */
interface RoofKeys {
  roof: CastleKey;
  ridge: CastleKey;
  fascia: CastleKey;
  soffit: CastleKey;
  gable: CastleKey;
  barge: CastleKey;
}
const KEEP_KEYS: RoofKeys = { roof: 'roof', ridge: 'ridge', fascia: 'fascia', soffit: 'soffit', gable: 'gable', barge: 'barge' };
const PALACE_KEYS: RoofKeys = {
  roof: 'palaceRoof',
  ridge: 'palaceRidge',
  fascia: 'palaceRidge',
  soffit: 'palaceGable',
  gable: 'palaceGable',
  barge: 'palaceRidge',
};

function box(out: Out, key: CastleKey, x: number, y: number, z: number, sx: number, sy: number, sz: number, rotY = 0): void {
  const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
  if (rotY) g.rotateY(rotY);
  g.translate(x, y, z);
  (out[key] ??= []).push(g);
}

// ---------------------------------------------------------------- 石垣

/**
 * 石垣：上の面が (x, z) を中心に半分の大きさ (hx, hz)、高さ y0〜y1。下ほど外へ広がり、
 * いちばん下で batter × 高さ だけ外に出る（上ほど立ち上がる反り）
 */
function stoneBase(out: Out, x: number, z: number, hx: number, hz: number, y0: number, y1: number, batter: number): void {
  const t = new Tris();
  const N = 8;
  const B = batter * (y1 - y0);
  const ring = (k: number) => {
    const f = ((N - k) / N) ** 1.8;
    const y = y0 + ((y1 - y0) * k) / N;
    return { ax: hx + B * f, az: hz + B * f, y };
  };
  for (let k = 0; k < N; k++) {
    const a = ring(k);
    const b = ring(k + 1);
    const corners = (r: { ax: number; az: number; y: number }): V3[] => [
      [x - r.ax, r.y, z - r.az],
      [x + r.ax, r.y, z - r.az],
      [x + r.ax, r.y, z + r.az],
      [x - r.ax, r.y, z + r.az],
    ];
    const ca = corners(a);
    const cb = corners(b);
    for (let s = 0; s < 4; s++) {
      const len = s % 2 === 0 ? 2 * a.ax : 2 * a.az;
      const lenB = s % 2 === 0 ? 2 * b.ax : 2 * b.az;
      const mid = Math.max(len, lenB) / 2;
      t.quad(ca[s], ca[(s + 1) % 4], cb[(s + 1) % 4], cb[s], [(mid - len / 2) / 3, a.y / 3], [(mid + len / 2) / 3, a.y / 3], [(mid + lenB / 2) / 3, b.y / 3], [(mid - lenB / 2) / 3, b.y / 3]);
    }
  }
  t.flush(out, 'stone');
  const top = new Tris();
  top.quad([x - hx, y1, z - hz], [x + hx, y1, z - hz], [x + hx, y1, z + hz], [x - hx, y1, z + hz], [0, 0], [hx / 2, 0], [hx / 2, hz / 2], [0, hz / 2]);
  top.flush(out, 'stoneTop');
}

// ---------------------------------------------------------------- 壁

/**
 * 層の壁：(x, z) を中心に半分の大きさ (hx, hz)、高さ y0〜y1。窓の模様は辺ごとに bay m ほどの幅で並べ、
 * 模様の縦は上の vis m（下の屋根に隠れない所）に合わせる（それより下は模様のいちばん下の色）
 */
function walls(out: Out, key: CastleKey, x: number, z: number, hx: number, hz: number, y0: number, y1: number, bay: number, vis: number): void {
  const t = new Tris();
  const c: Array<[number, number]> = [
    [x - hx, z - hz],
    [x + hx, z - hz],
    [x + hx, z + hz],
    [x - hx, z + hz],
  ];
  const v = (y: number) => (y - (y1 - vis)) / vis;
  for (let s = 0; s < 4; s++) {
    const [ax, az] = c[s];
    const [bx, bz] = c[(s + 1) % 4];
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.max(1, Math.round(len / bay));
    t.quad([ax, y0, az], [bx, y0, bz], [bx, y1, bz], [ax, y1, az], [0, v(y0)], [n, v(y0)], [n, v(y1)], [0, v(y1)]);
  }
  t.flush(out, key);
}

// ---------------------------------------------------------------- 屋根

interface Ring {
  pts: Array<[number, number, number]>;
}

/**
 * 寄棟の屋根の斜面（照り屋根）：軒先 (ex, ez)・高さ y0 から、上の (ix, iz)・高さ y1 まで。軒の四隅は up m 反り上がる。
 * 軒先の鼻先の板（fascia）と、軒裏（下の壁 (wx, wz) まで）も描く
 */
function skirt(
  out: Out,
  keys: RoofKeys,
  x: number,
  z: number,
  ex: number,
  ez: number,
  y0: number,
  ix: number,
  iz: number,
  y1: number,
  up: number,
  wx: number,
  wz: number,
): void {
  const R = 6;
  const M = 12;
  const ringAt = (k: number): Ring => {
    const t = k / R;
    const hx = ex + (ix - ex) * t;
    const hz = ez + (iz - ez) * t;
    const y = y0 + (y1 - y0) * t ** 1.45;
    const fade = (1 - t) ** 2;
    const pts: Array<[number, number, number]> = [];
    // 北の辺（-z）から時計回りに：北・東・南・西
    const sides: Array<[number, number, number, number]> = [
      [-hx, -hz, hx, -hz],
      [hx, -hz, hx, hz],
      [hx, hz, -hx, hz],
      [-hx, hz, -hx, -hz],
    ];
    for (const [ax, az, bx, bz] of sides) {
      for (let m = 0; m < M; m++) {
        const s = (2 * m) / M - 1;
        const c = Math.abs(s) ** 4;
        const px = ax + ((bx - ax) * m) / M;
        const pz = az + ((bz - az) * m) / M;
        const push = 1 + (0.5 * up * c * fade) / Math.max(hx, hz);
        pts.push([x + px * push, y + up * c * fade, z + pz * push]);
      }
    }
    return { pts };
  };
  const rings = Array.from({ length: R + 1 }, (_, k) => ringAt(k));
  const t = new Tris();
  const n = rings[0].pts.length;
  for (let k = 0; k < R; k++) {
    const a = rings[k].pts;
    const b = rings[k + 1].pts;
    let u = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const du = Math.hypot(a[j][0] - a[i][0], a[j][2] - a[i][2]) * 2;
      const va = (k / R) * 3;
      const vb = ((k + 1) / R) * 3;
      t.quad(a[i], a[j], b[j], b[i], [u, va], [u + du, va], [u + du, vb], [u, vb]);
      u += du;
    }
  }
  t.flush(out, keys.roof);
  // 軒先の鼻先の板と軒裏
  const f = new Tris();
  const so = new Tris();
  const eave = rings[0].pts;
  const drop = 0.5;
  const wallPt = (p: [number, number, number]): V3 => {
    // 軒先の点を、下の壁の外周へ（中心からの向きのまま縮める）
    const dx = p[0] - x;
    const dz = p[2] - z;
    const k = Math.min(wx / Math.max(1e-6, Math.abs(dx)), wz / Math.max(1e-6, Math.abs(dz)));
    return [x + dx * k, y0 - 0.25, z + dz * k];
  };
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = eave[i];
    const b = eave[j];
    const a2: V3 = [a[0], a[1] - drop, a[2]];
    const b2: V3 = [b[0], b[1] - drop, b[2]];
    f.quad(a, b, b2, a2, [0, 1], [1, 1], [1, 0], [0, 0]);
    so.quad(a2, b2, wallPt(b), wallPt(a), [0, 0], [1, 0], [1, 1], [0, 1]);
  }
  f.flush(out, keys.fascia);
  so.flush(out, keys.soffit);
}

/**
 * 入母屋の上の切妻：下の (ix, iz) の縁・高さ y1 から、棟（高さ yR）まで。棟は長い向きに通し、両端に妻の三角と破風の板。
 * 戻り値は棟の両端の位置（鯱を置く）
 */
function gableTop(out: Out, keys: RoofKeys, x: number, z: number, ix: number, iz: number, y1: number, yR: number): Array<V3> {
  const alongX = ix >= iz;
  // 長い向き a（棟の向き）と短い向き b のローカルで作り、最後に (x, z) へ
  const A = alongX ? ix : iz;
  const Bh = alongX ? iz : ix;
  const P = (a: number, y: number, b: number): V3 => (alongX ? [x + a, y, z + b] : [x + b, y, z + a]);
  const over = 0.9;
  const t = new Tris();
  for (const side of [-1, 1]) {
    t.quad(P(-A - over, y1 - 0.2, side * (Bh + 0.35)), P(A + over, y1 - 0.2, side * (Bh + 0.35)), P(A + over, yR, 0), P(-A - over, yR, 0), [0, 0], [((A + over) * 2) * 2, 0], [((A + over) * 2) * 2, 3], [0, 3]);
  }
  t.flush(out, keys.roof);
  // 妻の三角（少し内側）
  const g = new Tris();
  const b = new Tris();
  for (const end of [-1, 1]) {
    const a = end * (A - 0.35);
    g.tri(P(a, y1 - 0.4, -Bh), P(a, y1 - 0.4, Bh), P(a, yR - 0.15, 0), [0, 0], [1, 0], [0.5, 1]);
    // 破風の板：三角の斜めの辺に沿った帯（外へ少し出す）
    const ao = end * (A + over - 0.05);
    for (const side of [-1, 1]) {
      const p0 = P(ao, y1 - 0.25, side * (Bh + 0.45));
      const p1 = P(ao, yR + 0.05, 0);
      b.quad(p0, p1, [p1[0], p1[1] - 0.55, p1[2]], [p0[0], p0[1] - 0.55, p0[2]], [0, 1], [1, 1], [1, 0], [0, 0]);
    }
  }
  g.flush(out, keys.gable);
  b.flush(out, keys.barge);
  // 棟
  const len = 2 * (A + over + 0.2);
  if (alongX) box(out, keys.ridge, x, yR + 0.3, z, len, 0.75, 0.9);
  else box(out, keys.ridge, x, yR + 0.3, z, 0.9, 0.75, len);
  return [P(-(A + over), yR + 0.65, 0), P(A + over, yR + 0.65, 0)];
}

/** 辺の向き：外向き n、辺に沿った向き t（平面 (x, z)） */
const SIDES = {
  n: { n: [0, -1], t: [1, 0] },
  s: { n: [0, 1], t: [-1, 0] },
  e: { n: [1, 0], t: [0, 1] },
  w: { n: [-1, 0], t: [0, -1] },
} as const;
type Side = keyof typeof SIDES;

/**
 * 千鳥破風：辺 side の、辺に沿って at m の所に、幅 2hw m の三角の妻を立て、そこから壁まで小さな切妻の屋根を延ばす。
 * front = 中心から三角の面までの距離、back = 中心から壁までの距離、yb = 三角の下の高さ
 */
function chidori(out: Out, keys: RoofKeys, x: number, z: number, side: Side, at: number, hw: number, front: number, back: number, yb: number): void {
  const { n, t } = SIDES[side];
  const P = (along: number, y: number, out_: number): V3 => [x + t[0] * along + n[0] * out_, y, z + t[1] * along + n[1] * out_];
  const ya = yb + hw * 0.95;
  const ov = 0.55;
  const r = new Tris();
  for (const s of [-1, 1]) {
    r.quad(P(at + s * (hw + ov), yb - 0.35, front + ov), P(at, ya + 0.3, front + ov), P(at, ya + 0.3, back), P(at + s * (hw + ov), yb - 0.35, back), [0, 0], [hw, 0], [hw, 3], [0, 3]);
  }
  r.flush(out, keys.roof);
  const g = new Tris();
  g.tri(P(at - hw, yb, front), P(at + hw, yb, front), P(at, ya, front), [0, 0], [1, 0], [0.5, 1]);
  g.flush(out, keys.gable);
  const b = new Tris();
  for (const s of [-1, 1]) {
    const p0 = P(at + s * (hw + ov), yb - 0.3, front + ov + 0.05);
    const p1 = P(at, ya + 0.35, front + ov + 0.05);
    b.quad(p0, p1, [p1[0], p1[1] - 0.45, p1[2]], [p0[0], p0[1] - 0.45, p0[2]], [0, 1], [1, 1], [1, 0], [0, 0]);
  }
  b.flush(out, keys.barge);
  const L = back - front - ov;
  const mid = P(at, ya + 0.45, (front + ov + back) / 2);
  box(out, keys.ridge, mid[0], mid[1], mid[2], Math.abs(n[0]) * L + Math.abs(t[0]) * 0.5, 0.5, Math.abs(n[1]) * L + Math.abs(t[1]) * 0.5);
}

/**
 * 唐破風：辺 side の軒先の真ん中（辺に沿って at m）の、弓なりの屋根（幅 2hw m・高さ h m）。front = 軒先、back = 壁、yb = 軒の高さ
 */
function kara(out: Out, keys: RoofKeys, x: number, z: number, side: Side, at: number, hw: number, h: number, front: number, back: number, yb: number): void {
  const { n, t } = SIDES[side];
  const P = (along: number, y: number, out_: number): V3 => [x + t[0] * along + n[0] * out_, y, z + t[1] * along + n[1] * out_];
  const K = 14;
  const prof = Array.from({ length: K + 1 }, (_, k) => {
    const s = (2 * k) / K - 1;
    return [at + s * hw, yb + h * Math.cos((Math.PI * s) / 2) ** 1.6 + 0.35 * s ** 8] as [number, number];
  });
  const r = new Tris();
  const g = new Tris();
  const b = new Tris();
  const f = front + 0.4;
  for (let k = 0; k < K; k++) {
    const [a0, y0] = prof[k];
    const [a1, y1] = prof[k + 1];
    r.quad(P(a0, y0 + 0.25, f), P(a1, y1 + 0.25, f), P(a1, y1 + 0.25, back), P(a0, y0 + 0.25, back), [0, 0], [0.5, 0], [0.5, 3], [0, 3]);
    g.tri(P(a0, y0 - 0.3, front), P(a1, y1 - 0.3, front), P(at, yb - 0.3, front), [0, 1], [1, 1], [0.5, 0]);
    b.quad(P(a0, y0 + 0.3, f + 0.02), P(a1, y1 + 0.3, f + 0.02), P(a1, y1 - 0.25, f + 0.02), P(a0, y0 - 0.25, f + 0.02), [0, 1], [1, 1], [1, 0], [0, 0]);
  }
  r.flush(out, keys.roof);
  g.flush(out, keys.gable);
  b.flush(out, keys.barge);
}

/** 鯱：(x, y, z) の棟の端に、頭を下に、尾を外へ反り上げる。inward = 頭の向き（棟の内側）の (x, z)、s = 高さ m */
function shachi(out: Out, x: number, y: number, z: number, s: number, inward: [number, number]): void {
  const pieces: Array<[number, number, number, number, number, number]> = [
    // [内側への位置, 高さ, 長さ, 高さ, 幅, 傾き(rad)]
    [0.12, 0.16, 0.5, 0.32, 0.32, 0],
    [-0.02, 0.42, 0.32, 0.38, 0.3, 0.35],
    [-0.12, 0.68, 0.26, 0.34, 0.26, 0.6],
    [-0.2, 0.88, 0.18, 0.24, 0.2, 0.9],
    // 尾びれ：外へ広がる薄い板
    [-0.3, 1.02, 0.46, 0.14, 0.07, -0.5],
    [-0.16, 1.05, 0.34, 0.12, 0.07, 0.6],
    // 背びれ
    [0.0, 0.62, 0.2, 0.1, 0.05, -0.6],
  ];
  const rot = Math.atan2(-inward[1], inward[0]);
  for (const [u, h, L, H, W, tilt] of pieces) {
    const g = new THREE.BoxGeometry(L * s, H * s, W * s).toNonIndexed();
    g.rotateZ(tilt);
    g.translate(u * s, h * s, 0);
    g.rotateY(rot);
    g.translate(x, y, z);
    (out.shachi ??= []).push(g);
  }
}

// ---------------------------------------------------------------- 天守・櫓

/** 破風の置き方：[辺, 辺に沿った位置 m, 半分の幅 m, 種類] */
type GableSpec = [Side, number, number, 'c' | 'k'];

interface TierSpec {
  /** 壁の半分の大きさ (m) */
  hx: number;
  hz: number;
  /** 軒の高さ（石垣の上から, m） */
  top: number;
  /** 軒の出 (m)、軒の隅の反り (m) */
  over: number;
  up: number;
  /** 窓の模様を合わせる、壁の見える高さ (m) */
  vis: number;
  gables?: GableSpec[];
  /** 壁の材質（最上層の大阪の黒と金など） */
  wall?: CastleKey;
}

export interface KeepSpec {
  /** 石垣：半分の大きさ・下の端（地面からの高さ, m、地面より下へ埋める）・上の高さ・反り */
  base?: { hx: number; hz: number; y0: number; y1: number; batter: number };
  tiers: TierSpec[];
  /** 最上層の棟の高さ（石垣の上から） */
  ridge: number;
  shachi: number;
  /** 最上層のまわりの廻縁と高欄（大阪） */
  balcony?: true;
  /** 窓の模様の幅 (m) */
  bay?: number;
}

/** 天守・櫓 1 つ：(x, z) を中心に。石垣の上の高さを返す */
function keep(out: Out, spec: KeepSpec, x: number, z: number): number {
  const yb = spec.base ? spec.base.y1 : 0;
  if (spec.base) stoneBase(out, x, z, spec.base.hx, spec.base.hz, spec.base.y0, spec.base.y1, spec.base.batter);
  const bay = spec.bay ?? 3.4;
  let y = yb - 0.3;
  spec.tiers.forEach((tier, i) => {
    const next = spec.tiers[i + 1];
    const eave = yb + tier.top;
    walls(out, tier.wall ?? 'wall', x, z, tier.hx, tier.hz, y, eave, bay, tier.vis);
    const ex = tier.hx + tier.over;
    const ez = tier.hz + tier.over;
    if (next) {
      // 下の層の屋根：上の層の壁まで。勾配は辺ごとに出の長さで決まる
      const rise = Math.min(ex - next.hx, ez - next.hz) * 0.62;
      skirt(out, KEEP_KEYS, x, z, ex, ez, eave, next.hx, next.hz, eave + rise, tier.up, tier.hx, tier.hz);
      for (const [side, at, hw, kind] of tier.gables ?? []) {
        const horiz = side === 'e' || side === 'w';
        const wallD = horiz ? next.hx : next.hz;
        const eaveD = horiz ? ex : ez;
        if (kind === 'k') {
          kara(out, KEEP_KEYS, x, z, side, at, hw, hw * 0.42, eaveD, wallD, eave + 0.15);
        } else {
          // 三角の面は、軒先から 4 割ほど上った所
          const front = eaveD - (eaveD - wallD) * 0.38;
          const yb2 = eave + rise * 0.38 ** 1.45 + 0.1;
          chidori(out, KEEP_KEYS, x, z, side, at, hw, front, wallD - 0.3, yb2);
        }
      }
      y = eave;
    } else {
      // 最上層：入母屋
      const alongX = tier.hx >= tier.hz;
      const ix = alongX ? tier.hx * 0.92 : tier.hx * 0.55;
      const iz = alongX ? tier.hz * 0.55 : tier.hz * 0.92;
      const rise1 = Math.min(ex - ix, ez - iz) * 0.5;
      skirt(out, KEEP_KEYS, x, z, ex, ez, eave, ix, iz, eave + rise1, tier.up, tier.hx, tier.hz);
      for (const [side, at, hw, kind] of tier.gables ?? []) {
        const horiz = side === 'e' || side === 'w';
        if (kind === 'k') kara(out, KEEP_KEYS, x, z, side, at, hw, hw * 0.42, horiz ? ex : ez, horiz ? ix : iz, eave + 0.15);
      }
      const ends = gableTop(out, KEEP_KEYS, x, z, ix, iz, eave + rise1, yb + spec.ridge);
      for (const p of spec.shachi > 0 ? ends : []) {
        const dir: [number, number] = [x - p[0], z - p[2]];
        const L = Math.hypot(dir[0], dir[1]) || 1;
        shachi(out, p[0], p[1], p[2], spec.shachi, [dir[0] / L, dir[1] / L]);
      }
      if (spec.balcony) balcony(out, x, z, tier.hx, tier.hz, y + 0.2);
    }
  });
  return yb;
}

/** 廻縁と高欄：最上層の床の高さ y の、壁の外 1.1m のまわりの縁と、黒い手すり */
function balcony(out: Out, x: number, z: number, hx: number, hz: number, y: number): void {
  const w = 1.1;
  const ax = hx + w;
  const az = hz + w;
  box(out, 'dark', x, y - 0.15, z - az + w / 2, 2 * ax, 0.3, w);
  box(out, 'dark', x, y - 0.15, z + az - w / 2, 2 * ax, 0.3, w);
  box(out, 'dark', x - ax + w / 2, y - 0.15, z, w, 0.3, 2 * az);
  box(out, 'dark', x + ax - w / 2, y - 0.15, z, w, 0.3, 2 * az);
  for (const [cx, cz, sx, sz] of [
    [x, z - az, 2 * ax, 0.12],
    [x, z + az, 2 * ax, 0.12],
    [x - ax, z, 0.12, 2 * az],
    [x + ax, z, 0.12, 2 * az],
  ] as Array<[number, number, number, number]>) {
    box(out, 'gold', cx, y + 0.95, cz, sx, 0.1, sz);
    box(out, 'dark', cx, y + 0.5, cz, sx, 0.08, sz);
  }
  for (let a = -ax; a <= ax + 0.01; a += 1.6) {
    box(out, 'dark', x + a, y + 0.5, z - az, 0.12, 1.0, 0.12);
    box(out, 'dark', x + a, y + 0.5, z + az, 0.12, 1.0, 0.12);
  }
  for (let a = -az; a <= az + 0.01; a += 1.6) {
    box(out, 'dark', x - ax, y + 0.5, z + a, 0.12, 1.0, 0.12);
    box(out, 'dark', x + ax, y + 0.5, z + a, 0.12, 1.0, 0.12);
  }
}

// ---------------------------------------------------------------- 御殿

/** 御殿の棟：[東 m, 北 m, 東西の半分 m, 南北の半分 m] */
type HallRect = [number, number, number, number];

/** 御殿：棟ごとに、白い壁と入母屋屋根。y0 = 床の高さ、wallH = 軒の高さ */
function palace(out: Out, cx: number, halls: HallRect[], y0: number, wallH: number, slope: number): void {
  for (const [e, nn, hx, hz] of halls) {
    const x = cx + e;
    const z = -nn;
    walls(out, 'palaceWall', x, z, hx, hz, y0 - 1, y0 + wallH, 3.6, wallH);
    const over = 1.7;
    const ex = hx + over;
    const ez = hz + over;
    const alongX = hx >= hz;
    const ix = alongX ? Math.max(hx - hz * 0.5, hx * 0.7) : hx * 0.5;
    const iz = alongX ? hz * 0.5 : Math.max(hz - hx * 0.5, hz * 0.7);
    const rise1 = Math.min(ex - ix, ez - iz) * slope;
    const eave = y0 + wallH;
    skirt(out, PALACE_KEYS, x, z, ex, ez, eave, ix, iz, eave + rise1, 0.35, hx, hz);
    gableTop(out, PALACE_KEYS, x, z, ix, iz, eave + rise1, eave + rise1 + Math.min(ix, iz) * slope * 1.25);
  }
}

// ---------------------------------------------------------------- 仕上げ

function finish(out: Out): CastleParts {
  const parts: CastleParts = {};
  for (const [key, list] of Object.entries(out) as Array<[CastleKey, THREE.BufferGeometry[]]>) {
    const prepared = list.map((g) => {
      const n = g.index ? g.toNonIndexed() : g;
      for (const name of Object.keys(n.attributes)) if (!['position', 'normal', 'uv'].includes(name)) n.deleteAttribute(name);
      if (!n.getAttribute('normal')) n.computeVertexNormals();
      if (!n.getAttribute('uv')) n.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(n.getAttribute('position').count * 2), 2));
      return n;
    });
    parts[key] = mergeGeometries(prepared)!;
  }
  return parts;
}

// ---------------------------------------------------------------- 大阪城

/** 大阪城天守閣の天守台の中心と向き（OpenStreetMap の天守台の外形 37×42m。東から北へ -5°） */
export const OSAKA_CASTLE = { lat: 34.687373, lon: 135.525855, deg: -5.2, ground: 31 };

/**
 * 大阪城天守閣（1931年、鉄筋コンクリートで再建）：高さ 13m ほどの天守台の上に、外から見て 5 重（中は 8 階）。
 * 白い漆喰の壁、緑青の銅瓦の屋根、軒先の金の瓦。最上層は黒い壁に金の伏虎と、まわりの廻縁と高欄。
 * 千鳥破風と唐破風を層ごとに付け、棟の両端に金の鯱。天守台の上からの高さは 41m ほど
 */
export function buildOsakaCastle(cx: number): CastleParts {
  const out: Out = {};
  keep(
    out,
    {
      base: { hx: 18.5, hz: 20.8, y0: -4, y1: 12.5, batter: 0.24 },
      tiers: [
        { hx: 16.6, hz: 18.6, top: 8.6, over: 2.4, up: 1.0, vis: 5.2, gables: [['s', 0, 6, 'c'], ['n', 0, 6, 'c'], ['e', -6.5, 3.6, 'c'], ['e', 6.5, 3.6, 'c'], ['w', -6.5, 3.6, 'c'], ['w', 6.5, 3.6, 'c']] },
        { hx: 13.8, hz: 15.4, top: 15.2, over: 2.1, up: 0.9, vis: 4.3, gables: [['s', 0, 3.8, 'k'], ['n', 0, 3.8, 'k'], ['e', 0, 4.8, 'c'], ['w', 0, 4.8, 'c']] },
        { hx: 11.4, hz: 12.6, top: 21.2, over: 2.0, up: 0.85, vis: 4.0, gables: [['s', -4.6, 3, 'c'], ['s', 4.6, 3, 'c'], ['n', -4.6, 3, 'c'], ['n', 4.6, 3, 'c'], ['e', 0, 3.6, 'c'], ['w', 0, 3.6, 'c']] },
        { hx: 9.4, hz: 10.3, top: 26.6, over: 1.9, up: 0.8, vis: 3.7, gables: [['s', 0, 3.2, 'k'], ['n', 0, 3.2, 'k'], ['e', 0, 3.4, 'c'], ['w', 0, 3.4, 'c']] },
        { hx: 7.4, hz: 8.0, top: 32.4, over: 2.1, up: 0.9, vis: 4.2, wall: 'topWall' },
      ],
      ridge: 38.6,
      shachi: 2.6,
      balcony: true,
      bay: 3.2,
    },
    cx,
    0,
  );
  return finish(out);
}

// ---------------------------------------------------------------- 名古屋城

/** 名古屋城の大天守の天守台（OpenStreetMap 36×40m、東から北へ 5.5°）。地面は本丸（標高 14m）、天守台の上は 23m */
export const NAGOYA_CASTLE = { lat: 35.185582, lon: 136.899086, deg: 5.5, ground: 14 };
/** 小天守（大天守の南南東）と、つなぐ橋台 */
export const NAGOYA_SMALL_KEEP = { lat: 35.185134, lon: 136.899284, deg: 2.2, ground: 14 };
/** 本丸御殿（2018年に復元）。OpenStreetMap の外形（中庭のある形）を長方形の棟に分けたもの */
export const NAGOYA_PALACE = { lat: 35.184864, lon: 136.899724, deg: 4.3, ground: 14 };

/**
 * 名古屋城の大天守（1959年再建）：西と北は水の無い堀から 17m、東の本丸から 9m の天守台の上に、5 重 5 階。
 * 白い漆喰の壁、緑青の銅瓦の屋根、棟の両端に金の鯱（金鯱）。2 重目と 4 重目に大きな千鳥破風、3 重目に唐破風
 */
export function buildNagoyaCastle(cx: number): CastleParts {
  const out: Out = {};
  keep(
    out,
    {
      base: { hx: 18.15, hz: 19.8, y0: -10, y1: 9, batter: 0.22 },
      tiers: [
        { hx: 17.0, hz: 18.6, top: 7.6, over: 2.3, up: 0.9, vis: 4.6, gables: [['e', -7, 3, 'c'], ['e', 7, 3, 'c'], ['w', -7, 3, 'c'], ['w', 7, 3, 'c']] },
        { hx: 14.8, hz: 16.2, top: 14.0, over: 2.1, up: 0.9, vis: 4.2, gables: [['s', 0, 6.2, 'c'], ['n', 0, 6.2, 'c'], ['e', 0, 6.4, 'c'], ['w', 0, 6.4, 'c']] },
        { hx: 12.4, hz: 13.6, top: 20.0, over: 2.0, up: 0.85, vis: 4.0, gables: [['s', 0, 3.6, 'k'], ['n', 0, 3.6, 'k'], ['e', -4.6, 3, 'c'], ['e', 4.6, 3, 'c'], ['w', -4.6, 3, 'c'], ['w', 4.6, 3, 'c']] },
        { hx: 10.0, hz: 11.0, top: 25.6, over: 1.9, up: 0.8, vis: 3.8, gables: [['s', 0, 4, 'c'], ['n', 0, 4, 'c'], ['e', 0, 4.2, 'c'], ['w', 0, 4.2, 'c']] },
        { hx: 7.8, hz: 8.6, top: 31.0, over: 2.0, up: 0.9, vis: 3.9 },
      ],
      ridge: 36.1,
      shachi: 2.6,
      bay: 3.0,
    },
    cx,
    0,
  );
  return finish(out);
}

/** 名古屋城の小天守（2 重 2 階）と、大天守の天守台へ渡る橋台（両側に白い塀）。大天守の天守台の南の端は北へ 30m・西へ 18m */
export function buildNagoyaSmallKeep(cx: number): CastleParts {
  const out: Out = {};
  keep(
    out,
    {
      base: { hx: 14.9, hz: 10.5, y0: -3, y1: 4, batter: 0.24 },
      tiers: [
        { hx: 14.0, hz: 9.6, top: 6.8, over: 2.0, up: 0.8, vis: 4.2, gables: [['s', 0, 4.6, 'c'], ['n', 0, 4.6, 'c']] },
        { hx: 10.4, hz: 7.0, top: 11.6, over: 1.8, up: 0.7, vis: 3.6 },
      ],
      ridge: 15.4,
      shachi: 1.7,
      bay: 3.0,
    },
    cx,
    0,
  );
  // 橋台：小天守の北の端（北へ 10.5m）から大天守の天守台（北へ 30m）まで、幅 9m・高さ 4m の石垣に、両側の塀
  const x = cx - 7;
  stoneBase(out, x, -20.3, 4.5, 10.2, -3, 4, 0.2);
  for (const side of [-1, 1]) {
    walls(out, 'palaceGable', x + side * 4.1, -20.3, 0.2, 10, 4, 6.2, 4, 2.2);
    const t = new Tris();
    const z0 = -30.3;
    const z1 = -10.3;
    const xs = x + side * 4.1;
    t.quad([xs - 0.6, 6.0, z0], [xs - 0.6, 6.0, z1], [xs, 6.6, z1], [xs, 6.6, z0], [0, 0], [20, 0], [20, 1], [0, 1]);
    t.quad([xs + 0.6, 6.0, z0], [xs + 0.6, 6.0, z1], [xs, 6.6, z1], [xs, 6.6, z0], [0, 0], [20, 0], [20, 1], [0, 1]);
    t.flush(out, 'roof');
  }
  return finish(out);
}

const NAGOYA_PALACE_HALLS: HallRect[] = [
  [-10, 31, 9, 22],
  [21.5, -15, 14.5, 12],
  [-25.5, -9.5, 14.5, 11.5],
  [10, 9, 18, 8],
  [51.5, -11, 8.5, 15],
  [-32.5, 8, 20.5, 3],
  [-2.5, 1.5, 18.5, 6.5],
  [-48, -2.5, 5, 7.5],
  [-22, 11.5, 10, 6.5],
  [48.5, -3.5, 11.5, 7.5],
  [30, -9.5, 5, 17.5],
  [34, -21, 27, 5],
  [56, -20.5, 5, 10.5],
];

/** 名古屋城の本丸御殿：檜の柱と白い壁、柿葺き（板の屋根）の、低い棟の集まり */
export function buildNagoyaPalace(cx: number): CastleParts {
  const out: Out = {};
  palace(out, cx, NAGOYA_PALACE_HALLS, 0.8, 4.4, 0.55);
  return finish(out);
}

// ---------------------------------------------------------------- 熊本城

/** 熊本城の大天守の天守台（OpenStreetMap の天守閣の外形の南の部分 28×24m）。地面は本丸（標高 45m） */
export const KUMAMOTO_CASTLE = { lat: 32.806045, lon: 130.705863, deg: -0.5, ground: 45 };
/** 宇土櫓（大天守の西 100m）。地面は標高 45.5m */
export const KUMAMOTO_UTO = { lat: 32.806511, lon: 130.704813, deg: -1.2, ground: 45.5 };
/** 本丸御殿（2008年に復元。大天守の南東） */
export const KUMAMOTO_PALACE = { lat: 32.805519, lon: 130.706391, deg: 0.3, ground: 50 };

/**
 * 熊本城の大天守（3 重 6 階）と小天守（2 重 4 階、大天守の北西につながる）：下ほど大きく反る石垣（武者返し）の上に、
 * 黒い下見板の壁と上の白い漆喰、黒っぽい瓦の屋根、千鳥破風。2021年に地震から復旧した姿
 */
export function buildKumamotoCastle(cx: number): CastleParts {
  const out: Out = {};
  // 小天守を先に（大天守の石垣と重なる所は大天守が覆う）
  keep(
    out,
    {
      base: { hx: 11.4, hz: 14.6, y0: -4, y1: 8, batter: 0.42 },
      tiers: [
        { hx: 9.4, hz: 11.0, top: 9.2, over: 2.2, up: 0.9, vis: 6.0, gables: [['e', 0, 4, 'c'], ['w', 0, 4, 'c'], ['n', 0, 3.6, 'c']] },
        { hx: 6.8, hz: 7.8, top: 16.4, over: 1.9, up: 0.8, vis: 4.2 },
      ],
      ridge: 21.4,
      shachi: 1.6,
      bay: 2.8,
    },
    cx - 5.85,
    -26.8,
  );
  keep(
    out,
    {
      base: { hx: 14.0, hz: 12.1, y0: -4, y1: 9, batter: 0.42 },
      tiers: [
        { hx: 13.6, hz: 11.7, top: 10.4, over: 2.5, up: 1.1, vis: 7.2, gables: [['s', -5, 3.6, 'c'], ['s', 5, 3.6, 'c'], ['n', -5, 3.6, 'c'], ['n', 5, 3.6, 'c'], ['e', 0, 4.6, 'c'], ['w', 0, 4.6, 'c']] },
        { hx: 10.6, hz: 8.8, top: 19.4, over: 2.2, up: 0.95, vis: 5.4, gables: [['s', 0, 4.2, 'c'], ['n', 0, 4.2, 'c'], ['e', 0, 3.8, 'c'], ['w', 0, 3.8, 'c']] },
        { hx: 7.4, hz: 6.2, top: 25.2, over: 2.0, up: 0.9, vis: 4.2 },
      ],
      ridge: 30.8,
      shachi: 2.0,
      bay: 2.8,
    },
    cx,
    0,
  );
  return finish(out);
}

/**
 * 宇土櫓（3 重 5 階、築城の頃から残る櫓）：大天守と同じ黒い下見板と白い漆喰。南へ延びる 1 重の続櫓（長さ 31m）
 */
export function buildKumamotoUto(cx: number): CastleParts {
  const out: Out = {};
  keep(
    out,
    {
      base: { hx: 11.0, hz: 9.3, y0: -3, y1: 0.8, batter: 0.15 },
      tiers: [
        { hx: 10.4, hz: 8.8, top: 7.4, over: 2.1, up: 0.9, vis: 5.0, gables: [['n', 0, 3.6, 'c'], ['s', 0, 3.6, 'c'], ['w', 0, 3.4, 'c']] },
        { hx: 8.0, hz: 6.6, top: 12.4, over: 1.8, up: 0.8, vis: 3.8 },
        { hx: 5.6, hz: 4.8, top: 15.8, over: 1.7, up: 0.75, vis: 3.0 },
      ],
      ridge: 18.6,
      shachi: 1.3,
      bay: 2.8,
    },
    cx,
    0,
  );
  // 続櫓：南へ（北 -9.4〜-40.4m、西へ 7.7m）
  keep(
    out,
    {
      base: { hx: 4.3, hz: 15.5, y0: -3, y1: 0.5, batter: 0.15 },
      tiers: [{ hx: 4.0, hz: 15.2, top: 4.4, over: 1.5, up: 0.5, vis: 3.6 }],
      ridge: 7.6,
      shachi: 0,
      bay: 2.8,
    },
    cx - 7.7,
    24.9,
  );
  return finish(out);
}

const KUMAMOTO_PALACE_HALLS: HallRect[] = [
  [-38.9, 3, 6.1, 5.1],
  [-23.6, -5.3, 9.1, 13.5],
  [-0.15, -6.95, 14.35, 11.65],
  [2.45, 8.8, 7.75, 4.1],
  [9.15, -29.1, 5.15, 10.5],
  [25.15, -3.65, 10.95, 17.65],
  [33.2, 22, 2.6, 8],
];

/** 熊本城の本丸御殿：黒い下見板と白い漆喰の壁、黒っぽい瓦の入母屋屋根の棟の集まり（大広間・大御台所など） */
export function buildKumamotoPalace(cx: number): CastleParts {
  const out: Out = {};
  palace(out, cx, KUMAMOTO_PALACE_HALLS, 0.5, 4.6, 0.6);
  return finish(out);
}

// ---------------------------------------------------------------- 材質

function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, clampV = false): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d')!);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = clampV ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  texture.anisotropy = 8;
  return texture;
}

/** 決まった乱数（模様を毎回同じにする） */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;

/** 石垣：大小の石を積んだ模様（3m で 1 枚） */
function stoneTexture(base: number, seed: number): THREE.CanvasTexture {
  return canvasTexture(128, 128, (g) => {
    const r = rng(seed);
    g.fillStyle = '#77736b';
    g.fillRect(0, 0, 128, 128);
    const c = new THREE.Color(base);
    for (let y = 0; y < 128; ) {
      const h = 9 + Math.floor(r() * 9);
      for (let x = -Math.floor(r() * 20); x < 128; ) {
        const w = 14 + Math.floor(r() * 22);
        const k = 0.86 + r() * 0.24;
        g.fillStyle = `rgb(${Math.min(255, c.r * 255 * k)}, ${Math.min(255, c.g * 255 * k)}, ${Math.min(255, c.b * 255 * k)})`;
        g.beginPath();
        g.roundRect(x + 1, y + 1, w - 2, h - 2, 3);
        g.fill();
        x += w;
      }
      y += h;
    }
  });
}

/** 瓦：軒に沿って 0.5m で 2 列の丸瓦の筋と、斜面の向きの段 */
function tileTexture(base: number, line: number): THREE.CanvasTexture {
  return canvasTexture(32, 64, (g) => {
    g.fillStyle = hex(base);
    g.fillRect(0, 0, 32, 64);
    g.fillStyle = hex(line);
    g.fillRect(0, 0, 5, 64);
    g.fillRect(16, 0, 5, 64);
    g.fillStyle = 'rgba(255,255,255,0.12)';
    g.fillRect(6, 0, 2, 64);
    g.fillRect(22, 0, 2, 64);
    g.fillStyle = 'rgba(0,0,0,0.12)';
    for (let y = 0; y < 64; y += 8) g.fillRect(0, y, 32, 1);
  });
}

interface WallLook {
  plaster: string;
  /** 下見板（黒い板）の割合（下から）。0 なら全部漆喰 */
  board: number;
  frame: string;
  bars: string;
}

/** 層の壁：1 区画に窓 1 つ（下の屋根に隠れない所の真ん中より少し上） */
function wallTexture(look: WallLook): THREE.CanvasTexture {
  return canvasTexture(
    64,
    128,
    (g) => {
      g.fillStyle = look.plaster;
      g.fillRect(0, 0, 64, 128);
      if (look.board > 0) {
        const top = 128 * (1 - look.board);
        g.fillStyle = '#1c1b1a';
        g.fillRect(0, top, 64, 128 - top);
        g.fillStyle = 'rgba(255,255,255,0.07)';
        for (let y = top + 6; y < 128; y += 7) g.fillRect(0, y, 64, 1);
        g.fillStyle = 'rgba(0,0,0,0.5)';
        for (let x = 0; x < 64; x += 32) g.fillRect(x, top, 2, 128 - top);
        g.fillStyle = 'rgba(0,0,0,0.25)';
        g.fillRect(0, top, 64, 2);
      } else {
        // 漆喰の柱型（区画の境）と、長押の横線
        g.fillStyle = 'rgba(0,0,0,0.06)';
        g.fillRect(0, 0, 2, 128);
        g.fillRect(0, 30, 64, 2);
      }
      // 窓：横 26px・縦 34px（区画の真ん中、下から 4 割〜7 割）
      const wy = look.board > 0 ? 128 * (1 - look.board) + 14 : 40;
      g.fillStyle = look.frame;
      g.fillRect(17, wy - 3, 30, 40);
      g.fillStyle = '#151718';
      g.fillRect(20, wy, 24, 34);
      g.fillStyle = look.bars;
      for (let x = 22; x < 44; x += 4) g.fillRect(x, wy, 1.6, 34);
    },
    true,
  );
}

/** 大阪城の最上層：黒漆の壁に、金の伏虎と鶴、金の長押、真ん中に窓 */
function osakaTopTexture(): THREE.CanvasTexture {
  return canvasTexture(
    128,
    128,
    (g) => {
      g.fillStyle = '#121212';
      g.fillRect(0, 0, 128, 128);
      g.fillStyle = '#d6a93a';
      g.fillRect(0, 10, 128, 5);
      g.fillRect(0, 112, 128, 5);
      g.fillRect(0, 0, 3, 128);
      // 窓
      g.fillStyle = '#d6a93a';
      g.fillRect(48, 34, 32, 56);
      g.fillStyle = '#1a1c1d';
      g.fillRect(51, 37, 26, 50);
      g.fillStyle = '#6b5a2c';
      for (let x = 54; x < 76; x += 5) g.fillRect(x, 37, 1.6, 50);
      // 伏虎（左右）：体・頭・脚・尾
      g.fillStyle = '#e2b341';
      for (const ox of [8, 86]) {
        g.beginPath();
        g.ellipse(ox + 17, 72, 15, 8, 0, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.ellipse(ox + 32, 64, 7, 6, 0, 0, Math.PI * 2);
        g.fill();
        g.fillRect(ox + 4, 76, 4, 12);
        g.fillRect(ox + 26, 76, 4, 12);
        g.fillRect(ox - 2, 66, 8, 3);
        g.fillStyle = '#121212';
        for (let k = 0; k < 4; k++) g.fillRect(ox + 9 + k * 6, 66, 2, 12);
        g.fillStyle = '#e2b341';
      }
      // 鶴（上）
      for (const ox of [14, 92]) {
        g.beginPath();
        g.moveTo(ox, 30);
        g.lineTo(ox + 22, 22);
        g.lineTo(ox + 12, 32);
        g.closePath();
        g.fill();
      }
    },
    true,
  );
}

/** 妻の三角：白い漆喰（大阪は金の縁取りと懸魚、名古屋は銅の縁） */
function gableTexture(style: CastleStyle): THREE.CanvasTexture {
  return canvasTexture(64, 64, (g) => {
    g.fillStyle = style === 'kumamoto' ? '#eeece6' : '#f3f1eb';
    g.fillRect(0, 0, 64, 64);
    if (style === 'osaka') {
      g.fillStyle = '#d4a63a';
      g.fillRect(0, 0, 64, 4);
      g.beginPath();
      g.ellipse(32, 46, 7, 9, 0, 0, Math.PI * 2);
      g.fill();
      g.fillRect(14, 30, 36, 3);
    } else if (style === 'nagoya') {
      g.fillStyle = '#6f9f8d';
      g.fillRect(0, 0, 64, 4);
      g.fillStyle = '#d4a63a';
      g.beginPath();
      g.ellipse(32, 48, 5, 7, 0, 0, Math.PI * 2);
      g.fill();
    } else {
      g.fillStyle = '#26282b';
      g.fillRect(0, 0, 64, 4);
      g.fillRect(30, 30, 4, 34);
    }
  });
}

/** 御殿の壁：柱と長押（木）、白い壁、下の腰（熊本は黒い板、名古屋は白木） */
function palaceWallTexture(style: CastleStyle): THREE.CanvasTexture {
  return canvasTexture(
    64,
    64,
    (g) => {
      const wood = style === 'kumamoto' ? '#2a2420' : '#a8865f';
      g.fillStyle = '#f1eee6';
      g.fillRect(0, 0, 64, 64);
      g.fillStyle = style === 'kumamoto' ? '#211f1d' : '#c9ab7f';
      g.fillRect(0, 40, 64, 24);
      g.fillStyle = wood;
      g.fillRect(0, 0, 5, 64);
      g.fillRect(32, 0, 4, 64);
      g.fillRect(0, 14, 64, 3);
      g.fillRect(0, 38, 64, 3);
      // 格子の窓・戸（下の段）
      g.fillStyle = style === 'kumamoto' ? '#3a332c' : '#8c6b47';
      for (let x = 8; x < 30; x += 4) g.fillRect(x, 44, 1.5, 18);
      for (let x = 39; x < 62; x += 4) g.fillRect(x, 44, 1.5, 18);
    },
    true,
  );
}

export function createCastleMaterials(style: CastleStyle): Record<CastleKey, THREE.MeshStandardMaterial> {
  const mat = (params: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial({ roughness: 0.75, side: THREE.DoubleSide, ...params });
  const roofColor = style === 'kumamoto' ? [0x43464b, 0x2f3236] : style === 'osaka' ? [0x6aa592, 0x4f8a77] : [0x75a493, 0x5b8b79];
  const stoneColor = style === 'kumamoto' ? 0xb9b2a5 : style === 'osaka' ? 0xc8c0b1 : 0xc0b6a4;
  const look: WallLook =
    style === 'kumamoto'
      ? { plaster: '#efede7', board: 0.72, frame: '#141414', bars: '#5a5a58' }
      : style === 'osaka'
        ? { plaster: '#f4f2ec', board: 0, frame: '#3e4f49', bars: '#7f948c' }
        : { plaster: '#f3f1ea', board: 0, frame: '#5f8e7d', bars: '#8fb3a4' };
  const gold = mat({ color: 0xe1b14a, roughness: 0.28, metalness: 0.85 });
  const palaceRoof = style === 'kumamoto' ? 0x4a4c50 : 0x7a6f61;
  return {
    stone: mat({ map: stoneTexture(stoneColor, style === 'kumamoto' ? 7 : style === 'osaka' ? 3 : 5), roughness: 0.92 }),
    stoneTop: mat({ color: 0xb8b1a1, roughness: 0.95 }),
    wall: mat({ map: wallTexture(look), roughness: 0.8 }),
    topWall: mat({ map: osakaTopTexture(), roughness: 0.4, metalness: 0.2 }),
    roof: mat({ map: tileTexture(roofColor[0], roofColor[1]), roughness: style === 'kumamoto' ? 0.7 : 0.55, metalness: style === 'kumamoto' ? 0.1 : 0.25 }),
    ridge: mat({ color: roofColor[1], roughness: 0.6 }),
    fascia: style === 'osaka' ? gold : mat({ color: style === 'kumamoto' ? 0x2b2d30 : 0xeceae2, roughness: 0.7 }),
    soffit: mat({ color: 0xebe8e0, roughness: 0.85 }),
    gable: mat({ map: gableTexture(style), roughness: 0.8 }),
    barge: style === 'osaka' ? gold : mat({ color: style === 'kumamoto' ? 0x26282b : roofColor[1], roughness: 0.6 }),
    shachi: style === 'kumamoto' ? mat({ color: 0x3a3833, roughness: 0.5, metalness: 0.4 }) : gold,
    gold,
    dark: mat({ color: 0x1a1a1b, roughness: 0.5 }),
    palaceWall: mat({ map: palaceWallTexture(style), roughness: 0.85 }),
    palaceRoof: mat({ map: tileTexture(palaceRoof, style === 'kumamoto' ? 0x37393c : 0x625849), roughness: 0.8 }),
    palaceRidge: mat({ color: style === 'kumamoto' ? 0x2f3134 : 0x4f463b, roughness: 0.7 }),
    palaceGable: mat({ color: 0xefece4, roughness: 0.85 }),
  };
}
