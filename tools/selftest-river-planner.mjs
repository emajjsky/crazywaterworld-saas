import assert from 'node:assert/strict';
import { createRiverPlanner, riverPlannerInput } from '../src/river-planner.mjs';
import { riverScreens, riverTestConfig, riverTokenRounds, riverMidgame } from './fixtures/river-screens.mjs';

const planner = createRiverPlanner();
const screens = riverScreens();
const input = (snapshot, stamina = 1) => riverPlannerInput(snapshot, riverTestConfig, stamina, 1);
const boards = screens.map((s,i) => planner.decode(input(s, 2-i), { spans: { [4+5*i]: -1 } }));
const replay = (board, from, to) => {
  const move = [...planner.moves(board)].find(m => m.from === from && m.to === to && m.kind === '合成');
  assert(move);
  return planner.step(board, move);
};
const visible = board => board.cells.map(c => [c.y, c.x, c.gift ?? c.hp]);
for (const [i, [from, to]] of [[1,9],[7,0]].entries()) {
  const result = replay(boards[i], from, to);
  assert.equal(result.breaches.length, 0);
  assert.equal(result.kills, 1);
  assert.equal(result.score + 40, screens[i+1].score - screens[i].score);
  assert.deepEqual(result.next.allies, boards[i+1].allies);
  assert.deepEqual(result.next.rest, boards[i+1].rest);
  assert.deepEqual(visible(result.next), visible(boards[i+1]).filter(([y]) => y > 0), '已知目标和下一张截图相符，不伪造新刷怪');
}
assert.equal(replay(planner.decode(input(screens[0])),1,9).next.cells.find(c => c.x === 4).hp, 25, '不跨列假设无法解释第1次掉血');
// 八种编号布局都必须从显示位置反向映射到原始格号，不能直接发送模型坐标。
for (let team = 0; team < 8; team++) {
  const raw = input(screens[0]);
  raw.partner = raw.partner.map(p => ({ ...p, index: p.index + (team & 1) }));
  const board = planner.decode(raw, { team });
  const move = [...planner.moves(board)].find(item => item.kind === '移动');
  const op = planner.operation(raw, { team }, move);
  assert.equal(op.fromZone, 2);
  const after = planner.decode({ ...raw, partner: raw.partner.map(p => p.index === op.fromIndex ? { ...p, index: op.toIndex } : p) }, { team });
  assert.deepEqual(after.allies, planner.step(board, move).next.allies);
}
{
  const [before, after] = riverTokenRounds();
  const options = { capacity: 1 };
  const prev = planner.decode(input(before, 49), options), now = planner.decode(input(after, 48), options);
  const match = planner.compare(prev, now);
  assert.equal(match.matched, true);
  assert.equal(match.gain, 41);
  assert.equal(now.cells[1].gift, '男');
  const { best } = planner.choose(now);
  assert.deepEqual(planner.operation(input(after), options, best.move), { fromZone: 2, fromIndex: 4, toIndex: 2 });
  for (const order of [true, false]) {
    const hit = planner.step(now, best.move, order);
    assert.deepEqual([hit.recruits, hit.kills, hit.score, hit.next.rest[0].kind], [1, 0, 0, '男']);
    assert.deepEqual(visible(hit.next), [[1, 1, 1]]);
  }
  after.battlefield[1].name = '女信物';
  const second = planner.decode(input(after), options);
  assert.equal(planner.step(second, planner.choose(second).best.move).next.rest[0].kind, '女');
  after.battlefield[1].name = '未知信物';
  assert.throws(() => planner.decode(input(after), options), /初始血量/);
}
{
  const rounds = riverMidgame(), options = { field: 0, team: 0, capacity: 1, spans: {} };
  const samples = rounds.map((r, i) => input(r, 42 - i));
  const decoded = samples.map(s => planner.decode(s, options));
  for (const [i, current] of decoded.entries()) {
    const { best } = planner.choose(current);
    const blocked = planner.batchBlock(samples[i], options, best);
    if (!i) assert.match(blocked, /大怪/);
    else assert.equal(blocked, '', '第 ' + current.round + ' 回合可进入自动校准');
    if (i === 5) {
      assert.deepEqual(planner.operation(samples[i], options, best.move), { fromZone: 2, fromIndex: 0, toIndex: 1 });
      assert.equal(current.score + current.base + best.score, 712);
      break;
    }
    assert.deepEqual(planner.operation(samples[i], options, best.move), rounds[i].operation);
    const result = planner.compare(current, decoded[i+1], best.move);
    assert.equal(result.matched, true);
    assert.equal(result.gain, [45,42,47,42,40][i]);
    assert.equal(result.gain, current.base + best.score);
  }
  const best = planner.choose(decoded[2]).best;
  const block = change => {
    const s = structuredClone(samples[2]); change(s);
    return planner.batchBlock(s, options, best);
  };
  assert.match(block(s => { s.battlefield[0].maxHp = 5; }), /5 血/);
  assert.match(block(s => { s.partner[0].level = 2; }), /一级秦璃/);
  assert.match(block(s => { s.partner[2].level = 3; }), /李追远/);
  assert.match(block(s => { s.tiers.find(t => t.partnerId === '男伙伴' && t.level === 2).bulletCount = 1; }), /伤害配置/);
  assert.match(block(s => { s.battlefield.push({ ...s.battlefield[0], index: 2 }); }), /秦璃同列/);
  assert.match(block(s => { s.battlefield[0].name = '女信物'; }), /女信物/);
  assert.match(block(s => { s.partner.push({ ...s.partner[1], index: 5 }); }), /前后排/);
  assert.match(planner.batchBlock(samples[2], options, { ...best, move: { ...best.move, kind: '合成' } }), /合成/);
}
const snapshot = structuredClone(boards[2]);
const choice = planner.choose(boards[2]);
assert.deepEqual(boards[2], snapshot, '推演不修改原始战场');
assert.equal(choice.best.move.kind, '放置');
assert.equal(choice.best.move.unit.kind, '男');
assert.equal(choice.best.move.to % 5, 1);
assert.equal(choice.best.recruits, 1);
assert.equal(choice.best.kills, 1);
assert.equal(choice.best.safeNext, true);
assert.equal(choice.checked, 49);
assert.deepEqual(planner.choose(boards[2]), choice, '同一快照产生一致建议');
const danger = { ...screens[2], battlefield: [...screens[2].battlefield, { index: 27, name: '邪祟', hp: 6, maxHp: 20 }] };
const urgent = planner.decode(input(danger));
const alternative = planner.choose(urgent).best;
assert(alternative && alternative.action !== choice.best.action, '临时新增底线危险时必须改选动作');
for (const first of [true, false]) assert.equal(planner.step(urgent, alternative.move, first).breaches.length, 0);
const trapped = { ...danger, battlefield: [{ index: 29, name: '邪祟', hp: 500, maxHp: 500 }] };
assert.equal(planner.choose(planner.decode(input(trapped))).best, null, '无安全解时不推荐必败操作');
const frozen = planner.choose(planner.decode(input({ ...trapped, frozen: true }))).best;
assert(frozen && !frozen.safeNext, '冻结只延后一次敌方移动');
const same = planner.decode(input({ ...screens[1], partner: [0,1].map(index => ({ index, name: '男伙伴', level: 10 })), rest: [] }));
assert(![...planner.moves(same)].some(m => m.to === 0 || m.to === 1), '满级伙伴不能再合成');
assert([...planner.moves(boards[2])].some(m => m.kind === '交换'));
assert([...planner.moves(boards[2])].some(m => m.kind === '移动'));
const oneBased = { ...screens[2], battlefield: screens[2].battlefield.map(c => ({ ...c, index: c.index+1 })),
  partner: screens[2].partner.map(c => ({ ...c, index: c.index+1 })) };
const decoded = planner.decode(input(oneBased), { field: 1, team: 1 });
assert.deepEqual(visible(decoded), visible(boards[2]));
assert.deepEqual(decoded.allies, boards[2].allies);
assert.throws(() => planner.decode(input(oneBased)), /越界/);
assert.throws(() => planner.decode(input(screens[2]), { capacity: 1 }), /休息位/);
assert.throws(() => planner.decode(input(screens[2]), { spans: { 14: 1 } }), /超出棋盘/);
assert.throws(() => planner.decode(input({ ...screens[0], rest: [{ name: '未知伙伴', level: 2 }] })), /无法确认/);
assert.throws(() => planner.decode(input({ ...danger, battlefield: [{ name: '邪祟', hp: 1, index: 1 }] })), /初始血量/);
assert.equal(input({ round: 2 }), null);
assert.equal(riverPlannerInput(screens[0], {}, 1, 1), null);
// 不向校验器提供玩家实际操作。它需要从相邻快照中找出相符的操作、顺序和目标位置。
for (const i of [0,1]) {
  const actual = planner.decode(input(screens[i+1]));
  const check = planner.compare(boards[i], actual);
  assert.equal(check.matched, true);
  assert.equal(check.gain, 58);
  assert.equal(check.order, '闪电优先');
  assert.match(check.action, i ? /第3列后排.*第1列前排/ : /第2列前排.*第5列后排/);
  assert.deepEqual(check.spans, { [9 + 5*i]: -1 });
  assert.match(planner.compare(boards[i], { ...actual, score: actual.score + 1 }).reason, /积分增量/);
  assert.match(planner.compare(boards[i], { ...actual, items: { ice: { used: 1 } } }).reason, /道具状态/);
  assert.match(planner.compare(boards[i], { ...actual, rest: [] }).reason, /休息区/);
  assert.match(planner.compare(planner.decode(input(screens[i])), actual).reason, /血量/);
}
assert.match(planner.compare(boards[0], boards[2]).reason, /相邻/);
assert.match(planner.compare(boards[0], { ...boards[1], multiplier: 10 }).reason, /倍率/);
const toolBoard = (data, overrides = {}) => planner.decode({
  ...riverPlannerInput({ ...data, itemUse: [] }, riverTestConfig, 1, 1,
    new Map([['打雪仗火焰符', 1], ['打雪仗冰冻符', 6]])), ...overrides,
});
const rescueFor = board => planner.choose(board).rescue ?? null;
assert.equal(rescueFor(toolBoard(screens[2])), null, '普通操作足以防守时不消耗道具');
const single = toolBoard(trapped);
assert.equal(rescueFor(single).kind, 'fire');
assert.match(rescueFor(single).action, /第5列/);
const multiple = toolBoard({ ...trapped, battlefield: [...trapped.battlefield, { index: 25, name: '邪祟', hp: 500, maxHp: 500 }] });
assert.equal(rescueFor(multiple).kind, 'ice');
assert(!rescueFor(multiple).safeNext, '冰冻不能保证下一回合仍有安全解');
assert.equal(rescueFor({ ...multiple, frozen: true }), null);
assert.equal(rescueFor({ ...single, stamina: 0 }), null);
assert.equal(rescueFor({ ...single, multiplier: 10, stamina: 10 }), null);
assert.equal(rescueFor({ ...single, items: { fire: { count: 99, used: 5, limit: 5 } } }), null);
assert.equal(rescueFor(planner.decode(input(trapped))), null, '没有库存和使用记录时不假定道具可用');
const many = toolBoard(trapped, { multiplier: 10, stamina: 10, items: { fire: { count: 10, limit: 5, used: 4 } } });
assert.equal(rescueFor(many).cost, 10);
assert.deepEqual(boards[2], snapshot);
console.log('走江截图回放与决策检查通过：', choice.checked, '种操作；', choice.best.action, '；新增底线威胁后：', alternative.action);
