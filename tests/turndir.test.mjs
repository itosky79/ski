// ターンごとの左右（passby.js の turnDirections）と、まとめの左右の分け方の試験。
// 骨格は作り物（実際の動画は使わない）。通り過ぎる動画では、背中から撮った部分の画面の左右が逆になることを確かめる。
// 動かし方（リポジトリの一番上で）：node --test tests/turndir.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { viewSegments, turnDirections, turnName, outerLeg, viewStatusText } from '../src/compare/passby.js';
import { buildTrack, measures, segmentTurns, summarize } from '../src/compare/analysis.js';

const FPS = 30;
/**
 * 全身の骨格 1 コマ。lean は画面の上の体の傾き [deg]（画面の右へ倒れると +）。
 * view：'F' 正面（人の左が画面の右）／'B' 背中（人の左が画面の左）／'-' 骨格なし
 */
function body(lean, view) {
  if (view === '-') return null;
  const s = view === 'F' ? 1 : -1, r = lean * Math.PI / 180, v = 0.9;
  const at = (h, dx) => [200 + h * Math.sin(r) + dx, 400 - h * Math.cos(r), v];
  return {
    nose: at(170, 0), lsh: at(140, 22 * s), rsh: at(140, -22 * s), lel: at(110, 26 * s), rel: at(110, -26 * s),
    lwr: at(85, 30 * s), rwr: at(85, -30 * s), lhip: at(80, 14 * s), rhip: at(80, -14 * s),
    lkn: at(40, 12 * s), rkn: at(40, -12 * s), lan: at(0, 10 * s), ran: at(0, -10 * s),
  };
}
/** 1 ターン 1 秒（傾きの周期 2 秒）。parts は [[秒, 'F'|'B'|'-'], ...] */
function clip(parts, phase0 = 0.25) {
  const F = []; let t = 0;
  for (const [sec, v] of parts) {
    const n = Math.round(sec * FPS);
    for (let i = 0; i < n; i++, t += 1 / FPS) F.push({ t, kp: body(25 * Math.sin(Math.PI * (t - phase0)), v) });
  }
  return F;
}
function run(frames) {
  const tr = buildTrack(frames);
  const lean = tr.P.map((p, i) => (tr.valid[i] ? measures(p).lean : NaN));
  const seg = segmentTurns(tr.T, lean, tr.valid, tr.cuts);
  const vs = viewSegments(frames);
  return { tr, seg, vs, td: turnDirections(tr.T, seg, vs.view, vs.bounds) };
}

test('名前：+1 左ターン（右脚が外）、−1 右ターン（左脚が外）、0 左右不明', () => {
  assert.equal(turnName(1), '左ターン'); assert.equal(outerLeg(1), '右脚が外');
  assert.equal(turnName(-1), '右ターン'); assert.equal(outerLeg(-1), '左脚が外');
  assert.equal(turnName(0), '左右不明のターン'); assert.equal(outerLeg(0), '');
});

test('ずっと正面：画面の右へ傾くターンが左ターン、左右が交互', () => {
  const { td, vs } = run(clip([[10, 'F']]));
  assert.equal(vs.kind, 'front');
  assert.ok(td.turns.length >= 6);
  for (const t of td.turns) assert.equal(t.dir, t.sign);
  for (let k = 1; k < td.turns.length; k++) assert.notEqual(td.turns[k].dir, td.turns[k - 1].dir);
});

test('ずっと背中：画面の右へ傾くターンが右ターン', () => {
  const { td, vs } = run(clip([[10, 'B']]));
  assert.equal(vs.kind, 'back');
  assert.ok(td.turns.length >= 6);
  for (const t of td.turns) assert.equal(t.dir, -t.sign);
});

test('通り過ぎる動画：通過の前後で、同じ画面の向きの名前が逆になり、通過をまたぐターンは不明', () => {
  // 正面 8 秒 → 足が切れる 0.6 秒 → 背中 8 秒
  const { td, vs } = run(clip([[8, 'F'], [0.6, '-'], [8, 'B']]));
  assert.equal(vs.kind, 'passby');
  const front = td.turns.filter((t) => t.t1 < vs.bounds[0].ta);
  const back = td.turns.filter((t) => t.t0 > vs.bounds[0].tb + 0.6);
  assert.ok(front.length >= 4 && back.length >= 4, `${front.length} ${back.length}`);
  for (const t of front) assert.equal(t.dir, t.sign, `前 ${t.t0}`);
  for (const t of back) assert.equal(t.dir, -t.sign, `後 ${t.t0}`);
  // 同じ画面の向き（sign +1）でも、前は左ターン・後は右ターン
  assert.ok(front.some((t) => t.sign > 0 && t.dir > 0));
  assert.ok(back.some((t) => t.sign > 0 && t.dir < 0));
  // 通過のあいだに重なるターンは不明
  for (const t of td.turns) {
    if (vs.bounds.some((g) => g.ta <= t.t1 && g.tb >= t.t0)) assert.equal(t.dir, 0);
  }
  // 向きの分かる続いたターンは左右が交互
  for (let k = 1; k < td.turns.length; k++) {
    const a = td.turns[k - 1], b = td.turns[k];
    if (a.dir && b.dir && Math.abs(b.t0 - a.t1) < 0.1) assert.notEqual(a.dir, b.dir);
  }
});

test('turnDirections：正面と背中のコマが混ざるターンと、向きの分からないターンは 0', () => {
  const T = Array.from({ length: 90 }, (_, i) => i / FPS);
  const seg = { transitions: [0, 30, 60, 89], times: [0, 1, 2, 2.97], phase: T.map(() => 0.5), sign: T.map((t) => (t < 1 ? 1 : t < 2 ? -1 : 1)) };
  const fv = T.map((t) => (t < 1 ? 1 : t < 1.5 ? 1 : t < 2 ? -1 : 0));
  const { turns, dir } = turnDirections(T, seg, fv);
  assert.deepEqual(turns.map((t) => [t.dir, t.why]), [[1, ''], [0, 'straddle'], [0, 'unknown']]);
  assert.equal(dir[10], 1); assert.equal(dir[40], 0); assert.equal(dir[70], 0);
  // 通過のあいだ（gaps）に重なれば、向きがそろっていても不明
  const g = turnDirections(T, seg, T.map(() => 1), [{ ta: 0.4, tb: 0.6 }]);
  assert.equal(g.turns[0].why, 'straddle');
  assert.equal(g.turns[1].dir, -1);
});

test('summarize（by: turn）：左右の比べは人から見た向きで分け、不明のコマは左右の比べに入れない', () => {
  // 左ターンは肩のラインが 20°、右ターンは 5°。画面の向き（sgn）は前半と後半で逆にしてある
  const rec = [];
  const add = (sgn, turn, sh, n) => { for (let i = 0; i < n; i++) rec.push({ ph: 0.3 + 0.4 * i / n, sgn, turn, you: { angu: 10, incl: 30, shoulder: sh, hip: 0 }, model: { angu: 10, incl: 30, shoulder: 10, hip: 0 } }); };
  add(1, 1, 20, 20); add(-1, -1, 5, 20);    // 正面：画面の右へ傾く＝左ターン
  add(-1, 1, 20, 20); add(1, -1, 5, 20);    // 背中：画面の左へ傾く＝左ターン
  add(1, 0, -40, 20);                        // 不明（入れると左右の差が崩れる値）
  const s = summarize(rec, turnName, { by: 'turn' });
  const line = s.items.find((x) => x.includes('肩のライン'));
  assert.ok(line, s.items.join('\n'));
  assert.ok(line.includes('右ターンのほうが小さい'), line);
  assert.ok(line.includes('左ターン 20°') && line.includes('右ターン 5°'), line);
  // 画面の向きで分けると、左右が混ざって差が見えなくなる（以前の分け方）
  const old = summarize(rec.filter((r) => r.turn !== 0), (g) => String(g));
  assert.ok(!old.items.some((x) => x.includes('肩のライン')));
});

test('最後の正面の区間に飲み込まれた背中（hiddenBack）：kind は front のまま、その部分のコマは向き不明', () => {
  // 正面 8 秒 → 背中 1.2 秒 → 左右を取り違えた（正面に見える）1 秒
  const F = clip([[8, 'F'], [1.2, 'B'], [1.0, 'F']]);
  const vs = viewSegments(F);
  assert.equal(vs.kind, 'front');
  assert.equal(vs.tailBackS, 0);
  assert.ok(vs.hiddenBack && Math.abs(vs.hiddenBack.t0 - 8) < 0.1, JSON.stringify(vs.hiddenBack));
  F.forEach((f, i) => { if (f.t > 7.55) assert.equal(vs.view[i], 0); else if (f.t < 7.45) assert.equal(vs.view[i], 1); });
  assert.ok(viewStatusText(vs, { t: null, src: null }, []).includes('背中から撮ったらしい部分'));
  // 正面だけ（短い裏返しのみ）では出ない
  const G = clip([[8, 'F'], [0.4, 'B'], [3, 'F']]);
  assert.equal(viewSegments(G).hiddenBack, null);
});

test('viewStatusText：通り過ぎる動画・正面・手がかりなし', () => {
  const { vs, td } = run(clip([[8, 'F'], [0.6, '-'], [8, 'B']]));
  const t = viewStatusText(vs, { t: vs.passTime, src: 'auto' }, td.turns);
  assert.ok(t.includes('通り過ぎる') && t.includes('左右が逆'), t);
  assert.match(t, /左ターン \d+・右ターン \d+/);
  const off = viewStatusText(vs, { t: null, src: null }, td.turns, true);
  assert.ok(off.includes('自動の見積もりを使っていない'), off);
  const user = viewStatusText(vs, { t: 8.3, src: 'user' }, td.turns);
  assert.ok(user.includes('8.3 秒（入れた時刻）'), user);
  const f = run(clip([[10, 'F']]));
  assert.ok(viewStatusText(f.vs, { t: null, src: null }, f.td.turns).includes('ずっと正面'));
  assert.ok(viewStatusText(viewSegments([{ t: 0, kp: null }, { t: 1, kp: null }]), { t: null, src: null }, []).includes('決めていません'));
});
