// skis.js の WebGPU まわり（選び方・出力の比べ方・wasm に戻す流れ）の試験。
// onnxruntime-web と GPU はまねもので置き換える（ネットにも GPU にもつながない）。
// 動かし方（リポジトリの一番上で）：node --test tests/skis-webgpu.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { webgpuMode, adapterOk, gpuAdapter, gpuSkipReason, gpuName, outputDiff, pickBackend, runModel, skiReport } from '../src/compare/skis.js';

const N = 50;                                   // 候補の数（本物は 4725 など）
/** 出力 [1, 17, N] を作る。座標は 0〜400 画素、点数は 0〜1 */
function makeOut(seed = 0) {
  const d = new Float32Array(17 * N);
  for (let r = 0; r < 17; r++) {
    const isScore = r === 4 || (r >= 5 && (r - 5) % 3 === 2);
    for (let j = 0; j < N; j++) d[r * N + j] = isScore ? ((j * 7 + r + seed) % 10) / 10 : (j * 13 + r * 5 + seed) % 400;
  }
  return { dims: [1, 17, N], data: d };
}
const copy = (y) => ({ dims: y.dims.slice(), data: Float32Array.from(y.data) });

/**
 * onnxruntime-web のまねもの。
 * gpu.create：'ok' | 'fail'。gpu.bad(x, k)：k 回目の run の出力をずらすか。gpu.failAt：この回の run で投げる
 */
function mockOrt(gpu = {}) {
  const log = { created: [], released: [] };
  class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
  let k = 0;
  const InferenceSession = {
    async create(buf, opts) {
      const ep = opts.executionProviders[0];
      if (ep === 'webgpu' && gpu.create === 'fail') throw new Error('mock: webgpu create failed');
      const s = {
        ep, inputNames: ['images'], outputNames: ['output0'],
        async run(feeds) {
          const x = feeds.images;
          assert.ok(x && x.dims, 'input tensor');
          const y = makeOut();
          if (ep === 'webgpu') {
            k++;
            if (gpu.failAt === k) throw new Error('mock: webgpu run failed');
            if (gpu.bad && gpu.bad(x, k)) y.data[4 * N + 3] += 0.3;      // 点数を 1 か所だけずらす
          }
          return { output0: y };
        },
        async release() { log.released.push(ep); },
      };
      log.created.push(ep);
      return s;
    },
  };
  return { Tensor, InferenceSession, env: { wasm: { numThreads: 0 }, webgpu: {} }, log };
}
const input = (o) => new o.Tensor('float32', new Float32Array(3 * 8 * 8), [1, 3, 8, 8]);

test('webgpuMode：?webgpu=1 / any だけ', () => {
  assert.equal(webgpuMode('?webgpu=1'), 'gpu');
  assert.equal(webgpuMode('?a=2&webgpu=any'), 'any');
  assert.equal(webgpuMode(''), null);
  assert.equal(webgpuMode('?webgpu=0'), null);
  assert.equal(webgpuMode('?webgpu=true'), null);
  assert.equal(webgpuMode('?webgpu=cpu'), 'cpu');
});

test('adapterOk：CPU で真似た GPU は any のときだけ', () => {
  const real = { info: { vendor: 'apple', architecture: 'metal-3', description: '' } };
  const sw = { info: { vendor: 'google', architecture: 'swiftshader', description: '' } };
  const fb = { isFallbackAdapter: true, info: {} };
  const fb2 = { info: { isFallbackAdapter: true } };
  assert.equal(adapterOk(real, 'gpu'), true);
  assert.equal(adapterOk(sw, 'gpu'), false);
  assert.equal(adapterOk(fb, 'gpu'), false);
  assert.equal(adapterOk(fb2, 'gpu'), false);
  assert.equal(adapterOk(sw, 'any'), true);
  assert.equal(adapterOk(null, 'any'), false);
  assert.equal(adapterOk(real, null), false);
  assert.equal(adapterOk(real, 'cpu'), false);
  assert.equal(gpuName(real), 'apple metal-3');
  assert.equal(gpuName({}), '?');
});

test('gpuAdapter：理由つきで null を返す', async () => {
  assert.equal((await gpuAdapter(undefined, 'gpu')).adapter, null);
  assert.equal((await gpuAdapter({ requestAdapter: async () => null }, 'gpu')).adapter, null);
  assert.equal((await gpuAdapter({ requestAdapter: async () => { throw new Error('x'); } }, 'gpu')).adapter, null);
  const sw = { info: { vendor: 'google', architecture: 'swiftshader' } };
  const r1 = await gpuAdapter({ requestAdapter: async () => sw }, 'gpu');
  assert.equal(r1.adapter, null); assert.match(r1.note, /真似/);
  assert.equal((await gpuAdapter({ requestAdapter: async () => sw }, 'any')).adapter, sw);
});

test('gpuSkipReason：量子化・大きさ不定・wasm 版をもう読んだ・cpu', () => {
  assert.equal(gpuSkipReason({ quantized: false, size: 480 }, false), '');
  assert.match(gpuSkipReason({ quantized: true, size: 480 }, false), /量子化/);
  assert.match(gpuSkipReason({ quantized: false, size: null }, false), /大きさ/);
  assert.match(gpuSkipReason({ quantized: false, size: 480 }, true), /読み直/);
  assert.match(gpuSkipReason({ quantized: false, size: 480 }, false, 'cpu'), /CPU だけ/);
});

test('outputDiff：同じ・小さな差は ok、1 か所だけの大きな差や NaN は ng', () => {
  const a = makeOut();
  let d = outputDiff(a, copy(a));
  assert.equal(d.ok, true); assert.equal(d.maxXY, 0);
  const b = copy(a); for (let i = 0; i < b.data.length; i++) b.data[i] += 1e-4;
  assert.equal(outputDiff(a, b).ok, true);
  const c = copy(a); c.data[5 * N + 2] += 5;                 // 先端の x が 1 か所だけ 5 画素ずれる（平均では見えない）
  d = outputDiff(a, c);
  assert.ok(d.meanXY < 1, '平均だけなら前の決まりでは通っていた');
  assert.equal(d.ok, false);
  const e = copy(a); e.data[4 * N + 1] += 0.05;              // 点数が 1 か所だけ 0.05 ずれる
  assert.equal(outputDiff(a, e).ok, false);
  // 点数が 0 のごみの候補（j=8）だけの大きな差は、最大の判定に入れない（平均には入る）
  assert.equal(a.data[4 * N + 8], 0);
  const g = copy(a); g.data[5 * N + 8] += 5;
  assert.equal(outputDiff(a, g).ok, true);
  const f = copy(a); f.data[0] = NaN;
  assert.equal(outputDiff(a, f).ok, false);
  assert.equal(outputDiff(a, { dims: [1, 17, N - 1], data: a.data.subarray(0, 17 * (N - 1)) }).ok, false);
  assert.equal(outputDiff(a, null).ok, false);
  assert.equal(outputDiff({ dims: [1, 5, 2], data: new Float32Array(10) }, { dims: [1, 5, 2], data: new Float32Array(10) }).ok, false);
});

test('pickBackend：useGpu=false なら wasm だけ', async () => {
  const o = mockOrt();
  const p = await pickBackend(o, new Uint8Array(1), 8, false);
  assert.equal(p.backend, 'wasm'); assert.deepEqual(o.log.created, ['wasm']);
});

test('pickBackend：WebGPU が作れなければ wasm（理由つき）', async () => {
  const o = mockOrt({ create: 'fail' });
  const warn = console.warn; console.warn = () => {};
  const p = await pickBackend(o, new Uint8Array(1), 8, true);
  console.warn = warn;
  assert.equal(p.backend, 'wasm'); assert.match(p.note, /動かない/); assert.equal(p.cpu, null);
});

test('pickBackend：出力が合わなければ wasm、WebGPU は返す', async () => {
  const o = mockOrt({ bad: () => true });
  const p = await pickBackend(o, new Uint8Array(1), 8, true);
  assert.equal(p.backend, 'wasm'); assert.equal(p.check.ok, false); assert.deepEqual(o.log.released, ['webgpu']);
});

test('pickBackend：合えば WebGPU、wasm は最初のコマまで残す', async () => {
  const o = mockOrt();
  const p = await pickBackend(o, new Uint8Array(1), 8, true);
  assert.equal(p.backend, 'webgpu'); assert.equal(p.check.ok, true); assert.equal(p.cpu.ep, 'wasm'); assert.deepEqual(o.log.released, []);
});

async function gpuModel(o) {
  const p = await pickBackend(o, new Uint8Array(1), 8, true);
  return { ...p, input: p.session.inputNames[0], buf: new Uint8Array(1), trial: true, runs: 0, runMs: 0, frameCheck: null, threads: 0 };
}

test('runModel：最初のコマも合えば WebGPU のまま、wasm を返す', async () => {
  const o = mockOrt();
  const m = await gpuModel(o);
  await runModel(m, input(o), o);
  assert.equal(m.backend, 'webgpu'); assert.equal(m.frameCheck.ok, true); assert.equal(m.cpu, null);
  assert.deepEqual(o.log.released, ['wasm']);
  await runModel(m, input(o), o);
  assert.equal(m.runs, 1, '比べたコマは時間に入れない');
  assert.match(skiReport(m), /WebGPU/);
});

test('runModel：最初の本物のコマで合わなければ wasm に切り替え、wasm の出力を使う', async () => {
  const o = mockOrt({ bad: (x, k) => k >= 2 });           // 1 回目（決まった模様）は合い、本物のコマからずれる
  const m = await gpuModel(o);
  assert.equal(m.backend, 'webgpu');
  const warn = console.warn; console.warn = () => {};
  const out = await runModel(m, input(o), o);
  console.warn = warn;
  assert.equal(m.backend, 'wasm'); assert.equal(m.frameCheck.ok, false);
  assert.equal(outputDiff(out.output0, makeOut()).maxScore, 0, 'wasm の出力');
  assert.deepEqual(o.log.released, ['webgpu']);
  assert.match(skiReport(m), /切り替え/);
});

test('runModel：途中で WebGPU が失敗したら wasm を作り直して続ける', async () => {
  const o = mockOrt({ failAt: 3 });                       // 1：読み込み時、2：最初のコマ、3：失敗
  const m = await gpuModel(o);
  await runModel(m, input(o), o);
  assert.equal(m.backend, 'webgpu');
  const warn = console.warn; console.warn = () => {};
  const out = await runModel(m, input(o), o);
  console.warn = warn;
  assert.equal(m.backend, 'wasm'); assert.ok(out.output0);
  assert.deepEqual(o.log.created, ['wasm', 'webgpu', 'wasm']);
  assert.deepEqual(o.log.released, ['wasm', 'webgpu']);
});

test('runModel：最初のコマで WebGPU が失敗したら、残しておいた wasm を使う', async () => {
  const o = mockOrt({ failAt: 2 });
  const m = await gpuModel(o);
  const warn = console.warn; console.warn = () => {};
  const out = await runModel(m, input(o), o);
  console.warn = warn;
  assert.equal(m.backend, 'wasm'); assert.ok(out.output0);
  assert.deepEqual(o.log.created, ['wasm', 'webgpu'], 'wasm を作り直さない');
  assert.deepEqual(o.log.released, ['webgpu']);
});

test('runModel：wasm のときはそのまま', async () => {
  const o = mockOrt();
  const p = await pickBackend(o, new Uint8Array(1), 8, false);
  const m = { ...p, input: 'images', runs: 0, runMs: 0, trial: false };
  await runModel(m, input(o), o);
  assert.equal(m.runs, 1); assert.equal(skiReport(m), '');
});
