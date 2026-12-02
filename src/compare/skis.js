/**
 * compare/skis.js — 動画のコマからスキー板の先端・後端を取る（任意）
 *
 * ■ モデルはページに入れない
 *   板のモデル（ski-s5*.onnx）は、使う人が手元のファイルを選んで読み込む。ページと一緒に公開はしない
 *   （学習データに利用条件があるため）。動画と同じく、モデルもどこにも送らない。
 *   ネットから読むのは推論のプログラム（onnxruntime-web、cdn.jsdelivr.net）だけ。
 *
 * ■ 取り方
 *   骨格（MediaPipe）から選手の枠を作り、選手を中心にした正方形を切り出してモデルにかける。
 *   切り出しは学習のときと同じ決まり：中心 (cx, cy + 0.12·高さ)、一辺 max(1.5·高さ, 2.2·幅)、はみ出しは灰色。
 *   その正方形を、モデルの入力の大きさ（640・512・480 など。ファイルから読む）に縮めて入れる。
 *   入力の大きさが決まっていないモデル（dynamic）は DYNAMIC_SIZE で入れる。
 *   出てくる 4 点は [画面左の板の先端, 後端, 画面右の板の先端, 後端]。
 *   どちらが選手の右足の板かは、各板の線に近い足首（骨格の右足首・左足首）で決める。
 *
 * ■ どこで計算するか
 *   ・WebGPU：ふだんは使わない。ページのアドレスに ?webgpu=1 を付けたときだけ試す（試験用）。
 *     試すのは本物の GPU があり、モデルが量子化なし・大きさ固定のときだけ。読み込み時に同じ入力を
 *     WebGPU と wasm の両方にかけて出力を比べ、合わなければ（または失敗すれば）wasm に戻す。
 *     （onnxruntime-web 1.19.2 の WebGPU は Softmax を最後の軸でしか計算できないので、
 *       DFL の Softmax を分解したモデル（*_webgpu.onnx）でないと失敗して wasm に戻る）
 *   ・wasm：ふつうはこちら。ページが crossOriginIsolated なら複数スレッド（onnxruntime-web の既定の数）。
 *     GitHub Pages はヘッダを付けられないので、そのままでは 1 スレッド。
 */

const ORT_VERSION = '1.19.2';
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const DYNAMIC_SIZE = 480;   // 入力の大きさが決まっていないモデルのとき

let ort = null;
let ortBundle = null;       // 'wasm' | 'webgpu'（ページで一度だけ読む）

/* ---------- ONNX ファイルを少しだけ読む（入力の大きさ・量子化の有無） ---------- */

function varint(b, p) {
  let v = 0, m = 1, c;
  do { c = b[p++]; v += (c & 127) * m; m *= 128; } while (c & 128);
  return [v, p];
}
/** protobuf のメッセージ b[s, e) の各フィールドを [番号, 型, 値の始まり, 値の終わり | 値] で返す */
function* fields(b, s, e) {
  let p = s;
  while (p < e) {
    let key; [key, p] = varint(b, p);
    const no = Math.floor(key / 8), wt = key & 7;
    if (wt === 0) { let v; [v, p] = varint(b, p); yield [no, wt, v]; }
    else if (wt === 2) { let n; [n, p] = varint(b, p); yield [no, wt, p, p + n]; p += n; }
    else if (wt === 1) p += 8;
    else if (wt === 5) p += 4;
    else throw new Error('onnx: 読めない形式');
  }
}
const QUANT_OPS = new Set(['ConvInteger', 'MatMulInteger', 'QLinearConv', 'QLinearMatMul', 'DequantizeLinear', 'DynamicQuantizeLinear']);
/** 入力の高さ・幅（決まっていなければ null）と、量子化した演算があるか */
export function inspectOnnx(b) {
  const out = { size: null, quantized: false };
  const dec = new TextDecoder();
  for (const [no, , gs, ge] of fields(b, 0, b.length)) {
    if (no !== 7) continue;                                   // ModelProto.graph
    let gotInput = false;
    for (const [gno, , s, e] of fields(b, gs, ge)) {
      if (gno === 1 && !out.quantized) {                       // GraphProto.node → NodeProto.op_type (4)
        for (const [nno, , ns, ne] of fields(b, s, e)) if (nno === 4 && QUANT_OPS.has(dec.decode(b.subarray(ns, ne)))) out.quantized = true;
      } else if (gno === 11 && !gotInput) {                    // GraphProto.input[0]
        gotInput = true;
        const dims = [];
        for (const [vno, , ts, te] of fields(b, s, e)) {
          if (vno !== 2) continue;                             // ValueInfoProto.type
          for (const [tno, , tts, tte] of fields(b, ts, te)) {
            if (tno !== 1) continue;                           // TypeProto.tensor_type
            for (const [sno, , ss, se] of fields(b, tts, tte)) {
              if (sno !== 2) continue;                         // shape
              for (const [dno, , ds, de] of fields(b, ss, se)) {
                if (dno !== 1) continue;                       // dim
                let v = null;
                for (const [xno, , xv] of fields(b, ds, de)) if (xno === 1) v = xv;   // dim_value（dim_param なら null）
                dims.push(v);
              }
            }
          }
        }
        if (dims.length === 4 && dims[2] && dims[2] === dims[3]) out.size = dims[2];
      }
    }
  }
  return out;
}

/* ---------- 推論の準備 ---------- */

/** WebGPU はアドレスに ?webgpu=1 があるときだけ試す */
function wantWebGPU() {
  try { return new URLSearchParams(location.search).get('webgpu') === '1'; } catch { return false; }
}

async function gpuAdapter() {
  if (!navigator.gpu) return null;
  try {
    const ad = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!ad) return null;
    if (ad.isFallbackAdapter || (ad.info && ad.info.isFallbackAdapter)) return null;   // CPU で真似た GPU は wasm より遅い
    if (ad.info && /swiftshader/i.test(`${ad.info.vendor} ${ad.info.architecture} ${ad.info.description}`)) return null;   // 同上（SwiftShader）
    return ad;
  } catch { return null; }
}

async function loadOrt(want) {
  if (ort) return;
  const file = want === 'webgpu' ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs';
  ort = await import(`${ORT_BASE}${file}`);
  ort.env.wasm.wasmPaths = ORT_BASE;
  ortBundle = want;
}

/** 決まった模様の入力（読み込み時の確かめ用） */
function testInput(size) {
  const n = size * size, x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / size), c = i % size;
    const v = 0.5 + 0.25 * Math.sin(r / 23) * Math.cos(c / 17);
    x[i] = v; x[n + i] = 1 - v; x[2 * n + i] = (r ^ c) % 7 / 7;
  }
  return new ort.Tensor('float32', x, [1, 3, size, size]);
}

/** 2 つの出力 [1, 17, N] が同じとみなせるか（座標は平均の差 1 画素まで、点数は 0.01 まで） */
function sameOutput(a, b) {
  if (!a || !b || a.dims.join() !== b.dims.join()) return false;
  const [, C, N] = a.dims, d1 = a.data, d2 = b.data;
  let sxy = 0, nxy = 0, ssc = 0, nsc = 0;
  for (let r = 0; r < C; r++) {
    const isScore = r === 4 || (r >= 5 && (r - 5) % 3 === 2);
    for (let j = 0; j < N; j++) {
      const d = Math.abs(d1[r * N + j] - d2[r * N + j]);
      if (!Number.isFinite(d)) return false;
      if (isScore) { ssc += d; nsc++; } else { sxy += d; nxy++; }
    }
  }
  return sxy / nxy < 1 && ssc / nsc < 0.01;
}

/** 手元のモデルファイル（.onnx）から推論の準備をする */
export async function loadSkiModel(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let info = { size: null, quantized: false };
  try { info = inspectOnnx(buf); } catch { /* 読めなければ既定の大きさで試す */ }
  const size = info.size || DYNAMIC_SIZE;

  // WebGPU を試すのは：?webgpu=1 のときに、量子化なし・大きさ固定のモデルで、本物の GPU があるとき
  // （ページで最初に読むモデルで決める）
  const adapter = (!ort && wantWebGPU() && !info.quantized && info.size) ? await gpuAdapter() : null;
  await loadOrt(adapter ? 'webgpu' : 'wasm');
  if (adapter && ort.env.webgpu) ort.env.webgpu.adapter = adapter;

  const opts = { graphOptimizationLevel: 'all' };
  let session = await ort.InferenceSession.create(buf, { ...opts, executionProviders: ['wasm'] });
  let backend = 'wasm';
  if (ortBundle === 'webgpu' && !info.quantized && info.size && ort.env.webgpu && ort.env.webgpu.adapter) {
    let gpu = null;
    try {
      gpu = await ort.InferenceSession.create(buf, { ...opts, executionProviders: ['webgpu'] });
      const x = testInput(size);
      const a = (await gpu.run({ [gpu.inputNames[0]]: x }))[gpu.outputNames[0]];
      const b = (await session.run({ [session.inputNames[0]]: x }))[session.outputNames[0]];
      if (sameOutput(a, b)) {
        await session.release();
        session = gpu; gpu = null; backend = 'webgpu';
      }
    } catch (err) {
      console.warn('skis: WebGPU では動かないので wasm を使います', err);
    } finally {
      if (gpu) { try { await gpu.release(); } catch { /* 無視 */ } }
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const threads = backend === 'wasm' ? (self.crossOriginIsolated ? (ort.env.wasm.numThreads || 1) : 1) : 0;
  return {
    session, canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }), input: session.inputNames[0],
    size, backend, threads, quantized: info.quantized, buf, x: new Float32Array(3 * size * size),
  };
}

/** WebGPU が途中で失敗したら wasm に切り替える */
async function runModel(model, tensor) {
  try {
    return await model.session.run({ [model.input]: tensor });
  } catch (err) {
    if (model.backend !== 'webgpu') throw err;
    console.warn('skis: WebGPU が失敗したので wasm に切り替えます', err);
    model.session = await ort.InferenceSession.create(model.buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    model.input = model.session.inputNames[0];
    model.backend = 'wasm';
    return model.session.run({ [model.input]: tensor });
  }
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
  const SIZE = model.size;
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
  const x = model.x;
  for (let i = 0; i < n; i++) {
    x[i] = px[4 * i] / 255; x[n + i] = px[4 * i + 1] / 255; x[2 * n + i] = px[4 * i + 2] / 255;
  }
  const out = await runModel(model, new ort.Tensor('float32', x, [1, 3, SIZE, SIZE]));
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
