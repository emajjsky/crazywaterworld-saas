import { rewardData } from './missing-rewards.mjs';
import { openRiverPeriod, riverId } from './river-period.mjs';
import { createRiverPlanner, riverPlannerInput } from './river-planner.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dataDirectory } from './usage-ledger.mjs';
import { atomicJson, readJson } from './json-store.mjs';
import { rememberRiver, riverBagStock, riverItems as names } from './river-live.mjs';

// 沿用已有的待核对记录，重启或升级后不能重复消耗饮料和道具。
const file = owner => path.join(dataDirectory(), 'river-replays', createHash('sha256').update(owner).digest('hex') + '-auto.json');
export const loadRiverAuto = owner => readJson(file(owner), null);
const saveRiverAuto = (owner, record) => atomicJson(file(owner), record, 0);

const planner = createRiverPlanner();
const valid = n => Number.isSafeInteger(n) && n >= 0;
const wait = (reason, delay = 60000) => ({ skipped: true, reason, delay });

// 大怪没有占列字段。对单格和左右延伸的合理排法做保守比较，不能盖住另一目标。
function layouts(board) {
  const variants = [board];
  for (const side of [-1, 1]) {
    const occupied = new Set(board.cells.map(c => c.index));
    const cells = board.cells.map(c => !c.side && c.name === '大怪' && c.x + side >= 0 && c.x + side < 5
      && !occupied.has(c.index + side) ? { ...c, side } : c);
    if (cells.some((c, i) => c.side !== board.cells[i].side)) variants.push({ ...board, cells });
  }
  return variants;
}

function matchingLayouts(before, after, input, options, operation) {
  const move = [...planner.moves(before)].find(m => {
    const wire = planner.operation(input, options, m);
    return wire.fromZone === operation.fromZone && wire.fromIndex === operation.fromIndex && wire.toIndex === operation.toIndex;
  });
  return move ? layouts(before).map(v => planner.compare(v, after, move)).filter(r => r.matched) : [];
}

// 只对仍然存活的单个大怪学习占列。必须能用真正提交的动作同时解释血量、
// 伙伴位置、休息区与得分；多解、跨局、用符或新刷怪一律重新保守搜索。
function observedSpan(last, board) {
  const { input, options, operation } = last ?? {};
  if (!input || !options || !operation?.fromZone || last.executed?.failed || !board.cells.some(c => c.name === '大怪')) return {};
  try {
    const before = planner.decode(input, options);
    if (before.cells.filter(c => c.name === '大怪').length !== 1) return {};
    const hits = matchingLayouts(before, board, input, options, operation);
    if (hits.length === 1) return hits[0].spans;
  } catch { /* 旧回放字段不完整时不沿用占列。 */ }
  return {};
}

// 下一次调度先回读真实战场再决策。连接更换、自然恢复、积分跨日都不是重发同一步的理由。
function advanced(pending, session, last, config) {
  if (pending.action === 'start') return !!session?.snapshot;
  if (!session) return pending.action === 'step';
  const current = session.snapshot;
  if (!valid(current.round) || !valid(current.score)) return false;
  if (current.round > pending.round) return true;
  if (current.round < pending.round) return false;
  if (pending.action === 'step') {
    // 冰冻阻止敌方推进，已结算的行动仍可停在原回合。只认同一局的解冻和得分，不依赖饮料差值。
    const { input, executed, operation, options } = last ?? {};
    if (!input?.frozen || input.round !== current.round || current.frozen !== false || input.multiplier !== session.multiplier
      || !valid(input.score) || ![1, 10].includes(input.multiplier) || !operation?.fromZone) return false;
    const gain = current.score - input.score;
    if (gain < input.base * input.multiplier) return false;
    if (executed) return !executed.failed && executed.round === current.round && executed.score === current.score
      && executed.gain === gain;
    // 断线丢失操作回包时，必须由已提交的那一步解释伙伴、血量、信物和积分的全部变化。
    const actual = riverPlannerInput(current, config, undefined, session.multiplier);
    if (!actual || !options) return false;
    const before = planner.decode(input, options), after = planner.decode(actual, options);
    return matchingLayouts(before, after, input, options, operation).length > 0;
  }
  return (pending.action === 'ice' && current.frozen) || current.itemUse?.some(item =>
    item.itemId === names[pending.action] && item.usedCount > pending.used);
}

export async function runRiverAuto(client, config, { owner, enabled, getSettings }) {
  const now = () => (Date.now() + (client.serverClockOffsetMs || 0)) / 1000;
  const period = openRiverPeriod(client, now());
  const pref = getSettings()?.river;
  if (!owner || !period || !enabled() || !client.connected || pref?.enabled !== true) return wait('自动走江未启用或活动未开放');
  const id = riverId(period), original = JSON.stringify(pref);
  const check = () => {
    const active = openRiverPeriod(client, now());
    if (!client.connected || !active || riverId(active) !== id || !enabled() || JSON.stringify(getSettings()?.river) !== original) {
      throw Object.assign(Error('走江期次、连接或挂机设置已变化'), { notSent: true });
    }
  };
  const ask = async (name, body = {}, beforeSend = check) => {
    check();
    return rewardData(await client.request(name + 'Request', body, name + 'Response', 15000, beforeSend));
  };
  const params = config?.tables?.SnowBallParamCfg?.data?.[0];
  if (!valid(pref.reserve) || ![1, 10].includes(pref.multiplier) || params?.actionCostStamina !== 1
    || params.actionScore !== 40 || !config.tables.SnowBallPartnerCfg?.data?.length) return wait('走江消耗或伙伴配置不完整');
  const resources = await ask('AllResource');
  const amounts = resources?.list?.filter(r => r.res === 7);
  const stamina = amounts?.length === 1 ? amounts[0].amount : null;
  if (!valid(stamina)) return wait('能量饮料尚未同步');
  const detail = await ask('SnowballDetail');
  check();
  const session = detail?.session;
  if (![detail?.bestScore, detail?.totalScore, detail?.todayScore].every(valid) || (session && !session.snapshot)) {
    return wait('本期走江进度尚未同步');
  }
  const previous = loadRiverAuto(owner);
  const record = previous?.activityId === id ? previous : { activityId: id, frames: [], mode: 'auto', format: 'river-replay-v1' };
  // 用符后的库存必须重新读取，不能把预测消耗当作真实余额。普通回合沿用上次背包快照。
  let inventory;
  if (Object.hasOwn(names, record.pending?.action)) {
    try { inventory = await ask('AllItem'); } catch { inventory = null; }
    check();
  }
  const live = rememberRiver(client, id, detail, stamina, inventory === undefined ? undefined : riverBagStock(inventory), config);
  if (record.pending) {
    const last = record.frames.at(-1);
    if (!advanced(record.pending, session, last, config)) return wait('上次走江操作尚未反映在战场中，后台会继续核对', 15000);
    if (record.pending.action === 'step' && last?.input.frozen && session?.snapshot.round === last.input.round) {
      record.iceRound = last.input.round;
    }
    if (last) {
      last.readback = { round: session?.snapshot.round, score: session?.snapshot.score, stamina };
      last.verified = !!last.executed && (session ? last.executed.round === last.readback.round
        && last.executed.score === last.readback.score : last.executed.failed);
    }
    delete record.pending;
    saveRiverAuto(owner, record);
  }
  if (record.iceRound !== session?.snapshot.round) delete record.iceRound;
  if (record.rejected && (!session || record.rejected.round !== session.snapshot.round)) delete record.rejected;
  const tenfold = pref.multiplier === 10 && valid(params.tenfoldCostScore) && params.tenfoldCostScore > 0
    && detail.bestScore >= params.tenfoldCostScore;
  const multiplier = session ? session.multiplier : tenfold ? 10 : 1;
  if (![1, 10].includes(multiplier) || multiplier > pref.multiplier) return wait('当前对局倍率超出设置，系统不会超额消耗饮料');
  if (stamina - pref.reserve < multiplier) return wait(`现有 ${stamina} 瓶，保留 ${pref.reserve} 瓶，等待饮料恢复`);

  let request = 'SnowballStart', body = { multiplier }, action = 'start', label = `开启 ${multiplier} 倍对局`;
  let frame, input, used;
  if (session) {
    const snapshot = session.snapshot;
    input = riverPlannerInput(snapshot, config, stamina, multiplier);
    if (!input || !live.board || !valid(input.round) || !valid(input.score) || input.partner.length > 10 || input.battlefield.length > 30
      || !Array.isArray(snapshot.itemUse) || typeof snapshot.frozen !== 'boolean'
      || input.battlefield.some(c => !['小怪', '大怪', '男信物', '女信物'].includes(c.name))) return wait('战场数据不完整或出现未知目标');
    const options = { field: 0, team: 0, capacity: live.board.capacity, spans: {} };
    let board = planner.decode(input, options);
    options.spans = observedSpan(record.frames.at(-1), board);
    if (Object.keys(options.spans).length) board = planner.decode(input, options);
    // 只剩一次行动且活动结束前无法自然恢复下一步时，不再为将来的伙伴牺牲眼前击杀分。
    const seconds = period.endTime - now();
    const turns = Math.floor((stamina - pref.reserve) / multiplier);
    const possibleRecovery = Math.ceil(seconds / 1800);
    const finalStep = seconds < 5 || (turns === 1 && stamina - pref.reserve + possibleRecovery < multiplier * 2);
    const search = { variants: layouts(board), finalStep };
    let plan = planner.choose(board, search);
    // 同一回合解冻后不再消耗第二张冰冻符；火焰符仍独立受库存和用户设置约束。
    const allowed = kind => pref[kind] === true && !record.rejected?.items.includes(kind)
      && (kind !== 'ice' || (!input.frozen && record.iceRound !== input.round));
    if (!plan.best && plan.checked && pref.allowItems === true && Object.keys(names).some(allowed)) {
      if (inventory === undefined) inventory = await ask('AllItem');
      check();
      const counts = riverBagStock(inventory);
      rememberRiver(client, id, detail, stamina, counts, config);
      const stock = new Map();
      for (const [kind, itemId] of Object.entries(names)) {
        if (allowed(kind) && valid(counts[kind])) stock.set(itemId, counts[kind]);
      }
      input = riverPlannerInput(snapshot, config, stamina, multiplier, stock);
      board.items = input.items;
      plan = planner.choose(board, search);
    }
    if (plan.rescue) {
      const item = plan.rescue;
      action = item.kind;
      used = input.items[action].used;
      label = item.action;
      request = 'SnowballUseItem';
      body = { itemName: names[action], column: item.column };
    } else {
      if (!plan.checked) return wait('当前战场没有可执行的合法操作');
      const choice = plan.best ?? plan.fallback;
      request = 'SnowballOp';
      action = 'step';
      label = choice.action;
      body = planner.operation(input, options, choice.move);
      frame = { predicted: { gain: (input.base + choice.score) * multiplier, safe: !!plan.best, safeNext: choice.safeNext, depth: choice.depth, checked: plan.checked } };
    }
    frame = { ...frame, input, options, action: label, operation: body };
  }

  // 在客户端真正取得发送权时落盘；排队期间关闭、被顶号或跨期都不会发出旧动作。
  const beforeSend = () => {
    check();
    if (action === 'start') record.frames = [];
    if (frame) record.frames = [...record.frames.slice(-11), frame];
    record.pending = { action, round: input?.round, used };
    record.message = `${label}，等待战场回读`;
    saveRiverAuto(owner, record);
  };
  let reply;
  try { reply = await ask(request, body, beforeSend); }
  catch (error) {
    if (error.prompt && record.pending) {
      // 已明确拒绝的道具在本回合不再申请，下一次可改用其他道具或执行保分走法。
      if (action === 'ice' || action === 'fire') {
        record.rejected ??= { round: input.round, items: [] };
        record.rejected.items.push(action);
      }
      delete record.pending;
      record.message = '游戏拒绝本次操作，后台稍后重新读取战场';
      saveRiverAuto(owner, record);
    }
    throw error;
  }
  const actual = action === 'start' ? reply?.session?.snapshot : reply?.snapshot;
  if (!actual && !(action === 'step' && reply?.failed)) return wait('走江回包不完整，后台将重新读取战场', 10000);
  const gain = valid(reply.scoreGain) ? reply.scoreGain : null;
  if (frame) {
    frame.executed = { gain, failed: !!reply.failed, round: actual?.round, score: actual?.score };
    if (frame.predicted) frame.scoreMatched = frame.predicted.gain === gain;
  }
  const note = (input ? `第 ${input.round} 回合，` : '') + label + (gain === null ? '' : `，增加 ${gain} 分`)
    + (reply.failed ? '，本局结束，饮料足够时自动重开' : valid(actual?.score) ? `，本局 ${actual.score} 分` : '');
  record.message = note;
  saveRiverAuto(owner, record);
  return { ok: true, note, delay: 2000 };
}
