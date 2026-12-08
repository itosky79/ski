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
/** 1 ターン per 秒（傾きの周期 2 × per 秒、ふだんは 1 秒）。parts は [[秒, 'F'|'B'|'-'], ...]。truth は作ったときの向き */
function clip(parts, phase0 = 0.25, per = 1) {
  const F = []; let t = 0;
  for (const [sec, v] of parts) {
    const n = Math.round(sec * FPS);
    for (let i = 0; i < n; i++, t += 1 / FPS) F.push({ t, kp: body(25 * Math.sin(Math.PI * (t - phase0) / per), v), truth: v });
  }
  return F;
}
function run(frames) {
  const tr = buildTrack(frames);
  const lean = tr.P.map((p, i) => (tr.valid[i] ? measures(p).lean : NaN));
  const seg = segmentTurns(tr.T, lean, tr.valid, tr.cuts);
  const vs = viewSegments(frames);
  return { tr, seg, vs, td: turnDirections(tr.T, seg, vs.view, vs.gaps) };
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

test('正面だけの動画の途中で 1 秒ほど左右を取り違えても、後ろに正面が長く続けば hiddenBack にしない', () => {
  for (const parts of [[[5, 'F'], [1.0, 'B'], [10, 'F']], [[3, 'F'], [0.9, 'B'], [12, 'F']]]) {
    const { vs, td } = run(clip(parts));
    assert.equal(vs.kind, 'front');
    assert.equal(vs.hiddenBack, null);
    // 取り違えた部分のターン以外は名前が付く（不明は多くても 1 つ）
    assert.ok(td.turns.filter((t) => !t.dir).length <= 1, td.turns.map((t) => t.dir).join(','));
    assert.ok(!viewStatusText(vs, { t: null, src: null }, td.turns).includes('背中から撮ったらしい部分'));
  }
});

test('通過の直前から始まる動画（hiddenFront）：冒頭の正面の部分は向き不明、そこをまたぐターンも不明', () => {
  // 正面 0.9 秒 → 足が切れて 0.3 秒 → 背中 8 秒。正面の部分が短く区間にならないので kind は back
  const { vs, td } = run(clip([[0.9, 'F'], [0.3, '-'], [8, 'B']]));
  assert.equal(vs.kind, 'back');
  assert.ok(vs.hiddenFront && Math.abs(vs.hiddenFront.t1 - 1.2) < 0.1, JSON.stringify(vs.hiddenFront));
  vs.view.forEach((x, i) => { if (vs.ev[i] > 0) assert.equal(x, 0); });
  for (const t of td.turns) if (t.t0 < vs.hiddenFront.t1 - 0.05) assert.equal(t.dir, 0);
  for (const t of td.turns) if (t.t0 > 2) assert.equal(t.dir, -t.sign);
  assert.ok(viewStatusText(vs, { t: null, src: null }, td.turns).includes('正面から撮ったのかもしれない'));
  // 背中だけの動画では出ない（ページには限界の断り書きだけ出す）
  const b = run(clip([[10, 'B']]));
  assert.equal(b.vs.hiddenFront, null);
  assert.ok(viewStatusText(b.vs, { t: null, src: null }, b.td.turns).includes('通過の直前から始まる動画'));
});

test('hiddenFront：冒頭の正面の中に短い左右の取り違えがあっても、正面の部分を切り詰めない', () => {
  // 取り違え（背中に見える）0.25 秒 → 正面 1.0 秒 → 足が切れて 0.3 秒 → 背中 8 秒
  for (const parts of [[[0.25, 'B'], [1.0, 'F'], [0.3, '-'], [8, 'B']],
    [[0.5, 'F'], [0.3, 'B'], [0.6, 'F'], [0.3, '-'], [8, 'B']],
    [[0.5, 'B'], [0.5, 'F'], [0.3, '-'], [8, 'B']]]) {   // 取り違えが正面と同じ長さでも
    const { vs, td } = run(clip(parts));
    const tFront = parts.slice(0, -2).reduce((a, [sec]) => a + sec, 0);   // 正面の部分（と取り違え）の終わり
    assert.equal(vs.kind, 'back');
    assert.ok(vs.hiddenFront && Math.abs(vs.hiddenFront.t1 - (tFront + 0.3)) < 0.1, JSON.stringify(vs.hiddenFront));
    for (const t of td.turns) if (t.t0 < tFront) assert.equal(t.dir, 0, JSON.stringify(t));
    assert.ok(viewStatusText(vs, { t: null, src: null }, td.turns).includes(`約 ${vs.hiddenFront.t1.toFixed(1)} 秒までは正面`));
  }
  // 背中の区間の途中（頭から背中が 3 秒続いた後）の正面に見える取り違えは拾わない
  assert.equal(run(clip([[3, 'B'], [0.6, 'F'], [8, 'B']])).vs.hiddenFront, null);
});

test('長めのターン（1.5〜2.5 秒）でも、正面と背中のコマが混ざるターンには名前を付けない（区間にならない部分の境目）', () => {
  const cases = [
    [[12, 'F'], [1.2, 'B']], [[12, 'F'], [1.6, 'B']], [[12, 'F'], [1.9, 'B']],   // 末尾の短い背中（tailBackS）
    [[10, 'F'], [1.2, 'B'], [1.0, 'F']],                                         // hiddenBack
    [[1.0, 'F'], [0.3, '-'], [10, 'B']], [[1.5, 'F'], [12, 'B']],                 // hiddenFront
  ];
  let named = 0;
  for (const per of [1.5, 2, 2.5]) for (let ph = 0; ph < 2.5; ph += 0.25) for (const parts of cases) {
    const F = clip(parts, ph, per);
    const { td, vs } = run(F);
    // 末尾の短い背中：その最初の背中のコマの MARGIN 秒前から後ろは向き不明
    if (parts.length === 2 && parts[1][1] === 'B' && vs.kind === 'front') F.forEach((x, i) => { if (x.t > parts[0][0] - 0.45) assert.equal(vs.view[i], 0); });
    for (const t of td.turns) {
      if (!t.dir) continue;
      named++;
      let f = 0, b = 0;
      for (let i = t.a; i < t.b; i++) { if (F[i].truth === 'F') f++; else if (F[i].truth === 'B') b++; }
      assert.ok(!(f && b), `per ${per} ph ${ph} ${JSON.stringify(parts)}: ${t.t0.toFixed(2)}〜${t.t1.toFixed(2)} 秒のターン（正面 ${f}・背中 ${b} コマ）に名前`);
    }
  }
  assert.ok(named > 300, String(named));
});

test('summarize（passby）：通り過ぎる動画では、角度の左右差が小さくても左右差の項目を出さずに注意を出す', () => {
  const rec = [];
  const add = (sgn, turn, view, angu, n) => { for (let i = 0; i < n; i++) rec.push({ ph: 0.3 + 0.4 * i / n, sgn, turn, view, you: { angu, incl: 30, shoulder: 0, hip: 0 }, model: { angu: 20, incl: 30, shoulder: 0, hip: 0 } }); };
  // 左ターン 15°／右ターン 27°（差 12°：15° のしきい値より小さいので 'angles' にはならない）
  add(1, 1, 1, 15, 20); add(-1, -1, 1, 27, 20);
  const plain = summarize(rec, turnName, { by: 'turn', split: 'view' });
  assert.equal(plain.offAxis, null);
  assert.ok(plain.items.some((x) => x.includes('左右のターンで外傾')), plain.items.join('\n'));
  const s = summarize(rec, turnName, { by: 'turn', split: 'view', passby: true });
  assert.equal(s.offAxis, 'passby');
  assert.ok(!s.items.some((x) => x.includes('左右のターン')), s.items.join('\n'));
  assert.ok(s.warnings.some((w) => w.includes('通り過ぎる動画')), s.warnings.join('\n'));
  const m = summarize(rec, turnName, { by: 'turn', split: 'view', passby: 'maybe' });
  assert.equal(m.offAxis, 'passby');
  assert.ok(!m.items.some((x) => x.includes('左右のターン')) && m.warnings.some((w) => w.includes('かもしれません')), m.warnings.join('\n'));
  // 角度の左右差から気づいたときは、そちらの注意を出す（offAxis は 'angles'）
  const big = rec.map((r) => (r.sgn < 0 ? { ...r, you: { ...r.you, angu: 40 } } : r));
  assert.equal(summarize(big, turnName, { by: 'turn', split: 'view', passby: true }).offAxis, 'angles');
});

test('summarize（split: view）：横から撮っている可能性は、正面・背中の部分ごとに画面の傾き（sgn）で見る', () => {
  const mk = (biasF, biasB) => {
    const rec = [];
    const add = (sgn, turn, view, angu, n) => { for (let i = 0; i < n; i++) rec.push({ ph: 0.4 + 0.2 * i / n, sgn, turn, view, you: { angu, incl: 30, shoulder: 0, hip: 0 }, model: { angu: 20, incl: 30, shoulder: 0, hip: 0 } }); };
    add(1, 1, 1, biasF[0], 12); add(-1, -1, 1, biasF[1], 12);     // 正面：画面の右へ傾く＝左ターン
    add(1, -1, -1, biasB[0], 12); add(-1, 1, -1, biasB[1], 12);   // 背中：画面の右へ傾く＝右ターン
    return rec;
  };
  // 画面について同じ偏り（右へ傾くターン 15°、左へ 40°）。人から見た左右で分けると打ち消し合うが、判定は sgn で見るので気づく
  const same = mk([15, 40], [15, 40]);
  assert.equal(summarize(same, turnName, { by: 'turn' }).offAxis, 'angles');
  const s = summarize(same, turnName, { by: 'turn', split: 'view' });
  assert.equal(s.offAxis, 'angles');
  assert.ok(!s.items.some((x) => x.includes('左右のターン')), s.items.join('\n'));
  // 正面と背中で画面の偏りが逆：全部をまとめると打ち消し合うので、部分ごとに見る
  const opp = mk([15, 40], [40, 15]);
  assert.equal(summarize(opp, turnName, { by: 'turn' }).offAxis, null);
  assert.equal(summarize(opp, turnName, { by: 'turn', split: 'view' }).offAxis, 'angles');
  // 向きの分かるコマがなければ、全部をまとめて見る（以前と同じ）
  assert.equal(summarize(same.map((r) => ({ ...r, view: 0 })), turnName, { by: 'turn', split: 'view' }).offAxis, 'angles');
  // 偏りがなければ出さない
  assert.equal(summarize(mk([30, 32], [31, 30]), turnName, { by: 'turn', split: 'view' }).offAxis, null);
});
