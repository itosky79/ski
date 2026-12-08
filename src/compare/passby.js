/**
 * compare/passby.js — 動画のどこが「正面から」、どこが「背中から」撮れているかを、区間ごとにまとめて決める
 * （画面にもネットにも触れない計算だけ）
 *
 * ■ なぜ要るか
 *   1 コマずつの MediaPipe の左右（人の左肩が画面の右にあるか）は、正面の部分でも 0.5 秒ほど裏返ることがあり、
 *   「背中向きのコマの割合」は、数え方（分母）や解析のたびの小さな違いで動く。
 *   割合で決めると、カメラの横を通り過ぎる動画（前半は正面、後半は背中）を見落としたり、
 *   逆に正面の部分まで背中とみなしたりする。
 *   そこで、向きは「切り替わりの少ない区間」に分けて決める（2 つの状態の最短経路＝Viterbi）。
 *   1 回の切り替えには、反対向きのコマが続けて SWITCH_S 秒ぶん以上要る（短い裏返りは無視される）。
 *
 * ■ 1 コマの手がかり
 *   d = (左肩の x − 右肩の x) + (左腰の x − 右腰の x)（人の左右。見えている組だけ）を、胴の長さで割る。
 *   + なら正面、− なら背中。|d| が胴の長さ × AMBIG より小さい（真横に近い）コマと、骨格のないコマは手がかりなし。
 *   足が切れていても肩・腰が見えていれば使う（通過の前後は足が画面の外に出やすいため）。
 *
 * ■ 結果
 *   kind：'front'（正面だけ）／'back'（背中だけ）／'passby'（正面 → 背中に 1 回だけ変わる＝カメラの横を通り過ぎた）／
 *         'mixed'（背中 → 正面、または 2 回以上変わる）／'none'（手がかりが少なすぎる）
 *   passTime：'passby' のときの通過の時刻の見積もり [s]（最後の正面のコマと最初の背中のコマのまん中）。
 *   gap：その 2 つのコマの間の半分 [s]（見積もりの幅。足が切れている間などは広くなる）
 *   viewAt(i)：コマ i の向き（+1 正面、−1 背中、0 不明＝切り替わりの近く）
 *
 * ■ 限り
 *   手元の動画 7 本（7 本すべてで正面 → 背中の通過あり）と、それを切ったり逆にしたりした合成の例で決めた数値。
 *   選手がずっと横向き・小さく写る動画、MediaPipe が長く（背中の区間として数える MIN_BACK_S 秒以上）左右を取り違える動画では誤る。
 */

export const PASSBY = {
  VIS_MIN: 0.5,       // 肩・腰の見えている度合いの下限
  AMBIG: 0.25,        // |d| ÷ 胴の長さ がこれより小さいコマは手がかりなし（真横に近い）
  SWITCH_S: 0.8,      // 向きを 1 回切り替えるのに要る、反対向きのコマの正味の長さ [s]
  MIN_EV_S: 1.0,      // 区間として数えるのに要る、手がかりのあるコマの長さ [s]（これより短い区間は不明）
  MARGIN: 0.5,        // 切り替わりの前後これだけ [s] は向き不明（0）
  MIN_BACK_S: 2.0,    // 背中の区間として数えるのに要る、手がかりのあるコマの長さ [s]（端で 1 秒ほど左右を取り違えただけで
                      // 「通り過ぎた」としないため。これより短い背中の区間は不明）
};

/** 1 コマの手がかり：+1 正面、−1 背中、0 なし。kp は { 関節: [x, y, 見えている度合い] } */
export function facingEvidence(kp, P = PASSBY) {
  if (!kp) return 0;
  const ok = (k) => kp[k] && kp[k][2] >= P.VIS_MIN;
  let d = 0, n = 0;
  if (ok('lsh') && ok('rsh')) { d += kp.lsh[0] - kp.rsh[0]; n++; }
  if (ok('lhip') && ok('rhip')) { d += kp.lhip[0] - kp.rhip[0]; n++; }
  if (!n || !kp.lsh || !kp.rsh || !kp.lhip || !kp.rhip) return 0;
  const torso = Math.hypot((kp.lsh[0] + kp.rsh[0] - kp.lhip[0] - kp.rhip[0]) / 2,
    (kp.lsh[1] + kp.rsh[1] - kp.lhip[1] - kp.rhip[1]) / 2);
  if (!(torso > 1)) return 0;
  const r = d / n / torso;
  if (Math.abs(r) < P.AMBIG) return 0;
  return r > 0 ? 1 : -1;
}

/**
 * 向きの区間分け。frames：[{ t, kp }]（ページの frames と同じ）。
 * 戻り値：{ kind, passTime, gap, segments: [{ view, i0, i1, t0, t1, nF, nB }], view: [+1|-1|0], ev: [+1|-1|0], tailBackS }
 *   tailBackS：最後の区間より後ろの、短くて区間にしなかった背中の部分の、手がかりのある長さ [s]（なければ 0）
 */
export function viewSegments(frames, P = PASSBY) {
  const n = frames.length;
  const T = frames.map((f, i) => (Number.isFinite(f.t) ? f.t : i / 30));
  const ev = frames.map((f) => facingEvidence(f.kp, P));
  const empty = { kind: 'none', passTime: null, gap: null, segments: [], view: new Array(n).fill(0), ev, tailBackS: 0 };
  if (n < 2) return empty;
  // 1 コマの重み＝そのコマが受け持つ時間（取る間隔を変えても同じ秒数で効くように）
  const w = T.map((t, i) => Math.max(0, ((T[Math.min(n - 1, i + 1)] - T[Math.max(0, i - 1)]) / 2)));
  // Viterbi：状態 0 = 正面、1 = 背中。反対向きの手がかりは w 秒の損、切り替えは SWITCH_S 秒の損
  const cost = [0, 0];
  const from = [new Int8Array(n), new Int8Array(n)];
  for (let i = 0; i < n; i++) {
    const c0 = ev[i] < 0 ? w[i] : 0, c1 = ev[i] > 0 ? w[i] : 0;
    if (i === 0) { cost[0] = c0; cost[1] = c1; continue; }
    const s0 = cost[1] + P.SWITCH_S < cost[0] ? 1 : 0;
    const s1 = cost[0] + P.SWITCH_S < cost[1] ? 0 : 1;
    const n0 = (s0 ? cost[1] + P.SWITCH_S : cost[0]) + c0;
    const n1 = (s1 ? cost[1] : cost[0] + P.SWITCH_S) + c1;
    from[0][i] = s0; from[1][i] = s1;
    cost[0] = n0; cost[1] = n1;
  }
  const st = new Int8Array(n);
  st[n - 1] = cost[1] < cost[0] ? 1 : 0;
  for (let i = n - 1; i > 0; i--) st[i - 1] = from[st[i]][i];

  // 区間にまとめる。手がかりのあるコマが MIN_EV_S 秒に足りない区間は「不明」として、となりに含めない
  let segs = [];
  for (let i = 0; i < n; i++) {
    const v = st[i] ? -1 : 1;
    const last = segs[segs.length - 1];
    if (last && last.view === v) last.i1 = i; else segs.push({ view: v, i0: i, i1: i });
  }
  for (const s of segs) {
    s.t0 = T[s.i0]; s.t1 = T[s.i1];
    s.nF = 0; s.nB = 0; s.evS = 0;
    for (let i = s.i0; i <= s.i1; i++) { if (ev[i] > 0) s.nF++; if (ev[i] < 0) s.nB++; if (ev[i]) s.evS += w[i]; }
  }
  const allSegs = segs;
  segs = segs.filter((s) => s.evS >= (s.view < 0 ? Math.max(P.MIN_EV_S, P.MIN_BACK_S) : P.MIN_EV_S));
  // 短い区間を外したあと、同じ向きがとなり合えばつなぐ
  const merged = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && last.view === s.view) {
      last.i1 = s.i1; last.t1 = s.t1; last.nF += s.nF; last.nB += s.nB; last.evS += s.evS;
    } else merged.push({ ...s });
  }
  if (!merged.length) return empty;
  // 最後の区間より後ろで、短いので外した背中の区間（通過の直後で切った動画など）の、手がかりのある長さ [s]
  const lastI = merged[merged.length - 1].i1;
  const tailBackS = allSegs.filter((s) => s.view < 0 && s.i0 > lastI).reduce((a, s) => a + s.evS, 0);

  // コマごとの向き：区間の中はその向き、区間の外（不明な区間・切り替わりのあいだ）と切り替わりの前後 MARGIN 秒は 0
  const view = new Array(n).fill(0);
  for (const s of merged) for (let i = s.i0; i <= s.i1; i++) view[i] = s.view;
  // 区間の端は、手がかりのある最後（最初）のコマまで縮める（足が切れて手がかりのない所を、どちらかに決めつけない）
  const bounds = [];
  for (let k = 0; k + 1 < merged.length; k++) {
    const a = merged[k], b = merged[k + 1];
    let ia = a.i1; while (ia > a.i0 && ev[ia] !== a.view) ia--;
    let ib = b.i0; while (ib < b.i1 && ev[ib] !== b.view) ib++;
    bounds.push({ ta: T[ia], tb: T[ib], from: a.view, to: b.view });
  }
  for (const bd of bounds) {
    for (let i = 0; i < n; i++) if (T[i] > bd.ta - P.MARGIN && T[i] < bd.tb + P.MARGIN) view[i] = 0;
  }

  let kind, passTime = null, gap = null;
  if (merged.length === 1) kind = merged[0].view > 0 ? 'front' : 'back';
  else if (merged.length === 2 && merged[0].view > 0) {
    kind = 'passby';
    passTime = (bounds[0].ta + bounds[0].tb) / 2;
    gap = (bounds[0].tb - bounds[0].ta) / 2;
  } else kind = 'mixed';
  return { kind, passTime, gap, segments: merged, bounds, view, ev, tailBackS };
}

/** 背中の区間の割合（手がかりのある時間のうち、背中の区間に入る時間）。区間で数えるので、1 コマずつの裏返りに左右されにくい */
export function backShare(vs) {
  let f = 0, b = 0;
  for (const s of vs.segments) { if (s.view > 0) f += s.evS; else b += s.evS; }
  return f + b > 0 ? b / (f + b) : 0;
}
