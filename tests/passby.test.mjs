// passby.js（正面・背中の区間分け）と、segmentTurns の切り替えの時刻の試験。
// 骨格は作り物（実際の動画は使わない）。
// 動かし方（リポジトリの一番上で）：node --test tests/passby.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { viewSegments, facingEvidence, backShare } from '../src/compare/passby.js';
import { segmentTurns } from '../src/compare/analysis.js';

const FPS = 30;
/** 1 コマの骨格。front なら人の左肩・左腰が画面の右（正面から撮った姿）、そうでなければ逆（背中） */
function kp(front, vis = 0.9) {
  const s = front ? 1 : -1;
  return {
    lsh: [100 + 20 * s, 100, vis], rsh: [100 - 20 * s, 100, vis],
    lhip: [100 + 15 * s, 160, vis], rhip: [100 - 15 * s, 160, vis],
  };
}
/** 区間の並び [[秒, 'F'|'B'|'-'], ...] からコマを作る（'-' は骨格なし） */
function makeFrames(parts) {
  const F = [];
  let t = 0;
  for (const [sec, v] of parts) {
    const n = Math.round(sec * FPS);
    for (let i = 0; i < n; i++, t += 1 / FPS) F.push({ t, kp: v === '-' ? null : kp(v === 'F') });
  }
  return F;
}
/** 決まった乱数で、1 コマずつ確率 p で左右を入れ替える */
function flip(F, p, seed = 7) {
  let s = seed;
  const r = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return F.map((f) => {
    if (!f.kp || r() >= p) return f;
    const k = { ...f.kp };
    [k.lsh, k.rsh] = [k.rsh, k.lsh];
    [k.lhip, k.rhip] = [k.rhip, k.lhip];
    return { ...f, kp: k };
  });
}

test('1 コマの手がかり：正面 +1、背中 −1、見えない・真横は 0', () => {
  assert.equal(facingEvidence(kp(true)), 1);
  assert.equal(facingEvidence(kp(false)), -1);
  assert.equal(facingEvidence(null), 0);
  assert.equal(facingEvidence(kp(true, 0.1)), 0);
  const side = { lsh: [101, 100, 0.9], rsh: [100, 100, 0.9], lhip: [101, 160, 0.9], rhip: [100, 160, 0.9] };
  assert.equal(facingEvidence(side), 0);
});

test('ずっと正面：front、背中のコマなし', () => {
  const r = viewSegments(makeFrames([[10, 'F']]));
  assert.equal(r.kind, 'front');
  assert.equal(r.view.filter((x) => x < 0).length, 0);
  assert.equal(backShare(r), 0);
  assert.equal(r.tailBackS, 0);
});

test('正面 → 背中（通り過ぎる）：passby、通過の時刻は境目の近く', () => {
  const r = viewSegments(makeFrames([[8, 'F'], [6, 'B']]));
  assert.equal(r.kind, 'passby');
  assert.ok(Math.abs(r.passTime - 8) < 0.1, `passTime ${r.passTime}`);
  // 境目の前後 0.5 秒は不明
  const T = r.view.map((_, i) => i / FPS);
  r.view.forEach((v, i) => { if (Math.abs(T[i] - 8) < 0.45) assert.equal(v, 0); });
  assert.equal(r.view[0], 1);
  assert.equal(r.view[r.view.length - 1], -1);
});

test('足が切れて手がかりのない所をはさんでも、通過の時刻はそのまん中', () => {
  const r = viewSegments(makeFrames([[8, 'F'], [1, '-'], [6, 'B']]));
  assert.equal(r.kind, 'passby');
  assert.ok(Math.abs(r.passTime - 8.5) < 0.1, `passTime ${r.passTime}`);
  assert.ok(Math.abs(r.gap - 0.5) < 0.1, `gap ${r.gap}`);
});

test('1 コマずつの裏返し（20 %）では区間は変わらない', () => {
  const r = viewSegments(flip(makeFrames([[8, 'F'], [6, 'B']]), 0.2));
  assert.equal(r.kind, 'passby');
  assert.ok(Math.abs(r.passTime - 8) < 1.0);
  const f = viewSegments(flip(makeFrames([[10, 'F']]), 0.2));
  assert.equal(f.kind, 'front');
});

test('最後の短い背中（MIN_BACK_S 秒より短い）は区間にせず、tailBackS で返す', () => {
  const r = viewSegments(makeFrames([[8, 'F'], [1.5, 'B']]));
  assert.equal(r.kind, 'front');
  assert.ok(Math.abs(r.tailBackS - 1.5) < 0.1, `tailBackS ${r.tailBackS}`);
  // その部分のコマは背中としない
  assert.equal(r.view.filter((x) => x < 0).length, 0);
});

test('背中 → 正面（時間を逆に）は passby にしない', () => {
  const r = viewSegments(makeFrames([[6, 'B'], [8, 'F']]));
  assert.notEqual(r.kind, 'passby');
  assert.equal(r.passTime, null);
});

test('手がかりがほとんどない：none、view はすべて 0', () => {
  const r = viewSegments(makeFrames([[0.5, 'F'], [5, '-']]));
  assert.equal(r.kind, 'none');
  assert.ok(r.view.every((x) => x === 0));
});

test('segmentTurns：切り替えの時刻はコマの間に置き、位相はそこから測る', () => {
  const n = 6 * FPS, period = 2.0;   // 1 ターン 1 秒
  // 0 を通る時刻がコマの間（1/4 コマずらす）に来るようにする
  const off = 0.25 / FPS;
  const T = Array.from({ length: n }, (_, i) => i / FPS);
  const lean = T.map((t) => 20 * Math.sin(2 * Math.PI * (t - off) / period));
  const valid = T.map(() => true);
  const seg = segmentTurns(T, lean, valid);
  assert.equal(seg.times.length, seg.transitions.length);
  assert.ok(seg.times.length >= 4);
  seg.times.forEach((tz, k) => {
    const i = seg.transitions[k];
    assert.ok(tz >= T[i - 1] && tz <= T[i], '切り替えの時刻は前後 2 コマのあいだ');
    // 本当の 0 の時刻（off ＋ 半周期の整数倍）に近い（ならしの影響で 1 コマ以内）
    const tTrue = off + Math.round((tz - off) / (period / 2)) * (period / 2);
    assert.ok(Math.abs(tz - tTrue) < 1 / FPS, `times ${tz} vs ${tTrue}`);
  });
  // 位相は 0〜1 で、切り替えの直後のコマでは小さい
  const ph = seg.phase.filter(Number.isFinite);
  assert.ok(ph.length > 0);
  assert.ok(ph.every((x) => x >= 0 && x < 1));
  const i1 = seg.transitions[1];
  assert.ok(seg.phase[i1] >= 0 && seg.phase[i1] < 1.5 / FPS / (period / 2));
});
