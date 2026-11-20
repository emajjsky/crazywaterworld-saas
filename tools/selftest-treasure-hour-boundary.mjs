// 巨轮整点刷新对齐的隔离回归：虚构数据与受控时钟，不操作真实游戏。
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createUsageLedger } from '../src/automation-settings.mjs';
import { runLoop } from '../src/loop.mjs';
import { treasureCycleFixture, treasureCycleSettings } from './fixtures/treasure-cycle.mjs';

const parent = path.join(os.tmpdir(), 'cw-treasure-hour-test-runs');
fs.mkdirSync(parent, { recursive: true });
const directory = fs.mkdtempSync(path.join(parent, 'run-'));
let sequence = 0;
const ledger = () => createUsageLedger('虚构巨轮账号', { file: path.join(directory, 'ledger-' + (++sequence) + '.json') });
const results = [];
const check = async (name, work) => { try { await work(); results.push({ name, passed: true }); console.log('通过：' + name); } catch (error) { results.push({ name, passed: false, error: error.stack }); console.error('失败：' + name + '\n' + error.stack); } };
const BOUNDARY = Date.parse('2026-11-03T16:00:00Z');

try {
  await check('主轮跨过整点时在检查点立即检查巨轮，不等轮末', async () => {
    const originalNow = Date.now; let now = BOUNDARY - 30000; Date.now = () => now;
    try {
      const f = treasureCycleFixture(), s = treasureCycleSettings(), usage = ledger(), listAt = [];
      f.beforeRead = name => { if (name === 'TreasureLootListRequest') listAt.push(now); now += 20000; };
      await runLoop(f.client, f.protocol, { config: f.config, player: f.player, rounds: 1, everyMs: 60000, allowMutate: true,
        getSettings: () => s, usageLedger: usage, isEnabled: () => false, stop: new AbortController().signal,
        sleep: async ms => { now += ms; } });
      assert.ok(listAt[0] < BOUNDARY, '轮初应先按原间隔检查一次');
      assert.ok(listAt.length >= 3 && listAt[1] < listAt.at(-1), '整点落在主轮中段时应在检查点插入独立于轮末的检查，实际检查时刻：' + listAt.join(','));
    } finally { Date.now = originalNow; }
  });

  await check('轮间等待对齐到服务器整点唤醒，而非固定间隔相位', async () => {
    const originalNow = Date.now; let now = BOUNDARY - 10000; Date.now = () => now;
    try {
      const f = treasureCycleFixture(), s = treasureCycleSettings(), usage = ledger(), controller = new AbortController(), sleeps = [], listAt = [];
      f.beforeRead = name => { if (name === 'TreasureLootListRequest') { listAt.push(now); if (now >= BOUNDARY) controller.abort(); } };
      await runLoop(f.client, f.protocol, { config: f.config, player: f.player, rounds: 0, everyMs: 600000, allowMutate: true,
        getSettings: () => s, usageLedger: usage, isEnabled: () => false, stop: controller.signal,
        sleep: async ms => { sleeps.push(ms); now += ms; if (sleeps.length > 4) throw new Error('未对齐整点唤醒'); } });
      assert.equal(sleeps[0], 10000, '首次轮间等待应正好睡到整点，实际：' + sleeps.join(','));
      assert.equal(listAt.at(-1), BOUNDARY, '整点唤醒后应立即检查巨轮');
    } finally { Date.now = originalNow; }
  });
} finally {
  const report = { at: new Date().toISOString(), kind: '巨轮整点对齐：受控时钟的隔离回归，未操作真实游戏', total: results.length, passed: results.filter(row => row.passed).length, results };
  const file = path.join(parent, 'result-' + Date.now() + '.json'); fs.writeFileSync(file, JSON.stringify(report, null, 2));
  const resolved = fs.realpathSync(directory);
  if (path.dirname(resolved) !== fs.realpathSync(parent) || !path.basename(resolved).startsWith('run-')) throw new Error('临时测试目录越界，未清理');
  fs.rmSync(resolved, { recursive: true });
  console.log(`巨轮整点对齐专项：${report.passed}/${report.total} 组通过`); console.log(file);
  if (report.total !== report.passed) process.exitCode = 1;
}