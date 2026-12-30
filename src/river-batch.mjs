import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { dataDirectory } from './usage-ledger.mjs';
import { atomicJson, readJson } from './json-store.mjs';
import { rewardData } from './missing-rewards.mjs';
import { openRiverPeriod, riverId } from './river-period.mjs';
import { createRiverPlanner, riverPlannerInput } from './river-planner.mjs';
import { riverPreview } from './river-progress.mjs';
import { runRiverCalibration } from './river-calibration.mjs';

// 网页逐步申请下一次动作。续步凭据只在当前游戏连接上有效，不写入回放，重启不续跑。
const continuations = new WeakMap();
const planner = createRiverPlanner();
const file = (owner, mode) => path.join(dataDirectory(), 'river-replays',
  createHash('sha256').update(owner).digest('hex') + '-' + mode + '.json');
const save = (owner, record) => atomicJson(file(owner, record.mode), record, 0);

export const loadRiverAuto = owner => readJson(file(owner, 'auto'), null);
export const saveRiverAuto = (owner, record) => atomicJson(file(owner, 'auto'), record, 0);

export function riverReplays(owner, activityId) {
  return ['auto', 'batch', 'single'].map(mode => readJson(file(owner, mode), null))
    .filter(r => r?.format === 'river-replay-v1' && r.activityId === activityId && r.frames?.length);
}

// 仅合并同角色、同一期、同一棋盘的手动操作，饮料自然恢复不打断连续性。
function previousSingles(owner, activityId, input, options) {
  const last = readJson(file(owner, 'single'), null);
  if (last?.activityId !== activityId || last.mode !== 'single' || last.format !== 'river-replay-v1') return [];
  const tail = last.frames.at(-1);
  if (!tail || tail.predicted || tail.executed || last.readback || last.frames.at(-2)?.executed?.failed
      || JSON.stringify(tail.options) !== JSON.stringify(options)
      || JSON.stringify({ ...tail.input, stamina: undefined }) !== JSON.stringify({ ...input, stamina: undefined })) return [];
  return last.frames.slice(-5, -1);
}

function coordinates(options) {
  const { field, team, capacity, spans } = options ?? {};
  if (![field, team].every(n => Number.isInteger(n) && n >= 0 && n < 8) || ![1, 2, 3].includes(capacity)
      || !spans || typeof spans !== 'object' || Array.isArray(spans)
      || Object.entries(spans).some(([k,v]) => !/^(?:[0-9]|[12][0-9]|30)$/.test(k) || ![-1,0,1].includes(v))) {
    throw Error('请重新核对棋盘编号与占列');
  }
  return { field, team, capacity, spans };
}

// 同一次确认最多五步，服务端只信任自己生成的续步参数与剩余额度。
export async function riverRecordedStep(client, config, owner, payload, enabled) {
  const { activityId, key, ticket, mode } = payload;
  if (!['batch', 'single'].includes(mode) || payload.action !== 'step' || payload.confirm !== true) throw Error('必须单独确认走江校准');
  const batch = mode === 'batch';
  const prior = ticket === undefined ? null : continuations.get(client);
  if (ticket !== undefined && (!batch || !prior || prior.ticket !== ticket || prior.key !== key || prior.owner !== owner
      || prior.record.activityId !== activityId || prior.expires < Date.now() || prior.record.steps >= 5)) {
    throw Error('续步已失效，请刷新战场重新确认');
  }
  const options = prior?.options ?? coordinates(payload.options);
  const reserve = prior?.reserve ?? (batch ? payload.reserve : 0);
  if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > 50) throw Error('请设置 0 至 50 瓶的保留量');
  const record = prior?.record ?? { format: 'river-replay-v1', activityId, mode, steps: 0, frames: [], reserve };
  const stop = reason => {
    record.message = batch ? `自动校准已执行 ${record.steps} 步，${reason}` : `已保存连续 ${record.steps} 步，本步${reason}`;
    save(owner, record);
    return { message: record.message, steps: record.steps, operation: result.operation, gain: result.gain, failed: result.failed };
  };
  let plan, frame;
  const recording = {
    prepare(current) {
      const { input, best, operation, preview } = current;
      if (batch) {
        const reason = planner.batchBlock(input, options, best);
        if (reason || preview.initialCapacity !== 1) throw Error(reason || '休息位解锁状态待核对');
        if (input.stamina <= reserve) throw Error('能量饮料已达保留量');
      }
      continuations.delete(client);
      plan = current;
      frame = { input, options, predicted: { action: best.action, gain: input.base + best.score, operation } };
      if (!batch) {
        record.frames = previousSingles(owner, activityId, input, options);
        record.steps = record.frames.length;
      }
      if (prior) record.frames.pop(); // 以发送前复读的同一回合覆盖上一步的终帧（可能恢复了饮料）。
      record.frames.push(frame);
      record.message = `第 ${input.round} 回合结果待核实，请勿重复提交。`;
      save(owner, record); // 回放不能持久化时，绝不提交游戏写请求。
    },
  };
  const fresh = () => {
    const period = openRiverPeriod(client, (Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
    return enabled() && period && riverId(period) === activityId;
  };
  if (prior) continuations.delete(client);
  let result;
  try {
    result = await runRiverCalibration(client, config, owner, { activityId, key, options, action: 'step', confirm: true,
      suggestion: prior?.suggestion ?? payload.suggestion }, () => enabled() && (!prior || prior.expires >= Date.now()), recording);
  } catch (error) {
    if (prior || plan) {
      record.message = plan && !error.notSent && !error.prompt ? '操作结果待核实，请刷新战场，切勿重复提交。'
        : `本次校准已停止，已完成 ${record.steps} 步。`;
      save(owner, record);
    }
    throw error;
  }
  const { input, best, board } = plan;
  record.steps++;
  frame.executed = { operation: result.operation, gain: result.gain, failed: result.failed };
  if (recording.reply) record.frames.push({ input: recording.reply, options });
  record.message = `已执行 ${record.steps} 步，等待复核。`;
  save(owner, record);
  if (result.failed) return stop('本局已结束。');
  if (!fresh()) return stop('连接或期次已变化，未继续。');
  let detail, stamina;
  try {
    detail = rewardData(await client.request('SnowballDetailRequest', {}, 'SnowballDetailResponse'));
    if (!fresh()) return stop('连接或期次已变化，未继续。');
    const resources = rewardData(await client.request('AllResourceRequest', {}, 'AllResourceResponse'));
    stamina = resources.list?.find(row => row.res === 7)?.amount;
  } catch { return stop('战场回读失败，请刷新核实，不要重复提交。'); }
  const actual = riverPlannerInput(detail?.session?.snapshot, config, stamina, detail?.session?.multiplier);
  if (!actual || !recording.reply) return stop('未取得完整的相邻回合。');
  if (JSON.stringify({ ...actual, stamina: undefined }) !== JSON.stringify(recording.reply)) {
    record.readback = actual;
    return stop('操作回包与战场回读不一致，请核对回放。');
  }
  record.frames.at(-1).input = actual;
  if (result.gain !== frame.predicted.gain || actual.score - input.score !== result.gain) return stop('实际得分与预测不符。');
  if (stamina !== input.stamina - 1) return stop('饮料变化不是减少 1 瓶，请核对自然恢复或其他操作。');
  let next;
  try {
    next = planner.decode(actual, options);
    const check = planner.compare(board, next, best.move);
    if (!check.matched) return stop(check.reason + '。');
  } catch { return stop('新战场包含无法识别的目标或伙伴。'); }
  frame.verified = true;
  if (!batch) return stop(`复核相符，本局 ${actual.score} 分。`);
  if (record.steps >= 5) return stop(`逐步复核相符，本局 ${actual.score} 分。`);
  if (!fresh()) return stop('连接或期次已变化。');
  if (stamina <= reserve) return stop('饮料已达保留量。');
  const preview = riverPreview(owner, activityId, detail, config, stamina);
  if (!preview.key || preview.initialCapacity !== 1) return stop(preview.reason || '休息位解锁状态待核对。');
  const suggestion = planner.choose(next).best;
  const reason = planner.batchBlock(actual, options, suggestion);
  if (reason) return stop(reason + '，请改用单步校准。');
  const nextTicket = randomUUID();
  record.message = `已复核 ${record.steps}/5 步，本局 ${actual.score} 分。`;
  save(owner, record);
  continuations.set(client, { ticket: nextTicket, owner, key: preview.key, record, options, reserve,
    suggestion: suggestion.action, expires: Date.now() + 30000 });
  return { steps: record.steps, message: record.message, next: { key: preview.key, ticket: nextTicket } };
}
