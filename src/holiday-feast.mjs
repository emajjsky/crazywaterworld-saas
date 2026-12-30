import { clock, dayOf, digest, natural, positive, table } from './activity-actions.mjs';
import { automationWireId, exactAutomationId as idOf } from './automation-policy.mjs';
import { festivalTaskWindow } from './activity-availability.mjs';
import { claimOnce } from './extra-free-rewards.mjs';
import { readGuildMembers } from './guild.mjs';

const prefix = '活动26双旦_';
const nameOf = item => item.slice(prefix.length);
const aidType = 1;
const balance = (stock, item, reserve) => Math.max(0, (stock.get(item) ?? 0) - reserve);

function recipes(config) {
  const rows = table(config, 'YuanDanFoodCfg');
  if (rows.length !== 4 || new Set(rows.map(r => r.id)).size !== 4) return null;
  const dishes = rows.map(r => ({ id: r.id, name: r.name, items: r.ingredients?.map(([id, n]) => n === 1 ? id : null) }));
  if (!dishes.every(d => positive(d.id) && d.id <= 4 && d.items?.length === 4 && new Set(d.items).size === 4
    && d.items.every(item => item?.startsWith(prefix)))) return null;
  return dishes;
}

// 四菜的共享关系为 烤鱼—橄榄油—饺子—面粉—姜饼—糖—热红酒。
// 固定中间两道菜的数量后，端点菜一定取剩余最大值。只需检查分段线性函数
// 的折点、边界和它们与面粉约束的交点，不按背包数量枚举。
export function foodPlan(config, detail, stock, { strategy, reserve }, lastDay) {
  const dishes = recipes(config), today = detail?.todayFood;
  if (!dishes || !natural(reserve) || !['final', 'today', 'all'].includes(strategy)
    || !Array.isArray(today) || !today.length || !today.every(id => dishes.some(d => d.id === id))
    || !positive(detail.normalScore) || !positive(detail.recommendScore)) return null;
  const all = strategy === 'all' || (strategy === 'final' && lastDay);
  const available = item => balance(stock, item, reserve);
  for (const d of dishes) {
    d.recommended = today.includes(d.id);
    d.score = d.recommended ? detail.recommendScore : detail.normalScore;
    d.enabled = all || d.recommended;
    d.capacity = Math.min(...d.items.map(available));
    d.max = d.enabled ? d.capacity : 0;
  }
  const path = [3, 1, 4, 2].map(id => dishes.find(d => d.id === id));
  const shared = [];
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
    const common = path[i].items.filter(item => path[j].items.includes(item));
    if (common.length !== Number(j === i + 1)) return null;
    if (common.length) shared.push(available(common[0]));
  }
  const [fish, dumpling, ginger, wine] = path, [oil, flour, sugar] = shared;
  const xs = [0, dumpling.max, oil - fish.max], ys = [0, ginger.max, sugar - wine.max];
  let best;
  for (const x of [...xs, ...ys.map(y => flour - y)]) {
    if (x < 0 || x > dumpling.max) continue;
    for (const y of [...ys, flour - x]) {
      if (y < 0 || y > ginger.max || x + y > flour) continue;
      const counts = [Math.min(fish.max, oil - x), x, y, Math.min(wine.max, sugar - y)];
      const score = counts.reduce((s, n, i) => s + n * path[i].score, 0);
      const recommended = counts.reduce((s, n, i) => s + (path[i].recommended ? n : 0), 0);
      if (!best || score > best.score || score === best.score && recommended > best.recommended) best = { counts, score, recommended };
    }
  }
  if (!best || !natural(best.score)) return null;
  const batches = path.map((d, i) => ({ ...d, count: best.counts[i] })).filter(d => d.count)
    .sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.id - b.id);
  const missing = dishes.filter(d => d.enabled).map(d => ({ ...d, needs: d.items.filter(item => !available(item)) }))
    .filter(d => d.needs.length).sort((a, b) => a.needs.length - b.needs.length || Number(b.recommended) - Number(a.recommended));
  return { dishes, batches, score: best.score, ask: missing[0]?.needs[0] };
}

function scoreTier(config, detail) {
  if (!natural(detail?.score) || !natural(detail.claimedId)) return null;
  const next = table(config, 'YuanDanFoodScoreRewardCfg').filter(t => t.id === detail.claimedId + 1);
  return next.length === 1 && positive(next[0].score) && next[0].score <= detail.score ? next[0].id : null;
}

export function foodView(config, detail, key) {
  if (!natural(detail?.score)) return { text: '美食进度尚未同步', ready: false };
  if (key === 'holidayFoodReward') {
    const tier = scoreTier(config, detail);
    return { text: `当前 ${detail.score} 分 · ${tier ? '可领取第 ' + tier + ' 档' : '暂无可领档位'}`, ready: !!tier };
  }
  const today = recipes(config)?.filter(d => detail.todayFood?.includes(d.id)).map(d => d.name).join('、');
  return { text: `美食盛宴 ${detail.score} 分 · 今日推荐：${today || '等待同步'}`, ready: false };
}

export async function queryFood(client, row, sub) {
  const { detail } = await client.request('QueryFoodDetailRequest', { activityId: automationWireId(row.activityId) }, 'QueryFoodDetailResponse');
  if (!natural(detail?.score) || !natural(detail.claimedId)) throw Error('美食盛宴进度未完整返回');
  sub.foodDetail = detail;
  return detail;
}

function aidContext(client, player, allowed) {
  const identity = () => [player?.playerId, player?.worldId, player?.guildId].map(idOf);
  const ids = identity();
  if (ids.some(id => !id)) return null;
  return { self: ids[0], allowed: () => allowed() && identity().every((id, i) => id === ids[i]) };
}

async function readAid(client, own, materials) {
  const name = own ? 'MyGuildAid' : 'GuildAidList';
  const reply = await client.request(name + 'Request', { type: aidType }, name + 'Response');
  const rows = own ? reply.aids : reply.askItems;
  if (!Array.isArray(rows) || new Set(rows.map(r => idOf(r.reqId))).size !== rows.length
    || rows.some(r => !idOf(r.reqId) || !natural(r.endTime) || own && !materials.has(r.reqItemId))) throw Error('活动互助列表不完整');
  return rows.filter(r => materials.has(r.reqItemId));
}

async function myAid({ client, aid, materials, send, scope, ledger, day }) {
  const read = () => readAid(client, true, materials);
  let mine = await read();
  const askPrefix = `ask:${day}:`;
  const asks = Object.entries(ledger.keyRecords(scope + askPrefix));
  for (const [key, record] of asks) {
    if (!record.confirmed && mine.some(r => r.reqItemId === record.details.item && !record.details.before.includes(idOf(r.reqId)))) {
      ledger.resolveKey(key, true);
    }
  }
  const ready = mine.filter(row => idOf(row.helper?.playerId)).map(row => idOf(row.reqId)).sort();
  if (ready.length) {
    await send({ token: 'collect:' + digest(ready), title: '领取盟友赠送的食材', request: 'GotMyGuildAidRequest',
      body: { type: aidType }, guard: aid.allowed, verify: async () => {
        mine = await read();
        return !mine.some(row => ready.includes(idOf(row.reqId)));
      } });
  }
  return { mine, asks, askPrefix, read };
}

async function askForFood({ client, send, aid }, state, detail, item) {
  const { mine, asks, askPrefix, read } = state;
  if (!item || !positive(detail.dailyAskLimit) || asks.length >= detail.dailyAskLimit
    || detail.dailyAid >= detail.dailyAskLimit || asks.some(([, r]) => !r.confirmed)
    || mine.some(r => r.endTime > clock(client) || idOf(r.helper?.playerId))) return;
  const before = mine.map(r => idOf(r.reqId));
  await send({ token: askPrefix + asks.length, title: '求助食材 · ' + nameOf(item), request: 'GuildAidAskRequest',
    guard: aid.allowed, body: { type: aidType, reqItemId: item }, details: { before, item },
    verify: async () => (await read()).some(r => r.reqItemId === item && !before.includes(idOf(r.reqId))) });
}

async function giftFood(ctx, dishes) {
  const { client, config, player, options, aid, materials, send, inventory, ledger, scope, lastDay } = ctx;
  if (options.target !== 'all' && (options.target !== 'selected' || !options.memberIds.length)) return;
  const read = () => readAid(client, false, materials);
  const requests = (await read()).filter(r => r.endTime > clock(client) && idOf(r.asker?.playerId) && idOf(r.asker.playerId) !== aid.self
    && (options.target === 'all' || options.memberIds.includes(idOf(r.asker.playerId))) && !ledger.hasKey(scope + 'gift:' + idOf(r.reqId)));
  if (!requests.length || !aid.allowed()) return;
  const roster = await readGuildMembers(client, config, player);
  if (roster.state !== 'member' || !aid.allowed()) return;
  const members = new Set(roster.members.map(r => r.id));
  let stock = await inventory(), current = requests;
  const [hour, minute] = options.giftTime.split(':').map(Number);
  const release = options.surplus && lastDay && (clock(client) + 28800) % 86400 >= hour * 3600 + minute * 60;
  let sent = 0;
  for (const row of requests.sort((a, b) => a.askTime - b.askTime)) {
    if (!aid.allowed() || sent >= 5) break;
    const item = row.reqItemId, id = idOf(row.reqId);
    if (!members.has(idOf(row.asker.playerId)) || row.endTime <= clock(client)
      || !current.some(r => idOf(r.reqId) === id && idOf(r.asker?.playerId) === idOf(row.asker.playerId) && r.reqItemId === item)) continue;
    // 即使仅做推荐菜，仍保护非推荐菜能用掉的食材。共享食材按各菜容量之和保守预留。
    const needed = dishes.filter(d => d.items.includes(item)).reduce((sum, d) => sum + Math.min(...d.items.map(i => balance(stock, i, options.reserve))), 0);
    const keep = Math.max(options.reserve + needed, release ? 0 : options.giftReserve);
    const before = stock.get(item) ?? 0;
    if (before <= keep) continue;
    const result = await send({ token: 'gift:' + id, title: '赠送食材 · ' + nameOf(item), request: 'GuildAidHelpRequest',
      body: { type: aidType, reqId: [automationWireId(id)] }, guard: () => aid.allowed() && clock(client) < row.endTime,
      verify: async () => {
        current = await read();
        stock = await inventory();
        return !current.some(r => idOf(r.reqId) === id) && (stock.get(item) ?? 0) === before - 1;
      } });
    if (!result) break;
    sent++;
  }
}

export async function runFeast({ client, config, row, sub, player, key, allowed, ledger, getSettings, inventory, emit, scheduler }) {
  const window = festivalTaskWindow(row, sub), day = dayOf(clock(client)), lastDay = day === dayOf(window.endTime - 1);
  const options = getSettings()?.feast, signature = JSON.stringify(options), rewards = key === 'holidayFoodReward';
  const active = () => {
    if (!allowed()) return false;
    const settings = getSettings();
    // 未保存过整套配置的旧角色仍可单独通过原生任务开关领奖。
    if (rewards) return !settings || settings.schedule?.[key] === true;
    return settings?.schedule?.[key] === true && !!options && JSON.stringify(settings.feast) === signature;
  };
  if (!active() || !ledger) return emit({ skipped: true, reason: '美食挂机未开启或账本不可用' });
  const scope = `feast:${idOf(row.activityId)}:${row.startTime}:${window.startTime}:`;
  const activityId = automationWireId(row.activityId), read = () => queryFood(client, row, sub);
  const send = ({ token, guard = active, verify, ...op }) => claimOnce(client, { ledger, key: scope + token,
    response: null, enabled: guard, report: emit, ...op, beforeSend: () => {
      if (!guard()) throw Object.assign(Error('活动、联盟或设置已变化'), { notSent: true });
    }, verify: async reply => {
      // 回读失败不代表原请求未发送，不能撤销原操作的防重记录。
      try { return await verify(reply); } catch { return false; }
    } });
  scheduler?.defer(key, Math.min(scheduler.nextDay(), scheduler.now() + (rewards ? 180 : 60)));
  let detail = await read();
  // 断线时可能只丢了回执。只有后续进度明确越过原档位或制作次数时才补记成功。
  const pending = rewards ? 'score:' : `cook:${day}:`;
  for (const [recordKey, record] of ledger.pendingKeyRecords(scope + pending)) {
    const evidence = record.details;
    if (rewards ? detail.claimedId >= evidence.tier : detail.makeTimes > evidence.times && detail.score > evidence.score) {
      ledger.resolveKey(recordKey, true);
    }
  }
  if (rewards) {
    for (let i = 0; i < 8 && active(); i++) {
      const tier = scoreTier(config, detail);
      if (!tier) return i ? undefined : emit({ skipped: true, reason: '暂无可领美食积分奖励' });
      if (!await send({ token: 'score:' + tier, title: `美食积分 · 第 ${tier} 档起`, request: 'ClaimFoodRewardRequest', body: { activityId }, details: { tier },
        verify: async () => { detail = await read(); return detail.claimedId >= tier; } })) break;
    }
    return;
  }
  const dishes = recipes(config);
  if (!dishes || !active()) return emit({ skipped: true, reason: '菜谱或活动状态未确认' });
  const aid = aidContext(client, player, active), materials = new Set(dishes.flatMap(d => d.items));
  const ctx = { client, config, player, options, aid, materials, send, scope, ledger, day, inventory, lastDay };
  let state;
  if (aid && options.ask) {
    try { state = await myAid(ctx); }
    catch (error) { emit({ ok: false, label: '读取食材求助', error: error.message }); }
  }
  let previous;
  for (let i = 0; i < 8 && active(); i++) {
    const stock = await inventory();
    if (previous && previous.items.some(item => (stock.get(item) ?? 0) > previous.stock.get(item) - previous.count)) {
      return emit({ skipped: true, reason: '制作已结算，等待背包同步后重新计算' });
    }
    const plan = foodPlan(config, detail, stock, options, lastDay);
    if (!plan || !natural(detail.makeTimes)) return emit({ skipped: true, reason: '当日推荐菜、积分或配方未同步' });
    const batch = plan.batches[0];
    if (!batch) {
      if (!i) emit({ skipped: true, reason: '当前策略下暂无可制作的菜品' });
      if (state && aid.allowed()) await askForFood(ctx, state, detail, plan.ask);
      if (aid && options.gift && aid.allowed()) await giftFood(ctx, dishes);
      return;
    }
    const count = Math.min(99, batch.count), score = detail.score, times = detail.makeTimes;
    const token = `cook:${day}:${times}:${score}`;
    const result = await send({ token, title: `制作${batch.name} ×${count}`, request: 'MakeFoodRequest', response: 'MakeFoodResponse',
      body: { activityId, foodId: batch.id, count }, details: { times, score }, verify: async reply => {
        detail = await read();
        return idOf(reply?.activityId) === idOf(row.activityId) && positive(reply.gained)
          && reply.score > score && detail.score >= reply.score;
      } });
    if (!result) return;
    previous = { stock, items: batch.items, count };
    scheduler?.clearTask('holidayFoodReward');
  }
}
