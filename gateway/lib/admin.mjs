import fs from 'node:fs';
import path from 'node:path';
import { authenticate, createSession, verifyPassword, hashPassword, sessionCookieName, setCookieHeader, clearCookieHeader } from './auth.mjs';
import { isQuotaValid, remainingDays, grantDays } from './quota.mjs';
import { MAX_USERS } from './store.mjs';
import { sendJson, readJsonBody, serveStatic, redirect, createRateLimiter } from './http.mjs';

const ADMIN_SESSION_MAX_AGE = 24 * 3600;

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function createAdminApi({ store, manager, logs, uiDir, startedAt, state }) {
  const limiter = createRateLimiter({ max: 10, windowMs: 15 * 60000 });
  setInterval(() => limiter.sweep(), 60000).unref();

  function gameAccountSummary(uid) {
    const data = readJsonFile(path.join(manager.userDataDir(uid), 'accounts.json'));
    const account = data?.accounts?.[0];
    if (!account) return null;
    return {
      id: account.id,
      label: account.label ?? '',
      nickname: account.lastSeen?.nickname ?? '',
      worldId: account.login?.worldId ?? account.lastSeen?.worldId ?? null,
      level: account.lastSeen?.level ?? null,
      source: account.source ?? '',
      addedAt: account.addedAt ?? null,
      lastSeenAt: account.lastSeen?.at ?? null,
      automationEnabled: Boolean(account.automation?.enabled),
      autoStart: Boolean(account.automation?.autoStart),
    };
  }

  function userRow(user) {
    const worker = manager.get(user.id);
    return {
      id: user.id,
      username: user.username,
      note: user.note ?? '',
      enabled: user.enabled,
      expiresOn: user.expiresOn ?? null,
      remainingDays: remainingDays(user),
      quotaValid: isQuotaValid(user),
      createdAt: user.createdAt,
      allocations: user.allocations ?? [],
      workerState: worker?.proc ? worker.state : 'stopped',
      gameAccount: gameAccountSummary(user.id),
      presence: state ? state.stats(user.id) : { lastSeen: null, watching: false, queries: 0 },
    };
  }

  function findGameUser(id) {
    const user = store.findUser(id);
    return user && user.role === 'user' ? user : null;
  }

  async function handle(req, res, pathname) {
    if (req.method === 'GET' && (pathname === '/platform/admin' || pathname === '/platform/admin/')) {
      const auth = authenticate(store, req, 'admin');
      if (!auth) return redirect(res, '/platform/admin/login');
      return serveStatic(res, uiDir, 'admin.html');
    }
    if (req.method === 'GET' && pathname === '/platform/admin/login') {
      return serveStatic(res, uiDir, 'admin-login.html');
    }
    if (req.method === 'GET' && (pathname === '/platform/admin/admin.js' || pathname === '/platform/admin/style.css')) {
      return serveStatic(res, uiDir, pathname.endsWith('admin.js') ? 'admin.js' : 'style.css');
    }

    if (req.method === 'POST' && pathname === '/api/admin/login') {
      if (!limiter.check(req.socket.remoteAddress ?? 'unknown')) {
        return sendJson(res, 429, { error: 'too_many_attempts', message: '尝试过于频繁，请 15 分钟后再试' });
      }
      const body = await readJsonBody(req, 4096);
      const user = store.findByName(String(body.username ?? '').trim());
      if (!user || user.role !== 'admin' || !verifyPassword(String(body.password ?? ''), user.passwordHash)) {
        return sendJson(res, 401, { error: 'bad_credentials', message: '账号或密码错误' });
      }
      limiter.reset(req.socket.remoteAddress ?? 'unknown');
      const token = createSession(store, user.id, 'admin');
      res.setHeader('set-cookie', setCookieHeader(sessionCookieName('admin'), token, ADMIN_SESSION_MAX_AGE));
      return sendJson(res, 200, { ok: true, username: user.username });
    }

    const auth = authenticate(store, req, 'admin');
    if (!auth) return sendJson(res, 401, { error: 'unauthorized' });

    if (req.method === 'POST' && pathname === '/api/admin/logout') {
      store.dropSession(auth.token);
      res.setHeader('set-cookie', clearCookieHeader(sessionCookieName('admin')));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/admin/password') {
      const body = await readJsonBody(req, 4096);
      const oldPassword = String(body.oldPassword ?? '');
      const newPassword = String(body.newPassword ?? '');
      if (newPassword.length < 6) {
        return sendJson(res, 400, { error: 'weak_password', message: '新密码至少 6 位' });
      }
      if (!verifyPassword(oldPassword, auth.user.passwordHash)) {
        return sendJson(res, 401, { error: 'bad_credentials', message: '原密码错误' });
      }
      store.updateUser(auth.user.id, { passwordHash: hashPassword(newPassword) });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/admin/overview') {
      const users = store.gameUsers();
      return sendJson(res, 200, {
        userCount: users.length,
        userLimit: MAX_USERS,
        activeQuota: users.filter((u) => isQuotaValid(u)).length,
        runningWorkers: manager.status().filter((s) => s.worker.state === 'running').length,
        watchingUsers: state ? state.watchingCount() : 0,
        workers: manager.status(),
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        memoryMb: Math.round(process.memoryUsage().rss / 1048576),
      });
    }

    if (req.method === 'GET' && pathname === '/api/admin/users') {
      return sendJson(res, 200, { users: store.gameUsers().map(userRow), limit: MAX_USERS });
    }

    if (req.method === 'POST' && pathname === '/api/admin/users') {
      const body = await readJsonBody(req, 8192);
      const username = String(body.username ?? '').trim();
      const password = String(body.password ?? '');
      if (!/^[a-zA-Z0-9_-]{2,32}$/.test(username)) {
        return sendJson(res, 400, { error: 'bad_username', message: '用户名需为 2-32 位字母/数字/下划线/横线' });
      }
      if (password.length < 6) {
        return sendJson(res, 400, { error: 'weak_password', message: '密码至少 6 位' });
      }
      try {
        const user = store.addUser({
          id: store.newId(),
          username,
          passwordHash: hashPassword(password),
          role: 'user',
          note: String(body.note ?? '').slice(0, 200),
          enabled: true,
          expiresOn: null,
          allocations: [],
          createdAt: Date.now(),
        });
        return sendJson(res, 200, { ok: true, user: userRow(user) });
      } catch (error) {
        return sendJson(res, 400, { error: error.code ?? 'bad_request', message: error.message });
      }
    }

    const userMatch = /^\/api\/admin\/users\/([a-zA-Z0-9-]+)(\/[a-z]+)?$/.exec(pathname);
    if (userMatch) {
      const user = findGameUser(userMatch[1]);
      if (!user) return sendJson(res, 404, { error: 'not_found', message: '用户不存在' });
      const action = userMatch[2] ?? '';

      if (req.method === 'PATCH' && action === '') {
        const body = await readJsonBody(req, 8192);
        const patch = {};
        if (body.note !== undefined) patch.note = String(body.note).slice(0, 200);
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        store.updateUser(user.id, patch);
        if (patch.enabled === false) {
          manager.stop(user.id);
          store.dropUserSessions(user.id);
        }
        return sendJson(res, 200, { ok: true, user: userRow(store.findUser(user.id)) });
      }

      if (req.method === 'POST' && action === '/password') {
        const body = await readJsonBody(req, 4096);
        const password = String(body.password ?? '');
        if (password.length < 6) return sendJson(res, 400, { error: 'weak_password', message: '密码至少 6 位' });
        store.updateUser(user.id, { passwordHash: hashPassword(password) });
        store.dropUserSessions(user.id);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && action === '/quota') {
        const body = await readJsonBody(req, 4096);
        const days = Number(body.days);
        if (!Number.isInteger(days) || days < 1 || days > 3650) {
          return sendJson(res, 400, { error: 'bad_days', message: '天数需为 1-3650 的整数' });
        }
        const expiresOn = grantDays(user, days);
        const allocations = [...(user.allocations ?? []), { at: Date.now(), days, expiresOnAfter: expiresOn, by: auth.user.username }];
        store.updateUser(user.id, { expiresOn, allocations });
        if (user.enabled) manager.ensureRunning(store.findUser(user.id));
        return sendJson(res, 200, { ok: true, user: userRow(store.findUser(user.id)) });
      }

      if (req.method === 'GET' && action === '/config') {
        const dir = manager.userDataDir(user.id);
        const accountsData = readJsonFile(path.join(dir, 'accounts.json'));
        const account = accountsData?.accounts?.[0] ?? null;
        const settingsData = readJsonFile(path.join(dir, 'automation-settings.json'));
        const entry = account ? settingsData?.accounts?.[account.id] : null;
        const safeAccount = account
          ? { id: account.id, label: account.label, source: account.source, addedAt: account.addedAt, lastSeen: account.lastSeen, automation: account.automation, worldId: account.login?.worldId }
          : null;
        return sendJson(res, 200, { account: safeAccount, settings: entry?.settings ?? null, settingsSavedAt: entry?.savedAt ?? null, settingsVersion: entry?.settingsVersion ?? null });
      }

      if (req.method === 'DELETE' && action === '') {
        manager.remove(user.id);
        logs.removeUser(user.id);
        state?.clearUser(user.id);
        store.removeUser(user.id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (req.method === 'GET' && pathname === '/api/admin/logs') {
      const url = new URL(req.url, 'http://localhost');
      const records = logs.query({
        uid: url.searchParams.get('uid') || undefined,
        account: url.searchParams.get('account') || undefined,
        level: url.searchParams.get('level') || undefined,
        category: url.searchParams.get('category') || undefined,
        keyword: url.searchParams.get('keyword') || undefined,
        from: url.searchParams.get('from') || undefined,
        to: url.searchParams.get('to') || undefined,
        limit: Math.min(Number(url.searchParams.get('limit')) || 200, 1000),
      });
      return sendJson(res, 200, { records });
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  return { handle };
}