import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageLedger, defaultSettings } from '../src/automation-settings.mjs';
import { exactAutomationId as idOf, automationWireId } from '../src/automation-policy.mjs';
import { runLoop } from '../src/loop.mjs';
import { runHoliday, holidayView } from '../src/holiday.mjs';
import { foodPlan } from '../src/holiday-feast.mjs';
import { applyBingoUpdate } from '../src/holiday-bingo.mjs';
import { loadProtocol } from '../src/proto.mjs';
import { BUNDLED_PROTOCOL } from '../src/protocol-source.mjs';
import { loadConfig } from '../src/config.mjs';

const protocol = loadProtocol(BUNDLED_PROTOCOL);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-feast-'));
const item = name => '活动26双旦_' + name;
const array = n => Array.from({ length: n }, (_, i) => i + 1);
const tables = {
  ModuleOpenCfg: [{ moduleId: '联盟', playerLevel: 1 }],
  YuanDanFoodCfg: ['面粉 鲍鱼 玉米 橄榄油','红酒 橙子 肉桂 糖','鱼 青柠 迷迭香 橄榄油','姜 糖 蓝莓 面粉'].map((s, i) =>
    ({ id: i + 1, name: '菜' + i, ingredients: s.split(' ').map(n => [item(n), 1]) })),
  YuanDanFoodScoreRewardCfg: [{ id: 1, score: 200 }],
  YuanDanActivityTaskCfg: [1, 3].flatMap(season => array(2).flatMap(day => array(9).map(taskSerial =>
    ({ season, day, taskSerial, taskId: season * 10000 + day * 100 + taskSerial, taskTarget: 2 })))),
  YuanDanTaskLinkCfg: array(2).flatMap(day => ['123','456','789','147','258','369','159','357'].map((s, i) =>
    ({ day, linkId: i + 1, taskSeq: [...s].map(Number), rewards: [['RUBY', i + 1]] }))),
  YuanDanTaskRewardCfg: array(2).map(day => ({ day, season: 3, rewards: [['GOLD', day]] })),
};
const config = process.argv.includes('--local-pack') ? loadConfig() : { tables: Object.fromEntries(Object.entries(tables).map(([k, data]) => [k, { data }])) };
const cfg = key => config.tables[key].data;
const recipes = cfg('YuanDanFoodCfg');
const materials = [...new Set(recipes.flatMap(r => r.ingredients.map(([key]) => key)))];
const detail = { score: 0, claimedId: 0, todayFood: [1], makeTimes: 0, normalScore: 100, recommendScore: 150, dailyAskLimit: 3, dailyAid: 0 };
const start = Date.parse('2026-12-30T00:00:00+08:00') / 1000, end = start + 2 * 86400;
const originalNow = Date.now;
let now = start + 1, fixtureId = 0;
Date.now = () => now * 1000;
const ally = '9007199254740993';
function fixture() {
  const settings = defaultSettings(), player = { playerId: 53, worldId: 3000001, guildId: 99, level: 100 };
  const food = { subActivityType: 21, openTime: start, closeTime: end };
  const bingo = { subActivityType: 18, openTime: start, closeTime: end, bingoTaskDetail: { taskSeason: 3, task: [], dayRecord: [] } };
  const row = { activityId: automationWireId('9007199254740995'), type: '双旦活动', startTime: start - 7 * 86400, endTime: end + 86400, subActivity: [food, bingo] };
  const ledger = createUsageLedger('feast', { file: path.join(dir, `usage${++fixtureId}.json`) });
  const writes = [], reports = [], stock = new Map(), mine = [], asks = [], data = structuredClone(detail);
  const client = Object.assign(new EventEmitter().setMaxListeners(32), { connected: true, festivals: [row], protocol,
    async request(name, body, response, timeout, beforeSend) {
      if (beforeSend) { this.hook?.(); beforeSend(); writes.push({ name, body }); }
      protocol[name].encode(body).finish();
      if (name.includes('GuildAid')) assert.equal(body.type, 1);
      if (body.activityId) assert.equal(idOf(body.activityId), idOf(row.activityId));
      switch (name) {
        case 'AllItemRequest': return { items: [...stock].map(([itemId, num]) => ({ itemId, num })) };
        case 'QueryFoodDetailRequest': return { detail: structuredClone(data) };
        case 'DualCombineInfoRequest': return {};
        case 'MakeFoodRequest': {
          if (this.timeout) throw Error('请求超时');
          const d = recipes.find(r => r.id === body.foodId);
          for (const [id] of d.ingredients) { assert(stock.get(id) >= body.count); stock.set(id, stock.get(id) - body.count); }
          const gained = (data.todayFood.includes(d.id) ? data.recommendScore : data.normalScore) * body.count;
          data.score += gained; data.makeTimes += body.count;
          return { activityId: row.activityId, gained, score: data.score };
        }
        case 'ClaimFoodRewardRequest': data.claimedId++; break;
        case 'GuildInfoRequest': return { guild: { guildId: 99 } };
        case 'GuildMemberRequest': return { total: 2, titleList: [{ guildTitle: 2, members: [{ playerId: automationWireId(ally), nickname: '同盟' }] }] };
        case 'GuildAidListRequest': return { askItems: [...asks] };
        case 'MyGuildAidRequest': return { aids: [...mine] };
        case 'GuildAidAskRequest': mine.push({ reqId: 55, reqItemId: body.reqItemId, endTime: end }); break;
        case 'GotMyGuildAidRequest': stock.set(mine.shift().reqItemId, 1); break;
        case 'GuildAidHelpRequest': {
          const [r] = asks.splice(asks.findIndex(r => idOf(r.reqId) === idOf(body.reqId[0])), 1);
          stock.set(r.reqItemId, stock.get(r.reqItemId) - 1); break;
        }
        case 'ClaimBingoTaskFinishRequest':
        case 'ClaimBingoTaskLineRequest': {
          const rewards = body.lineId ? cfg('YuanDanTaskLinkCfg').find(l => l.day === body.day && l.linkId === body.lineId).rewards
            : cfg('YuanDanTaskRewardCfg').find(r => r.day === body.day && r.season === 3).rewards;
          if (!this.silent) this.emit('message', { name: 'GotRewardResponse', body: { reward: { asset: rewards.map(([id, num]) => ({ id, num })) } } });
          break;
        }
        default: throw Error('意外操作 ' + name);
      }
      return { sent: 1 };
    },
    async sendWatch(name, body, { beforeSend }) { return this.request(name, body, null, null, beforeSend); },
  });
  const run = (taskKey = 'holidayFood') => runHoliday(client, config, { taskKey, player, ledger, getSettings: () => settings,
    enabled: () => settings.schedule[taskKey], report: entry => reports.push(entry) });
  const fill = (id, n) => recipes.find(d => d.id === id).ingredients.forEach(([key]) => stock.set(key, n));
  return { client, food, bingo, row, ledger, settings, run, writes, reports, data, stock, fill, mine, asks, player };
}
try {
  // 用小库存穷举对照实际四菜的共享材料优化器，避免“先做推荐”损失更高总分。
  let seed = 49;
  const random = n => (seed = (seed * 16807) % 2147483647) % n;
  for (let trial = 0; trial < 300; trial++) {
    const stock = new Map(materials.map(key => [key, random(5)]));
    const input = { ...detail, todayFood: [random(4) + 1, random(4) + 1], recommendScore: random(240) + 100 };
    const options = { strategy: ['all', 'today', 'final'][random(3)], reserve: random(2) }, last = !!random(2);
    function brute(i) {
      if (i === 4) return 0;
      const d = recipes[i], rec = input.todayFood.includes(d.id);
      const max = rec || options.strategy === 'all' || options.strategy === 'final' && last
        ? Math.max(0, Math.min(...d.ingredients.map(([id]) => stock.get(id) - options.reserve))) : 0;
      let best = 0;
      for (let n = 0; n <= max; n++) {
        for (const [id] of d.ingredients) stock.set(id, stock.get(id) - n);
        best = Math.max(best, n * (rec ? input.recommendScore : input.normalScore) + brute(i + 1));
        for (const [id] of d.ingredients) stock.set(id, stock.get(id) + n);
      }
      return best;
    }
    assert.equal(foodPlan(config, input, stock, options, last).score, brute(0));
  }
  const loop = fixture(); loop.fill(1, 2);
  loop.settings.schedule.holidayFood = loop.settings.schedule.holidayFoodReward = true;
  await runLoop(loop.client, protocol, { config, player: loop.player, usageLedger: loop.ledger, allowMutate: true, rounds: 1,
    getSettings: () => loop.settings, isEnabled: key => ['holidayFood', 'holidayFoodReward'].includes(key) });
  assert.deepEqual(loop.writes.map(w => w.name), ['MakeFoodRequest', 'ClaimFoodRewardRequest']);
  const f = fixture(); f.fill(1, 1); f.fill(3, 1); f.fill(4, 1);
  await f.run(); assert.equal(f.writes.length, 0);
  f.settings.schedule.holidayFood = true; f.settings.feast.strategy = 'all';
  await f.run(); assert.equal(f.data.score, 200); assert.deepEqual(f.writes.map(w => w.body.foodId), [3, 4]);
  f.settings.schedule.holidayFood = false; f.settings.schedule.holidayFoodReward = true;
  await f.run('holidayFoodReward'); assert.equal(f.data.claimedId, 1);
  const g = fixture(); g.fill(2, 3); g.settings.schedule.holidayFood = true; g.settings.feast.reserve = 1;
  await g.run(); assert(!g.writes.length); now = end - 3600;
  g.settings.feast.strategy = 'today'; await g.run(); assert(!g.writes.length);
  g.settings.feast.strategy = 'final'; g.client.hook = () => { g.settings.feast.reserve = 2; };
  await g.run(); assert(!g.writes.length); g.client.hook = null; await g.run();
  assert.equal(g.writes[0].body.count, 1); assert.equal(g.stock.get(item('糖')), 2);
  now = end; g.fill(1, 10); await g.run(); assert.equal(g.writes.length, 1);
  now = start + 100;
  const h = fixture(); h.fill(1, 1); h.settings.schedule.holidayFood = true; h.client.timeout = true;
  await h.run(); await h.run(); assert.equal(h.writes.length, 1);
  const a = fixture(); a.fill(1, 1); a.stock.delete(item('鲍鱼')); a.settings.schedule.holidayFood = true;
  a.settings.feast.ask = true; await a.run(); await a.run(); assert.equal(a.mine[0].reqItemId, item('鲍鱼')); assert.equal(a.writes.length, 1);
  a.mine[0].helper = { playerId: 888 }; await a.run(); assert.equal(a.data.score, 150);
  assert.deepEqual(a.writes.slice(1, 3).map(w => w.name), ['GotMyGuildAidRequest', 'MakeFoodRequest']);
  const j = fixture(); j.settings.schedule.holidayFood = true;
  Object.assign(j.settings.feast, { strategy: 'today', gift: true, surplus: true, reserve: 1 });
  j.fill(2, 2); j.stock.set(item('姜'), 3);
  for (const [index, target, key] of [[1, '53', '姜'], [2, '63', '姜'], [3, ally, '糖'], [4, ally, '姜'], [5, ally, '未知']]) {
    j.asks.push({ reqId: automationWireId(String(9007199254740992n + BigInt(index))), asker: { playerId: automationWireId(target) }, reqItemId: item(key), endTime: end });
  }
  now = end - 10801; await j.run(); j.settings.feast.memberIds = [ally]; await j.run(); assert.equal(j.writes.length, 0);
  now++; await j.run(); assert.equal(j.writes.length, 1); assert.equal(idOf(j.writes[0].body.reqId[0]), '9007199254740996');
  assert.equal(j.stock.get(item('糖')), 2); assert.equal(j.stock.get(item('姜')), 2);
  now = start + 100;
  const b = fixture(); b.settings.schedule.holidayBingo = true;
  const task = cfg('YuanDanActivityTaskCfg').filter(t => t.season === 3 && t.day <= 2).map(t => ({ taskId: t.taskId, progress: t.taskTarget }));
  applyBingoUpdate(b.client, { activityId: 1, task }); assert(!b.bingo.bingoTaskDetail.task.length);
  applyBingoUpdate(b.client, { activityId: b.row.activityId, task: task.slice(0, 2) });
  applyBingoUpdate(b.client, { activityId: b.row.activityId, task: task.slice(2) });
  b.bingo.bingoTaskDetail.dayRecord.push({ day: 1, claimedLine: [1], claimedFull: false });
  const view = await holidayView(b.client, config, b.row, b.player, async () => b.stock, b.ledger);
  assert.match(view.tasks.holidayBingo.text, /可领 8 项/); assert(!b.writes.length);
  await b.run('holidayBingo'); await b.run('holidayBingo'); assert.equal(b.writes.length, 8);
  assert(b.reports.filter(r => r.ok).length === 8); assert.equal(b.writes.at(-1).name, 'ClaimBingoTaskFinishRequest');
  now += 86400; b.client.silent = true; await b.run('holidayBingo'); await b.run('holidayBingo');
  assert.equal(b.writes.length, 17); assert.equal(b.ledger.pendingKeyRecords('bingo:').length, 9);
  b.bingo.bingoTaskDetail.dayRecord.push({ day: 2, claimedLine: array(8), claimedFull: true });
  await b.run('holidayBingo'); assert.equal(b.ledger.pendingKeyRecords('bingo:').length, 0);
  assert.equal(b.client.listenerCount('message'), 0);
  console.log('通过：双旦 300 组穷举对照、做菜策略与保留量、互助与长 ID、最后一天的赠送时间、跨期保护、连线补领和防重');
} finally {
  Date.now = originalNow;
  fs.rmSync(dir, { recursive: true, force: true });
}
