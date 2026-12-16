import * as THREE from 'three';

/**
 * 空飛ぶ鯨（ザトウクジラ）の形と材質。
 *
 * 形は体長 1 の模型で作り、置く時に体長へ拡大する。前が +Z、上が +Y。
 * 鼻先からの割合 s（0 = 鼻先、1 = 尾びれの先）と z は z = Z_NOSE - s の関係。
 *
 * - 胴体：背骨に沿って、上下・左右の幅の違う楕円の断面をつなぐ（PROFILE）。背びれは背中の盛り上がり
 * - 胸びれ：体長の 3 割ある長く白いひれ。前の縁にこぶが並ぶ
 * - 尾びれ：後ろの縁がぎざぎざで、真ん中に切れ込みのある横に広い板
 *
 * 泳ぎは頂点シェーダーで動かす（骨は使わない）。
 * - 体のしなり：s の位置ごとに上下へずらす。頭はほとんど動かず、尾へ行くほど大きく、尾ほど遅れて振れる
 *   （コマカットの「尾が上 → 中 → 下 → 中」がこの波の 1 周期）
 * - 胸びれ：付け根を軸に、同じ周期でゆっくり羽ばたく。奥（左）のひれは少し遅れる
 *
 * 色もシェーダーで塗る：背中の青灰色から白い腹、腹の畝、脇腹の白いまだら、頭のこぶ、口の線、目。
 * 夜は目の下・体の横の線・胸びれの前の縁の点が光る（uNight）。
 */

/** 鼻先の z */
export const Z_NOSE = 0.42;
/** 胴体の終わり（ここから先は尾びれ） */
const BODY_END = 0.89;

/** 胴体の断面：[s, 背中側の高さ, 腹側の高さ, 横の幅]（どれも半分の長さ、体長に対する割合） */
const PROFILE: Array<[number, number, number, number]> = [
  [0.0, 0.0, 0.0, 0.0],
  [0.012, 0.03, 0.03, 0.036],
  [0.04, 0.048, 0.06, 0.062],
  [0.1, 0.064, 0.082, 0.08],
  [0.18, 0.076, 0.096, 0.09],
  [0.28, 0.086, 0.102, 0.096],
  [0.38, 0.091, 0.096, 0.092],
  [0.48, 0.088, 0.082, 0.082],
  [0.58, 0.08, 0.066, 0.066],
  [0.68, 0.069, 0.054, 0.048],
  [0.76, 0.057, 0.045, 0.032],
  [0.83, 0.043, 0.034, 0.019],
  [0.87, 0.029, 0.024, 0.011],
  [BODY_END, 0.0, 0.0, 0.0],
];

/** 胸びれ：付け根の s と断面の角度（真横から下へ）、長さ、付け根の幅 */
const FIN = { s: 0.27, theta: -0.62, length: 0.3, chord: 0.068 };
/** 尾びれ：片側の幅、付け根の s */
const FLUKE = { halfSpan: 0.165, s: 0.86 };

/** 部品の番号（aBody.z） */
const PART_BODY = 0;
const PART_FIN = 1;
const PART_FLUKE = 2;

/** PROFILE を s で引く（Catmull-Rom でなめらかに） */
function profileAt(s: number): [number, number, number] {
  const n = PROFILE.length;
  let i = 0;
  while (i < n - 2 && PROFILE[i + 1][0] < s) i++;
  const p0 = PROFILE[Math.max(0, i - 1)];
  const p1 = PROFILE[i];
  const p2 = PROFILE[i + 1];
  const p3 = PROFILE[Math.min(n - 1, i + 2)];
  const t = THREE.MathUtils.clamp((s - p1[0]) / (p2[0] - p1[0]), 0, 1);
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const a = p0[k + 1];
    const b = p1[k + 1];
    const c = p2[k + 1];
    const d = p3[k + 1];
    const v = 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t);
    out[k] = Math.max(0, v);
  }
  return out;
}

/** 断面の角度 θ（0 = 右の真横、π/2 = 背中）の位置 */
function bodyPoint(s: number, theta: number, target: THREE.Vector3): THREE.Vector3 {
  const [top, bottom, width] = profileAt(s);
  const sin = Math.sin(theta);
  let y = (sin > 0 ? top : bottom) * sin;
  // 背びれ：背中の真上だけ盛り上げる。前はなだらかに、後ろは急に落とす
  const fin = s < 0.635 ? THREE.MathUtils.smoothstep(s, 0.565, 0.635) : 1 - THREE.MathUtils.smoothstep(s, 0.635, 0.668);
  y += 0.03 * fin * Math.pow(Math.max(sin, 0), 14);
  return target.set(width * Math.cos(theta), y, Z_NOSE - s);
}

/** 組み立て中の頂点・面 */
class Builder {
  readonly positions: number[] = [];
  readonly body: number[] = [];
  readonly index: number[] = [];

  /**
   * 格子状の面を足す。point(i, j) と attr(i, j) で頂点を決め、
   * 面の向きは真ん中のマスの法線が outward を向くように合わせる
   */
  grid(
    rows: number,
    cols: number,
    point: (i: number, j: number, out: THREE.Vector3) => void,
    attr: (i: number, j: number) => [number, number, number, number],
    outward: THREE.Vector3,
  ): void {
    const base = this.positions.length / 3;
    const p = new THREE.Vector3();
    for (let i = 0; i <= rows; i++) {
      for (let j = 0; j <= cols; j++) {
        point(i, j, p);
        this.positions.push(p.x, p.y, p.z);
        this.body.push(...attr(i, j));
      }
    }
    const at = (i: number, j: number) => base + i * (cols + 1) + j;
    const vec = (k: number) =>
      new THREE.Vector3(this.positions[k * 3], this.positions[k * 3 + 1], this.positions[k * 3 + 2]);
    const mi = rows >> 1;
    const mj = cols >> 1;
    const a = vec(at(mi, mj));
    const n = new THREE.Vector3().crossVectors(vec(at(mi + 1, mj)).sub(a), vec(at(mi, mj + 1)).sub(a));
    const flip = n.dot(outward) < 0;
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < cols; j++) {
        const a0 = at(i, j);
        const b0 = at(i + 1, j);
        const c0 = at(i, j + 1);
        const d0 = at(i + 1, j + 1);
        if (flip) this.index.push(a0, c0, b0, c0, d0, b0);
        else this.index.push(a0, b0, c0, c0, b0, d0);
      }
    }
  }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute('aBody', new THREE.Float32BufferAttribute(this.body, 4));
    geo.setIndex(this.index);
    geo.computeVertexNormals();
    // しなりで少しはみ出すので、外接球を大きめにとる
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, Z_NOSE - 0.5), 0.62);
    return geo;
  }
}

/** 胸びれの付け根の位置（右。左は x を反転） */
export function finRoot(target = new THREE.Vector3()): THREE.Vector3 {
  bodyPoint(FIN.s, FIN.theta, target);
  return target.set(target.x * 0.8, target.y * 0.85, target.z);
}

/** 体長 1 の鯨の形 */
export function buildWhaleGeometry(): THREE.BufferGeometry {
  const b = new Builder();

  // 胴体：鼻先と尾の付け根を細かく刻む
  const NS = 120;
  const NT = 44;
  const sAt = (i: number) => BODY_END * (0.5 - 0.5 * Math.cos((Math.PI * i) / NS));
  const thetaAt = (j: number) => -Math.PI / 2 + (2 * Math.PI * j) / NT;
  const mid = new THREE.Vector3();
  b.grid(
    NS,
    NT,
    (i, j, out) => bodyPoint(sAt(i), thetaAt(j), out),
    (i, j) => [sAt(i), thetaAt(j), PART_BODY, 0],
    // 真ん中のマス（背中の側）は上を向く
    bodyPoint(sAt(NS >> 1), thetaAt(NT >> 1), mid).setZ(0).normalize(),
  );

  // 胸びれ（左右）
  const root = finRoot();
  for (const side of [1, -1]) {
    const r = root.clone().setX(root.x * side);
    // 外へ・下へ・後ろへ伸びる
    const span = new THREE.Vector3(0.78 * side, -0.4, -0.48).normalize();
    // 前の縁の向き：前（+Z）からひれの向きの成分を除く
    const forward = new THREE.Vector3(0, 0, 1);
    const chordDir = forward.clone().addScaledVector(span, -forward.dot(span)).normalize();
    const up = new THREE.Vector3().crossVectors(span, chordDir);
    if (up.y < 0) up.negate();
    const NU = 36;
    const NV = 10;
    for (const face of [1, -1]) {
      b.grid(
        NU,
        NV,
        (i, j, out) => {
          const u = i / NU;
          const v = j / NV;
          const chord = FIN.chord * Math.sqrt(Math.max(0, 1 - Math.pow(u, 3))) + 0.003;
          // 前の縁のこぶ
          const knobs = chord * 0.16 * Math.pow(Math.abs(Math.sin(u * Math.PI * 9)), 0.6) * THREE.MathUtils.smoothstep(u, 0.1, 0.2);
          const lead = chord * 0.45 + knobs;
          const trail = -chord * 0.55;
          const c = trail + (lead - trail) * v;
          const thick = 0.012 * (1 - 0.75 * u) * Math.pow(Math.sin(Math.PI * v), 0.6) * (0.6 + 0.4 * v);
          // 少し反らせる（先が下がる）
          const droop = -0.025 * u * u;
          out
            .copy(r)
            .addScaledVector(span, u * FIN.length)
            .addScaledVector(chordDir, c)
            .addScaledVector(up, face * thick + droop);
        },
        (i, j) => [i / NU, j / NV, PART_FIN, face],
        up.clone().multiplyScalar(face),
      );
    }
  }

  // 尾びれ：上と下の面
  const NA = 48;
  const NV = 8;
  for (const face of [1, -1]) {
    b.grid(
      NA,
      NV,
      (i, j, out) => {
        const a = -1 + (2 * i) / NA;
        const v = j / NV;
        const t = Math.abs(a);
        const lead = FLUKE.s + 0.1 * Math.pow(t, 1.5);
        const notch = 0.014 * (1 - THREE.MathUtils.smoothstep(t, 0, 0.14));
        const serration = 0.004 * Math.sin(t * 55) * THREE.MathUtils.smoothstep(t, 0.1, 0.3);
        let trail = 0.902 - notch + 0.075 * Math.pow(t, 1.2) + serration;
        // 先はとがらせる
        trail = lead + (trail - lead) * Math.sqrt(Math.max(0, 1 - Math.pow(t, 4)));
        const s = trail + (lead - trail) * v;
        const thick = 0.011 * Math.sqrt(Math.max(0, 1 - t * t)) * Math.pow(Math.sin(Math.PI * v), 0.6) + 0.0004;
        out.set(a * FLUKE.halfSpan, face * thick + 0.012 * t * t, Z_NOSE - s);
      },
      (i, j) => [-1 + (2 * i) / NA, j / NV, PART_FLUKE, face],
      new THREE.Vector3(0, face, 0),
    );
  }

  return b.build();
}

/** 1 頭ごとの動きの値 */
export interface WhaleUniforms {
  /** 泳ぎの位相（ラジアン） */
  uPhase: { value: number };
  /** 尾の振れ幅（体長に対する割合） */
  uAmp: { value: number };
  /** 胸びれの羽ばたきの大きさ（ラジアン） */
  uFlap: { value: number };
  /** 尾びれのあおりの大きさ（ラジアン） */
  uFlukePitch: { value: number };
  /** 夜の度合い（0..1）。目の下などの光 */
  uNight: { value: number };
}

/** 鯨の材質（1 頭ごとに作る。シェーダーのプログラムは使い回される） */
/** @param glow 夜の光の色（明るさを掛けたもの） */
export function makeWhaleMaterial(glow: THREE.Color): {
  material: THREE.MeshStandardMaterial;
  uniforms: WhaleUniforms;
} {
  const uniforms: WhaleUniforms = {
    uPhase: { value: 0 },
    uAmp: { value: 0.065 },
    uFlap: { value: 0.22 },
    uFlukePitch: { value: 0.45 },
    uNight: { value: 0 },
  };
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.78, metalness: 0 });
  const root = finRoot();
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms, { uGlow: { value: glow } });
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        attribute vec4 aBody;
        uniform float uPhase;
        uniform float uAmp;
        uniform float uFlap;
        uniform float uFlukePitch;
        varying vec4 vBody;
        const float FLUKE_S = ${(FLUKE.s + 0.01).toFixed(4)};
        const float Z_NOSE = ${Z_NOSE.toFixed(4)};
        const vec3 FIN_ROOT = vec3(${root.x.toFixed(5)}, ${root.y.toFixed(5)}, ${root.z.toFixed(5)});

        // s の位置の上下のずれ（体長 1）：尾へ行くほど大きく遅れて振れ、頭はわずかに逆へ
        float whaleWave(float s) {
          float tail = pow(smoothstep(0.22, 1.0, s), 1.5);
          float head = 1.0 - smoothstep(0.0, 0.3, s);
          return uAmp * (tail * sin(uPhase - 2.4 * s) - 0.12 * head * sin(uPhase + 0.5));
        }
        mat3 whaleRotZ(float a) { float c = cos(a), s = sin(a); return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }
        mat3 whaleRotX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
        mat3 whaleRotY(float a) { float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }`,
      )
      .replace(
        '#include <beginnormal_vertex>',
        /* glsl */ `vec3 objectNormal = vec3(normal);
        vec3 whalePos = position;
        vBody = aBody;
        if (aBody.z > 0.5 && aBody.z < 1.5) {
          // 胸びれ：付け根を軸に上下へ羽ばたき、前後へ少し漕ぐ。奥（左）のひれは少し遅れる
          float side = sign(position.x);
          float lag = side > 0.0 ? 0.0 : 0.6;
          float roll = uFlap * sin(uPhase + 0.6 + lag) - 0.05;
          float sweep = uFlap * 0.55 * sin(uPhase + 2.2 + lag);
          mat3 r = whaleRotY(-side * sweep) * whaleRotZ(side * roll);
          vec3 rootPos = vec3(FIN_ROOT.x * side, FIN_ROOT.yz);
          whalePos = rootPos + r * (position - rootPos);
          objectNormal = r * objectNormal;
        } else if (aBody.z > 1.5) {
          // 尾びれ：付け根を軸に、尾の上下の振りより 90° 先にあおる（上がる時は後ろの縁が下に残る）
          float pitch = uFlukePitch * cos(uPhase - 2.4 * FLUKE_S);
          mat3 r = whaleRotX(pitch);
          vec3 rootPos = vec3(0.0, 0.0, Z_NOSE - FLUKE_S);
          whalePos = rootPos + r * (position - rootPos);
          objectNormal = r * objectNormal;
        }
        // 体のしなり：y += f(s)。法線は (n.x, n.y, n.z - g n.y)、g = dy/dz = -f'(s)
        float whaleS = Z_NOSE - whalePos.z;
        float whaleF = whaleWave(whaleS);
        float whaleG = -(whaleWave(whaleS + 0.002) - whaleWave(whaleS - 0.002)) / 0.004;
        objectNormal = normalize(vec3(objectNormal.x, objectNormal.y, objectNormal.z - whaleG * objectNormal.y));
        whalePos.y += whaleF;`,
      )
      .replace('#include <begin_vertex>', 'vec3 transformed = whalePos;');

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        uniform float uNight;
        uniform vec3 uGlow;
        varying vec4 vBody;
        float whaleHash(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }
        float whaleNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(mix(whaleHash(i), whaleHash(i + vec2(1.0, 0.0)), u.x),
                     mix(whaleHash(i + vec2(0.0, 1.0)), whaleHash(i + vec2(1.0, 1.0)), u.x), u.y);
        }
        float whaleFbm(vec2 p) {
          return 0.55 * whaleNoise(p) + 0.3 * whaleNoise(p * 2.1 + 3.7) + 0.15 * whaleNoise(p * 4.3 + 9.1);
        }
        // 楕円の点（中心で 1、縁で 0）
        float whaleSpot(vec2 d, vec2 r) {
          return 1.0 - smoothstep(0.55, 1.0, length(d / r));
        }

        const vec3 WHALE_BACK = vec3(0.27, 0.33, 0.41);
        const vec3 WHALE_FLANK = vec3(0.44, 0.51, 0.59);
        const vec3 WHALE_BELLY = vec3(0.9, 0.92, 0.93);

        // 色と、夜に光る量
        vec3 whaleColor(out float glow) {
          glow = 0.0;
          float part = vBody.z;
          if (part < 0.5) {
            float s = vBody.x;
            float th = vBody.y;
            float v = sin(th);
            float n = whaleFbm(vec2(s * 40.0, th * 3.0));
            vec3 c = mix(WHALE_FLANK, WHALE_BACK, smoothstep(0.0, 0.9, v));
            // 腹の白（境目はまだらに揺らす）
            float bellyTop = mix(-0.12, -0.5, smoothstep(0.3, 0.75, s));
            float belly = 1.0 - smoothstep(bellyTop - 0.12, bellyTop + 0.08, v + (n - 0.5) * 0.4);
            // 胸びれの後ろ、脇腹の下の白いまだら
            float blot = smoothstep(0.56, 0.62, whaleFbm(vec2(s * 22.0, th * 4.0) + 7.0))
              * smoothstep(0.34, 0.44, s) * (1.0 - smoothstep(0.7, 0.8, s)) * (1.0 - smoothstep(-0.1, 0.3, v));
            c = mix(c, WHALE_BELLY, max(belly, blot));
            // 喉から腹の畝
            float groove = (1.0 - smoothstep(0.08, 0.3, abs(sin(th * 26.0))))
              * smoothstep(0.01, 0.05, s) * (1.0 - smoothstep(0.42, 0.5, s)) * (1.0 - smoothstep(bellyTop - 0.05, bellyTop + 0.05, v));
            c *= 1.0 - 0.32 * groove;
            // 細かいむら
            c *= 0.9 + 0.2 * whaleNoise(vec2(s * 160.0, th * 16.0));
            // 頭の上と下あごのこぶ
            vec2 g = vec2(s * 60.0, th * 4.5);
            vec2 cell = floor(g);
            vec2 jitter = vec2(whaleHash(cell), whaleHash(cell + 17.0)) - 0.5;
            float knob = whaleSpot(fract(g) - 0.5 - jitter * 0.3, vec2(0.26));
            float knobArea = (1.0 - smoothstep(0.16, 0.2, s)) * smoothstep(0.15, 0.3, v)
              + (1.0 - smoothstep(0.08, 0.11, s)) * (1.0 - smoothstep(-0.5, -0.35, v));
            knob *= step(0.3, whaleHash(cell + 5.0)) * min(knobArea, 1.0) * smoothstep(0.004, 0.015, s);
            c = mix(c, WHALE_BACK * 0.55, knob * 0.75);
            // 口の線：鼻先から目の下へ下がっていく
            float mouthV = 0.02 - 0.4 * pow(clamp(s / 0.205, 0.0, 1.0), 0.8);
            float mouth = (1.0 - smoothstep(0.01, 0.028, abs(v - mouthV))) * (1.0 - smoothstep(0.195, 0.21, s));
            c = mix(c, WHALE_BACK * 0.3, mouth * 0.85);
            // 目
            vec2 eye = vec2(s - 0.212, v + 0.2);
            c = mix(c, vec3(0.62, 0.66, 0.7), whaleSpot(eye, vec2(0.012, 0.07)) * 0.6);
            c = mix(c, vec3(0.05, 0.05, 0.06), whaleSpot(eye, vec2(0.0075, 0.045)));
            // 夜の光：目の下の弧、口の線、体の横の線
            for (int i = 0; i < 6; i++) {
              float fi = float(i);
              glow += whaleSpot(vec2(s - (0.2 + fi * 0.013), v - (-0.36 + 0.025 * fi)), vec2(0.0055, 0.035)) * (1.0 - fi * 0.1);
            }
            glow += whaleSpot(eye, vec2(0.013, 0.08)) * (1.0 - whaleSpot(eye, vec2(0.01, 0.06))) * 0.5;
            glow += mouth * 0.25;
            float lateral = whaleSpot(vec2(fract(s / 0.028) - 0.5, (v + 0.06) / 0.028 * 0.5), vec2(0.22, 0.5));
            glow += lateral * smoothstep(0.26, 0.3, s) * (1.0 - smoothstep(0.6, 0.86, s)) * 0.7;
            return c;
          }
          if (part < 1.5) {
            // 胸びれ：白。上の面は付け根の側が灰色のまだら
            float u = vBody.x;
            float v = vBody.y;
            float n = whaleFbm(vec2(u * 14.0, v * 3.0) + vBody.w * 5.0);
            vec3 c = WHALE_BELLY;
            if (vBody.w > 0.0) c = mix(c, WHALE_FLANK, smoothstep(0.45, 0.6, n) * (1.0 - smoothstep(0.2, 0.6, u)) + 0.15);
            c *= 0.92 + 0.12 * whaleNoise(vec2(u * 90.0, v * 8.0));
            // 前の縁のこぶ
            float knob = pow(abs(sin(u * 3.14159 * 9.0)), 6.0) * smoothstep(0.75, 0.95, v) * smoothstep(0.12, 0.2, u);
            c *= 1.0 - 0.15 * knob;
            glow += knob * 0.9;
            return c;
          }
          // 尾びれ：上は背中の色、下は白に黒い模様と黒い縁
          float a = vBody.x;
          float v = vBody.y;
          if (vBody.w > 0.0) return WHALE_BACK * (0.9 + 0.2 * whaleNoise(vec2(a * 30.0, v * 6.0)));
          float n = whaleFbm(vec2(abs(a) * 9.0, v * 3.0));
          vec3 c = mix(WHALE_BELLY, WHALE_BACK * 0.5, smoothstep(0.58, 0.66, n) + (1.0 - smoothstep(0.04, 0.15, v)));
          glow += (1.0 - smoothstep(0.03, 0.1, v)) * step(0.5, fract(abs(a) * 12.0)) * 0.4;
          return c;
        }`,
      )
      .replace(
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
        float whaleGlow;
        diffuseColor.rgb *= whaleColor(whaleGlow);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
        totalEmissiveRadiance += uGlow * clamp(whaleGlow, 0.0, 1.0) * uNight;`,
      );
  };
  material.customProgramCacheKey = () => 'sky-whale';
  return { material, uniforms };
}
