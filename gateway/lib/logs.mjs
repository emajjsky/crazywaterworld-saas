import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { beijingDay } from './quota.mjs';
import { historyCutoff } from '../../src/history-retention.mjs';

const RECENT_ROWS = 1000;
const ROLLOVER_ROWS = RECENT_ROWS + 250;
const MAX_DETAIL_CHARS = 2000;
const legacyName = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const newestFirst = (a, b) => b.t - a.t;
const cutoffDay = now => beijingDay(historyCutoff(now));

function recordDay(time, receivedDay) {
  // 老版本日志和无有效时间戳的上报沿用接收日。
  if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1) || time >= 8e15) return receivedDay;
  const day = beijingDay(time);
  return day < receivedDay ? day : receivedDay;
}
const encodeLines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const bucketId = (uid, account) => createHash('sha256').update(JSON.stringify([uid, account])).digest('hex');

async function readLines(file, consume) {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row && typeof row.uid === 'string' && Number.isFinite(row.t)) consume(row);
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

function keepRecent(rows) {
  return rows.sort(newestFirst).slice(0, RECENT_ROWS);
}

export function createLogStore(platformDir) {
  const logsDir = path.join(platformDir, 'logs');
  const recentDir = path.join(logsDir, 'recent');
  fs.mkdirSync(logsDir, { recursive: true });
  const buckets = new Map();
  const byUser = new Map();
  const fileFor = id => path.join(recentDir, `${id}.jsonl`);

  function bucketFor(uid, account) {
    let accounts = byUser.get(uid);
    if (!accounts) byUser.set(uid, accounts = new Map());
    let bucket = accounts.get(account);
    if (!bucket) {
      const id = bucketId(uid, account);
      bucket = { id, uid, account, rows: [], lines: 0 };
      accounts.set(account, bucket);
      buckets.set(id, bucket);
    }
    return bucket;
  }

  async function initialize() {
    const names = await fs.promises.readdir(logsDir);
    const legacy = names.filter(name => legacyName.test(name)).sort();
    const cutoff = cutoffDay();
    if (!names.includes('recent')) {
      // Publish every migrated account together. A restart before rename can
      // repeat the import from the source files without duplicating entries.
      for (const name of legacy) {
        const day = name.slice(0, 10);
        if (day < cutoff) continue;
        await readLines(path.join(logsDir, name), row => {
          const recordedDay = recordDay(row.t, day);
          if (recordedDay < cutoff) return;
          const bucket = bucketFor(row.uid, row.account ?? '');
          bucket.rows.push({ ...row, day: recordedDay });
          if (bucket.rows.length === ROLLOVER_ROWS) bucket.rows = keepRecent(bucket.rows);
        });
      }
      const staging = await fs.promises.mkdtemp(path.join(logsDir, 'recent-'));
      const written = [];
      try {
        for (const bucket of buckets.values()) {
          bucket.rows = keepRecent(bucket.rows);
          bucket.lines = bucket.rows.length;
          const file = path.join(staging, `${bucket.id}.jsonl`);
          written.push(file);
          await fs.promises.writeFile(file, encodeLines(bucket.rows), { flush: true });
        }
        await fs.promises.rename(staging, recentDir);
      } catch (error) {
        for (const file of written) await fs.promises.rm(file, { force: true });
        await fs.promises.rmdir(staging);
        throw error;
      }
    } else {
      for (const name of await fs.promises.readdir(recentDir)) {
        if (!/^[a-f0-9]{64}\.jsonl$/.test(name)) continue;
        await readLines(path.join(recentDir, name), row => {
          const bucket = bucketFor(row.uid, row.account ?? '');
          bucket.rows.push({ ...row, day: recordDay(row.t, row.day) });
          bucket.lines++;
        });
      }
      for (const bucket of buckets.values()) bucket.rows = keepRecent(bucket.rows);
      cleanup();
    }
    for (const name of legacy) await fs.promises.rm(path.join(logsDir, name), { force: true });
  }

  function replaceBucket(bucket, rows) {
    const file = fileFor(bucket.id);
    if (!rows.length) {
      fs.rmSync(file, { force: true });
      buckets.delete(bucket.id);
      const accounts = byUser.get(bucket.uid);
      accounts.delete(bucket.account);
      if (!accounts.size) byUser.delete(bucket.uid);
      return;
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, encodeLines(rows), { flag: 'wx', flush: true });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    bucket.rows = rows;
    bucket.lines = rows.length;
  }

  function append(uid, entries) {
    if (!Array.isArray(entries) || !entries.length) return 0;
    const now = Date.now(), today = beijingDay(now), cutoff = cutoffDay(now), groups = new Map();
    let accepted = 0;
    for (const entry of entries) {
      const account = entry.account ?? '';
      const t = Number.isFinite(entry.t) ? entry.t : now;
      const day = recordDay(t, today);
      if (day < cutoff) continue;
      if (!groups.has(account)) groups.set(account, []);
      const record = { uid, t, level: entry.level ?? 'info',
        category: entry.category ?? '', module: entry.module ?? '', account, accountName: entry.accountName ?? '',
        message: String(entry.message ?? '').slice(0, MAX_DETAIL_CHARS), phase: entry.phase ?? '', result: entry.result ?? '',
        operationId: entry.operationId ?? '', day };
      if (entry.detail !== undefined) record.detail = JSON.stringify(entry.detail).slice(0, MAX_DETAIL_CHARS);
      groups.get(account).push(record);
      accepted++;
    }
    for (const [account, rows] of groups) {
      const bucket = bucketFor(uid, account);
      const recent = keepRecent([...bucket.rows, ...rows]);
      if (bucket.lines + rows.length > ROLLOVER_ROWS) replaceBucket(bucket, recent);
      else {
        fs.appendFileSync(fileFor(bucket.id), '\n' + encodeLines(rows));
        bucket.rows = recent;
        bucket.lines += rows.length;
      }
    }
    return accepted;
  }

  function query({ uid, account, level, category, keyword, from, to, limit = 500, wanted } = {}) {
    const cutoff = cutoffDay();
    let results = [];
    limit = Math.max(1, Math.min(Math.trunc(limit) || 500, RECENT_ROWS));
    const accounts = uid ? byUser.get(uid) : null;
    const candidates = uid ? (account ? [accounts?.get(account)] : accounts?.values() ?? []) : buckets.values();
    for (const bucket of candidates) {
      if (wanted?.() === false) return [];
      if (!bucket || account && bucket.account !== account) continue;
      let matched = 0;
      for (const row of bucket.rows) {
        if (row.day < cutoff || from && row.day < from || to && row.day > to
          || level && row.level !== level || category && row.category !== category
          || keyword && !String(row.message ?? '').includes(keyword)) continue;
        results.push(row);
        if (++matched === limit) break;
      }
      if (results.length >= limit * 2) results = results.sort(newestFirst).slice(0, limit);
    }
    return results.sort(newestFirst).slice(0, limit).map(({ day, ...row }) => row);
  }

  function cleanup(now = Date.now()) {
    const cutoff = cutoffDay(now);
    let updated = 0;
    for (const bucket of buckets.values()) {
      const kept = bucket.rows.filter(row => row.day >= cutoff);
      if (kept.length === bucket.rows.length && bucket.lines === kept.length) continue;
      replaceBucket(bucket, kept);
      updated++;
    }
    return updated;
  }

  function removeUser(uid) {
    for (const bucket of byUser.get(uid)?.values() ?? []) replaceBucket(bucket, []);
  }

  return { ready: initialize(), append, query, cleanup, removeUser };
}
