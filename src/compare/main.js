/**
 * compare/main.js — 「動画とお手本を比べる」ページの組み立て
 *
 * 流れ
 *   1. 動画ファイルを選ぶ（<video> に読み込むだけ。どこにも送らない）
 *   2. 解析する：1/30 秒ずつ骨格を取る（pose.js）→ 角度とターンの位相（analysis.js）
 *      → 頂点付近の体の傾きが合う速さでお手本を作る（ideal.js）
 *   3. 動画に選手（オレンジ）とお手本（水色）を重ねて再生。下に位相ごとのグラフと、ことばのまとめ
 *
 * 肩・腰の向きを区間に分け（passby.js）、カメラの横を通り過ぎる動画なら通過の時刻を見積もる。
 * 左ターン・右ターン（外脚）の名前は、ターンごとにその区間の向きで決める（背中から撮った部分は画面の左右が逆）。
 * 板のモデルを読んだときは、板の先端・後端の取り違えを決まりで直し（tipfix.js）、
 * 板の向き（谷＝カメラの方向に対する角度）を選手とお手本で同じ計算で出す（gaiko.js）。
 * カメラまでの距離を入れると、カメラの向きを変えて追ったことによる板の向きのずれを足し戻す（gaiko.js）。
 *
 * 試験用に window.skiCompare から、骨格を外から入れて解析できる（analyzeFrames）。
 */
import { loadLandmarker, extractPoses } from './pose.js';
import { buildTrack, measures, segmentTurns, rollingSize, ankleMid, apexLean, summarize, fmtDeg } from './analysis.js';
import { IdealModel, SPEED_MIN, SPEED_MAX } from './ideal.js';
import { drawSkeleton, drawPhasePlot, drawSkis, COLORS } from './draw.js';
import { loadSkiModel, detectSkis, releaseSkiModel, skiReport } from './skis.js';
import { createMotionProbe, fixSkisSequence, viewAt } from './tipfix.js';
import { gaikoGuide, gaikoText, skisOf } from './gaiko.js';
import { PASSBY, viewSegments, backShare, turnDirections, turnName, outerLeg, viewStatusText } from './passby.js';

const STEP = 1 / 30;          // 骨格を取る間隔 [s]
const SKI_EVERY = 3;          // 板はこのコマ数おきに取る（重いので）
const $ = (id) => document.getElementById(id);

const st = {
  disc: 'GS',
  quality: 'full',
  file: null,
  frames: null,               // 取った骨格（生のまま。種目や速さを変えたら、ここから計算し直す）
  meta: null,                 // { w, h }
  ideal: null,
  autoSpeed: true,
  speed: null,
  res: null,                  // 解析の結果
  cancel: false,
  rate: 0.25,
  ski: null,                  // 板のモデル（手元のファイルを選んだときだけ）
  passTime: null,             // 選手がカメラの横を通過した時刻 [s]（使う人が入れたときだけ。通過の後は背中から撮ったとみなす）
  passAutoOff: false,         // true なら、通過の時刻の自動の見積もり（passby.js）を使わない（使う人が「消す」を押したとき）
  rawSkis: false,             // true なら、先端・後端を直す前の板の予測を描く
  camDist: null,              // カメラまでの距離 [m]（使う人が入れたときだけ。向きを変えて追ったことによる板の向きのずれを足し戻す。gaiko.js）
  poseDelegate: null,         // 骨格を取った所（'GPU' か 'CPU'）。同じ動画でも、ここが違うと骨格が少し変わる
};
const PASS_MIN = 0.5;         // 通過の時刻として受け付ける最小の時刻 [s]
// 受け付けるカメラまでの距離 [m]。下限は合成データで確かめた範囲（12 m 以上）に合わせる
const CAM_DIST_MIN = 12, CAM_DIST_MAX = 1000;

/* ---------- 1. 動画を選ぶ ---------- */
const video = $('video');
$('file').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  st.file = f;
  $('file-name').textContent = f.name;
  loadVideoURL(URL.createObjectURL(f));
});

/* 板のモデル（任意）：手元の .onnx を読むだけ。どこにも送らない */
$('ski-file').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const s = $('ski-status');
  s.textContent = '読み込み中…';
  // 前のモデルを使っていたら、メモリを返してから読み直す
  if (st.ski) await releaseSkiModel(st.ski);
  st.ski = null;
  try {
    st.ski = await loadSkiModel(f);
    const m = st.ski;
    const where = m.backend === 'webgpu' ? 'GPU（WebGPU）' : `CPU・${m.threads > 1 ? m.threads : 1} スレッド`;
    s.textContent = `${f.name}（入力 ${m.size}・${where}。解析のときに板の線も取ります。少し時間が延びます）`
      + (m.trial ? `［試験］${m.note || (m.backend === 'webgpu' ? 'WebGPU を使います' : 'wasm を使います')}` : '');
    $('legend-ski').hidden = false;
    $('ski-tools').hidden = false;
  } catch (err) {
    st.ski = null;
    s.textContent = '読み込めませんでした：' + (err && err.message ? err.message : err);
  }
});

/** 板を取ったコマの、もとの予測（先端・後端を直す前）。なければ null */
function rawSkisOf(x) {
  if (!x) return null;
  if (x.right && x.left) return x;                 // 試験用：extra が板の線そのもの
  return x.skis || null;
}

/**
 * 時刻 i のコマの近くで、板を取ったコマの板（なければ null）。
 * ふだんは先端・後端を直したもの（tipfix.js。入れ替えた板には fixed の印）、st.rawSkis なら もとの予測
 */
function skisAt(i) {
  const F = st.frames;
  if (!F) return null;
  for (let d = 0; d < SKI_EVERY; d++) {
    for (const j of [i - d, i + d]) {
      const x = F[j] && F[j].extra;
      if (!x) continue;
      const raw = rawSkisOf(x);
      if (!raw) continue;
      return st.rawSkis ? raw : (x.fixed || raw);
    }
  }
  return null;
}

function loadVideoURL(url) {
  st.frames = null; st.res = null; st.passTime = null; st.passAutoOff = false; st.camDist = null;
  $('cam-dist').value = '';
  if (!st.ski) $('ski-tools').hidden = true;   // 板のモデルがなければ、解析するまで通過のボタンは出さない
  renderTipStatus();
  video.src = url;
  video.playbackRate = st.rate;
  $('sec-video').hidden = false;
  $('sec-result').hidden = true;
  $('readout').textContent = '解析すると、ここに今のコマの角度が出ます。';
  return new Promise((resolve, reject) => {
    video.onloadedmetadata = () => {
      $('btn-run').disabled = false;
      st.meta = { w: video.videoWidth, h: video.videoHeight };
      resizeOverlay();
      resolve(st.meta);
    };
    video.onerror = () => {
      showError('この動画はブラウザで再生できない形式のようです。MP4（H.264）か WebM に変換してから選んでください。');
      reject(new Error('video error'));
    };
  });
}

/* 種目・検出の精度 */
function bindSeg(groupId, attr, cb) {
  const btns = [...document.querySelectorAll(`#${groupId} [data-${attr}]`)];
  btns.forEach((b) => b.addEventListener('click', () => {
    btns.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    cb(b.dataset[attr]);
  }));
  return (v) => btns.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset[attr] === String(v))));
}
const setDiscUI = bindSeg('disc-group', 'discipline', (d) => setDiscipline(d));
bindSeg('quality-group', 'quality', (q) => { st.quality = q; });
bindSeg('rate-group', 'rate', (r) => { st.rate = +r; video.playbackRate = st.rate; });

function setDiscipline(d) {
  st.disc = d;
  setDiscUI(d);
  st.ideal = null;
  st.autoSpeed = true;
  if (st.frames) analyze();
}

/* ---------- 2. 解析 ---------- */
function progress(frac, text) {
  const p = $('progress');
  p.hidden = frac === null;
  if (frac === null) return;
  p.querySelector('i').style.width = `${Math.round(frac * 100)}%`;
  p.querySelector('span').textContent = text;
}

$('btn-run').addEventListener('click', async () => {
  hideError();
  $('btn-run').disabled = true;
  $('btn-cancel').hidden = false;
  st.cancel = false;
  try {
    progress(0, st.quality === 'heavy'
      ? '骨格の検出プログラムを読み込み中（初回だけ 約 30 MB）…'
      : '骨格の検出プログラムを読み込み中（初回だけ 約 10 MB）…');
    let lm;
    try { lm = await loadLandmarker(st.quality, { fresh: true }); } catch (err) {
      throw new Error('骨格の検出プログラムを読み込めませんでした。インターネットに接続しているか確かめてください。\n'
        + '（動画は送っていません。読み込むのは検出プログラムと学習済みモデルだけです）\n' + (err && err.message ? err.message : err));
    }
    const t0 = performance.now();
    const ski = st.ski;
    if (ski) { ski.runs = 0; ski.runMs = 0; }
    // 板を取るコマでは、背景のずれ（カメラのパン・ズーム）も測る（先端・後端の向きを直すのに使う。tipfix.js）
    const probe = ski ? createMotionProbe() : null;
    const frames = await extractPoses(video, lm, {
      step: STEP,
      perFrame: ski ? (kp, i) => (i % SKI_EVERY ? undefined : Promise.all([
        detectSkis(ski, video, kp).catch(() => null),
        probe(video, kp, i * STEP).catch(() => null),
      ]).then(([skis, bg]) => ({ skis, bg }))) : undefined,
      cancel: () => st.cancel,
      onProgress: (f) => {
        const el = (performance.now() - t0) / 1000;
        const left = f > 0.02 ? Math.round(el / f - el) : null;
        progress(f, `${ski ? '骨格と板' : '骨格'}を取っています… ${Math.round(f * 100)}%${left !== null ? `（あと約 ${left} 秒）` : ''}`);
      },
    });
    if (st.cancel) { progress(null); return; }
    st.frames = frames;
    st.poseDelegate = lm.delegateUsed || null;
    // ?webgpu= のときだけ：板の計算の結果（どこで計算したか・出力の比較・1 コマの時間）を出す
    if (ski && ski.trial) $('ski-status').textContent = skiReport(ski);
    progress(1, 'お手本を合わせています…');
    await new Promise((r) => setTimeout(r, 30));
    analyze();
    progress(null);
    video.currentTime = 0;
  } catch (err) {
    progress(null);
    showError(err && err.message ? err.message : String(err));
  } finally {
    $('btn-run').disabled = false;
    $('btn-cancel').hidden = true;
  }
});
$('btn-cancel').addEventListener('click', () => { st.cancel = true; });

/** 取った骨格から、角度・位相・お手本・まとめを計算して画面に出す */
function analyze() {
  hideError();
  const { frames, meta } = st;
  const tr = buildTrack(frames, meta);
  const { T, P, valid, cuts } = tr;
  const lean = P.map((p, i) => (valid[i] ? measures(p).lean : NaN));
  const seg = segmentTurns(T, lean, valid, cuts);
  const sizes = rollingSize(T, P, valid);
  // 正面・背中の区間と、通過の時刻（使う人が入れた時刻が優先。なければ自動の見積もり）
  const views = viewSegments(frames);
  const pass = passOf(views);
  const tips = fixSkiTips(frames, views, pass);
  // ターンごとの左右（背中から撮った部分は画面の左右が逆。通過をまたぐ・向きが分からないターンは「左右不明」）
  const td = turnDirs(frames, T, seg, views, pass);

  // 選手の値（位相が付いたコマだけ）
  const rec = [];
  for (let i = 0; i < T.length; i++) {
    if (!valid[i] || !Number.isFinite(seg.phase[i])) continue;
    rec.push({ i, t: T[i], ph: seg.phase[i], sgn: seg.sign[i], turn: td.dir[i], view: td.fv[i], you: measures(P[i], seg.sign[i]) });
  }
  if (rec.length < 10) {
    st.res = null;
    $('sec-result').hidden = true;
    showError('ターンを区切れませんでした。選手の全身（足首まで）が写り、2 ターン以上入っている動画で試してください。'
      + `\n（骨格が取れたコマ ${valid.filter(Boolean).length} / ${T.length}、切り替え ${seg.transitions.length} 回）`);
    return;
  }

  // お手本：頂点付近の体の傾きが選手と同じになる速さ
  if (!st.ideal || st.ideal.discKey !== st.disc) st.ideal = new IdealModel(st.disc);
  const ideal = st.ideal;
  const target = apexLean(rec);
  if (st.autoSpeed) st.speed = ideal.matchSpeed(target);
  else ideal.setSpeed(st.speed);
  ideal.build();

  // お手本を同じ位相・同じ向きで取り、足首の中点と体の大きさを合わせて動画の上に置く
  const byFrame = new Array(T.length).fill(null);
  for (const r of rec) {
    const M = ideal.at(r.ph, r.sgn);
    const am = ankleMid(M), ar = ankleMid(P[r.i]);
    const s = sizes[r.i] / ideal.size;
    const Q = {};
    for (const k in M) Q[k] = [ar[0] + (M[k][0] - am[0]) * s, ar[1] + (M[k][1] - am[1]) * s];
    r.model = measures(M, r.sgn);
    r.Q = Q;
    byFrame[r.i] = r;
  }

  // rec の turn（人から見たターンの向き）の名前。お手本の重ね方（ideal.at）と角度の符号は画面の傾き（sgn）のままでよい
  // （背中から撮った姿は、正面から撮った反対の向きのターンを左右に映したものとほぼ同じ形になるため。カメラの高さの違いは残る）
  const dirName = turnName;

  // 板の向き（板の線があるときだけ）。お手本は、選手の値を出したのと同じコマで、お手本の板を同じ画面に写し、
  // 同じ位相・ターンの向き・体の大きさ・K で同じ計算に通す（お手本だけ 3D から出すと、計算の違いで数度ずれるため）
  let gaiko = null, gaikoModel = null;
  if (frames.some((f) => skisOf(f))) {
    gaiko = gaikoGuide({ frames, track: tr, seg, sizes, disc: st.disc, passTime: pass.t, passAuto: pass.src === 'auto', passOff: st.passAutoOff, views, camDist: st.camDist });
    const used = new Set(gaiko.rows.map((r) => r.i));
    const mFrames = frames.map((f, i) => {
      const r = byFrame[i];
      if (!r || !used.has(i)) return { t: f.t, kp: null };
      return { t: f.t, extra: { right: [r.Q.skiA0, r.Q.skiA1], left: [r.Q.skiB0, r.Q.skiB1] } };
    });
    const mTrack = { P: frames.map((_, i) => (byFrame[i] ? byFrame[i].Q : null)), valid: frames.map((_, i) => !!byFrame[i]) };
    gaikoModel = gaikoGuide({ frames: mFrames, track: mTrack, seg, sizes, disc: st.disc, only: used });
  }
  st.res = { T, P, valid, seg, rec, byFrame, dirName, td, target, cuts, gaiko, gaikoModel, tips, views, pass };
  renderResult();
  drawOverlay();
}

/**
 * ターンごとの左右（passby.js の turnDirections）。コマの向き：
 *   ・使う人が通過の時刻を入れたら、それより前は正面、後は背中（前後 0.5 秒は不明）。その時刻をまたぐターンは不明
 *   ・使う人が自動の見積もりを「消す」で止めたら、背中の区間のコマは不明（正面の区間だけ名前を付ける）
 *   ・なければ passby.js の区間。区間の切り替わりや、末尾・冒頭の向きの怪しい部分の境目（gaps）をまたぐターンは不明
 * 戻り値：turnDirections の戻り値に、使ったコマの向き fv を足したもの（まとめの「横から撮っている可能性」の判定に使う）
 */
function turnDirs(frames, T, seg, views, pass) {
  let fv = views.view;
  let gaps = views.gaps || views.bounds || [];
  if (pass.src === 'user') {
    fv = frames.map((f) => viewAt(f.t, { passTime: pass.t }));
    gaps = [{ ta: pass.t, tb: pass.t }];
  } else if (st.passAutoOff && views.kind === 'passby') {
    // 境目（gaps）はそのまま：通過をまたぐターンは、正面のコマが多くても不明（区間ごとの扱いをそろえる）
    fv = views.view.map((x) => (x > 0 ? 1 : 0));
  }
  return { ...turnDirections(T, seg, fv, gaps), fv };
}

/**
 * 通過の時刻：使う人が入れた時刻（src 'user'）が優先。なければ、正面 → 背中に 1 回だけ変わる動画（passby.js の 'passby'）で
 * 自動の見積もり（src 'auto'。使う人が「消す」を押したら使わない）。どちらもなければ { t: null, src: null }
 */
function passOf(views) {
  if (Number.isFinite(st.passTime)) return { t: st.passTime, src: 'user' };
  if (!st.passAutoOff && views && views.kind === 'passby') return { t: views.passTime, src: 'auto' };
  return { t: null, src: null };
}

/**
 * 板の先端・後端の取り違え（とくに背中から撮ったコマ）を直す（tipfix.js）。結果は frames[i].extra.fixed に入れる
 * （もとの予測は extra.skis のまま）。コマの向き：
 *   ・使う人が通過の時刻を入れたら、その 0.5 秒より前は正面、0.5 秒より後は背中、あいだは不明（何もしない）
 *   ・なければ passby.js の区間：背中の区間だけを背中とし、正面の区間と、区間の切り替わりの前後 0.5 秒
 *     （足が切れて向きの手がかりがない所を含む）は何もしない。正面の区間の板は入れ替えない
 *   ・使う人が自動の見積もりを「消す」で止めたら、何もしない
 *   （以前は「肩が背中向きのコマが 8 割以上なら動画全体を背中」としていたが、割合は 1 コマずつの裏返りや数え方で動き、
 *     通り過ぎる長い動画では正面の部分まで入れ替えるおそれがあったので、区間で決めるようにした）
 * 戻り値：{ n: 板を取ったコマ, swapped: 入れ替えた板の本数, backFrac: 背中の区間の割合, mode, kind }（板がなければ null）
 */
function fixSkiTips(frames, views, pass) {
  const idx = [];
  frames.forEach((f, i) => { if (f.extra && 'skis' in f.extra) idx.push(i); });
  if (!idx.length) return null;
  const user = pass.src === 'user';
  const off = !user && st.passAutoOff;
  const seq = idx.map((i) => ({
    t: frames[i].t, skis: frames[i].extra.skis, kp: frames[i].kp,
    shift: frames[i].extra.bg ? frames[i].extra.bg.shift : null,
    view: user ? viewAt(frames[i].t, { passTime: pass.t }) : (off ? 0 : views.view[i]),
  }));
  const fixed = fixSkisSequence(seq);
  let swapped = 0;
  idx.forEach((i, k) => {
    frames[i].extra.fixed = fixed[k];
    if (fixed[k] && fixed[k].fixed) swapped += (fixed[k].fixed.right ? 1 : 0) + (fixed[k].fixed.left ? 1 : 0);
  });
  const mode = user ? 'pass' : off ? 'off' : (seq.some((x) => x.view < 0) ? 'seg' : 'none');
  return { n: idx.length, swapped, backFrac: backShare(views), mode, kind: views.kind };
}

/** 区間の説明（例：正面 0.0〜9.4 秒・背中 9.6〜20.5 秒） */
function segText(views, user = false) {
  const segs = views.segments.map((s) => `${s.view > 0 ? '正面' : '背中'} ${s.t0.toFixed(1)}〜${s.t1.toFixed(1)} 秒`).join('・');
  // 区間にならなかった冒頭・末尾の部分（向きの 1 行と同じもの。入れた通過の時刻があるときは使わないので出さない）
  if (user) return segs;
  const extra = [];
  if (views.hiddenFront) extra.push(`${views.hiddenFront.t1.toFixed(1)} 秒までは正面かもしれないので向き不明`);
  const last = views.segments[views.segments.length - 1];
  if (last && last.view > 0) {
    if (views.hiddenBack) extra.push(`${views.hiddenBack.t0.toFixed(1)} 秒から後は背中かもしれないので向き不明`);
    else if (views.tailBackS >= PASSBY.SWITCH_S) extra.push(`最後の約 ${views.tailBackS.toFixed(1)} 秒は背中らしいので向き不明`);
  }
  return segs + (extra.length ? `（ただし ${extra.join('、')}）` : '');
}

/** 通過の時刻と、板の先端・後端を直した結果を、通過の時刻の欄に出す */
function renderTipStatus() {
  const el = $('pass-status');
  const res = st.res;
  const tp = res && res.tips, views = res && res.views, pass = res && res.pass;
  // 自動の見積もりを外しているあいだは、いつでも戻せるようにする（区間の判定が変わっても）
  $('btn-pass-auto').hidden = !(st.passAutoOff && !Number.isFinite(st.passTime));
  if (!pass) { el.textContent = Number.isFinite(st.passTime) ? `通過の時刻：${st.passTime.toFixed(1)} 秒（入れた時刻）` : '通過の時刻：なし'; return; }
  const v = views;
  let pt;
  if (pass.src === 'user') pt = `通過の時刻：${pass.t.toFixed(1)} 秒（入れた時刻）`;
  else if (pass.src === 'auto') {
    const b = v.bounds[0];
    pt = `通過の時刻：約 ${pass.t.toFixed(1)} 秒（自動の見積もり。肩・腰の向きの手がかりがあるコマは、${b.ta.toFixed(1)} 秒までが正面、${b.tb.toFixed(1)} 秒からが背中でした）`;
  } else if (st.passAutoOff && v.kind === 'passby') pt = `通過の時刻：なし（自動の見積もり 約 ${v.passTime.toFixed(1)} 秒は使っていません）`;
  else if (st.passAutoOff) pt = '通過の時刻：なし（自動の見積もりは使わない設定です）';
  else pt = '通過の時刻：なし';
  const kindText = { front: 'ずっと正面', back: 'ずっと背中', passby: '正面 → 背中（通り過ぎる動画）', mixed: '正面と背中が入れ替わる', none: '向きの手がかりが足りない' }[v.kind];
  const segs = v.segments.length ? `［向き：${kindText}。${segText(v, pass.src === 'user')}］` : `［向き：${kindText}］`;
  if (!tp) { el.textContent = `${pt}　${segs}`; return; }
  const how = tp.mode === 'pass' ? 'この時刻の 0.5 秒後からを背中とみなして直しました'
    : tp.mode === 'seg' ? '背中の区間だけを直しました（正面の区間と、向きの分からない部分〔切り替わりの前後 0.5 秒など〕は直していません）'
      : tp.mode === 'off' ? '自動の見積もりを使っていないので、直していません'
        : '背中の区間がないので、直していません';
  el.textContent = `${pt}　${segs}　${how}。決まりで先端・後端を入れ替えた板：${tp.swapped} 本（板を取ったコマ ${tp.n}）`;
}

/* ---------- 3. 結果 ---------- */
function renderResult() {
  const { rec, dirName, target, seg } = st.res;
  const ideal = st.ideal;
  $('sec-result').hidden = false;
  const modelApex = ideal.apexLean();
  $('speed-line').innerHTML = `お手本（${ideal.disc.label}）の速さ：<b>${st.speed} km/h</b>`
    + `（${st.autoSpeed ? '自動' : '手で指定'}。頂点付近の体の傾き 選手 ${fmtDeg(target)}／お手本 ${fmtDeg(modelApex)}）`
    + (Math.abs(modelApex - target) > 3
      ? `<br><span class="warn-inline">速さの範囲（${SPEED_MIN}〜${SPEED_MAX} km/h）の中では体の傾きを合わせきれませんでした。`
        + '体の傾きの違いの一部は速さ（または撮り方）によるものです。</span>' : '')
    + `<br><span class="dim small">${st.poseDelegate ? `骨格は ${st.poseDelegate} で取りました。` : ''}ターン ${seg.transitions.filter((i, k) => k > 0 && Number.isFinite(seg.phase[seg.transitions[k - 1]])).length} 回分を比べました（解析したコマ ${rec.length}）。</span>`;
  $('speed').value = st.speed;
  $('speed-val').textContent = `${st.speed} km/h`;

  // 「横から撮っている可能性」は、まとめと板の向きの欄で同じ判断にする（どちらかが気づいたら両方に出す）
  const gk = st.res.gaiko;
  const skiDiff = gk && gk.offAxisLevel > 0 ? 2 * gk.offAxis : null;
  // カメラの横を通り過ぎる動画（向きの判定が 'passby'・'mixed'、または通過の時刻を入れた動画）は、カメラが斜面の真下にない
  // （板の向きの欄も同じ理由で出さないか、注意を出す）。左右のターンでカメラから見た角度が違うので、左右差は技術の違いとしては言わない。
  // 区間にならなかった冒頭の正面・末尾の背中の部分（hiddenFront・hiddenBack・tailBackS）があるときは「かもしれない」として同じにする
  const vw = st.res.views;
  const passby = (vw.kind === 'passby' || vw.kind === 'mixed' || !!(st.res.pass && st.res.pass.src === 'user')) ? true
    : (vw.hiddenFront || vw.hiddenBack || vw.tailBackS >= PASSBY.SWITCH_S) ? 'maybe' : false;
  const { items, warnings, offAxis } = summarize(rec, dirName, { skiDiff, passby, by: 'turn', split: 'view' });
  // 向き（通り過ぎる動画か・左右の決め方）は、板のモデルがなくても出す
  const vsEl = $('view-status');
  vsEl.textContent = viewStatusText(st.res.views, st.res.pass, st.res.td.turns, st.passAutoOff);
  vsEl.hidden = false;
  // 通過の時刻のボタンは、板のモデルがなくても出す（左ターン・右ターンの名前も通過の時刻で決めるので、見積もりを直せるように）
  $('ski-tools').hidden = false;
  $('raw-skis').parentElement.hidden = !st.ski;
  $('warnings').innerHTML = warnings.map((w) => `<p class="warn">${w}</p>`).join('');
  $('summary').innerHTML = (items.length ? items : ['お手本との大きな違い（5° 以上）は見つかりませんでした。'])
    .map((t) => `<li>${t}</li>`).join('');

  renderGaiko(offAxis === 'angles');
  renderTipStatus();
  renderPlots();
}

/**
 * 板の向き（谷＝カメラの方向に対する角度）。板のモデルを使ったときだけ。出せないときは理由を出す。
 * pageOffAxis：まとめが角度の左右差から「横から撮っている可能性」の注意を出したか（この欄にも注意を出す）
 */
function renderGaiko(pageOffAxis = false) {
  const { gaiko, gaikoModel } = st.res;
  const box = $('gaiko');
  const camOk = !!(gaiko && gaiko.show);
  $('gaiko-cam').hidden = !camOk;
  // 欄が隠れたら（通過の時刻を入れたなど）、入れた距離も消す（見えない値が残らないように）
  if (!camOk && st.camDist !== null) { st.camDist = null; $('cam-dist').value = ''; }
  if (!gaiko) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  $('cam-dist-status').textContent = gaiko.camDist
    ? `${gaiko.camDist} m として直した値を出しています`
    : (gaiko.pan ? '入れなければ直しません（上の注意書きに、距離ごとのずれの目安があります）' : '');
  // 板の向きは正面から撮ったコマだけで出すので、画面の右へ傾くターン（sgn +1）が左ターン
  const t = gaikoText(gaiko, gaikoModel, (sgn) => turnName(sgn), { pageOffAxis });
  const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  box.innerHTML = '<h3>板の向き（谷＝カメラの方向に対する角度）</h3>'
    + '<p class="dim small">上体が谷を向いたままなら外向はこの値と同じ。選手の骨盤・肩の向きは測っていません。</p>'
    + t.warnings.map((w) => `<p class="warn">${esc(w)}</p>`).join('')
    + (gaiko.show
      ? `<ul class="summary">${t.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
      : `<p class="dim small" id="gaiko-reason">この動画では出しません：${esc(t.notes.join('／'))}</p>`)
    + (t.back ? `<p class="dim small">${esc(t.back)}</p>` : '')
    + (gaiko.show ? `<ul class="caveat gaiko-notes">${t.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '');
}

const PLOT_KEYS = [['incl', '体の傾き'], ['angu', '外傾'], ['shoulder', '肩のラインの傾き']];

function renderPlots() {
  const { rec, dirName } = st.res;
  const ideal = st.ideal;
  const box = $('plots');
  box.innerHTML = '';
  // 左右不明のターン（通過をまたぐなど）は、コマがあるときだけ別のグラフにする（角度はターンの内側を + にそろえてあるので、まとめて描ける）
  const groups = [1, -1, ...(rec.some((r) => r.turn === 0) ? [0] : [])];
  for (const [key, name] of PLOT_KEYS) {
    for (const grp of groups) {
      const R = rec.filter((r) => r.turn === grp);
      const sgn = grp || 1;
      const outer = outerLeg(grp);
      const div = document.createElement('div');
      div.className = 'plot';
      div.innerHTML = `<h4>${name} — ${dirName(grp)}${outer ? `（${outer}）` : ''}<span class="dim">　${R.length} コマ</span></h4>`
        + '<canvas></canvas><div class="dim small hover">&nbsp;</div>';
      box.appendChild(div);
      const canvas = div.querySelector('canvas');
      const pts = R.map((r) => ({ ph: r.ph, v: r.you[key] }));
      const bins = [];
      for (let b = 0; b < 10; b++) {
        const B = R.filter((r) => r.ph >= b / 10 && r.ph < (b + 1) / 10);
        if (B.length >= 3) bins.push({ ph: (b + 0.5) / 10, n: B.length, v: B.reduce((s, r) => s + r.you[key], 0) / B.length });
      }
      const curve = [];
      for (let i = 0; i <= 40; i++) curve.push({ ph: i / 40, v: measures(ideal.at(i / 40, sgn), sgn)[key] });
      const g = drawPhasePlot(canvas, { pts, bins, curve });
      // マウス（指）を重ねると、その位相の値を出す
      const hover = div.querySelector('.hover');
      canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        const ph = Math.min(0.999, Math.max(0, (e.clientX - rect.left - g.L) / (g.W - g.L - g.R)));
        const b = bins.find((x) => Math.abs(x.ph - (Math.floor(ph * 10) + 0.5) / 10) < 1e-6);
        const m = curve[Math.round(ph * 40)].v;
        hover.innerHTML = `位相 ${(Math.floor(ph * 10) / 10).toFixed(1)}〜${((Math.floor(ph * 10) + 1) / 10).toFixed(1)}：`
          + `選手 ${b ? `${fmtDeg(b.v)}（${b.n} コマ）` : '—'}　お手本 ${fmtDeg(m)}`;
      });
      canvas.addEventListener('pointerleave', () => { hover.innerHTML = '&nbsp;'; });
    }
  }
}

/* お手本の速さを手で変える */
$('speed').addEventListener('input', (e) => { $('speed-val').textContent = `${e.target.value} km/h`; });
$('speed').addEventListener('change', (e) => {
  if (!st.frames) return;
  st.autoSpeed = false; st.speed = +e.target.value; analyze();
});
$('btn-auto').addEventListener('click', () => { if (!st.frames) return; st.autoSpeed = true; analyze(); });

/* ---------- 重ね描きと再生 ---------- */
const overlay = $('overlay');
function resizeOverlay() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  overlay.width = Math.round(overlay.clientWidth * dpr);
  overlay.height = Math.round(overlay.clientHeight * dpr);
  drawOverlay();
}
window.addEventListener('resize', resizeOverlay);

/** いま映っているコマの解析結果（解析した時刻のうち、いまの時刻以下でいちばん近いもの） */
function frameAt(t) {
  const T = st.res && st.res.T;
  if (!T || !T.length) return -1;
  let lo = 0, hi = T.length - 1;
  if (t < T[0]) return -1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (T[m] <= t + 1e-3) lo = m; else hi = m - 1; }
  return t - T[lo] <= STEP * 1.5 ? lo : -1;
}

function drawOverlay(mediaTime) {
  const ctx = overlay.getContext('2d');
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  const t = mediaTime ?? video.currentTime;
  $('time').textContent = `${t.toFixed(1)} 秒`;
  if (video.duration) $('scrub').value = Math.round(t / video.duration * 1000);
  if (!st.res || !st.meta) return;
  // object-fit: contain で縮めて映っている範囲へ写す
  const W = overlay.width, H = overlay.height;
  const sc = Math.min(W / st.meta.w, H / st.meta.h);
  const ox = (W - st.meta.w * sc) / 2, oy = (H - st.meta.h * sc) / 2;
  const map = (p) => [ox + p[0] * sc, oy + p[1] * sc];
  const lw = Math.max(2, Math.round(W / 400));
  const i = frameAt(t);
  if (i < 0 || !st.res.valid[i]) { $('readout').textContent = 'このコマは解析に使っていません（骨格が取れない・足が切れている・場面の切り替わりなど）。'; return; }
  drawSkeleton(ctx, st.res.P[i], COLORS.you, lw + 1, map);
  const sk = skisAt(i);
  if (sk) drawSkis(ctx, sk, lw + 1, map);
  const r = st.res.byFrame[i];
  if (!r) { $('readout').textContent = 'このコマはターンの区切りの外です（お手本は重ねません）。'; return; }
  drawSkeleton(ctx, r.Q, COLORS.model, lw, map);
  const f = fmtDeg;
  $('readout').innerHTML = `${st.res.dirName(r.turn)}・位相 ${r.ph.toFixed(2)}　`
    + `体の傾き <b class="you">${f(r.you.incl)}</b>／<b class="model">${f(r.model.incl)}</b>　`
    + `外傾 <b class="you">${f(r.you.angu)}</b>／<b class="model">${f(r.model.angu)}</b>　`
    + `肩のライン <b class="you">${f(r.you.shoulder)}</b>／<b class="model">${f(r.model.shoulder)}</b>`
    + '<span class="dim">（選手／お手本）</span>';
}

// 再生中は映ったコマごとに描き直す（requestVideoFrameCallback がない端末は毎フレーム）
function onFrame(_, meta) {
  drawOverlay(meta && meta.mediaTime);
  if (!video.paused) schedule();
}
function schedule() {
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onFrame);
  else requestAnimationFrame(() => onFrame());
}
video.addEventListener('play', () => { $('btn-play').textContent = '❚❚ 止める'; schedule(); });
video.addEventListener('pause', () => { $('btn-play').textContent = '▶ 再生'; drawOverlay(); });
video.addEventListener('seeked', () => { if (video.paused) drawOverlay(); });
$('btn-play').addEventListener('click', () => {
  if (video.paused) { video.playbackRate = st.rate; video.play(); } else video.pause();
});

/* 通過の時刻（任意）：選手がカメラの横を通り過ぎる動画で、背中から撮った部分の板の先端・後端を直すのに使う */
function setPassTime(t) {
  // 解析の直後は動画の先頭（0 秒）にいるので、押し間違いで全部を背中扱いにしないよう、先頭すぐは受け付けない
  if (Number.isFinite(t) && t < PASS_MIN) {
    $('pass-status').textContent = `通過の時刻は ${PASS_MIN} 秒より後にしてください（動画を通過のコマまで進めてから押してください）`;
    return;
  }
  st.passTime = t;
  if (st.frames) analyze(); else renderTipStatus();
}
/** 自動の見積もりを使う（on）／使わない（off） */
function setPassAuto(on) {
  st.passAutoOff = !on;
  if (st.frames) analyze(); else renderTipStatus();
}
$('btn-pass').addEventListener('click', () => setPassTime(video.currentTime));
// 消す：入れた時刻があればそれを消す（自動の見積もりに戻る）。なければ、自動の見積もりがあるときだけそれを使わない
$('btn-pass-clear').addEventListener('click', () => {
  if (Number.isFinite(st.passTime)) { setPassTime(null); return; }
  const pass = st.res && st.res.pass;
  if (pass && pass.src === 'auto') { setPassAuto(false); return; }
  $('pass-status').textContent = st.passAutoOff
    ? '通過の時刻：なし（自動の見積もりは使わない設定です。戻すときは「自動の見積もりを使う」を押してください）'
    : '通過の時刻：なし（入れた時刻も自動の見積もりもないので、消すものはありません）';
});
$('btn-pass-auto').addEventListener('click', () => setPassAuto(true));

/* カメラまでの距離（任意）：カメラが横へは動かず、向きだけ変えて選手を追った動画で、板の向きのずれを足し戻す（gaiko.js） */
function setCamDist(d) {
  if (d !== null && !(Number.isFinite(d) && d >= CAM_DIST_MIN && d <= CAM_DIST_MAX)) {
    $('cam-dist-status').textContent = `距離は ${CAM_DIST_MIN}〜${CAM_DIST_MAX} m の数で入れてください（${CAM_DIST_MIN} m より近いカメラは確かめていません）`;
    return;
  }
  st.camDist = d === null ? null : Math.round(d);
  $('cam-dist').value = d === null ? '' : String(st.camDist);
  if (st.frames) analyze();
}
$('btn-cam-dist').addEventListener('click', () => {
  const v = $('cam-dist').value.trim();
  setCamDist(v === '' ? null : Number(v));
});
$('cam-dist').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-cam-dist').click(); });
$('btn-cam-dist-clear').addEventListener('click', () => setCamDist(null));
$('raw-skis').addEventListener('change', (e) => { st.rawSkis = e.target.checked; drawOverlay(); });

$('scrub').addEventListener('input', (e) => {
  if (!video.duration) return;
  video.pause();
  video.currentTime = (+e.target.value / 1000) * video.duration;
});

/* ---------- エラー ---------- */
function showError(msg) { const e = $('cmp-error'); e.hidden = false; e.textContent = msg; }
function hideError() { $('cmp-error').hidden = true; }

/* 試験・授業用のハンドル（コンソールから触れるように） */
window.skiCompare = {
  st,
  loadVideoURL,
  setDiscipline,
  /** 骨格を外から入れて解析する：frames = [{ t, kp: { lsh: [x, y, 見えている度合い], ... } | null }] */
  analyzeFrames(frames, meta) {
    st.frames = frames; st.meta = meta; st.autoSpeed = true;
    analyze();
    return st.res && { speed: st.speed, rec: st.res.rec, transitions: st.res.seg.transitions.map((i) => st.res.T[i]) };
  },
  drawOverlay,
  setPassTime,
  setCamDist,
  setPassAuto,
};
