import assert from 'node:assert/strict';
import { createHomelandHarness, createHomelandClient } from './fixtures/homeland-console.mjs';
import { planHomelandMerges } from '../src/homeland-merge.mjs';

const h = await createHomelandHarness();
const { readHomeland, executeHomeland, runHomeland } = await import('../src/homeland.mjs');
const { createActionGuard } = await import('../src/automation-policy.mjs');
const { importAutomationSettings, exportAutomationSettings, SETTINGS_FORMAT, createUsageLedger } = await import('../src/automation-settings.mjs');
const cell = (id, pieceId, state = 2) => ({ cellId: id, state, ...(pieceId ? { piece: { uid: id + 1, pieceCfgId: pieceId } } : {}) });
const order = (pieceId, slot = 0, count = 1, extra = {}) => ({ slot, orderId: slot + 100, reqs: [{ pieceCfgId: pieceId, count }], ...extra });
function setup(board, orders, warehouse = []) {
  const f = h.fixture();
  f.state.cells = board.map((row, id) => cell(id, Array.isArray(row) ? row[0] : row, Array.isArray(row) ? row[1] : 2));
  f.state.orders = orders;
  f.state.warehouse = warehouse.map((pieceCfgId, index) => ({ pieceCfgId, uid: index + 100 }));
  Object.assign(f.settings.homeland, { enabled: true, submitOrders: true, mergeOrders: true });
  return f;
}
const read = f => readHomeland(f.client, h.config, f.options);
const send = async (f, action, extra = {}) => executeHomeland(f.client, h.config, { ...f.options, ...action, ...extra,
  guard: createActionGuard(f.client, () => f.settings, f.ledger, { player: f.player, config: h.config, enabled: f.options.enabled }) });
const run = f => runHomeland(f.client, h.config, f.options);
const mergeAction = async f => (await read(f)).actions.find(row => row.kind === 'mergeOrders');
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('通过：' + name); };
try {
  await test('按指定分工执行合成，满20单且月卡生效时也不检测月卡', async () => {
    for (const mode of ['merge', 'both', 'script', 'submit']) {
      const f = setup(['鱼1', '鱼1'], []);
      Object.assign(f.settings.homeland, { cardAutomation: mode, autoOrganize: true });
      f.state.finishOrderCount = 20;
      f.state.cards = [{ type: 1, endTime: -1 }];
      await run(f);
      assert(!f.state.calls.includes('MonthCardRequest'));
      assert.equal(f.state.writes.some(row => row.name === 'DualCombineMoveRequest'), ['script', 'submit'].includes(mode));
    }
  });
  await test('闲置棋子整理保留非零来源格号，并支持合成半格棋子', async () => {
    for (const targetState of [1, 2]) {
      const f = setup([], []);
      f.state.cells = [cell(7, '鱼1'), cell(13, '鱼1', targetState)];
      const action = await mergeAction(f);
      assert.equal(action.orderSlot, null);
      assert.match(action.detail, targetState === 1 ? /解锁半格/ : /整理棋盘/);
      assert.equal((await send(f, action)).status, 'confirmed');
      const move = f.state.writes.find(row => row.name === 'DualCombineMoveRequest');
      assert.equal(move.body.fromCellId, 7);
      assert.equal(move.body.toCellId, 13);
      assert.equal(f.state.cells[0].piece, undefined);
      assert.equal(f.state.cells[1].state, 2);
      assert.equal(f.state.cells[1].piece.pieceCfgId, '鱼2');
      assert.equal(f.ledger.snapshot().uncertain, 0);
    }
  });
  await test('旧版独立合成字段保留兼容，合成行为由家园挂机自动执行', async () => {
    const f = setup(['鱼1', '鱼1'], [order('鱼2')]);
    delete f.settings.homeland.mergeOrders;
    const migrated = importAutomationSettings({ format: SETTINGS_FORMAT, version: 72, settings: f.settings });
    assert.equal(migrated.homeland.submitOrders, true); assert.equal(migrated.homeland.mergeOrders, false);
    migrated.homeland.mergeOrders = true;
    assert.equal(importAutomationSettings(exportAutomationSettings(migrated)).homeland.mergeOrders, true);
    migrated.homeland.mergeOrders = 'true'; assert.throws(() => importAutomationSettings(exportAutomationSettings(migrated)));
    await run(f); assert.equal(f.state.orders.length, 0);
  });
  await test('资源链保留闲置高阶材料，半格和缺料订单仍可突破合成上限', async () => {
    const config = structuredClone({ tables: h.config.tables });
    const recipes = config.tables.DualCombinePieceCfg.data;
    recipes.find(row => row.pieceId === '鱼4').nextId = '鱼5';
    recipes.push({ pieceId: '鱼5', pieceGroup: '鱼', type: '产品', level: 5, nextId: '鱼6', name: '鱼五' },
      { pieceId: '鱼6', pieceGroup: '鱼', type: '产品', level: 6, nextId: '', name: '鱼六' });
    config.tables.DualCombineProduceCfg.data[0].group = '鱼';
    const f = setup(['鱼5', '鱼5', null], []);
    const plan = () => readHomeland(f.client, config, f.options);
    assert.equal((await plan()).actions.some(row => row.kind === 'mergeOrders'), false);
    f.state.cells[1].state = 1;
    assert.match((await plan()).actions.find(row => row.kind === 'mergeOrders').detail, /解锁半格/);
    f.state.cells[1].state = 2;
    f.state.orders = [order('鱼6')];
    assert.match((await plan()).actions.find(row => row.kind === 'mergeOrders').detail, /用于订单/);
  });
  await test('500体力满盘时暂存闲置低级物品，最后一格优先生产交单，宝箱不会抢占', async () => {
    const f = setup(['钩1', '玻璃1'], [order('鱼2')]);
    Object.assign(f.state, { stamina: 500, chests: 1 });
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true, keepStamina: 10, freeBox: false });
    await run(f);
    assert.deepEqual(f.state.writes.slice(0, 3).map(row => row.name), ['DualCombinePutToWarehouseRequest', 'DualCombineProduceRequest', 'DualCombineSubmitOrderRequest']);
    assert.equal(f.state.stamina, 499);
    assert.equal(f.state.warehouse[0].pieceCfgId, '玻璃1');
    assert.equal(f.state.orders.length, 0);
  });
  await test('高体力小棋盘先暂存体力箱，不把待合成的低级鱼连续塞满仓库', async () => {
    const f = setup(['体力瓶1', '体力箱1', '体力箱1', '鱼2', '钩1'], [order('鱼4')], ['宝箱1']);
    Object.assign(f.state, { stamina: 500, chests: 3 });
    for (const i of [1, 2]) f.state.cells[i].piece.produceLeft = 5;
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true, freeBox: false });
    await run(f);
    assert.equal(f.state.writes[0].name, 'DualCombinePutToWarehouseRequest');
    assert.equal(f.state.writes[0].body.cellId, 1);
    assert(!f.state.warehouse.some(p => p.pieceCfgId === '鱼2'));
    assert.equal(f.state.orders.length, 0);
    assert.equal(f.state.stamina, 497);
  });
  await test('尚不够完成整单时，腾出一格即可取回仓库中的同级鱼进行合成', async () => {
    const f = setup(['体力箱1', '体力箱1', '鱼1', '钩1', null], [order('鱼4')], ['宝箱1', '鱼1', '鱼1', '鱼1', '鱼1']);
    f.state.stamina = 496;
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true });
    await run(f);
    assert.deepEqual(f.state.writes.slice(0, 2).map(row => row.name), ['DualCombineTakeFromWarehouseRequest', 'DualCombineMoveRequest']);
    assert(!f.state.writes.some(row => row.name === 'DualCombineUsePieceRequest'));
    assert(f.state.stamina < 496);
  });
  function crowded(board = ['体力瓶1', '体力箱1', '体力箱1', '鱼1', '钩1'], orders = [order('鱼4')]) {
    const f = setup(board, orders, ['宝箱1', '鱼1', '鱼1', '鱼1', '鱼1']);
    Object.assign(f.state, { stamina: 496, nextUid: 200 });
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true, useBottlesForSpace: true });
    return f;
  }
  await test('棋盘和仓库同时满载时，优先解锁半格，普通订单合成和应急用瓶均让行', async () => {
    const f = crowded(['体力瓶1', '鱼1', '鱼1', '金币1', ['金币1', 1], ['金币1', 0]], [order('鱼2')]);
    await run(f);
    assert.equal(f.state.writes[0].name, 'DualCombineMoveRequest');
    assert.equal(f.state.writes[0].body.toCellId, 4);
    assert.equal(f.state.cells[4].state, 2);
    assert.equal(f.state.cells[5].state, 0);
    assert(!f.state.writes.some(row => row.name === 'DualCombineUsePieceRequest'));
  });
  await test('仓库中能解锁半格的材料优先于普通配对，没有订单时仍可解锁', async () => {
    const f = crowded([null, '金币1', '金币1', ['鱼1', 1]], []);
    await run(f);
    assert.equal(f.state.writes[0].name, 'DualCombineTakeFromWarehouseRequest');
    assert.equal(f.state.writes[1].body.toCellId, 3);
    assert.equal(f.state.cells[3].state, 2);
  });
  await test('满盘满仓且体力496时只用一瓶，取回同级鱼合成，随后恢复生产', async () => {
    const f = crowded();
    assert.match((await read(f)).production.reason, /使用1级体力瓶腾位/);
    const result = await run(f);
    assert.deepEqual(f.state.writes.slice(0, 3).map(row => row.name), [
      'DualCombineUsePieceRequest', 'DualCombineTakeFromWarehouseRequest', 'DualCombineMoveRequest',
    ], result.map(r => r.message).join(' '));
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineUsePieceRequest').length, 1);
    assert(f.state.writes.some(row => row.name === 'DualCombineProduceRequest'));
    assert.equal(f.ledger.snapshot().uncertain, 0, result.map(r => r.message).join(' '));
  });
  await test('存在普通配对、可暂存、有空格、容量未知或开关关闭时均不应急用瓶', async () => {
    for (const change of [f => { f.state.cells[2].piece.pieceCfgId = '鱼1'; }, f => { f.state.warehouse.pop(); },
      f => { delete f.state.cells[1].piece; }, f => { f.state.warehouseCapacity = 0; },
      ...['useBottlesForSpace', 'useStaminaBottles', 'autoMerge', 'autoOrganize', 'produceMaterials'].map(key => f => { f.settings.homeland[key] = false; }),
      f => { f.settings.homeland.cardAutomation = 'merge'; }, f => { f.state.orders = []; }, f => { f.state.orders = [order('鱼1')]; }]) {
      const f = crowded(); change(f);
      assert(!(await read(f)).actions.some(a => a.kind === 'useReward' && !a.reason), String(change));
    }
  });
  await test('应急操作发送前重新核对棋盘，新增可合成半格时不消耗体力瓶', async () => {
    const f = crowded();
    f.state.finishOrderCount = 20;
    f.state.cards = [{ type: 1, endTime: -1 }];
    let reads = 0;
    f.state.beforeRead = name => {
      if (name === 'DualCombineInfoRequest' && ++reads === 2) f.state.cells.push(cell(8, '鱼1', 1));
    };
    assert((await run(f)).some(row => /状态已变化/.test(row.message)));
    assert(!f.state.calls.includes('MonthCardRequest'));
    assert.equal(f.state.writes.length, 0);
  });
  await test('满盘时连续合并多余低级鱼，保留订单原件，富余配对用完后停止', async () => {
    const mixed = order('鱼1');
    mixed.reqs.push({ pieceCfgId: '鱼3', count: 1 }, { pieceCfgId: '水4', count: 1 });
    const f = setup(['鱼1', '鱼1', '鱼1', '鱼1', '鱼1', '鱼3'], [mixed]);
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true });
    await run(f);
    assert.deepEqual(f.state.writes.map(row => row.name), Array(3).fill('DualCombineMoveRequest'));
    assert.equal(f.state.cells[0].piece.uid, 1);
    assert.equal(f.state.cells[5].piece.uid, 6);
    assert.equal(f.state.cells.filter(c => !c.piece).length, 3);
  });
  await test('满盘满仓时连续合并富余烤鱼丸，腾出四格再生产并保留订单预留的鱼丸', async () => {
    const config = structuredClone({ tables: h.config.tables });
    const recipes = config.tables.DualCombinePieceCfg.data;
    recipes.find(row => row.pieceId === '鱼4').nextId = '鱼5';
    recipes.push({ pieceId: '鱼5', pieceGroup: '鱼', type: '产品', level: 5, nextId: '鱼6', name: '烤鱼丸' },
      { pieceId: '鱼6', pieceGroup: '鱼', type: '产品', level: 6, nextId: '', name: '烤鱼' });
    config.tables.DualCombineProduceCfg.data[0].group = '鱼';
    const mixed = order('鱼4');
    mixed.reqs.push({ pieceCfgId: '鱼3', count: 1 });
    const f = setup(['钩1', '鱼4', '鱼4', ...Array(10).fill('鱼5')], [mixed], Array(5).fill('鱼5'));
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true, keepStamina: 10, freeBox: false });
    Object.assign(f.state, { stamina: 150, pieceConfigs: recipes, nextUid: 200 });
    const options = { ...f.options, continuous: true };
    const full = await readHomeland(f.client, config, options);
    assert.match(full.production.reason, /仓库 5\/5，等待烤鱼丸 ×2 → 烤鱼/);
    await runHomeland(f.client, config, options);
    assert.deepEqual(f.state.writes.map(row => row.name), Array(4).fill('DualCombineMoveRequest'));
    assert.deepEqual(f.state.cells.slice(1, 3).map(row => row.piece.uid), [2, 3]);
    const after = await readHomeland(f.client, config, options);
    assert.equal(after.board.empty, 4);
    assert(!after.actions.some(row => /烤鱼丸 ×2/.test(row.detail)));
    assert(after.actions.some(row => row.kind === 'produceMaterials' && !row.reason));
    f.client.serverClockOffsetMs += 6000;
    await runHomeland(f.client, config, options);
    assert.equal(f.state.writes[4]?.name, 'DualCombineProduceRequest');
    assert(f.state.stamina < 150);
  });
  await test('满盘不卖棋子、不扩仓，不挪用订单成品', async () => {
    const f = setup(['钩1', '鱼1'], [order('鱼1', 0, 2)], Array(5).fill('玻璃1'));
    Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true });
    assert.match((await read(f)).production.reason, /仓库 5\/5/);
    await run(f);
    assert.deepEqual(f.state.writes, []);
  });
  await test('自动整理默认关闭，开启后先交单，再将闲置棋子合到最高级', async () => {
    const config = structuredClone({ tables: h.config.tables });
    config.tables.DualCombineProduceCfg.data[0].group = '测试|鱼';
    const f = setup(['水1', ...Array(8).fill('鱼2')], [order('水1')], Array(5).fill('金币3'));
    assert.equal(f.settings.homeland.autoOrganize, false);
    f.settings.homeland.autoMerge = false;
    assert(!(await readHomeland(f.client, config, f.options)).actions.some(row => /自动整理/.test(row.detail)));
    f.settings.homeland.autoOrganize = true;
    const result = await runHomeland(f.client, config, f.options);
    assert.deepEqual(f.state.writes.map(row => row.name), ['DualCombineSubmitOrderRequest', ...Array(6).fill('DualCombineMoveRequest')]);
    assert.equal(f.state.cells.filter(row => row.piece?.pieceCfgId === '鱼4').length, 2);
    assert.equal(result.filter(row => row.taskKey === 'homeland.autoOrganize' && row.ok).length, 6);
  });
  await test('自动整理保留当前订单的前置材料，且可以独立于自动合成执行', async () => {
    const f = setup(['玻璃4', '玻璃4', '水1', '水1', ['鱼1', 1], '鱼1', '鱼1', null], [order('水4')]);
    Object.assign(f.settings.homeland, { autoOrganize: true, autoMerge: false });
    await run(f);
    assert.equal(f.state.writes.length, 1);
    assert.deepEqual({ ...f.state.writes[0].body }, { fromCellId: 5, toCellId: 6 });
    assert(f.state.cells.slice(0, 4).every(row => row.piece));
    assert.equal(f.state.cells[4].state, 1);
  });
  await test('自动整理配置兼容未包含开关的旧导出，并严格校验开关值', () => {
    const document = exportAutomationSettings(setup([], []).settings);
    delete document.settings.homeland.autoOrganize;
    assert.equal(importAutomationSettings(document).homeland.autoOrganize, false);
    document.settings.homeland.autoOrganize = true;
    assert.equal(importAutomationSettings(document).homeland.autoOrganize, true);
    document.settings.homeland.autoOrganize = 'true';
    assert.throws(() => importAutomationSettings(document), error => !!error.fields?.['homeland.autoOrganize']);
  });
  await test('真实协议多级合成后自动交单，兼容保留源 UID、目标 UID 和新 UID', async () => {
    for (const uid of ['source', 'target', 'new']) {
      const f = setup(Array(8).fill('鱼1'), [order('鱼4')]); f.state.mergeUid = uid;
      const view = await read(f); assert.equal(view.orders[0].synthesis.merges, 7); assert.equal(f.state.writes.length, 0);
      await run(f);
      assert.equal(f.state.orders.length, 0); assert.equal(f.state.writes.filter(row => row.name === 'DualCombineMoveRequest').length, 7);
      assert.equal(f.state.writes.length, 8); assert.equal(f.state.stamina, 10); assert.equal(f.ledger.snapshot().uncertain, 0);
    }
  });
  await test('保留所有订单现成物品，同一订单的高低级需求分别分配', async () => {
    const f = setup(Array(5).fill('鱼1'), [order('鱼3'), order('鱼1', 1)]);
    const action = await mergeAction(f); assert(action);
    // UID 1 is reserved for the direct low-level order.
    assert(!action.detail.includes('鱼饼 ×2'));
    assert.equal((await send(f, action)).status, 'confirmed');
    assert.equal(f.state.cells[0].piece?.pieceCfgId, '鱼1');
    await run(f); assert.equal(f.state.orders.length, 0);
    const mixed = order('鱼1'); mixed.reqs.push({ pieceCfgId: '鱼3', count: 1 });
    const g = setup(Array(5).fill('鱼1'), [mixed]); await run(g); assert.equal(g.state.orders.length, 0);
  });
  await test('优先限时订单并把半锁定棋子作为目标，完全锁定格不参与', async () => {
    const f = setup(['鱼1', ['鱼1', 1], ['鱼1', 0]], [order('鱼2'), order('鱼2', 1, 1, { orderType: 1 })]);
    const action = await mergeAction(f); assert.equal(action.orderSlot, 1);
    await run(f);
    assert.deepEqual(f.state.orders.map(row => row.slot), [0]); assert.equal(f.state.cells[2].state, 0);
    const move = f.state.writes.find(row => row.name === 'DualCombineMoveRequest');
    assert.equal(move.body.fromCellId, 0); assert.equal(move.body.toCellId, 1); assert.equal(f.state.cells[1].state, 2);
  });
  await test('两个半锁定棋子不能互相拖动，满级闲置材料进入仓库', async () => {
    for (const [board, request] of [[[['鱼1', 1], ['鱼1', 1]], '鱼2'], [['鱼4', '鱼4'], '鱼1']]) {
      const f = setup(board, [order(request)]); const before = structuredClone(f.state.cells);
      await run(f);
      if (request === '鱼1') {
        assert.equal(f.state.writes[0]?.name, 'DualCombinePutToWarehouseRequest');
        assert(f.state.warehouse.filter(piece => piece.pieceCfgId === '鱼4').length >= 1);
      } else { assert.equal(f.state.writes.length, 0); assert.deepEqual(f.state.cells, before); }
    }
  });
  await test('体力、家园币和生产器自动逐级合成，满级奖励自动领取', async () => {
    for (const [item, amount, field, gain] of [['体力瓶1', 2, 'stamina', 6], ['金币1', 16, 'coins', 62], ['钩1', 2, null, 0]]) {
      const f = setup(Array(amount).fill(item), []);
      const before = f.state[field];
      await run(f);
      assert.equal(f.state.writes.filter(row => row.name === 'DualCombineMoveRequest').length, amount - 1);
      if (field) {
        assert.equal(f.state[field], before + gain);
        assert.equal(f.state.writes.filter(row => row.name === 'DualCombineUsePieceRequest').length, 1);
        assert(f.state.cells.every(cell => !cell.piece));
      } else assert.equal(f.state.cells.find(cell => cell.piece).piece.pieceCfgId, '钩2');
      assert.equal(f.ledger.snapshot().uncertain, 0);
    }
  });
  await test('未齐备订单允许部分备料，半格订单材料能够继续合成解锁', async () => {
    const f = setup(['鱼1', '鱼1', ['鱼2', 1], ['鱼2', 1], '鱼1'], [order('鱼4'), order('鱼1', 1)]);
    await run(f);
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineMoveRequest').length, 2);
    assert(f.state.cells.some(cell => cell.state === 2 && cell.piece?.pieceCfgId === '鱼3'));
    assert(f.state.writes.some(row => row.name === 'DualCombineSubmitOrderRequest'));
    assert.equal(f.state.orders.length, 1);
  });
  await test('工坊按实际掉落及后续合成链生产，配置品类与掉落不符也能备料', async () => {
    const config = structuredClone({ tables: h.config.tables });
    const { DualCombinePieceCfg, DualCombineProduceCfg, DualCombineProduceLibCfg } = config.tables;
    DualCombineProduceCfg.data[0].group = '水';
    DualCombinePieceCfg.data.find(row => row.pieceId === '鱼3').type = '生产器';
    DualCombinePieceCfg.data.push({ pieceId: '测试材料1', name: '测试材料', pieceGroup: '测试材料', type: '普通', level: 1, nextId: '' });
    DualCombineProduceCfg.data.push({ produceid: '鱼3', group: '测试材料', libId: '测试产物', cost: 1 });
    DualCombineProduceLibCfg.data.push({ libId: '测试产物', pieceId: '测试材料1', weight: 100 });

    for (const [target, detail] of [['鱼4', /生产工坊材料/], ['测试材料1', /生产所缺生产器的合成材料/]]) {
      const f = setup(['钩1', null, null], [order(target)]);
      f.settings.homeland.produceMaterials = true;
      const view = await readHomeland(f.client, config, f.options);
      assert.equal(view.production.reason, '');
      assert.match(view.actions.find(row => row.kind === 'produceMaterials').detail, detail);
    }
  });
  await test('满棋盘满仓时先合并闲置棋子，再打捞玻璃、续造耗尽的过滤器并交水系订单', async () => {
    const config = structuredClone({ tables: h.config.tables });
    config.tables.DualCombineProduceCfg.data[0].group = '测试|鱼';
    const f = setup(['塑料5', '钩1', ...Array(17).fill('鱼3'), '金币1', '金币1', '体力箱1'], [
      order('水4', 0, 1, { orderType: 1 }), order('水3', 1, 1),
    ], Array(5).fill('金币3'));
    f.state.orders[0].reqs.push({ pieceCfgId: '水3', count: 1 });
    f.state.orders[1].reqs.push({ pieceCfgId: '鱼3', count: 1 });
    f.state.cells.at(-1).piece.produceLeft = 5;
    f.state.stamina = 155;
    f.state.nextUid = 200;
    f.state.chests = 1;
    Object.assign(f.settings.homeland, { produceMaterials: true, freeBox: true, keepStamina: 10 });
    const view = await readHomeland(f.client, config, f.options);
    assert.equal(view.board.empty, 0);
    assert.match(view.production.reason, /水系合成需要 5 个棋盘空位，当前有 0 个/);
    assert.match(view.actions.find(row => row.kind === 'mergeOrders').detail, /整理棋盘/);
    const outcomes = [];
    for (let i = 0; i < 8 && f.state.orders.length; i++) {
      outcomes.push(...await runHomeland(f.client, config, f.options));
      f.client.serverClockOffsetMs += 6000;
    }
    assert.equal(f.state.orders.length, 0, outcomes.slice(-2).map(row => row.message).join('；'));
    assert.equal(f.state.writes.find(row => row.name.startsWith('DualCombine')).name, 'DualCombineMoveRequest');
    assert(f.state.writes.some(row => row.name === 'DualCombineMoveRequest' && row.body.fromCellId >= 2 && row.body.fromCellId <= 18));
    const throughOrders = f.state.writes.slice(0, f.state.writes.findLastIndex(row => row.name === 'DualCombineSubmitOrderRequest') + 1);
    assert.equal(throughOrders.filter(row => row.name === 'DualCombineProduceRequest' && row.body.cellId === 0).length, 32,
      JSON.stringify(throughOrders.filter(row => /Produce|Submit/.test(row.name)).map(row => row.body)));
    assert(!throughOrders.some(row => row.name === 'DualCombineProduceRequest' && [1, 21].includes(row.body.cellId)));
    assert(!throughOrders.some(row => row.name === 'DualCombineTakeFromChestRequest'));
    assert.equal(f.ledger.snapshot().uncertain, 0);
  });
  await test('只有鱼桶和五个空位时，半锁净化水不会阻断鱼类交单或解锁', async () => {
    for (const orders of [[order('鱼3')], [order('水3')]]) {
      const f = setup(['钩1', ['水3', 1], ['鱼2', 1], ...Array(5).fill(null)], orders);
      f.state.stamina = 496;
      Object.assign(f.settings.homeland, { autoOrganize: true, produceMaterials: true, keepStamina: 495 });
      await run(f);
      assert.equal(f.state.writes[0]?.name, 'DualCombineProduceRequest');
      assert.equal(f.state.stamina, 495);
      assert.equal(f.state.cells[2].state, 2);
      assert.equal(f.state.cells[1].state, 1);
      assert.equal(f.state.orders.length, Number(orders[0].reqs[0].pieceCfgId === '水3'));
    }
  });
  await test('打捞网在仓库时为它预留位置，取回后再生产玻璃', async () => {
    const f = setup(['钩1', ...Array(6).fill(null)], [order('水1')], ['塑料5']);
    f.state.nextUid = 200;
    Object.assign(f.settings.homeland, { produceMaterials: true, keepStamina: f.state.stamina - 1 });
    await run(f);
    assert.deepEqual(f.state.writes.slice(0, 2).map(row => row.name), ['DualCombineTakeFromWarehouseRequest', 'DualCombineProduceRequest']);
    assert.equal(f.state.writes[1].body.cellId, 1);
  });
  await test('水系订单优先取用仓库中过滤器，保留产水空位', async () => {
    const f = setup(['塑料5', null], [order('水1')]);
    f.state.warehouse = [{ pieceCfgId: '玻璃5', uid: 100, produceLeft: 12 }];
    f.state.nextUid = 200;
    f.settings.homeland.produceMaterials = true;
    const before = await read(f);
    assert.match(before.actions.find(row => row.kind === 'takeWarehouse').reason, /需要 2 个/);
    f.state.cells.push(cell(2));
    await run(f);
    assert.deepEqual(f.state.writes.map(row => row.name), ['DualCombineTakeFromWarehouseRequest', 'DualCombineProduceRequest', 'DualCombineSubmitOrderRequest']);
    assert.equal(f.ledger.snapshot().uncertain, 0);
  });
  await test('订单缺少对应生产器时，用富余空格备料合成，并遵守开关与体力保留值', async () => {
    const config = structuredClone({ tables: h.config.tables });
    config.tables.DualCombineProduceCfg.data[0].group = '鱼';
    config.tables.DualCombinePieceCfg.data.push({ pieceId: '布1', name: '布', pieceGroup: '布', type: '普通', level: 1, nextId: '' });
    const make = () => {
      const f = setup(['钩1', ...Array(11).fill(null)], [order('布1')]);
      f.state.stamina = 300;
      Object.assign(f.settings.homeland, { autoMerge: true, produceMaterials: true, keepStamina: 298 });
      return f;
    };
    const viewOf = f => readHomeland(f.client, config, f.options);
    const f = make();
    assert.match((await viewOf(f)).production.reason, /先备料/);
    await runHomeland(f.client, config, f.options);
    assert.deepEqual(f.state.writes.map(row => row.name), ['DualCombineProduceRequest', 'DualCombineProduceRequest', 'DualCombineMoveRequest']);
    assert.equal(f.state.stamina, 298);
    assert.equal(f.state.orders.length, 1);
    const stocked = make();
    stocked.settings.homeland.keepStamina = 10;
    await runHomeland(stocked.client, config, stocked.options);
    assert.equal(stocked.state.writes.filter(row => row.name === 'DualCombineProduceRequest').length, 4);
    assert(stocked.state.warehouse.some(row => row.pieceCfgId === '鱼4'));
    for (const stop of ['produceMaterials', 'autoMerge', 'submitOrders', 'workshopEnabled', 'space', 'stock']) {
      const g = make();
      if (stop === 'space') g.state.cells.length = 3;
      else if (stop === 'stock') g.state.warehouse = [{ pieceCfgId: '鱼4', uid: 100 }];
      else g.settings.homeland[stop] = false;
      await runHomeland(g.client, config, g.options);
      assert(!g.state.writes.some(row => row.name === 'DualCombineProduceRequest'), stop);
    }
  });
  await test('无订单且缺料生产关闭时，零消耗箱子仍自动开启直至耗尽', async () => {
    for (const item of ['体力箱1', '存钱罐1', '宝箱1']) {
      const f = setup([item, ...Array(12).fill(null)], []);
      f.settings.homeland.submitOrders = false;
      f.settings.homeland.keepStamina = 999;
      Object.assign(f.state.cells[0].piece, { produceLeft: 5 });
      const view = await read(f);
      assert.equal(view.production.producers[0].cost, 0);
      assert.equal(view.production.producers[0].reason, '');
      assert.equal(view.actions.find(row => row.kind === 'openBox').reason, '');
      await run(f);
      assert.equal(f.state.writes.filter(row => row.name === 'DualCombineProduceRequest').length, 5);
      assert(!f.state.cells.some(cell => cell.piece?.pieceCfgId === item));
      assert(f.state.stamina >= 10);
      assert.equal(f.ledger.snapshot().uncertain, 0);
    }
  });
  await test('开箱校验空位、剩余次数、冷却和陈旧计划，未知回执阻止重复点击', async () => {
    const unlimited = setup(['钩1', null], [order('鱼4')]);
    unlimited.state.cells[0].piece.produceLeft = -1;
    const preview = await read(unlimited);
    assert.equal(preview.production.producers[0].available, true);
    assert.equal((await send(unlimited, preview.actions.find(row => row.kind === 'produceMaterials'))).status, 'confirmed');
    for (const gate of ['full', 'empty', 'cooldown']) {
      const f = setup(['体力箱1', gate === 'full' ? '鱼1' : null], []);
      Object.assign(f.state.cells[0].piece, { produceLeft: gate === 'empty' ? 0 : 5,
        produceCdTs: gate === 'cooldown' ? Math.floor(Date.now() / 1000) + 60 : 0 });
      assert((await read(f)).actions.find(row => row.kind === 'openBox').reason);
      await run(f);
      assert.equal(f.state.writes.length, 0);
    }
    const f = setup(['体力箱1', null], []);
    f.state.cells[0].piece.produceLeft = 5;
    const action = (await read(f)).actions.find(row => row.kind === 'openBox');
    f.state.cells[0].piece.produceLeft--;
    assert.equal((await send(f, action)).status, 'rejected');
    f.state.drop = 'DualCombineProduceRequest';
    assert.equal((await send(f, (await read(f)).actions.find(row => row.kind === 'openBox'))).status, 'pending');
    f.state.drop = null;
    await run(f);
    assert.equal(f.state.writes.length, 1);
    f.client.serverClockOffsetMs += 11000;
    await run(f);
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineProduceRequest').length, 2);
    assert.deepEqual((await read(f)).pending, []);
    const g = setup(['体力箱1', null], []);
    g.state.cells[0].piece.produceLeft = 1;
    g.state.drop = 'after:DualCombineProduceRequest';
    g.state.beforeRead = name => {
      if (name === 'AllResourceRequest' && !g.state.cells[0].piece) g.state.stamina = 11;
    };
    assert.equal((await send(g, (await read(g)).actions.find(row => row.kind === 'openBox'))).status, 'confirmed');
    assert.equal(g.state.stamina, 11, '开箱期间的自然体力恢复不会阻塞业务确认');
    assert.equal(g.ledger.snapshot().uncertain, 0);
  });
  await test('旧开箱记录在原格已有新棋子时自动解除阻塞，原记录仍为未知', async () => {
    const f = setup(['体力箱1', null], []);
    f.state.cells[0].piece.produceLeft = 1;
    f.state.drop = 'DualCombineProduceRequest';
    assert.equal((await send(f, (await read(f)).actions.find(row => row.kind === 'openBox'))).status, 'pending');
    const [key, previous] = Object.entries(f.ledger.keyRecords())[0];
    delete previous.details.expected.producerId;
    delete previous.details.expected.beforeWarehouseUids;
    f.ledger.updateKeyDetails(key, previous.details);
    f.state.cells[0].piece = { uid: 202, pieceCfgId: '鱼1' };
    f.state.drop = null;
    f.settings.homeland.freeStamina = true;
    await run(f);
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineBuyStaminaRequest').length, 1);
    f.client.serverClockOffsetMs += 11000;
    await run(f);
    assert.deepEqual((await read(f)).pending, []);
    assert.equal(f.ledger.keyRecords()[key].confirmed, false);
    assert.equal(f.ledger.keyRecords()[key].expired, true);
    assert.equal(f.state.writes.filter(row => row.name === 'DualCombineProduceRequest').length, 1);
  });
  await test('超过单批预算的材料在短间隔后继续整理，并更新已开启任务的检查状态', async () => {
    const f = setup(Array(32).fill('金币1'), []);
    f.settings.homeland.freeBox = true;
    const first = await run(f);
    assert.equal(first.filter(row => row.status === 'confirmed').length, 20);
    assert(first.some(row => row.taskKey === 'homeland.freeBox' && row.skipped));
    f.client.serverClockOffsetMs += 6000;
    await run(f);
    assert.equal(f.state.coins, 324);
    assert(f.state.calls.length > 0);
    assert.equal(f.ledger.snapshot().uncertain, 0);
  });
  await test('仓库取料和棋盘合成由家园挂机自动调度', async () => {
    const f = setup([null, null], [order('鱼2')], ['鱼1', '鱼1']);
    await run(f);
    assert.deepEqual(f.state.writes.map(row => row.name), ['DualCombineTakeFromWarehouseRequest', 'DualCombineTakeFromWarehouseRequest', 'DualCombineMoveRequest', 'DualCombineSubmitOrderRequest']);
  });
  await test('先在满棋盘合成腾位，仓库所需空位不足时不取一半材料堵盘', async () => {
    const f = setup(['鱼1', '鱼1'], [order('鱼3')], ['鱼2']); f.settings.homeland.takeWarehouse = true;
    await run(f); assert.equal(f.state.writes[0].name, 'DualCombineMoveRequest'); assert.equal(f.state.orders.length, 0);
    const g = setup(['钩1', null], [order('鱼2')], ['鱼1', '鱼1']); g.settings.homeland.takeWarehouse = true;
    assert.match((await read(g)).orders[0].synthesis.reason, /没有可暂存的普通棋子|需要 2 个空位/);
    await run(g); assert.equal(g.state.writes.length, 0);
  });
  await test('陈旧棋子 UID、发送前关闭合成、订单到期均取消且不占用账本', async () => {
    const f = setup(['鱼1', '鱼1'], [order('鱼2')]); const stale = await mergeAction(f);
    f.state.cells[0].piece.uid = 90; assert.equal((await send(f, stale)).status, 'rejected');
    for (const gate of ['expired']) {
      const g = setup(['鱼1', '鱼1'], [order('鱼2', 0, 1, { expireTs: Math.floor(Date.now() / 1000) + 10 })]);
      g.state.beforeWrite = () => { if (gate === 'expired') g.client.serverClockOffsetMs += 20000;
        else g.settings.homeland.submitOrders = false; };
      assert.equal((await send(g, await mergeAction(g), { automatic: true })).status, 'cancelled');
      assert.equal(g.state.writes.length, 0); assert.equal(g.ledger.snapshot().uncertain, 0);
    }
  });
  await test('超时合成跨连接与跨日防重，必须同时核对原料与目标格的升级结果', async () => {
    const f = setup(['鱼1', '鱼1'], [order('鱼2')]); f.state.drop = 'DualCombineMoveRequest';
    assert.equal((await send(f, await mergeAction(f))).status, 'pending');
    const replacement = createHomelandClient(h.protocol, f.player.playerId - 1000, f.state).client; replacement.serverClockOffsetMs = 86400000;
    f.client = replacement; f.options.enabled = () => f.enabled && f.client.connected;
    f.ledger = createUsageLedger(f.ledgerId, { now: () => Date.now() + 86400000 });
    f.options.ledger = f.ledger;
    f.state.orders = [];
    await run(f); assert.equal(f.state.writes.length, 1, '首次回读期间保留防重记录');
    f.client.serverClockOffsetMs += 11000;
    await run(f); assert.equal(f.state.writes.length, 2, '两次回读确认原料仍在原位后允许重新发送');
    assert.equal((await read(f)).pending.length, 1);
    const source = f.state.cells[0].piece; delete f.state.cells[0].piece;
    f.state.cells[1].piece.pieceCfgId = '鱼2'; f.state.warehouse.push(source);
    assert.equal((await read(f)).pending.length, 1, '移到仓库不能冒充被合成消耗');
    f.state.warehouse = []; assert.equal((await read(f)).pending.length, 0);
    f.state.drop = null;
    const free = (await read(f)).actions.find(row => row.kind === 'freeStamina');
    assert.equal((await send(f, free)).status, 'confirmed'); assert.equal(f.ledger.snapshot().uncertain, 0);
    const g = setup(['鱼1', '鱼1'], [order('鱼2')]); g.state.drop = 'after:DualCombineMoveRequest';
    assert.equal((await send(g, await mergeAction(g))).status, 'confirmed');
    const moved = setup(['鱼1', '鱼1'], [order('鱼2')]); moved.state.drop = 'DualCombineMoveRequest';
    assert.equal((await send(moved, await mergeAction(moved))).status, 'pending');
    const merged = moved.state.cells.find(cell => cell.piece?.pieceCfgId === '鱼1' && cell.cellId === 1);
    merged.piece = { uid: 9001, pieceCfgId: '鱼2' };
    delete moved.state.cells.find(cell => cell.cellId === 0).piece;
    const empty = moved.state.cells.find(cell => cell.state === 2 && !cell.piece && cell.cellId !== 1);
    empty.piece = merged.piece; delete merged.piece;
    await run(moved);
    assert.equal((await read(moved)).pending.length, 0, '重连重建 UID 并移动结果后仍应确认合成');
  });
  await test('与独立棋盘状态枚举核对小棋盘合成可达性和空位需求', async () => {
    const reachable = (board, bag) => {
      const queue = [[board, bag]], visited = new Set();
      while (queue.length) {
        const [cells, warehouse] = queue.shift(), key = [...cells].sort((a,b)=>a-b).join(',') + '/' + warehouse.join(',');
        if (visited.has(key)) continue; visited.add(key);
        if (cells.includes(3)) return true;
        for (let i = 0; i < cells.length; i++) {
          if (cells[i] === 0 && warehouse.length) { const next = [...cells]; next[i] = warehouse[0]; queue.push([next, warehouse.slice(1)]); }
          if (![1, 2].includes(cells[i])) continue;
          for (let j = 0; j < cells.length; j++) if (i !== j && Math.abs(cells[j]) === cells[i]) {
            const next = [...cells]; next[j] = cells[i] + 1; next[i] = 0; queue.push([next, warehouse]);
          }
        }
      }
      return false;
    };
    const values = [0, 1, 2, -1, -2, 99]; let cases = 0;
    for (const a of values) for (const b of values) for (const c of values) for (const bag of [[], [1], [1, 1], [2]]) {
      const board = [a, b, c], state = { now: 1, emptyCells: board.filter(x => x === 0).length,
        cells: board.map((x, i) => ({ cellId: i, state: x === 99 ? 0 : x < 0 ? 1 : 2, piece: x ? { uid: i + 1, id: '鱼' + Math.abs(x) } : null })),
        warehouse: bag.map((level, i) => ({ uid: 100 + i, id: '鱼' + level })), orders: [order('鱼3')] };
      const result = planHomelandMerges(h.config, state, { takeWarehouse: true })[0];
      assert.equal(!!result.next, reachable(board, bag), JSON.stringify({ board, bag, result })); cases++;
    }
    assert.equal(cases, 864);
  });
  console.log(`家园合成专项 ${passed}/${passed} 通过`);
} finally { await h.close(); }
