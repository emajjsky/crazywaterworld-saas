// 只读活动面板。积分档、战令及排行榜由不同的服务端状态决定，不能相互代替。
import { automationWireId } from './automation-policy.mjs';
import { rewardData } from './missing-rewards.mjs';
import { createHash } from 'node:crypto';
import { riverPlannerInput } from './river-planner.mjs';
import { riverRank, riverId, openRiverPeriod } from './river-period.mjs';

const valid = n => Number.isSafeInteger(n) && n >= 0;
const number = n => valid(n) ? n.toLocaleString('zh-CN') : '未同步';

// 预览只绑定所选角色、期次与战场；自然恢复的饮料不应让棋盘失效，执行时另查余额。
export function riverPreview(owner, id, detail, config, stamina) {
  const params = config?.tables?.SnowBallParamCfg?.data?.[0];
  const current = detail?.session;
  const input = current && riverPlannerInput(current.snapshot, config, undefined, current.multiplier);
  if (!owner || !valid(detail?.totalScore) || !valid(detail?.todayScore) || !valid(detail?.bestScore)) return { reason: '走江进度未同步，请刷新战场。' };
  if (current && !input) return { reason: '已有对局，但棋盘或伙伴配置不完整，请刷新战场。' };
  if (current && current.multiplier !== 1) return { reason: '当前对局不是 1 倍，网页只提供推演和导出。' };
  if (params?.actionCostStamina !== 1 || !config.tables.SnowBallPartnerCfg?.data?.length) return { reason: '无法确认单步消耗或伙伴配置，暂不能操作。' };
  if (!valid(stamina) || stamina < 1) return { reason: '能量饮料不足或未同步，请稍后刷新。' };
  const key = createHash('sha256').update(JSON.stringify([owner, id, detail.totalScore, detail.todayScore, detail.bestScore, input])).digest('hex');
  // 重新加载网页时，首局已拿分但仍低于解锁线，不能直接假定已有两个休息位。
  const threshold = params.secondRestUnlockScore;
  const initialCapacity = current && valid(threshold) && valid(input.score) && input.rest.length <= 1
    && Math.max(detail.totalScore, detail.bestScore, input.score) < threshold ? 1 : undefined;
  return { key, initialCapacity, action: current ? 'step' : 'start' };
}

export async function riverProgress(client, config, event, request, readInventory, owner) {
  const table = key => config?.tables?.[key]?.data ?? [];
  const ask = request ?? ((name, body = {}) => client.request(name + 'Request', body, name + 'Response').then(rewardData));
  const check = () => {
    const now = (Date.now() + (client.serverClockOffsetMs || 0)) / 1000;
    const current = openRiverPeriod(client, now);
    if (now < event.startTime || now >= event.endTime || (event.period
      ? !current || riverId(current) !== event.id : client.riverWindow)) throw Error('走江期次已变化，请刷新活动');
  };
  // 排行、战令或资源查询失败不应清空已经确认的积分，也不能由缺失字段推断奖励可领。
  const optional = async (name, body) => {
    check();
    try { return await ask(name, body); } catch { return null; }
  };
  check();
  const detail = await ask('SnowballDetail');
  const pass = await optional('BattlePass', { type: 10 });
  const resources = await optional('AllResource');
  const rank = event.period ? riverRank(event) : { key: 'activity:' + event.id.split(':')[1] + ':6',
    type: 6, activityId: event.id.split(':')[1] };
  const board = await optional('ActivityRank', { activityId: automationWireId(rank.activityId), type: rank.type, page: 1 });
  check();
  const mine = board?.myItem;
  const rankText = !valid(mine?.rank) ? '未同步' : mine.rank ? '第 ' + number(mine.rank) + ' 名' : '未上榜';
  const stamina = resources?.list?.find(row => row.res === 7)?.amount;
  const params = table('SnowBallParamCfg')[0];
  const multiplier = detail.session ? detail.session.multiplier : 1;
  const snapshot = detail.session?.snapshot;
  const progress = `累计 ${number(detail.totalScore)} 分 · 今日 ${number(detail.todayScore)} 分 · 单局最高 ${number(detail.bestScore)} 分`;
  const lines = [progress, `能量饮料 ${number(stamina)} 瓶 · ${event.period ? '累计榜' : '日榜'} ${rankText}`];
  if (snapshot) lines.push(`本局第 ${number(snapshot.round)} 回合 · ${number(snapshot.score)} 分 · ${number(multiplier)} 倍消耗`);
  if (valid(stamina) && valid(params?.actionCostStamina) && params.actionCostStamina > 0 && valid(params.actionScore)
    && valid(multiplier) && multiplier > 0) {
    const steps = Math.floor(stamina / (params.actionCostStamina * multiplier));
    const base = steps * params.actionScore * multiplier;
    lines.push(`按当前倍率可行动 ${steps} 次，基础分合计 ${number(base)} 分（不含击杀）。`);
    // 仅用同一张累计榜的本人分数和榜首快照；不以日榜、空记录或滞后的积分推算。
    const leader = Array.isArray(board?.item) && board.item.find(item => item.rank === 1);
    if (event.period && mine?.rank > 1 && valid(mine.score) && mine.score === detail.totalScore
      && valid(leader?.score) && leader.score >= mine.score && Number.isSafeInteger(leader.score + 1)) {
      const gap = leader.score - mine.score + 1;
      const extra = Math.max(0, gap - base);
      lines.push(`超过当前榜首还需 ${number(gap)} 分。` + (extra
        ? `用完上述行动次数后，还需至少 ${number(extra)} 分击杀奖励。`
        : '按当前榜单，现有饮料的基础分已足够。'));
    }
  }
  const tiers = table('SnowBallBattlePassCfg');
  const readyPass = valid(pass?.score) && Array.isArray(pass.got)
    && pass.endTime > (Date.now() + (client.serverClockOffsetMs || 0)) / 1000;
  let passText = '战令进度未同步', ready = false;
  if (readyPass && tiers.length) {
    const reached = tiers.filter(t => t.reqScore <= pass.score);
    const next = Math.min(...tiers.filter(t => t.reqScore > pass.score).map(t => t.reqScore));
    const pending = reached.filter(t => {
      const got = pass.got.find(g => g.id === t.rwdId);
      return (t.freeReward?.length && !got?.freeGot) || (pass.activePay && t.payReward?.length && !got?.payGot);
    });
    ready = pending.length > 0;
    passText = `战令已达 ${reached.length}/${tiers.length} 档 · 可领 ${pending.length} 档 · `
      + (Number.isFinite(next) ? `距下一档还差 ${number(next - pass.score)} 分` : '已达最高档');
  }
  const scoreTiers = table('SnowBallScoreRewardCfg');
  const scoreReady = valid(detail.totalScore) && valid(detail.claimedTier)
    && scoreTiers.some(t => t.id > detail.claimedTier && t.score <= detail.totalScore);
  const rewards = passText + (scoreTiers.length && scoreReady ? ' · 积分奖励可领' : '');
  const packs = table('SnowBallGiftCfg').filter(t => !t.chargeId && [0, -1].includes(t.price));
  const welfare = !Array.isArray(detail.giftBuy) ? '助力状态未同步' : packs.map(pack => {
    const count = detail.giftBuy.find(g => g.packId === pack.packId)?.bought ?? 0;
    if (pack.price === 0 && valid(count) && count < pack.limitCount) ready = true;
    return `${pack.price === 0 ? '免费' : '广告'}助力 ${number(count)}/${number(pack.limitCount)}`;
  }).join(' · ') || '暂无免费助力配置';
  lines.push(rewards, welfare);
  let inventory;
  if (!request && snapshot && readInventory && table('SnowBallItemCfg').length) {
    try { inventory = await readInventory(); } catch { /* 库存未知时禁用救场建议，不影响战场展示。 */ }
    check();
  }
  const boardInput = request ? null : riverPlannerInput(snapshot, config, stamina, multiplier, inventory);
  const calibration = !request && event.period && riverPreview(owner, event.id, detail, config, stamina);
  return { lines, ...(calibration && { calibration }), ...(boardInput && { boardInput }), ready: ready || scoreReady, badge: '可领', hasScoreTiers: scoreTiers.length > 0,
    progress, rewards, welfare, rank: rankText, rankKey: rank.key };
}
