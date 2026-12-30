import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holiday-test-'));
process.env.CW_DATA_DIR = dir;
process.env.CW_RESOURCE_AUTO_UPDATE = '0';
const { activityEntries, activityView, runActivity } = await import('../src/activities.mjs');
const { basketId, holidayKeys, seedId, sockId, ticketId } = await import('../src/holiday-tasks.mjs');
const { runHoliday } = await import('../src/holiday.mjs');
const { runLoop } = await import('../src/loop.mjs');
const { defaultSettings, validateSettings, createUsageLedger } = await import('../src/automation-settings.mjs');
const { isActivityTaskAvailable } = await import('../src/activity-availability.mjs');
const { loadProtocol } = await import('../src/proto.mjs');
const { exactAutomationId } = await import('../src/automation-policy.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { digest } = await import('../src/activity-actions.mjs');
const original = Date.now;
const start = Date.parse('2026-12-21T00:00:00+08:00') / 1000;
let now = start + 60;
Date.now = () => now * 1000;
try {
  const player = { worldId: 3000001, playerId: 60888 };
  const protocol = loadProtocol(path.resolve('protocol/game.js'));
  const pack = process.argv.includes('--local-pack');
  const tables = {
    YuanDanSignCfg: [1,2,3].map(signDay => ({ signDay, rewardId: signDay })),
    YuanDanActiveRewardCfg: [1,2,3].map(rewardId => ({ rewardId, score: 80 * rewardId, reward: [seedId, 10] })),
    YuanDanDailyRechargeCfg: [{ season: 3, id: 30101, amount: 30 }],
    YuanDanDailyDealCfg: [1,2].flatMap(instanceId => [{ instanceId, season: 3, packId: 1000, price: 0 }, { instanceId, season: 3, packId: 1001, price: 6 }]),
    YuanDanLimitPackCfg: [1,2].map(instanceId => ({ instanceId, packId: instanceId * 1000, price: 0 })),
    YuanDanCakeAccRewardCfg: [{ id: 1, score: 30 }],
    YuanDanCakeLotteryCfg: [{ id: 21, choiceRewardId: 1001 }],
    YuanDanSelectRewardLibCfg: [100101, 100102].map(rewardId => ({ libId: 1001, rewardId, season: 1, selectCount: 0 })),
    FarmlandPlantCfg: [{ id: sockId, material: [seedId, 1], time: 5400, limitType: '2026双旦活动' }],
    BuildingCfg: [{ buildingType: '农田' }],
    MergePartyAtlasCfg: [{ groupId: '饰品' }],
    MergePartyPieceCfg: [1,2,3,4,5,6].map(i => ({ pieceId: '饰品'+i, name: '物品'+i, groupId: '饰品', type: '普通', level: i, nextId: '饰品'+(i+1) }))
      .concat({ pieceId: '手套1', name: '手套', groupId: '手套', type: '普通', level: 1 },
        { pieceId: '手套5', name: '圣诞帽', groupId: '手套', type: '可交换', level: 5 },
        { pieceId: '饼干1', groupId: '饼干', type: '普通', level: 1 },
        { pieceId: '礼盒1', groupId: '礼盒', name: '圣诞树', type: '生产器', level: 1 },
        { pieceId: '礼盒2', groupId: '礼盒', name: '普通礼盒', type: '生产器', level: 2 }),
    MergePartyRegionCfg: [{ regionId: 1, unlockPiece: '饰品5' }, { regionId: 2, unlockPiece: '饰品6' }],
    MergePartyProgressCfg: [2, 4, 6].map(count => ({ count, reward: ['测试', 1] })),
  };
  const config = pack ? loadConfig() : { tables: Object.fromEntries(Object.entries(tables).map(([k,data]) => [k,{ data }])) };
  const settings = defaultSettings();
  settings.loop.world = true; settings.farm.enabled = true; settings.farm.harvest = true; settings.farm.autoPlant = true;
  for (const k of holidayKeys) delete settings.schedule[k];
  const restored = validateSettings(settings);
  for (const k of holidayKeys) assert.equal(restored.schedule[k], false);
  const ledger = createUsageLedger('holiday', { file: path.join(dir, 'ledger.json') });
  const sub = [11,13,6,10,20,31,19].map(subActivityType => ({subActivityType, instanceId: 1}));
  sub[0].dailyActive = { checkInId: [], activeScore: 170, claimedRewardId: 0 };
  sub[1].dailyAccumulateCharge = { todayPaidMoney: 30, claimedDailyCumulativeId: [] };
  sub[2].dailyCombGift = { boughtGiftId: [] };
  sub[3].dailySelectGift = { boughtTimes: {} };
  sub[5].mergeParty = { cost: { id: basketId, num: 1 } };
  sub[6].cakeDetail = { cakeScore: 31, cost: { id: ticketId, num: 1 } };
  const row = { type: '双旦活动', activityId: 20261201, startTime: start, openTime: start, closeTime: start + 14*86400, endTime: start+16*86400, season: 3, subActivity: sub };
  const activityId = 'festival:20261201';
  const board = { collection: [{ pieceId: '饰品1', claimed: false }, { pieceId: '饰品2', claimed: false }], claimedGroup: [], progressClaimed: 0, unlockedRegion: [], plot: [], stash: [],
    cell: [1,2,3].map(cellId => ({ cellId, state: cellId === 1 ? 1 : 2, piece: { pieceId: '饰品1' } })) };
  const water = { building: [{ buildingId: '1农田', level: 1, farm: { productId: '玉米' } }, { buildingId: '2农田', level: 1 }] };
  const tickets = [], calls = [];
  let seeds = 2, reads = 0, enabled = true, loseExchangeReply = false;
  let baskets = 0, loseMoveReply = false, delayHarvestPieces = false;
  let harvestDrop = '饰品1';
  let giftTickets = 0, mapOpensSupplies = false, loseTicketReply = false, rejectTenSpins = false;
  const cakeHistory = [], spinTimes = [];
  const client = Object.assign(new EventEmitter().setMaxListeners(32), { protocol, festivals: [row], connected: true, async sendWatch(name, body, { beforeSend } = {}) { beforeSend?.(); await this.request(name, body, 'OkResponse'); return { sent: 1, name }; }, async request(name, body, response, timeout, beforeSend) {
    beforeSend?.();
    assert(protocol[name]?.encode && protocol[response]?.decode, `${name} / ${response}`);
    protocol[name].encode(body).finish();
    if (name === 'OpenRankInfoRequest') return {};
    if (name === 'WeekInfoRequest') return { activityTime: [] };
    if (name === 'AllItemRequest') return { items: [{ itemId: seedId, num: seeds }, { itemId: basketId, num: baskets }, { itemId: ticketId, num: giftTickets }] };
    if (name === 'DualCombineInfoRequest') { calls.push([name, body]); return { finishOrderCount: 17, orders: [] }; }
    if (name === 'OnWaterRequest') return water;
    if (name === 'MergePartyInfoRequest') { reads++; return { state: structuredClone(board) }; }
    if (name === 'QueryKoiDetailRequest') return { detail: { today: { ticket: tickets }, drawTime: 75600 } };
    calls.push([name,body]);
    switch (name) {
      case 'ClaimActivityDailyCheckInRewardRequest': return { checkId: [body.checkId] };
      case 'ClaimActivityDailyActiveRewardRequest': return { claimedId: sub[0].dailyActive.claimedRewardId + 1 };
      case 'ClaimCakeLotteryRewardRequest': sub[6].cakeDetail.claimedId = 1; return { claimedId: 1 };
      case 'CakeLotteryRecordsRequest': return { record: cakeHistory };
      case 'SpinCakeLotteryRequest': {
        assert.equal(response, 'SpinCakeLotteryResponse');
        assert.equal(exactAutomationId(body.activityId), String(row.activityId));
        assert(body.num > 0 && body.num <= giftTickets);
        spinTimes.push(now);
        if (rejectTenSpins && body.num === 10) throw Object.assign(Error('BUSINESS_BLOCKING'), { request: name, prompt: { prompt: 5 } });
        const cake = sub[6].cakeDetail;
        giftTickets -= body.num;
        assert.deepEqual(Object.keys(body.selectedReward), ['21']);
        cakeHistory.unshift({ time: now, rewardId: 21, selectedRewardId: body.selectedReward[21] });
        const result = { actualNum: body.num, score: cake.cakeScore + body.num * 10, times: (cake.times ?? 0) + body.num, layer: 1, topTimes: 1, rewardIds: [21] };
        if (loseTicketReply) {
          Object.assign(cake, { times: result.times, cakeScore: result.score });
          throw Error('模拟许愿后断线');
        }
        return result;
      }
      case 'DrawKoiTicketRequest': tickets.push({ number: 123, source: 1 }); return { activityId: row.activityId, ticket: tickets[0] };
      case 'MergePartyMoveRequest': {
        if (loseMoveReply) throw Error('模拟合并回执丢失');
        const from = board.cell.find(cell => cell.cellId === body.from), to = board.cell.find(cell => cell.cellId === body.to);
        assert(from !== to && from.state === 2 && [1, 2].includes(to.state) && from.piece.pieceId === to.piece.pieceId);
        const piece = config.tables.MergePartyPieceCfg.data.find(row => row.pieceId === from.piece.pieceId);
        delete from.piece;
        to.state = 2;
        to.piece = { pieceId: piece.nextId };
        const region = config.tables.MergePartyRegionCfg.data.find(row => row.unlockPiece === piece.nextId
          && !board.unlockedRegion.includes(row.regionId));
        if (region) {
          board.unlockedRegion.push(region.regionId);
          if (mapOpensSupplies) {
            to.piece = { pieceId: '礼盒2', left: 1 };
            board.cell.push(fixtureCell(800, 1, '饰品1'), fixtureCell(801, 2, '礼盒1'));
          } else delete to.piece;
        }
        return { changed: [from, to], unlockedRegion: board.unlockedRegion };
      }
      case 'MergePartyExchangeRequest': {
        const slot = board.cell.find(cell => cell.cellId === body.cellId);
        assert.equal(slot.state, 2);
        assert.equal(slot.piece.pieceId, '手套5');
        if (loseExchangeReply) throw Error('模拟回执丢失');
        slot.piece = { pieceId: '饼干1' };
        return {};
      }
      case 'MergePartyProduceRequest': {
        const slot = board.cell.find(cell => cell.cellId === body.cellId);
        assert.equal(slot.state, 2);
        if (slot.piece.pieceId === '礼盒2') {
          assert(slot.piece.left > 0);
          slot.piece = { pieceId: '饰品1' };
          return { changed: [slot], plot: board.plot, stash: board.stash };
        }
        assert.equal(slot.piece.pieceId, '礼盒1');
        assert(board.plot.length < 4);
        delete slot.piece;
        board.plot.push(1);
        return { changed: [slot], plot: board.plot };
      }
      case 'MergePartyHarvestRequest': {
        assert.deepEqual(body, {});
        assert.equal(response, 'MergePartyProduceResponse');
        assert(baskets > 0 && board.plot.length > 0);
        if (delayHarvestPieces) throw Error('模拟采摘请求断线');
        baskets--;
        const empty = board.cell.filter(cell => cell.state === 2 && !cell.piece);
        assert(empty.length >= board.plot.length);
        const changed = empty.slice(0, board.plot.length);
        for (const slot of changed) slot.piece = { pieceId: harvestDrop };
        return { changed, plot: board.plot, stash: board.stash };
      }
      case 'MergePartyTakeStashRequest': {
        const empty = board.cell.filter(cell => cell.state === 2 && !cell.piece);
        assert(empty.length >= board.stash.length);
        for (const piece of board.stash.splice(0)) empty.shift().piece = piece;
        return {};
      }
      case 'MergePartyClaimPieceRequest': board.collection.find(p => p.pieceId === body.pieceId).claimed = true; break;
      case 'MergePartyClaimGroupRequest': board.claimedGroup.push(body.groupId); break;
      case 'MergePartyClaimProgressRequest': {
        const tier = config.tables.MergePartyProgressCfg.data.find(row => row.count > board.progressClaimed);
        assert.equal(body.tier, tier.count, '累计奖励请求使用解锁数量');
        assert(board.collection.length >= body.tier);
        board.progressClaimed = body.tier;
        break;
      }
      case 'FarmPlantRequest': assert.deepEqual(body.args, [{ buildingId: '2农田', productId: sockId }]); seeds--; water.building[1].farm = { productId: sockId, plantTime: now, ripeTime: now+5400 }; return {};
      case 'FarmHarvestRequest': assert.deepEqual(body.buildingId, ['2农田']); delete water.building[1].farm; return { reward: [] };
      case 'ClaimDailyCombGiftRequest': assert.equal(body.instanceId, 1); assert.equal(exactAutomationId(body.activityId), String(row.activityId)); assert.equal(body.giftId, 1000); sub[2].dailyCombGift.boughtGiftId.push(body.giftId); break;
      case 'ClaimFreeSelectGiftRequest': assert.equal(exactAutomationId(body.activityId), String(row.activityId)); assert.equal(body.giftId, 1000); sub[3].dailySelectGift.boughtTimes[body.giftId] = 1; break;
      case 'ClaimFestivalCumulativeRewardRequest': assert.equal(exactAutomationId(body.activityId), String(row.activityId)); assert.equal(body.cumulativeId, 30101); sub[1].dailyAccumulateCharge.claimedDailyCumulativeId.push(body.cumulativeId); break;
      default: throw Error(name);
    }
    return { reward: { asset: [{ id: 'RUBY', num: 10 }] } };
  }});
  const view = async () => (await activityView(client, client.festivals, config, player, null, ledger,
    { canMerge: settings.schedule.holidayMerge === true })).status[activityId];
  const first = await view();
  assert.equal(reads, 1);
  assert(first.lines.some(line => /累计完成 17 单/.test(line)));
  assert.deepEqual(calls.map(c => c[0]), ['DualCombineInfoRequest']);
  for (const key of holidayKeys) {
    if (['holidayBingo', 'holidayFood', 'holidayFoodReward'].includes(key)) {
      assert(!isActivityTaskAvailable(key, client), key); continue;
    }
    assert(isActivityTaskAvailable(key, client), key);
    const manual = ['holidayHarvest','holidayHat','holidayBasket','holidayTickets'];
    assert.equal(first.tasks[key].ready, !manual.includes(key), key + ': '+first.tasks[key].text);
    const result = await runActivity(client, config, { activityId, taskKey: key, player, ledger, getSettings: () => settings });
    if (!manual.includes(key)) assert(result.results.every(r => r.ok), JSON.stringify(result));
    else assert(result.results.every(r => r.skipped), JSON.stringify(result));
  }
  assert.equal(sub[0].dailyActive.claimedRewardId, 2);
  assert.equal(board.progressClaimed, 2);
  assert.equal(calls.length, 14);
  assert.deepEqual(calls.find(([name]) => name === 'MergePartyMoveRequest')[1], { from: 2, to: 1 });
  assert.equal(board.cell[0].state, 2, '用已解锁棋子合成半锁格上的同级棋子后，目标格解锁');
  const after = await view();
  assert.match(after.tasks.holidayKoi.text, /123/);
  const noOpBaseline = calls.length;
  for (const key of holidayKeys) assert(!after.tasks[key].ready, key);
  const run = (taskKey, extras = {}) => runHoliday(client, config, { taskKey, player, ledger, getSettings: () => settings, enabled: () => enabled, report() {}, ...extras });
  tickets.length = 0;
  const other = { ...row, activityId: 20261202, type: '其他派对' };
  client.festivals.push(other);
  await run('holidayMerge');
  client.festivals.pop();
  const oldRequest = client.request;
  client.request = async (...args) => {
    const result = await oldRequest(...args);
    if (args[0] === 'MergePartyInfoRequest') enabled = false;
    return result;
  };
  await run('holidayMerge');
  client.request = oldRequest;
  enabled = true;
  assert.equal(calls.length, noOpBaseline, '多棋盘、查询后暂停均不执行合并');
  await run('holidayKoi');
  assert.equal(calls.length, noOpBaseline, '账本阻止重复抽号');
  now += 5500;
  settings.farm.harvest = false;
  await run('holidaySocks');
  assert.equal(calls.length, noOpBaseline, '关闭自动收获后不收已经成熟的圣诞袜');
  settings.farm.harvest = true;
  await run('holidaySocks');
  assert.equal(calls.at(-1)[0], 'FarmHarvestRequest');
  water.autoFarming = true;
  await run('holidaySocks');
  now = start + 86400 + 21*3600;
  await run('holidayKoi');
  await run('holidayCharge');
  assert.equal(calls.length, noOpBaseline + 1, '原生种植、开奖后和跨日累充均不能误发请求');
  await run('holidaySign');
  assert.equal(calls.at(-1)[1].checkId, 2);
  sub[0].openTime = start + 86400;
  sub[0].dailyActive.checkInId = [];
  await run('holidaySign');
  sub[2].instanceId = 99;
  await run('holidayDeal');
  assert.equal(calls.length, noOpBaseline + 2);
  sub[2].instanceId = 1;
  let giftWrites = 0;
  const sendWatch = client.sendWatch;
  client.sendWatch = async (name, body, { beforeSend }) => {
    assert.equal(name, 'ClaimDailyCombGiftRequest');
    beforeSend();
    giftWrites++;
    if (pack) client.emit('message', { name: 'GotRewardResponse', body: { reward: { asset: [{ id: 'RUBY', num: 1 }] } } });
    return { sent: 1, name };
  };
  await run('holidayDeal');
  const pending = (await view()).tasks.holidayDeal;
  assert.equal(pending.ready, false);
  assert.match(pending.text, /领取结果待确认/);
  await run('holidayDeal');
  assert.equal(giftWrites, 1, '静默或不匹配的奖励推送不会确认，也不会立即重领');
  now += 86400;
  if (pack) {
    const expected = config.tables.YuanDanDailyDealCfg.data.find(row => row.season === 3 && row.instanceId === 1 && row.price === 0);
    client.sendWatch = async (name, body, { beforeSend }) => {
      beforeSend();
      client.emit('message', { name: 'GotRewardResponse', body: { reward: { asset: expected.rewards.map(([id, num]) => ({ id, num })) } } });
      return { sent: 1, name };
    };
    await run('holidayDeal');
    assert(sub[2].dailyCombGift.boughtGiftId.includes(1000), '实际配置的完整奖励回执可确认礼包');
  }
  client.sendWatch = sendWatch;
  sub[0].openTime = start;
  settings.schedule.holidaySign = true;
  const beforeLoop = calls.length;
  await runLoop(client, protocol, { config, player, usageLedger: ledger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => key === 'holidaySign' });
  assert.deepEqual(calls.slice(beforeLoop).map(([name, body]) => [name, body.checkId]),
    [['ClaimActivityDailyCheckInRewardRequest', 3]], '挂机主循环只执行已开启的双旦签到');

  const fixtureCell = (cellId, state, pieceId) => ({ cellId, state, piece: { pieceId } });
  board.cell = [fixtureCell(1, 1, '手套5'), fixtureCell(40, 2, '饰品4'), fixtureCell(41, 2, '饰品4'),
    fixtureCell(50, 2, '饰品5'), fixtureCell(51, 2, '饰品5'), fixtureCell(60, 2, '手套5')];
  const boardPreview = await view();
  assert.equal(boardPreview.tasks.holidayMerge.ready, true);
  assert.match(boardPreview.tasks.holidayMerge.text, /清雪目标/);
  assert.equal(boardPreview.tasks.holidayHat.ready, true);
  const partyWrites = () => calls.filter(([name]) => ['MergePartyMoveRequest', 'MergePartyExchangeRequest'].includes(name));
  const partyBaseline = partyWrites().length;
  loseExchangeReply = true;
  await run('holidayHat');
  await run('holidayHat');
  assert.match((await view()).tasks.holidayHat.text, /棋盘正在同步/);
  assert.deepEqual(partyWrites().slice(partyBaseline), [['MergePartyExchangeRequest', { cellId: 60 }]]);
  const hatSlot = board.cell.find(cell => cell.cellId === 60);
  delete hatSlot.piece;
  const reported = [];
  await run('holidayHat', { report: entry => reported.push(entry) });
  assert(reported.every(entry => !entry.ok), '只有帽子消失时继续等待饼干到账');
  board.stash = [{ pieceId: '饼干1' }];
  await run('holidayMerge');
  assert.deepEqual(partyWrites().at(-1), ['MergePartyMoveRequest', { from: 40, to: 41 }]);
  assert.deepEqual(board.unlockedRegion, [1], '以清雪区域的回读确认合并产物已用于解锁');
  assert.equal(board.cell.find(cell => cell.cellId === 1).piece.pieceId, '手套5', '不操作半锁格的圣诞帽');

  loseExchangeReply = false;
  hatSlot.piece = { pieceId: '手套5' };
  Object.assign(settings.schedule, { holidayMerge: true, holidayHat: true });
  const beforeBoardLoop = partyWrites().length;
  await runLoop(client, protocol, { config, player, usageLedger: ledger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => ['holidayMerge', 'holidayHat'].includes(key) });
  assert.deepEqual(partyWrites().slice(beforeBoardLoop, beforeBoardLoop + 2), [['MergePartyMoveRequest', { from: 50, to: 51 }], ['MergePartyExchangeRequest', { cellId: 60 }]],
    '挂机先合并清雪，再将新获得的圣诞帽交给小肥强');

  board.cell = [fixtureCell(1, 2, '饰品1'), fixtureCell(2, 2, '饰品1'), fixtureCell(3, 2, '手套5')];
  const beforeUnknownMove = partyWrites().length;
  loseMoveReply = true;
  await run('holidayMerge');
  assert.equal((await view()).tasks.holidayHat.ready, true);
  await run('holidayHat');
  await run('holidayMerge');
  assert.deepEqual(partyWrites().slice(beforeUnknownMove), [
    ['MergePartyMoveRequest', { from: 1, to: 2 }], ['MergePartyExchangeRequest', { cellId: 3 }],
  ], '合并待确认时仍可交付其他格上的帽子，原合并不会重发');
  delete board.cell[0].piece;
  board.cell[1].piece = { pieceId: '饰品2' };
  await run('holidayMerge');

  const basketWrites = () => calls.filter(([name]) => ['MergePartyProduceRequest', 'MergePartyHarvestRequest'].includes(name));
  board.cell = [fixtureCell(1, 1, '礼盒1'), fixtureCell(2, 2, '礼盒1'), fixtureCell(3, 2, '礼盒1'),
    { cellId: 4, state: 2 }, { cellId: 5, state: 2 }];
  baskets = 1;
  Object.assign(settings.schedule, { holidayMerge: false, holidayHat: false, holidayHarvest: true, holidayBasket: true });
  await runLoop(client, protocol, { config, player, usageLedger: ledger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => key === 'holidayHarvest' });
  assert.equal(basketWrites().length, 0, '工坊采摘篮订单开关不会自动消耗背包里的采摘篮');
  assert.equal((await view()).tasks.holidayBasket.ready, true);
  await runLoop(client, protocol, { config, player, usageLedger: ledger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => key === 'holidayBasket' });
  assert.deepEqual(basketWrites(), [['MergePartyProduceRequest', { cellId: 2 }],
    ['MergePartyProduceRequest', { cellId: 3 }], ['MergePartyHarvestRequest', {}]], '先将两棵树种进花坛，再使用一个篮子批量采摘');
  assert.equal(board.plot.length, 2, '采摘后花坛里的树保留下来');
  assert.equal((await view()).tasks.holidayBasket.ready, false);
  assert.equal(baskets, 0);

  baskets = 2;
  board.cell[3].piece = { pieceId: '饰品1' };
  assert.match((await view()).tasks.holidayBasket.text, /当前有 1 个/);
  await run('holidayBasket');
  assert.equal(basketWrites().length, 3, '棋盘空位不足时不消耗采摘篮');
  delete board.cell[3].piece;
  board.cell[0].state = 2;
  board.cell[0].piece = { pieceId: '手套5' };
  delayHarvestPieces = true;
  await run('holidayBasket');
  await run('holidayHat');
  assert.equal(board.cell[0].piece.pieceId, '饼干1', '采摘待确认时，其他格上的圣诞帽仍可兑换');
  await run('holidayBasket');
  assert.equal(basketWrites().length, 4, '采摘中断时同一轮不重复使用采摘篮');
  board.cell[3].piece = { pieceId: '饰品1' };
  board.cell[4].piece = { pieceId: '饰品1' };
  baskets--;
  const settled = [];
  await run('holidayBasket', { report: entry => settled.push(entry) });
  assert(settled.some(entry => entry.ok && entry.status === 'confirmed'), '库存同步后自动恢复');
  assert.equal(baskets, 1);

  delayHarvestPieces = false;
  baskets = 2;
  board.cell = [fixtureCell(0, 2, '礼盒1'), { cellId: 1, state: 2 }, { cellId: 2, state: 2 },
    { cellId: 3, state: 2 }, { cellId: 4, state: 2 }, { cellId: 5, state: 2 }];
  const manualBasket = await runActivity(client, config, { activityId, taskKey: 'holidayBasket', player, ledger, getSettings: () => settings });
  assert(manualBasket.results.every(entry => entry.ok));
  assert.deepEqual(basketWrites().slice(4), [['MergePartyProduceRequest', { cellId: 0 }], ['MergePartyHarvestRequest', {}]],
    '一次手动执行能完成种树和一批采摘');
  assert.equal(baskets, 1);

  now += 61;
  loseMoveReply = false;
  baskets = 2;
  board.plot = [1];
  board.cell = [fixtureCell(10, 1, '饰品1'), fixtureCell(11, 0, '饰品1'), { cellId: 12, state: 2 }];
  board.collection = [1, 2, 3, 4].map(level => ({ pieceId: '饰品' + level, claimed: true }));
  board.progressClaimed = 2;
  const prefix = `holiday:${row.activityId}:${row.startTime}:holidayAtlas:event:`;
  ledger.reserve({}, {}, {}, { uniqueKey: prefix + digest('tier:1'), details: { request: 'MergePartyClaimProgressRequest' } });
  sub[0].dailyActive.activeScore = 250;
  const beforeChain = calls.length;
  for (const key of ['holidayMerge', 'holidayBasket', 'holidayAtlas', 'holidayActive']) settings.schedule[key] = true;
  await runLoop(client, protocol, { config, player, usageLedger: ledger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => ['holidayMerge', 'holidayBasket', 'holidayAtlas', 'holidayActive'].includes(key) });
  assert.deepEqual(calls.slice(beforeChain).map(([name]) => name), ['ClaimActivityDailyActiveRewardRequest',
    'MergePartyHarvestRequest', 'MergePartyMoveRequest', 'MergePartyHarvestRequest', 'MergePartyClaimProgressRequest']);
  assert.deepEqual(calls.slice(beforeChain).find(([name]) => name === 'MergePartyMoveRequest')[1], { from: 12, to: 10 });
  assert.equal(board.cell[1].state, 0, '全锁格未参与合成');
  assert.equal(baskets, 0, '在同一轮先采摘、再解锁腾位，再继续使用剩余采摘篮');
  assert.equal(board.progressClaimed, 4, '旧序号的待确认记录不会阻塞正确累计档位');
  assert.equal(sub[0].dailyActive.claimedRewardId, 3, '挂机自动领取已达标的双旦活跃度奖励');

  board.collection = [1, 2, 3, 4, 5, 6].map(level => ({ pieceId: '饰品' + level, claimed: level < 5 }));
  board.claimedGroup = [];
  ledger.reserve({}, {}, {}, { uniqueKey: prefix + digest('piece:饰品5'), details: { request: 'MergePartyClaimPieceRequest' } });
  const beforeAtlas = calls.length;
  await run('holidayAtlas');
  assert.equal(board.collection[4].claimed, false);
  assert.deepEqual(calls.slice(beforeAtlas)[0], ['MergePartyClaimPieceRequest', { pieceId: '饰品6' }]);
  assert.equal(board.progressClaimed, 6, '单件奖励待确认时继续领取可以核实的清单进度');

  baskets = 42;
  board.plot = [0];
  board.unlockedRegion = [];
  board.cell = [fixtureCell(100, 1, '饰品1'), fixtureCell(101, 2, '饰品1'),
    fixtureCell(102, 2, '饰品4'), fixtureCell(103, 2, '饰品4'), fixtureCell(104, 0, '饰品1')];
  const clickBasket = () => runActivity(client, config, { activityId, taskKey: 'holidayBasket', player, ledger, getSettings: () => settings });
  const beforeFullBoard = calls.length;
  settings.schedule.holidayMerge = false;
  assert.match((await view()).tasks.holidayBasket.text, /采摘篮 42 个.*当前有 0 个.*开启/);
  await clickBasket();
  assert.equal(calls.slice(beforeFullBoard).filter(([name]) => name.startsWith('MergeParty')).length, 0);
  settings.schedule.holidayMerge = true;
  const fullBoardPreview = (await view()).tasks.holidayBasket;
  assert.equal(fullBoardPreview.ready, true);
  assert.match(fullBoardPreview.text, /当前有 0 个.*先合成腾位.*解锁半锁格/);
  harvestDrop = '手套1';
  const fullBoardRun = await clickBasket();
  assert(fullBoardRun.results.every(entry => entry.ok && entry.status === 'confirmed'));
  assert.deepEqual(calls.slice(beforeFullBoard).filter(([name]) => name.startsWith('MergeParty')), [
    ['MergePartyMoveRequest', { from: 101, to: 100 }], ['MergePartyHarvestRequest', {}],
  ], '满盘时先合成解锁半锁格，再采摘；清雪合成和全锁格不抢占这一步');
  assert.equal(baskets, 41, '一次手动操作只使用一个篮子，只有手套掉落也能确认成功');

  // 重连后的同一轮要能越过旧采摘记录、完成清雪，再从新区的礼盒取得草格需要的棋子。
  now += 61;
  baskets = 1;
  board.plot = [];
  board.stash = [];
  board.unlockedRegion = [];
  board.cell = [fixtureCell(701, 2, '饰品4'), fixtureCell(702, 2, '饰品4')];
  mapOpensSupplies = true;
  harvestDrop = '饰品1';
  const boardScope = `holiday-board:${row.activityId}:${row.startTime}:legacy-harvest`;
  ledger.reserve({}, {}, {}, { uniqueKey: boardScope, details: {
    request: 'MergePartyHarvestRequest', evidence: { action: 'harvest', basketsBefore: 1, cost: 1, trees: 2, piecesBefore: 9 },
  } });
  now += 61;
  const beforeMap = calls.length;
  await runLoop(client, protocol, { config, player, usageLedger: ledger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => ['holidayMerge', 'holidayBasket'].includes(key) });
  assert.deepEqual(calls.slice(beforeMap).map(([name]) => name), ['MergePartyMoveRequest',
    'MergePartyProduceRequest', 'MergePartyProduceRequest', 'MergePartyMoveRequest', 'MergePartyHarvestRequest']);
  assert.deepEqual(board.unlockedRegion, [1], '合成地图道具可以开新区，合成结果被替换成礼盒也继续执行');
  assert.equal(board.cell.find(cell => cell.cellId === 800).state, 2, '新区礼盒产出的同款棋子可以继续解锁草格');
  assert.equal(baskets, 0, '旧版未扣库存的采摘记录自动释放');

  board.cell = [fixtureCell(901, 2, '饰品1'), fixtureCell(902, 1, '饰品1')];
  loseMoveReply = true;
  await run('holidayMerge');
  assert.equal((await view()).tasks.holidayMerge.ready, false, '断线后先等棋盘回读');
  now += 61;
  loseMoveReply = false;
  await run('holidayMerge');
  assert.equal(board.cell[1].state, 2, '棋盘没有变化时自动重试解锁');

  const spinCalls = () => calls.filter(([name]) => name === 'SpinCakeLotteryRequest').map(([, body]) => body);
  const ticketLedger = createUsageLedger('ticket-test', { file: path.join(dir, 'ledger.json') });
  giftTickets = 12;
  assert.equal((await view()).tasks.holidayTickets.ready, true);
  const runTicketsLoop = () => runLoop(client, protocol, { config, player, usageLedger: ticketLedger, allowMutate: true, rounds: 1,
    getSettings: () => settings, isEnabled: key => ['holidayTickets', 'holidayScore'].includes(key) && settings.schedule[key] });
  await runTicketsLoop();
  assert.equal(spinCalls().length, 0, '默认关闭时不使用礼券');
  settings.schedule.holidayTickets = settings.schedule.holidayScore = true;
  sub[6].cakeDetail.claimedId = 0;
  sub[6].cakeDetail.cakeScore = 0;
  await runTicketsLoop();
  assert.deepEqual(spinCalls().map(({ num, selectedReward }) => [num, selectedReward]), [[10, { 21: 100101 }]]);
  assert.equal(sub[6].cakeDetail.selectUsed[100101], 1, '按已确认回执中的大奖格编号累计选择次数');
  assert.equal(sub[6].cakeDetail.claimedId, 1, '使用礼券后同轮可以领取积分奖励');
  assert.equal(giftTickets, 2);
  cakeHistory.unshift({ time: now + 1, rewardId: 21, selectedRewardId: 100102 });
  now += 6;
  loseTicketReply = true;
  await runTicketsLoop();
  assert.equal(giftTickets, 1);
  assert.deepEqual(spinCalls().at(-1).selectedReward, { 21: 100102 }, '优先沿用最近的有效大奖选项');
  now += 61;
  loseTicketReply = false;
  await runTicketsLoop();
  assert.equal(giftTickets, 0, '断线后按最新许愿次数和库存继续自动许愿');
  assert.deepEqual(spinCalls().map(({ num }) => num), [10, 1, 1]);
  giftTickets = 3;
  sub[6].cakeDetail.cost = { id: 'RUBY', num: 1 };
  await run('holidayTickets', { ledger: ticketLedger });
  assert.equal(spinCalls().length, 3, '仅使用圣诞礼券');

  sub[6].cakeDetail.cost = { id: ticketId, num: 1 };
  giftTickets = 50;
  now += 61;
  await runTicketsLoop();
  assert.equal(spinCalls().at(-1).num, 50, '库存足够时使用原客户端支持的五十连');
  assert.equal(giftTickets, 0);

  giftTickets = 10;
  rejectTenSpins = true;
  now += 61;
  const startSpin = spinTimes.length;
  const firstRoundAt = now, roundTimes = [];
  await runLoop(client, protocol, { config, player, usageLedger: ticketLedger, allowMutate: true, rounds: 2,
    everyMs: 60_000, sleep: async ms => { now += ms / 1000; }, onRound: () => roundTimes.push(now),
    getSettings: () => settings, isEnabled: key => key === 'holidayTickets' });
  assert.deepEqual(spinCalls().slice(startSpin).map(({ num }) => num), [10, ...Array(10).fill(1)]);
  assert.deepEqual(spinTimes.slice(startSpin), Array.from({ length: 11 }, (_, index) => firstRoundAt + 5 * index));
  assert.deepEqual(roundTimes, [firstRoundAt, firstRoundAt + 60], '礼券续跑不需要启动新一轮挂机');
  assert.equal(giftTickets, 0);

  now = row.closeTime;
  assert(!activityEntries(client).some(a => a.id === activityId));
  await assert.rejects(runActivity(client, config, { activityId, taskKey: 'holidayKoi', player, ledger }), /活动已结束/);
  row.type = '未来节日'; now = start + 60;
  for (const key of holidayKeys) assert(!isActivityTaskAvailable(key,client));
  console.log('双旦专项通过：免费领奖、种袜、清雪合并、圣诞帽兑换、种树采摘、挂机接线、棋盘回读与未知结果防重');
} finally {
  Date.now = original;
  fs.rmSync(dir, { recursive: true, force: true });
}
