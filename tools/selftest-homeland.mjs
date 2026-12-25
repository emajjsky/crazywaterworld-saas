import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHomelandHarness, createHomelandClient } from './fixtures/homeland-console.mjs';
import { basketId } from '../src/holiday-tasks.mjs';

const h = await createHomelandHarness();
const { readHomeland, executeHomeland, runHomeland } = await import('../src/homeland.mjs');
const { createActionGuard } = await import('../src/automation-policy.mjs');
const { runLoop } = await import('../src/loop.mjs');
const { createUsageLedger, defaultSettings, validateSettings, importAutomationSettings, SETTINGS_FORMAT } = await import('../src/automation-settings.mjs');
const read = f => readHomeland(f.client, h.config, f.options);
const execute = async (f, kind, extra = {}) => {
  const view = await read(f), action = view.actions.find(row => row.kind === kind && !row.reason);
  assert(action, JSON.stringify(view.actions));
  return executeHomeland(f.client, h.config, { ...f.options, ...action, ...extra,
    guard: createActionGuard(f.client, () => f.settings, f.ledger, { player: f.player, config: h.config, enabled: f.options.enabled }) });
};
let passed = 0;
async function test(name, body) { await body(); passed++; console.log('通过：' + name); }
try {
  await test('旧家园账本压缩已结清说明，保留防重、用量和未结证据', () => {
    const file = path.join(h.directory, 'legacy-usage.json');
    const day = '2026-12-25';
    const completed = 'homeland:1:2:old', pendingKey = 'homeland:1:2:waiting';
    const details = { label: '工坊生产', expected: { kind: 'produceMaterials' } };
    const pending = { at: 0, day, counters: { homelandCoins: 3 }, uniqueKey: pendingKey };
    fs.writeFileSync(file, JSON.stringify({ version: 1, homelandEvidenceCompacted: true, accounts: {
      a: { day, counters: { homelandCoins: 8 }, confirmed: { homelandCoins: 5 }, pending: { waiting: pending }, keys: {
        [completed]: { id: 'old', confirmed: true, details },
        [pendingKey]: { id: 'waiting', confirmed: false, details },
        'other:1': { id: 'other', confirmed: true, details },
      } },
    } }));
    const ledger = createUsageLedger('a', { file, now: () => Date.parse(day + 'T00:00:00Z') });
    ledger.markDailyCompletion('test');
    const entry = JSON.parse(fs.readFileSync(file, 'utf8')).accounts.a;
    assert.deepEqual(entry.keys[completed], { id: '', confirmed: true });
    assert.deepEqual(entry.keys['other:1'].details, details);
    assert.deepEqual(entry.keys[pendingKey].details, details);
    assert.deepEqual(entry.pending.waiting, pending);
    assert.deepEqual(ledger.snapshot().counters, { homelandCoins: 8 });
    assert.throws(() => ledger.reserve({}, {}, {}, { uniqueKey: completed }), /重复发送/);
    ledger.confirm({ id: 'waiting', day });
    ledger.confirm({ id: 'waiting', day });
    ledger.cancel({ id: 'waiting', day });
    assert.deepEqual(ledger.keyRecord(pendingKey), { id: '', confirmed: true });
    assert.deepEqual(ledger.confirmedCounters(), { homelandCoins: 8 });
  });
  await test('旧设置迁移后家园保持关闭，严格验证预算与间隔', async () => {
    const old = defaultSettings(); delete old.homeland;
    const migrated = importAutomationSettings({ format: SETTINGS_FORMAT, version: 71, settings: old });
    for (const [key, value] of Object.entries(migrated.homeland)) if (typeof value === 'boolean')
      assert.equal(value, ['workshopEnabled', 'autoMerge', 'useStaminaBottles'].includes(key), key);
    const invalid = defaultSettings(); invalid.homeland.checkEverySeconds = 1; assert.throws(() => validateSettings(invalid));
    invalid.homeland.checkEverySeconds = 30; invalid.homeland.dailyCoinLimit = -1; assert.throws(() => validateSettings(invalid));
  });
  await test('真实协议只读预览使用累计消费，正确还原家具上限和锁定棋子', async () => {
    const f = h.fixture(); f.state.coins = 10000;
    const view = await read(f); assert.equal(view.spent, 100); assert.equal(view.capacity, 18);
    assert.match(view.actions.find(row => row.kind === 'upgrade').reason, /累计消费/);
    assert.equal(view.orders[0].requirements[0].board, 1); assert.equal(f.state.writes.length, 0);
    f.client.protocol = {}; assert.equal((await read(f)).available, false);
  });
  await test('双旦采摘篮优先级只在活动开放且工坊交单已启用时生效', async () => {
    for (const [mode, expected] of [['优先', 1], ['关闭优先', 0], ['活动结束', 0], ['关闭交单', null]]) {
      const f = h.fixture(), now = Math.floor(Date.now() / 1000);
      f.client.festivals = [{ type: '双旦活动', activityId: 17, startTime: now - 1000,
        endTime: mode === '活动结束' ? now - 1 : now + 1000, subActivity: [{ subActivityType: 31 }] }];
      f.settings.schedule.holidayHarvest = mode !== '关闭优先';
      Object.assign(f.settings.homeland, { enabled: true, submitOrders: mode !== '关闭交单' });
      f.state.orders.push({ ...f.state.orders[0], slot: 1, orderId: 12, activityReward: { id: basketId, num: 1 } });
      const view = await read(f);
      const firstOrder = view.actions.find(action => action.kind === 'submitOrders');
      assert.equal(firstOrder.orderSlot, mode === '优先' || mode === '关闭交单' ? 1 : 0);
      await runHomeland(f.client, h.config, f.options);
      const submissions = f.state.writes.filter(write => write.name === 'DualCombineSubmitOrderRequest');
      assert.deepEqual(submissions.map(write => write.body.slot), expected === null ? [] : [expected], mode);
      assert.equal(f.state.writes.length, submissions.length, mode);
    }
  });
  await test('免费体力与免费宝箱领取一次，过期页面不能重复执行或购买付费货', async () => {
    const f = h.fixture(), view = await read(f), action = view.actions.find(row => row.kind === 'freeStamina');
    assert.equal((await execute(f, 'freeStamina')).status, 'confirmed');
    assert.equal(f.state.stamina, 110);
    const guard = createActionGuard(f.client, () => f.settings, f.ledger, { player: f.player });
    assert.equal((await executeHomeland(f.client, h.config, { ...f.options, ...action, guard })).status, 'rejected');
    assert.equal((await execute(f, 'freeBox')).status, 'confirmed');
    assert.equal(f.state.bought, 1); assert.equal(f.state.coins, 200);
  });
  await test('科技消费、每日预算和保留量，升级不会再扣累计消费门槛', async () => {
    const f = h.fixture(); f.settings.homeland.dailyCoinLimit = 50;
    assert.equal((await execute(f, 'tech')).status, 'confirmed');
    assert.equal(f.state.coins, 150); assert.equal(f.state.spent, 150); assert.equal(f.ledger.snapshot().counters.homelandCoins, 50);
    assert.match((await read(f)).actions.find(row => row.kind === 'tech').reason, /预算/);
    f.settings.homeland.dailyCoinLimit = 500; f.settings.homeland.keepCoins = 140;
    assert.match((await read(f)).actions.find(row => row.kind === 'tech').reason, /保留/);
    f.state.spent = 250; f.state.coins = 0;
    assert.equal((await execute(f, 'upgrade')).status, 'confirmed'); assert.equal(f.state.home.level, 3); assert.equal(f.state.coins, 0);
  });
  await test('工坊体力保留值仅约束生产，允许生产后恰好保留阈值体力', async () => {
    const f = h.fixture(); f.state.stamina = 181;
    f.state.cells[2].state = 2; f.state.cells[2].piece = { uid: 3, pieceCfgId: '钩1' };
    f.state.orders = [{ slot: 0, orderId: 99, reqs: [{ pieceCfgId: '鱼4', count: 1 }] }];
    f.settings.homeland.keepStamina = 180;
    const view = await read(f), production = view.actions.find(row => row.kind === 'produceMaterials');
    assert.match(view.actions.find(row => row.kind === 'submitOrders').reason, /棋盘上物品不足/);
    assert(production); assert.equal(production.reason, '');
    const result = await execute(f, 'produceMaterials');
    assert.equal(result.status, 'confirmed'); assert.match(result.message, /保留体力 180/);
    assert.equal(f.state.stamina, 180);
    f.state.cells.push({ cellId: 3, state: 2 });
    const next = await read(f);
    assert.match(next.actions.find(row => row.kind === 'produceMaterials').reason, /达到保留值/);
  });
  await test('打扫独立消费且不增长升级计数，楼层达标才开放', async () => {
    const f = h.fixture(); assert.equal((await execute(f, 'clean')).status, 'confirmed');
    assert.equal(f.state.coins, 197); assert.equal(f.state.spent, 100);
    assert((await read(f)).actions.find(row => row.kind === 'unlockFloors').reason);
    f.state.home.level = 3; assert.equal((await execute(f, 'unlockFloors')).status, 'confirmed'); assert.equal(f.state.home.floor, 2);
  });
  await test('旧生产账本在体力恢复后按产物核对，错误产物不确认也不重发', async () => {
    const f = h.fixture();
    f.state.cells[2] = { cellId: 2, state: 2, piece: { uid: 3, pieceCfgId: '钩1' } };
    f.state.cells.push({ cellId: 8, state: 1, piece: { uid: 8, pieceCfgId: '鱼1' } });
    f.state.orders = [{ slot: 0, orderId: 99, reqs: [{ pieceCfgId: '鱼4', count: 1 }] }];
    f.state.drop = 'DualCombineProduceRequest';
    assert.equal((await execute(f, 'produceMaterials')).status, 'pending');
    const [key, record] = Object.entries(f.ledger.keyRecords())[0];
    const { expected } = record.details;
    for (const field of ['producerUid', 'producerId', 'producerLeft', 'beforeWarehouseUids']) delete expected[field];
    f.ledger.updateKeyDetails(key, record.details);
    f.state.stamina = 200;
    f.state.cells[1].piece = { uid: 12, pieceCfgId: '金币5' };
    assert.match((await read(f)).pending[0], /生产器（格子 2）/);
    f.state.cells[1].piece.pieceCfgId = '鱼2';
    assert.deepEqual((await read(f)).pending, []);
    f.state.drop = null;
    assert.equal((await execute(f, 'freeStamina')).status, 'confirmed');
    assert.equal(f.ledger.keyRecords()[key].confirmed, true);
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineProduceRequest').length, 1);
  });
  await test('工坊钻石购买读取手动次数、共用日限并对未知结果持久防重', async () => {
    const f = h.fixture();
    Object.assign(f.settings.homeland, { buyWorkshopSupplies: true, dailyPaidStamina: 2, dailyStaminaBoxes: 1 });
    Object.assign(f.settings.resources, { allowDiamonds: true, diamondDailyLimit: 300, diamondThreshold: 200 });
    f.state.boughtStamina = 1;
    f.state.products = [{ id: 1, asset: { id: '体力箱1', num: 1 }, price: { type: 1, id: 'RUBY', num: 100 },
      discount: 100, buyTimes: 0, limitBuyTimes: 1 }];
    assert.equal((await execute(f, 'paidStaminaBox')).status, 'confirmed');
    f.state.drop = 'DualCombineBuyStaminaRequest';
    assert.equal((await execute(f, 'paidStamina')).status, 'pending');
    assert.equal(f.ledger.pendingCounters().diamonds, 200);
    assert.equal((await read(f)).actions.find(row => row.kind === 'paidStamina').rubyCost, 200);
    assert.equal(f.state.writes.length, 2);
    f.state.boughtStamina = 2;
    assert.deepEqual((await read(f)).pending, []);
    f.state.drop = null;
    assert.equal((await execute(f, 'freeStamina')).status, 'confirmed');
    assert.equal(f.ledger.snapshot().counters.diamonds, 300);
    assert.equal(f.ledger.pendingCounters().diamonds, undefined);
  });
  await test('售罄下架的木地板用库存、累计消费和扣款核销，待确认期间工坊独立运行', async () => {
    const f = h.fixture();
    const config = { ...h.config, tables: { ...h.config.tables, HomelandShopCfg: { data: [{ ...h.config.tables.HomelandShopCfg.data[0], limitCount: 5 }] } } };
    Object.assign(f.settings.homeland, { enabled: true, submitOrders: true, tech: true, buyFurniture: true });
    const expected = { kind: 'buyFurniture', target: 1, bought: 4, assetId: '木地板', owned: 4, spentBefore: 2262, coinCost: 20, coinsBefore: 28 };
    const key = `homeland:${f.player.worldId}:${f.player.playerId}:soldout`;
    f.ledger.reserve({ homelandCoins: 20 }, {}, {}, { uniqueKey: key, details: { expected, label: '购买木地板' } });
    Object.assign(f.state, { coins: 8, spent: 2282, furnitureShop: [], furnitureStock: { 木地板: 4 } });
    const view = await readHomeland(f.client, config, f.options);
    assert.match(view.actions.find(row => row.kind === 'tech').reason, /木地板待确认/);
    assert.equal(view.actions.find(row => row.kind === 'submitOrders').reason, '');
    assert.equal((await execute(f, 'submitOrders')).status, 'confirmed');
    Object.assign(f.state, { coins: 28, furnitureStock: { 木地板: 5 } });
    assert.equal((await readHomeland(f.client, config, f.options)).pending.length, 1);
    f.state.coins = 8;
    assert.equal((await read(f)).pending.length, 1, '未知限购不能仅凭下架确认');
    f.state.spent = 2262;
    assert.equal((await readHomeland(f.client, config, f.options)).pending.length, 1);
    f.state.spent = 2282;
    await runHomeland(f.client, config, f.options);
    assert.equal(f.ledger.keyRecords()[key].confirmed, true);
    assert.equal(f.ledger.snapshot().counters.homelandCoins, 20);
    assert(!f.state.writes.some(row => row.name === 'HomelandShopBuyRequest'));
  });
  await test('家具按已保存的价格顺序购买，已清理楼层仅铺设空闲的地板和墙面', async () => {
    const f = h.fixture();
    Object.assign(f.settings.homeland, { enabled: true, workshopEnabled: false, buyFurniture: true, furniturePriceOrder: 'highFirst', autoDecorate: true });
    f.state.home.task = [1, 2];
    f.state.furnitureShop = [['木地板', 20], ['铁皮墙', 40]].map(([id, num], index) => ({
      id: index + 1, asset: { id, num: 1 }, price: { id: '家园币', num }, buyTimes: 0, limitBuyTimes: 1,
    }));
    await runHomeland(f.client, h.config, f.options);
    assert.deepEqual(f.state.writes.filter(row => row.name === 'HomelandShopBuyRequest').map(row => row.body.id), [2, 1]);
    assert.deepEqual(f.state.home.orna.map(row => row.ornaId), [30001, 40001]);
    assert.equal(f.ledger.snapshot().counters.homelandCoins, 60);
    assert.equal((await read(f)).actions.some(row => row.kind === 'autoDecorate'), false);
  });
  await test('收集优先按套装和价格逐件补缺，已摆放、库存和购买记录均可防重', async () => {
    const f = h.fixture();
    Object.assign(f.settings.homeland, { enabled: true, workshopEnabled: false, buyFurniture: true });
    const prices = [10, 40, 20, 2, 3, 4];
    const pieces = prices.map((price, i) => ({ id: 30001 + i, name: '家具' + i, furnitureId: '家具' + i, suitId: i === 0 ? 2 : 1 }));
    const config = { ...h.config, tables: { ...h.config.tables, HomelandHouseSuitCfg: { data: [{ id: 1, name: '铁皮房' }, { id: 2, name: '圣托里尼' }] },
      HomelandFurnitureCfg: { data: pieces }, HomelandShopCfg: { data: pieces.map((p, i) => ({ id: i + 1, furnitureId: p.furnitureId, unlockLevel: 1, price: ['家园币', prices[i]] })) } } };
    f.state.furnitureShop = pieces.map((p, i) => ({ id: i + 1, asset: { id: p.furnitureId, num: 1 }, price: { id: '家园币', num: prices[i] }, buyTimes: i === 5 ? 1 : 0, limitBuyTimes: 5 }));
    f.state.furnitureStock = { 家具3: 1 };
    f.state.home.orna = [{ ornaId: pieces[4].id, floor: 1, index: 1 }];
    await runHomeland(f.client, config, f.options);
    assert.deepEqual(f.state.writes.map(row => row.body.id), [3, 2, 1]);
    assert.equal(f.ledger.snapshot().counters.homelandCoins, 70);
  });
  await test('仅游戏负责交单时脚本停止交单，游戏只负责合成时允许脚本交单', async () => {
    for (const mode of ['both', 'submit', 'script', 'merge']) {
      const f = h.fixture();
      Object.assign(f.settings.homeland, { enabled: true, submitOrders: true, cardAutomation: mode });
      f.state.finishOrderCount = 20;
      f.state.cards = [{ type: 1, endTime: -1 }];
      await runHomeland(f.client, h.config, f.options);
      assert(!f.state.calls.includes('MonthCardRequest'));
      assert.equal(f.state.writes.some(row => row.name === 'DualCombineSubmitOrderRequest'), ['script', 'merge'].includes(mode));
      assert.equal(f.ledger.snapshot().uncertain, 0);
    }
  });
  await test('未满20单、月卡过期及月卡有效但棋盘稳定时脚本继续交单', async () => {
    for (const [count, endTime] of [[19, -1], [20, 1], [20, -1]]) {
      const f = h.fixture();
      Object.assign(f.settings.homeland, { enabled: true, submitOrders: true });
      f.state.finishOrderCount = count;
      f.state.cards = [{ type: 1, endTime }];
      assert.equal((await execute(f, 'submitOrders', { automatic: true })).status, 'confirmed');
      assert(!f.state.calls.includes('MonthCardRequest'));
      assert.equal(f.state.writes.filter(row => row.name === 'DualCombineSubmitOrderRequest').length, 1);
    }
  });
  await test('现货交单与仓库取出不会消费锁定物品，不同批次同一订单仍可完成', async () => {
    const f = h.fixture(); assert.equal((await execute(f, 'submitOrders')).status, 'confirmed');
    assert(f.state.cells[2].piece);
    f.state.orders = [{ slot: 0, orderId: 11, kind: 2, orderType: 0, expireTs: 0, reqs: [{ pieceCfgId: '鱼1', count: 1 }] }];
    f.state.cells[0].piece = { uid: 10, pieceCfgId: '鱼1' };
    assert.equal((await execute(f, 'submitOrders')).status, 'confirmed');
    f.state.orders = [{ slot: 1, orderId: 12, reqs: [{ pieceCfgId: '鱼2', count: 1 }] }];
    assert((await read(f)).actions.find(row => row.kind === 'submitOrders').reason);
    assert.equal((await execute(f, 'takeWarehouse')).status, 'confirmed');
    assert.equal((await execute(f, 'submitOrders')).status, 'confirmed'); assert(f.state.cells[2].piece);
  });
  await test('断线未知消费跨重连及跨日保留，业务和库存都同步后恢复', async () => {
    const f = h.fixture('pending'); f.state.drop = 'HomelandTechUpRequest';
    assert.equal((await execute(f, 'tech')).status, 'pending');
    assert.equal(f.ledger.snapshot().uncertain, 1);
    const replacement = createHomelandClient(h.protocol, 1, f.state).client;
    replacement.serverClockOffsetMs = 86400000; f.client = replacement;
    f.ledger = createUsageLedger('pending', { now: () => Date.now() + replacement.serverClockOffsetMs }); f.options.ledger = f.ledger;
    assert.equal((await read(f)).pending.length, 1);
    f.state.home.techLevel = 1; f.state.spent = 150; // A stale bag cannot release the write.
    assert.equal((await read(f)).pending.length, 1);
    f.state.coins = 150; f.state.drop = null;
    assert.equal((await execute(f, 'clean')).status, 'confirmed');
    assert.equal(f.ledger.snapshot().uncertain, 0); assert.equal(f.state.writes.filter(row => row.name === 'HomelandTechUpRequest').length, 1);
  });
  await test('订单过期不是交单成功证据，必须同时核对所需棋子消耗', async () => {
    const f = h.fixture(); f.state.drop = 'DualCombineSubmitOrderRequest';
    assert.equal((await execute(f, 'submitOrders')).status, 'pending');
    f.state.orders = []; assert.equal((await read(f)).pending.length, 1);
    delete f.state.cells[0].piece; f.state.drop = null;
    assert.equal((await execute(f, 'freeStamina')).status, 'confirmed'); assert.equal(f.ledger.snapshot().uncertain, 0);
  });
  await test('发送前暂停、预算降低和明确拒绝释放占用，回执丢失可回读确认', async () => {
    const f = h.fixture(); f.state.beforeWrite = () => { f.enabled = false; };
    assert.equal((await execute(f, 'tech')).status, 'cancelled'); assert.equal(f.state.writes.length, 0); assert.equal(f.ledger.snapshot().uncertain, 0);
    f.enabled = true; f.state.beforeWrite = () => { f.settings.homeland.dailyCoinLimit = 0; };
    assert.equal((await execute(f, 'tech')).status, 'cancelled'); assert.equal(f.state.writes.length, 0);
    f.state.beforeWrite = null; f.settings.homeland.dailyCoinLimit = 500; f.state.reject = 'HomelandTechUpRequest';
    assert.equal((await execute(f, 'tech')).status, 'rejected'); assert.equal(f.ledger.snapshot().uncertain, 0);
    f.state.reject = null; f.state.drop = 'after:HomelandTechUpRequest';
    assert.equal((await execute(f, 'tech')).status, 'confirmed');
  });
  await test('自动化受家园总开关和细项约束，领取后的奖励宝箱会自动进入棋盘', async () => {
    const f = h.fixture(); assert.deepEqual(await runHomeland(f.client, h.config, f.options), []);
    Object.assign(f.settings.homeland, { enabled: true, freeStamina: true, freeBox: true });
    await runHomeland(f.client, h.config, f.options);
    assert.equal(f.state.writes.length, 3); assert.equal(f.state.chests, 0);
    assert(f.state.cells.some(cell => cell.piece?.uid === f.state.nextUid));
    assert(f.state.writes.some(row => row.name === 'DualCombineTakeFromChestRequest'));
    const calls = f.state.calls.length;
    f.client.serverClockOffsetMs += 600000;
    await runHomeland(f.client, h.config, f.options); assert(f.state.calls.length > calls, '挂机应定期重新检查棋盘与奖励区');
    Object.assign(f.settings.homeland, { tech: true, targetTech: 1 });
    await runHomeland(f.client, h.config, f.options); assert.equal(f.state.home.techLevel, 1);
    assert.equal(f.state.writes.filter(row => row.name === 'HomelandTechUpRequest').length, 1);
  });
  await test('昨日免费领取未知不冒充成功，新一天独立领取额度可继续', async () => {
    const f = h.fixture(); f.state.drop = 'DualCombineBuyStaminaRequest';
    assert.equal((await execute(f, 'freeStamina')).status, 'pending');
    f.client.serverClockOffsetMs += 86400000; f.state.drop = null;
    assert.equal((await execute(f, 'freeStamina')).status, 'confirmed');
    const records = Object.values(f.ledger.keyRecords());
    assert(records.some(row => row.expired && !row.confirmed)); assert.equal(f.ledger.snapshot().uncertain, 0);
  });
  await test('商品未同步不冒充每日完成，首次家园引导前不进入工坊', async () => {
    const f = h.fixture(); Object.assign(f.settings.homeland, { enabled: true, freeBox: true });
    f.state.products = [];
    await runHomeland(f.client, h.config, f.options); assert.equal(f.state.writes.length, 0);
    f.state.products = null; f.client.serverClockOffsetMs += 600000;
    await runHomeland(f.client, h.config, f.options); assert.equal(f.state.bought, 1);
    const unopened = h.fixture(); unopened.state.home.level = 0;
    await assert.rejects(read(unopened), /开启引导/);
    assert.deepEqual(unopened.state.calls, ['HomelandRequest']);
  });
  await test('真实挂机经账号队列执行家园，关闭总控、细项或只读模式均不发送', async () => {
    for (const gate of ['world', 'enabled', 'freeStamina', 'dry', 'beforeSend', null]) {
      const f = h.fixture(); Object.assign(f.settings.homeland, { enabled: true, freeStamina: true });
      f.client.setMaxListeners(100);
      if (gate === 'world') f.settings.loop.world = false;
      if (gate === 'enabled' || gate === 'freeStamina') f.settings.homeland[gate] = false;
      if (gate === 'beforeSend') f.state.beforeWrite = () => { f.settings.homeland.freeStamina = false; };
      let queued = false;
      const request = f.client.request;
      f.client.request = (...args) => { assert(queued, '家园读写必须在账号队列内'); return request(...args); };
      const running = runLoop(f.client, h.protocol, { config: h.config, player: f.player,
        rounds: 1, allowMutate: gate !== 'dry', getSettings: () => f.settings, usageLedger: f.ledger,
        isEnabled: () => false, async schedule(work) {
          assert.equal(queued, false); queued = true;
          try { return await work(); } finally { queued = false; }
        } });
      const result = gate === 'dry' ? await assert.rejects(running, /需要 --yes/) : await running;
      if (['world', 'enabled', 'dry'].includes(gate)) {
        assert.equal(f.state.writes.length, 0, String(gate));
        assert.equal(f.state.calls.length, 0, String(gate));
      }
      if (gate === 'freeStamina') assert(!f.state.writes.some(row => row.name === 'DualCombineBuyStaminaRequest'));
      if (gate === null) assert(result.history[0].world.results.some(row => row.status === 'confirmed'));
      if (gate === 'beforeSend') assert(!f.state.writes.some(row => row.name === 'DualCombineBuyStaminaRequest'));
      assert.equal(f.ledger.snapshot().uncertain, 0);
    }
  });
  await test('持续挂机在两轮之间按工坊自己的五秒期限续跑，整个批次使用同一账号队列', async () => {
    const f = h.fixture();
    f.client.setMaxListeners(100);
    f.state.cells = Array.from({ length: 16 }, (_, i) => ({ cellId: i, state: 2, piece: { uid: i + 1, pieceCfgId: '金币1' } }));
    f.state.orders = []; f.state.warehouse = [];
    Object.assign(f.settings.homeland, { enabled: true, autoOrganize: true, checkEverySeconds: 100 });
    const stop = { aborted: false }, sleeps = [], batches = [];
    let rounds = 0;
    await runLoop(f.client, h.protocol, { config: h.config, player: f.player, rounds: 0, stop, everyMs: 60000,
      allowMutate: true, getSettings: () => f.settings, usageLedger: f.ledger, isEnabled: () => false,
      onRound() { rounds++; },
      async schedule(work) {
        const before = f.state.writes.length;
        await work();
        if (f.state.writes.length > before) batches.push(f.state.writes.length - before);
        if (batches.length >= 2) stop.aborted = true;
      },
      async sleep(ms) {
        sleeps.push(ms);
        if (ms > 5000 || sleeps.length > 2) stop.aborted = true;
        f.client.serverClockOffsetMs += 5100;
      },
    });
    assert.deepEqual(batches, [4, 4]);
    assert.equal(rounds, 1);
    assert(sleeps.length && sleeps[0] <= 5000);
  });
  await test('多订单共用仓库物品仍有独立操作，自动交单优先限时需求', async () => {
    const f = h.fixture(); f.state.orders = [0, 1].map(slot => ({ slot, orderId: 20 + slot,
      orderType: slot, reqs: [{ pieceCfgId: '鱼2', count: 1 }] }));
    const view = await read(f), actions = view.actions.filter(row => row.kind === 'takeWarehouse');
    assert.equal(actions.length, 2); assert.notEqual(actions[0].id, actions[1].id);
    assert.equal((await executeHomeland(f.client, h.config, { ...f.options, ...actions[1],
      guard: createActionGuard(f.client, () => f.settings, f.ledger, { player: f.player, config: h.config }) })).status, 'confirmed');
    Object.assign(f.settings.homeland, { enabled: true, submitOrders: true });
    await runHomeland(f.client, h.config, f.options);
    assert.deepEqual(f.state.orders.map(row => row.slot), [0]);
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineSubmitOrderRequest').length, 1);
  });
  console.log(`家园离线验收通过 ${passed} 项`);
} finally { await h.close(); }
