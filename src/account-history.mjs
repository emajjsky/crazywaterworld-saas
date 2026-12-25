import fs from 'node:fs';
import path from 'node:path';
import { historyCutoff } from './history-retention.mjs';
import { pruneActivityCatalog } from './activity-catalog.mjs';
import { pruneMerchantHistory } from './merchant-journal.mjs';
import { createSettingsHistory } from './settings-history.mjs';
import { pruneProtocolDiagnostics } from './protocol-diagnostics.mjs';
import { pruneTraceFiles } from './trace-log.mjs';
import { withFileLock } from './json-store.mjs';

export function pruneAccountHistory(directory, { now = Date.now(), includeTrace = true, onError = () => {} } = {}) {
  const cutoff = historyCutoff(now);
  const run = (label, prune) => {
    try { prune(); } catch (error) { onError(label, error); }
  };
  run('工厂核对报告', () => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^factory-report-.+\.json$/.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const modified = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      if (modified < cutoff) withFileLock(file, () => {
        if (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs < cutoff) fs.rmSync(file, { force: true });
      });
    }
  });
  run('配置历史', () => createSettingsHistory(directory).prune(now));
  run('活动目录', () => pruneActivityCatalog(directory, now));
  run('海商王历史', () => pruneMerchantHistory(path.join(directory, 'automation-usage.json'), now));
  run('协议诊断快照', () => pruneProtocolDiagnostics(path.join(directory, 'protocol-errors'), now));
  if (includeTrace) run('协议日志', () => pruneTraceFiles(path.join(directory, 'protocol.log'), now));
}
