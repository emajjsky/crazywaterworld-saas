import { automationWireId, exactAutomationId, resourceReserve } from './automation-policy.mjs';
import { clock, dayOf, natural, positive, table, hasReward, digest } from './activity-actions.mjs';
import { festivalTaskWindow, sockPlantingWindow } from './activity-availability.mjs';
import { claimOnce } from './extra-free-rewards.mjs';
import { bingoView, runBingo } from './holiday-bingo.mjs';
import { foodView, queryFood, runFeast } from './holiday-feast.mjs';
import { syncFestivalDay } from './free-rewards.mjs';
import { rowsForSeason, seasonOf } from './season-config.mjs';
import { holidayTasks, holidayKeys, holidayBoardKeys, holidaySub, isHoliday, sockId, seedId, basketId, ticketId } from './holiday-tasks.mjs';
import { factoryInsertions } from './factory-insert-store.mjs';
import { makeTypeResolver, runWorld } from './world.mjs';
import { farmInventory } from './farm-planting.mjs';
import { farmUsesManualPlanting } from './farm-settings.mjs';
import { normalize } from './worlds.mjs';

const subAt = (row, key, time) => holidaySub(row, key, time, festivalTaskWindow);
const eventId = row => 'festival:' + exactAutomationId(row.activityId);
const dailyClaims = new Set(['holidayDeal', 'holidayWishGift', 'holidayCharge', 'holidayKoi']);
const claimKey = (row, key, day, token) => `holiday:${exactAutomationId(row.activityId)}:${row.startTime}:${key}:${dailyClaims.has(key) ? day : 'event'}:${digest(token)}`;
const validRow = (row, now) => {
  const window = festivalTaskWindow(row);
  return isHoliday(row) && exactAutomationId(row.activityId) && window && window.startTime <= now && now < window.endTime;
};
const unique = rows => rows.length === 1 ? rows[0] : null;
const waiting = text => ({ text, ready: false });
const offer = (text, op) => ({ text, ready: true, op });
const unconfirmed = '当前进度或配置尚未同步';
const prizeNames = ['', '双旦豪礼', '一等奖', '二等奖', '三等奖', '参与奖'];
const BUSINESS_BLOCKING = 5;
const cakeBatchSizes = [50, 10, 1];
const cakeBatchLimits = new WeakMap();
const ticketNumber = num => Number.isSafeInteger(num) && num > 0 && num < 100000 ? String(num) : null;
const assets = (config, items) => (items ?? []).map(([id, count]) =>
  `${config?.materialName?.(id) || id.replace('活动26双旦_', '')} ×${count}`).join('、');

function matchesReward(reply, expected) {
  const actual = normalize(reply?.reward)?.asset;
  return Array.isArray(actual) && expected.length === actual.length
    && expected.every(([id, num]) => actual.some(item => item.id === id && item.num === num));
}

const cakeCost = sub => {
  const cost = normalize(sub.cakeDetail?.cost);
  return cost?.id === ticketId && positive(cost.num) ? cost.num : null;
};

function cakeTicketPlan(sub, stock) {
  const cost = cakeCost(sub);
  if (!cost) return waiting('圣诞礼券消耗尚未同步');
  const tickets = stock.get(ticketId) ?? 0;
  const text = `圣诞礼券 ${tickets} 张 · 每次许愿使用 ${cost} 张`;
  return tickets < cost ? waiting(text) : { text, ready: true, cost, tickets };
}

function cakeRewardChoices(config, row, player, cake, history) {
  const season = positive(row.season) ? row.season : seasonOf(player);
  const lottery = table(config, 'YuanDanCakeLotteryCfg');
  if (!lottery.length) return null;
  const rewards = table(config, 'YuanDanSelectRewardLibCfg');
  const selected = {};
  for (const { id, choiceRewardId } of lottery.filter(prize => positive(prize.choiceRewardId))) {
    const stock = rewards.filter(reward => reward.libId === choiceRewardId && positive(reward.rewardId)
      && natural(reward.season) && reward.season <= season && natural(reward.selectCount)
      && (reward.selectCount === 0 || (cake.selectUsed?.[reward.rewardId] ?? 0) < reward.selectCount));
    const recent = history.find(record => record.rewardId === id && stock.some(reward => reward.rewardId === record.selectedRewardId));
    const choice = recent?.selectedRewardId ?? stock[0]?.rewardId;
    if (!choice) return null;
    // 原客户端按大奖格编号提交自选奖励，奖励库编号仅用于查找选项。
    selected[id] = choice;
  }
  return selected;
}

async function runHolidayTickets(client, config, { row, sub, player, ledger, allowed, emit, scheduler, inventory }) {
  const request = 'SpinCakeLotteryRequest', response = 'SpinCakeLotteryResponse';
  const defer = seconds => scheduler?.defer('holidayTickets', Math.min(scheduler.nextDay(), scheduler.now() + seconds));
  if (!ledger || !client.protocol?.[request] || !client.protocol?.[response]) return emit({ skipped: true, reason: '圣诞星愿暂不可运行' });
  const cake = sub.cakeDetail;
  const view = cakeTicketPlan(sub, await inventory());
  if (!allowed()) return;
  if (!view.ready) {
    defer(60);
    return emit({ skipped: true, reason: view.text });
  }
  const times = cake?.times ?? 0;
  if (!natural(times)) return emit({ skipped: true, reason: '圣诞星愿进度尚未同步' });
  const activityId = automationWireId(row.activityId);
  const scope = `holiday-tickets:${exactAutomationId(row.activityId)}:${row.startTime}:`;
  for (const [key, record] of Object.entries(ledger.keyRecords())) {
    if (!key.startsWith(scope) || record.confirmed || record.expired) continue;
    if (times > record.details?.times || view.tickets < record.details?.tickets) ledger.resolveKey(key, true);
    else if (times === record.details?.times && agedReservation(ledger, key, 60)) {
      ledger.retireUnknownKey(key, record, { releaseSlot: true });
    } else {
      defer(60);
      return emit({ skipped: true, reason: '圣诞星愿进度正在同步，挂机会继续检查' });
    }
  }
  let history = [];
  if (times && client.protocol.CakeLotteryRecordsRequest && client.protocol.CakeLotteryRecordsResponse) {
    try {
      const result = await client.request('CakeLotteryRecordsRequest', { activityId }, 'CakeLotteryRecordsResponse');
      history = [...(result.record ?? [])].sort((a, b) => b.time - a.time);
    } catch { /* 历史不可用时沿用当前奖池的默认项。 */ }
  }
  const selectedReward = cakeRewardChoices(config, row, player, cake, history);
  if (!selectedReward) {
    defer(60);
    return emit({ skipped: true, reason: '当前赛季的星愿奖池尚未同步' });
  }
  const limit = cakeBatchLimits.get(client);
  const maxBatch = limit?.scope === scope ? limit.maxBatch : cakeBatchSizes[0];
  const num = scheduler ? cakeBatchSizes.find(size => size <= maxBatch && view.tickets >= view.cost * size) : 1;
  let nextBatch;
  const canSend = () => allowed() && sub.cakeDetail === cake && cakeCost(sub) === view.cost && (cake.times ?? 0) === times;
  const reply = await claimOnce(client, { ledger, key: scope + times, request, response, enabled: canSend,
    body: { activityId, selectedReward, num }, title: `圣诞星愿 · 许愿 ${num} 次`, details: { times, tickets: view.tickets },
    beforeSend: () => {
      if (!canSend()) throw Object.assign(Error('星愿状态已变化'), { notSent: true });
    },
    verify: result => positive(result.actualNum) && result.actualNum <= num && natural(result.score),
    onRejected(error) {
      if (num > 1 && error.request === request && error.prompt?.prompt === BUSINESS_BLOCKING) {
        nextBatch = cakeBatchSizes.find(size => size < num);
        cakeBatchLimits.set(client, { scope, maxBatch: nextBatch });
      }
    },
    report(entry) {
      if (nextBatch) return emit({ skipped: true, reason: `服务器拒绝本次 ${num} 连，挂机将重新核对库存和进度后尝试 ${nextBatch} 次许愿` });
      emit(entry.status === 'unknown' && scheduler
        ? { skipped: true, reason: '圣诞星愿进度正在同步，挂机会继续检查' } : entry);
    },
  });
  if (reply) {
    cake.times = natural(reply.times) && reply.times > times ? reply.times : times + reply.actualNum;
    cake.cakeScore = reply.score;
    if (natural(reply.layer)) cake.layer = reply.layer;
    if (natural(reply.topTimes)) cake.topTimes = reply.topTimes;
    for (const id of reply.rewardIds ?? []) {
      const reward = selectedReward[id];
      if (reward) {
        cake.selectUsed ??= {};
        cake.selectUsed[reward] = (cake.selectUsed[reward] ?? 0) + 1;
      }
    }
    scheduler?.clearTask('holidayScore');
  }
  defer(nextBatch || reply && view.tickets >= (reply.actualNum + 1) * view.cost ? 5 : 60);
  return Boolean(reply);
}

// 不复用联动礼包的 packId 去重：两期特惠都使用 1000，但发放不同的物品。
function rewardPlan({ config, row, player, now, key, sub }) {
  const season = positive(row.season) ? row.season : seasonOf(player);
  const cfg = name => table(config, 'YuanDan' + name + 'Cfg');
  const active = sub.dailyActive;
  if (key === 'holidaySign') {
    const start = festivalTaskWindow(row).startTime;
    const day = dayOf(now) - dayOf(start) + 1;
    const sign = unique(cfg('Sign').filter(r => r.signDay === day));
    if (dayOf(festivalTaskWindow(row, sub).startTime) !== dayOf(start) || !positive(sign?.rewardId) || !Array.isArray(active?.checkInId))
      return waiting('今天的免费签到日尚未确认，已跳过补签');
    if (active.checkInId.includes(sign.rewardId)) return waiting(`第 ${day} 天已签到`);
    return offer(`第 ${day} 天 · ${assets(config, sign.rewards)}`, {
      token: sign.rewardId, request: 'ClaimActivityDailyCheckInRewardRequest', response: 'ClaimActivityDailyCheckInRewardResponse',
      body: { checkId: sign.rewardId }, verify: r => r.checkId?.includes(sign.rewardId),
      apply: r => { active.checkInId = [...r.checkId]; },
    });
  }
  if (key === 'holidayActive') {
    if (!active) return waiting(unconfirmed);
    const score = active.activeScore ?? 0, claimed = active.claimedRewardId ?? 0;
    const tiers = cfg('ActiveReward');
    if (!tiers.length || !natural(score) || !natural(claimed)) return waiting(unconfirmed);
    const next = tiers.find(r => r.rewardId === claimed + 1);
    if (!next) return waiting(`活跃 ${score} 分 · 已领取 ${claimed} 档`);
    const text = `活跃 ${score} / ${next.score} 分 · 第 ${next.rewardId} 档 ${assets(config, [next.reward])}`;
    if (!positive(next.score) || score < next.score) return waiting(text);
    return offer(text, { token: next.rewardId, request: 'ClaimActivityDailyActiveRewardRequest', response: 'ClaimActivityDailyActiveRewardResponse',
      verify: r => r.claimedId >= next.rewardId && tiers.some(t => t.rewardId === r.claimedId && t.score <= score),
      apply: r => { active.claimedRewardId = r.claimedId; }, repeat: true });
  }
  if (key === 'holidayCharge') {
    const detail = sub.dailyAccumulateCharge, paid = detail?.todayPaidMoney ?? 0;
    const tiers = rowsForSeason(cfg('DailyRecharge'), season).filter(r => positive(r.amount) && positive(r.id)).sort((a,b) => a.amount - b.amount);
    if (!natural(paid) || !Array.isArray(detail?.claimedDailyCumulativeId) || !tiers.length) return waiting(unconfirmed);
    const next = tiers.find(r => !detail.claimedDailyCumulativeId.includes(r.id));
    if (!next) return waiting('今天的累充奖励已全部领取');
    const text = `今日累充 ${paid} / ${next.amount} · ${assets(config, next.rewards)}`;
    if (paid < next.amount) return waiting(text);
    return offer(text, { token: next.id, request: 'ClaimFestivalCumulativeRewardRequest', response: null, body: { activityId: automationWireId(row.activityId), cumulativeId: next.id },
      claimed: current => current?.dailyAccumulateCharge?.claimedDailyCumulativeId?.includes(next.id),
      rewards: next.rewards, apply: () => { if (!detail.claimedDailyCumulativeId.includes(next.id)) detail.claimedDailyCumulativeId.push(next.id); }, repeat: true });
  }
  if (key === 'holidayDeal' || key === 'holidayWishGift') {
    const deal = key === 'holidayDeal';
    const rows = deal ? rowsForSeason(cfg('DailyDeal'), season) : cfg('LimitPack');
    const pack = unique(rows.filter(r => r.instanceId === sub.instanceId && positive(r.instanceId) && r.price === 0 && !r.chargeId));
    const bought = deal ? sub.dailyCombGift?.boughtGiftId : sub.dailySelectGift?.boughtTimes;
    if (!positive(pack?.packId) || !bought || (deal ? !Array.isArray(bought) : !natural(bought[pack.packId] ?? 0))) return waiting(unconfirmed);
    if (deal ? bought.includes(pack.packId) : bought[pack.packId] > 0) return waiting(`${pack.name} · 今日已领`);
    return offer(`${pack.name} · ${assets(config, pack.rewards ?? pack.fixedRewards)}`, {
      token: `${sub.instanceId}:${pack.packId}`, request: deal ? 'ClaimDailyCombGiftRequest' : 'ClaimFreeSelectGiftRequest', response: null,
      claimed: current => deal ? current?.dailyCombGift?.boughtGiftId?.includes(pack.packId) === true
        : (current?.dailySelectGift?.boughtTimes?.[pack.packId] ?? 0) > 0,
      rewards: pack.rewards ?? pack.fixedRewards,
      body: { giftId: pack.packId, ...(deal ? { instanceId: sub.instanceId } : {}) },
      apply: () => { if (deal) { if (!bought.includes(pack.packId)) bought.push(pack.packId); } else bought[pack.packId] = 1; },
    });
  }
  if (key === 'holidayScore') {
    const cake = sub.cakeDetail, score = cake?.cakeScore ?? 0, claimed = cake?.claimedId ?? 0;
    const tiers = cfg('CakeAccReward');
    if (!cake || !tiers.length || !natural(score) || !natural(claimed)) return waiting(unconfirmed);
    const next = tiers.find(r => r.id === claimed + 1);
    const text = `已许愿 ${cake.times ?? 0} 次 · 大奖 ${cake.topTimes ?? 0} 次 · 积分 ${score}` + (next ? ` / ${next.score}` : ' · 已领完');
    if (!positive(next?.score) || next.score > score) return waiting(text);
    return offer(text, { token: next.id, request: 'ClaimCakeLotteryRewardRequest', response: null, body: { activityId: automationWireId(row.activityId) },
      claimed: current => current?.cakeDetail?.claimedId >= next.id, rewards: next.rewards,
      apply: () => { cake.claimedId = Math.max(cake.claimedId ?? 0, next.id); }, repeat: true });
  }
}

async function koiPlan({ client, row, now }) {
  const body = { activityId: automationWireId(row.activityId) };
  const { detail } = await client.request('QueryKoiDetailRequest', body, 'QueryKoiDetailResponse');
  if (!detail || (detail.today && !Array.isArray(detail.today.ticket))) return waiting(unconfirmed);
  const tickets = detail.today?.ticket ?? [];
  const midnight = dayOf(now) * 86400 - 28800;
  const draw = detail.drawTime;
  const published = midnight + 21 * 3600;
  const serverDraw = positive(draw) && draw < 86400 ? midnight + draw : draw || published;
  if (!positive(serverDraw) || dayOf(serverDraw) !== dayOf(now)) return waiting('开奖日期尚未同步');
  const cutoff = Math.min(serverDraw, published);
  const time = new Date(cutoff * 1000).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const numbers = tickets.map(t => `${ticketNumber(t.number) ?? '待确认'} ${prizeNames[t.prize] ?? ''}`.trim()).join('、');
  const text = `${time} 开奖 · ${numbers ? '我的号码 ' + numbers : now >= cutoff ? '今日抽号已截止' : '今天尚未抽号'}`;
  if (tickets.some(t => t.source === 1) || now >= cutoff || detail.today?.winNum > 0) return waiting(text);
  return offer(text, { token: 'free', request: 'DrawKoiTicketRequest', response: 'DrawKoiTicketResponse', cutoff,
    verify: r => exactAutomationId(r.activityId) === exactAutomationId(row.activityId) && r.ticket?.source === 1 && !!ticketNumber(r.ticket.number) });
}

async function socksPlan({ client, config, player, stock, now, settings }) {
  const window = sockPlantingWindow(client.festivals, table(config, 'FarmlandPlantCfg'), now);
  if (!window) return waiting(unconfirmed);
  const water = normalize(await client.request('OnWaterRequest', {}, 'OnWaterResponse'));
  const typeOf = makeTypeResolver(config), reserved = factoryInsertions(player);
  const plots = water.building?.filter(b => typeOf(b.buildingId) === '农田' && b.level > 0 && !b.buildStartTime && !b.buildFinishTime
    && !reserved[b.buildingId]?.jobs?.length && !reserved[b.buildingId]?.flight) ?? [];
  const planted = plots.filter(b => b.farm?.productId === sockId);
  const ripe = planted.filter(b => positive(b.farm.ripeTime) && b.farm.ripeTime <= now);
  const empty = plots.filter(b => !b.farm?.productId);
  const seeds = stock.get(seedId) ?? 0;
  const available = Math.max(0, seeds - resourceReserve(settings, seedId));
  const text = `种子 ${seeds} 颗 · 已种 ${planted.length} 块 · 成熟 ${ripe.length} 块 · 空田 ${empty.length} 块 · 基础生长 ${window.duration / 60} 分钟`;
  if (water.autoFarming) return waiting(text + '。游戏内自动种植已开启，请先在游戏内关闭。');
  const harvest = !settings || settings.farm.harvest && !settings.factory?.blockedCollectionTypes?.includes('农田');
  if (ripe.length && harvest) return offer(text, { request: 'FarmHarvestRequest', response: 'FarmHarvestResponse', body: { buildingId: ripe.map(b => b.buildingId) } });
  if (!empty.length || !available) return waiting(text);
  if (now >= window.cutoff) return waiting(text + '。剩余时间不足以成熟。');
  const args = empty.slice(0, available).map(b => ({ buildingId: b.buildingId, productId: sockId }));
  return offer(`${text} · 优先播种 ${args.length} 块`, { request: 'FarmPlantRequest', response: 'OkResponse',
    costs: [{ id: seedId, num: args.length }], body: { args }, cutoff: window.cutoff });
}

async function partyState(client) {
  const { state } = await client.request('MergePartyInfoRequest', {}, 'MergePartyInfoResponse');
  if (!Array.isArray(state?.collection) || !Array.isArray(state.cell)) throw Error('圣诞清单尚未同步');
  return state;
}

function partyPlan({ config, state, hasClaim = () => false }) {
  const pieces = table(config, 'MergePartyPieceCfg'), groups = table(config, 'MergePartyAtlasCfg');
  const known = new Map(state.collection.map(p => [p.pieceId, p]));
  const listed = pieces.filter(p => groups.some(g => g.groupId === p.groupId));
  if (!listed.length || !Array.isArray(state.claimedGroup)) return waiting(unconfirmed);
  const collected = listed.filter(p => known.has(p.pieceId));
  const summary = `清单 ${collected.length} / ${listed.length}`;
  let pending = false;
  const available = token => {
    if (!hasClaim(token)) return true;
    pending = true;
    return false;
  };
  const claim = collected.find(p => !known.get(p.pieceId).claimed && available('piece:' + p.pieceId));
  if (claim) {
    const reward = groups.find(group => group.groupId === claim.groupId)?.singleReward;
    return offer(`${summary} · 可领${claim.name}奖励`, { token: 'piece:' + claim.pieceId,
      request: 'MergePartyClaimPieceRequest', response: null, body: { pieceId: claim.pieceId }, rewards: reward ? [reward] : [],
      check: s => s.collection.some(p => p.pieceId === claim.pieceId && p.claimed) });
  }
  for (const group of groups) {
    const all = listed.filter(p => p.groupId === group.groupId);
    if (all.length && !state.claimedGroup.includes(group.groupId) && all.every(p => known.has(p.pieceId)) && available('group:' + group.groupId))
      return offer(`${summary} · 可领${group.name}整组奖励`, { token: 'group:' + group.groupId,
        request: 'MergePartyClaimGroupRequest', response: null, body: { groupId: group.groupId },
        rewards: group.groupRewards, check: s => s.claimedGroup.includes(group.groupId) });
  }
  // progressClaimed 和 tier 都使用清单解锁数量，例如 2、4、6。
  const claimed = state.progressClaimed ?? 0;
  if (!natural(claimed)) return waiting(unconfirmed);
  const next = table(config, 'MergePartyProgressCfg').filter(item => positive(item.count) && item.count > claimed)
    .sort((a, b) => a.count - b.count)[0];
  const text = next ? `${summary} · ${next.count} 项奖励：${assets(config, [next.reward])}` : summary;
  if (next && collected.length >= next.count && available('count:' + next.count)) {
    return offer(text, { token: 'count:' + next.count, request: 'MergePartyClaimProgressRequest', response: null,
      body: { tier: next.count }, rewards: [next.reward], check: s => s.progressClaimed >= next.count });
  }
  return waiting(pending ? `${text} · 领取结果待确认` : text);
}

const partyBoardAction = key => holidayBoardKeys.includes(key);
const partyBoardScope = row => `holiday-board:${exactAutomationId(row.activityId)}:${row.startTime}:`;
const partyPiece = cell => cell?.piece?.pieceId || '';
const partyCell = (state, id) => state.cell.find(cell => cell.cellId === id);
const partyStashCount = (state, ids) => (state.stash ?? []).filter(piece => ids.includes(piece.pieceId)).length;
const partyPieceCount = (state, ids) => state.cell.filter(cell => cell.state === 2 && ids.includes(partyPiece(cell))).length
  + partyStashCount(state, ids);
const plotSize = state => Array.isArray(state.plot) && state.plot.every(natural) ? state.plot.length : null;
const partyPlotCapacity = 4;
const validPartyBoard = state => Array.isArray(state.unlockedRegion) && !!state.cell.length
  && state.cell.every(cell => natural(cell?.cellId) && [0, 1, 2].includes(cell.state))
  && new Set(state.cell.map(cell => cell.cellId)).size === state.cell.length;
const partyPending = () => ({ ...waiting('棋盘正在同步，挂机会继续检查'), status: 'pending' });
const partyEmpty = (state, blocked) => state.cell.filter(cell => cell.state === 2 && !partyPiece(cell) && !blocked.has(cell.cellId))
  .map(cell => cell.cellId).sort((a, b) => a - b);

function confirmedPartyAction(state, evidence, baskets) {
  if (!evidence || !validPartyBoard(state)) return false;
  if (evidence.action === 'harvest') return natural(baskets) && baskets <= evidence.basketsBefore - evidence.cost;
  if (evidence.action === 'stash') return Array.isArray(state.stash) && state.stash.length < evidence.stashBefore;
  const source = partyCell(state, evidence.from);
  if (evidence.action === 'box') return !!source && (partyPiece(source) !== evidence.pieceId
    || natural(source.piece?.left) && source.piece.left < evidence.left);
  if (!source || partyPiece(source) === evidence.pieceId) return false;
  if (evidence.action === 'plant') return plotSize(state) > evidence.treesBefore;
  if (evidence.action === 'use') return true;
  if (evidence.to === undefined) return Array.isArray(evidence.cookieIds) && (evidence.cookieIds.includes(partyPiece(source))
    || partyPieceCount(state, evidence.cookieIds) > evidence.cookiesBefore);
  const target = partyCell(state, evidence.to);
  return evidence.regions?.some(id => state.unlockedRegion.includes(id))
    || partyPiece(target) === evidence.nextId && (evidence.targetState !== 1 || target?.state === 2)
    || evidence.targetState === 1 && target?.state === 2 && !partyPiece(target);
}

function canReplanPartyAction(state, evidence, baskets) {
  if (!evidence || !validPartyBoard(state)) return false;
  if (evidence.action === 'harvest') return natural(baskets) && baskets >= evidence.basketsBefore;
  return true;
}

const agedReservation = (ledger, key, seconds) => Date.now() - (ledger.reservationTime(key) ?? 0) >= seconds * 1000;

function partyCost(sub) {
  const cost = normalize(sub.mergeParty?.cost);
  return cost?.id === basketId && cost.num === 1 ? cost.num : null;
}

function partyBasketPlan({ state, sub, baskets, cells, pieces, pending, blocked }) {
  const trees = plotSize(state);
  if (trees === null || trees > partyPlotCapacity) return waiting('花坛里的圣诞树数量尚未同步');
  if (pending.some(evidence => evidence.action === 'plant')) return partyPending();
  const tree = pieces.get('礼盒1');
  const from = cells.find(cell => partyPiece(cell) === tree?.pieceId)?.cellId;
  if (trees < partyPlotCapacity && from !== undefined && tree.type === '生产器' && tree.groupId === '礼盒') {
    return offer(`花坛已种 ${trees} 棵 · 可再种 1 棵圣诞树`, {
      request: 'MergePartyProduceRequest', response: 'MergePartyProduceResponse', body: { cellId: from },
      evidence: { action: 'plant', from, pieceId: tree.pieceId, treesBefore: trees },
    });
  }
  if (!trees) return waiting('花坛里还没有可采摘的圣诞树');
  const cost = partyCost(sub);
  if (!cost) return waiting('采摘篮消耗尚未确认');
  if (!natural(baskets)) return waiting('采摘篮库存尚未同步');
  const text = `采摘篮 ${baskets} 个 · 花坛 ${trees} 棵圣诞树`;
  if (baskets < cost) return waiting(text);
  const emptyCells = partyEmpty(state, blocked);
  const empty = emptyCells.length;
  if (empty < trees) return { ...waiting(`${text} · 需要 ${trees} 个空格接收产物，当前有 ${empty} 个`), needsRoom: true };
  return offer(`${text} · 使用 ${cost} 个采摘篮`, {
    request: 'MergePartyHarvestRequest', response: 'MergePartyProduceResponse', body: {},
    evidence: { action: 'harvest', basketsBefore: baskets, cost, trees, emptyCells },
  });
}

function partySupplyPlan(config, state, cells, pieces, blocked, pending) {
  const emptyCells = partyEmpty(state, blocked);
  const box = emptyCells.length && cells.find(cell => {
    const piece = pieces.get(partyPiece(cell));
    return piece?.groupId === '礼盒' && piece.type === '生产器' && piece.pieceId !== '礼盒1' && positive(cell.piece.left);
  });
  if (box) return { ...offer(`开启${pieces.get(partyPiece(box)).name} · 剩余 ${box.piece.left} 次`, {
    request: 'MergePartyProduceRequest', response: 'MergePartyProduceResponse', body: { cellId: box.cellId },
    evidence: { action: 'box', from: box.cellId, pieceId: partyPiece(box), left: box.piece.left },
  }), priority: 5 };
  const stash = state.stash ?? [];
  if (stash.length && stash.length <= emptyCells.length && !pending.some(evidence => evidence.action === 'stash')) {
    return { ...offer(`领取暂存的 ${stash.length} 个棋子`, {
      request: 'MergePartyTakeStashRequest', response: null, body: {},
      evidence: { action: 'stash', stashBefore: stash.length, emptyCells },
    }), priority: 5 };
  }
  const rewards = table(config, 'MergePartyUsePieceCfg');
  const reward = cells.find(cell => {
    const id = partyPiece(cell), piece = pieces.get(id);
    return piece?.type === '可使用' && !piece.nextId && rewards.some(row => row.pieceId === id);
  });
  if (reward) return { ...offer(`领取${assets(config, [rewards.find(row => row.pieceId === partyPiece(reward)).useReward])}`, {
    request: 'MergePartyUsePieceRequest', response: null, body: { cellId: reward.cellId },
    evidence: { action: 'use', from: reward.cellId, pieceId: partyPiece(reward) },
  }), priority: 6 };
}

function partyBoardPlan(config, key, state, { sub, baskets, pending, forHat = false }) {
  if (!validPartyBoard(state)) return waiting('棋盘格或清雪进度尚未同步');
  if (pending.some(evidence => !evidence || key === 'holidayBasket' && evidence.action === 'harvest')) return partyPending();
  const rows = table(config, 'MergePartyPieceCfg');
  const pieces = new Map(rows.map(piece => [piece.pieceId, piece]));
  if (!pieces.size || pieces.size !== rows.length) return waiting('棋子配置尚未同步');
  const blocked = new Set(pending.flatMap(({ from, to, emptyCells }) => [from, to, ...(emptyCells ?? [])]));
  const cells = state.cell.filter(cell => cell.state === 2 && partyPiece(cell) && !blocked.has(cell.cellId)).sort((a, b) => a.cellId - b.cellId);
  if (key === 'holidayBasket') return partyBasketPlan({ state, sub, baskets, cells, pieces, pending, blocked });
  if (key === 'holidayHat') {
    const hat = pieces.get('手套5');
    const cookieIds = rows.filter(piece => piece.groupId === '饼干').map(piece => piece.pieceId);
    if (hat?.type !== '可交换' || hat.groupId !== '手套' || !cookieIds.length) return waiting('圣诞帽兑换配置尚未同步');
    const hats = cells.filter(cell => partyPiece(cell) === hat.pieceId);
    if (!hats.length) return state.cell.some(cell => cell.state === 2 && partyPiece(cell) === hat.pieceId) ? partyPending()
      : waiting('棋盘上暂无可交付的圣诞帽');
    const from = hats[0].cellId;
    return offer(`有 ${hats.length} 顶圣诞帽可交付 · 交给小肥强换圣诞饼干`, {
      request: 'MergePartyExchangeRequest', response: null, body: { cellId: from },
      evidence: { from, pieceId: hat.pieceId, cookieIds, cookiesBefore: partyPieceCount(state, cookieIds) },
    });
  }

  const halfLocked = new Map();
  for (const cell of state.cell) {
    const id = partyPiece(cell);
    if (cell.state === 1 && id && !blocked.has(cell.cellId) && (!halfLocked.has(id) || halfLocked.get(id) > cell.cellId)) {
      halfLocked.set(id, cell.cellId);
    }
  }
  const regionConfig = table(config, 'MergePartyRegionCfg');
  if (!regionConfig.length || regionConfig.some(region => !positive(region.regionId) || !pieces.has(region.unlockPiece))) {
    return waiting('清雪目标配置尚未同步');
  }
  const regions = regionConfig.filter(region => !state.unlockedRegion.includes(region.regionId)).sort((a, b) => a.regionId - b.regionId);
  const nextTarget = pieces.get(regions[0]?.unlockPiece);
  const lockedGoals = [...halfLocked.keys()].filter(id => !cells.some(cell => partyPiece(cell) === id))
    .map(id => pieces.get(id)).filter(Boolean);
  const pairs = new Map();
  for (const cell of cells) {
    const id = partyPiece(cell);
    if (!pairs.has(id)) pairs.set(id, []);
    pairs.get(id).push(cell.cellId);
  }
  const choices = [];
  for (const [id, unlocked] of pairs) {
    const piece = pieces.get(id), next = pieces.get(piece?.nextId);
    const half = halfLocked.get(id);
    if (!['普通', '可使用'].includes(piece?.type) || !next || next.groupId !== piece.groupId
      || !positive(piece.level) || next.level !== piece.level + 1 || (half === undefined && unlocked.length < 2)) continue;
    const clears = regions.filter(region => region.unlockPiece === next.pieceId).map(region => region.regionId);
    const advancesUnlock = lockedGoals.some(goal => goal.groupId === piece.groupId && next.level <= goal.level);
    const advancesRegion = regions.some(region => {
      const goal = pieces.get(region.unlockPiece);
      return goal.groupId === piece.groupId && next.level <= goal.level;
    });
    // 已经做出的当前清雪道具留一件，富余棋子仍可参与合成或解锁草格。
    const available = id === nextTarget?.pieceId && half === undefined ? unlocked.slice(1) : unlocked;
    if (half === undefined && available.length < 2) continue;
    const [from, other] = available;
    const priority = half !== undefined ? 0 : clears.length ? 1 : advancesUnlock ? 2
      : advancesRegion ? 3 : forHat && piece.groupId === '手套' ? 4 : 5;
    choices.push({ from, to: half ?? other, targetState: half === undefined ? 2 : 1, piece, next, clears, priority });
  }
  choices.sort((a, b) => a.priority - b.priority || (a.clears[0] ?? 0) - (b.clears[0] ?? 0)
    || a.next.level - b.next.level || a.from - b.from);
  const choice = choices[0];
  const support = partySupplyPlan(config, state, cells, pieces, blocked, pending);
  if (support && (!choice || choice.priority > support.priority)) return support;
  if (!choice) return pending.length ? partyPending()
    : waiting(nextTarget ? `当前清雪目标：${nextTarget.name} · 暂无可合并的同级物品` : '棋盘上暂无可合并的同级物品');
  const { from, to, targetState, piece, next, clears, priority } = choice;
  const suffix = ['解锁半锁格', '清雪目标', '合成半锁格所需棋子', '推进清雪', '合成圣诞帽'][priority];
  return { ...offer(`${piece.name || piece.pieceId} ×2 → ${next.name || next.pieceId}${suffix ? ' · ' + suffix : ''}`, {
    request: 'MergePartyMoveRequest', response: 'MergePartyMoveResponse', body: { from, to },
    evidence: { from, to, targetState, pieceId: piece.pieceId, nextId: next.pieceId, regions: clears },
  }), priority };
}

function partyBoardDecisions(config, state, context, selected) {
  return Object.fromEntries(holidayBoardKeys.filter(selected).map(key => [key,
    partyBoardPlan(config, key, state, { ...context, forHat: selected('holidayHat') })]));
}

function basketWithMerge(basket, merge) {
  if (!basket.needsRoom) return { ...basket, taskKey: 'holidayBasket' };
  if (merge?.op) return { ...merge, text: basket.text + ' · 先合成腾位：' + merge.text, taskKey: 'holidayMerge' };
  const why = !merge ? '开启「自动合成与解锁」可让脚本尝试腾位'
    : merge.status === 'pending' ? merge.text : '当前没有可腾位的合成';
  return { ...basket, text: basket.text + ' · ' + why, taskKey: 'holidayBasket' };
}

function nextPartyBoardStep(decisions) {
  const { holidayMerge: merge, holidayHat: hat, holidayBasket: basket } = decisions;
  if (merge?.op && merge.priority <= 1) return { ...merge, taskKey: 'holidayMerge' };
  if (hat?.op) return { ...hat, taskKey: 'holidayHat' };
  if (basket?.op?.evidence.action === 'plant') return { ...basket, taskKey: 'holidayBasket' };
  if (merge?.op && merge.priority <= 4) return { ...merge, taskKey: 'holidayMerge' };
  if (merge?.op && ['box', 'stash'].includes(merge.op.evidence.action)) return { ...merge, taskKey: 'holidayMerge' };
  if (basket?.op || basket?.needsRoom && merge?.op) return basketWithMerge(basket, merge);
  return merge?.op ? { ...merge, taskKey: 'holidayMerge' } : null;
}

function openPartyBoards(client, now) {
  // 棋盘协议不携带活动编号，只有唯一的开放棋盘才能执行写操作。
  return (client.festivals ?? []).flatMap(event => (event.subActivity ?? []).filter(sub => {
    const window = festivalTaskWindow(event, sub);
    return sub.subActivityType === 31 && window && window.startTime <= now && now < window.endTime;
  }));
}

function pendingPartyActions(records, row) {
  const prefix = partyBoardScope(row);
  return Object.entries(records).filter(([key, record]) => key.startsWith(prefix) && !record.confirmed && !record.expired);
}

async function partyBaskets(inventory) {
  try { return (await inventory()).get(basketId) ?? 0; } catch { return undefined; }
}

async function runPartyBoard(client, config, { key, row, sub, ledger, allowed, emit, scheduler, inventory, canMerge, boardEnabled }) {
  if (!ledger) return emit({ skipped: true, reason: '棋盘操作记录不可用' });
  const canSend = () => allowed() && unique(openPartyBoards(client, clock(client))) === sub;
  if (!canSend()) return emit({ skipped: true, reason: '当前派对棋盘不唯一或活动状态已变化' });
  const selected = boardEnabled ?? (task => task === key || key === 'holidayBasket' && task === 'holidayMerge' && canMerge());
  const maxSteps = boardEnabled || key === 'holidayBasket' ? 12 : 1;
  let completed = 0;
  try {
    for (let i = 0; i < maxSteps && canSend(); i++) {
      const state = await partyState(client);
      const records = pendingPartyActions(ledger.keyRecords(), row);
      const baskets = selected('holidayBasket') || records.some(([, entry]) => entry.details?.evidence?.action === 'harvest')
        ? await partyBaskets(inventory) : undefined;
      if (!canSend()) return emit({ skipped: true, reason: '活动状态已变化，棋盘操作已取消' });
      const pending = [];
      for (const [recordKey, entry] of records) {
        const evidence = entry.details?.evidence;
        if (!confirmedPartyAction(state, evidence, baskets)) {
          if (agedReservation(ledger, recordKey, 60) && canReplanPartyAction(state, evidence, baskets)
            && ledger.retireUnknownKey(recordKey, entry, { releaseSlot: true })) continue;
          pending.push(evidence);
          continue;
        }
        ledger.resolveKey(recordKey, true);
        scheduler?.clearTask?.('holidayAtlas');
        const settledKey = evidence.action === 'harvest' || evidence.action === 'plant' ? 'holidayBasket'
          : evidence.to === undefined && !evidence.action ? 'holidayHat' : 'holidayMerge';
        emit({ ok: true, status: 'confirmed', reason: '已回读确认前次棋盘操作' }, settledKey);
      }
      const decisions = partyBoardDecisions(config, state, { sub, baskets, pending }, selected);
      const basket = decisions.holidayBasket && basketWithMerge(decisions.holidayBasket, decisions.holidayMerge);
      const step = boardEnabled ? nextPartyBoardStep(decisions)
        : key === 'holidayBasket' ? basket : { ...decisions[key], taskKey: key };
      const { op, text, taskKey } = step ?? {};
      if (!op) {
        for (const [blockedKey, decision] of Object.entries({ ...decisions, ...(basket && { holidayBasket: basket }) })) {
          if ((boardEnabled || blockedKey === key) && ((!i && (pending.length || !records.length)) || decision.needsRoom)) {
            emit({ skipped: true, reason: decision.text, status: decision.status }, blockedKey);
          }
        }
        return;
      }
      if (!client.protocol?.[op.request] || (op.response && !client.protocol[op.response])) {
        return emit({ skipped: true, reason: '当前游戏协议未提供棋盘操作' }, taskKey);
      }
      const recordKey = partyBoardScope(row) + digest(op.evidence);
      if (ledger.keyRecords()[recordKey]?.confirmed) ledger.releaseCompletedKey(recordKey);
      const isHarvest = op.evidence.action === 'harvest';
      const operationEnabled = () => canSend() && selected(taskKey);
      let outcome;
      const reply = await claimOnce(client, { ledger, key: recordKey, title: text, request: op.request, body: op.body,
        response: op.response, enabled: operationEnabled, details: { evidence: op.evidence },
        beforeSend: () => {
          if (!operationEnabled() || isHarvest && partyCost(sub) !== op.evidence.cost) {
            throw Object.assign(Error('棋盘、活动开关或采摘消耗已变化'), { notSent: true });
          }
        },
        verify: async reply => {
          if (unique(openPartyBoards(client, clock(client))) !== sub) return false;
          // 服务端的棋盘回执携带变化格和新区域。明确成功时直接使用，下一步再读取整盘。
          if (isHarvest && reply?.changed?.some(cell => op.evidence.emptyCells.includes(cell.cellId) && partyPiece(cell))) return true;
          if (op.response && !isHarvest && confirmedPartyAction({
            ...state, unlockedRegion: reply.unlockedRegion ?? state.unlockedRegion,
            plot: reply.plot ?? state.plot,
            cell: state.cell.map(cell => reply.changed?.find(changed => changed.cellId === cell.cellId) ?? cell),
          }, op.evidence)) return true;
          const current = await partyState(client);
          const remaining = isHarvest ? await partyBaskets(inventory) : undefined;
          return confirmedPartyAction(current, op.evidence, remaining);
        },
        report: entry => {
          outcome = entry.status;
          emit(outcome === 'unknown' && boardEnabled
            ? { label: text, skipped: true, status: 'pending', reason: '棋盘正在同步，挂机会继续检查' } : entry, taskKey);
        },
      });
      if (!reply) {
        if (boardEnabled && outcome === 'unknown') continue;
        return;
      }
      completed++;
      scheduler?.clearTask?.('holidayAtlas');
      if (!boardEnabled && isHarvest) return;
    }
  } finally {
    if (scheduler) {
      const next = Math.min(scheduler.nextDay(), scheduler.now() + (completed === maxSteps ? 5 : 60));
      for (const taskKey of holidayBoardKeys.filter(selected)) scheduler.defer(taskKey, next);
    }
  }
}

function eligible(client, key, now) {
  return (client.festivals ?? []).filter(row => validRow(row, now) && subAt(row, key, now));
}
async function plan(ctx) {
  const { client, key, sub, now } = ctx;
  if (!sub) return waiting('当前阶段未开放');
  if (key === 'holidayFood' || key === 'holidayFoodReward') return foodView(ctx.config, await ctx.food(), key);
  if (key === 'holidayBingo') return bingoView(ctx);
  if (key === 'holidayKoi') return koiPlan(ctx);
  if (key === 'holidayTickets') return cakeTicketPlan(sub, await ctx.inventory());
  if (key === 'holidaySocks') return socksPlan({ ...ctx, stock: await ctx.inventory() });
  if (key === 'holidayHarvest') return waiting('开启工坊自动交单后，脚本会优先处理奖励采摘篮的订单');
  if (holidayTasks[key][0] === 31) {
    if (unique(openPartyBoards(client, now)) !== sub) return waiting('当前派对棋盘不唯一');
    const state = await ctx.board();
    if (!partyBoardAction(key)) return partyPlan({ ...ctx, state });
    const evidence = ctx.pendingBoard.map(([recordKey, entry]) => ({ recordKey, evidence: entry.details?.evidence }));
    const baskets = key === 'holidayBasket' || evidence.some(item => item.evidence?.action === 'harvest') ? await partyBaskets(ctx.inventory) : undefined;
    const pending = evidence.filter(item => !confirmedPartyAction(state, item.evidence, baskets)
      && !(agedReservation(ctx.ledger, item.recordKey, 60) && canReplanPartyAction(state, item.evidence, baskets))).map(item => item.evidence);
    const context = { sub, baskets, pending };
    const decision = partyBoardPlan(ctx.config, key, state, context);
    return key === 'holidayBasket' ? basketWithMerge(decision, decision.needsRoom && ctx.canMerge
      ? partyBoardPlan(ctx.config, 'holidayMerge', state, context) : null) : decision;
  }
  return rewardPlan(ctx);
}

export async function holidayView(client, config, row, player, inventory, ledger, canMerge = false) {
  const now = clock(client), tasks = {}, lines = [];
  const records = ledger?.keyRecords() ?? {};
  const pendingBoard = pendingPartyActions(records, row);
  let inventoryRead;
  const readStock = () => inventoryRead ??= inventory();
  let foodRead;
  const food = () => foodRead ??= queryFood(client, row, subAt(row, 'holidayFood', now));
  let boardRead;
  const board = () => boardRead ??= partyState(client);
  try {
    const stock = await readStock();
    lines.push(['圣诞种子', '采摘篮', '抽奖券', '货币'].map((id, i) =>
      `${['圣诞袜种子', '采摘篮', '圣诞礼券', '圣诞星'][i]} ${stock.get('活动26双旦_' + id) ?? 0}`).join('　·　'));
  } catch { lines.push('活动库存尚未同步'); }
  try {
    const { finishOrderCount, orders } = await client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse');
    if (natural(finishOrderCount)) {
      const basketOrders = Array.isArray(orders) ? orders.filter(order => order.activityReward?.id === basketId && positive(order.activityReward.num)).length : null;
      lines.push(`工坊累计完成 ${finishOrderCount} 单 · 当前采摘篮奖励订单 ${basketOrders ?? '未同步'} · 活动提示：累计完成 15 单后开放，每日仅前 10 单出现采摘篮`);
    } else lines.push('工坊采摘篮进度尚未同步');
  } catch { lines.push('工坊采摘篮进度尚未同步'); }
  for (const key of holidayKeys) {
    try {
      const sub = subAt(row, key, now);
      const hasClaim = token => Object.hasOwn(records, claimKey(row, key, dayOf(now), token));
      const { text, ready, op } = await plan({ client, config, row, player, key, now, sub, inventory: readStock, food, board, pendingBoard, ledger, hasClaim, canMerge });
      if (key === 'holidayFood' && sub) lines.push(text);
      const record = op?.token != null && records[claimKey(row, key, dayOf(now), op.token)];
      tasks[key] = record ? waiting(text + ' · ' + (record.confirmed ? '领取已确认，等待进度同步' : '领取结果待确认')) : { text, ready };
    } catch (error) { tasks[key] = waiting('进度读取失败：' + error.message); }
  }
  const count = Object.values(tasks).filter(t => t.ready).length;
  return { lines, tasks, ready: count > 0, badge: `${count} 项可办` };
}

export async function runHoliday(client, config, { activityId, taskKey: key, player, ledger, getSettings = () => null, enabled, report, scheduler, canMerge = () => false, boardEnabled }) {
  syncFestivalDay(client);
  const now = clock(client), today = dayOf(now);
  const candidates = eligible(client, key, now).filter(r => !activityId || eventId(r) === activityId);
  const row = unique(candidates), sub = row && subAt(row, key, now);
  const label = holidayTasks[key][1];
  const emit = (entry, taskKey = key) => report({ taskKey, label: holidayTasks[taskKey][1], ...entry });
  if (!row) return emit({ skipped: true, reason: '当前子活动未开放或期次不唯一' });
  const id = exactAutomationId(row.activityId), start = row.startTime;
  const party = holidayTasks[key][0] === 31;
  const allowed = () => {
    const time = clock(client);
    return enabled() && client.connected !== false && dayOf(time) === today && start === row.startTime && exactAutomationId(row.activityId) === id
      && unique(eligible(client, key, time).filter(r => !activityId || eventId(r) === activityId)) === row && subAt(row, key, time) === sub;
  };
  const inventory = async () => farmInventory(normalize(await client.request('AllItemRequest', {}, 'AllItemResponse')));
  if (['holidayFood', 'holidayFoodReward', 'holidayBingo'].includes(key) && activityId) {
    return emit({ skipped: true, reason: '该项目由后台挂机按开关自动执行' });
  }
  if (key === 'holidayFood' || key === 'holidayFoodReward') {
    return runFeast({ client, config, row, sub, key, player, ledger, allowed, getSettings, emit, scheduler, inventory });
  }
  if (key === 'holidayBingo') return runBingo({ client, config, row, sub, ledger, allowed, emit, scheduler, matchesReward });
  if (key === 'holidayTickets') return runHolidayTickets(client, config, { row, sub, player, ledger, allowed, emit, scheduler, inventory });
  if (partyBoardAction(key)) return runPartyBoard(client, config, { key, row, sub, ledger, allowed, emit, scheduler, inventory, canMerge, boardEnabled });
  const farmAllowed = request => {
    const settings = getSettings();
    return settings?.loop?.world && settings?.farm?.enabled
      && farmUsesManualPlanting(settings.farm, player?.vip?.vipLevel ?? 0)
      && (request !== 'FarmHarvestRequest' || settings.farm.harvest && !settings.factory?.blockedCollectionTypes?.includes('农田'));
  };
  let cooldown = key === 'holidaySocks' ? 60 : 300;
  for (let i = 0; i < 32 && allowed(); i++) {
    if (key === 'holidaySocks' && !farmAllowed()) {
      emit({ skipped: true, reason: '请先开启海面与农田挂机，并设置非原生种植模式' });
      break;
    }
    const records = key === 'holidayAtlas' ? ledger?.keyRecords() ?? {} : {};
    const hasClaim = token => Object.hasOwn(records, claimKey(row, key, today, token));
    const { op, text } = await plan({ client, config, row, key, sub, player, settings: getSettings(), now: clock(client), inventory, board: () => partyState(client), hasClaim });
    if (!op) {
      if (!i) emit({ skipped: true, reason: text });
      if (['holidaySign','holidayDeal','holidayWishGift','holidayKoi'].includes(key) && text !== unconfirmed) cooldown = 1800;
      break;
    }
    if (key === 'holidaySocks' && i > 0 && !op.costs) break;
    const canSend = () => allowed() && (!op.cutoff || clock(client) < op.cutoff)
      && (!party || unique(openPartyBoards(client, clock(client))) === sub);
    const beforeSend = () => { if (!canSend()) throw Object.assign(Error('活动时间或账号状态已变化'), { notSent: true }); };
    if (!canSend()) break;
    if (key !== 'holidaySocks' && !ledger) { emit({ skipped: true, reason: '领取记录账本不可用；为避免重复领奖，本次不发送请求' }); break; }
    if (key === 'holidaySocks') {
      if (!player?.playerId || !player.worldId || !client.protocol?.[op.response]) return emit({ skipped: true, reason: '农田状态无法核验' });
      const enabledFarm = () => canSend() && farmAllowed(op.request);
      const step = { ...op, label, kind: 'farm', beforeFarmSend: () => {
        beforeSend();
        if (!farmAllowed(op.request)) throw Error('农田挂机或种植模式已变化');
        const entries = factoryInsertions(player);
        if (op.body.args?.some(({ buildingId }) => entries[buildingId]?.jobs?.length || entries[buildingId]?.flight)) throw Error('农田已有插单');
      } };
      const { results } = await runWorld(client, client.protocol, { actions: [step] }, { allowMutate: true, enabled: enabledFarm, player, config, settings: getSettings(), getSettings });
      const result = results[0];
      if (result) emit({ ok: result.ok, skipped: result.skipped, status: result.status, label: op.costs ? `圣诞袜播种 ${op.body.args.length} 块田` : '收获成熟圣诞袜', error: result.error ?? result.reason });
      cooldown = 60;
      // 收获后等待新地块和库存快照，再安排一次补种；不能根据旧快照重复收获。
      if (scheduler && result?.ok && !op.costs && !i) continue;
      break;
    }
    const body = party ? op.body : { activityId: automationWireId(id), ...op.body };
    let sent = false, rewarded = false;
    const onReward = ({ name, body }) => {
      if (sent && name === 'GotRewardResponse' && matchesReward(body, op.rewards)) rewarded = true;
    };
    const verify = op.claimed ? async () => {
      const current = unique(eligible(client, key, clock(client)).filter(event => eventId(event) === eventId(row) && event.startTime === start));
      return rewarded || dayOf(clock(client)) === today && op.claimed(current && subAt(current, key, clock(client)));
    } : op.check ? async () => rewarded || unique(openPartyBoards(client, clock(client))) === sub && op.check(await partyState(client)) : op.verify ?? hasReward;
    const watchReward = op.response === null && (op.claimed || op.check) && op.rewards?.length;
    let reply;
    if (watchReward) client.on?.('message', onReward);
    try {
      reply = await claimOnce(client, { ledger, key: claimKey(row, key, today, op.token),
        request: op.request, body, response: op.response, enabled: canSend, beforeSend: () => { beforeSend(); sent = true; },
        title: key === 'holidayKoi' ? label : label + ' · ' + text, report: emit, verify });
    } finally {
      if (watchReward) client.off?.('message', onReward);
    }
    if (!reply || !allowed()) break;
    op.apply?.(reply);
    if (!op.repeat && !op.check) break;
  }
  if (scheduler) scheduler.defer(key, Math.min(scheduler.nextDay(), scheduler.now() + cooldown));
}
