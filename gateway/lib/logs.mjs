import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { beijingDay, addDays } from './quota.mjs';

const RETENTION_DAYS = 7;
const MAX_DETAIL_CHARS = 2000;

export function createLogStore(platformDir) {
  const logsDir = path.join(platformDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  function fileFor(day) {
    return path.join(logsDir, `${day}.jsonl`);
  }

  function append(uid, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    const day = beijingDay();
    const lines = entries.map((entry) => {
      const record = {
        uid,
        t: entry.t ?? Date.now(),
        level: entry.level ?? 'info',
        category: entry.category ?? '',
        module: entry.module ?? '',
        account: entry.account ?? '',
        accountName: entry.accountName ?? '',
        message: String(entry.message ?? '').slice(0, MAX_DETAIL_CHARS),
        phase: entry.phase ?? '',
        result: entry.result ?? '',
        operationId: entry.operationId ?? '',
      };
      if (entry.detail !== undefined) {
        record.detail = JSON.stringify(entry.detail).slice(0, MAX_DETAIL_CHARS);
      }
      return JSON.stringify(record);
    });
    fs.appendFileSync(fileFor(day), `${lines.join('\n')}\n`);
    return lines.length;
  }

  function readDay(day) {
    try {
      return fs.readFileSync(fileFor(day), 'utf8').split('\n').filter(Boolean).map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function query({ uid, account, level, category, keyword, from, to, limit = 200, wanted } = {}) {
    const today = beijingDay();
    const start = from && from >= addDays(today, -(RETENTION_DAYS - 1)) ? from : addDays(today, -(RETENTION_DAYS - 1));
    const end = to && to <= today ? to : today;
    const results = [];
    const newestFirst = (a, b) => b.t - a.t;
    limit = Math.max(1, Math.min(Math.trunc(limit) || 200, 1000));
    for (let day = start; day <= end; day = addDays(day, 1)) {
      if (wanted?.() === false) return [];
      const input = fs.createReadStream(fileFor(day), { encoding: 'utf8' });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        let scanned = 0;
        for await (const line of lines) {
          if (++scanned % 2048 === 0) {
            if (wanted?.() === false) return [];
            await yieldToRequests();
          }
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          if (!record || uid && record.uid !== uid || account && record.account !== account
            || level && record.level !== level || category && record.category !== category
            || keyword && !String(record.message ?? '').includes(keyword)) continue;
          results.push(record);
          if (results.length >= limit * 2) {
            results.sort(newestFirst);
            results.length = limit;
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally {
        lines.close();
        input.destroy();
      }
    }
    results.sort(newestFirst);
    return results.slice(0, limit);
  }

  function cleanup(now = Date.now()) {
    const cutoff = addDays(beijingDay(now), -(RETENTION_DAYS - 1));
    let removed = 0;
    for (const name of fs.readdirSync(logsDir)) {
      const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (match && match[1] < cutoff) {
        fs.rmSync(path.join(logsDir, name), { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  function removeUser(uid) {
    for (const name of fs.readdirSync(logsDir)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(logsDir, name);
      const kept = readDay(name.replace('.jsonl', '')).filter((r) => r.uid !== uid);
      if (kept.length === 0) {
        fs.rmSync(file, { force: true });
      } else {
        fs.writeFileSync(file, `${kept.map((r) => JSON.stringify(r)).join('\n')}\n`);
      }
    }
  }

  return { append, query, cleanup, removeUser, logsDir };
}
