import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { facadeMaterial } from './azabudaiHills';
import { beam } from './fukuokaTower';

/**
 * 鹿児島中央駅の東口のまわり。写真と OpenStreetMap の外形を参考に作る。
 * 座標：x = 線路の向き（北から東へ 10°、北が +）、y = 上、z = 東（駅前広場の向き）。建物ごとに中心を (cx, 0, 0) に置く。
 *
 * - アミュプラザ鹿児島（2004年）：線路の東に沿った長さ 180m・奥行き 57m の商業ビル。
 *   南の端は黒いガラスの塔（高さ 44m、足元 2 階分は赤いれんが、「鹿児島中央駅」の金の文字とアミュの印）、
 *   真ん中は白い壁にピンクの細い横線と横長の窓の 6 階（30m）、北の端はピンクの壁。
 *   南の入口の前に白い鉄骨のアーチの大屋根
 * - 観覧車アミュラン：屋上に、直径 56m（てっぺん 91m）の赤い観覧車。白いスポーク、赤い A 字の脚、ゴンドラ 36 台。
 *   車輪の面は建物の長い向き（駅前広場から正面に丸く見える）
 * - Li-Ka1920 とザ・パークハウス鹿児島中央タワー（2023年）：南の中央町19・20番街区。
 *   角の丸いガラスと白い帯の 7 階の低層部の上に、角の丸い 100m の住まいの塔。駅とのデッキ、南国センタービルとのデッキ
 * - 南国センタービル：Li-Ka の東。白い横の帯とガラスの 9 階、北東の角を斜めに落とす
 * - 駅の南の線路わきの赤白の鉄塔（通信の塔）：白い 3 階の建物の屋上から、高さ 62m まで
 * - 鹿児島県立甲南高校（駅の南東 900m）：南に開いた U の字の白い 4 階の校舎（北東の角は丸く、屋上に小さなドーム、
 *   屋根は茶色い屋上緑化）、南西のかまぼこ屋根の体育館、西の小さな棟、南東の別棟。運動場は地面の航空写真のまま
 *   （甲南高校だけは x = 東、z = 南）
 */
export type KagoshimaKey =
  | 'amuBlack'
  | 'brick'
  | 'amuWall'
  | 'ribbon'
  | 'glass'
  | 'pink'
  | 'white'
  | 'red'
  | 'roofTop'
  | 'gondolaGlass'
  | 'sign'
  | 'logo'
  | 'likaGlass'
  | 'likaTower'
  | 'nangoku'
  | 'railGlass'
  | 'deck'
  | 'green'
  | 'school'
  | 'roofGarden'
  | 'gymRoof';
export type KagoshimaParts = Partial<Record<KagoshimaKey, THREE.BufferGeometry>>;

type P2 = [number, number];
type Lists = Partial<Record<KagoshimaKey, THREE.BufferGeometry[]>>;

/** 建物の長い向き（東から北へ, 度）。線路と同じ */
export const KAGOSHIMA_CHUO_DEG = 80;

const add = (out: Lists, key: KagoshimaKey, g: THREE.BufferGeometry) => (out[key] ??= []).push(g);

function signedArea(pts: P2[]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  return a;
}

/** 辺 a→b の外向きの向き（平面 (x, z)） */
function outward(a: P2, b: P2, ccw: boolean): P2 {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const nx = (b[1] - a[1]) / len;
  const nz = -(b[0] - a[0]) / len;
  return ccw ? [nx, nz] : [-nx, -nz];
}

/** 平面 pts（(x, z)、中心からの位置）を y0〜y1 に立てた壁。uv は横 panel m・縦 floor m で 1 枚 */
function prism(out: Lists, key: KagoshimaKey, cx: number, pts: P2[], y0: number, y1: number, panel: number, floor: number): void {
  const ccw = signedArea(pts) > 0;
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-3) continue;
    const [nx, nz] = outward(a, b, ccw);
    const s0 = s / panel;
    const s1 = (s + len) / panel;
    const t0 = y0 / floor;
    const t1 = y1 / floor;
    pos.push(cx + a[0], y0, a[1], cx + b[0], y0, b[1], cx + b[0], y1, b[1], cx + a[0], y0, a[1], cx + b[0], y1, b[1], cx + a[0], y1, a[1]);
    for (let k = 0; k < 6; k++) nor.push(nx, 0, nz);
    uv.push(s0, t0, s1, t0, s1, t1, s0, t0, s1, t1, s0, t1);
    s += len;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  add(out, key, g);
}

/** 平面 pts の平らな面（高さ y） */
function cap(out: Lists, key: KagoshimaKey, cx: number, pts: P2[], y: number): void {
  const shape = new THREE.Shape(pts.map(([x, z]) => new THREE.Vector2(x, -z)));
  const g = new THREE.ShapeGeometry(shape).toNonIndexed();
  g.rotateX(-Math.PI / 2);
  g.translate(cx, y, 0);
  add(out, key, g);
}

/** 平面 pts を外へ d m 広げた形（d < 0 なら縮める） */
function offset(pts: P2[], d: number): P2[] {
  const ccw = signedArea(pts) > 0;
  return pts.map((p, i) => {
    const n1 = outward(pts[(i + pts.length - 1) % pts.length], p, ccw);
    const n2 = outward(p, pts[(i + 1) % pts.length], ccw);
    const mx = n1[0] + n2[0];
    const mz = n1[1] + n2[1];
    const m = Math.hypot(mx, mz) || 1;
    const k = d / Math.max(0.3, (mx * n1[0] + mz * n1[1]) / m);
    return [p[0] + (mx / m) * k, p[1] + (mz / m) * k];
  });
}

/** 角の丸い四角（x0〜x1, z0〜z1）。r は角ごとの半径（(x0,z0)・(x1,z0)・(x1,z1)・(x0,z1) の順） */
function rounded(x0: number, x1: number, z0: number, z1: number, r: [number, number, number, number]): P2[] {
  const corners: Array<[number, number, number, number]> = [
    [x0 + r[0], z0 + r[0], Math.PI, r[0]],
    [x1 - r[1], z0 + r[1], -Math.PI / 2, r[1]],
    [x1 - r[2], z1 - r[2], 0, r[2]],
    [x0 + r[3], z1 - r[3], Math.PI / 2, r[3]],
  ];
  const pts: P2[] = [];
  for (const [cxr, czr, a0, rad] of corners) {
    const n = rad > 0.5 ? 8 : 0;
    for (let i = 0; i <= n; i++) {
      const a = a0 + ((Math.PI / 2) * i) / Math.max(1, n);
      pts.push([cxr + Math.cos(a) * rad, czr + Math.sin(a) * rad]);
      if (n === 0) break;
    }
  }
  return pts;
}

/** 壁に貼る板（x0〜x1, y0〜y1、z の位置、dir = +1 なら東向き）。unit = true なら uv は 0〜1、そうでなければ panel m・floor m で 1 枚 */
function plate(
  out: Lists,
  key: KagoshimaKey,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z: number,
  dir: 1 | -1,
  panel = 0,
  floor = 0,
): void {
  const g = new THREE.PlaneGeometry(x1 - x0, y1 - y0).toNonIndexed();
  if (panel > 0) {
    const uv = g.getAttribute('uv');
    const p = g.getAttribute('position');
    for (let i = 0; i < uv.count; i++) uv.setXY(i, (p.getX(i) + (x1 - x0) / 2 + x0) / panel, (p.getY(i) + (y1 - y0) / 2 + y0) / floor);
  }
  if (dir === -1) g.rotateY(Math.PI);
  g.translate((x0 + x1) / 2, (y0 + y1) / 2, z);
  add(out, key, g);
}

function box(out: Lists, key: KagoshimaKey, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): void {
  add(out, key, new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0).toNonIndexed().translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2));
}

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

function finish(out: Lists): KagoshimaParts {
  const parts: KagoshimaParts = {};
  for (const [key, list] of Object.entries(out) as Array<[KagoshimaKey, THREE.BufferGeometry[]]>) {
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

// ---------------------------------------------------------------- アミュプラザ鹿児島と観覧車

/** 奥行き（z）：西の端（コンコースの側）と東の端（駅前広場の側） */
const AMU_W = -28;
const AMU_E = 29;
const AMU_MAIN = 30;
const BLACK_H = 44;
const PINK_H = 28;
/** 観覧車：中心の位置（建物の中心から x の向きに）、z、高さ、ゴンドラの吊り元の半径 */
const WHEEL_X = -31;
const WHEEL_Z = 12.6;
const HUB = 63;
const PIVOT_R = 28;
const RIM_R = 27.2;
const INNER_R = 24.8;
const GONDOLAS = 36;

/**
 * アミュプラザ鹿児島と観覧車。中心 (cx, 0, 0) は建物の長い向きの真ん中（南の端から 90m）
 */
export function buildAmuPlaza(cx: number): KagoshimaParts {
  const out: Lists = {};
  const xS = cx - 90; // 南の端
  const xB = cx - 45; // 黒い塔と白い本体の境
  const xP = cx + 45; // 白い本体とピンクの境
  const xN = cx + 91; // 北の端

  // ---- 南の黒い塔：足元 10m は赤いれんが ----
  const black: P2[] = [
    [xS - cx, AMU_W],
    [xB - cx, AMU_W],
    [xB - cx, AMU_E],
    [xS - cx, AMU_E],
  ];
  prism(out, 'amuBlack', cx, black, 0, BLACK_H, 3.2, 4.4);
  cap(out, 'roofTop', cx, black, BLACK_H);
  prism(out, 'white', cx, offset(black, 0.3), BLACK_H - 1.2, BLACK_H + 0.4, 3.2, 4.4);
  prism(out, 'brick', cx, offset(black, 0.4), 0, 10, 4, 5);
  cap(out, 'brick', cx, offset(black, 0.4), 10);
  // 屋上の機械室
  box(out, 'roofTop', xS + 8, xS + 26, BLACK_H, BLACK_H + 4, AMU_W + 10, AMU_W + 34);
  // 「鹿児島中央駅」の金の文字と、アミュの印（東の面）
  plate(out, 'sign', xS + 22, xS + 44, 10.8, 14.2, AMU_E + 0.08, 1);
  plate(out, 'logo', xS + 9, xS + 19, 29, 39, AMU_E + 0.08, 1);

  // ---- 白い本体 ----
  const main: P2[] = [
    [xB - cx, AMU_W],
    [xP - cx, AMU_W],
    [xP - cx, AMU_E],
    [xB - cx, AMU_E],
  ];
  prism(out, 'amuWall', cx, main, 0, AMU_MAIN, 3.2, 4.4);
  cap(out, 'roofTop', cx, main, AMU_MAIN);
  prism(out, 'white', cx, offset(main, 0.3), AMU_MAIN - 0.8, AMU_MAIN + 1.0, 3.2, 4.4);
  // 1・2 階の店の前のガラスと、上の 2 段の横長の窓（東と西）
  plate(out, 'glass', xB, xP, 0, 9.5, AMU_E + 0.06, 1, 3, 4.4);
  plate(out, 'glass', xB, xP, 0, 9.5, AMU_W - 0.06, -1, 3, 4.4);
  for (const [y0, y1] of [
    [17.8, 20.6],
    [23.4, 26.2],
  ]) {
    plate(out, 'ribbon', xB + 20, xP - 6, y0, y1, AMU_E + 0.06, 1, 3.2, 2.8);
    plate(out, 'ribbon', xB + 6, xP - 6, y0, y1, AMU_W - 0.06, -1, 3.2, 2.8);
  }
  // 吹き抜けの縦のガラス
  plate(out, 'glass', xB + 33, xB + 41, 9.5, AMU_MAIN - 1, AMU_E + 0.07, 1, 3, 4.4);

  // ---- 北のピンクの棟 ----
  const pink: P2[] = [
    [xP - cx, AMU_W],
    [xN - cx, AMU_W],
    [xN - cx, AMU_E],
    [xP - cx, AMU_E],
  ];
  prism(out, 'pink', cx, pink, 0, PINK_H, 3.2, 4.4);
  cap(out, 'roofTop', cx, pink, PINK_H);
  prism(out, 'white', cx, offset(pink, 0.3), PINK_H - 0.8, PINK_H + 0.6, 3.2, 4.4);
  plate(out, 'glass', xP, xN, 0, 5, AMU_E + 0.06, 1, 3, 4.4);
  plate(out, 'ribbon', xP + 22, xN - 2, 7, 10, AMU_E + 0.06, 1, 3.2, 3);
  // 丸い窓（白い枠とガラス）
  const ring = new THREE.RingGeometry(2.4, 3.2, 24).toNonIndexed().translate(xP + 14, 19, AMU_E + 0.08);
  add(out, 'white', ring);
  add(out, 'gondolaGlass', new THREE.CircleGeometry(2.4, 24).toNonIndexed().translate(xP + 14, 19, AMU_E + 0.07));

  // ---- 南の入口の白いアーチの大屋根（黒い塔の北の横から、広場へ 13m 張り出す） ----
  const c0 = xB;
  const c1 = xB + 36;
  const zIn = AMU_E;
  const zOut = AMU_E + 13;
  const N = 18;
  const arch = (x: number) => 11.5 + 3.5 * Math.sin((Math.PI * (x - c0)) / (c1 - c0));
  const roofPos: number[] = [];
  for (let i = 0; i < N; i++) {
    const xa = c0 + ((c1 - c0) * i) / N;
    const xb = c0 + ((c1 - c0) * (i + 1)) / N;
    const ya = arch(xa);
    const yb = arch(xb);
    roofPos.push(xa, ya, zIn, xb, yb, zIn, xb, yb - 0.6, zOut, xa, ya, zIn, xb, yb - 0.6, zOut, xa, ya - 0.6, zOut);
  }
  const canopy = new THREE.BufferGeometry();
  canopy.setAttribute('position', new THREE.Float32BufferAttribute(roofPos, 3));
  canopy.computeVertexNormals();
  add(out, 'white', canopy);
  // 縁の鉄骨のトラス（上と下の弦材と斜材）
  const truss: THREE.BufferGeometry[] = [];
  for (let i = 0; i < N; i++) {
    const xa = c0 + ((c1 - c0) * i) / N;
    const xb = c0 + ((c1 - c0) * (i + 1)) / N;
    const top = (x: number) => V(x, arch(x) - 0.6, zOut);
    const bot = (x: number) => V(x, arch(x) - 2.4, zOut);
    beam(truss, top(xa), top(xb), 0.35);
    beam(truss, bot(xa), bot(xb), 0.3);
    beam(truss, top(xa), bot(xb), 0.18);
    beam(truss, V(xa, arch(xa), zIn), top(xa), 0.18);
  }
  for (const x of [c0 + 9, c0 + 27]) beam(truss, V(x, 0, zOut - 0.5), V(x, arch(x) - 2.4, zOut - 0.5), 0.6);
  for (const g of truss) add(out, 'white', g);

  // ---- 観覧車 ----
  const wx = cx + WHEEL_X;
  const red: THREE.BufferGeometry[] = [];
  const steel: THREE.BufferGeometry[] = [];
  const RING = 72;
  const at = (r: number, k: number, z: number) => {
    const a = (k / RING) * Math.PI * 2;
    return V(wx + Math.cos(a) * r, HUB + Math.sin(a) * r, WHEEL_Z + z);
  };
  for (const z of [-1.6, 1.6]) {
    for (let k = 0; k < RING; k++) {
      beam(red, at(RIM_R, k, z), at(RIM_R, k + 1, z), 0.6);
      beam(red, at(INNER_R, k, z), at(INNER_R, k + 1, z), 0.45);
      // 外と内の輪の間のジグザグ
      beam(red, at(k % 2 === 0 ? RIM_R : INNER_R, k, z), at(k % 2 === 0 ? INNER_R : RIM_R, k + 1, z), 0.22);
      // 白い内の輪
      beam(steel, at(13, k, z * 0.6), at(13, k + 1, z * 0.6), 0.3);
    }
    // 白いスポーク（ハブから内の輪へ）
    for (let k = 0; k < GONDOLAS; k++) {
      const kk = (k * RING) / GONDOLAS;
      beam(steel, at(1.8, kk, z * 0.4), at(INNER_R, kk, z), 0.2);
      beam(steel, at(13, kk, z * 0.6), at(INNER_R, kk + RING / GONDOLAS / 2, z), 0.14);
    }
  }
  // 前と後ろの輪をつなぐ材
  for (let k = 0; k < RING; k += 2) beam(red, at(RIM_R, k, -1.6), at(RIM_R, k, 1.6), 0.25);
  // ハブ（z の向きの太い軸）
  const hub = new THREE.CylinderGeometry(2.2, 2.2, 9, 16).toNonIndexed();
  hub.rotateX(Math.PI / 2);
  hub.translate(wx, HUB, WHEEL_Z);
  red.push(hub);
  // 赤い A 字の脚（車輪の前と後ろに 1 組ずつ。屋上の台まで）
  for (const z of [-4.6, 4.6]) {
    const top = V(wx, HUB, WHEEL_Z + z);
    for (const dx of [-17, 17]) {
      beam(red, top, V(wx + dx, AMU_MAIN + 1, WHEEL_Z + z * 1.6), 1.4);
    }
    // 脚どうしの横の材
    beam(red, V(wx - 9.3, HUB - 15, WHEEL_Z + z * 1.33), V(wx + 9.3, HUB - 15, WHEEL_Z + z * 1.33), 0.8);
  }
  // 乗り場の台
  box(out, 'white', wx - 8, wx + 8, AMU_MAIN, AMU_MAIN + 1.2, WHEEL_Z - 9, WHEEL_Z + 9);
  for (const g of red) add(out, 'red', g);
  for (const g of steel) add(out, 'white', g);
  // ゴンドラ（吊り元から下がる。白い箱の真ん中に青い窓の帯）
  for (let k = 0; k < GONDOLAS; k++) {
    const a = (k / GONDOLAS) * Math.PI * 2;
    const px = wx + Math.cos(a) * PIVOT_R;
    const py = HUB + Math.sin(a) * PIVOT_R;
    const g0 = py - 4.2;
    box(out, 'white', px - 1.2, px + 1.2, g0, g0 + 1.1, WHEEL_Z - 1.1, WHEEL_Z + 1.1);
    box(out, 'gondolaGlass', px - 1.15, px + 1.15, g0 + 1.1, g0 + 2.4, WHEEL_Z - 1.05, WHEEL_Z + 1.05);
    box(out, 'white', px - 1.25, px + 1.25, g0 + 2.4, g0 + 2.9, WHEEL_Z - 1.15, WHEEL_Z + 1.15);
    box(out, 'white', px - 0.1, px + 0.1, g0 + 2.9, py, WHEEL_Z - 0.1, WHEEL_Z + 0.1);
  }
  return finish(out);
}

// ---------------------------------------------------------------- Li-Ka1920 とザ・パークハウス鹿児島中央タワー

const LIKA_FLOOR = 4.8;
const LIKA_PODIUM = 7 * LIKA_FLOOR;
const LIKA_TOP = 100;

/** 屋根のある歩行者デッキ（a から b へ、幅 w、床の高さ y） */
function walkway(out: Lists, a: P2, b: P2, w: number, y: number): void {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ux = (b[0] - a[0]) / len;
  const uz = (b[1] - a[1]) / len;
  const nx = -uz * (w / 2);
  const nz = ux * (w / 2);
  const strip = (side: number, y0: number, y1: number, key: KagoshimaKey) => {
    const pos = [
      [a[0] + nx * side, y0, a[1] + nz * side],
      [b[0] + nx * side, y0, b[1] + nz * side],
      [b[0] + nx * side, y1, b[1] + nz * side],
      [a[0] + nx * side, y1, a[1] + nz * side],
    ];
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([...pos[0], ...pos[1], ...pos[2], ...pos[0], ...pos[2], ...pos[3]], 3));
    g.computeVertexNormals();
    add(out, key, g);
  };
  const slab = (y0: number, y1: number, grow: number, key: KagoshimaKey) => {
    const g = new THREE.BoxGeometry(len, y1 - y0, w + grow).toNonIndexed();
    g.rotateY(-Math.atan2(uz, ux));
    g.translate((a[0] + b[0]) / 2, (y0 + y1) / 2, (a[1] + b[1]) / 2);
    add(out, key, g);
  };
  slab(y - 0.7, y, 0, 'deck');
  slab(y + 3.2, y + 3.5, 1.2, 'white');
  for (const side of [-1, 1]) {
    strip(side, y, y + 1.2, 'railGlass');
    strip(side, y - 0.7, y, 'white');
  }
  // 屋根の柱と、真ん中の下の脚
  const n = Math.max(1, Math.round(len / 7));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const px = a[0] + (b[0] - a[0]) * t;
    const pz = a[1] + (b[1] - a[1]) * t;
    for (const side of [-1, 1]) {
      const g = new THREE.BoxGeometry(0.2, 3.2, 0.2).toNonIndexed().translate(px + nx * side, y + 1.6, pz + nz * side);
      add(out, 'white', g);
    }
  }
  const mid = new THREE.CylinderGeometry(0.5, 0.5, y - 0.7, 12).toNonIndexed().translate((a[0] + b[0]) / 2, (y - 0.7) / 2, (a[1] + b[1]) / 2);
  add(out, 'white', mid);
}

/**
 * Li-Ka1920 とザ・パークハウス鹿児島中央タワー。中心 (cx, 0, 0) は街区の真ん中
 */
export function buildLika(cx: number): KagoshimaParts {
  const out: Lists = {};
  // 低層部：街区いっぱい。北東の角（駅前の交差点の側）を大きく丸める
  const podium = rounded(-33, 32, -34, 34, [2, 2, 18, 3]);
  prism(out, 'likaGlass', cx, podium, 0, LIKA_PODIUM, 3, LIKA_FLOOR);
  cap(out, 'roofTop', cx, podium, LIKA_PODIUM);
  // 階ごとの白い帯（少し張り出す）
  for (let k = 1; k <= 7; k++) {
    const y = k * LIKA_FLOOR;
    prism(out, 'white', cx, offset(podium, 0.6), y - 1.1, y + (k === 7 ? 1.0 : 0.2), 3, LIKA_FLOOR);
  }
  // 低層部の屋上の緑（縁に沿って）
  cap(out, 'green', cx, offset(podium, -1.5), LIKA_PODIUM + 0.05);
  // 塔：角の丸い四角
  const tower = rounded(-24, 22, -8, 22, [11, 11, 11, 11]);
  prism(out, 'likaTower', cx, tower, LIKA_PODIUM, LIKA_TOP - 2, 3.2, 3.1);
  prism(out, 'white', cx, offset(tower, 0.3), LIKA_TOP - 2, LIKA_TOP, 3.2, 3.1);
  cap(out, 'roofTop', cx, tower, LIKA_TOP);
  box(out, 'roofTop', cx - 8, cx + 6, LIKA_TOP, LIKA_TOP + 4, -1, 14);
  // 歩行者デッキ：北の駅前広場へ、北東の南国センタービルへ（2 階の高さ）
  walkway(out, [cx + 30, -12], [cx + 83, -12], 6, 6.5);
  walkway(out, [cx + 26, 26], [cx + 44, 76], 5.5, 6.5);
  return finish(out);
}

// ---------------------------------------------------------------- 南国センタービル

/**
 * 南国センタービル。中心 (cx, 0, 0) は南北の真ん中
 */
export function buildNangoku(cx: number): KagoshimaParts {
  const out: Lists = {};
  const pts: P2[] = [
    [34.5, -18.7],
    [43.1, 1.6],
    [32.8, 14],
    [18.7, 2.5],
    [-0.1, 2.5],
    [-0.1, 18.9],
    [-38.4, 18.9],
    [-39.6, -18.7],
  ];
  prism(out, 'glass', cx, pts, 0, 4.6, 3, 4.6);
  prism(out, 'nangoku', cx, pts, 4.6, 34, 3.2, 4.2);
  prism(out, 'white', cx, offset(pts, 0.3), 33, 34.6, 3.2, 4.2);
  cap(out, 'roofTop', cx, pts, 34);
  // 最上階は少し下げて置く
  const top = offset(pts, -2.5);
  prism(out, 'nangoku', cx, top, 34, 38, 3.2, 4.2);
  prism(out, 'white', cx, offset(top, 0.2), 37.4, 38.4, 3.2, 4.2);
  cap(out, 'roofTop', cx, top, 38.4);
  return finish(out);
}

// ---------------------------------------------------------------- 線路わきの赤白の鉄塔

const TOWER_BASE = 13;
const TOWER_TOP = 58;
/**
 * 赤白の鉄塔と、土台の白い建物。中心 (cx, 0, 0) は建物の長い向きの真ん中
 */
export function buildRadioTower(cx: number): KagoshimaParts {
  const out: Lists = {};
  const base: P2[] = [
    [-17, -7.9],
    [18, -7.9],
    [18, 7.9],
    [-17, 7.9],
  ];
  prism(out, 'nangoku', cx, base, 0, TOWER_BASE, 3.2, 4.2);
  prism(out, 'white', cx, offset(base, 0.3), TOWER_BASE - 0.8, TOWER_BASE + 0.6, 3.2, 4.2);
  cap(out, 'roofTop', cx, base, TOWER_BASE);
  const tx = cx + 6.1;
  // 四角い鉄骨の塔：上ほど細く。段ごとに赤と白に塗り分ける
  const half = (y: number) => 4 - 2.8 * ((y - TOWER_BASE) / (TOWER_TOP - TOWER_BASE));
  const corner = (y: number, k: number) => {
    const h = half(y);
    return V(tx + (k === 0 || k === 3 ? -h : h), y, k < 2 ? -h : h);
  };
  const STEP = 4.5;
  let band = 0;
  for (let y = TOWER_BASE; y < TOWER_TOP - 1e-6; y += STEP) {
    const y1 = Math.min(TOWER_TOP, y + STEP);
    const list: THREE.BufferGeometry[] = [];
    for (let k = 0; k < 4; k++) {
      const k2 = (k + 1) % 4;
      beam(list, corner(y, k), corner(y1, k), 0.45);
      beam(list, corner(y1, k), corner(y1, k2), 0.25);
      beam(list, corner(y, k), corner(y1, k2), 0.16);
      beam(list, corner(y, k2), corner(y1, k), 0.16);
    }
    for (const g of list) add(out, band % 2 === 0 ? 'red' : 'white', g);
    band++;
  }
  // 途中の 2 段の足場と、丸いアンテナ（パラボラ）
  for (const [y, r] of [
    [36, 4.6],
    [49, 3.4],
  ]) {
    box(out, 'white', tx - r, tx + r, y - 0.3, y, -r, r);
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2 + Math.PI / 4;
      const dish = new THREE.CylinderGeometry(1.1, 1.1, 0.5, 16).toNonIndexed();
      dish.rotateZ(Math.PI / 2);
      dish.rotateY(-a);
      dish.translate(tx + Math.cos(a) * (r - 0.6), y + 1.4, Math.sin(a) * (r - 0.6));
      add(out, 'white', dish);
    }
  }
  // てっぺんの棒
  beam((out.red ??= []), V(tx, TOWER_TOP, 0), V(tx, TOWER_TOP + 4, 0), 0.3);
  return finish(out);
}

// ---------------------------------------------------------------- 甲南高校

const SCHOOL_H = 15.6;
const GYM_EAVE = 11.5;
const GYM_RISE = 7.5;

/** OSM の外形（x = 東, y = 北, m）を建物の平面 (x, z) にする */
const northUp = (pts: P2[]): P2[] => pts.map(([x, y]) => [x, -y]);

/**
 * 甲南高校。中心 (cx, 0, 0) は北緯 31.5786・東経 130.5464、x = 東、z = 南
 */
export function buildKonan(cx: number): KagoshimaParts {
  const out: Lists = {};
  // ---- U の字の校舎（西・北・東の棟） ----
  const u = northUp([
    [67, -13], [69, 64], [68, 69], [66, 72], [63, 76], [-46, 99], [-66, 18], [-53, 14], [-35, 86],
    [55, 68], [58, 64], [56, 5], [49, 6], [50, -13],
  ]);
  prism(out, 'school', cx, u, 0, SCHOOL_H, 3, 3.9);
  prism(out, 'white', cx, offset(u, 0.25), SCHOOL_H - 0.6, SCHOOL_H + 0.9, 3, 3.9);
  cap(out, 'roofTop', cx, u, SCHOOL_H);
  // 屋上緑化（棟ごとに縁を残して）
  for (const wing of [
    [[-62, 22], [-56, 20], [-41, 88], [-46, 94]],
    [[-36, 90], [56, 72], [60, 75], [-40, 95]],
    [[53, 0], [64, -9], [65, 62], [59, 64]],
  ] as P2[][]) {
    cap(out, 'roofGarden', cx, northUp(wing), SCHOOL_H + 0.08);
  }
  // 北東の丸い角：半円の塔と、屋上の小さなドーム
  const corner = new THREE.CylinderGeometry(6.5, 6.5, SCHOOL_H + 2.2, 24, 1, false).toNonIndexed().translate(cx + 61, (SCHOOL_H + 2.2) / 2, -70);
  add(out, 'white', corner);
  const dome = new THREE.SphereGeometry(4.2, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2).toNonIndexed().translate(cx + 61, SCHOOL_H + 2.2, -70);
  add(out, 'white', dome);
  // 屋上の階段室
  for (const [x, y] of [
    [-50, 60],
    [10, 82],
    [60, 30],
  ]) {
    box(out, 'white', cx + x - 3.5, cx + x + 3.5, SCHOOL_H, SCHOOL_H + 3.2, -y - 3.5, -y + 3.5);
  }
  // ---- 西の小さな棟・南東の別棟 ----
  const west = northUp([[-53, 13], [-69, 17], [-78, -12], [-61, -17]]);
  prism(out, 'school', cx, west, 0, 12, 3, 3.9);
  prism(out, 'white', cx, offset(west, 0.25), 11.4, 12.8, 3, 3.9);
  cap(out, 'roofTop', cx, west, 12);
  const annex = northUp([[72, -24], [65, -22], [63, -27], [50, -23], [48, -25], [42, -23], [37, -38], [63, -46]]);
  prism(out, 'school', cx, annex, 0, 11.7, 3, 3.9);
  prism(out, 'white', cx, offset(annex, 0.25), 11.1, 12.5, 3, 3.9);
  cap(out, 'roofTop', cx, annex, 11.7);

  // ---- 体育館：長い辺の向きに弧を描くかまぼこ屋根 ----
  const A = new THREE.Vector2(-76, 23); // (x, z)：北西の角
  const L = new THREE.Vector2(-21, 38).sub(A); // 長い辺（東へ）
  const S = new THREE.Vector2(-86, 57).sub(A); // 短い辺（南へ）
  const at = (uu: number, vv: number, y: number) => V(cx + A.x + L.x * uu + S.x * vv, y, A.y + L.y * uu + S.y * vv);
  const gymPts: P2[] = [
    [A.x, A.y],
    [A.x + L.x, A.y + L.y],
    [A.x + L.x + S.x, A.y + L.y + S.y],
    [A.x + S.x, A.y + S.y],
  ];
  prism(out, 'school', cx, gymPts, 0, GYM_EAVE, 3, 3.9);
  const N = 24;
  const roofY = (uu: number) => GYM_EAVE + GYM_RISE * Math.sin(Math.PI * uu);
  const roof: number[] = [];
  const gable: number[] = [];
  for (let i = 0; i < N; i++) {
    const u0 = i / N;
    const u1 = (i + 1) / N;
    // 屋根は少し張り出す（vv を -0.03〜1.03）
    const a = at(u0, -0.03, roofY(u0));
    const b = at(u1, -0.03, roofY(u1));
    const c = at(u1, 1.03, roofY(u1));
    const d = at(u0, 1.03, roofY(u0));
    roof.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z);
    // 長い辺の壁の、軒から屋根までの弧の部分
    for (const vv of [0, 1]) {
      const p0 = at(u0, vv, GYM_EAVE);
      const p1 = at(u1, vv, GYM_EAVE);
      const q1 = at(u1, vv, roofY(u1));
      const q0 = at(u0, vv, roofY(u0));
      gable.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, q1.x, q1.y, q1.z, p0.x, p0.y, p0.z, q1.x, q1.y, q1.z, q0.x, q0.y, q0.z);
    }
  }
  const roofG = new THREE.BufferGeometry();
  roofG.setAttribute('position', new THREE.Float32BufferAttribute(roof, 3));
  roofG.computeVertexNormals();
  add(out, 'gymRoof', roofG);
  const gableG = new THREE.BufferGeometry();
  gableG.setAttribute('position', new THREE.Float32BufferAttribute(gable, 3));
  gableG.computeVertexNormals();
  add(out, 'white', gableG);
  return finish(out);
}

// ---------------------------------------------------------------- 材質

function canvasMaterial(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void): THREE.MeshStandardMaterial {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d')!);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return new THREE.MeshStandardMaterial({ map: texture, roughness: 0.5, side: THREE.DoubleSide });
}

export function createKagoshimaChuoMaterials(): Record<KagoshimaKey, THREE.MeshStandardMaterial> {
  const flat = (color: number, extra: THREE.MeshStandardMaterialParameters = {}) =>
    new THREE.MeshStandardMaterial({ color, roughness: 0.6, side: THREE.DoubleSide, ...extra });
  return {
    // 黒いガラス：細かい点の並び（夜の照明の穴）と、パネルの目地
    amuBlack: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#17191c';
        g.fillRect(0, 0, W, H);
        g.fillStyle = 'rgba(80,90,100,0.35)';
        g.fillRect(0, H - 2, W, 2);
        g.fillRect(0, 0, 1, H);
        g.fillStyle = 'rgba(210,210,200,0.55)';
        for (let x = 8; x < W; x += 16) for (let y = 12; y < H; y += 24) g.fillRect(x, y, 2, 2);
      },
      0.12,
      0.6,
    ),
    // 赤いれんがの壁と、店のガラス
    brick: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#9b4636';
        g.fillRect(0, 0, W, H);
        g.fillStyle = 'rgba(230,200,180,0.35)';
        for (let y = 0; y < H; y += 4) g.fillRect(0, y, W, 1);
        g.fillStyle = '#d8d2c6';
        g.fillRect(8, 14, W - 16, H - 22);
        g.fillStyle = '#3c4a55';
        g.fillRect(10, 16, W - 20, H - 26);
        g.fillStyle = 'rgba(200,215,225,0.25)';
        g.fillRect(10, 16, (W - 20) / 2, H - 26);
      },
      0.85,
      0,
    ),
    // 白い壁にピンクの細い横線
    amuWall: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#efe9e3';
        g.fillRect(0, 0, W, H);
        g.fillStyle = '#e3b8b6';
        for (const y of [H * 0.2, H * 0.5, H * 0.8]) g.fillRect(0, y, W, 2);
        g.fillStyle = 'rgba(150,140,135,0.25)';
        g.fillRect(0, 0, 1, H);
      },
      0.7,
      0,
    ),
    // 横長の窓：暗いガラスに縦の桟
    ribbon: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#2e3c4b';
        g.fillRect(0, 0, W, H);
        g.fillStyle = 'rgba(160,190,215,0.3)';
        g.fillRect(0, 0, W, H * 0.35);
        g.fillStyle = '#cfd2d4';
        g.fillRect(0, 0, 3, H);
        g.fillRect(W / 2, 0, 2, H);
      },
      0.15,
      0.4,
    ),
    // 店の前・吹き抜けのガラス
    glass: facadeMaterial(
      (g, W, H) => {
        const grad = g.createLinearGradient(0, 0, 0, H);
        grad.addColorStop(0, '#7f9fb5');
        grad.addColorStop(1, '#4f6c80');
        g.fillStyle = grad;
        g.fillRect(0, 0, W, H);
        g.fillStyle = '#d9dcdc';
        g.fillRect(0, 0, 3, H);
        g.fillRect(0, H - 4, W, 4);
      },
      0.12,
      0.45,
    ),
    pink: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#e6a6bb';
        g.fillRect(0, 0, W, H);
        g.fillStyle = 'rgba(255,235,240,0.5)';
        for (const y of [H * 0.25, H * 0.75]) g.fillRect(0, y, W, 2);
      },
      0.7,
      0,
    ),
    white: flat(0xf1f1ee, { roughness: 0.5 }),
    red: flat(0xd2322a, { roughness: 0.45, metalness: 0.2 }),
    roofTop: flat(0x8f9294, { roughness: 0.85 }),
    gondolaGlass: flat(0x4c7ea8, { roughness: 0.15, metalness: 0.4 }),
    // 「鹿児島中央駅 KAGOSHIMA-CHUO STATION」の金の文字（黒い壁の上）
    sign: canvasMaterial(1024, 160, (g) => {
      g.fillStyle = '#17191c';
      g.fillRect(0, 0, 1024, 160);
      g.fillStyle = '#d9b45a';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = 'bold 84px sans-serif';
      g.fillText('鹿 児 島 中 央 駅', 512, 58);
      g.font = 'bold 34px sans-serif';
      g.fillText('KAGOSHIMA-CHUO STATION', 512, 130);
    }),
    // アミュの印：金の線の飾りと「アミュ」の文字の札
    logo: canvasMaterial(256, 256, (g) => {
      g.fillStyle = '#17191c';
      g.fillRect(0, 0, 256, 256);
      g.strokeStyle = '#d9b45a';
      g.lineWidth = 9;
      g.beginPath();
      g.moveTo(40, 60);
      g.lineTo(96, 150);
      g.lineTo(128, 70);
      g.lineTo(160, 150);
      g.lineTo(216, 60);
      g.stroke();
      g.beginPath();
      g.arc(128, 105, 70, Math.PI * 1.1, Math.PI * 1.9);
      g.stroke();
      g.lineWidth = 5;
      g.strokeRect(78, 180, 100, 50);
      g.fillStyle = '#d9b45a';
      g.font = 'bold 38px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('アミュ', 128, 206);
    }),
    // Li-Ka の低層部のガラス（青みの強いガラスに細い縦の桟）
    likaGlass: facadeMaterial(
      (g, W, H) => {
        const grad = g.createLinearGradient(0, 0, 0, H);
        grad.addColorStop(0, '#9ab9d0');
        grad.addColorStop(1, '#6a8ca6');
        g.fillStyle = grad;
        g.fillRect(0, 0, W, H);
        g.fillStyle = 'rgba(225,235,240,0.7)';
        g.fillRect(0, 0, 2, H);
        g.fillRect(W / 2, 0, 1, H);
      },
      0.1,
      0.5,
    ),
    // 住まいの塔：階ごとの白いバルコニーの床と、明るいガラスの手すり、奥の窓
    likaTower: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#7f94a6';
        g.fillRect(0, 0, W, H);
        g.fillStyle = '#d3dee6';
        g.fillRect(0, H * 0.4, W, H * 0.3);
        g.fillStyle = '#f4f5f3';
        g.fillRect(0, H * 0.7, W, H * 0.3);
        g.fillStyle = 'rgba(235,240,245,0.6)';
        g.fillRect(0, 0, 2, H * 0.75);
      },
      0.3,
      0.2,
    ),
    // 南国センタービル：白い横の帯とガラス
    nangoku: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#5d7f99';
        g.fillRect(0, 0, W, H);
        g.fillStyle = 'rgba(190,215,235,0.35)';
        g.fillRect(0, H * 0.3, W, H * 0.25);
        g.fillStyle = '#eef0ee';
        g.fillRect(0, H * 0.72, W, H * 0.28);
        g.fillStyle = '#d6dadb';
        g.fillRect(0, 0, 3, H * 0.72);
      },
      0.25,
      0.3,
    ),
    railGlass: flat(0xcfe3ee, { roughness: 0.1, metalness: 0.2, transparent: true, opacity: 0.45 }),
    deck: flat(0xcfcfc9, { roughness: 0.8 }),
    green: flat(0x5f7f45, { roughness: 0.95 }),
    // 校舎：白い壁に、階ごとの横長の窓（白い桟）
    school: facadeMaterial(
      (g, W, H) => {
        g.fillStyle = '#eef0ec';
        g.fillRect(0, 0, W, H);
        g.fillStyle = '#5f7486';
        g.fillRect(0, H * 0.3, W, H * 0.45);
        g.fillStyle = 'rgba(190,210,225,0.35)';
        g.fillRect(0, H * 0.3, W, H * 0.15);
        g.fillStyle = '#eef0ec';
        g.fillRect(0, H * 0.3, 3, H * 0.45);
        g.fillRect(W / 2, H * 0.3, 2, H * 0.45);
      },
      0.6,
      0,
    ),
    roofGarden: flat(0x8d7a55, { roughness: 1 }),
    gymRoof: flat(0xcbd8d0, { roughness: 0.5, metalness: 0.2 }),
  };
}
