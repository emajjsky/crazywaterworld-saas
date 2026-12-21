import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holiday-test-'));
process.env.CW_DATA_DIR = dir;
process.env.CW_RESOURCE_AUTO_UPDATE = '0';
const { activityEntries, activityView, runActivity } = await import('../src/activities.mjs');
const { holidayKeys, seedId, sockId } = await import('../src/holiday-tasks.mjs');
const { runHoliday } = await import('../src/holiday.mjs');
const { runLoop } = await import('../src/loop.mjs');
const { defaultSettings, validateSettings, createUsageLedger } = await import('../src/automation-settings.mjs');
const { isActivityTaskAvailable } = await import('../src/activity-availability.mjs');
const { loadProtocol } = await import('../src/proto.mjs');
const { exactAutomationId } = await import('../src/automation-policy.mjs');
const { loadConfig } = await import('../src/config.mjs');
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
    FarmlandPlantCfg: [{ id: sockId, material: [seedId, 1], time: 5400, limitType: '2026双旦活动' }],
    BuildingCfg: [{ buildingType: '农田' }],
    MergePartyAtlasCfg: [{ groupId: '饰品' }],
    MergePartyPieceCfg: [1,2,3].map(i => ({ pieceId: '饰品'+i, name: '物品'+i, groupId: '饰品', type: '普通', nextId: '饰品'+(i+1) })),
    MergePartyProgressCfg: [{ count: 2, reward: ['测试', 1] }],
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
  sub[6].cakeDetail = { cakeScore: 31 };
  const row = { type: '双旦活动', activityId: 20261201, startTime: start, openTime: start, closeTime: start + 14*86400, endTime: start+16*86400, season: 3, subActivity: sub };
  const activityId = 'festival:20261201';
  const board = { collection: [{ pieceId: '饰品1', claimed: false }, { pieceId: '饰品2', claimed: false }], claimedGroup: [], progressClaimed: 0,
    cell: [1,2,3].map(cellId => ({ cellId, state: cellId === 1 ? 1 : 2, piece: { pieceId: '饰品1' } })) };
  const water = { building: [{ buildingId: '1农田', level: 1, farm: { productId: '玉米' } }, { buildingId: '2农田', level: 1 }] };
  const tickets = [], calls = [];
  let seeds = 2, reads = 0, enabled = true;
  const client = Object.assign(new EventEmitter().setMaxListeners(32), { protocol, festivals: [row], connected: true, async sendWatch(name, body, { beforeSend } = {}) { beforeSend?.(); await this.request(name, body, 'OkResponse'); return { sent: 1, name }; }, async request(name, body, response, timeout, beforeSend) {
    beforeSend?.();
    assert(protocol[name]?.encode && protocol[response]?.decode, `${name} / ${response}`);
    protocol[name].encode(body).finish();
    if (name === 'OpenRankInfoRequest') return {};
    if (name === 'WeekInfoRequest') return { activityTime: [] };
    if (name === 'AllItemRequest') return { items: [{ itemId: seedId, num: seeds }] };
    if (name === 'DualCombineInfoRequest') { calls.push([name, body]); return { finishOrderCount: 17, orders: [] }; }
    if (name === 'OnWaterRequest') return water;
    if (name === 'MergePartyInfoRequest') { reads++; return { state: structuredClone(board) }; }
    if (name === 'QueryKoiDetailRequest') return { detail: { today: { ticket: tickets }, drawTime: 75600 } };
    calls.push([name,body]);
    switch (name) {
      case 'ClaimActivityDailyCheckInRewardRequest': return { checkId: [body.checkId] };
      case 'ClaimActivityDailyActiveRewardRequest': return { claimedId: sub[0].dailyActive.claimedRewardId + 1 };
      case 'ClaimCakeLotteryRewardRequest': sub[6].cakeDetail.claimedId = 1; return { claimedId: 1 };
      case 'DrawKoiTicketRequest': tickets.push({ number: 123, source: 1 }); return { activityId: row.activityId, ticket: tickets[0] };
      case 'MergePartyMoveRequest': assert.deepEqual(body, { from: 2, to: 3 }); return { changed: [{ cellId: 3, piece: { pieceId: '饰品2' } }] };
      case 'MergePartyClaimPieceRequest': board.collection.find(p => p.pieceId === body.pieceId).claimed = true; break;
      case 'MergePartyClaimProgressRequest': board.progressClaimed = body.tier; break;
      case 'FarmPlantRequest': assert.deepEqual(body.args, [{ buildingId: '2农田', productId: sockId }]); seeds--; water.building[1].farm = { productId: sockId, plantTime: now, ripeTime: now+5400 }; return {};
      case 'FarmHarvestRequest': assert.deepEqual(body.buildingId, ['2农田']); delete water.building[1].farm; return { reward: [] };
      case 'ClaimDailyCombGiftRequest': assert.equal(body.instanceId, 1); assert.equal(exactAutomationId(body.activityId), String(row.activityId)); assert.equal(body.giftId, 1000); sub[2].dailyCombGift.boughtGiftId.push(body.giftId); break;
      case 'ClaimFreeSelectGiftRequest': assert.equal(exactAutomationId(body.activityId), String(row.activityId)); assert.equal(body.giftId, 1000); sub[3].dailySelectGift.boughtTimes[body.giftId] = 1; break;
      case 'ClaimFestivalCumulativeRewardRequest': assert.equal(exactAutomationId(body.activityId), String(row.activityId)); assert.equal(body.cumulativeId, 30101); sub[1].dailyAccumulateCharge.claimedDailyCumulativeId.push(body.cumulativeId); break;
      default: throw Error(name);
    }
    return { reward: { asset: [{ id: 'RUBY', num: 10 }] } };
  }});
  const view = async () => (await activityView(client, client.festivals, config, player, null, ledger)).status[activityId];
  const first = await view();
  assert.equal(reads, 1);
  assert(first.lines.some(line => /累计完成 17 单/.test(line)));
  assert.deepEqual(calls.map(c => c[0]), ['DualCombineInfoRequest']);
  for (const key of holidayKeys) {
    assert(isActivityTaskAvailable(key, client), key);
    const manual = ['holidayMerge','holidayHarvest','holidayHat'];
    assert.equal(first.tasks[key].ready, !manual.includes(key), key + ': '+first.tasks[key].text);
    const result = await runActivity(client, config, { activityId, taskKey: key, player, ledger, getSettings: () => settings });
    if (!manual.includes(key)) assert(result.results.every(r => r.ok), JSON.stringify(result));
    else assert(result.results.every(r => r.skipped), JSON.stringify(result));
  }
  assert.equal(sub[0].dailyActive.claimedRewardId, 2);
  assert.equal(board.progressClaimed, 1);
  assert.equal(calls.length, 13);
  const after = await view();
  assert.match(after.tasks.holidayKoi.text, /123/);
  const noOpBaseline = calls.length;
  for (const key of holidayKeys.filter(k => k !== 'holidayMerge')) assert(!after.tasks[key].ready, key);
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
  now = row.closeTime;
  assert(!activityEntries(client).some(a => a.id === activityId));
  await assert.rejects(runActivity(client, config, { activityId, taskKey: 'holidayKoi', player, ledger }), /活动已结束/);
  row.type = '未来节日'; now = start + 60;
  for (const key of holidayKeys) assert(!isActivityTaskAvailable(key,client));
  console.log('双旦专项通过：十项操作、配置迁移、只读刷新、跨日、开奖截止、重复提交、农田回读、奖励展示期与其他节日隔离');
} finally {
  Date.now = original;
  fs.rmSync(dir, { recursive: true, force: true });
}
