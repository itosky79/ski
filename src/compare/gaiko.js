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
 *   ※ 斜面の真下に<b>固定した</b>カメラが選手を追ってパンする撮り方では、左右で打ち消し合わない負のずれが出る
 *     （合成データの GS で、カメラまで 25 m で約 −4〜−6°、12 m で約 −10〜−15°）。左右の差では見つけられず、
 *     カメラまでの距離も動画からは分からない（ズームの量が分からない）ので、自動では止めない。注意書きだけ出す。
 *
 * ■ 出さないとき（show が false、reasons に理由）
 *   1. 板の線がない／板が取れたコマが少ない（各区間・各ターンの向きで MIN_PER_DIR コマ未満）
 *   0. 通過の時刻が入っている（カメラの横を通り過ぎる動画で、カメラが斜面の真下にないため）
 *   2. 選手がカメラに背中を向けている（板と骨格が取れたコマのうち背中向きが 50 % を超える。30〜50 % は注意つき。
 *      背中向きのコマはいつでも計算から除く。割合は、位相が付かなかったコマも分母に入れて数える）
 *      ※ 正面向きは肩・腰の左右の画面の順で決めるので、MediaPipe が左右を取り違えると背中向きと判定する（出さない側に倒れる）
 *   3. 左右の板の向きが食い違うコマが 30 % を超える（板の線が信用できない）
 *   4. Δx が板の長さを超えるコマが 10 % を超える（体の大きさ → 板の長さの換算が合っていない：種目の選び間違いなど）
 *   5. 右ターンと左ターンで θ が 2 × 20° 以上違う（カメラが斜面の真下から大きく外れている）
 *   10〜20° 違うときは warnings に注意を入れて、左右の平均だけを出す。
 */

/** 板の長さ ÷ 体の大きさ（bodySize）。合成データ（基準のカメラ・雑音なし）の中央値 */
export const K_SKI = { SL: 0.943, GS: 1.096 };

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
const MAX_CONFLICT = 0.3;              // 左右の板の向きが食い違うコマの割合の上限
const MAX_CLAMP = 0.1;                 // Δx が板の長さを超えるコマの割合の上限
const OFFAXIS_WARN = 10, OFFAXIS_STOP = 20;   // 右ターンと左ターンの差の半分 [deg]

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
 * 1 コマずつの板の向き。
 * frames: ページの frames（[{ t, kp, extra }]。板の線は skisOf で読む）
 * track : buildTrack の戻り値（P＝ならした関節、valid）
 * seg   : segmentTurns の戻り値（phase、sign）
 * sizes : rollingSize の戻り値
 * only  : 使うコマの番号の Set（お手本を選手と同じコマで計算するとき）。なければ全部
 * 戻り値：{ rows: [{ i, t, ph, sgn, yaw, ratio }], counts }
 *   counts.ski：板と骨格が取れたコマ（背中向きの割合の分母）、counts.back：そのうち背中向き、
 *   counts.cand：正面で位相も付いたコマ（左右の食い違いの割合の分母）
 */
export function skiYawSeries({ frames, track, seg, sizes, disc, only = null }) {
  const K = K_SKI[disc] ?? K_SKI.GS;
  const T = frames.map((f, i) => (f && Number.isFinite(f.t) ? f.t : i / 30));
  const facingAt = facingSeries(track, T);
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
 * 戻り値：{ show, reasons: [文], warnings: [文], bins: [...], offAxis, counts, backFrac, rows }
 *   bins[k] = { lo, hi, name, show, nP, nM, yawP, yawM, yaw, half }
 *     yawP / yawM：画面の右へ傾くターン（sign +1）／左へ傾くターンの平均
 *     yaw        ：その 2 つを同じ重みで平均（カメラの横ずれを打ち消す）。片方が足りなければ null
 *     half       ：|yawP − yawM| ÷ 2（カメラの横ずれ＋左右の滑りの違い）
 */
export function gaikoGuide({ frames, track, seg, sizes, disc, only = null, passTime = null }) {
  const reasons = [], warnings = [];
  if (!frames || !frames.some((f) => skisOf(f))) {
    return { show: false, reasons: ['板の線がありません（板のモデルを読み込んでから解析してください）'], warnings, bins: [], counts: null, backFrac: 0, rows: [] };
  }
  const { rows, counts } = skiYawSeries({ frames, track, seg, sizes, disc, only });
  const bins = GAIKO_BINS.map((b) => {
    const R = rows.filter((r) => r.ph >= b.lo && r.ph < b.hi);
    const P = R.filter((r) => r.sgn > 0).map((r) => r.yaw), M = R.filter((r) => r.sgn < 0).map((r) => r.yaw);
    const ok = P.length >= MIN_PER_DIR && M.length >= MIN_PER_DIR;
    const yawP = P.length ? mean(P) : null, yawM = M.length ? mean(M) : null;
    return { ...b, nP: P.length, nM: M.length, yawP, yawM,
      yaw: ok ? (yawP + yawM) / 2 : null, half: ok ? Math.abs(yawP - yawM) / 2 : null };
  });
  const shown = bins.filter((b) => b.show);
  const backFrac = counts.ski ? counts.back / counts.ski : 0;
  if (Number.isFinite(passTime)) {
    reasons.push('通過の時刻が入っている動画（カメラの横を通り過ぎる動画）です。カメラが斜面の真下にないので出しません');
  }
  if (backFrac > MAX_BACK) {
    reasons.push(`選手が背中を向けているコマが多い動画です（板と骨格が取れたコマの ${Math.round(backFrac * 100)} %。正面から撮った動画でだけ出します）`);
  } else if (backFrac > WARN_BACK) {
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
  if (offAxis !== null && offAxis > OFFAXIS_STOP) {
    reasons.push(`右ターンと左ターンで板の向きが約 ${Math.round(2 * offAxis)}° 違います。カメラが斜面の真下から大きく外れているため出しません`);
  } else if (offAxis !== null && offAxis > OFFAXIS_WARN) {
    warnings.push(`右ターンと左ターンで板の向きが約 ${Math.round(2 * offAxis)}° 違います。カメラが斜面の真下から外れている可能性があるので、左右の平均だけを見てください`);
  }
  return { show: reasons.length === 0, reasons, warnings, bins, offAxis, counts, backFrac, rows };
}

const fmt = (x) => { const d = Math.round(x); return `${d < 0 ? '−' : ''}${Math.abs(d)}°`; };
const fmtS = (x) => { const d = Math.round(x); return `${d < 0 ? '−' : (d > 0 ? '＋' : '')}${Math.abs(d)}°`; };
/** 板の向きの言い方：+ は谷よりターンの内側、− は外側（ターン前半で、板がまだ谷を向く前） */
const side = (x) => (Math.round(x) === 0 ? '谷向き' : (x > 0 ? '谷より内側' : '谷より外側'));

/**
 * 画面に出す文（HTML ではなく素の文字列）。
 *   gk     : 選手の gaikoGuide
 *   model  : お手本の gaikoGuide（選手と同じコマ・同じ位相・同じ計算）か null
 *   dirName(sgn) は '左ターン' などを返す関数（main.js と同じ）
 * 戻り値：{ lines, notes, warnings, back }（show が false のとき lines は空で、notes は出さない理由）
 */
export function gaikoText(gk, model, dirName) {
  const back = gk.counts && gk.counts.ski
    ? `背中から撮ったとして除いたコマ：板と骨格が取れたコマ ${gk.counts.ski} のうち ${gk.counts.back}（${Math.round(gk.backFrac * 100)} %。前後 ${FACING_WIN} 秒の肩・腰の向きの多数決）`
    : '';
  if (!gk.show) return { lines: [], notes: gk.reasons.slice(), warnings: gk.warnings.slice(), back };
  const lines = [];
  gk.bins.forEach((b, k) => {
    if (!b.show || b.yaw === null) return;
    const m = model && model.bins[k] && model.bins[k].yaw !== null ? model.bins[k].yaw : null;
    lines.push(`${b.name}（位相 ${b.lo.toFixed(1)}〜${b.hi.toFixed(1)}）：選手 約 ${fmt(b.yaw)}（${side(b.yaw)}）`
      + (m !== null ? `／お手本 ${fmt(m)}（差 ${fmtS(b.yaw - m)}）` : '')
      + `　［${dirName(1)} ${fmt(b.yawP)}・${dirName(-1)} ${fmt(b.yawM)}、${b.nP}+${b.nM} コマ］`);
  });
  const notes = [
    '板の向き：板の先が谷（カメラの方向）からターンの内側へ何度向いているか。＋は内側、−は外側（ターン前半で、板がまだ谷を向く前）。'
      + 'お手本の板も同じ画面に写して、選手と同じコマ・同じ計算で出しています。'
      + '「差」は 選手 − お手本 で、＋は選手の板のほうが内側を向いていることです。'
      + '合成データ（20 本・60 区間）では、同じ動きでも差が平均 ＋1.4°（＋0.5〜＋2.2°）出たので、2° 前後の差は違いとみなさないでください。',
    '斜面の真下から撮った動画のための値です。種目（SL／GS）の選び方と、選手の体格・板の長さの違いで、数度変わります。',
    '斜面の真下に固定したカメラで、選手を追って向きを変えながら撮った動画では、値が小さめ（−側）に出ます'
      + '（合成データの GS で、カメラまで 25 m で約 −4〜−6°、12 m で約 −10〜−15°）。'
      + 'お手本にはこのずれがないので、「差」も同じだけ −側にずれます。'
      + '左右のターンの比べでは見つけられず、カメラまでの距離も動画からは分からないので、自動では止めていません。',
    '実際の動画での正しさは、まだ確かめていません（合成データで確かめただけです）。',
  ];
  return { lines, notes, warnings: gk.warnings.slice(), back };
}
