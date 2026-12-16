/**
 * compare/ideal.js — お手本（このアプリの力学モデル）の骨格を、動画と同じ 2D の画面に写す
 *
 * 3D の画面（main.js）と同じ TurnModel と全身リグ（createSkier）を、画面に出さずにそのまま動かす。
 * 関節の位置（skier.state.anchors、ワールド座標）を
 *   斜面の真下から水平に見上げるカメラ（正射影）
 * へ写す：画面の右 = −x、画面の下 = −y（ワールドは +y が上、−z が下り）。
 * 動画の座標（y が下向き）とそろえるため、y も符号を反転して持つ。
 *
 * 関節の左右は<b>人の</b>左右（MediaPipe と同じ）。
 * 足首：外足は outerAnkle、内足は innerFoot に（outerAnkle − outerFoot）を足した点。
 *
 * 板：2 本の板の先端・後端も同じカメラで写し、skiA0・skiA1・skiB0・skiB1（A／B は 2 本の板、0 先端・1 後端）として持つ。
 *     「板の向き」（gaiko.js）を、選手と同じ計算でお手本からも出すため（描くのには使わない）。
 *
 * 位相 0 ＝ 切り替え、0.5 ＝ 頂点付近。選手の位相（analysis.js）と同じく、<b>画面の体の傾きが 0 を通る所</b>を位相 0 にする。
 * モデルの切り替え（u = halfCycle × k、板のエッジが変わる所）では、画面の体の傾きはまだ 0 になっていない。
 * 0 を通るのは位相で SL 25〜80 km/h が 0.002〜0.03 後、GS 35〜80 km/h が 0.006〜0.04 後（30 fps で 0.03〜3.4 コマ）、
 * 遅い GS（25〜30 km/h）では 0.07〜0.22 後。
 * この差を詰めないと、同じ動きでも選手とお手本の位相がずれる。
 * 続けて 2 ターン（右回り・左回り）を書き出しておき、選手と同じ向きに傾いているほうを使う。
 */
import { TurnModel } from '../kinematics.js';
import { createSkier } from '../skier.js';
import { DISCIPLINES, ANTHRO, turnModelParams } from '../constants.js';
import { measures, bodySize, median } from './analysis.js';

const STEPS = 40;          // 1 ターンあたりのコマ数
const ZERO_LO = -4, ZERO_HI = 10;   // 体の傾きが 0 を通る所を探す範囲（切り替えからのコマ数。位相 −0.1〜＋0.25）
const OFF = -ZERO_LO;      // 書き出したコマの、位相 0 の番号
const CYCLE0 = 2;          // 書き出しは 3 ターン目から（はじめのターンは手の運びが落ち着いていない）
export const SPEED_MIN = 25, SPEED_MAX = 80;   // 速さ合わせで探す範囲 [km/h]

export class IdealModel {
  constructor(discKey = 'GS') {
    this.setDiscipline(discKey);
  }

  setDiscipline(discKey) {
    this.discKey = discKey;
    this.disc = DISCIPLINES[discKey];
    this.model = new TurnModel(turnModelParams(this.disc, 'racer'));
    // 画面には出さない（シーンに入れない）。関節の位置を計算するためだけに使う
    this.skier = createSkier({ height: ANTHRO.height, discipline: this.disc });
    this.defaultSpeed = this.model.p.speedKmh;
    this.gates = null;
    this.frames = null;
    this.skiEnds = null;
  }

  /** 板のメッシュ（2 本）と、板のローカル座標での先端・後端（板の裏の輪郭の、長手方向のいちばん前・後ろ） */
  _skiEnds() {
    if (this.skiEnds) return this.skiEnds;
    const skis = this.skier.groups.gear.children.filter((o) => o.userData && o.userData.baseOutline);
    this.skiEnds = skis.map((o) => {
      const P = o.userData.baseOutline;
      let zmax = -Infinity, zmin = Infinity;
      for (let j = 0; j < P.length; j += 3) { zmax = Math.max(zmax, P[j + 2]); zmin = Math.min(zmin, P[j + 2]); }
      let ty = 0, tn = 0, by = 0, bn = 0;
      for (let j = 0; j < P.length; j += 3) {
        if (P[j + 2] > zmax - 0.01) { ty += P[j + 1]; tn++; }
        if (P[j + 2] < zmin + 0.01) { by += P[j + 1]; bn++; }
      }
      return { o, tip: [0, ty / tn, zmax], tail: [0, by / bn, zmin] };
    });
    return this.skiEnds;
  }

  get speedKmh() { return this.model.p.speedKmh; }

  setSpeed(kmh) {
    this.model.set({ speedKmh: kmh });
    this.frames = null;
  }

  /** 視線の先（main.js の lookTarget と同じ：次の旗門の少し先を見る） */
  _lookTarget(u) {
    const m = this.model, hc = m.halfCycle;
    const gs = this.gates ?? (this.gates = m.gates(CYCLE0 + 8, 0));
    let k = gs.findIndex((x) => x.u > u + 0.7 * hc);
    if (k < 0) k = gs.length - 1;
    const g0 = gs[k], g1 = gs[Math.min(k + 1, gs.length - 1)];
    const t = Math.min(1, Math.max(0, (u - (g0.u - 1.1 * hc)) / (0.4 * hc)));
    const w = t * t * (3 - 2 * t);
    return g0.turning.clone().lerp(g1.turning, w).addScaledVector(m.N, 1.0);
  }

  /** 位相 ph（0..2、整数が切り替え）の 2D 関節 */
  pose(ph) {
    const m = this.model, sk = this.skier;
    const u = m.halfCycle * (CYCLE0 + ph);
    const s = m.sample(u);
    sk.update(s, { lookTarget: this._lookTarget(u), ahead: m.sample(u + 0.42) });
    const a = sk.state.anchors;
    const P = (v) => [-v.x, -v.y];
    const ankO = a.outerAnkle;
    const ankI = a.innerFoot.clone().add(a.outerAnkle.clone().sub(a.outerFoot));
    // 人の右脚が外脚か：右膝が外足に近いか
    const rOuter = a.kneeRw.distanceTo(a.outerFoot) < a.kneeLw.distanceTo(a.outerFoot);
    const kp = {
      nose: P(a.head),
      lsh: P(a.shoulderLw), rsh: P(a.shoulderRw),
      lwr: P(a.handL), rwr: P(a.handR),
      lkn: P(a.kneeLw), rkn: P(a.kneeRw),
      lhip: P(rOuter ? a.innerHip : a.outerHip), rhip: P(rOuter ? a.outerHip : a.innerHip),
      lan: P(rOuter ? ankI : ankO), ran: P(rOuter ? ankO : ankI),
    };
    // 肘はお手本にないので、肩と手首の中点で代わりにする（描かないが、関節名はそろえておく）
    kp.lel = [(kp.lsh[0] + kp.lwr[0]) / 2, (kp.lsh[1] + kp.lwr[1]) / 2];
    kp.rel = [(kp.rsh[0] + kp.rwr[0]) / 2, (kp.rsh[1] + kp.rwr[1]) / 2];
    // 板の先端・後端（skier.js は root を原点に置くので、板の位置・向きがそのままワールド座標）
    this._skiEnds().forEach(({ o, tip, tail }, k) => {
      const w = (q) => o.position.clone().set(q[0], q[1], q[2]).applyQuaternion(o.quaternion).add(o.position);
      const AB = k ? 'skiB' : 'skiA';
      kp[AB + '0'] = P(w(tip)); kp[AB + '1'] = P(w(tail));
    });
    return kp;
  }

  /**
   * 切り替えから、画面の体の傾きが 0 を通る所までの位相のずれ。
   * 2 つ目の切り替え（モデルの位相 1）の前後を 1/STEPS ずつ見て、符号が変わる所を直線で補う。見つからなければ 0。
   * 右回り・左回りは鏡写しなので、どの切り替えでも同じ値になる（手元の確認で 0.0002 以内）
   */
  _zeroShift() {
    let prev = null;
    for (let k = ZERO_LO; k <= ZERO_HI; k++) {
      const L = measures(this.pose(1 + k / STEPS)).lean;
      if (prev !== null && L !== 0 && Math.sign(L) !== Math.sign(prev)) return (k - 1 + prev / (prev - L)) / STEPS;
      prev = L;
    }
    return 0;
  }

  /**
   * 2 ターン分（位相 0..2）を書き出す。halfSign[h] は h ターン目の傾きの向き（画面の右へ倒れると +1）。
   * shift は切り替えから体の傾きが 0 を通る所までの位相のずれ（at() で位相 0 をここに合わせる）
   */
  build() {
    if (this.frames) return;
    this.shift = this._zeroShift();
    this.frames = [];
    // 位相 0 より少し前（ZERO_LO コマ）から書き出す（shift が負のときも外挿しないように）。frames[j] は位相 (j − OFF) / STEPS
    for (let i = ZERO_LO; i <= 2 * STEPS + ZERO_HI; i++) this.frames.push(this.pose(i / STEPS));
    this.halfSign = [0, 1].map((h) => Math.sign(measures(this.frames[OFF + h * STEPS + STEPS / 2]).lean) || 1);
    this.size = median(this.frames.slice(OFF, OFF + 2 * STEPS + 1).map(bodySize));
  }

  /**
   * 位相 ph（0..1）で、画面の傾きの向きが sgn のお手本の 2D 関節。
   * 同じ向きのターンがなければ左右を入れ替えて鏡に映す（ふつうは 2 ターンのどちらかが合う）。
   */
  at(ph, sgn) {
    this.build();
    let h = this.halfSign[0] === sgn ? 0 : (this.halfSign[1] === sgn ? 1 : -1);
    const mirror = h < 0;
    if (mirror) h = 0;
    // 位相 0 は体の傾きが 0 を通る所（選手の位相と同じ決め方）
    const x = Math.max(0, (h + this.shift + Math.min(1, Math.max(0, ph))) * STEPS + OFF);
    const i0 = Math.min(this.frames.length - 2, Math.floor(x)), f = Math.min(1, x - i0);
    const A = this.frames[i0], B = this.frames[i0 + 1];
    const out = {};
    for (const k in A) out[k] = [A[k][0] + (B[k][0] - A[k][0]) * f, A[k][1] + (B[k][1] - A[k][1]) * f];
    return mirror ? mirrorPose(out) : out;
  }

  /** 頂点付近（位相 0.4〜0.6）の体の傾き [deg]（左右のターンの平均）。build せずに少ないコマで測る（位相 0 の決め方は at() と同じ） */
  apexLean() {
    const v = [], sh = this._zeroShift();
    for (const h of [0, 1]) for (const ph of [0.4, 0.45, 0.5, 0.55, 0.6]) v.push(measures(this.pose(h + sh + ph)).incl);
    return v.reduce((s, x) => s + x, 0) / v.length;
  }

  /**
   * 頂点付近の体の傾きが target [deg] にいちばん近くなる速さを探す（25〜80 km/h）。
   * 内傾は速さでほぼ決まるので、速さをそろえておけば、残りの違いは技術の違いとして見られる。
   */
  matchSpeed(target, { min = SPEED_MIN, max = SPEED_MAX } = {}) {
    const tryV = (v) => { this.setSpeed(v); return Math.abs(this.apexLean() - target); };
    let best = min, bestErr = Infinity;
    for (let v = min + 1; v <= max; v += 2) { const e = tryV(v); if (e < bestErr) { bestErr = e; best = v; } }
    for (const v of [best - 1, best + 1]) {
      if (v < min || v > max) continue;
      const e = tryV(v); if (e < bestErr) { bestErr = e; best = v; }
    }
    this.setSpeed(best);
    return best;
  }
}

/** 左右を入れ替えて鏡に映す（画面の x の符号を反転） */
export function mirrorPose(P) {
  const out = {};
  for (const k in P) {
    const k2 = k[0] === 'l' && k !== 'lean' ? 'r' + k.slice(1) : (k[0] === 'r' ? 'l' + k.slice(1) : k);
    out[k2] = [-P[k][0], P[k][1]];
  }
  return out;
}
