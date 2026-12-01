/**
 * compare/skis.js — 動画のコマからスキー板の先端・後端を取る（任意）
 *
 * ■ モデルはページに入れない
 *   板のモデル（ski-s5.onnx）は、使う人が手元のファイルを選んで読み込む。ページと一緒に公開はしない
 *   （学習データに利用条件があるため）。動画と同じく、モデルもどこにも送らない。
 *   ネットから読むのは推論のプログラム（onnxruntime-web、cdn.jsdelivr.net）だけ。
 *
 * ■ 取り方
 *   骨格（MediaPipe）から選手の枠を作り、選手を中心にした正方形を 640×640 に切り出してモデルにかける。
 *   切り出しは学習のときと同じ決まり：中心 (cx, cy + 0.12·高さ)、一辺 max(1.5·高さ, 2.2·幅)、はみ出しは灰色。
 *   出てくる 4 点は [画面左の板の先端, 後端, 画面右の板の先端, 後端]。
 *   どちらが選手の右足の板かは、各板の線に近い足首（骨格の右足首・左足首）で決める。
 */

const ORT_VERSION = '1.19.2';
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const SIZE = 640;

let ort = null;

/** 手元のモデルファイル（.onnx）から推論の準備をする */
export async function loadSkiModel(file) {
  if (!ort) {
    ort = await import(`${ORT_BASE}ort.wasm.min.mjs`);
    ort.env.wasm.wasmPaths = ORT_BASE;
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  const session = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  return { session, canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }), input: session.inputNames[0] };
}

/** 骨格の点から選手の枠（頭〜足）を見積もる */
function bodyBox(kp) {
  const pts = Object.values(kp).filter((p) => p && p[2] >= 0.3);
  if (pts.length < 6) return null;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  const r = y1 - y0;
  y0 -= 0.08 * r; y1 += 0.05 * r;                      // 鼻 → 頭のてっぺん、足首 → 靴の底
  const bh = y1 - y0;
  const bw = Math.max(...xs) - Math.min(...xs) + 0.1 * bh;
  return { cx: (Math.min(...xs) + Math.max(...xs)) / 2, cy: (y0 + y1) / 2, bw, bh };
}

/** 点 p と線分 ab の距離 */
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy || 1;
  const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
  return Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dy);
}

/**
 * いま <video> に映っているコマから板を取る。
 * 戻り値：{ right: [先端, 後端], left: [先端, 後端], conf } （座標は動画の画素）か null
 */
export async function detectSkis(model, video, kp) {
  if (!kp) return null;
  const b = bodyBox(kp);
  if (!b) return null;
  const side = Math.max(1.5 * b.bh, 2.2 * b.bw);
  const x0 = b.cx - side / 2, y0 = b.cy + 0.12 * b.bh - side / 2;
  const s = SIZE / side;
  const { ctx } = model;
  ctx.fillStyle = 'rgb(128,128,128)';
  ctx.fillRect(0, 0, SIZE, SIZE);
  // 動画の中に入っている部分だけを写す（はみ出しは灰色のまま）
  const W = video.videoWidth, H = video.videoHeight;
  const sx = Math.max(0, x0), sy = Math.max(0, y0);
  const ex = Math.min(W, x0 + side), ey = Math.min(H, y0 + side);
  if (ex <= sx || ey <= sy) return null;
  ctx.drawImage(video, sx, sy, ex - sx, ey - sy, (sx - x0) * s, (sy - y0) * s, (ex - sx) * s, (ey - sy) * s);

  const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
  const n = SIZE * SIZE;
  const x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    x[i] = px[4 * i] / 255; x[n + i] = px[4 * i + 1] / 255; x[2 * n + i] = px[4 * i + 2] / 255;
  }
  const out = await model.session.run({ [model.input]: new ort.Tensor('float32', x, [1, 3, SIZE, SIZE]) });
  const y = out[model.session.outputNames[0]];
  const [, C, N] = y.dims;                                  // [1, 4+1+12, 候補の数]
  const d = y.data;
  let best = -1, bi = 0;
  for (let j = 0; j < N; j++) if (d[4 * N + j] > best) { best = d[4 * N + j]; bi = j; }
  if (C < 17 || best < 0.005) return null;
  const k = [];
  for (let q = 0; q < 4; q++) k.push([d[(5 + 3 * q) * N + bi] / s + x0, d[(6 + 3 * q) * N + bi] / s + y0]);
  const A = [k[0], k[1]], B = [k[2], k[3]];                // 画面の左の板, 右の板（[先端, 後端]）
  // 選手の右足首に近い方が右足の板
  let right = A, left = B;
  if (kp.ran && kp.lan) {
    const keep = segDist(kp.ran, A[0], A[1]) + segDist(kp.lan, B[0], B[1]);
    const swap = segDist(kp.ran, B[0], B[1]) + segDist(kp.lan, A[0], A[1]);
    if (swap < keep) { right = B; left = A; }
  }
  return { right, left, conf: best };
}
