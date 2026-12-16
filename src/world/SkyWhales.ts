import * as THREE from 'three';
import { WHALES } from '../core/config';
import type { Terrain } from './Terrain';
import { buildWhaleGeometry, makeWhaleMaterial, type WhaleUniforms } from './whale';

/**
 * 空を泳ぐ鯨の群れ：大人 1 頭（約 30m）と子供 2〜3 頭（約 5m）。
 *
 * - WHALES.rollInterval 秒ごとに WHALES.chance の確率で、自機から少し離れた所に群れを出す。どのワールドにも出る
 * - 群れは自機の近くを横切る向きに、ゆっくり曲がりながら地面から数百 m の高さを進む。遠く離れたら消す
 * - 群れのいちばん下が、真下と進む先の地面・屋上から WHALES.minClearance m 以上上になるようにする。
 *   高さは自機の当たり判定と同じレイで WHALES.probeInterval 秒ごとに測り、高い建物の手前で前もって上がる
 * - 子供は大人のまわりの決まった位置を、ゆらゆらしながらついていく
 * - 当たり判定は無し。自機が近づいても反応しない（反応は後で決める）
 *
 * URL の ?whales=1 で必ず出す、?whales=0 で出さない、?whales=near で目の前を横切らせる（形と泳ぎの確認用）
 */

interface Whale {
  mesh: THREE.Mesh;
  uniforms: WhaleUniforms;
  length: number;
  period: number;
  phase: number;
  /** 群れの中の位置（右・上・前, m）と、揺れの位相 */
  offset: THREE.Vector3;
  sway: number;
}

/** 子供の群れの中の位置（右・上・前, m）。大人の体長 30m に対して */
const CALF_SLOTS = [
  new THREE.Vector3(16, -5, -4),
  new THREE.Vector3(-13, 4, -11),
  new THREE.Vector3(10, 7, 6),
];

export class SkyWhales {
  readonly group = new THREE.Group();
  private readonly geometry = buildWhaleGeometry();
  private readonly glow = new THREE.Color(WHALES.glowColor).multiplyScalar(WHALES.glowIntensity);
  private readonly mode: 'random' | 'always' | 'never' | 'near';
  private whales: Whale[] = [];
  private time = 0;
  /** 次に出るかどうかを決めるまでの秒数 */
  private untilRoll = 0;
  /** 群れの中心・進む向き（y 軸まわり, rad）・基準の高さ */
  private readonly center = new THREE.Vector3();
  private heading = 0;
  private baseY = 0;
  private turnSeed = 0;
  /** 今の高さと上下の速さ (m/s)。基準の高さと、下に要る高さに向けて、速さを限って寄せる */
  private y = 0;
  private vy = 0;
  /** 群れの下と進む先の地面・屋上でいちばん高い所 (m) と、次に測るまでの秒数 */
  private floor = -Infinity;
  private untilProbe = 0;
  /** 群れの中心から、いちばん下（子供・ひれの先）までの高さ (m) */
  private reachBelow = 0;
  // 使い回す計算用
  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();

  /**
   * @param groundHeightAt (x, z) の真下の地面（屋上を含む）の高さ。from より下を探す
   */
  constructor(
    private readonly terrain: Terrain,
    private readonly groundHeightAt: (x: number, z: number, from: number) => number,
  ) {
    const param = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('whales');
    this.mode = param === 'near' ? 'near' : param === '1' ? 'always' : param === '0' ? 'never' : 'random';
    this.group.visible = false;
  }

  /** @param night 夜の度合い（0..1） */
  update(camera: THREE.Camera, dt: number, night: number): void {
    if (this.mode === 'never') return;
    this.time += dt;
    const cam = camera.position;

    if (this.whales.length === 0) {
      this.untilRoll -= dt;
      if (this.untilRoll > 0) return;
      this.untilRoll = WHALES.rollInterval;
      if (this.mode === 'random' && Math.random() >= WHALES.chance) return;
      if (!this.spawn(camera)) this.untilRoll = 1;
      return;
    }

    // 群れを進める：ゆっくり左右に曲がる
    this.heading += dt * 0.018 * Math.sin(this.time * 0.035 + this.turnSeed);
    this.forward.set(Math.sin(this.heading), 0, Math.cos(this.heading));
    this.right.set(-this.forward.z, 0, this.forward.x);
    this.center.addScaledVector(this.forward, WHALES.speed * dt);
    // 高さ：基準の高さでゆっくり上下しつつ、下の建物・地面から離れているように
    this.untilProbe -= dt;
    if (this.untilProbe <= 0) {
      this.untilProbe = WHALES.probeInterval;
      this.probeFloor();
    }
    const need = this.floor + WHALES.minClearance + this.reachBelow;
    const target = Math.max(this.baseY + 15 * Math.sin(this.time * 0.05), need);
    const want = THREE.MathUtils.clamp((target - this.y) * 0.4, -WHALES.descendRate, WHALES.climbRate);
    this.vy += (want - this.vy) * Math.min(1, dt * 1.5);
    this.y += this.vy * dt;
    // 間に合わずに近づきすぎた時は、その場で持ち上げる
    if (this.y < need - 20) this.y = need - 20;
    this.center.y = this.y;
    const climb = -Math.atan2(this.vy, WHALES.speed) * 0.8;

    // 遠く離れたら消す。確認用（near）は 1.5km 離れたら目の前に出し直す（読込中のカメラの前に出た時も）
    const away = Math.hypot(this.center.x - cam.x, this.center.z - cam.z);
    if (away > (this.mode === 'near' ? 1500 : WHALES.despawnDistance)) {
      this.clear();
      if (this.mode === 'near') this.untilRoll = 0;
      return;
    }

    for (const w of this.whales) {
      w.phase += (dt * Math.PI * 2) / w.period;
      const u = w.uniforms;
      u.uPhase.value = w.phase;
      u.uNight.value = night;

      // 子供は決まった位置のまわりをゆらゆらする
      const t = this.time * 0.11 + w.sway;
      const side = w.offset.x + 3 * Math.sin(t);
      const up = w.offset.y + 2 * Math.sin(t * 1.3 + 1);
      const ahead = w.offset.z + 4 * Math.sin(t * 0.7 + 2);
      const m = w.mesh;
      m.position
        .copy(this.center)
        .addScaledVector(this.right, side)
        .addScaledVector(this.forward, ahead);
      // 尾を振るのに合わせて体全体も少し上下する
      m.position.y += up + w.length * 0.015 * Math.sin(w.phase - 0.3);
      // 向き：揺れの横の動きの分だけ少し向きを変え、尾の振りに合わせて頭を少しうなずかせる
      const yaw = w.offset.lengthSq() > 0 ? 0.12 * Math.cos(t) : 0;
      m.rotation.set(climb - 0.035 * Math.cos(w.phase), this.heading + yaw, 0, 'YXZ');
    }
  }

  /** 群れを出す。地形の座標がまだ決まっていなければ false */
  private spawn(camera: THREE.Camera): boolean {
    const cam = camera.position;
    camera.getWorldDirection(this.forward);
    const look = Math.atan2(this.forward.x, this.forward.z);
    const rand = (r: [number, number]) => r[0] + Math.random() * (r[1] - r[0]);

    if (this.mode === 'near') {
      // 目の前 150m を左から右へ横切る（コマカットと同じ、頭を右に向けた真横の姿を見る）
      this.center.set(cam.x + Math.sin(look) * 150, cam.y, cam.z + Math.cos(look) * 150);
      this.heading = look - Math.PI / 2;
      this.baseY = cam.y;
    } else {
      // 見ている向きの前のどこかに出し、自機の近くを横切る向きに進ませる
      const bearing = look + (Math.random() - 0.5) * 1.6;
      const distance = rand(WHALES.spawnDistance);
      const x = cam.x + Math.sin(bearing) * distance;
      const z = cam.z + Math.cos(bearing) * distance;
      const ll = this.terrain.toLatLon(new THREE.Vector3(x, cam.y, z));
      if (!ll) return false;
      const ground = this.terrain.surfaceHeightAt(ll.lat, ll.lon) ?? 0;
      this.center.copy(this.terrain.toLocal(ll.lat, ll.lon, Math.max(ground, 0) + rand(WHALES.altitude)));
      this.baseY = this.center.y;
      const aim = (Math.random() - 0.5) * 1200;
      const tx = cam.x + Math.cos(bearing) * aim;
      const tz = cam.z - Math.sin(bearing) * aim;
      this.heading = Math.atan2(tx - this.center.x, tz - this.center.z);
    }
    this.turnSeed = Math.random() * 100;

    const adult = rand(WHALES.adultLength);
    // いちばん下：子供の位置（下へ最大 5m ＋ 揺れ 2m）と、大人の腹・胸びれの先・上下の揺れ
    this.reachBelow = adult * 0.3 + (5 + 2) * (adult / 30);
    this.add(adult, WHALES.adultPeriod, WHALES.adultAmp, WHALES.adultFlap, new THREE.Vector3());
    const calves = Math.round(rand(WHALES.calves));
    const slots = CALF_SLOTS.slice().sort(() => Math.random() - 0.5);
    for (let i = 0; i < calves; i++) {
      const offset = slots[i].clone().multiplyScalar(adult / 30);
      this.add(rand(WHALES.calfLength), WHALES.calfPeriod, WHALES.calfAmp, WHALES.calfFlap, offset);
    }
    // 下の建物・地面から離す
    this.probeFloor();
    this.untilProbe = WHALES.probeInterval;
    this.baseY = Math.max(this.baseY, this.floor + WHALES.minClearance + this.reachBelow);
    this.y = this.baseY;
    this.vy = 0;
    this.center.y = this.y;
    this.group.visible = true;
    return true;
  }

  /** 群れの真下と、進む先（WHALES.lookAhead m まで）の地面・屋上でいちばん高い所を測る */
  private probeFloor(): void {
    const c = this.center;
    const f = this.forward.set(Math.sin(this.heading), 0, Math.cos(this.heading));
    const r = this.right.set(-f.z, 0, f.x);
    const from = c.y + 1000;
    let floor = -Infinity;
    const steps = 4;
    for (let i = 0; i <= steps; i++) {
      const ahead = (WHALES.lookAhead * i) / steps;
      for (const side of [-25, 0, 25]) {
        const x = c.x + f.x * ahead + r.x * side;
        const z = c.z + f.z * ahead + r.z * side;
        floor = Math.max(floor, this.groundHeightAt(x, z, from));
      }
    }
    this.floor = floor;
  }

  private add(length: number, period: number, amp: number, flap: number, offset: THREE.Vector3): void {
    const { material, uniforms } = makeWhaleMaterial(this.glow);
    uniforms.uAmp.value = amp;
    uniforms.uFlap.value = flap;
    const mesh = new THREE.Mesh(this.geometry, material);
    mesh.scale.setScalar(length);
    this.group.add(mesh);
    this.whales.push({
      mesh,
      uniforms,
      length,
      period: period * (0.9 + Math.random() * 0.2),
      phase: Math.random() * Math.PI * 2,
      offset,
      sway: Math.random() * 10,
    });
  }

  private clear(): void {
    for (const w of this.whales) {
      this.group.remove(w.mesh);
      (w.mesh.material as THREE.Material).dispose();
    }
    this.whales = [];
    this.group.visible = false;
  }
}
