import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { accountQuotaSummary, assignAccountDays, quotaForAccount, syncAccountQuotas } from './account-quota.mjs';

const READY_TIMEOUT_MS = 30000;
const READY_POLL_MS = 500;
const STOP_GRACE_MS = 5000;
const MAX_BACKOFF_MS = 60000;

export function createWorkerManager({ root, dataDir, store, portBase, logSinkUrl, passthroughEnv = {} }) {
  const workers = new Map();
  const usersDir = path.join(dataDir, 'users');
  fs.mkdirSync(usersDir, { recursive: true });

  function assignPort(user) {
    if (user.workerPort) return user.workerPort;
    const used = new Set(store.allUsers().map((u) => u.workerPort).filter(Boolean));
    let port = portBase;
    while (used.has(port)) port += 1;
    store.updateUser(user.id, { workerPort: port });
    return port;
  }

  function userDataDir(uid) {
    return path.join(usersDir, uid);
  }

  function syncQuotas(user) {
    return syncAccountQuotas(user, userDataDir(user.id), {
      saveUser: (uid, patch) => store.updateUser(uid, patch),
    });
  }

  function assignQuota(user, accountId, days, by, expectedExpiresOn) {
    const account = syncQuotas(user).find(row => row.id === accountId);
    if (!account) {
      throw Object.assign(new Error('这个用户没有该游戏角色'), { status: 404, code: 'account_not_found' });
    }
    if (quotaForAccount(user.accountQuotas, account.id).expiresOn !== expectedExpiresOn) {
      throw Object.assign(new Error('该角色的到期日与确认时不一致，请查看最新额度后再试。'), { status: 409, code: 'quota_changed' });
    }
    store.updateUser(user.id, assignAccountDays(user, account.id, days, by));
    return syncQuotas(user);
  }

  async function waitReady(port) {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/accounts`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return true;
      } catch {}
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    return false;
  }

  function spawnWorker(user) {
    const port = assignPort(user);
    const dir = userDataDir(user.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = {
      uid: user.id,
      port,
      proc: null,
      state: 'starting',
      intentionalStop: false,
      backoffMs: 1000,
      restartTimer: null,
      stderrTail: [],
      startedAt: Date.now(),
    };
    workers.set(user.id, entry);

    const env = {
      ...process.env,
      ...passthroughEnv,
      CW_GATEWAY_WORKER: '1',
      CW_DATA_DIR: dir,
      CW_PORT: String(port),
      CW_HOST: '127.0.0.1',
      CW_NO_BROWSER: '1',
      CW_QUIET_START: '1',
      CW_RESOURCE_DIR: passthroughEnv.CW_RESOURCE_DIR || path.join(root, 'work', 'cdn', 'resources'),
      CW_ACCOUNT_QUOTA_FILE: path.join(dir, 'account-quotas.json'),
    };
    if (logSinkUrl) env.CW_LOG_SINK = `${logSinkUrl}?uid=${user.id}`;

    const proc = spawn(process.execPath, [path.join(root, 'src', 'app.mjs')], {
      cwd: root,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    entry.proc = proc;
    proc.stderr.on('data', (chunk) => {
      const lines = chunk.toString().split('\n').filter(Boolean);
      entry.stderrTail.push(...lines);
      if (entry.stderrTail.length > 20) entry.stderrTail.splice(0, entry.stderrTail.length - 20);
    });
    proc.on('exit', (code, signal) => {
      entry.proc = null;
      entry.state = 'stopped';
      if (entry.intentionalStop) return;
      const current = store.findUser(user.id);
      if (!current || !current.enabled) return;
      entry.restartTimer = setTimeout(() => {
        entry.restartTimer = null;
        const latest = store.findUser(user.id);
        if (latest?.enabled && workers.get(user.id) === entry) ensureRunning(latest);
      }, entry.backoffMs);
      entry.backoffMs = Math.min(entry.backoffMs * 2, MAX_BACKOFF_MS);
      entry.lastExit = { code, signal, at: Date.now() };
    });

    waitReady(port).then((ready) => {
      if (entry.proc === proc) {
        entry.state = ready ? 'running' : 'failed';
        if (ready) entry.backoffMs = 1000;
      }
    });
    return entry;
  }

  function ensureRunning(user) {
    if (!user.enabled) {
      stop(user.id);
      return null;
    }
    syncQuotas(user);
    const entry = workers.get(user.id);
    if (entry && (entry.proc || entry.restartTimer)) return entry;
    return spawnWorker(user);
  }

  function stop(uid) {
    const entry = workers.get(uid);
    if (!entry) return;
    entry.intentionalStop = true;
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer);
      entry.restartTimer = null;
    }
    const proc = entry.proc;
    if (proc) {
      proc.kill('SIGTERM');
      const killer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }, STOP_GRACE_MS);
      proc.on('exit', () => clearTimeout(killer));
    }
    entry.state = 'stopped';
  }

  function remove(uid) {
    stop(uid);
    workers.delete(uid);
    fs.rmSync(userDataDir(uid), { recursive: true, force: true });
  }

  function status() {
    return store.gameUsers().map((user) => {
      const entry = workers.get(user.id);
      return {
        uid: user.id,
        username: user.username,
        worker: entry
          ? { state: entry.proc ? entry.state : 'stopped', port: entry.port, startedAt: entry.startedAt, lastExit: entry.lastExit ?? null, stderrTail: entry.stderrTail.slice(-5) }
          : { state: 'stopped', port: user.workerPort ?? null },
      };
    });
  }

  function stopAll() {
    for (const uid of [...workers.keys()]) stop(uid);
  }

  return { ensureRunning, stop, remove, status, stopAll, userDataDir, syncAccountQuotas: syncQuotas, assignQuota,
    accountQuotaSummary: user => accountQuotaSummary(user, syncQuotas(user)), get: (uid) => workers.get(uid) ?? null };
}
