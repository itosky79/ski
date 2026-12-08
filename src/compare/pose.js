/**
 * compare/pose.js — 動画の各コマから人の骨格（2D）を取る（MediaPipe Pose Landmarker）
 *
 * ■ すべてブラウザの中で動く
 *   ネットから読むのは、検出のプログラム（cdn.jsdelivr.net）と学習済みモデル（storage.googleapis.com）だけ。
 *   動画そのものはどこにも送らない（<video> に読み込んだコマを、その場で検出にかける）。
 *
 * ■ コマの取り方
 *   動画を止めたまま 1/30 秒ずつ currentTime を進め、seeked を待ってから検出する（VIDEO モード）。
 *   再生しながら取るより遅いが、端末の速さに関係なく同じコマが取れる。
 *   重ねて描くときも、ここで取った時刻（t）の骨格をそのコマに描く（描く時刻と解析した時刻をずらさない）。
 */

export const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
export const MODEL_URLS = {
  full: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task',
  heavy: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task',
};

/* MediaPipe の 33 点のうち使うもの（人の左右） */
const MP_INDEX = { nose: 0, lsh: 11, rsh: 12, lel: 13, rel: 14, lwr: 15, rwr: 16,
  lhip: 23, rhip: 24, lkn: 25, rkn: 26, lan: 27, ran: 28 };

let visionModule = null;
let fileset = null;
const modelBufs = {};          // 学習済みモデルのファイル（初回だけ読み込み、作り直すときに使い回す）
const landmarkers = {};

/**
 * 検出器を用意する。GPU で作れなければ CPU で作り直す。
 * fresh が true なら、前の検出器を閉じて新しく作る（解析のたびに作り直す）。
 *   VIDEO モードの検出器は、前のコマの結果を手がかりに次のコマを追い、時刻が増えていくことを求める。
 *   同じ検出器で 2 回目の解析をすると、時刻が先頭に戻るので MediaPipe が止まり（Packet timestamp mismatch）、
 *   止まらなくても前の動画の追跡が残る。作り直せば、同じ動画からはいつも同じ流れで骨格を取れる。
 */
export async function loadLandmarker(quality = 'full', { fresh = false } = {}) {
  if (landmarkers[quality] && !fresh) return landmarkers[quality];
  if (landmarkers[quality]) {
    try { landmarkers[quality].close(); } catch { /* 無視 */ }
    delete landmarkers[quality];
  }
  if (!visionModule) visionModule = await import(`${MP_BASE}/vision_bundle.mjs`);
  const { FilesetResolver, PoseLandmarker } = visionModule;
  if (!fileset) fileset = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  if (!modelBufs[quality]) {
    const r = await fetch(MODEL_URLS[quality]);
    if (!r.ok) throw new Error(`モデルを読み込めませんでした（${r.status}）`);
    modelBufs[quality] = new Uint8Array(await r.arrayBuffer());
  }
  const make = (delegate) => PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetBuffer: modelBufs[quality], delegate },
    runningMode: 'VIDEO',
    numPoses: 1,                       // いちばん大きく写っている 1 人（＝選手）を追う
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  let lm, delegate = 'GPU';
  try { lm = await make('GPU'); } catch { lm = await make('CPU'); delegate = 'CPU'; }
  // GPU と CPU では骨格が少し変わる（手元の 8 秒・240 コマで、肩・腰の向きの判定が 10 コマ違った）ので、どちらで取ったかを残す
  lm.delegateUsed = delegate;
  landmarkers[quality] = lm;
  return lm;
}

function seek(video, t) {
  return new Promise((resolve) => {
    const done = () => { video.removeEventListener('seeked', done); resolve(); };
    video.addEventListener('seeked', done);
    video.currentTime = t;
  });
}

/**
 * 動画の全コマ（step 秒おき）から骨格を取る。
 * onProgress(0..1) で進み具合を返す。cancel() が true を返したら途中でやめる。
 * perFrame(kp, i) を渡すと、そのコマが映っているあいだに呼び、戻り値を extra に入れる（板の検出など）。
 * 戻り値：[{ t, kp: { 関節: [x, y, 見えている度合い] } | null, extra? }]（座標は動画の画素）
 */
export async function extractPoses(video, landmarker, { step = 1 / 30, onProgress, cancel, perFrame } = {}) {
  const W = video.videoWidth, H = video.videoHeight;
  const dur = video.duration;
  const n = Math.max(1, Math.floor(dur / step));
  const frames = [];
  video.pause();
  for (let i = 0; i < n; i++) {
    if (cancel && cancel()) break;
    const t = i * step;
    await seek(video, t);
    // VIDEO モードは時刻が増えていく必要がある（ミリ秒の整数）
    const res = landmarker.detectForVideo(video, Math.round(t * 1000) + 1);
    const L = res && res.landmarks && res.landmarks[0];
    let kp = null;
    if (L) {
      kp = {};
      for (const [k, j] of Object.entries(MP_INDEX)) {
        const p = L[j];
        kp[k] = [p.x * W, p.y * H, p.visibility ?? 1];
      }
    }
    const fr = { t, kp };
    if (perFrame) fr.extra = await perFrame(kp, i);
    frames.push(fr);
    if (onProgress && (i % 5 === 0 || i === n - 1)) {
      onProgress((i + 1) / n);
      await new Promise((r) => setTimeout(r, 0));   // 画面を更新させる
    }
  }
  return frames;
}
