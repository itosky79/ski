/**
 * compare/gaiko.js — 板の線から「板の向き（谷＝カメラの方向に対する角度）」を出す（画面にもネットにも触れない計算だけ）
 *
 * ■ 何を出すか・何を出さないか（いちばん大事なところ）
 *   出すのは<b>板の向き</b>だけ：板（左右の平均）が、カメラの軸（斜面の真下から撮っていればフォールライン＝谷）から
 *   ターンの内側へ何度回っているか。
 *   外向（板に対する骨盤・肩の向き）は出さない。骨盤・肩がカメラに対してどれだけ回っているかは、正面から撮ると
 *   奥行きの方向の回転になり、2D の骨格からは測れなかった（手元の検証。このアプリの 3D モデルを写した真値つきの合成データ）：
 *     ・画面の上の「腰の線と板の線の角度の差」は外向とほぼ無関係（区間平均の誤差 20〜42°）
 *     ・腰幅・肩幅の縮みから体の回転を出す方法は、骨格の揺れ（身長の 2 %）を入れると崩れる
 *     ・MediaPipe の奥行き（画像の z・world landmarks）から出した骨盤・肩の向きは、真値とほとんど相関しなかった
 *   上体が谷を向いたままなら外向はこの値と同じになるが、選手の骨盤・肩の向きは測っていない。
 *   上体ごと板と一緒に回っている選手でも、同じ板の向きなら同じ値になる。
 *
 * ■ 測り方
 *   カメラが斜面の真下（フォールラインの上）にあれば、板の先端 − 後端の<b>画面の横の長さ</b> Δx は
 *   カメラの高さ（見下ろす・見上げる角度）に関係なく
 *       Δx = 板の長さ × sin θ
 *   になる（縦の長さは見下ろす角度で縮むので使わない）。
 *   板の長さ [px] ＝ K × 体の大きさ（analysis.js の bodySize の移動中央値 rollingSize）。
 *   K は種目の板の長さ ÷ 身長（SL 1.65 m・GS 1.93 m ÷ 1.75 m）を合成データの基準のカメラで較正した値。
 *   選手の体格や板の長さが違えば K は ±10〜15 % ずれる（θ = 25° なら ±3〜4°）。種目（SL／GS）の選び方でも数度変わる。
 *       θ = asin(Δx ÷ 板の長さ) × ターンの向き（analysis.js の sign：画面の右へ傾くターンが +1）
 *   左右の板の Δx を平均する。左右で向きが食い違うコマ（片方の先端・後端の取り違え）は使わない。
 *   お手本の板の向きも、お手本の板の先端・後端を同じ画面に写して、この同じ計算に通す（main.js）。
 *
 * ■ まとめ方
 *   位相 0.2 ごとの区間で、右ターン・左ターンそれぞれの平均を出し、その 2 つを<b>同じ重みで</b>平均する。
 *   カメラが斜面の真下から横へ φ° ずれていると、θ は片方のターンで +φ、もう片方で −φ ずれるので、
 *   左右を同じ重みで平均すると打ち消し合う（合成データで ±15° のずれまで確かめた）。
 *   切り替えをまたぐ区間（0〜0.2、0.8〜1.0）は、ターンの向きの付け違いで値が跳ぶので出さない。
 *
 * ■ 固定したカメラで選手を追って向きを変える（パンする）撮り方のずれ
 *   カメラから板へ向かう線は、ターンの頂点付近では選手の振れの分だけ谷（斜面の真下）から外側へ傾く。
 *   板の向きはこの線に対して測るので、ターンの内側への向きが小さめ（−側）に出る。1 コマのずれは
 *       ずれ ≒ −atan(板の横の振れ ÷ カメラまでの距離)
 *   （振れ：そのターンの両端の切り替えの位置を結んだ線から、外側への板の横の位置 [m]）。
 *   左右のターンで同じ向きにずれるので、左右の平均では打ち消せない。
 *   ・振れは、背景のずれ（tipfix.js の bgShift。板を取るコマで測っている）で止めた足首の中点の動きから出す（lateralSwing）
 *   ・カメラまでの距離は動画からは出せない（ズームの量と距離が分けられない。選手の大きさと背景の拡大から
 *     「近づく速さ ÷ 距離」を出す方法は、合成データ（ズームしないカメラ）では距離が合ったが、手元の動画では
 *     背景の拡大の測り値がふらつき、動画 5 本の 14〜31 % のコマで「遠ざかっている」になった）。そこで
 *       - 距離を入れないとき：この動画の振れから、いくつかの距離でのずれの目安を出す（gaikoText の注意書き）
 *       - 使う人が距離（camDist）を入れたとき：ずれを足し戻した値を出す
 *   合成データ（真値つき。SL・GS 各 12 本 × 雑音 3 通り）で確かめた数値（手元の検証。リポジトリには入れていない）：
 *     ・カメラが横へは動かず、選手と一定の距離（12・25・40 m）を保って向きだけ変える撮り方で、真の距離を入れて直すと、
 *       振れが測れた区間の誤差（MAE）が 1.9〜5.2° から 0.7〜1.5° になった（直したあとも ＋0.7〜＋1.4° の偏りが残る）。
 *     ・選手と一緒に横へ動くカメラでは、カメラから選手へ向かう線は傾かないので、このずれはない。それでも振れは測れてしまうので、
 *       距離を入れると、ないずれを直してしまう（合成データで MAE 0.3〜0.9° → 1.1〜1.4°）。そういう動画では距離を入れない。
 *     ・距離を半分に見誤ると直しすぎて 4.6〜7.0°、0.7 倍で 2.8〜3.7°、1.5 倍で 0.6〜1.4°、2 倍で 0.7〜2.3°。
 *     ・背景のずれが取れず振れが測れない区間がある：25・40 m で 0〜31 %、12 m の GS ではほぼすべて（速いパンで bgShift が外れる）。
 *     ・本当に動かないカメラで選手が遠くから近づく動画では、このページが値を出せるだけのターン数を撮ると大半のターンが遠くなり、
 *       ずれは −1〜−2° ほどだった（6 ターン、最後のコマでカメラまで 10〜50 m）。
 *
 * ■ 出さないとき（show が false、reasons に理由）
 *   1. 板の線がない／板が取れたコマが少ない（各区間・各ターンの向きで MIN_PER_DIR コマ未満）
 *   0. 通過の時刻がある（使う人が入れたか、passby.js の自動の見積もり。カメラの横を通り過ぎる動画では、カメラが斜面の真下にないため）。
 *      正面と背中の区間が入れ替わる動画（passby.js の 'mixed'）と、使う人が自動の見積もりを外しても区間が 'passby' の動画も、
 *      同じ理由で出さない
 *   2. 選手がカメラに背中を向けている（板と骨格が取れたコマのうち背中向きが 50 % を超える。30〜50 % は注意つき。
 *      背中向きのコマはいつでも計算から除く。割合は、位相が付かなかったコマも分母に入れて数える）
 *      向きは passby.js の区間（views）があればそれを使う（区間の切り替わりの近くの不明なコマも除く）。
 *      なければ前後 FACING_WIN 秒の多数決（MediaPipe が左右を取り違えると背中向きと判定する＝出さない側に倒れる）
 *   3. 左右の板の向きが食い違うコマが 30 % を超える（板の線が信用できない）
 *   4. Δx が板の長さを超えるコマが 10 % を超える（体の大きさ → 板の長さの換算が合っていない：種目の選び間違いなど）
 *   5. 右ターンと左ターンで θ が 2 × 20° 以上違う（カメラが斜面の真下から大きく外れている）
 *   10〜20° 違うときは warnings に注意を入れて、左右の平均だけを出す。
 *   この判定（offAxisLevel）は、ページのまとめの「横から撮っている可能性」の注意にも使う（main.js）。
 *   合成データでは、差の半分が 斜面の真下のカメラで 3.1° 以下、横 15° で 9.5° 以上、横 30° で 22.7° 以上と、
 *   まとめの外傾の左右差（真下で最大 20°、横 15° で 9〜49°）よりはっきり分かれた（手元の検証、各 24〜48 本）。
 */
import { PASSBY } from './passby.js';

/** 板の長さ ÷ 体の大きさ（bodySize）。合成データ（基準のカメラ・雑音なし）の中央値 */
export const K_SKI = { SL: 0.943, GS: 1.096 };
/** 種目の板の長さ [m]（K_SKI の較正に使った長さ。画素 → m の換算に使う） */
export const SKI_LEN = { SL: 1.65, GS: 1.93 };

/** 位相の区間。表示するのは show: true の区間だけ（切り替えの近くは出さない） */
export const GAIKO_BINS = [
  { lo: 0.0, hi: 0.2, show: false, name: '切り替え直後' },
  { lo: 0.2, hi: 0.4, show: true, name: 'ターン前半' },
  { lo: 0.4, hi: 0.6, show: true, name: '頂点付近' },
  { lo: 0.6, hi: 0.8, show: true, name: 'ターン後半' },
  { lo: 0.8, hi: 1.0, show: false, name: '切り替え前' },
];

/* 調整値（手元の検証の数値から決めた） */
export const MIN_PER_DIR = 4;          // 区間ごと・ターンの向きごとに要る、板が取れたコマの数
const MAX_BACK = 0.5, WARN_BACK = 0.3;   // 背中向きのコマの割合：これを超えたら出さない／注意
const TAIL_BACK_S = PASSBY.SWITCH_S;   // 最後の短い背中の部分（区間にしなかったもの）がこれだけ [s] あれば注意（ページの向きの 1 行と同じ値）
const MAX_CONFLICT = 0.3;              // 左右の板の向きが食い違うコマの割合の上限
const MAX_CLAMP = 0.1;                 // Δx が板の長さを超えるコマの割合の上限
const OFFAXIS_WARN = 10, OFFAXIS_STOP = 20;   // 右ターンと左ターンの差の半分 [deg]
/* 板の横の振れ（固定したカメラのずれ）の調整値 */
const LAT_MAX_DT = 0.25;               // となりの「背景のずれを測ったコマ」の間隔の上限 [s]
const LAT_GAP_MAX = 0.6;               // 背景のずれが取れなかった所を、前後の横の速さで補う長さの上限 [s]
const MIN_LAT_PER_DIR = 2;             // 区間ごと・ターンの向きごとに、振れが出たコマがこれだけ要る
const CORR_WARN = 10;                  // 距離で直した量 [deg] がこれを超えたら注意
const LAT_RATIO_WARN = 0.3;            // |振れ| ÷ 距離 がこれを超えたら注意
/** 注意書きで、ずれの目安を出す距離 [m] */
export const PAN_DISTS = [20, 40, 80];

const deg = (r) => r * 180 / Math.PI;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
function median(a) {
  const b = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!b.length) return NaN;
  const m = b.length >> 1;
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
}

/**
 * コマの板の線 { right: [先端, 後端], left: [先端, 後端] }（なければ null）。
 * ページの frames[i].extra は { skis, bg, fixed }。ここでは直す前の予測（skis）を読む。
 * fixed（tipfix.js で背中のコマの先端・後端を直したもの）は使わない：使う人が入れた通過の時刻で
 * 正面のコマの値が変わらないようにするため（背中のコマはここでは除くので、直す前の予測で足りる）。
 * 試験用に extra が板の線そのもの、または frames[i].skis でもよい。
 */
export function skisOf(f) {
  if (!f) return null;
  const x = f.extra ?? f.skis;
  if (!x) return null;
  if (x.right && x.left) return x;
  const s = x.skis;
  return s && s.right && s.left ? s : null;
}

/**
 * 1 コマずつの「正面を向いているか」。人の左肩・左腰が画面の右にあれば正面。
 * 体を大きく傾けると肩の線が立って左右の順が 1 コマずつ入れ替わったり、MediaPipe が左右を取り違えたりするので、
 * 前後 ±FACING_WIN 秒の多数決にする（通り過ぎて背中になる動画でも、切り替わりの前後だけを分けられる）。
 */
const FACING_WIN = 0.75;
export function facingSeries(track, T) {
  const n = track.P.length;
  const s = track.P.map((p, i) => {
    if (!track.valid[i] || !p) return 0;
    const d = (p.lsh[0] - p.rsh[0]) + (p.lhip[0] - p.rhip[0]);
    return d > 0 ? 1 : (d < 0 ? -1 : 0);
  });
  const out = new Array(n);
  let lo = 0, hi = -1, sum = 0;
  for (let i = 0; i < n; i++) {
    while (hi + 1 < n && T[hi + 1] <= T[i] + FACING_WIN) sum += s[++hi];
    while (T[lo] < T[i] - FACING_WIN) sum -= s[lo++];
    out[i] = sum >= 0;
  }
  return out;
}

/**
 * 板の横の振れ [m]（固定したカメラのずれの見積もりに使う）。
 * 板を取るコマ（frames[i].extra.bg に背景のずれがあるコマ）で：
 *   1. となりのコマとの間で、背景に対する足首の中点の横の動き → 横の速さ [m/s]
 *      （画素 → m は 板の長さ [px]（K × 体の大きさ）÷ 種目の板の長さ [m]）
 *   2. 背景のずれが取れなかった所は、前後の速さを直線で補う（LAT_GAP_MAX 秒まで。それより長いと切る）
 *   3. つないで横の位置にし、ターンごとに、両端の切り替えの時刻の位置を結んだ線からのずれを振れとする
 *      （両端が切れ目なくつながっているターンだけ）
 * 戻り値：{ swing: [コマごとの振れ（画面の右が +）か NaN], stats: { probes, steps, shift, filled, broken } }
 * 背景のずれがない（試験用の frames、お手本など）ときは swing がすべて NaN。
 */
export function lateralSwing({ frames, track, seg, sizes, disc }) {
  const n = frames.length;
  const T = frames.map((f, i) => (f && Number.isFinite(f.t) ? f.t : i / 30));
  const ppmK = (K_SKI[disc] ?? K_SKI.GS) / (SKI_LEN[disc] ?? SKI_LEN.GS);   // 体の大きさ [px] → 1 m あたりの画素
  const swing = new Array(n).fill(NaN);
  const idx = [];
  for (let i = 0; i < n; i++) if (frames[i] && frames[i].extra && frames[i].extra.bg) idx.push(i);
  const stats = { probes: idx.length, steps: 0, shift: 0, filled: 0, broken: 0 };
  if (idx.length < 2 || !seg || !seg.transitions) return { swing, stats };
  const am = (i) => [(track.P[i].lan[0] + track.P[i].ran[0]) / 2, (track.P[i].lan[1] + track.P[i].ran[1]) / 2];
  // 1. となりのコマどうしの横の速さ（v が NaN なら背景のずれが取れなかった、ok が false なら使えない）
  const steps = [];
  for (let k = 1; k < idx.length; k++) {
    const a = idx[k - 1], b = idx[k], dt = T[b] - T[a];
    const ok = dt > 0 && dt <= LAT_MAX_DT + 1e-6 && track.valid[a] && track.valid[b]
      && !!track.P[a] && !!track.P[b] && Number.isFinite(sizes[a]) && Number.isFinite(sizes[b]);
    const st = { a, b, v: NaN, ok };
    steps.push(st);
    if (!ok) continue;
    stats.steps++;
    const bg = frames[b].extra.bg, sh = bg.shift;
    // 背景のずれは「前に測ったコマ → このコマ」。前に測ったコマが a でなければ（a で測れなかったなど）使わない
    const ta = frames[a].extra.bg.t;
    if (!sh || (Number.isFinite(bg.prevT) && Number.isFinite(ta) && Math.abs(bg.prevT - ta) > 1e-3)) continue;
    stats.shift++;
    const pa = am(a), pb = am(b);
    const wx = pa[0] + sh.tx + (sh.s - 1) * (pa[0] - sh.cx);     // 背景と一緒に動いたら、前のコマの足首はここへ来る
    st.v = (pb[0] - wx) / (ppmK * (sizes[a] * sh.s + sizes[b]) / 2) / dt;
  }
  // 2. 取れなかった所を補う
  for (let k = 0; k < steps.length; k++) {
    if (!steps[k].ok || Number.isFinite(steps[k].v)) continue;
    let e = k;
    while (e < steps.length && steps[e].ok && !Number.isFinite(steps[e].v)) e++;
    const L = k > 0 && steps[k - 1].ok ? steps[k - 1] : null, R = e < steps.length && steps[e].ok ? steps[e] : null;
    const span = T[steps[e - 1].b] - T[steps[k].a];
    if (L && R && span <= LAT_GAP_MAX + 1e-6) {
      const t0 = (T[L.a] + T[L.b]) / 2, t1 = (T[R.a] + T[R.b]) / 2;
      for (let j = k; j < e; j++) {
        const tm = (T[steps[j].a] + T[steps[j].b]) / 2;
        steps[j].v = L.v + (R.v - L.v) * (tm - t0) / (t1 - t0);
        stats.filled++;
      }
    } else {
      for (let j = k; j < e; j++) { steps[j].ok = false; stats.broken++; }
    }
    k = e - 1;
  }
  // 3. つないで位置にする（切れ目ごとに別の鎖）
  const x = new Array(n).fill(NaN), chain = new Array(n).fill(-1);
  let c = -1, cur = NaN;
  for (const st of steps) {
    if (!st.ok) { cur = NaN; continue; }
    if (!Number.isFinite(cur)) { c++; cur = 0; x[st.a] = 0; chain[st.a] = c; }
    cur += st.v * (T[st.b] - T[st.a]);
    x[st.b] = cur; chain[st.b] = c;
  }
  const pts = idx.filter((i) => chain[i] >= 0);
  const at = (t) => {   // 時刻 t の位置（同じ鎖の 2 点の間を直線で）と鎖の番号
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k];
      if (T[a] <= t && t <= T[b] && chain[a] === chain[b]) return [x[a] + (x[b] - x[a]) * (t - T[a]) / ((T[b] - T[a]) || 1), chain[a]];
    }
    return null;
  };
  const tr = seg.transitions;
  for (let k = 1; k < tr.length; k++) {
    const a = tr[k - 1], b = tr[k];
    if (!Number.isFinite(seg.phase[a])) continue;      // 位相が付いていないターン
    const xa = at(T[a]), xb = at(T[b]);
    if (!xa || !xb || xa[1] !== xb[1]) continue;
    for (const i of pts) {
      if (i < a || i >= b || chain[i] !== xa[1]) continue;
      swing[i] = x[i] - (xa[0] + (xb[0] - xa[0]) * (T[i] - T[a]) / (T[b] - T[a]));
    }
  }
  return { swing, stats };
}

/**
 * 1 コマずつの板の向き。
 * frames: ページの frames（[{ t, kp, extra }]。板の線は skisOf で読む）
 * track : buildTrack の戻り値（P＝ならした関節、valid）
 * seg   : segmentTurns の戻り値（phase、sign）
 * sizes : rollingSize の戻り値
 * only  : 使うコマの番号の Set（お手本を選手と同じコマで計算するとき）。なければ全部
 * views : passby.js viewSegments の戻り値（なければ facingSeries の多数決）
 * 戻り値：{ rows: [{ i, t, ph, sgn, yaw, ratio }], counts }
 *   counts.ski：板と骨格が取れたコマ（背中向きの割合の分母）、counts.back：そのうち背中向き、
 *   counts.cand：正面で位相も付いたコマ（左右の食い違いの割合の分母）
 */
export function skiYawSeries({ frames, track, seg, sizes, disc, only = null, views = null }) {
  const K = K_SKI[disc] ?? K_SKI.GS;
  const T = frames.map((f, i) => (f && Number.isFinite(f.t) ? f.t : i / 30));
  const facingAt = views && views.view && views.view.length === frames.length
    ? views.view.map((x) => x > 0) : facingSeries(track, T);
  const rows = [];
  const counts = { ski: 0, cand: 0, used: 0, conflict: 0, clamp: 0, back: 0 };
  for (let i = 0; i < frames.length; i++) {
    if (only && !only.has(i)) continue;
    const sk = skisOf(frames[i]);
    if (!sk) continue;
    if (!track.valid[i]) continue;
    counts.ski++;
    // 背中から撮ったコマは使わない（背中ではターンの切り分けが失敗しやすいので、位相を見る前に数える）
    if (!facingAt[i]) { counts.back++; continue; }
    if (!Number.isFinite(seg.phase[i]) || !Number.isFinite(sizes[i])) continue;
    counts.cand++;
    const vr = [sk.right[0][0] - sk.right[1][0], sk.right[0][1] - sk.right[1][1]];
    const vl = [sk.left[0][0] - sk.left[1][0], sk.left[0][1] - sk.left[1][1]];
    if (vr[0] * vl[0] + vr[1] * vl[1] <= 0) { counts.conflict++; continue; }   // 先端・後端の取り違え
    const vx = (vr[0] + vl[0]) / 2;
    const L = K * sizes[i];
    const ratio = vx / L;
    if (Math.abs(ratio) > 1) counts.clamp++;
    const yaw = deg(Math.asin(Math.max(-1, Math.min(1, ratio)))) * seg.sign[i];
    rows.push({ i, t: frames[i].t, ph: seg.phase[i], sgn: seg.sign[i], yaw, ratio });
    counts.used++;
  }
  return { rows, counts };
}

/**
 * 位相の区間ごとの板の向きと、出してよいかの判定。
 * camDist：使う人が入れた、カメラまでの距離 [m]（なければ null）。入れると、板の横の振れから出した
 *          ずれを足し戻した値を yaw などに入れる（直す前の値は raw）。
 * 戻り値：{ show, reasons: [文], warnings: [文], bins: [...], offAxis, offAxisLevel, counts, backFrac, rows, pan, camDist }
 *   bins[k] = { lo, hi, name, show, nP, nM, yawP, yawM, yaw, half, latP, latM, lat, nLat, raw, corr }
 *     yawP / yawM：画面の右へ傾くターン（sign +1）／左へ傾くターンの平均
 *     yaw        ：その 2 つを同じ重みで平均（カメラの横ずれを打ち消す）。片方が足りなければ null
 *     half       ：|yawP − yawM| ÷ 2（カメラの横ずれ＋左右の滑りの違い）
 *     latP / latM / lat：板の横の振れ [m] の平均（ターンの外側が −）。振れが出たコマが足りなければ null
 *     raw        ：直す前の { yawP, yawM, yaw }。corr：距離で直した量 [deg]（直さなかったら null）
 *   pan：この動画の振れから見積もった、固定したカメラのずれの目安（振れが出なければ null）
 *     { lat: [最小, 最大]（区間の平均 [m]）, nLat, nRows, est: [{ d, lo, hi }]（距離 d [m] のときのずれ [deg]） }
 */
export function gaikoGuide({ frames, track, seg, sizes, disc, only = null, passTime = null, passAuto = false, passOff = false, views = null, camDist = null }) {
  const reasons = [], warnings = [];
  if (!frames || !frames.some((f) => skisOf(f))) {
    return { show: false, reasons: ['板の線がありません（板のモデルを読み込んでから解析してください）'], warnings, bins: [], counts: null, backFrac: 0, rows: [], pan: null, camDist: null };
  }
  const { rows, counts } = skiYawSeries({ frames, track, seg, sizes, disc, only, views });
  const sw = lateralSwing({ frames, track, seg, sizes, disc }).swing;
  for (const r of rows) r.lat = Number.isFinite(sw[r.i]) ? sw[r.i] * r.sgn : null;   // ターンの外側が −
  const dist = Number.isFinite(camDist) && camDist > 0 ? camDist : null;
  const bins = GAIKO_BINS.map((b) => {
    const R = rows.filter((r) => r.ph >= b.lo && r.ph < b.hi);
    const RP = R.filter((r) => r.sgn > 0), RM = R.filter((r) => r.sgn < 0);
    const P = RP.map((r) => r.yaw), M = RM.map((r) => r.yaw);
    const ok = P.length >= MIN_PER_DIR && M.length >= MIN_PER_DIR;
    let yawP = P.length ? mean(P) : null, yawM = M.length ? mean(M) : null;
    const lP = RP.map((r) => r.lat).filter(Number.isFinite), lM = RM.map((r) => r.lat).filter(Number.isFinite);
    const latP = lP.length >= MIN_LAT_PER_DIR ? mean(lP) : null, latM = lM.length >= MIN_LAT_PER_DIR ? mean(lM) : null;
    const lat = latP !== null && latM !== null ? (latP + latM) / 2 : null;
    const raw = { yawP, yawM, yaw: ok ? (yawP + yawM) / 2 : null };
    let corr = null;
    if (dist && ok && lat !== null) {
      // ずれ ≒ atan(振れ ÷ 距離)（振れは外側が − なので、ずれも −）。それを足し戻す
      const cP = deg(Math.atan(latP / dist)), cM = deg(Math.atan(latM / dist));
      yawP -= cP; yawM -= cM; corr = -(cP + cM) / 2;
    }
    return { ...b, nP: P.length, nM: M.length, yawP, yawM,
      yaw: ok ? (yawP + yawM) / 2 : null, half: ok ? Math.abs(yawP - yawM) / 2 : null,
      latP, latM, lat, nLat: [lP.length, lM.length], raw, corr };
  });
  const shown = bins.filter((b) => b.show);
  const withLat = shown.filter((b) => b.yaw !== null && b.lat !== null);
  let pan = null;
  if (withLat.length) {
    const L = withLat.map((b) => b.lat);
    const lo = Math.min(...L), hi = Math.max(...L);
    pan = { lat: [lo, hi], nLat: rows.filter((r) => r.lat !== null).length, nRows: rows.length,
      est: PAN_DISTS.map((d) => ({ d, lo: deg(Math.atan(lo / d)), hi: deg(Math.atan(hi / d)) })) };
  }
  if (dist) {
    const yes = shown.filter((b) => b.yaw !== null && b.corr !== null), all = shown.filter((b) => b.yaw !== null).length;
    if (all && !yes.length) warnings.push('背景の動きが取れなかったので、カメラまでの距離で直せませんでした（直す前の値です）');
    else if (yes.length < all) warnings.push('背景の動きが取れなかった区間は、カメラまでの距離で直していません（その区間は直す前の値です）');
    // 直す量が大きいときは、距離の入れ間違いや、選手と一緒に動くカメラで入れた可能性がある（合成データで確かめたのは 12 m 以上）
    const big = yes.filter((b) => Math.abs(b.corr) > CORR_WARN || Math.abs(b.lat) / dist > LAT_RATIO_WARN);
    if (big.length) {
      const mx = Math.max(...yes.map((b) => Math.abs(b.corr)));
      warnings.push(`カメラまでの距離で直した量が大きい区間があります（最大 約 ${Math.round(mx)}°）。距離が短すぎないか、`
        + '選手と一緒に横へ動くカメラ（このずれはない）ではないかを確かめてください。各行に直す前の値も出しています');
    }
  }
  const backFrac = counts.ski ? counts.back / counts.ski : 0;
  if (Number.isFinite(passTime)) {
    reasons.push(passAuto
      ? `肩・腰の向きが途中（約 ${passTime.toFixed(1)} 秒）で正面から背中に変わる、カメラの横を通り過ぎる動画のようです（自動の見積もり）。カメラが斜面の真下にないので出しません`
      : '通過の時刻が入っている動画（カメラの横を通り過ぎる動画）です。カメラが斜面の真下にないので出しません');
  } else if (views && views.kind === 'passby' && passOff) {
    // 使う人が自動の見積もりを「消す」で外したとき（止まったあと背中を向けた、など）は、出して注意だけにする
    // （背中のコマが多すぎるときは、この下の理由で出さない）
    if (backFrac <= MAX_BACK) warnings.push('肩・腰の向きは、カメラの横を通り過ぎる動画を示していますが、自動の見積もりを「消す」で外しているので出しています。'
      + '背中から撮った部分は除きました。本当に通り過ぎる動画なら、この値は使えません');
  } else if (views && views.kind === 'passby') {
    reasons.push('肩・腰の向きは、カメラの横を通り過ぎる動画を示しています（通過の時刻の自動の見積もりは使っていません）。カメラが斜面の真下にない可能性が高いので出しません');
  } else if (views && views.kind === 'mixed') {
    reasons.push('正面から撮った部分と背中から撮った部分が入れ替わる動画です。カメラが斜面の真下にない可能性が高いので出しません');
  }
  // 通り過ぎる動画として出さない（または注意を出した）ときは、背中の割合の注意は重ねない
  const passLike = reasons.length > 0 || warnings.length > 0;
  if (views && views.kind === 'front' && views.tailBackS >= TAIL_BACK_S && !passLike) {
    // 通過の直後で切った動画は、背中の部分が短くて区間にならず「ずっと正面」になる
    warnings.push(`最後の約 ${views.tailBackS.toFixed(1)} 秒に、背中から撮ったらしい部分があります。カメラの横を通り過ぎる動画なら、この値は使えません（通過の時刻を入れると出さなくなります）`);
  } else if (views && views.kind === 'front' && views.hiddenBack && !passLike) {
    // 背中の手がかりのあとに左右の取り違えが続き、背中の部分が正面の区間に飲み込まれたとき（passby.js の hiddenBack。その部分は計算から除いてある）
    warnings.push(`約 ${views.hiddenBack.t0.toFixed(1)} 秒から後に、背中から撮ったらしい部分があります（その部分は除きました）。カメラの横を通り過ぎる動画なら、この値は使えません（通過の時刻を入れると出さなくなります）`);
  }
  if (views && views.kind === 'none' && backFrac > MAX_BACK) {
    // 区間がないとき views.view はすべて 0（不明）で、背中として数えられてしまうので、理由を分ける
    reasons.push('肩・腰の向きの手がかりが少なく、正面から撮ったコマかどうか決められません（正面から撮った部分でだけ出します）');
  } else if (backFrac > MAX_BACK) {
    reasons.push(`選手が背中を向けているコマが多い動画です（板と骨格が取れたコマの ${Math.round(backFrac * 100)} %。正面から撮った動画でだけ出します）`);
  } else if (backFrac > WARN_BACK && !passLike) {
    warnings.push(`背中から撮った部分（板と骨格が取れたコマの ${Math.round(backFrac * 100)} %）は除いて、正面から撮った部分だけで計算しました。カメラの横を通り過ぎる動画なら、この値は使えません（通過の時刻を入れると出さなくなります）`);
  }
  if (counts.cand && counts.conflict / counts.cand > MAX_CONFLICT) {
    reasons.push(`左右の板の向きが食い違うコマが多く（${Math.round(counts.conflict / counts.cand * 100)} %）、板の線が信用できません`);
  }
  if (counts.used && counts.clamp / counts.used > MAX_CLAMP) {
    reasons.push('板の横幅が板の長さの見積もりを超えるコマが多い（種目の選び間違い・体格の違いなど）ため出しません');
  }
  if (!shown.some((b) => b.yaw !== null)) {
    reasons.push(`板が取れたコマが足りません（区間ごと・左右のターンそれぞれに ${MIN_PER_DIR} コマ以上必要）`);
  }
  const halves = shown.map((b) => b.half).filter((x) => x !== null);
  const offAxis = halves.length ? median(halves) : null;
  // ほかの理由で出さないとき（背中向き・板の線が信用できないなど）は、左右の差もカメラの向きの手がかりにしない
  const offAxisLevel = reasons.length || offAxis === null ? 0 : (offAxis > OFFAXIS_STOP ? 2 : (offAxis > OFFAXIS_WARN ? 1 : 0));
  if (offAxis !== null && offAxis > OFFAXIS_STOP) {
    reasons.push(`右ターンと左ターンで板の向きが約 ${Math.round(2 * offAxis)}° 違います。カメラが斜面の真下から大きく外れているため出しません`);
  } else if (offAxis !== null && offAxis > OFFAXIS_WARN) {
    warnings.push(`右ターンと左ターンで板の向きが約 ${Math.round(2 * offAxis)}° 違います。カメラが斜面の真下から外れている可能性があるので、左右の平均だけを見てください`);
  }
  return { show: reasons.length === 0, reasons, warnings, bins, offAxis, offAxisLevel, counts, backFrac, rows,
    bySeg: !!(views && views.view), pan, camDist: dist };
}

const fmt = (x) => { const d = Math.round(x); return `${d < 0 ? '−' : ''}${Math.abs(d)}°`; };
const fmtM = (x) => `${x < 0 ? '−' : ''}${Math.abs(x).toFixed(1)}`;
const fmtS = (x) => { const d = Math.round(x); return `${d < 0 ? '−' : (d > 0 ? '＋' : '')}${Math.abs(d)}°`; };
/** 板の向きの言い方：+ は谷よりターンの内側、− は外側（ターン前半で、板がまだ谷を向く前） */
const side = (x) => (Math.round(x) === 0 ? '谷向き' : (x > 0 ? '谷より内側' : '谷より外側'));

/** その場からカメラの向きを変えて撮ったときのずれの注意書き（この動画の板の横の振れから見積もる） */
function panNote(gk) {
  const head = 'その場（斜面の下など）からカメラの向きを変えて選手を追った動画では、ターンの頂点付近でカメラから板へ向かう線が'
    + '谷から外側へ傾くので、値が小さめ（−側）に出ます。お手本にはこのずれがないので、「差」も同じだけ −側にずれます。';
  // 目安だけが強く受け取られないよう、動かないカメラで遠くから近づく合成データでの大きさも添える
  const stat = '本当に動かないカメラで選手が遠くから近づく合成データでは、値を出せたターンの多くが遠いため、ずれは −1〜−2° ほどでした（6 ターン・24 本）。';
  const p = gk.pan;
  if (!p) {
    return head + 'この動画では背景の動きから板の横の振れが測れなかったので、ずれの目安も出せません'
      + '（合成データの GS で、カメラが選手から一定の 25 m を保つと約 −4〜−6°、12 m だと約 −10〜−15°）。' + stat;
  }
  // 振れは外側が −。小さい方から大きい方の順に、大きさで書く
  const a = fmtM(-p.lat[1]), b = fmtM(-p.lat[0]);
  const lat = a === b ? `約 ${a} m` : `約 ${a}〜${b} m`;
  const rng = (e) => (fmt(e.lo) === fmt(e.hi) ? `約 ${fmt(e.lo)}` : `約 ${fmt(e.hi).replace('°', '')}〜${fmt(e.lo)}`);
  let t = head + `この動画の背景の動きから測った、板のターンの外側への振れ（区間の平均で ${lat}。振れが測れたコマ ${p.nLat}／${p.nRows}）から見積もると、`
    + 'ずれは、カメラが選手から一定の距離を保つとして、距離が ' + p.est.map((e) => `${e.d} m なら${rng(e)}`).join('、') + 'です。' + stat;
  t += gk.camDist
    ? `距離 ${gk.camDist} m として、このずれを足し戻しました。合成データでは、距離を半分に見誤ると直しすぎて誤差が 5〜7°、1.5 倍に見誤ったときは 0.6〜1.4° でした。`
      + 'その場から撮ると、選手が近づくにつれて距離が変わります。値を出したターンのあたりまでのおおよその距離を入れてください。'
    : 'カメラまでの距離は動画からは分からないので、自動では直していません（この下の「カメラまでの距離」の欄に入れると直せます）。'
      + '選手と一緒に横へ動くカメラや、ずっと遠くから撮ったカメラでは、このずれはほとんどありません。';
  return t;
}

/**
 * 画面に出す文（HTML ではなく素の文字列）。
 *   gk     : 選手の gaikoGuide
 *   model  : お手本の gaikoGuide（選手と同じコマ・同じ位相・同じ計算）か null
 *   dirName(sgn) は '左ターン' などを返す関数（main.js と同じ）
 *   pageOffAxis：まとめが（外傾・体の傾きの左右差から）「横から撮っている可能性」の注意を出しているか。
 *     板の向きの左右差が小さくても、そのときは同じ注意をここにも出す（2 つの欄で言うことを食い違わせない）
 * 戻り値：{ lines, notes, warnings, back }（show が false のとき lines は空で、notes は出さない理由）
 */
export function gaikoText(gk, model, dirName, { pageOffAxis = false } = {}) {
  const back = gk.counts && gk.counts.ski
    ? `背中から撮った（または向きが分からない）として除いたコマ：板と骨格が取れたコマ ${gk.counts.ski} のうち ${gk.counts.back}（${Math.round(gk.backFrac * 100)} %。${gk.bySeg ? '肩・腰の向きを、切り替わりの少ない区間に分けて決めた。切り替わりの近くも除く' : `前後 ${FACING_WIN} 秒の肩・腰の向きの多数決`}）`
    : '';
  if (!gk.show) return { lines: [], notes: gk.reasons.slice(), warnings: gk.warnings.slice(), back };
  const warnings = gk.warnings.slice();
  if (pageOffAxis && !gk.offAxisLevel) {
    warnings.push(`上の注意（左右のターンで外傾などが大きく違う。カメラが横から撮っている可能性）が出ています。板の向きの左右の差は約 ${Math.round(2 * (gk.offAxis || 0))}° で、`
      + `この欄の注意の基準（${2 * OFFAXIS_WARN}°）以下ですが、左右の滑りの違いかカメラの向きかは分けられません。`
      + '左右それぞれの値（［ ］の中）は比べず、左右の平均だけを見てください');
  }
  const lines = [];
  gk.bins.forEach((b, k) => {
    if (!b.show || b.yaw === null) return;
    const m = model && model.bins[k] && model.bins[k].yaw !== null ? model.bins[k].yaw : null;
    const fix = !gk.camDist ? ''
      : (b.corr !== null ? `。距離 ${gk.camDist} m として ${fmtS(b.corr)} 直した値、直す前 ${fmt(b.raw.yaw)}` : '。背景の動きが取れず、直していません');
    lines.push(`${b.name}（位相 ${b.lo.toFixed(1)}〜${b.hi.toFixed(1)}）：選手 約 ${fmt(b.yaw)}（${side(b.yaw)}${fix}）`
      + (m !== null ? `／お手本 ${fmt(m)}（差 ${fmtS(Math.round(b.yaw) - Math.round(m))}）` : '')
      + `　［${dirName(1)} ${fmt(b.yawP)}・${dirName(-1)} ${fmt(b.yawM)}、${b.nP}+${b.nM} コマ］`);
  });
  const notes = [
    '板の向き：板の先が谷（カメラの方向）からターンの内側へ何度向いているか。＋は内側、−は外側（ターン前半で、板がまだ谷を向く前）。'
      + 'お手本の板も同じ画面に写して、選手と同じコマ・同じ計算で出しています。'
      + '「差」は 選手 − お手本（どちらも丸めた値どうし）で、＋は選手の板のほうが内側を向いていることです。'
      + '合成データで同じ動きを比べると、差は雑音なしで平均 −0.3°（−0.8〜＋0.1°、20 本・56 区間）、'
      + '骨格・板に雑音を足すと −2.4〜＋1.9°（17 本・39 区間）だったので、2° 前後の差は違いとみなさないでください。',
    '斜面の真下から撮った動画のための値です。種目（SL／GS）の選び方と、選手の体格・板の長さの違いで、数度変わります。',
    panNote(gk),
    // 実際の動画での確かめ：1 本の動画の正面から撮った部分で、人が板の線を引いたコマ 21 枚。板の検出だけの差で、K（板の長さ）の正しさは含まない
    '実際の動画（1 本の動画の、正面から撮った部分・人が板の線を引いた 21 コマ）では、人の線から同じ計算で出した値との差が、1 コマずつで中央値 2〜3°、大きいコマで 9〜15° でした。'
      + 'これは板の検出の差だけで、体の大きさから見積もる板の長さが合っているかは、実際の動画ではまだ確かめていません。区間の平均で比べられるほどのコマ数もまだありません。'
      + 'カメラまでの距離で直す方法も、合成データで確かめただけです。',
  ];
  return { lines, notes, warnings, back };
}
