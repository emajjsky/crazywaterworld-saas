import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { defaultSettings, hasExtraWork, migrateSettingsVersion } from '../src/automation-settings.mjs';
import { runLoop } from '../src/loop.mjs';
import { runRiverAuto, loadRiverAuto } from '../src/river-auto.mjs';
import { riverLive } from '../src/river-live.mjs';
import { riverOpening, riverMidgame, riverTestConfig, riverRound60 } from './fixtures/river-screens.mjs';

const directory = mkdtempSync(join(tmpdir(), 'river-auto-'));
const oldDirectory = process.env.CW_DATA_DIR;
process.env.CW_DATA_DIR = directory;
const config = structuredClone(riverTestConfig);
config.tables.SnowBallParamCfg.data[0].tenfoldCostScore = 4000;
let sequence = 0;
const create = (snapshot = riverOpening()[0]) => {
  const settings = defaultSettings(), owner = 'test-' + ++sequence;
  settings.river.enabled = true;
  const client = new EventEmitter();
  client.setMaxListeners(30);
  const time = Math.floor(Date.now() / 1000);
  const detail = { bestScore: 0, totalScore: 0, todayScore: 0, session: snapshot && { multiplier: 1, snapshot } };
  const calls = [], writes = [];
  Object.assign(client, { connected: true, riverWindow: { period: 1, startTime: time - 5, endTime: time + 3600 },
    stamina: 20, items: [], async request(name, body, response, timeout, beforeSend) {
      calls.push(name);
      if (name === 'AllResourceRequest') return { list: [{ res: 7, amount: client.stamina }] };
      if (name === 'SnowballDetailRequest') return detail;
      if (name === 'AllItemRequest') return { items: client.items };
      client.before?.();
      beforeSend();
      writes.push([name, body]);
      return client.write(name, body);
    }, write: () => ({ snapshot: detail.session?.snapshot }) });
  const run = () => runRiverAuto(client, config, { owner, enabled: () => true, getSettings: () => settings });
  return { client, settings, detail, owner, calls, writes, run };
};
const originalNow = Date.now;
try {
  const old = defaultSettings();
  delete old.river;
  old.activityAutomation.river = true;
  assert.deepEqual(migrateSettingsVersion(old, 86).river, defaultSettings().river);
  const off = create();
  off.settings.river.enabled = false;
  off.settings.activityAutomation.river = true;
  await off.run();
  off.settings.river.enabled = true;
  assert(hasExtraWork(off.settings));
  off.client.riverWindow.endTime -= 3601;
  await off.run();
  assert.deepEqual(off.calls, []);
  for (const change of [g => { g.settings.river.enabled = false; }, g => { g.client.connected = false; },
    g => { g.settings.river.reserve = 50; }, g => { g.client.riverWindow.period++; }]) {
    const g = create();
    g.client.before = () => change(g);
    await assert.rejects(g.run, /变化/);
    assert.equal(g.writes.length, 0);
    assert.equal(loadRiverAuto(g.owner), null);
  }
  const ten = create(null);
  Object.assign(ten.settings.river, { multiplier: 10, reserve: 11 });
  ten.detail.bestScore = 4000;
  await ten.run();
  assert.equal(ten.writes.length, 0);
  ten.client.stamina++;
  ten.client.write = (_, { multiplier }) => ({ session: ten.detail.session = { multiplier, snapshot: riverOpening()[0] } });
  await ten.run();
  assert.deepEqual(ten.writes, [['SnowballStartRequest', { multiplier: 10 }]]);
  ten.settings.river.multiplier = 1;
  await ten.run();
  assert.equal(ten.writes.length, 1);
  const last = create(riverOpening()[2]);
  last.client.riverWindow.endTime = Math.floor(Date.now() / 1000) + 3;
  await last.run();
  assert.equal(last.writes[0][1].toIndex, 1, '结束前最后一步优先拿击杀分，不再追求新伙伴');
  const stale = create();
  stale.client.write = () => { throw Error('timeout'); };
  await assert.rejects(stale.run, /timeout/);
  stale.client.stamina++;
  assert.match((await stale.run()).reason, /核对/);
  assert.equal(stale.writes.length, 1);
  stale.detail.session.snapshot = riverOpening()[1];
  stale.client.write = () => ({ snapshot: riverOpening()[2], scoreGain: 41 });
  await stale.run();
  assert.deepEqual(stale.writes[1][1], riverOpening()[1].operation);
  // 第45回合实战：冻结后攻击得40分，敌方不前进；饮料可因恢复和领奖反而增加。
  const frozen45 = {
    round: 45, score: 1978, frozen: true, itemUse: [{ itemId: '打雪仗冰冻符', usedCount: 1 }],
    partner: [2, 8, 1, 6].map(index => [2, 8].includes(index)
      ? { index, name: '女伙伴', level: 1 } : { index, name: '男伙伴', level: 3 }),
    rest: [{ index: 1, name: '女伙伴', level: 1 }],
    battlefield: [[18,6,9], [2], [3,9,9], [21,6,7], [5,9,9], [24], [8], [10,8,8], [29,5,8]]
      .map(([index,hp=0,maxHp=0]) => ({ index, hp, maxHp, name: hp ? '小怪' : '男信物' })),
  };
  const thawed45 = structuredClone(frozen45);
  thawed45.frozen = false;
  thawed45.score = 2018;
  thawed45.partner.find(p => p.index === 1).index = 4;
  for (const c of thawed45.battlefield) c.hp -= ({ 3: 1, 18: 1, 21: 4, 29: 4 })[c.index] ?? 0;
  for (const timeout of [false, true]) {
    const r = create(frozen45);
    r.client.stamina = 12;
    r.client.write = () => {
      if (timeout) throw Error('timeout');
      return { snapshot: thawed45, scoreGain: 40, failed: false };
    };
    if (timeout) await assert.rejects(r.run, /timeout/); else await r.run();
    assert.deepEqual(r.writes, [['SnowballOpRequest', { fromZone: 2, fromIndex: 1, toIndex: 4 }]]);
    r.client.stamina = 15;
    for (const stale of [frozen45, { ...frozen45, score: 2018 }, { ...thawed45, score: 1978 }, { ...thawed45, score: 2020 }]) {
      r.detail.session.snapshot = stale;
      assert.match((await r.run()).reason, /核对/);
    }
    assert.equal(r.writes.length, 1);
    r.detail.session.snapshot = thawed45;
    r.client.write = () => ({ snapshot: { ...thawed45, round: 46, score: 2066 }, scoreGain: 48 });
    assert((await r.run()).ok);
    assert.equal(r.writes.length, 2);
    assert.equal(r.writes[1][0], 'SnowballOpRequest');
    assert.notDeepEqual(r.writes[0], r.writes[1]);
    const saved = loadRiverAuto(r.owner);
    assert.equal(saved.iceRound, 45);
    assert.equal(saved.frames[0].readback.score, 2018);
    if (!timeout) assert(saved.frames[0].verified);
    assert.match((await r.run()).reason, /核对/);
    assert.equal(r.writes.length, 2, '解冻后第二个普通动作仍需等待新回合');
  }
  // 第60回合冰冻后的实测相邻战场：大怪少了3血，只能由第3、4列同时命中解释。
  // 旧版本发送过的动作可能不同于新版推荐，按旧动作回读，不重发也不丢失占列。
  const frame = { ...riverRound60(), frozen: true };
  const after = structuredClone(frame);
  after.frozen = false; after.score += 40;
  after.partner.push({ ...after.rest.shift(), index: 2 });
  for (const c of after.battlefield) c.hp -= ({ 25: 10, 16: 1, 8: 2, 2: 3, 4: 1 })[c.index] ?? 0;
  for (const legacy of [true, false]) {
    const learned = create(frame);
    learned.client.write = () => { throw Error('timeout'); };
    await assert.rejects(learned.run, /timeout/);
    const saved = loadRiverAuto(learned.owner);
    if (legacy) {
      saved.frames[0].operation = { fromZone: 1, fromIndex: 0, toIndex: 2 };
      const file = createHash('sha256').update(learned.owner).digest('hex') + '-auto.json';
      writeFileSync(join(directory, 'river-replays', file), JSON.stringify(saved));
      learned.detail.session.snapshot = after;
    } else {
      // 换位后，大怪两侧各有攻击力2的秦璃，不能从掉血量区分方向。
      assert.deepEqual(saved.frames[0].operation, { fromZone: 2, fromIndex: 0, toIndex: 6 });
      const result = structuredClone(frame);
      result.frozen = false; result.score += 40;
      result.partner[0].index = 6;
      for (const c of result.battlefield) c.hp -= ({ 25: 8, 16: 3, 11: 2, 8: 2, 2: 2, 4: 1 })[c.index] ?? 0;
      learned.detail.session.snapshot = result;
    }
    learned.client.write = () => ({ snapshot: null });
    await learned.run();
    const remembered = loadRiverAuto(learned.owner).frames;
    assert.equal(remembered.length, 2);
    assert.deepEqual(remembered[1].options.spans, legacy ? { 2: 1 } : {});
  }
  const danger = { ...riverOpening()[1], battlefield: [{ index: 29, name: '小怪', hp: 50, maxHp: 50 }] };
  const once = create({ ...danger, frozen: true, itemUse: frozen45.itemUse });
  Object.assign(once.settings.river, { allowItems: true, ice: true });
  once.client.items = [{ itemId: '打雪仗冰冻符', num: 9 }];
  const thawed = { ...danger, score: danger.score + 40, itemUse: frozen45.itemUse };
  once.client.write = () => ({ snapshot: thawed, scoreGain: 40 });
  await once.run();
  once.detail.session.snapshot = thawed;
  await once.run();
  assert.deepEqual(once.writes.map(w => w[0]), ['SnowballOpRequest', 'SnowballOpRequest'], '同回合不重复冰冻');
  const g = create(danger);
  const legacy = defaultSettings();
  Object.assign(legacy.river, { enabled: true, allowItems: true, ice: true, stopBeforeLoss: true });
  const migrated = migrateSettingsVersion(legacy, 87);
  assert.deepEqual(migrated.river, { ...defaultSettings().river, enabled: true, allowItems: true, ice: true });
  Object.assign(g.settings.river, { stopBeforeLoss: true, ice: true, fire: true, allowItems: false });
  g.client.write = () => ({ failed: true, scoreGain: 40 });
  await g.run();
  assert(!g.calls.includes('AllItemRequest'));
  g.detail.session = null;
  g.client.stamina = 0;
  await g.run();
  assert.equal(g.writes.length, 1);
  g.client.stamina = 1;
  g.client.write = () => ({ session: { multiplier: 1, snapshot: riverOpening()[0] } });
  await g.run();
  assert.deepEqual(g.writes.map(w => w[0]), ['SnowballOpRequest', 'SnowballStartRequest']);
  for (const [kind, itemId, column] of [['ice', '打雪仗冰冻符', 0], ['fire', '打雪仗火焰符', 4]]) {
    const t = create(danger);
    Object.assign(t.settings.river, { allowItems: true, [kind]: true });
    t.client.items = [{ itemId, num: 1 }];
    await t.run();
    await t.run();
    assert.deepEqual(t.writes, [['SnowballUseItemRequest', { itemName: itemId, column }]]);
    t.client.items = [];
    t.detail.session.snapshot = { ...danger, itemUse: [{ itemId, usedCount: 1 }], frozen: kind === 'ice' };
    t.client.stamina = 0;
    await t.run();
    const state = riverLive({ client: t.client, log: [], loop: { running: true } }, 'river:1:' + t.client.riverWindow.startTime);
    assert.equal(state.stock[kind], 0, '用符后从真实库存更新数量');
    assert.equal(state.stamina, 0);
  }
  const denied = create(danger);
  Object.assign(denied.settings.river, { allowItems: true, fire: true });
  denied.client.items = [{ itemId: '打雪仗火焰符', num: 1 }];
  denied.client.write = () => { throw Object.assign(Error('拒绝'), { prompt: {} }); };
  await assert.rejects(denied.run, /拒绝/);
  denied.client.write = () => ({ failed: true, scoreGain: 40 });
  await denied.run();
  assert.deepEqual(denied.writes.map(w => w[0]), ['SnowballUseItemRequest', 'SnowballOpRequest']);
  for (const frames of [riverOpening(), riverMidgame()]) {
    const r = create(frames[0]);
    for (const [i, frame] of frames.slice(0, -1).entries()) {
      const next = frames[i + 1];
      r.client.write = () => ({ snapshot: r.detail.session.snapshot = next, scoreGain: next.score - frame.score });
      await r.run();
      // 第12回合同时考虑大怪向左跨列；新走法在两种顺序下仍能拿到5分，和旧换位的站位不同。
      const expected = frame.round === 12 ? { fromZone: 2, fromIndex: 0, toIndex: 5 } : frame.operation;
      assert.deepEqual(r.writes.at(-1), ['SnowballOpRequest', expected], '回放第 ' + frame.round + ' 回合');
    }
    assert(loadRiverAuto(r.owner).frames.every(frame => frame.scoreMatched));
  }
  // 真实挂机入口：不打开网页、不启用任何领奖任务。模拟时间，让调度器跨过五步与饮料恢复点。
  const loop = create(null), stop = new AbortController();
  const frames = riverOpening();
  loop.client.stamina = 6;
  let clock = Date.now(), queued = false, sleeps = 0, restored = false;
  Date.now = () => clock;
  loop.client.write = name => {
    assert(queued);
    if (name === 'SnowballStartRequest') return { session: loop.detail.session = { multiplier: 1, snapshot: frames[0] } };
    assert.equal(name, 'SnowballOpRequest');
    const round = loop.detail.session.snapshot.round;
    const next = frames[round] ?? { ...frames.at(-1), round: round + 1, score: 204 + 40 * (round - 5) };
    loop.client.stamina--;
    return { snapshot: loop.detail.session.snapshot = next, scoreGain: 40 };
  };
  await runLoop(loop.client, {}, { config, player: { level: 40, worldId: 1, playerId: 9991 }, riverOwner: loop.owner,
    rounds: 0, allowMutate: true, stop: stop.signal, everyMs: 120000, getSettings: () => loop.settings, isEnabled: () => false,
    schedule: async work => { assert(!queued); queued = true; try { return await work(); } finally { queued = false; } },
    sleep: async ms => {
      assert(!queued && ++sleeps < 20);
      if (loop.client.stamina === 0 && ms >= 50000) { restored = true; loop.client.stamina++; }
      clock += ms;
    }, onStep(entry) {
      if (entry.taskKey !== 'river.enabled') return;
      if (entry.error) throw Error(entry.error);
      if (loop.writes.length === 8) stop.abort();
    } });
  assert(restored);
  assert.equal(loop.writes.length, 8);
  assert.equal(loadRiverAuto(loop.owner).frames.length, 7);
  console.log('走江后台测试通过：旧配置、暂停与换期、倍率与保留量、掉线核对、道具、失败重开、10 步回放及无人值守调度。');
} finally {
  Date.now = originalNow;
  if (oldDirectory === undefined) delete process.env.CW_DATA_DIR; else process.env.CW_DATA_DIR = oldDirectory;
  rmSync(directory, { recursive: true, force: true });
}
