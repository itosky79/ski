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
 *   通過のすぐ後（1 秒ほど）で切った動画は、背中の手がかりが短く、正面だけの動画と見分けられない
 *   （手元の 7 本を通過の 1 秒後で切ると、7 本とも注意なしの 'front'。1.5〜3.5 秒後なら tailBackS か hiddenBack で気づけた）。
 *   通過の直前から始まる動画は 'back' になる。冒頭の正面の部分は hiddenFront で不明にするが、正面の手がかりがほとんどないと見落とす。
 *   通り過ぎずに、止まってカメラに背を向けただけの動画も 'passby' になる（見分けていない）。
 *   'none' のときは、どのターンも左右を決めない（動画全体の多数決で名前を付けると、通り過ぎる動画で半分を取り違えるため。わざとそうしている）。
 */

export const PASSBY = {
  VIS_MIN: 0.5,       // 肩・腰の見えている度合いの下限
  AMBIG: 0.25,        // |d| ÷ 胴の長さ がこれより小さいコマは手がかりなし（真横に近い）
  SWITCH_S: 0.8,      // 向きを 1 回切り替えるのに要る、反対向きのコマの正味の長さ [s]
  MIN_EV_S: 1.0,      // 区間として数えるのに要る、手がかりのあるコマの長さ [s]（これより短い区間は不明）
  MARGIN: 0.5,        // 切り替わりの前後これだけ [s] は向き不明（0）
  MIN_BACK_S: 2.0,    // 背中の区間として数えるのに要る、手がかりのあるコマの長さ [s]（端で 1 秒ほど左右を取り違えただけで
                      // 「通り過ぎた」としないため。これより短い背中の区間は不明）
  HIDDEN_BACK_S: 0.8, // 最後の正面の区間の中に、背中の手がかりが正味これだけ [s] 続く所があれば「背中かもしれない部分」とする
  HIDDEN_TAIL_S: 2.0, // その続きの終わりが、動画の終わりからこれだけ [s] 以内なら、後ろの正面の手がかりの量によらず使う
  HEAD_FRONT_S: 0.1,  // 最初の区間が背中のとき、頭の近くに正面の手がかりの正味（正面 − 背中）がこれだけ [s] ある続きがあれば「正面かもしれない部分」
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
 * 戻り値：{ kind, passTime, gap, segments: [{ view, i0, i1, t0, t1, nF, nB }], bounds, gaps, view: [+1|-1|0], ev: [+1|-1|0],
 *           tailBackS, hiddenBack, hiddenFront }
 *   gaps：ターンを「通過をまたぐ」として不明にする境目 [{ ta, tb }]（bounds に、下の 3 つの境目を足したもの）
 *   tailBackS：最後の区間より後ろの、短くて区間にしなかった背中の部分の、手がかりのある長さ [s]（なければ 0）。
 *     SWITCH_S 秒以上なら、その最初の背中の手がかりの MARGIN 秒前から後ろを向き不明にする
 *   hiddenBack：最後の区間が正面のとき、その中で背中の手がかりが正味 HIDDEN_BACK_S 秒以上続く所 { s, t0, t1 }（なければ null）。
 *     通過のすぐ後で切った動画では、背中の手がかりのあとに左右の取り違え（正面に見える手がかり）が続くと、
 *     背中の部分が正面の区間に飲み込まれ、tailBackS も 0 になる。その見落としを拾うためのもの。
 *     そのあとに正面の手がかりが正味 SWITCH_S 秒以上あり、動画の終わりまで HIDDEN_TAIL_S 秒より離れていれば、途中の取り違えとして使わない。
 *     見つかったら、その始まりの MARGIN 秒前から区間の終わりまでを向き不明（view 0）にする（区間と kind は変えない）
 *   hiddenFront：最初の区間が背中のとき、その頭に正面の手がかりが正味 HEAD_FRONT_S 秒以上ある所 { s, t0, t1 }（なければ null）。hiddenBack と対になるもの。
 *     通過の直前（1〜2 秒前）から始まる動画では、冒頭の正面の部分が短くて区間にならず、背中の区間に飲み込まれる。
 *     頭の近く＝背中の手がかりが初めて正味 SWITCH_S 秒続く所まで（冒頭の短い取り違えは飛び越し、背中の区間の途中の取り違えは拾わない）。
 *     見つかったら、その続きの後の最初の背中の手がかり（t1）の MARGIN 秒後までを向き不明にする（区間と kind は変えない）
 */
export function viewSegments(frames, P = PASSBY) {
  const n = frames.length;
  const T = frames.map((f, i) => (Number.isFinite(f.t) ? f.t : i / 30));
  const ev = frames.map((f) => facingEvidence(f.kp, P));
  const empty = { kind: 'none', passTime: null, gap: null, segments: [], bounds: [], gaps: [], view: new Array(n).fill(0), ev, tailBackS: 0, hiddenBack: null, hiddenFront: null };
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

  // ターンを「通過をまたぐ」として不明にする境目（区間の切り替わりに、下の隠れた正面・背中と、末尾の短い背中の始まりを足す）
  const gaps = bounds.map((bd) => ({ ta: bd.ta, tb: bd.tb }));
  const lastSeg = merged[merged.length - 1], firstSeg = merged[0];

  // 最後の正面の区間の中の、背中の手がかりの正味（背中 − 正面、手がかりのある秒数）がいちばん大きくなる続き。
  // ただし、そのあとに正面の手がかりが正味 SWITCH_S 秒以上続き、しかも動画の終わりまで HIDDEN_TAIL_S 秒より離れているときは、
  // 途中の左右の取り違えとみなして使わない（正面だけの動画の途中の取り違えで、残りのターンを全部「不明」にしないため）
  let hiddenBack = null;
  if (lastSeg.view > 0) {
    let cur = 0, s0 = lastSeg.i0, best = 0, b0 = -1, b1 = -1;
    for (let i = lastSeg.i0; i <= lastSeg.i1; i++) {
      if (cur <= 0) { cur = 0; s0 = i; }
      cur += ev[i] < 0 ? w[i] : (ev[i] > 0 ? -w[i] : 0);
      if (cur > best) { best = cur; b0 = s0; b1 = i; }
    }
    let after = 0;
    for (let i = b1 + 1; i <= lastSeg.i1; i++) after += ev[i] > 0 ? w[i] : (ev[i] < 0 ? -w[i] : 0);
    const nearEnd = b1 >= 0 && T[n - 1] - T[b1] <= P.HIDDEN_TAIL_S;
    if (best >= P.HIDDEN_BACK_S && (after < P.SWITCH_S || nearEnd)) {
      while (b0 < b1 && ev[b0] >= 0) b0++;
      hiddenBack = { s: best, t0: T[b0], t1: T[b1] };
      for (let i = 0; i <= lastSeg.i1; i++) if (T[i] > T[b0] - P.MARGIN) view[i] = 0;
      gaps.push({ ta: T[b0], tb: T[b0] });
    }
  }
  // 末尾の短い背中の部分（tailBackS が SWITCH_S 秒以上）：その最初の背中の手がかりの MARGIN 秒前から後ろは不明。
  // 区間の切り替わりと同じく、そこをまたぐターンも不明にする
  if (lastSeg.view > 0 && !hiddenBack && tailBackS >= P.SWITCH_S) {
    let ib = lastI + 1; while (ib < n && ev[ib] >= 0) ib++;
    if (ib < n) {
      for (let i = 0; i < n; i++) if (T[i] > T[ib] - P.MARGIN) view[i] = 0;
      gaps.push({ ta: T[ib], tb: T[ib] });
    }
  }
  // 隠れた正面（動画の始まり側。hiddenBack と対になるもの）：最初の区間が背中のとき、その頭の近くで、
  // 正面の手がかりの正味（正面 − 背中、手がかりのある秒数）がいちばん大きくなる続きを探す（hiddenBack と同じ考え方）。
  // 探すのは、背中の手がかりが正味 SWITCH_S 秒続く所（頭から数えた正味がそれまでの最大から SWITCH_S 秒下がる所）まで
  // （冒頭の短い左右の取り違えは飛び越すが、背中の区間の途中の取り違えは拾わない）。
  // 正味が HEAD_FRONT_S 秒以上あれば、通過の直前から始まる動画かもしれない。その続きの後の最初の背中の手がかりまでと、
  // その MARGIN 秒後までを不明にする（正味で数えるので、冒頭の正面の中の短い取り違えで切り詰められない。
  // 区間と kind は変えない。本当に背中だけの動画でも、冒頭で左右を取り違えていれば、その部分は不明になる）
  let hiddenFront = null;
  if (firstSeg.view < 0) {
    let cum = 0, minC = 0, maxC = 0, fS = 0, b1 = -1;
    for (let i = 0; i <= firstSeg.i1; i++) {
      cum += ev[i] > 0 ? w[i] : (ev[i] < 0 ? -w[i] : 0);
      if (cum - minC > fS) { fS = cum - minC; b1 = i; }
      maxC = Math.max(maxC, cum);
      if (maxC - cum >= P.SWITCH_S) break;  // 背中の手がかりが正味 SWITCH_S 秒続いたら、そこから先は「頭」ではない
      minC = Math.min(minC, cum);
    }
    let ib = b1 + 1; while (ib <= firstSeg.i1 && ev[ib] >= 0) ib++;
    if (b1 < 0 || ib > firstSeg.i1) ib = -1;
    if (ib > 0 && fS >= P.HEAD_FRONT_S) {
      hiddenFront = { s: fS, t0: T[0], t1: T[ib] };
      for (let i = 0; i < n; i++) if (T[i] < T[ib] + P.MARGIN) view[i] = 0;
      gaps.push({ ta: T[ib], tb: T[ib] });
    }
  }

  let kind, passTime = null, gap = null;
  if (merged.length === 1) kind = merged[0].view > 0 ? 'front' : 'back';
  else if (merged.length === 2 && merged[0].view > 0) {
    kind = 'passby';
    passTime = (bounds[0].ta + bounds[0].tb) / 2;
    gap = (bounds[0].tb - bounds[0].ta) / 2;
  } else kind = 'mixed';
  return { kind, passTime, gap, segments: merged, bounds, gaps, view, ev, tailBackS, hiddenBack, hiddenFront };
}

/** 背中の区間の割合（手がかりのある時間のうち、背中の区間に入る時間）。区間で数えるので、1 コマずつの裏返りに左右されにくい */
export function backShare(vs) {
  let f = 0, b = 0;
  for (const s of vs.segments) { if (s.view > 0) f += s.evS; else b += s.evS; }
  return f + b > 0 ? b / (f + b) : 0;
}

/**
 * ターンごとの、人から見た向き（左ターン／右ターン）。
 * 画面の右へ傾くターン（segmentTurns の sign +1）は、正面から撮れば左ターン、背中から撮れば右ターン（画面の左右が逆になる）。
 * 通り過ぎる動画では前半と後半で逆になるので、動画全体ではなくターンごとに、そのターンのコマの向きで決める。
 *   T        : コマの時刻
 *   seg      : segmentTurns の戻り値（transitions・times・phase・sign）
 *   frameView: コマごとの向き（+1 正面、−1 背中、0 不明）。viewSegments の view など
 *   gaps     : 通過のあいだ [{ ta, tb }]（ta〜tb に重なるターンは「通過をまたぐ」として不明にする）
 * 戻り値：{ dir: コマごと（+1 左ターン、−1 右ターン、0 不明。位相のないコマも 0）, turns: [{ a, b, t0, t1, sign, view, dir, why }] }
 *   why：'' ／ 'straddle'（通過をまたぐ・正面と背中のコマが混ざる）／ 'unknown'（向きの分かるコマが半分に満たない）
 */
export function turnDirections(T, seg, frameView, gaps = []) {
  const n = T.length;
  const dir = new Array(n).fill(0);
  const turns = [];
  const tr = seg.transitions;
  for (let k = 1; k < tr.length; k++) {
    const a = tr[k - 1], b = tr[k];
    let cnt = 0, pos = 0, neg = 0;
    for (let i = a; i < b; i++) {
      if (!Number.isFinite(seg.phase[i])) continue;
      cnt++;
      if (frameView[i] > 0) pos++; else if (frameView[i] < 0) neg++;
    }
    if (!cnt) continue;
    const t0 = seg.times ? seg.times[k - 1] : T[a], t1 = seg.times ? seg.times[k] : T[b];
    const sign = seg.sign[a] >= 0 ? 1 : -1;
    let view = 0, why = '';
    if ((pos && neg) || gaps.some((g) => g.ta <= t1 && g.tb >= t0)) why = 'straddle';
    else if (pos + neg < 0.5 * cnt) why = 'unknown';
    else view = pos ? 1 : -1;
    const d = view ? sign * view : 0;
    for (let i = a; i < b; i++) if (Number.isFinite(seg.phase[i])) dir[i] = d;
    turns.push({ a, b, t0, t1, sign, view, dir: d, why });
  }
  return { dir, turns };
}

/** ターンの向きの名前（turnDirections の dir：+1 左ターン、−1 右ターン、0 不明） */
export const turnName = (d) => (d > 0 ? '左ターン' : (d < 0 ? '右ターン' : '左右不明のターン'));
/** 外脚（左ターンなら右脚） */
export const outerLeg = (d) => (d > 0 ? '右脚が外' : (d < 0 ? '左脚が外' : ''));

/**
 * 結果の欄に出す、向きの 1 行（板のモデルがなくても出す）。
 *   vs   : viewSegments の戻り値
 *   pass : { t, src }（src：'user' 入れた時刻／'auto' 自動の見積もり／null）
 *   turns: turnDirections の turns
 *   autoOff: 使う人が自動の見積もりを止めているか
 */
export function viewStatusText(vs, pass, turns, autoOff = false) {
  const nL = turns.filter((x) => x.dir > 0).length, nR = turns.filter((x) => x.dir < 0).length;
  const nU = turns.length - nL - nR;
  const cnt = `左ターン ${nL}・右ターン ${nR}${nU ? `・左右不明 ${nU}` : ''} 回`;
  const mirror = '背中から撮った部分は画面の左右が逆になるので、左ターン・右ターンはターンごとに決めています'
    + '（通過をまたぐターンや向きの分からないターンは「左右不明」）';
  let head;
  if (pass && pass.src === 'user') {
    head = `肩・腰の向き：通過の時刻 ${pass.t.toFixed(1)} 秒（入れた時刻）より後を背中から撮った部分とみなしています。${mirror}`;
  } else if (vs.kind === 'passby' && autoOff) {
    head = `肩・腰の向き：正面 → 背中（通り過ぎる動画のようです。約 ${vs.passTime.toFixed(1)} 秒）。自動の見積もりを使っていないので、`
      + '背中の区間のターンは「左右不明」にしています';
  } else if (vs.kind === 'passby') {
    head = `肩・腰の向き：正面 → 背中（カメラの横を通り過ぎる動画のようです。通過は約 ${vs.passTime.toFixed(1)} 秒、自動の見積もり）。${mirror}`;
  } else if (vs.kind === 'front') {
    head = '肩・腰の向き：ずっと正面';
  } else if (vs.kind === 'back') {
    head = '肩・腰の向き：ずっと背中（画面の左右が逆なので、左ターン・右ターンもそれに合わせています）';
  } else if (vs.kind === 'mixed') {
    head = `肩・腰の向き：正面と背中が入れ替わる動画です。${mirror}`;
  } else {
    head = '肩・腰の向き：手がかりが足りないため、左ターン・右ターンを決めていません（「左右不明」）';
  }
  // 末尾・冒頭の、区間にならなかった部分（入れた通過の時刻があるときは、そちらで決めているので出さない）
  const lastView = vs.segments.length ? vs.segments[vs.segments.length - 1].view : 0;
  if (!(pass && pass.src === 'user') && lastView > 0 && vs.kind !== 'passby') {
    const tail = vs.hiddenBack ? `約 ${vs.hiddenBack.t0.toFixed(1)} 秒から後` : (vs.tailBackS >= PASSBY.SWITCH_S ? `最後の約 ${vs.tailBackS.toFixed(1)} 秒` : '');
    if (tail) head += `。ただし${tail}に、背中から撮ったらしい部分があります（通過のすぐ後で切った動画かもしれません。その部分のターンは「左右不明」）`;
    else if (vs.kind === 'front') head += '（通過のすぐ後〔1 秒ほど〕で切った動画や、背中の部分のあとに左右の取り違えが長く〔2 秒ほど〕続く動画は、正面だけの動画と見分けられないことがあります）';
  }
  if (!(pass && pass.src === 'user')) {
    if (vs.hiddenFront) head += `。ただし約 ${vs.hiddenFront.t1.toFixed(1)} 秒までは正面から撮ったのかもしれないので、そこのターンは「左右不明」にしています`;
    else if (vs.kind === 'back') head += '（通過の直前から始まる動画では、冒頭の正面の部分を見落とし、左右を逆に呼ぶことがあります）';
  }
  return `${head}。${cnt}。`;
}
