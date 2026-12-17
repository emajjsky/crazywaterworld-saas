import { claimOnce } from './extra-free-rewards.mjs';
import { exactAutomationId } from './automation-policy.mjs';

const task = 'onlineRewards';
const title = '在线奖励';
const positive = n => Number.isSafeInteger(n) && n > 0;

export async function readOnlineRewardState(client, tiers, timeout = 15000) {
  const { rewardInfo } = await client.request('ChannelRewardInfoRequest', {}, 'ChannelRewardInfoResponse', timeout);
  if (!Array.isArray(rewardInfo)) throw Error('在线奖励状态未同步');
  const received = new Map();
  for (const row of rewardInfo) {
    if (!tiers.some(t => t.id === row.rewardId)) continue;
    if (received.has(row.rewardId) || typeof row.received !== 'boolean') throw Error('在线奖励领取记录异常');
    received.set(row.rewardId, row);
  }
  return received;
}

// 全渠道在线福利沿用渠道礼包的奖励编号，与城战的时间窗口和计数器无关。
export async function claimOnlineReward(client, config, player, { enabled, ledger, scheduler }) {
  const wait = (reason, until) => {
    scheduler.defer(task, until ?? scheduler.now() + 60);
    return { title, reason, skipped: true };
  };
  const role = exactAutomationId(player?.playerId);
  const epoch = client.connectionEpoch, reset = scheduler.nextDay();
  const active = () => enabled() && client.connected !== false && epoch === client.connectionEpoch
    && role === exactAutomationId(player?.playerId) && reset === scheduler.nextDay();
  if (!active() || !role || !ledger) return wait('当前角色、开关或领取记录不可用');
  if (!positive(player.level) || player.level < 2) return wait('在线福利需要角色达到 2 级');
  const tables = config?.tables;
  const tiers = tables?.AliPayOnlineRewardCfg?.data;
  const gifts = tables?.FreeRewardCfg?.data;
  if (!Array.isArray(tiers) || !tiers.length || !Array.isArray(gifts) || tiers.some((row, i) =>
    row.id !== `全渠道在线奖励${i + 1}` || !positive(row.time) || !gifts.some(g => g.id === row.id && g.reward?.length))) {
    return wait('全渠道在线奖励档位未同步，请更新游戏资源', scheduler.now() + 600);
  }
  const read = () => readOnlineRewardState(client, tiers);
  const state = await read();
  if (!active()) return wait('账号或领取开关已变化');
  const keyFor = (id, day = reset) => `channel-online:${role}:${day}:${tiers.findIndex(t => t.id === id) + 1}`;
  const records = ledger.keyRecords();
  for (const [id, { received }] of state) {
    if (!received) continue;
    const key = keyFor(id);
    if (records[key]?.confirmed === false) ledger.resolveKey(key, true);
    const yesterday = keyFor(id, reset - 86400);
    if (records[yesterday]?.confirmed === false && state.get(id).gotTs >= reset - 172800
      && state.get(id).gotTs < reset - 86400) ledger.resolveKey(yesterday, true);
  }
  const index = tiers.findIndex(t => !state.get(t.id)?.received);
  if (index < 0) return wait('在线福利已全部领取', reset);
  const { id, time } = tiers[index];
  // 客户端每次领取后重新计时。断线或跨日后优先按上一档的服务端领取时间续计。
  const previous = tiers[index - 1]?.id;
  const gotTs = state.get(previous)?.gotTs;
  const saved = previous && (records[keyFor(previous)] ?? records[keyFor(previous, reset - 86400)])?.details?.stageStart;
  const connectedAt = Math.floor((client.onlineSinceMs + (client.serverClockOffsetMs || 0)) / 1000);
  const start = positive(gotTs) ? gotTs : positive(saved) ? saved : connectedAt;
  if (!Number.isFinite(start)) return wait('当前连接的在线时间尚未确认');
  if (scheduler.now() < start + time) return wait(`第 ${index + 1} 档尚未到时`, Math.min(reset, start + time));
  let entry, claimedAt;
  const reply = await claimOnce(client, {
    ledger, key: keyFor(id), title: `在线奖励第 ${index + 1} 档`, request: 'GotChannelRewardRequest', body: { rewardId: id },
    enabled: active, details: { stageStart: scheduler.now() }, report: row => { entry = row; },
    beforeSend: () => { if (!active()) throw Object.assign(Error('在线奖励领取已取消'), { notSent: true }); },
    verify: async () => {
      if (!active()) return false;
      const record = (await read()).get(id);
      if (!active() || !record?.received) return false;
      claimedAt = positive(record.gotTs) ? record.gotTs : scheduler.now();
      return true;
    },
  });
  const next = tiers[index + 1];
  scheduler.defer(task, !reply ? scheduler.now() + 60 : !next ? reset : Math.min(reset, Math.max(scheduler.now() + 1, claimedAt + next.time)));
  return entry ? { ...entry, title: entry.label } : wait('领取已暂停');
}
