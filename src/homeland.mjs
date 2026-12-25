import { basketId } from './holiday-tasks.mjs';
import { isActivityTaskAvailable } from './activity-availability.mjs';
import { clock, dayOf, digest, natural, positive, table } from './activity-actions.mjs';
import { exactAutomationId, createActionGuard } from './automation-policy.mjs';
import { toNumber } from './client.mjs';
import { gameplayOpenDay, worldOpenDays } from './extra-rewards.mjs';
import { HOMELAND_ACTIONS, HOMELAND_DEFAULTS, homelandEnabled } from './homeland-settings.mjs';
import { planHomelandMerges, sortHomelandOrders } from './homeland-merge.mjs';

const COIN = '家园币', SHOP = 15, SEA_FILTER = '玻璃5';
const WORKSHOP_EMPTY_CELL_TARGET = 4;
const WATER = '水', GLASS = '玻璃';
const requests = {
  freeStamina: ['DualCombineBuyStaminaRequest', 'DualCombineBuyStaminaResponse'],
  paidStamina: ['DualCombineBuyStaminaRequest', 'DualCombineBuyStaminaResponse'],
  paidStaminaBox: ['BuyShopProductRequest'],
  freeBox: ['BuyShopProductRequest'], submitOrders: ['DualCombineSubmitOrderRequest'],
  takeChest: ['DualCombineTakeFromChestRequest'],
  produceMaterials: ['DualCombineProduceRequest', 'DualCombineProduceResponse'],
  openBox: ['DualCombineProduceRequest', 'DualCombineProduceResponse'],
  useReward: ['DualCombineUsePieceRequest', 'DualCombineUsePieceResponse'],
  takeWarehouse: ['DualCombineTakeFromWarehouseRequest', 'DualCombineTakeFromWarehouseResponse'],
  mergeOrders: ['DualCombineMoveRequest', 'DualCombineMoveResponse'],
  warehouseBuffer: ['DualCombinePutToWarehouseRequest', 'DualCombinePutToWarehouseResponse'],
  unlockFloors: ['HomelandUnlockRequest'], clean: ['HomelandFinishTaskRequest'],
  tech: ['HomelandTechUpRequest'], upgrade: ['HomelandLevelUpRequest'],
  buyFurniture: ['HomelandShopBuyRequest'], autoDecorate: ['HomelandPutRequest', 'HomelandPutResponse'],
};
const settingsOf = options => ({ ...HOMELAND_DEFAULTS, ...(options.getSettings?.() ?? options.settings)?.homeland });
const workshopMoves = new Set(['mergeOrders', 'takeWarehouse', 'warehouseBuffer']);
function cardReason(kind, pref) {
  if (workshopMoves.has(kind) && ['merge', 'both'].includes(pref.cardAutomation)) return '已指定游戏接管自动合成，脚本暂停合成和仓库调度';
  if (kind === 'submitOrders' && ['submit', 'both'].includes(pref.cardAutomation)) return '已指定游戏接管自动交单';
  return '';
}
const homeKinds = new Set(['upgrade', 'unlockFloors', 'clean', 'tech', 'buyFurniture', 'autoDecorate']);
const boardKinds = new Set(['submitOrders', 'takeChest', 'produceMaterials', 'openBox', 'useReward', 'takeWarehouse', 'mergeOrders', 'warehouseBuffer']);
const boxKinds = new Set(['freeBox', 'paidStaminaBox', 'takeChest']);
const recoveryInterval = 10;
const canUseBottleForSpace = pref => pref.workshopEnabled && pref.useStaminaBottles && pref.useBottlesForSpace
  && pref.autoMerge && pref.autoOrganize && pref.produceMaterials && !cardReason('mergeOrders', pref);
function automaticAction(action, pref) {
  const { kind, expected } = action;
  if (!homeKinds.has(kind) && !pref.workshopEnabled) return false;
  switch (kind) {
    case 'buyFurniture': return pref.buyFurniture && pref.furniturePriceOrder === expected.orderMode;
    case 'paidStamina': return pref.buyWorkshopSupplies && expected.bought < pref.dailyPaidStamina;
    case 'paidStaminaBox': return pref.buyWorkshopSupplies && expected.bought < pref.dailyStaminaBoxes;
    case 'mergeOrders': return expected.forOrganize ? pref.autoOrganize : pref.autoMerge;
    case 'takeWarehouse':
    case 'warehouseBuffer': return (!action.forMerge || pref.autoMerge) && (!expected.forUnlock || pref.autoOrganize)
      && (!expected.forSpace || pref.autoOrganize && pref.produceMaterials && pref.submitOrders);
    case 'takeChest': return pref.freeBox || pref.buyWorkshopSupplies && pref.dailyStaminaBoxes > 0;
    case 'useReward':
      if (expected.forSpace) return canUseBottleForSpace(pref);
      return expected.group === '体力' ? pref.useStaminaBottles : expected.level >= pref.coinRewardLevel && pref.coinRewardLevel > 0;
    case 'produceMaterials': return pref.produceMaterials && (expected.forStock ? pref.submitOrders && pref.autoMerge
      : expected.forUnlock && pref.autoMerge || expected.forOrder && pref.submitOrders && (!expected.forProducer || pref.autoMerge));
    case 'upgrade': return pref.upgrade && expected.target <= pref.targetLevel;
    case 'tech': return pref.tech && expected.target <= pref.targetTech;
    case 'openBox': return true;
    default: return pref[kind] === true;
  }
}
const scopeOf = player => {
  const role = exactAutomationId(player?.playerId), world = exactAutomationId(player?.worldId);
  if (!role || !world) throw Error('无法确认家园角色和区服');
  return `homeland:${world}:${role}:`;
};
const count = (value, label) => {
  const n = value == null ? NaN : toNumber(value);
  if (!natural(n)) throw Error(`${label}未完整同步`);
  return n;
};
const list = (value, label) => { if (!Array.isArray(value)) throw Error(`${label}未完整同步`); return value; };
const check = options => { if (options.enabled && !options.enabled()) throw Object.assign(Error('家园操作已暂停或连接已更换'), { notSent: true }); };
async function read(client, options, name, body = {}) {
  check(options);
  const reply = await client.request(name + 'Request', body, name + 'Response');
  check(options);
  if (!reply || typeof reply !== 'object') throw Error('未收到' + name + '状态');
  return reply;
}
function available(client, config, player) {
  for (const name of ['Homeland', 'DualCombineInfo', 'CounterInfo', 'AllItem', 'AllResource', 'ShopInfo']) {
    if (!client.protocol?.[name + 'Request'] || !client.protocol?.[name + 'Response']) return '当前协议不支持家园，请更新游戏协议';
  }
  for (const name of ['HomelandLevelCfg', 'HomelandTechCfg', 'HomelandFloorCfg', 'HomelandCleanTaskCfg', 'DualCombinePieceCfg']) {
    if (!table(config, name).length) return '家园配置尚未同步，请更新游戏资源';
  }
  const level = table(config, 'ModuleOpenCfg').find(row => row.moduleId === '家园')?.playerLevel;
  if (!positive(level) || !positive(player?.level)) return '等待家园开放条件和角色等级同步';
  if (player.level < level) return `家园需要角色 ${level} 级`;
  const days = worldOpenDays(player, clock(client)), open = gameplayOpenDay(config, player, '家园');
  if (days !== null && days < open) return `家园在本赛季第 ${open} 天开放`;
  return '';
}
const pieceName = (config, id) => table(config, 'DualCombinePieceCfg').find(row => row.pieceId === id)?.name ?? id;
const producerOutputs = (config, quote) => table(config, 'DualCombineProduceLibCfg')
  .filter(row => row.libId === quote.libId && positive(row.weight)).map(row => row.pieceId);
const assets = (config, value) => (value ?? []).map(([id, num]) => ({ id, num,
  name: config.materialName?.(id) && config.materialName(id) !== '未知材料' ? config.materialName(id) : pieceName(config, id) }));
function pieces(value, label) {
  const rows = list(value, label).map(row => ({ uid: count(row.uid, label + '编号'), id: row.pieceCfgId,
    produceLeft: toNumber(row.produceLeft ?? 0), produceCdTs: count(row.produceCdTs ?? 0, label + '冷却时间') }));
  if (rows.some(row => !Number.isSafeInteger(row.produceLeft) || row.produceLeft < -1)) throw Error(label + '剩余次数无效');
  if (rows.some(row => !positive(row.uid) || typeof row.id !== 'string' || !row.id) || new Set(rows.map(row => row.uid)).size !== rows.length) throw Error(label + '编号无效');
  return rows;
}
const orderIdentity = order => digest([order.slot, order.orderId, order.kind ?? 0, order.orderType ?? 0,
  count(order.expireTs ?? 0, '订单到期时间'), order.reqs.map(row => [row.pieceCfgId, row.count])]);
const quantities = pieces => {
  const out = {};
  for (const { id } of pieces) out[id] = (out[id] ?? 0) + 1;
  return out;
};

// Business state is always read before the complete bag, including reconciliation.
async function snapshot(client, config, options) {
  const startingDay = dayOf(clock(client));
  const home = await read(client, options, 'Homeland');
  const level = count(home.level ?? 0, '家园等级'), floor = count(home.floor ?? 0, '楼层');
  if (level === 0) throw Error('请先在游戏完成家园开启引导，再刷新家园');
  const techLevel = count(home.techLevel ?? 0, '科技等级');
  const task = list(home.task ?? [], '打扫进度').map(id => count(id, '打扫任务编号'));
  const feat = count(home.feat ?? 0, '家园功勋');
  const workshop = await read(client, options, 'DualCombineInfo');
  const cells = list(workshop.cells, '工坊棋盘');
  const cellIds = cells.map(cell => count(cell.cellId, '棋盘格子'));
  if (new Set(cellIds).size !== cellIds.length || cells.some(cell => ![0, 1, 2].includes(cell.state))) throw Error('棋盘格子状态无效');
  const board = pieces(cells.filter(cell => cell.state === 2 && cell.piece).map(cell => cell.piece), '棋盘物品');
  const warehouse = pieces(workshop.warehouse?.pieces, '工坊仓库');
  const warehouseCapacity = positive(workshop.warehouse?.warehouseCap) ? workshop.warehouse.warehouseCap : null;
  const mergeCells = cells.map(cell => ({ cellId: cell.cellId, state: cell.state,
    piece: cell.piece && cell.state !== 0 ? pieces([cell.piece], '合成棋子')[0] : null }));
  const settings = options.getSettings?.() ?? options.settings;
  const preferBaskets = settings?.schedule?.holidayHarvest && isActivityTaskAvailable('holidayHarvest', client);
  const orders = list(workshop.orders, '工坊订单').map(order => ({ ...order,
    basketPriority: !!preferBaskets && order.activityReward?.id === basketId && positive(toNumber(order.activityReward.num)),
  }));
  if (new Set(orders.map(order => order.slot)).size !== orders.length) throw Error('工坊订单槽位重复');
  for (const order of orders) {
    count(order.slot, '订单槽位'); count(order.orderId, '订单编号');
    if (!list(order.reqs, '订单需求').length || order.reqs.some(row => !positive(row.count) || typeof row.pieceCfgId !== 'string' || !row.pieceCfgId)) throw Error('订单需求无效');
  }
  const shop = await read(client, options, 'ShopInfo', { type: SHOP });
  const products = list(shop.product, '工坊商店');
  const furnitureShop = (settingsOf(options).buyFurniture || recordsFor(options).some(([, row]) => row.details?.expected?.kind === 'buyFurniture'))
    && client.protocol?.HomelandShopRequest && client.protocol?.HomelandShopResponse
    ? list((await read(client, options, 'HomelandShop')).product, '家园家具商品') : [];
  const counters = list((await read(client, options, 'CounterInfo')).counters, '累计消费');
  const matches = counters.filter(row => row.type === 'HOMELAND_COIN');
  if (matches.length > 1) throw Error('家园累计消费计数重复');
  const spent = matches.length ? count(matches[0].num, '家园累计消费') : 0;
  const next = table(config, 'HomelandLevelCfg').find(row => row.level === level + 1);
  let heroes = [];
  if (next?.heroStar?.length) heroes = list((await read(client, options, 'AllHero')).heroes, '英雄星级');
  const resources = list((await read(client, options, 'AllResource')).list, '资源库存');
  const staminaRows = resources.filter(row => row.res === 8);
  if (staminaRows.length > 1) throw Error('工坊体力记录重复');
  const stamina = staminaRows.length ? count(staminaRows[0].amount, '工坊体力') : 0;
  const items = list((await read(client, options, 'AllItem')).items, '家园币库存');
  const ornas = list(home.orna ?? [], '家具');
  const diamonds = resources.filter(row => row.res === 4);
  const coins = items.filter(row => row.itemId === COIN);
  if (coins.length > 1) throw Error('家园币库存记录重复');
  const now = clock(client);
  if (dayOf(now) !== startingDay) throw Error('家园读取期间跨日，请重新检查');
  return { level, floor, techLevel, task, feat, board, cells: mergeCells, warehouse, warehouseCapacity, orders, products, spent, heroes,
    coins: coins.length ? count(coins[0].num, '家园币') : 0, stamina, items, furnitureShop, ornas,
    diamonds: diamonds.length === 1 && natural(toNumber(diamonds[0].amount)) ? toNumber(diamonds[0].amount) : null,
    freeStaminaTime: count(workshop.lastFreeStaminaTime ?? 0, '免费体力时间'),
    boughtStamina: natural(workshop.buyStaminaTimes) ? workshop.buyStaminaTimes : null,
    chestCount: count(workshop.chestCount ?? 0, '工坊奖励宝箱数量'),
    emptyCells: cells.filter(cell => cell.state === 2 && !cell.piece).length,
    placed: ornas.length, day: startingDay, now,
  };
}

function confirmedProduction(expected, state, config) {
  if (!Array.isArray(expected.beforeUids) || !positive(expected.staminaCost)) return null;
  const before = new Set(expected.beforeUids);
  const source = state.cells.find(cell => cell.cellId === expected.producerCellId);
  const sourceMatches = source?.state === 2 && source.piece && before.has(source.piece.uid)
    && (!expected.producerUid || source.piece.uid === expected.producerUid)
    && (!expected.producerId || source.piece.id === expected.producerId);
  const quote = table(config, 'DualCombineProduceCfg').find(row => row.produceid === (expected.producerId ?? source?.piece?.id)
    && row.cost === expected.staminaCost);
  const beforeWarehouse = new Set(expected.beforeWarehouseUids ?? []);
  const added = state.board.filter(piece => !before.has(piece.uid) && !beforeWarehouse.has(piece.uid));
  const receipt = expected.receipt;
  if (receipt) {
    return receipt;
  }
  if (added.length !== 1) return null;
  const outputs = quote ? producerOutputs(config, quote) : [];
  const output = added[0];
  if (outputs.length && !outputs.includes(output.id)) return null;
  if (state.stamina <= expected.staminaBefore - expected.staminaCost
    && (sourceMatches || (expected.producerUid && source?.state === 2 && !source.piece
      && expected.producerLeft === 1 && outputs.length))) return output;
  const remaining = new Set(state.cells.flatMap(cell => cell.piece ? [cell.piece.uid] : []));
  return sourceMatches && outputs.includes(output.id) && [...before].every(uid => remaining.has(uid)) ? output : null;
}

function businessConfirmed(expected, state, config) {
  if (expected.acknowledged === true && ['paidStamina', 'openBox', 'warehouseBuffer'].includes(expected.kind)) return true;
  switch (expected.kind) {
    case 'upgrade': return state.level >= expected.target;
    case 'tech': return state.techLevel >= expected.target;
    case 'clean': return state.task.includes(expected.target);
    case 'unlockFloors': return state.floor >= expected.target;
    case 'freeStamina': return state.freeStaminaTime > 0 && dayOf(state.freeStaminaTime) === expected.day;
    case 'paidStamina': return state.day === expected.day && state.boughtStamina >= expected.bought + 1;
    case 'paidStaminaBox': return state.day === expected.day && state.products.some(row => row.id === expected.target
      && row.asset?.id === expected.assetId && row.buyTimes >= expected.bought + 1);
    case 'buyFurniture': {
      // 售罄时商店直接移除货架。旧账本没有限购字段，必须用同一商品及单价的配置交叉核对。
      const stock = state.items.filter(item => item.itemId === expected.assetId);
      if (stock.length !== 1 || !(toNumber(stock[0].num) >= expected.owned + 1)
        || !(state.spent >= expected.spentBefore + expected.coinCost)) return false;
      const products = state.furnitureShop.filter(product => product.id === expected.target);
      if (products.length) return products.length === 1 && products[0].asset?.id === expected.assetId
        && products[0].buyTimes >= expected.bought + 1;
      const cfg = table(config, 'HomelandShopCfg').find(row => row.id === expected.target && row.furnitureId === expected.assetId
        && row.price?.[0] === COIN && row.price[1] === expected.coinCost);
      const limit = expected.buyLimit ?? cfg?.limitCount;
      return positive(limit) && limit === expected.bought + 1;
    }
    case 'autoDecorate': return state.ornas.some(row => row.floor === expected.floor && row.ornaId === expected.ornaId
      && row.pos === 0 && !expected.indices.includes(row.index));
    case 'freeBox': return state.day === expected.day && state.products.some(row => row.id === expected.target && row.buyTimes >= expected.bought + 1);
    case 'takeChest': return state.chestCount === expected.chestCountBefore - 1
      && digest(state.cells) !== expected.cellsBefore;
    case 'takeWarehouse': return !state.warehouse.some(row => row.uid === expected.target) && state.board.some(row => row.uid === expected.target);
    case 'warehouseBuffer': return !state.cells.some(cell => cell.piece?.uid === expected.pieceUid)
      && state.warehouse.some(piece => piece.uid === expected.pieceUid && piece.id === expected.pieceId);
    case 'mergeOrders': {
      const from = state.cells.find(cell => cell.cellId === expected.from.cellId), to = state.cells.find(cell => cell.cellId === expected.to.cellId);
      const current = [...state.cells.flatMap(cell => cell.piece ? [cell.piece] : []), ...state.warehouse];
      // Servers may preserve either input UID. It may survive only as the
      // upgraded piece in the destination, never as an unconsumed ingredient.
      const inputs = [expected.from.uid, expected.to.uid];
      if (from?.state === 2 && !from.piece && to?.state === 2 && to.piece?.id === expected.nextId
        && inputs.every(uid => current.every(piece => piece.uid !== uid || piece === to.piece))) return true;
      return Array.isArray(expected.beforeResultUids) && current.every(piece => !inputs.includes(piece.uid))
        && current.filter(piece => piece.id === expected.nextId && !expected.beforeResultUids.includes(piece.uid)).length === 1;
    }
    case 'submitOrders': {
      if (state.orders.some(order => orderIdentity(order) === expected.target)) return false;
      const current = new Set([...state.board, ...state.warehouse].map(piece => piece.uid));
      // Expiration alone is not a receipt: the submitted ingredients must also be gone.
      return expected.ingredients.every(({ uids, num }) => uids.filter(uid => !current.has(uid)).length >= num);
    }
    case 'useReward': return ![...state.board, ...state.warehouse].some(piece => piece.uid === expected.pieceUid)
      && (expected.group === '体力' ? state.stamina > expected.staminaBefore : state.coins > expected.coinsBefore);
    case 'produceMaterials': return !!confirmedProduction(expected, state, config);
    case 'openBox': {
      const source = state.cells.find(cell => cell.cellId === expected.producerCellId);
      const box = source?.piece?.uid === expected.pieceUid ? source.piece : null;
      const stillPresent = state.cells.some(cell => cell.piece?.uid === expected.pieceUid)
        || state.warehouse.some(piece => piece.uid === expected.pieceUid);
      const outputs = expected.producerId ? producerOutputs(config,
        table(config, 'DualCombineProduceCfg').find(row => row.produceid === expected.producerId) ?? {}) : [];
      // With a missing response, credit only a matching output from the same box.
      const produced = state.board.some(piece => outputs.includes(piece.id)
        && !expected.beforeUids.includes(piece.uid) && !expected.beforeWarehouseUids?.includes(piece.uid));
      return produced && (!stillPresent || box && box.produceLeft < expected.produceLeft);
    }
    default: return false;
  }
}
const fullyConfirmed = (expected, state, config) => businessConfirmed(expected, state, config)
  && (!expected.coinCost || state.coins <= expected.coinsBefore - expected.coinCost);
function recordsFor(options) {
  const scope = scopeOf(options.player);
  const records = options.ledger?.pendingKeyRecords?.(scope) ?? Object.entries(options.ledger?.keyRecords() ?? {})
    .filter(([key, row]) => key.startsWith(scope) && !row.confirmed && !row.expired);
  return options.heldKey ? records.filter(([key]) => key !== options.heldKey) : records;
}
const oldDailyClaim = (expected, state) => ['freeStamina', 'freeBox', 'paidStamina', 'paidStaminaBox'].includes(expected?.kind)
  && natural(expected.day) && state.day > expected.day && !expected.coinCost;
const reconciliation = new WeakMap();
function recoveryState(expected, state) {
  const pieceAt = id => state.cells.find(cell => cell.cellId === id)?.piece;
  switch (expected.kind) {
    case 'upgrade': return { retry: state.level === expected.target - 1, evidence: state.level };
    case 'unlockFloors': return { retry: state.floor === expected.target - 1, evidence: state.floor };
    case 'freeStamina': return { retry: state.day === expected.day && (!state.freeStaminaTime || dayOf(state.freeStaminaTime) < state.day),
      evidence: state.freeStaminaTime };
    case 'freeBox': {
      const item = state.products.find(row => row.id === expected.target);
      return { retry: state.day === expected.day && !!item && item.buyTimes === expected.bought && toNumber(item.price?.num) === 0,
        evidence: item?.buyTimes };
    }
    case 'warehouseBuffer': {
      const piece = pieceAt(expected.cellId);
      return { retry: piece?.uid === expected.pieceUid && piece.id === expected.pieceId, evidence: piece };
    }
    case 'openBox': {
      const piece = pieceAt(expected.producerCellId);
      return { retry: piece?.uid === expected.pieceUid && piece.produceLeft === expected.produceLeft, evidence: piece };
    }
    case 'mergeOrders': {
      const from = pieceAt(expected.from?.cellId), to = pieceAt(expected.to?.cellId);
      return { retry: from?.uid === expected.from?.uid && to?.uid === expected.to?.uid && !!from && !!to
        && from.id === expected.from.id && to.id === from.id, evidence: [from, to] };
    }
    case 'takeWarehouse': {
      const piece = state.warehouse.find(row => row.uid === expected.target);
      return { retry: !!piece, evidence: piece };
    }
    case 'submitOrders': {
      const order = state.orders.find(row => orderIdentity(row) === expected.target);
      const current = new Set(state.board.map(piece => piece.uid));
      const intact = expected.ingredients?.every(({ uids }) => uids.every(uid => current.has(uid)));
      return { retry: !!order && !!intact, evidence: [!!order, !!intact] };
    }
    case 'takeChest': return { retry: expected.chestCountBefore === state.chestCount && expected.cellsBefore === digest(state.cells), evidence: state.chestCount };
    case 'useReward': return { retry: state.board.some(piece => piece.uid === expected.pieceUid), evidence: expected.pieceUid };
    case 'produceMaterials': {
      const producer = pieceAt(expected.producerCellId);
      const uids = state.cells.flatMap(cell => cell.piece ? [cell.piece.uid] : []);
      const intact = expected.beforeUids?.length === uids.length && uids.every(uid => expected.beforeUids.includes(uid));
      const retry = intact && !!producer && producer.uid === expected.producerUid && producer.produceLeft === expected.producerLeft
        && state.stamina >= expected.staminaBefore;
      return { retry, evidence: [producer, intact] };
    }
    default: return { retry: false, evidence: expected.target };
  }
}
function reconcile(client, options, state, config) {
  const records = recordsFor(options), previous = reconciliation.get(client) ?? new Map(), observations = new Map();
  for (const [key, record] of records) {
    const expected = record.details?.expected ?? {};
    if (fullyConfirmed(expected, state, config)) {
      options.ledger.resolveKey(key, true);
    } else if (oldDailyClaim(expected, state)) {
      options.ledger.retireUnknownKey(key, record);
    } else {
      const { retry, evidence } = recoveryState(expected, state);
      const fingerprint = digest([retry, evidence]);
      const observed = previous.get(record.id);
      const stable = observed?.fingerprint === fingerprint && state.now - observed.at >= recoveryInterval;
      if (stable || observed && state.now - observed.firstAt >= 60) {
        // 未核实的历史记录保留为未知。仅当原棋子、箱子或订单仍满足原条件时，释放原防重键以便重新规划。
        options.ledger.retireUnknownKey(key, record, { releaseSlot: stable && retry && !expected.coinCost && !expected.rubyCost });
      } else {
        observations.set(record.id, observed?.fingerprint === fingerprint ? observed
          : { fingerprint, at: state.now, firstAt: observed?.firstAt ?? state.now });
      }
    }
  }
  reconciliation.set(client, observations);
}

function overlaps(previous, next) {
  return previous.kind === next.kind && previous.target === next.target
    || boardKinds.has(previous.kind) && boardKinds.has(next.kind)
    || boxKinds.has(previous.kind) && boxKinds.has(next.kind)
    || previous.coinCost > 0 && next.coinCost > 0
    || previous.rubyCost > 0 && next.rubyCost > 0
    || previous.kind === 'buyFurniture' && next.kind === 'autoDecorate';
}
function plan(config, state, options) {
  const pref = settingsOf(options), actions = [], scope = scopeOf(options.player);
  const pending = recordsFor(options).filter(([, row]) => !fullyConfirmed(row.details?.expected ?? {}, state, config) && !oldDailyClaim(row.details?.expected, state));
  const used = options.ledger?.snapshot().counters.homelandCoins ?? 0;
  const add = (kind, target, body, detail, coinCost = 0, reason = '', evidence = {}) => {
    reason ||= cardReason(kind, pref);
    if (kind === 'takeWarehouse') evidence = { ...evidence, transferState: digest([state.cells, state.warehouse]) };
    if (kind === 'mergeOrders') evidence = { ...evidence,
      beforeResultUids: [...state.cells.flatMap(cell => cell.piece ? [cell.piece] : []), ...state.warehouse]
        .filter(piece => piece.id === evidence.nextId).map(piece => piece.uid) };
    const expected = { kind, target, ...evidence, ...(coinCost ? { coinCost, coinsBefore: state.coins } : {}) };
    const token = digest([scope, expected, body, coinCost]);
    const identity = [kind, target, evidence.day ?? null, kind === 'submitOrders' ? evidence.ingredients : null];
    if (kind === 'takeWarehouse') identity.push([evidence.order, evidence.transferState]);
    if (['paidStaminaBox', 'buyFurniture'].includes(kind) || (kind === 'freeBox' && evidence.bought > 0)) identity.push(evidence.bought);
    const key = scope + digest(identity);
    const related = pending.find(([, row]) => overlaps(row.details?.expected ?? {}, expected));
    if (related) reason ||= `${related[1].details?.label || '前次家园操作'}待确认，脚本将自动核对`;
    else if (key !== options.heldKey && options.ledger?.hasKey(key)) reason ||= '该目标已有操作记录，等待游戏状态变化';
    if (coinCost) {
      if (state.coins - coinCost < pref.keepCoins) reason ||= '家园币不足或低于保留量';
      if (used + coinCost > pref.dailyCoinLimit) reason ||= '今日家园币预算不足';
    }
    if (evidence.rubyCost) {
      const resources = (options.getSettings?.() ?? options.settings)?.resources;
      const spent = options.ledger?.snapshot().counters.diamonds ?? 0;
      if (!resources?.allowDiamonds) reason ||= '对应的钻石消耗总开关已关闭';
      else if (spent + (key === options.heldKey ? 0 : evidence.rubyCost) > resources.diamondDailyLimit) reason ||= '今日钻石预算不足';
    }
    if (kind === 'produceMaterials' && state.stamina - evidence.staminaCost < pref.keepStamina) reason ||= '工坊体力不足，已达到保留值';
    if (requests[kind].filter(Boolean).some(name => !options.protocol?.[name] && !options.clientProtocol?.[name])) reason ||= '当前协议缺少此操作';
    if (kind === 'warehouseBuffer' && [...requests.takeWarehouse, ...requests.mergeOrders].some(name => !options.protocol?.[name] && !options.clientProtocol?.[name]))
      reason ||= '当前协议缺少后续取料或合成操作';
    const id = `${kind}:${target}` + (['takeWarehouse', 'mergeOrders', 'warehouseBuffer'].includes(kind) ? `:${evidence.order}` : '');
    actions.push({ id, kind, title: HOMELAND_ACTIONS[kind], detail, coinCost, reason, token, body, expected, key,
      forMerge: evidence.forMerge === true, orderSlot: evidence.orderSlot ?? null });
  };
  const current = table(config, 'HomelandLevelCfg').find(row => row.level === state.level);
  const next = table(config, 'HomelandLevelCfg').find(row => row.level === state.level + 1);
  const conditions = [];
  const condition = (label, have, need) => {
    if (!natural(have) || !natural(need)) throw Error(label + '条件配置无效');
    conditions.push({ label, have, need, met: have >= need });
  };
  if (next) {
    condition('累计消费家园币', state.spent, next.cost);
    condition('角色等级', options.player.level, next.playerLevel);
    if (next.desc1) condition('已通过关卡', Math.max(0, count(options.player.mainlineStage, '主线进度') - 1), next.levelProgress);
    if (next.desc2) {
      if (!Array.isArray(next.heroStar) || next.heroStar.length !== 2 || !next.heroStar.every(positive)) throw Error('英雄星级条件配置无效');
      condition(`${next.heroStar[1]} 星及以上英雄`, state.heroes.filter(row => count(row.star ?? 0, '英雄星级') >= next.heroStar[1]).length, next.heroStar[0]);
    }
    if (next.desc3) condition('家园解锁后功勋', state.feat, next.totalScore);
  }
  const freeStaminaClaimed = state.freeStaminaTime > 0 && dayOf(state.freeStaminaTime) === state.day;
  const freeProducts = [];
  if (!freeStaminaClaimed) add('freeStamina', state.day, { isDailyFree: true }, '领取每日免费工坊体力', 0, '', { day: state.day });
  if (pref.buyWorkshopSupplies && natural(state.boughtStamina) && state.boughtStamina < pref.dailyPaidStamina && state.stamina < 200) {
    const quote = table(config, 'DualCombineStaminaBuyCfg').find(row => row.buyCount === state.boughtStamina + 1);
    if (quote?.price?.[0] === 'RUBY' && positive(quote.price[1])) {
      const rubyCost = quote.price[1];
      add('paidStamina', state.boughtStamina, { isDailyFree: false },
        `购买第 ${state.boughtStamina + 1} 次额外体力（${rubyCost} 钻石）`, 0, '',
        { day: state.day, bought: state.boughtStamina, rubyCost });
    }
  }
  for (const product of state.products) {
    // The daily shelves are 1..3. A decoded protobuf null price means free in
    // DualCombineShopItem; an undefined or malformed quote is not authoritative.
    if (![1, 2, 3].includes(product.id) || product.price === undefined
      || (product.price !== null && count(product.price.num ?? 0, '商品价格') !== 0)) continue;
    const bought = count(product.buyTimes ?? 0, '已购次数'), limit = count(product.limitBuyTimes, '限购次数');
    freeProducts.push({ bought, limit });
    if (bought < limit) add('freeBox', product.id, { type: SHOP, id: product.id, num: 1 }, '领取商店免费宝箱，进入工坊奖励区', 0, '', { day: state.day, bought });
  }
  if (pref.buyWorkshopSupplies && pref.dailyStaminaBoxes > 0 && state.stamina < 200 && state.emptyCells > 0) {
    const dailyShelves = new Set(table(config, 'DualCombineShopItemCfg').filter(row => row.isRefresh === '否').map(row => row.shelfId));
    const offers = state.products.filter(row => dailyShelves.has(row.id) && row.asset?.id === '体力箱1' && row.asset.type === 0
      && positive(toNumber(row.asset.num)) && row.price?.id === 'RUBY' && row.price.type === 1 && row.discount === 100
      && positive(toNumber(row.price.num)) && natural(row.buyTimes) && positive(row.limitBuyTimes)
      && row.vipLevel === 0 && row.dan === 0);
    // The verified daily shelf has a single offer. A rotating or ambiguous offer
    // cannot provide a durable total that includes purchases made in the game.
    if (offers.length === 1) {
      const [offer] = offers;
      const rubyCost = toNumber(offer.price.num);
      if (offer.buyTimes < Math.min(offer.limitBuyTimes, pref.dailyStaminaBoxes)) {
        add('paidStaminaBox', offer.id, { type: SHOP, id: offer.id, num: 1 },
          `购买工坊体力箱（${rubyCost} 钻石）`, 0, '',
          { day: state.day, bought: offer.buyTimes, assetId: offer.asset.id, rubyCost });
      }
    }
  }
  if (state.chestCount > 0) add('takeChest', digest([state.chestCount, state.cells]), {}, '将工坊奖励区宝箱取到棋盘', 0,
    state.emptyCells ? '' : '棋盘没有空位，先整理棋盘后取出宝箱', { chestCountBefore: state.chestCount, cellsBefore: digest(state.cells) });
  const board = quantities(state.board), warehouse = quantities(state.warehouse);
  const orders = sortHomelandOrders(state.orders).map(order => {
    const requirements = new Map();
    for (const row of order.reqs) requirements.set(row.pieceCfgId, (requirements.get(row.pieceCfgId) ?? 0) + row.count);
    const needs = [...requirements].map(([id, num]) => ({ id, name: pieceName(config, id), num, board: board[id] ?? 0, warehouse: warehouse[id] ?? 0 }));
    const expiresAt = count(order.expireTs ?? 0, '订单到期时间');
    const expired = expiresAt > 0 && expiresAt <= state.now;
    const ready = needs.every(row => row.board >= row.num), target = orderIdentity(order);
    const label = (order.basketPriority ? '采摘篮优先 · ' : '') + `订单 ${order.slot + 1}：` + needs.map(row => `${row.name} ×${row.num}`).join('、');
    const ingredients = needs.map(row => ({ num: row.num, uids: state.board.filter(piece => piece.id === row.id).map(piece => piece.uid) }));
    add('submitOrders', target, { slot: order.slot }, label, 0, expired ? '订单已到期，等待刷新' : !ready ? '棋盘上物品不足' : '', { ingredients, orderSlot: order.slot });
    const missing = needs.find(row => row.num > row.board && row.warehouse > 0);
    if (missing && !expired) {
      const piece = state.warehouse.find(row => row.id === missing.id);
      add('takeWarehouse', piece.uid, { pieceUid: piece.uid }, `取出${missing.name}，用于订单 ${order.slot + 1}`, 0,
        state.emptyCells ? '' : '棋盘没有空位', { order: target, orderSlot: order.slot });
    }
    return { slot: order.slot, limited: order.orderType === 1, expiresAt, requirements: needs, ready: ready && !expired, synthesis: null };
  });
  for (const recipe of planHomelandMerges(config, state, { takeWarehouse: true, warehouseBuffer: true })) {
    const order = orders.find(row => row.slot === recipe.slot), next = recipe.next;
    order.synthesis = { merges: recipe.merges, stores: recipe.stores, takes: recipe.takes, steps: recipe.steps,
      status: recipe.status, lowerBound: recipe.lowerBound, reason: recipe.reason };
    if (!next) continue;
    const evidence = { order: orderIdentity(recipe.order), orderSlot: recipe.slot, forMerge: true };
    if (next.kind === 'takeWarehouse') {
      const existing = actions.find(action => action.kind === 'takeWarehouse' && action.expected.target === next.piece.uid && action.orderSlot === recipe.slot);
      if (existing) existing.recipeStep = true;
      else
        add('takeWarehouse', next.piece.uid, { pieceUid: next.piece.uid }, `取出${pieceName(config, next.piece.id)}，用于合成订单 ${recipe.slot + 1}`, 0, '', evidence);
    } else if (next.kind === 'warehouseBuffer') {
      const { piece } = next;
      const target = digest([piece.uid, evidence.order, state.cells, state.warehouse]);
      add('warehouseBuffer', target, { cellId: piece.cellId }, `暂存${pieceName(config, piece.id)}到仓库，为订单 ${recipe.slot + 1} 腾位`, 0, '',
        { ...evidence, pieceUid: piece.uid, pieceId: piece.id, cellId: piece.cellId, warehouseCapacity: state.warehouseCapacity });
    } else {
      const { from, to, nextId } = next;
      if (from.location !== 'board' || !['board', 'half'].includes(to.location) || from.id !== to.id || from.uid === to.uid) throw Error('合成首步依赖尚未就绪');
      add('mergeOrders', digest([from.uid, to.uid, from.id, nextId]), { fromCellId: from.cellId, toCellId: to.cellId },
        `${pieceName(config, from.id)} ×2 → ${pieceName(config, nextId)}，用于订单 ${recipe.slot + 1}`, 0, '',
        { ...evidence, from: { uid: from.uid, cellId: from.cellId, id: from.id }, to: { uid: to.uid, cellId: to.cellId, state: to.state }, nextId });
    }
  }
  const productionOrders = orders.filter(order => (!order.expiresAt || order.expiresAt > state.now)
    && !order.ready && order.requirements.some(row => row.board + row.warehouse < row.num));
  const pieceConfigs = new Map(table(config, 'DualCombinePieceCfg').map(row => [row.pieceId, row]));
  const quoteById = new Map(table(config, 'DualCombineProduceCfg').map(row => [row.produceid, row]));
  const paidQuotes = [...quoteById.values()].filter(quote => positive(quote.cost));
  const outputById = new Map(paidQuotes.map(quote => [quote.produceid, producerOutputs(config, quote)]));
  const unlocks = state.cells.filter(cell => cell.state === 1 && cell.piece && pieceConfigs.get(cell.piece.id)?.nextId
    && !state.board.some(piece => piece.id === cell.piece.id)).map(cell => cell.piece.id);
  const shortages = productionOrders.flatMap(order => order.requirements.filter(row => row.board + row.warehouse < row.num).map(row => row.id));
  const mergeChain = function* (id) {
    let piece = pieceConfigs.get(id);
    while (piece) {
      yield piece;
      const next = pieceConfigs.get(piece.nextId);
      if (!next || next.pieceGroup !== piece.pieceGroup || next.level !== piece.level + 1) break;
      piece = next;
    }
  };
  const reachable = new Map();
  const canProduceFor = (quote, id) => {
    const outputs = outputById.get(quote.produceid);
    if (!outputs.length) return !quote.group || quote.group.split('|').includes(pieceConfigs.get(id)?.pieceGroup);
    if (!reachable.has(quote.produceid)) {
      reachable.set(quote.produceid, new Set(outputs.flatMap(output => [...mergeChain(output)].map(piece => piece.pieceId))));
    }
    return reachable.get(quote.produceid).has(id);
  };
  const needsProduction = productionOrders.length > 0 || pref.autoMerge && unlocks.length > 0;
  const producers = state.cells.filter(cell => cell.state === 2 && pieceConfigs.get(cell.piece?.id)?.type === '生产器');
  const paidProducers = producers.filter(cell => positive(quoteById.get(cell.piece.id)?.cost));
  const producerReason = (cell, quote) => !natural(quote?.cost) ? '生产消耗配置缺失'
    : cell.piece.produceCdTs > state.now ? '生产器正在冷却'
    : positive(quote.count) && !positive(cell.piece.produceLeft) ? '生产器剩余次数不足'
    : state.stamina - quote.cost < pref.keepStamina && quote.cost > 0 ? `工坊体力不足，已达到保留值 ${pref.keepStamina}` : '';
  const orderStock = homelandOrderStock(state, orders);
  const seaFilter = pieceConfigs.get(SEA_FILTER);
  const waterDemand = pref.workshopEnabled && pref.produceMaterials && pref.autoMerge && seaFilter && outputById.get(SEA_FILTER)?.length
    ? (pref.submitOrders ? shortages : []).concat(unlocks).map(id => pieceConfigs.get(id)).find(piece => piece?.pieceGroup === WATER)
    : null;
  const boardFilter = paidProducers.find(cell => cell.piece.id === SEA_FILTER && positive(cell.piece.produceLeft));
  const storedFilter = state.warehouse.find(piece => piece.id === SEA_FILTER && positive(piece.produceLeft));
  // 只有现成过滤器或能生产玻璃的打捞网，才需要为制水独占空位。
  // 初始鱼桶不能制造玻璃，半锁格的净化水不能阻止其他订单和解锁材料的生产。
  const canMakeGlass = piece => outputById.get(piece.id)?.length && canProduceFor(quoteById.get(piece.id), SEA_FILTER);
  const boardNet = waterDemand && paidProducers.find(cell => canMakeGlass(cell.piece));
  const storedNet = waterDemand && !boardFilter && !storedFilter && !boardNet && !cardReason('takeWarehouse', pref)
    && state.warehouse.find(piece => canMakeGlass(piece) && !orderStock.protectedUids.has(piece.uid));
  const waterTarget = boardFilter || storedFilter || boardNet || storedNet ? waterDemand : null;
  const waterMaterial = waterTarget && (boardFilter || storedFilter ? waterTarget : seaFilter);
  const waterSpace = waterMaterial ? productionSpace(waterMaterial, state.board, pieceConfigs, orderStock.protectedUids) : 0;
  const waterSpaceNeeded = waterSpace + Number(!!(waterTarget && !boardFilter && (storedFilter || storedNet)));
  const waterSpaceReason = waterTarget && state.emptyCells < waterSpaceNeeded
    ? `水系合成需要 ${waterSpaceNeeded} 个棋盘空位，当前有 ${state.emptyCells} 个` : '';
  if (waterTarget && !boardFilter && (storedFilter || storedNet)) {
    const tool = storedFilter || storedNet;
    const purpose = storedFilter ? '取出海水过滤器，用于生产水' : '取出打捞网，用于生产玻璃';
    add('takeWarehouse', tool.uid, { pieceUid: tool.uid }, purpose, 0,
      state.emptyCells <= waterSpace ? `${purpose}至少需要 ${waterSpace + 1} 个棋盘空位` : '', { forMerge: true });
    actions.at(-1).waterStep = true;
  }
  const producerNeeds = ids => pref.autoMerge ? paidQuotes
    .filter(quote => outputById.get(quote.produceid).length && ids.some(id => canProduceFor(quote, id)
      && !paidProducers.some(cell => canProduceFor(quoteById.get(cell.piece.id), id))))
    .map(quote => quote.produceid) : [];
  const orderProducers = producerNeeds(shortages), unlockProducers = producerNeeds(unlocks);
  const materialLimits = new Map(paidQuotes.flatMap(row => (row.group ?? '').split('|').filter(Boolean)
    .map((group, index) => [group, group === '水' || index > 0 ? 3 : 5])));
  const stockGroups = new Set();
  const stockTargets = new Map();
  const productionChoices = paidProducers.map(cell => {
    const quote = quoteById.get(cell.piece.id);
    if (waterTarget) {
      if (waterMaterial === waterTarget ? cell !== boardFilter : !outputById.get(quote.produceid).length || !canProduceFor(quote, SEA_FILTER)) return null;
      return { cell, quote, forUnlock: unlocks.includes(waterTarget.pieceId), forOrder: shortages.includes(waterTarget.pieceId),
        forProducer: waterMaterial.pieceGroup === GLASS };
    }
    const matches = ids => ids.some(id => canProduceFor(quote, id));
    const forUnlock = pref.autoMerge && matches(unlocks), forOrder = matches(shortages);
    if (forUnlock || forOrder && pref.submitOrders) return { cell, quote, forUnlock, forOrder };
    const unlockProducer = matches(unlockProducers), orderProducer = matches(orderProducers);
    if (unlockProducer || orderProducer && !forOrder) {
      return { cell, quote, forUnlock: unlockProducer, forOrder: orderProducer, forProducer: true };
    }
    return { cell, quote, forUnlock, forOrder };
  }).filter(choice => choice?.forUnlock || choice?.forOrder);
  const forStock = pref.workshopEnabled && pref.produceMaterials && pref.submitOrders && pref.autoMerge
    && productionOrders.length > 0 && !waterTarget && productionChoices.length === 0;
  if (forStock) {
    const stock = [...state.board, ...state.warehouse].map(row => pieceConfigs.get(row.id));
    for (const { piece } of paidProducers) {
      if (positive(quoteById.get(piece.id).count)) continue;
      const outputs = outputById.get(piece.id);
      const [main] = outputs;
      const group = pieceConfigs.get(main)?.pieceGroup, limit = materialLimits.get(group);
      if (!limit) continue;
      const chain = [...mergeChain(main)].filter(row => ['普通', '产品'].includes(row.type) && row.level <= limit);
      const target = chain.at(-1);
      if (chain.length < 2) continue;
      for (const id of outputs) {
        const outputGroup = pieceConfigs.get(id)?.pieceGroup;
        if (materialLimits.has(outputGroup)) stockGroups.add(outputGroup);
      }
      if (!stock.some(row => row?.pieceGroup === group && row.level >= target.level)) stockTargets.set(piece.id, target);
    }
  }
  const orderMaterialGroups = new Set();
  if (pref.autoOrganize) {
    // Protect entire chains, including inputs for producers that make order materials.
    const remaining = [...orderStock.demands.keys(), ...unlocks];
    const seen = new Set(remaining);
    for (const id of remaining) {
      const group = pieceConfigs.get(id)?.pieceGroup;
      if (group) orderMaterialGroups.add(group);
      for (const quote of paidQuotes) {
        if (!outputById.get(quote.produceid).length || !canProduceFor(quote, id) || seen.has(quote.produceid)) continue;
        remaining.push(quote.produceid);
        seen.add(quote.produceid);
      }
    }
  }
  const needsBoardSpace = pref.autoMerge && pref.autoOrganize && pref.produceMaterials
    && (unlocks.length > 0 || pref.submitOrders && productionOrders.length > 0)
    && state.emptyCells < WORKSHOP_EMPTY_CELL_TARGET;
  const cleanup = planHomelandCleanup(state, pieceConfigs, paidQuotes, materialLimits, stockGroups, orderStock,
    waterMaterial, waterSpaceNeeded, pref, orderMaterialGroups, needsBoardSpace);
  let spaceMerge;
  if (cleanup?.kind === 'mergeOrders') {
    const { from, to, nextId } = cleanup;
    const purpose = cleanup.forOrganize ? '自动整理' : cleanup.unlock ? '解锁半格' : cleanup.forWater ? '水系备料' : '整理棋盘';
    add('mergeOrders', digest([from.uid, to.uid, from.id, nextId]), { fromCellId: from.cellId, toCellId: to.cellId },
      `${pieceName(config, from.id)} ×2 → ${pieceName(config, nextId)}，${purpose}`, 0, '',
      { from: { uid: from.uid, cellId: from.cellId, id: from.id }, to: { uid: to.uid, cellId: to.cellId, state: to.state }, nextId,
        ...(cleanup.forOrganize ? { forOrganize: true } : {}) });
    actions.at(-1).unlock = cleanup.unlock;
    actions.at(-1).waterStep = cleanup.forWater || !!waterSpaceReason && !cleanup.unlock;
    if (cleanup.forSpace && !actions.at(-1).reason) {
      spaceMerge = actions.at(-1);
      spaceMerge.spaceStep = true;
    }
  } else if (cleanup?.kind === 'takeWarehouse') {
    const { piece } = cleanup;
    const purpose = cleanup.unlock ? '合成解锁半格' : '与棋盘上的同级材料合成';
    add('takeWarehouse', piece.uid, { pieceUid: piece.uid }, `取回${pieceName(config, piece.id)}，${purpose}`, 0, '',
      { forMerge: true, ...(cleanup.unlock ? { forUnlock: true } : { forSpace: true }) });
    actions.at(-1).unlock = cleanup.unlock;
  } else if (cleanup) {
    const { piece } = cleanup, target = digest([piece.uid, state.cells, state.warehouse]);
    add('warehouseBuffer', target, { cellId: piece.cellId }, `暂存${pieceName(config, piece.id)}到仓库，为棋盘腾位`, 0, '',
      { pieceUid: piece.uid, pieceId: piece.id, cellId: piece.cellId, warehouseCapacity: state.warehouseCapacity,
        ...(cleanup.forSpace ? { forSpace: true, forMerge: true } : {}) });
    actions.at(-1).waterStep = !!waterSpaceReason;
  }
  const beforeUids = state.cells.flatMap(cell => cell.piece ? [cell.piece.uid] : []);
  const boardSpaceReason = spaceMerge ? `整理棋盘以腾出 ${WORKSHOP_EMPTY_CELL_TARGET} 格，当前有 ${state.emptyCells} 格，等待${spaceMerge.detail}` : '';
  const occupied = state.cells.filter(cell => cell.state === 2 && cell.piece);
  const bottles = [];
  for (const cell of occupied) {
    const piece = pieceConfigs.get(cell.piece.id);
    const staminaBottle = piece?.pieceGroup === '体力' && !piece.nextId;
    if (piece?.type === '可使用' && piece.pieceGroup === '体力' && !orderStock.protectedUids.has(cell.piece.uid)) {
      bottles.push({ cell, piece });
    }
    const coinReward = piece?.pieceGroup === '金币' && (pref.coinRewardLevel > 0 ? piece.level >= pref.coinRewardLevel : !piece.nextId);
    if (piece?.type === '可使用' && (staminaBottle || coinReward))
      add('useReward', cell.piece.uid, { cellId: cell.cellId }, `使用${piece.name}，腾出棋盘空位`, 0,
        staminaBottle && state.stamina >= 200 ? '当前工坊体力已达到 200' : '',
        { pieceUid: cell.piece.uid, group: piece.pieceGroup, level: piece.level, staminaBefore: state.stamina, coinsBefore: state.coins });
  }
  // 每次只给出一瓶。正常可领取的道具、交单、合成和暂存都先于应急消耗。
  const blocked = state.emptyCells === 0 && state.warehouseCapacity !== null && state.warehouse.length === state.warehouseCapacity
    && (unlocks.length || pref.submitOrders && productionOrders.length) && !orders.some(order => order.ready)
    && !cleanup && !actions.some(a => ['mergeOrders', 'warehouseBuffer', 'useReward'].includes(a.kind) && !a.reason && automaticAction(a, pref));
  if (blocked && bottles.length && canUseBottleForSpace(pref)) {
    const { cell, piece } = bottles.sort((a, b) => b.piece.level - a.piece.level)[0];
    // 移除同一满级瓶因体力过高而被阻止的普通候选，避免重复的操作编号。
    const normal = actions.findIndex(a => a.kind === 'useReward' && a.expected.pieceUid === cell.piece.uid);
    if (normal >= 0) actions.splice(normal, 1);
    add('useReward', cell.piece.uid, { cellId: cell.cellId }, `棋盘仓库均已满，使用${piece.level}级体力瓶腾位`, 0, '',
      { pieceUid: cell.piece.uid, group: piece.pieceGroup, level: piece.level, staminaBefore: state.stamina, coinsBefore: state.coins,
        forSpace: true, boardState: digest([state.cells, state.warehouse, state.orders]) });
  }
  for (const cell of producers) {
    const quote = quoteById.get(cell.piece.id);
    if (quote?.cost !== 0) continue;
    add('openBox', digest([cell.piece, state.cells]), { cellId: cell.cellId }, `自动打开${pieceName(config, cell.piece.id)}`, 0,
      producerReason(cell, quote) || boardSpaceReason || (state.emptyCells <= waterSpaceNeeded && waterTarget ? '棋盘空位优先用于水系合成'
        : state.emptyCells ? '' : '棋盘没有空位，先整理棋盘后开箱'),
      { staminaBefore: state.stamina, beforeUids, producerCellId: cell.cellId,
        beforeWarehouseUids: state.warehouse.map(piece => piece.uid), producerId: cell.piece.id,
        pieceUid: cell.piece.uid, produceLeft: cell.piece.produceLeft });
  }
  const production = {
    needed: needsProduction,
    reason: !pref.workshopEnabled ? '工坊总开关未开启' :
      !needsProduction ? '当前订单和半格没有待生产的材料' : !pref.submitOrders && !(pref.autoMerge && unlocks.length) ? '自动提交订单未开启' :
      !pref.produceMaterials ? '缺料生产开关未开启' : state.emptyCells === 0 ? '棋盘没有空位' :
      producers.length === 0 ? '棋盘上没有可用生产器' : '',
    orders: productionOrders.map(order => order.slot),
    producers: producers.map(cell => {
      const quote = quoteById.get(cell.piece.id);
      const reason = producerReason(cell, quote);
      return { cellId: cell.cellId, name: pieceName(config, cell.piece.id), cost: natural(quote?.cost) ? quote.cost : null,
        available: !reason, reason };
    }),
  };
  if (needsProduction && state.emptyCells > 0) {
    const beforeWarehouseUids = state.warehouse.map(piece => piece.uid);
    for (const { cell, quote, forUnlock, forOrder, forProducer, stockTarget } of [
      ...productionChoices,
      ...(state.emptyCells >= WORKSHOP_EMPTY_CELL_TARGET ? paidProducers.filter(cell => stockTargets.has(cell.piece.id))
        .map(cell => ({ cell, quote: quoteById.get(cell.piece.id), stockTarget: stockTargets.get(cell.piece.id) })) : []),
    ]) {
      const target = digest([cell.cellId, state.stamina, beforeUids, state.emptyCells]);
      const detail = waterTarget ? (forProducer ? '打捞玻璃，合成海水过滤器' : `使用海水过滤器制水，合成${waterTarget.name}`)
        : stockTarget ? `用空位备料，合成${stockTarget.name}` : forProducer ? '生产所缺生产器的合成材料'
        : forUnlock ? '生产半格解锁材料' : '生产工坊材料';
      const reason = producerReason(cell, quote) || waterSpaceReason || boardSpaceReason;
      add('produceMaterials', target, { cellId: cell.cellId }, detail, 0, reason,
        { staminaBefore: state.stamina, staminaCost: quote.cost, beforeUids, producerCellId: cell.cellId,
          producerUid: cell.piece.uid, producerId: cell.piece.id, producerLeft: cell.piece.produceLeft, beforeWarehouseUids,
          forUnlock, forOrder, forProducer, forStock: !!stockTarget });
      actions.at(-1).waterStep = !!waterTarget;
    }
  }
  if (!production.reason) {
    const planned = actions.filter(action => action.kind === 'produceMaterials' && automaticAction(action, pref));
    if (boardSpaceReason) production.reason = boardSpaceReason;
    else if (!planned.length) {
      production.reason = waterTarget ? (storedFilter && !boardFilter ? '等待取出仓库里的海水过滤器' : '等待取出仓库里的打捞网')
        : waterDemand && !stockTargets.size ? '缺少海水过滤器或打捞网，目前没有其他可生产的材料'
        : forStock && stockTargets.size ? `备料需要至少 ${WORKSHOP_EMPTY_CELL_TARGET} 个棋盘空位` : '现有生产器无法产出所缺材料';
    } else if (planned.every(row => row.reason)) production.reason = planned[0].reason;
    else if (forStock) production.reason = '所缺材料暂时无法生产，工坊会利用空位先备料';
  }
  if (production.reason === '棋盘没有空位') {
    const capacity = state.warehouseCapacity;
    const storage = capacity ? `仓库 ${state.warehouse.length}/${capacity}` : '仓库容量未同步';
    const relief = actions.find(a => ['useReward', 'mergeOrders', 'warehouseBuffer', 'submitOrders'].includes(a.kind) && !a.reason && automaticAction(a, pref));
    const reason = waterSpaceReason || `棋盘没有空位，${storage}`;
    production.reason = relief ? `${reason}，等待${relief.detail}` : `${reason}，暂无可安全合成或暂存的物品`;
  }
  // 剩余一至两格时给缺料生产和后续合成留位。
  if (state.emptyCells > 0 && state.emptyCells <= 2 && actions.some(action => action.kind === 'produceMaterials' && !action.reason && automaticAction(action, pref))) {
    for (const action of actions) if (['takeChest', 'openBox'].includes(action.kind)) action.reason ||= '剩余空位优先用于工坊生产';
  }
  if (waterTarget && state.emptyCells <= waterSpaceNeeded) {
    for (const action of actions) {
      if (['takeChest', 'takeWarehouse'].includes(action.kind) && !action.waterStep && !action.recipeStep && !action.forMerge) {
        action.reason ||= '棋盘空位优先用于水系合成';
      }
    }
  }
  if (next) add('upgrade', next.level, {}, `家园 ${state.level} → ${next.level} 级`, 0,
    state.level === 0 ? '请先在游戏完成家园开启引导' : conditions.filter(row => !row.met).map(row => `${row.label} ${row.have}/${row.need}`).join('；'));
  const floors = table(config, 'HomelandFloorCfg').map(row => {
    if (!positive(row.floor) || !positive(row.unlockLevel)) throw Error('楼层配置无效');
    if (row.floor === state.floor + 1) add('unlockFloors', row.floor, { floor: row.floor }, `开放第 ${row.floor} 层`, 0,
      state.level < row.unlockLevel ? `需要家园 ${row.unlockLevel} 级` : '');
    const tasks = list(row.taskIds, '楼层打扫配置').map(id => {
      const cfg = table(config, 'HomelandCleanTaskCfg').find(task => task.id === id);
      if (!cfg || !Array.isArray(cfg.cost) || cfg.cost[0] !== COIN || !positive(cfg.cost[1])) throw Error('打扫费用配置无效');
      const done = state.task.includes(id);
      if (!done) add('clean', id, { taskId: id }, `打扫第 ${row.floor} 层 · 任务 ${id}`, cfg.cost[1], row.floor > state.floor ? '楼层尚未解锁' : '');
      return { id, done, cost: cfg.cost[1], rewards: assets(config, cfg.rewards) };
    });
    return { floor: row.floor, unlockLevel: row.unlockLevel, unlocked: row.floor <= state.floor, tasks };
  });
  const tech = table(config, 'HomelandTechCfg').find(row => row.level === state.techLevel + 1);
  if (tech) {
    if (!Array.isArray(tech.unlockCost) || tech.unlockCost[0] !== COIN || !positive(tech.unlockCost[1])) throw Error('科技费用配置无效');
    add('tech', tech.level, {}, `科技 ${tech.level} · ${tech.name}（${tech.camp || tech.career || '全部英雄'}）`, tech.unlockCost[1],
      state.level < tech.homelandLevel ? `需要家园 ${tech.homelandLevel} 级` : '');
  }
  const furniture = table(config, 'HomelandFurnitureCfg');
  const stockOf = id => {
    const stock = state.items.filter(item => item.itemId === id);
    if (!stock.length) return 0;
    return stock.length === 1 && natural(toNumber(stock[0].num)) ? toNumber(stock[0].num) : null;
  };
  if (pref.buyFurniture) {
    const collect = pref.furniturePriceOrder === 'collectionFirst';
    const suits = new Map((config.tables.HomelandHouseSuitCfg?.data ?? []).filter(row => positive(row.id)).map(row => [row.id, row.name]));
    const offers = table(config, 'HomelandShopCfg').flatMap(row => {
      const matches = state.furnitureShop.filter(product => product.id === row.id);
      const [product] = matches;
      const piece = furniture.find(cfg => cfg.furnitureId === row.furnitureId);
      const price = toNumber(product?.price?.num);
      const owned = stockOf(row.furnitureId);
      if (matches.length !== 1 || !piece || owned === null || !positive(price) || row.price?.[0] !== COIN || row.price[1] !== price
        || product.price?.id !== COIN || product.price.type !== 0 || product.discount > 100 || product.discount > 0 && product.discount < 100
        || product.asset?.id !== row.furnitureId || product.asset.type !== 0 || toNumber(product.asset.num) !== 1
        || state.level < Math.max(row.unlockLevel, product.homelandLv) || product.vipLevel !== 0 || product.dan !== 0
        || !natural(product.buyTimes) || !positive(product.limitBuyTimes) || product.buyTimes >= product.limitBuyTimes) return [];
      if (owned > 0 || product.buyTimes > 0 || state.ornas.some(orna => orna.ornaId === piece.id)) return [];
      if (collect && !suits.has(piece.suitId)) return [];
      return [{ row, product, piece, price, owned }];
    });
    offers.sort((a, b) => (collect ? a.piece.suitId - b.piece.suitId : 0)
      || (pref.furniturePriceOrder === 'highFirst' ? b.price - a.price : a.price - b.price) || a.row.id - b.row.id);
    for (const { row, product, piece, price, owned } of offers) {
      const prefix = collect ? `${suits.get(piece.suitId)} · ` : '';
      add('buyFurniture', row.id, { id: row.id, num: 1 }, `${prefix}购买${piece.name}`, price, '',
        { bought: product.buyTimes, assetId: row.furnitureId, owned, spentBefore: state.spent, buyLimit: product.limitBuyTimes, orderMode: pref.furniturePriceOrder });
      // 每次只规划一件，确认库存和预算后重新排序，不跨套装抢购更廉价的单品。
      if (collect) break;
    }
  }
  if (pref.autoDecorate && state.placed < Math.floor((current?.capacity ?? 0) / 100)) {
    const completeFloors = floors.filter(floor => floor.unlocked && floor.tasks.every(task => task.done));
    const byId = new Map(furniture.map(row => [row.id, row]));
    for (const floor of completeFloors) {
      const placed = state.ornas.filter(row => row.floor === floor.floor);
      if (placed.some(row => !byId.has(row.ornaId))) continue;
      for (const type of ['地面', '墙面']) {
        if (placed.some(row => byId.get(row.ornaId)?.type === type)) continue;
        const piece = furniture.find(row => row.type === type && stockOf(row.furnitureId) > state.ornas.filter(orna => orna.ornaId === row.id).length);
        if (!piece) continue;
        const target = digest([floor.floor, piece.id, state.ornas]);
        add('autoDecorate', target, { ornaId: piece.id, floor: floor.floor, pos: 0, fromFloor: 0 },
          `在家园第 ${floor.floor} 层铺设${piece.name}`, 0, '',
          { floor: floor.floor, ornaId: piece.id, indices: placed.map(row => row.index) });
      }
    }
  }
  return { actions, available: true, reason: '', level: state.level, name: current?.name ?? '尚未开启', floor: state.floor,
    techLevel: state.techLevel, coins: state.coins, spent: state.spent, stamina: state.stamina, placed: state.placed,
    capacity: Math.floor((current?.capacity ?? 0) / 100), nextLevel: next?.level ?? null, conditions,
    warehouse: { used: state.warehouse.length, capacity: state.warehouseCapacity },
    tech: tech ? { level: tech.level, name: tech.name, requirement: tech.homelandLevel, cost: tech.unlockCost[1], attribute: `${tech.attr?.[0]} +${tech.attr?.[1]}` } : null,
    floors, orders, freeStaminaClaimed, production,
    board: { cells: state.cells.map(cell => ({ cellId: cell.cellId, state: cell.state,
      piece: cell.piece ? { uid: cell.piece.uid, id: cell.piece.id, name: pieceName(config, cell.piece.id),
        producer: producers.some(row => row.cellId === cell.cellId) } : null })), empty: state.emptyCells,
      available: state.cells.filter(cell => cell.state === 2).length },
    freeBoxClaimed: freeProducts.length > 0 && freeProducts.every(row => row.limit > 0 && row.bought >= row.limit),
    chestCount: state.chestCount,
    pending: pending.map(([, row]) => {
      const expected = row.details?.expected;
      if (expected?.kind !== 'produceMaterials') return row.details?.label ?? '家园操作';
      const source = state.cells.find(cell => cell.cellId === expected.producerCellId);
      const producer = expected.producerId ?? source?.piece?.id;
      return `${producer ? pieceName(config, producer) : '生产器'}（格子 ${expected.producerCellId}）生产材料，消耗 ${expected.staminaCost} 点体力，等待核对产物`;
    }),
    budget: { used, limit: pref.dailyCoinLimit, keep: pref.keepCoins }, checkedAt: new Date().toISOString(),
  };
}

function homelandOrderStock(state, orders) {
  const available = new Map(), protectedUids = new Set();
  // Half-locked pieces cannot be submitted until a merge unlocks their cell.
  // Reserve deliverable order stock, allowing incomplete subrecipes to advance.
  for (const cell of state.cells) if (cell.piece && cell.state === 2) {
    const rows = available.get(cell.piece.id) ?? [];
    rows.push(cell.piece);
    available.set(cell.piece.id, rows);
  }
  for (const piece of state.warehouse) {
    const rows = available.get(piece.id) ?? [];
    rows.push(piece);
    available.set(piece.id, rows);
  }
  const demands = new Map();
  for (const order of orders) {
    if (order.expiresAt && order.expiresAt <= state.now) continue;
    for (const requirement of order.requirements) demands.set(requirement.id, (demands.get(requirement.id) ?? 0) + requirement.num);
  }
  for (const id of demands.keys()) {
    const demand = demands.get(id) ?? 0, stock = available.get(id) ?? [];
    const reserved = Math.min(demand, stock.length);
    for (const piece of stock.slice(0, reserved)) protectedUids.add(piece.uid);
  }
  return { available, demands, protectedUids };
}

function productionSpace(target, board, byId, protectedUids) {
  // A binary merge chain peaks at one piece of every lower level plus the next drop.
  let occupied = 0, units = 0;
  for (const piece of board) {
    const cfg = byId.get(piece.id);
    if (cfg?.pieceGroup === target.pieceGroup && cfg.level < target.level && !protectedUids.has(piece.uid)) {
      occupied++;
      units += 2 ** (cfg.level - 1);
    }
  }
  if (units >= 2 ** (target.level - 1)) return 1;
  return Math.max(1, target.level - occupied);
}

function planHomelandCleanup(state, byId, quotes, materialLimits, stockGroups, orderStock, waterMaterial, waterSpaceNeeded, pref, orderMaterialGroups, needsBoardSpace) {
  const producerGroups = new Set(quotes.map(row => byId.get(row.produceid)?.pieceGroup));
  const hasSeaFilter = [...state.board, ...state.warehouse].some(piece => piece.id === SEA_FILTER && positive(piece.produceLeft));
  const { available, demands, protectedUids } = orderStock;
  const needsWaterSpace = waterMaterial && state.emptyCells < waterSpaceNeeded;
  const needSpace = pref.autoMerge && pref.autoOrganize && pref.produceMaterials && pref.submitOrders && demands.size > 0;
  const pairs = [];
  for (const cell of state.cells) {
    if (!cell.piece || cell.state !== 2) continue;
    const recipe = byId.get(cell.piece.id);
    const next = byId.get(recipe?.nextId);
    const mergeable = ['普通', '产品', '生产器'].includes(recipe?.type)
      || (recipe?.type === '可使用' && ['体力', '金币'].includes(recipe.pieceGroup));
    if (!mergeable || !next || next.pieceGroup !== recipe.pieceGroup || next.level !== recipe.level + 1
      || (next.pieceId === SEA_FILTER && hasSeaFilter)
      || protectedUids.has(cell.piece.uid)) continue;
    const target = state.cells.filter(other => other.piece && (other.state === 2 || pref.autoMerge && other.state === 1)
      && other.cellId !== cell.cellId && other.piece.id === cell.piece.id && !protectedUids.has(other.piece.uid))
      .sort((a, b) => a.state - b.state || a.cellId - b.cellId)[0];
    if (!target) continue;
    const unlock = target.state === 1;
    const forProducer = producerGroups.has(recipe.pieceGroup);
    const forWater = recipe.pieceGroup === waterMaterial?.pieceGroup && next.level <= waterMaterial.level;
    const limit = materialLimits.get(recipe.pieceGroup);
    const advancedDemand = [...demands].some(([id, amount]) => (available.get(id)?.length ?? 0) < amount
      && byId.get(id)?.pieceGroup === recipe.pieceGroup && byId.get(id).level >= next.level)
      || state.cells.some(other => other.state === 1 && byId.get(other.piece?.id)?.pieceGroup === recipe.pieceGroup
        && byId.get(other.piece.id).level >= next.level);
    const forOrganize = pref.autoOrganize && target.state === 2 && !orderMaterialGroups.has(recipe.pieceGroup)
      && !forWater && !needsWaterSpace && !advancedDemand;
    // 空位紧张时，允许合并未预留的富余材料，腾位后再继续生产。
    const surplus = needsBoardSpace && ['普通', '产品'].includes(recipe.type)
      && ['普通', '产品'].includes(next.type) && !forProducer;
    if (pref.autoOrganize && orderMaterialGroups.has(recipe.pieceGroup) && !unlock && !forWater && !advancedDemand
      && !needsWaterSpace && !surplus) continue;
    if (!forOrganize && !unlock && !forProducer && !forWater && !needsWaterSpace && limit && !advancedDemand && !surplus
      && (next.level > limit || (state.emptyCells >= 8 && recipe.level < limit - 1 && !stockGroups.has(recipe.pieceGroup)))) continue;
    pairs.push({ kind: 'mergeOrders', from: { ...cell.piece, cellId: cell.cellId }, to: { ...target.piece, cellId: target.cellId, state: target.state }, nextId: recipe.nextId,
      level: recipe.level, unlock, forProducer, forWater, forOrganize, forSpace: surplus });
  }
  pairs.sort((a, b) => Number(b.unlock) - Number(a.unlock) || Number(a.forOrganize) - Number(b.forOrganize)
    || Number(b.forWater) - Number(a.forWater) || Number(b.forProducer) - Number(a.forProducer)
    || a.level - b.level || a.from.cellId - b.from.cellId);
  const selected = pairs.find(pair => pref.autoMerge || pair.forOrganize);
  if (selected?.unlock) return selected;
  // 有空位时优先取回能够直接解锁的棋子，不拿订单预留成品，也不从半锁格向外拖动。
  const canRetrieve = piece => {
    const row = byId.get(piece.id), next = byId.get(row?.nextId);
    return next && next.pieceGroup === row.pieceGroup && next.level === row.level + 1 && !(next.pieceId === SEA_FILTER && hasSeaFilter)
      && !protectedUids.has(piece.uid) && ['普通', '产品'].includes(row.type);
  };
  if (pref.autoMerge && pref.autoOrganize && state.emptyCells > 0) {
    const match = state.warehouse.find(piece => canRetrieve(piece) && state.cells.some(c => c.state === 1 && c.piece?.id === piece.id));
    if (match) return { kind: 'takeWarehouse', piece: match, unlock: true };
  }
  if (selected) return selected;
  // 完整订单尚不可合成时，仍可逐对取回同级原料。只取能立即合并的一份，避免来回搬运。
  if (needSpace && state.emptyCells > 0 && !waterMaterial) {
    const match = state.warehouse.find(piece => {
      const row = byId.get(piece.id), next = byId.get(row?.nextId);
      if (!canRetrieve(piece)) return false;
      return state.board.some(p => p.id === piece.id && !protectedUids.has(p.uid))
        && [...demands].some(([id, count]) => byId.get(id)?.pieceGroup === row.pieceGroup && byId.get(id).level >= next.level
          && (available.get(id)?.length ?? 0) < count);
    });
    if (match) return { kind: 'takeWarehouse', piece: match };
  }
  if (state.warehouseCapacity && state.warehouse.length < state.warehouseCapacity) {
    if (needSpace && !state.emptyCells && state.stamina >= 200) {
      // 高体力时保留鱼桶等生产器及待合成材料，先挪走暂时用不上的体力箱和瓶子。
      const spare = state.cells.filter(cell => cell.state === 2 && cell.piece && !protectedUids.has(cell.piece.uid));
      const idle = spare.find(c => c.piece.id === '体力箱1') ?? spare.find(c => byId.get(c.piece.id)?.pieceGroup === '体力');
      if (idle) return { kind: 'warehouseBuffer', piece: { ...idle.piece, cellId: idle.cellId }, forSpace: true };
    }
    const highest = state.cells.filter(cell => cell.state === 2 && cell.piece && !protectedUids.has(cell.piece.uid))
      .filter(cell => {
        const piece = byId.get(cell.piece.id);
        return piece && ['普通', '产品'].includes(piece.type) && !(waterMaterial && [WATER, GLASS].includes(piece.pieceGroup))
          && (!piece.nextId || needsWaterSpace
          || state.emptyCells === 0 && (materialLimits.get(piece.pieceGroup) === piece.level
            || needSpace && !orderMaterialGroups.has(piece.pieceGroup)));
      }).sort((a, b) => (byId.get(b.piece.id).level ?? 0) - (byId.get(a.piece.id).level ?? 0))[0];
    if (highest) {
      const cfg = byId.get(highest.piece.id);
      const forSpace = !!cfg.nextId && !needsWaterSpace && materialLimits.get(cfg.pieceGroup) !== cfg.level;
      return { kind: 'warehouseBuffer', piece: { ...highest.piece, cellId: highest.cellId }, forSpace };
    }
  }
  return null;
}
const publicView = (view, options) => ({ ...view, actions: view.actions
  .filter(action => !options.automaticPreview || automaticAction(action, settingsOf(options)))
  .map(({ body, expected, key, waterStep, spaceStep, ...action }) => ({ ...action, rubyCost: expected.rubyCost ?? 0 })) });
export async function readHomeland(client, config, options) {
  check(options);
  const reason = available(client, config, options.player);
  if (reason) return { available: false, reason };
  const state = await snapshot(client, config, options);
  return publicView(plan(config, state, { ...options, clientProtocol: client.protocol }), options);
}

// All callers use the account write queue. A durable key is acquired before any mutation.
export function executeHomeland(client, config, options) {
  return executePlannedHomeland(client, config, options);
}

async function executePlannedHomeland(client, config, options, selected) {
  const { id, token, ledger } = options;
  if (!ledger || !options.guard) throw Error('家园消费保护尚未就绪');
  check(options);
  const reason = available(client, config, options.player);
  if (reason) return { status: 'rejected', message: reason };
  const epoch = client.connectionEpoch, scope = scopeOf(options.player);
  const active = () => (!options.enabled || options.enabled()) && client.connected !== false
    && epoch === client.connectionEpoch && scopeOf(options.player) === scope;
  let action = selected;
  if (!action) {
    const state = await snapshot(client, config, { ...options, enabled: active });
    reconcile(client, options, state, config);
    action = plan(config, state, { ...options, clientProtocol: client.protocol }).actions.find(row => row.id === id);
  }
  if (!action || action.token !== token || action.reason) return { status: 'rejected', message: action?.reason || '家园状态已变化，请刷新后重试' };
  const permitted = () => active()
    && (options.automatic ? homelandEnabled(options.getSettings()) && automaticAction(action, settingsOf(options))
      : !(action.expected.rubyCost || action.kind === 'useReward' && action.expected.forSpace) || automaticAction(action, settingsOf(options)));
  const [request, response] = requests[action.kind];
  const step = { kind: 'homeland', request, body: action.body, label: action.detail,
    costs: action.coinCost ? [{ id: COIN, num: action.coinCost }]
      : action.expected.rubyCost ? [{ id: 'RUBY', num: action.expected.rubyCost }] : [],
    verifyGrowth: async connection => businessConfirmed(action.expected, await snapshot(connection, config,
      { ...options, enabled: () => connection.connected !== false && scopeOf(options.player) === scope }), config) };
  let hold, ticket, attempted = false, writeRejected = false;
  try {
    if (!permitted()) return { status: 'cancelled', message: '家园操作已关闭或目标已达到' };
    const reservation = { uniqueKey: action.key, details: { expected: action.expected, label: action.detail } };
    ticket = await options.guard.before(step, { reservation: action.expected.rubyCost ? reservation : undefined });
    const final = await snapshot(client, config, { ...options, enabled: active });
    const fresh = plan(config, final, { ...options, clientProtocol: client.protocol,
      heldKey: action.expected.rubyCost ? action.key : undefined }).actions.find(row => row.id === id);
    if (!fresh || fresh.token !== token || fresh.reason) throw Object.assign(Error(fresh?.reason || '发送前家园状态已变化'), { notSent: true });
    hold = action.expected.rubyCost ? ticket : ledger.reserve(action.coinCost ? { homelandCoins: action.coinCost } : {},
      { homelandCoins: settingsOf(options).dailyCoinLimit }, {}, reservation);
    const beforeSend = () => {
      const latest = settingsOf(options);
      const current = options.getSettings?.() ?? options.settings;
      if (!permitted() || cardReason(action.kind, latest) || (action.expected.day !== undefined && dayOf(clock(client)) !== action.expected.day)
        || (action.expected.rubyCost && (!current?.resources?.allowDiamonds || final.diamonds === null
          || final.diamonds - (ledger.pendingCounters().diamonds ?? 0) < current.resources.diamondThreshold
          || ledger.snapshot().counters.diamonds > current.resources.diamondDailyLimit
          || (ledger.keyRecord ? ledger.keyRecord(action.key) : ledger.keyRecords()[action.key])?.id !== hold?.id))
        || (action.kind === 'produceMaterials' && final.stamina - action.expected.staminaCost < latest.keepStamina)
        || (action.coinCost && (final.coins - action.coinCost < latest.keepCoins
          || ledger.snapshot().counters.homelandCoins > latest.dailyCoinLimit))) throw Object.assign(Error('开关、预算、日期或连接已变化'), { notSent: true });
      if (['submitOrders', 'mergeOrders', 'takeWarehouse', 'warehouseBuffer'].includes(action.kind) && action.orderSlot !== null) {
        const order = final.orders.find(row => row.slot === action.orderSlot);
        if (!order || (count(order.expireTs ?? 0, '订单到期时间') > 0 && count(order.expireTs, '订单到期时间') <= clock(client))) throw Object.assign(Error('订单已到期'), { notSent: true });
      }
    };
    try {
      attempted = true;
      if (response) {
        const reply = await client.request(request, action.body, response, 15000, beforeSend);
        const expected = action.expected, piece = reply?.newPiece?.piece;
        const uid = toNumber(piece?.uid), pieceId = piece?.pieceCfgId;
        const produced = reply?.produceCell?.cellId === expected.producerCellId && positive(uid)
          && typeof pieceId === 'string' && pieceId && !expected.beforeUids?.includes(uid) && !expected.beforeWarehouseUids?.includes(uid);
        const source = reply?.produceCell?.piece;
        if (action.kind === 'paidStamina' && reply?.buyStaminaTimes === expected.bought + 1
          || action.kind === 'warehouseBuffer' && toNumber(reply?.pieceUid) === expected.pieceUid
            && (!reply.cell || reply.cell.cellId === expected.cellId && !reply.cell.piece)
          || action.kind === 'openBox' && produced && (!source || toNumber(source.uid) === expected.pieceUid
            && toNumber(source.produceLeft) < expected.produceLeft)) {
          expected.acknowledged = true;
          if (action.kind === 'paidStamina') ledger.updateKeyDetails(action.key, reservation.details);
        }
        if (action.kind === 'produceMaterials' && produced) {
          const quote = table(config, 'DualCombineProduceCfg').find(row => row.produceid === expected.producerId);
          const outputs = quote ? producerOutputs(config, quote) : [];
          if (!outputs.length || outputs.includes(pieceId)) {
            expected.receipt = { uid, id: pieceId };
            ledger.updateKeyDetails(action.key, { expected, label: action.detail });
          }
        }
      }
      else await client.sendWatch(request, action.body, { beforeSend });
    } catch (error) {
      writeRejected = error.notSent === true || !!(error.prompt && error.request === request);
      if (writeRejected) throw error;
      // Missing acknowledgements are resolved only by business evidence below.
    }
    const after = action.expected.acknowledged && ['openBox', 'warehouseBuffer'].includes(action.kind) ? null
      : await snapshot(client, config, { ...options, enabled: active });
    if (after && !fullyConfirmed(action.expected, after, config)) throw Error('等待游戏回读确认进度与库存');
    ledger.confirm(hold);
    let message = action.detail + '，已确认';
    if (action.kind === 'produceMaterials') {
      const piece = confirmedProduction(action.expected, after, config);
      if (piece) {
        const name = pieceName(config, piece.id);
        const produced = action.expected.forStock ? '已备料' : '已生产材料';
        message = `家园工坊${produced}（${name}），消耗 ${action.expected.staminaCost} 点体力，当前体力 ${after.stamina}，保留体力 ${settingsOf(options).keepStamina}`;
      }
    }
    const result = { status: 'confirmed', ok: true, message, label: message };
    try { await options.guard.after(step, ticket, result); } catch { /* A failed observer cannot undo confirmed business and inventory evidence. */ }
    return result;
  } catch (error) {
    const notSent = !attempted || (writeRejected && error.notSent === true);
    if ((notSent || writeRejected) && hold && hold !== ticket) ledger.cancel(hold);
    await options.guard.cancel(step, ticket, { notSent, error: writeRejected ? error : { message: error.message } });
    return { status: notSent ? 'cancelled' : writeRejected ? 'rejected' : 'pending',
      message: action.detail + '：' + (notSent || writeRejected ? error.message : '脚本将自动核对结果。' + error.message) };
  }
}

const schedules = new WeakMap();
export const homelandNextCheck = client => schedules.get(client)?.next ?? 0;
export async function runHomeland(client, config, options) {
  const settings = options.getSettings(), pref = settingsOf(options), now = clock(client);
  if (!homelandEnabled(settings) || !options.enabled()) return [];
  const basketPriority = settings.schedule?.holidayHarvest === true && isActivityTaskAvailable('holidayHarvest', client);
  const signature = digest([pref, basketPriority, dayOf(now)]), previous = schedules.get(client);
  if (previous?.signature === signature && previous.next > now) return [];
  // 持续挂机用小批次让出账号队列，其他入口仍保留单次二十步的上限。
  const batchSize = options.continuous ? 4 : 20;
  let completed = 0, needsRecovery = false;
  const result = [], report = entry => { result.push(entry); options.report?.({ ...entry, label: entry.message,
    taskKey: entry.taskKey ?? 'homeland.enabled' }); };
  try {
    for (let i = 0; i < batchSize && options.enabled() && homelandEnabled(options.getSettings()); i++) {
      const reason = available(client, config, options.player);
      if (reason) { report({ skipped: true, message: reason }); break; }
      const state = await snapshot(client, config, options);
      reconcile(client, options, state, config);
      const view = plan(config, state, { ...options, clientProtocol: client.protocol });
      needsRecovery = view.pending.length > 0;
      const current = settingsOf(options);
      if (i === 0) {
        for (const [key, kind] of [['autoMerge', 'mergeOrders'], ['submitOrders', 'submitOrders']]) {
          const message = cardReason(kind, current);
          if (current.workshopEnabled && current[key] && message) report({ skipped: true, taskKey: 'homeland.' + key, message });
        }
        if (current.buyFurniture && current.furniturePriceOrder === 'collectionFirst' && !config.tables.HomelandHouseSuitCfg?.data?.length) {
          report({ skipped: true, taskKey: 'homeland.buyFurniture', message: '缺少家具套装配置，请更新游戏资源，已暂停补齐收集' });
        }
      }
      const configuredKinds = ['freeStamina', 'freeBox', 'submitOrders', 'produceMaterials', 'upgrade', 'unlockFloors', 'clean', 'tech', 'buyFurniture', 'autoDecorate']
        .filter(kind => current[kind] === true);
      const observeConfigured = () => {
        for (const kind of configuredKinds) {
          let rows = view.actions.filter(action => action.kind === kind);
          if (kind === 'mergeOrders') rows = rows.filter(action => action.forMerge);
          if (kind === 'produceMaterials') {
            const detail = view.production.reason || (rows.length ? '已读取订单缺料、空位、生产器和体力条件' : '当前没有待生产材料');
            report({ skipped: true, taskKey: 'homeland.' + kind, message: detail });
            continue;
          }
          if (kind === 'submitOrders') {
            const details = view.orders.map(order => {
              const action = rows.find(row => row.orderSlot === order.slot);
              return action?.reason ? `订单 ${order.slot + 1}：${action.reason}` :
                order.ready ? `订单 ${order.slot + 1}：物品齐备，可提交` :
                  `订单 ${order.slot + 1}：缺料，棋盘 ${order.requirements.map(item => `${item.name} ${item.board}/${item.num}`).join('、')}`;
            });
            report({ skipped: true, taskKey: 'homeland.' + kind, message: details.join('；') || '当前没有工坊订单' });
            continue;
          }
          if (kind === 'mergeOrders') {
            const details = view.orders.map(order => order.synthesis?.reason
              ? `订单 ${order.slot + 1}：${order.synthesis.reason}`
              : order.synthesis?.steps ? `订单 ${order.slot + 1}：备料 ${order.synthesis.steps} 步` : null).filter(Boolean);
            report({ skipped: true, taskKey: 'homeland.' + kind, message: details.join('；') || '当前订单无需自动合成' });
            continue;
          }
          const detail = rows.map(row => row.reason ? `${row.detail}：${row.reason}` : row.detail);
          report({ skipped: true, taskKey: 'homeland.' + kind,
            message: detail.join('；') || `已检查${HOMELAND_ACTIONS[kind]}，当前没有待处理项目` });
        }
      };
      const growth = [...new Set([...current.coinPriority, ...HOMELAND_DEFAULTS.coinPriority])];
      const priority = ['freeStamina', 'freeBox', 'submitOrders', 'unlock', 'orderRecipe', 'boardSpace', 'waterStep', 'mergeOrders', 'useReward', 'warehouseBuffer', 'takeWarehouse', 'openBox', 'takeChest',
        ...growth.slice(0, 1), 'unlockFloors', 'clean', ...growth.slice(1), 'autoDecorate', 'produceMaterials', 'organize', 'stock', 'paidStaminaBox', 'paidStamina'];
      const candidates = view.actions.filter(action => automaticAction(action, current));
      const prioritizeWater = candidates.some(action => action.waterStep && !action.reason);
      const priorityOf = action => priority.indexOf(action.unlock || action.expected.to?.state === 1 ? 'unlock'
        : prioritizeWater && (action.recipeStep || action.forMerge && action.orderSlot !== null)
        ? 'orderRecipe' : action.spaceStep ? 'boardSpace' : action.waterStep ? 'waterStep' : action.expected.forOrganize ? 'organize'
          : current.autoOrganize && action.expected.forStock ? 'stock' : action.kind);
      const action = candidates.filter(action => !action.reason).sort((a, b) => priorityOf(a) - priorityOf(b)
        || Number(b.recipeStep || b.forMerge) - Number(a.recipeStep || a.forMerge)
        || Number(b.unlock || b.expected.forUnlock || false) - Number(a.unlock || a.expected.forUnlock || false))[0];
      if (!action) {
        const waiting = candidates.map(row => row.reason);
        waiting.push(...view.orders.map(row => row.synthesis?.reason));
        observeConfigured();
        report({ skipped: true, status: view.pending.length ? 'pending' : 'waiting', message: view.pending.length
          ? `脚本将自动核对：${view.pending.join('、')}` : [...new Set(waiting.filter(Boolean))].join('；') || '所选家园任务已完成，等待下一次检查' });
        break;
      }
      const outcome = await executePlannedHomeland(client, config, { ...options, id: action.id, token: action.token, automatic: true,
        guard: createActionGuard(client, options.getSettings, options.ledger, { player: options.player, config, enabled: options.enabled }) }, action);
      report({ ...outcome, taskKey: 'homeland.' + (action.expected.forOrganize ? 'autoOrganize' : action.kind) });
      if (outcome.status === 'pending') { needsRecovery = true; continue; }
      if (outcome.status !== 'confirmed') break;
      completed++;
      if (completed === batchSize) observeConfigured();
    }
  } finally { schedules.set(client, { signature, next: clock(client) + Math.min(pref.checkEverySeconds,
    needsRecovery ? recoveryInterval : completed === batchSize ? 5 : Infinity) }); }
  return result;
}
