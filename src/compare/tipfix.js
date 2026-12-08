/**
 * compare/tipfix.js — スキー板の「先端と後端の取り違え」を、学習し直さずに決まりで直す（とくに背中から撮ったコマ）
 *
 * ■ なぜ要るか
 *   板のモデル（skis.js）は、正面から撮ったコマで多く学習している。背中から撮ったコマでは、先端が選手の体や
 *   スプレーに隠れることが多く、「ブーツから下（手前）へ向かう短い線」を出して、先端と後端を逆にしやすい。
 *
 * ■ 使う手がかり（ページで分かるものだけ。座標はすべて動画の画素）
 *   1. 向きの事前知識（主役）：背中から撮ると、先端はふつう後端より画面の上にある（人のラベル：Ski2DPose の背中向きの板 180 本で 94%。手元の検証）。
 *      そこで「背中向きのコマで、先端が後端より 板の長さ × K_BACK 以上 下にある」板は入れ替える。
 *   2. 背景に対する足首の動き（任意・あると強い）：選手は板の先端の向きへ進む。カメラが選手を追って
 *      パンしても、背景のずれ（bgShift）を引けば、選手の本当の動きが分かる。
 *      - 背中向きで 1 が入れ替えようとしても、動きが今の向きをはっきり支持していれば入れ替えない（取り消し）
 *      - 背中向きで、動きが今の向きとはっきり逆なら入れ替える
 *      正面向きのコマでは何もしない（モデルが十分に正しく、決まりの方が誤りやすい）。
 *
 * ■ 使わないことにしたもの（数値は手元の検証。リポジトリには入れていない）
 *   - 足首・かかとの位置（ビンディングは板の中央より後ろ）：予測の誤りは「入れ替わり」ではなく
 *     「短い線」が多く、かえって悪くなった
 *   - 2 本の板の向きをそろえる：ほとんど発火せず、発火すると誤りが多い
 *   - 動き・事前知識なしの時間方向のならし：0.33 秒おきのデータでは、正しい板でも 19% のコマ間で
 *     画面上の向きが逆転する（短く写る板）。決まりの代わりにはしない
 *   - 1 コマごとの MediaPipe の肩の左右で向きを決めること：1 コマずつでは 0.5 秒ほどの裏返りがある。
 *     向きは、使う人が入れた通過の時刻か、肩・腰の向きを切り替わりの少ない区間に分けた結果（passby.js）で決める（main.js）。
 *     ※ 以前「正面の動画 5 本でも 28〜42% が背中」と書いたが、見直すとそのうち少なくとも 4 本は後半が本当に背中から撮った部分
 *       （カメラの横を通り過ぎる動画）だった。1 コマずつの裏返りは、それよりずっと少ない
 *
 * ■ 注意
 *   向き（view）が間違っていると、正面の正しい板を入れ替えてしまう（正面では先端が下に写るのが普通なので）。
 *   view には、確かなときだけ -1（背中）を渡す。通過の前後 PASS_MARGIN 秒は 0（不明）にする。
 *   背景のずれが取れたコマでは、動きによる「取り消し」がこの誤りを減らす（手元の検証の「向きを取り違えたとき」）。
 */

/** 決まりの数値（手元の検証で決めた） */
export const TIPFIX = {
  K_BACK: 0.30,         // 背中向き：先端が後端より「板の長さ × これ」以上 下なら入れ替え（Ski2DPose の学習側で決めた）
  PASS_MARGIN: 0.5,     // 通過時刻の前後これだけ [s] は向き不明（0）
  MOTION_COS: 0.7,      // 動きと板の線の向きの cos の絶対値がこれ以上のときだけ、動きを使う（手元の正面の動画 4 本で決めた）
  MOTION_MIN: 0.03,     // 動きの大きさの下限（体の大きさ＝肩の中点→足首の中点 の長さ に対する比、1 区間あたり）
  MOTION_MAX_DT: 0.25,  // 動きを測る 2 つのコマの間隔の上限 [s]
  GUARD_MIN_N: 10,      // 見張り：「背中」とされたコマのうち動きが取れたものがこれ以上あり、その上下の動きの中央値が
                        //   下向き（＝カメラへ近づいている＝正面の動き）なら、向きの取り違えとみなして背中の決まりを止める
  THUMB_W: 320,         // 背景のずれを測る白黒の縮小画像の幅 [px]
};

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const len = (v) => Math.hypot(v[0], v[1]);
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

/**
 * そのコマで選手がこちらを向いているか。+1 正面、-1 背中、0 不明
 *   facing   : 向き（+1 / -1 / 0 も可）。ページでは、通過の時刻を入れていないときは
 *              passby.js の区間の向き（コマごと。切り替わりの近くは 0）を渡す
 *   passTime : 選手がカメラの横を通過した時刻 [s]（通過しない動画は null）。通過の前は正面、後は背中
 */
export function viewAt(t, { facing = true, passTime = null, margin = TIPFIX.PASS_MARGIN } = {}) {
  if (passTime === null || passTime === undefined || !Number.isFinite(passTime)) {
    return typeof facing === 'number' ? Math.sign(facing) : (facing ? 1 : -1);
  }
  if (t < passTime - margin) return 1;
  if (t > passTime + margin) return -1;
  return 0;
}

/** 板の線の「下向きの度合い」：(先端の y − 後端の y) ÷ 長さ。+1 で真下、-1 で真上 */
export function tipDown(ski) {
  const d = sub(ski[0], ski[1]);
  const L = len(d);
  return L > 1e-6 ? d[1] / L : 0;
}

/**
 * 1 コマ分を直す。
 *   skis   : skis.js detectSkis の戻り値 { right: [先端, 後端], left: [先端, 後端], conf }（null なら null を返す）
 *   view   : +1 / -1 / 0（viewAt）
 *   motion : 背景に対する選手の動き [dx, dy]（体の大きさで割ったもの）か null（relMotion で作る）
 * 戻り値：{ right, left, conf, fixed: { right: 理由|null, left: 理由|null } }
 *   理由：'back'（背中の事前知識で入れ替え） / 'motion'（動きで入れ替え）、
 *         入れ替えなかったときは null（背中の事前知識を動きが取り消したときは fixed.vetoed に記録）
 */
export function fixSkisFrame(skis, view, motion = null, P = TIPFIX) {
  if (!skis || !skis.right || !skis.left) return skis;
  const out = { ...skis, fixed: { right: null, left: null }, vetoed: { right: false, left: false } };
  if (view !== -1) return out;                              // 正面・不明のコマは何もしない
  const mlen = motion ? len(motion) : 0;
  for (const side of ['right', 'left']) {
    const s = skis[side];
    const d = sub(s[0], s[1]);
    const L = len(d);
    if (L < 1e-6) continue;
    // 動き：板の線と向きが近いときだけ使う（線に直角な動きでは何も言えない）
    let c = null;
    if (mlen >= P.MOTION_MIN) {
      const cc = dot(d, motion) / (L * mlen);
      if (Math.abs(cc) >= P.MOTION_COS) c = cc;
    }
    const prior = d[1] / L > P.K_BACK;                      // 背中なのに先端がはっきり下
    let flip = false, why = null;
    if (prior) {
      if (c !== null && c > 0) out.vetoed[side] = true;     // 動きが今の向きを支持 → 取り消し
      else { flip = true; why = 'back'; }
    } else if (c !== null && c < 0) {
      flip = true; why = 'motion';                          // 動きが今の向きとはっきり逆
    }
    if (flip) { out[side] = [s[1], s[0]]; out.fixed[side] = why; }
  }
  return out;
}

/* ---------- 背景のずれ（カメラのパン・ズーム）を測る ---------- */

/**
 * 動画のいまのコマを、横 THUMB_W の白黒（Float32Array）にする。canvas は使い回し用（なければ作る）
 * 戻り値：{ g, w, h, sc }（sc = 縮小画像の画素 ÷ 動画の画素）
 */
export function grabThumb(video, canvas = null, P = TIPFIX) {
  const W = video.videoWidth, H = video.videoHeight;
  const w = P.THUMB_W, h = Math.max(8, Math.round(H * w / W));
  const cv = canvas || document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = 0.299 * px[4 * i] + 0.587 * px[4 * i + 1] + 0.114 * px[4 * i + 2];
  return { g, w, h, sc: w / W };
}

/** 2×2 の平均で半分の大きさに */
function half(g, w, h) {
  const w2 = w >> 1, h2 = h >> 1, o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const i = 2 * y * w + 2 * x;
    o[y * w2 + x] = (g[i] + g[i + 1] + g[i + w] + g[i + w + 1]) / 4;
  }
  return o;
}

/** a の (ax, ay) から size×size の四角と、b の (bx, by) からの四角の差の絶対値の和 */
function sad(a, b, w, ax, ay, bx, by, size, limit) {
  let s = 0;
  for (let y = 0; y < size; y++) {
    let ia = (ay + y) * w + ax, ib = (by + y) * w + bx;
    for (let x = 0; x < size; x++) s += Math.abs(a[ia++] - b[ib++]);
    if (s >= limit) return s;
  }
  return s;
}

/**
 * 前のコマ（prev）から今のコマ（cur）への背景のずれ。どちらも grabThumb の戻り値。
 * box：選手（と板・スプレー）の範囲 [x0, y0, x1, y1]（動画の画素）。この中の模様は使わない。
 * 手順：選手の外で模様のある 16×16 の四角を最大 30 個選ぶ → 半分の大きさで ±24 画素（縮小画像で ±48、横 1280 の動画で ±192）探す
 *       → 元の大きさで ±2 画素詰める → 四角ごとのずれから「平行移動＋拡大（ズーム）」を外れ値を除いて当てはめる
 * 戻り値：{ tx, ty, s, cx, cy, n, inl }（動画の画素。点 p は p + t + (s − 1)(p − c) へ動く）か null（雪ばかりで模様が足りない等）
 */
export function bgShift(prev, cur, box = null) {
  const { w, h, sc } = cur;
  const a = prev.g, b = cur.g;
  const PS = 16, STRIDE = 12, R1 = 24, NP = 30, TEX_MIN = 3;
  const bx = box ? box.map((v) => v * sc) : null;
  // 1. 模様のある四角を選ぶ（選手の範囲は除く）
  const M0 = 2;
  const cands = [];
  for (let y = M0; y + PS + M0 <= h; y += STRIDE) {
    for (let x = M0; x + PS + M0 <= w; x += STRIDE) {
      if (bx && x + PS > bx[0] && x < bx[2] && y + PS > bx[1] && y < bx[3]) continue;
      let t = 0;
      for (let yy = y; yy < y + PS; yy++) for (let xx = x; xx < x + PS; xx++) {
        const i = yy * w + xx;
        t += Math.abs(a[i] - a[i - 1]) + Math.abs(a[i] - a[i - w]);
      }
      if (t > TEX_MIN * PS * PS) cands.push([t, x, y]);
    }
  }
  cands.sort((p, q) => q[0] - p[0]);
  const pick = cands.slice(0, NP);
  if (pick.length < 5) return null;
  // 2. 半分の大きさで粗く、元の大きさで細かく
  const w2 = w >> 1, a2 = half(a, w, h), b2 = half(b, w, h);
  const pts = [];
  for (const [, x, y] of pick) {
    const x2 = x >> 1, y2 = y >> 1, ps2 = PS >> 1, h2 = h >> 1;
    let best = Infinity, bdx = 0, bdy = 0;
    for (let dy = -R1; dy <= R1; dy++) for (let dx = -R1; dx <= R1; dx++) {
      if (y2 + dy < 0 || x2 + dx < 0 || y2 + dy + ps2 > h2 || x2 + dx + ps2 > w2) continue;   // はみ出す所は探さない
      const s = sad(a2, b2, w2, x2, y2, x2 + dx, y2 + dy, ps2, best);
      if (s < best) { best = s; bdx = dx; bdy = dy; }
    }
    let best1 = Infinity, fdx = 2 * bdx, fdy = 2 * bdy;
    const cx0 = 2 * bdx, cy0 = 2 * bdy;
    for (let dy = cy0 - 2; dy <= cy0 + 2; dy++) for (let dx = cx0 - 2; dx <= cx0 + 2; dx++) {
      if (y + dy < 0 || x + dx < 0 || y + dy + PS > h || x + dx + PS > w) continue;
      const s = sad(a, b, w, x, y, x + dx, y + dy, PS, best1);
      if (s < best1) { best1 = s; fdx = dx; fdy = dy; }
    }
    pts.push([x + PS / 2, y + PS / 2, fdx, fdy]);
  }
  // 3. 平行移動＋拡大を当てはめる（中央値から始め、2 画素より外れた四角を除いて 3 回やり直す）
  const cx = w / 2, cy = h / 2;
  const medOf = (arr) => { const q = arr.slice().sort((u, v) => u - v); return q[q.length >> 1]; };
  let tx = medOf(pts.map((p) => p[2])), ty = medOf(pts.map((p) => p[3])), k = 0, inl = pts;
  for (let it = 0; it < 3; it++) {
    inl = pts.filter((p) => Math.hypot(p[2] - tx - k * (p[0] - cx), p[3] - ty - k * (p[1] - cy)) <= 2);
    if (inl.length < 5) return null;
    // 最小二乗：dx = tx + k·(x − cx), dy = ty + k·(y − cy)
    let n = 0, sx = 0, sy = 0, sdx = 0, sdy = 0, sxx = 0, sxdx = 0;
    for (const [x, y, dx, dy] of inl) {
      const u = x - cx, v = y - cy;
      n += 2; sx += u; sy += v; sdx += dx; sdy += dy; sxx += u * u + v * v; sxdx += u * dx + v * dy;
    }
    const m = n / 2;
    const det = sxx - (sx * sx + sy * sy) / m;
    k = det > 1e-6 ? (sxdx - (sx * sdx + sy * sdy) / m) / det : 0;
    if (Math.abs(k) > 0.3) k = 0;
    tx = (sdx - k * sx) / m; ty = (sdy - k * sy) / m;
  }
  inl = pts.filter((p) => Math.hypot(p[2] - tx - k * (p[0] - cx), p[3] - ty - k * (p[1] - cy)) <= 2);
  if (inl.length < Math.max(5, 0.4 * pts.length)) return null;
  return { tx: tx / sc, ty: ty / sc, s: 1 + k, cx: cx / sc, cy: cy / sc, n: pts.length, inl: inl.length };
}

/** bgShift の結果で、前のコマの点 p が今のコマのどこへ動いたか（背景と一緒に動いた場合） */
export function warpPoint(p, sh) {
  return [p[0] + sh.tx + (sh.s - 1) * (p[0] - sh.cx), p[1] + sh.ty + (sh.s - 1) * (p[1] - sh.cy)];
}

/** 選手の範囲（骨格の見えている点から。下は板とスプレーのぶん広く）[x0, y0, x1, y1] */
export function playerBox(kp) {
  if (!kp) return null;
  const pts = Object.values(kp).filter((p) => p && p[2] >= 0.3);
  if (pts.length < 6) return null;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const bh = Math.max(...ys) - Math.min(...ys), pad = 0.25 * bh;
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + 0.6 * bh];
}

/**
 * 背景のずれを、板を取るコマごとに測る道具。extractPoses の perFrame から、板を取るコマで呼ぶ：
 *   const probe = createMotionProbe();
 *   perFrame: (kp, i) => (i % SKI_EVERY ? undefined
 *       : Promise.all([detectSkis(ski, video, kp), probe(video, kp, i * STEP)]).then(([skis, bg]) => ({ skis, bg })))
 * 戻り値：{ t, prevT, shift }（shift は前に呼んだコマ → このコマ の bgShift。取れなければ null）
 */
export function createMotionProbe(P = TIPFIX) {
  let last = null;
  const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  return async (video, kp, t) => {
    const th = grabThumb(video, canvas, P);
    const box = playerBox(kp);
    let shift = null;
    if (last && t - last.t <= P.MOTION_MAX_DT + 1e-6) {
      const bb = box && last.box ? [Math.min(box[0], last.box[0]), Math.min(box[1], last.box[1]),
        Math.max(box[2], last.box[2]), Math.max(box[3], last.box[3])] : (box || last.box);
      shift = bgShift(last.th, th, bb);
    }
    const out = { t, prevT: last ? last.t : null, shift };
    last = { th, t, box };
    return out;
  };
}

/** 足首の中点と体の大きさ（肩の中点 → 足首の中点） */
function ankleInfo(kp) {
  if (!kp || !kp.lan || !kp.ran || !kp.lsh || !kp.rsh) return null;
  const am = mid(kp.lan, kp.ran);
  return { am, size: Math.max(1, len(sub(mid(kp.lsh, kp.rsh), am))) };
}

/**
 * 背景に対する選手の動き（体の大きさで割る）。前のコマ → 今のコマ。
 *   kpPrev, kpCur : 骨格（動画の画素）、shift : bgShift（前 → 今）
 */
export function relMotion(kpPrev, kpCur, shift) {
  if (!shift) return null;
  const a = ankleInfo(kpPrev), b = ankleInfo(kpCur);
  if (!a || !b) return null;
  const w = warpPoint(a.am, shift);
  return [(b.am[0] - w[0]) / b.size, (b.am[1] - w[1]) / b.size];
}

/**
 * 板を取ったコマの列をまとめて直す（動きは前後のコマとの平均＝中央の差分）。
 *   frames : [{ t, skis, kp, view, shift }]  shift は「前の要素 → この要素」の bgShift（なければ null）
 * 戻り値：fixSkisFrame の戻り値の列（skis が null のコマは null）。見張りが働いたコマには viewSuspect: true
 */
export function fixSkisSequence(frames, P = TIPFIX) {
  const n = frames.length;
  const back = frames.map((f, i) => (i > 0 && f.shift && f.t - frames[i - 1].t <= P.MOTION_MAX_DT + 1e-6
    ? relMotion(frames[i - 1].kp, f.kp, f.shift) : null));
  const mot = frames.map((f, i) => {
    const m0 = back[i], m1 = i + 1 < n ? back[i + 1] : null;
    return m0 && m1 ? [(m0[0] + m1[0]) / 2, (m0[1] + m1[1]) / 2] : (m0 || m1);
  });
  // 見張り：「背中」のコマで選手が画面の下へ（＝カメラの方へ）進んでいるなら、向きの取り違えを疑って何もしない。
  // 背中から撮ると選手は遠ざかるので、背景に対して画面の上へ動く（手元の通過する動画 2 本の通過後：上向きが 90〜93%）
  const vy = frames.map((f, i) => (f.view === -1 && mot[i] ? mot[i][1] : null)).filter((x) => x !== null).sort((a, b) => a - b);
  const suspect = vy.length >= P.GUARD_MIN_N && vy[vy.length >> 1] > 0;
  return frames.map((f, i) => {
    if (!f.skis) return null;
    const o = fixSkisFrame(f.skis, suspect && f.view === -1 ? 0 : f.view, mot[i], P);
    if (suspect && f.view === -1) o.viewSuspect = true;
    return o;
  });
}
