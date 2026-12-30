// 每次请求至多执行一个动作。挂机、活动刷新和积分统计均不调用它。
import { rewardData } from './missing-rewards.mjs';
import { openRiverPeriod, riverId } from './river-period.mjs';
import { riverPreview } from './river-progress.mjs';
import { createRiverPlanner, riverPlannerInput } from './river-planner.mjs';

const submitted = new WeakMap();
export async function runRiverCalibration(client, config, owner, payload, enabled, recording = null) {
  const { activityId, action, key, options } = payload;
  if (payload.confirm !== true || !['start', 'step'].includes(action) || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
    throw Error('请先刷新走江战场并确认本次操作');
  }
  const check = (sending = false) => {
    const period = openRiverPeriod(client, (Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
    if (!enabled() || !period || riverId(period) !== activityId) throw Error('账号连接或走江期次已变化，请刷新战场');
    if (!sending && submitted.get(client) === key) throw Error('本次操作已提交，请刷新战场核实结果，不要重复提交');
  };
  const ask = (name, body = {}, beforeSend) => client.request(name + 'Request', body, name + 'Response', 15000, beforeSend).then(rewardData);
  const beforeSend = () => {
    try { check(true); } catch (error) { throw Object.assign(error, { notSent: true }); }
  };
  check();
  const resources = await ask('AllResource');
  check();
  const stamina = resources.list?.find(row => row.res === 7)?.amount;
  const detail = await ask('SnowballDetail');
  check();
  const preview = riverPreview(owner, activityId, detail, config, stamina);
  if (preview.reason) throw Error(preview.reason);
  if (preview.action !== action || preview.key !== key) throw Error('角色、对局或棋盘已变化，请刷新战场后重新确认');
  let operation;
  if (action === 'step') {
    const input = riverPlannerInput(detail.session.snapshot, config, stamina, 1);
    if (!options || ![input.round, input.score].every(n => Number.isSafeInteger(n) && n >= 0)
        || input.partner.length > 10 || input.battlefield.length > 30) throw Error('战场数据无效，请刷新后重新推演');
    const planner = createRiverPlanner();
    const board = planner.decode(input, options);
    const { best } = planner.choose(board);
    if (!best || best.action !== payload.suggestion) throw Error('当前没有与预览一致的安全走法，请重新推演');
    // 客户端只确认建议，不接受自定义指令、倍率、道具或购买参数。
    operation = planner.operation(input, options, best.move);
    recording?.prepare({ input, board, best, operation, preview });
  }
  check();
  submitted.set(client, key);
  try {
    if (action === 'start') {
      const result = await ask('SnowballStart', { multiplier: 1 }, beforeSend);
      if (result?.session?.multiplier !== 1 || !result.session.snapshot) throw Error('开局回包不完整');
      return { message: '走江已开启 1 倍对局，尚未走棋。' };
    }
    const result = await ask('SnowballOp', operation, beforeSend);
    if (!result || (!result.failed && !result.snapshot)) throw Error('走棋回包不完整');
    const gain = Number.isSafeInteger(result.scoreGain) ? result.scoreGain : null;
    const message = '走江已执行一步' + (gain === null ? '' : `，本步增加 ${gain} 分`) + (result.failed ? '，本局已结束。' : '。');
    if (recording) recording.reply = riverPlannerInput(result.snapshot, config, undefined, 1);
    return { message, operation, gain, failed: !!result.failed };
  } catch (error) {
    if (error.notSent || error.prompt) { submitted.delete(client); throw error; }
    throw Error('走江操作结果待核实，请刷新战场，不要重复提交。' + error.message);
  }
}
