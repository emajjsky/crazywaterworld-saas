// 面板只读取当前连接最近一次实测结果，不会为网页轮询重新请求游戏或触发行动。
import { openRiverPeriod, riverId, riverTasks } from './river-period.mjs';

const latest = new WeakMap();
export const riverItems = { ice: '打雪仗冰冻符', fire: '打雪仗火焰符' };
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

export function riverStock(inventory) {
  return Object.fromEntries(Object.entries(riverItems).map(([kind, id]) =>
    [kind, inventory ? count(inventory.get(id) ?? 0) : null]));
}

// 背包为空与背包读取失败含义不同；缺失或重复的数值不能授权消耗。
export function riverBagStock(bag) {
  if (!Array.isArray(bag?.items)) return riverStock(null);
  return Object.fromEntries(Object.entries(riverItems).map(([kind, itemId]) => {
    const rows = bag.items.filter(row => row.itemId === itemId);
    return [kind, !rows.length ? 0 : rows.length === 1 ? count(rows[0].num) : null];
  }));
}

// 快照只返回非空卡槽，不能按数组长度把已解锁的空位误判成锁定。
function riverCapacity(detail, config, paid = false) {
  const board = detail.session?.snapshot;
  const threshold = config?.tables?.SnowBallParamCfg?.data?.[0]?.secondRestUnlockScore;
  const second = count(threshold) !== null && Math.max(board?.score ?? 0, detail.bestScore ?? 0) >= threshold;
  return Math.max(paid ? 3 : second ? 2 : 1, ...(board?.rest ?? []).map(p => count(p.index) === null ? 0 : p.index + 1));
}

export function rememberRiver(client, id, detail, stamina, stock, config, paid) {
  const previous = latest.get(client);
  const snapshot = detail.session?.snapshot;
  const passSlot = snapshot?.rest?.some?.(p => p.index === 2) || (paid ?? (previous?.id === id && previous.passSlot === true));
  const tiers = config?.tables?.SnowBallPartnerCfg?.data ?? [];
  const partners = list => list.map(({ index, name, level }) => ({ index, name, level,
    power: count(tiers.find(t => t.partnerId === name && t.level === level)?.power) }));
  const complete = snapshot && [snapshot.battlefield, snapshot.partner, snapshot.rest].every(Array.isArray);
  const value = { id, passSlot, stamina: count(stamina), total: count(detail.totalScore),
    stock: stock ?? (previous?.id === id ? previous.stock : riverStock(null)),
    board: complete ? { round: count(snapshot.round), score: count(snapshot.score), multiplier: count(detail.session.multiplier),
      capacity: riverCapacity(detail, config, passSlot), frozen: snapshot.frozen === true, partner: partners(snapshot.partner), rest: partners(snapshot.rest),
      battlefield: snapshot.battlefield.map(({ index, name, hp, maxHp }) => ({ index, name, hp, maxHp })) } : null };
  latest.set(client, value);
  return value;
}

export function riverLive(session, id) {
  const { client } = session;
  const offset = client?.serverClockOffsetMs || 0;
  const period = openRiverPeriod(client, (Date.now() + offset) / 1000);
  if (!client?.connected || !period || riverId(period) !== id) return null;
  const state = latest.get(client);
  const logs = [];
  for (let i = session.log.length - 1; i >= 0 && logs.length < 20; i--) {
    const { t, extra, message, level } = session.log[i];
    if (t + offset < period.startTime * 1000 || t + offset >= period.endTime * 1000) continue;
    if (extra?.taskKey === 'river.enabled' || riverTasks.includes(extra?.taskKey)) logs.push({ t, message, level });
  }
  return { ...(state?.id === id ? state : { id }), running: session.loop.running && !session.paused, logs };
}
