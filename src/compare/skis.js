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
 *     試すのは本物の GPU があり、モデルが量子化なし・大きさ固定のときだけ。読み込み時に決まった模様の入力を、
 *     解析の最初のコマで本物の入力を、WebGPU と wasm の両方にかけて出力を比べ、合わなければ（または失敗すれば）
 *     wasm に戻す。?webgpu=any なら CPU で真似た GPU でも試す（動作の確かめ用。とても遅い）。
 *     ?webgpu=cpu なら GPU は使わない（同じ機械で CPU の時間を測る用）。
 *     ?webgpu= のときは、解析の後に計算の場所・比べた差・1 コマの時間を画面に出す（skiReport）。
 *     （onnxruntime-web 1.19.2 の WebGPU は Softmax を最後の軸でしか計算できないので、
 *       DFL の Softmax を分解したモデル（*-webgpu.onnx）でないと失敗して wasm に戻る）
 *   ・wasm：ふつうはこちら。ページが crossOriginIsolated なら複数スレッド（onnxruntime-web の既定の数）。
 *     GitHub Pages はヘッダを付けられないので、そのままでは 1 スレッド。
 */

const ORT_VERSION = '1.19.2';
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const DYNAMIC_SIZE = 480;   // 入力の大きさが決まっていないモデルのとき

let ort = null;
let ortBundle = null;       // 'wasm' | 'webgpu'（ページで一度だけ読む）
const SKI_MIN_SCORE = 0.005;  // 板を出す点数の下限（これより低い候補しかなければ、このコマの板はなし）
let gpuLabel = '';          // 使う GPU の名前（試験の結果に出す）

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

/**
 * アドレスの ?webgpu= の値。'1'：本物の GPU があれば試す。'any'：CPU で真似た GPU でも試す（動作の確かめ用。とても遅い）。
 * 'cpu'：GPU は使わず、試験の結果だけ出す（GPU と時間を比べる用）。それ以外は null（WebGPU は使わない）
 */
export function webgpuMode(search) {
  try {
    const v = new URLSearchParams(search).get('webgpu');
    return v === '1' ? 'gpu' : v === 'any' ? 'any' : v === 'cpu' ? 'cpu' : null;
  } catch { return null; }
}

/** アダプタが使えるか。CPU で真似た GPU（SwiftShader など）は wasm より遅いので、'any' のときだけ使う */
export function adapterOk(ad, mode) {
  if (!ad || !mode || mode === 'cpu') return false;
  if (mode === 'any') return true;
  const info = ad.info || {};
  if (ad.isFallbackAdapter || info.isFallbackAdapter) return false;
  if (/swiftshader/i.test(`${info.vendor} ${info.architecture} ${info.description}`)) return false;
  return true;
}

/** WebGPU のアダプタ。使えなければ { adapter: null, note: 理由 } */
export async function gpuAdapter(gpu, mode) {
  if (!gpu) return { adapter: null, note: 'このブラウザでは WebGPU が使えません' };
  try {
    const ad = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!ad) return { adapter: null, note: 'GPU が見つかりません' };
    if (!adapterOk(ad, mode)) return { adapter: null, note: 'GPU が CPU で真似たもの（遅い）なので使いません' };
    return { adapter: ad, note: '' };
  } catch { return { adapter: null, note: 'GPU が見つかりません' }; }
}

/** アダプタの名前（試験の結果に出す。例：「apple metal-3」） */
export function gpuName(ad) {
  const i = (ad && ad.info) || {};
  return [i.vendor, i.architecture, i.description].filter(Boolean).join(' ') || '?';
}

/** WebGPU を試せないモデル・状態なら理由を返す（試せるなら ''）。cpuOnly：wasm だけの onnxruntime-web をもう読んだ */
export function gpuSkipReason(info, cpuOnly, mode) {
  if (mode === 'cpu') return '比べる用に CPU だけで計算します';
  if (cpuOnly) return '前に読んだモデルで CPU に決まったので使いません（ページを読み直してください）';
  if (info.quantized) return '量子化したモデルなので使いません（*-webgpu.onnx を選んでください）';
  if (!info.size) return '入力の大きさが決まっていないモデルなので使いません';
  return '';
}

async function loadOrt(want) {
  if (ort) return;
  const file = want === 'webgpu' ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs';
  ort = await import(`${ORT_BASE}${file}`);
  ort.env.wasm.wasmPaths = ORT_BASE;
  ortBundle = want;
}

/** 決まった模様の入力（読み込み時の確かめ用） */
function testInput(o, size) {
  const n = size * size, x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / size), c = i % size;
    const v = 0.5 + 0.25 * Math.sin(r / 23) * Math.cos(c / 17);
    x[i] = v; x[n + i] = 1 - v; x[2 * n + i] = (r ^ c) % 7 / 7;
  }
  return new o.Tensor('float32', x, [1, 3, size, size]);
}

/**
 * 2 つの出力 [1, 17, N] の差。座標（画素）と点数（0〜1）に分けて、平均と最大を返す。
 * ok：同じとみなせるか（座標は平均 0.5・最大 2 画素まで、点数は平均 0.002・最大 0.02 まで）
 * 平均と NaN はすべての候補で見る。最大は、どちらかの点数が板を出す下限（SKI_MIN_SCORE）以上の候補だけで見る
 * （点数がほぼ 0 のごみの候補は使わないので、そこの差で GPU を弾かないように）
 * （CPU で真似た GPU（SwiftShader）での差は、画像 40 枚で座標が最大 0.002 画素、点数が最大 0.000004 だった。
 *   本物の GPU での差はまだ測っていないので、この幅はゆとりを大きく取ってある）
 */
export function outputDiff(a, b) {
  const bad = { ok: false, meanXY: NaN, maxXY: NaN, meanScore: NaN, maxScore: NaN };
  if (!a || !b || !a.dims || !b.dims || a.dims.length !== 3 || a.dims.join() !== b.dims.join()) return bad;
  const [, C, N] = a.dims, d1 = a.data, d2 = b.data;
  if (C < 17 || !N || d1.length !== C * N || d2.length !== C * N) return bad;
  let sxy = 0, nxy = 0, mxy = 0, ssc = 0, nsc = 0, msc = 0;
  for (let r = 0; r < C; r++) {
    const isScore = r === 4 || (r >= 5 && (r - 5) % 3 === 2);
    for (let j = 0; j < N; j++) {
      const d = Math.abs(d1[r * N + j] - d2[r * N + j]);
      if (!Number.isFinite(d)) return bad;
      const use = d1[4 * N + j] >= SKI_MIN_SCORE || d2[4 * N + j] >= SKI_MIN_SCORE;
      if (isScore) { ssc += d; nsc++; if (use && d > msc) msc = d; } else { sxy += d; nxy++; if (use && d > mxy) mxy = d; }
    }
  }
  const out = { meanXY: sxy / nxy, maxXY: mxy, meanScore: ssc / nsc, maxScore: msc };
  out.ok = out.meanXY < 0.5 && out.maxXY < 2 && out.meanScore < 0.002 && out.maxScore < 0.02;
  return out;
}

async function release(s) { if (s) { try { await s.release(); } catch { /* 無視 */ } } }

/**
 * wasm で準備し、useGpu なら WebGPU も作って同じ入力で比べる。合えば WebGPU を使う。
 * 合っても wasm は最初の本物のコマでもう一度比べるまで残す（cpu）。
 * o は onnxruntime-web（試験ではまねもの）。戻り値：{ session, backend, cpu, check, note }
 */
export async function pickBackend(o, buf, size, useGpu) {
  const opts = { graphOptimizationLevel: 'all' };
  const session = await o.InferenceSession.create(buf, { ...opts, executionProviders: ['wasm'] });
  if (!useGpu) return { session, backend: 'wasm', cpu: null, check: null, note: '' };
  let gpu = null;
  try {
    gpu = await o.InferenceSession.create(buf, { ...opts, executionProviders: ['webgpu'] });
    const x = testInput(o, size);
    const a = (await gpu.run({ [gpu.inputNames[0]]: x }))[gpu.outputNames[0]];
    const b = (await session.run({ [session.inputNames[0]]: x }))[session.outputNames[0]];
    const check = outputDiff(a, b);
    if (check.ok) return { session: gpu, backend: 'webgpu', cpu: session, check, note: '' };
    await release(gpu);
    return { session, backend: 'wasm', cpu: null, check, note: 'WebGPU の出力が CPU と合わないので使いません' };
  } catch (err) {
    console.warn('skis: WebGPU では動かないので wasm を使います', err);
    await release(gpu);
    return { session, backend: 'wasm', cpu: null, check: null, note: 'WebGPU では動かないので使いません' };
  }
}

/** 手元のモデルファイル（.onnx）から推論の準備をする */
export async function loadSkiModel(file) {
  const t0 = performance.now();
  const buf = new Uint8Array(await file.arrayBuffer());
  let info = { size: null, quantized: false };
  try { info = inspectOnnx(buf); } catch { /* 読めなければ既定の大きさで試す */ }
  const size = info.size || DYNAMIC_SIZE;

  // WebGPU を試すのは：?webgpu=1 のときに、量子化なし・大きさ固定のモデルで、本物の GPU があるとき
  // （どちらの onnxruntime-web を読むかは、ページで最初に読むモデルで決まる）
  const mode = webgpuMode(location.search);
  let note = '';
  let adapter = null;
  if (mode) {
    note = gpuSkipReason(info, !!ort && ortBundle !== 'webgpu', mode);
    if (!note && !ort) ({ adapter, note } = await gpuAdapter(navigator.gpu, mode));
  }
  await loadOrt(adapter ? 'webgpu' : 'wasm');
  if (adapter && ort.env.webgpu) { ort.env.webgpu.adapter = adapter; gpuLabel = gpuName(adapter); }
  const useGpu = !!(mode && !note && ortBundle === 'webgpu' && ort.env.webgpu && ort.env.webgpu.adapter);
  const p = await pickBackend(ort, buf, size, useGpu);

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const threads = p.backend === 'wasm' ? (globalThis.crossOriginIsolated ? (ort.env.wasm.numThreads || 1) : 1) : 0;
  return {
    session: p.session, cpu: p.cpu, canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }), input: p.session.inputNames[0],
    size, backend: p.backend, threads, quantized: info.quantized, buf, x: new Float32Array(3 * size * size),
    trial: !!mode, note: note || p.note, check: p.check, frameCheck: null, runs: 0, runMs: 0,
    gpu: p.backend === 'webgpu' ? gpuLabel : '', loadMs: performance.now() - t0,
  };
}

/** モデルのメモリを返す */
export async function releaseSkiModel(model) {
  if (!model) return;
  await release(model.cpu); model.cpu = null;
  await release(model.session);
}

/** WebGPU をやめて wasm に切り替える */
async function toWasm(model, o, note) {
  const old = model.session;
  model.session = model.cpu || await o.InferenceSession.create(model.buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  model.cpu = null;
  model.input = model.session.inputNames[0];
  model.backend = 'wasm';
  model.threads = globalThis.crossOriginIsolated ? (o.env.wasm.numThreads || 1) : 1;
  model.note = note;
  if (old !== model.session) await release(old);
}

/**
 * モデルにかける。WebGPU のとき：最初のコマは wasm にもかけて比べ、合わなければ wasm に切り替える。
 * 途中で失敗したときも wasm に切り替える。o は onnxruntime-web（試験ではまねもの）
 */
export async function runModel(model, tensor, o = ort) {
  const t0 = performance.now();
  let out, checked = false;
  if (model.backend !== 'webgpu') {
    out = await model.session.run({ [model.input]: tensor });
  } else {
    try {
      out = await model.session.run({ [model.input]: tensor });
      if (model.cpu) {
        checked = true;
        const ref = await model.cpu.run({ [model.cpu.inputNames[0]]: tensor });
        const name = model.session.outputNames[0];
        model.frameCheck = outputDiff(out[name], ref[model.cpu.outputNames[0]]);
        if (model.frameCheck.ok) {
          const cpu = model.cpu; model.cpu = null; await release(cpu);
        } else {
          console.warn('skis: 本物のコマで WebGPU と wasm の出力が合わないので wasm に切り替えます', model.frameCheck);
          await toWasm(model, o, '本物のコマで WebGPU の出力が CPU と合わないので、CPU に切り替えました');
          out = ref;
        }
      }
    } catch (err) {
      console.warn('skis: WebGPU が失敗したので wasm に切り替えます', err);
      await toWasm(model, o, 'WebGPU が途中で失敗したので、CPU に切り替えました');
      out = await model.session.run({ [model.input]: tensor });
    }
  }
  if (!checked) { model.runs++; model.runMs += performance.now() - t0; }   // 比べたコマは時間に入れない
  return out;
}

/** 試験用（?webgpu=）の結果の一行。送ってもらう数字 */
export function skiReport(model) {
  if (!model || !model.trial) return '';
  const f = (v, k) => (Number.isFinite(v) ? v.toPrecision(k) : '-');
  const c = (d) => (d ? `座標の差 平均 ${f(d.meanXY, 2)}・最大 ${f(d.maxXY, 2)} 画素、点数の差 最大 ${f(d.maxScore, 2)}` : '-');
  const where = model.backend === 'webgpu' ? `WebGPU（${model.gpu || '?'}）` : `wasm・${model.threads} スレッド`;
  const ms = model.runs ? `${Math.round(model.runMs / model.runs)} ms（${model.runs} コマ）` : '-';
  const load = Number.isFinite(model.loadMs) ? `${(model.loadMs / 1000).toFixed(1)} 秒` : '-';
  return `［試験］計算：${where}／入力 ${model.size}／読み込み：${load}／読み込み時の比較：${c(model.check)}／最初のコマの比較：${c(model.frameCheck)}／1 コマ平均：${ms}${model.note ? `／${model.note}` : ''}`;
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
  if (C < 17 || best < SKI_MIN_SCORE) return null;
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
