import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { authenticate, createSession, verifyPassword, hashPassword, sessionCookieName, setCookieHeader, clearCookieHeader } from './auth.mjs';
import { beijingDay } from './quota.mjs';
import { accountQuotaSummary, quotaForAccount, validQuotaDays } from './account-quota.mjs';
import { INVITE_CODE_PATTERN } from './store.mjs';
import { sendJson, readJsonBody, serveStatic, redirect, createRateLimiter, clientAddress } from './http.mjs';

const ADMIN_SESSION_MAX_AGE = 24 * 3600;

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function createAdminApi({ store, manager, logs, uiDir, startedAt }) {
  const limiter = createRateLimiter({ max: 10, windowMs: 15 * 60000 });
  setInterval(() => limiter.sweep(), 60000).unref();

  function gameAccountSummary(account, user) {
    return {
      id: account.id,
      label: account.label ?? '',
      nickname: account.lastSeen?.nickname ?? '',
      worldId: account.lastSeen?.worldId || account.login?.worldId || null,
      level: account.lastSeen?.level ?? null,
      source: account.source ?? '',
      addedAt: account.addedAt ?? null,
      lastSeenAt: account.lastSeen?.at ?? null,
      automationEnabled: Boolean(account.automation?.enabled),
      autoStart: Boolean(account.automation?.autoStart),
      quota: quotaForAccount(user.accountQuotas, account.id),
    };
  }

  function userRow(user) {
    const worker = manager.get(user.id);
    const rows = manager.syncAccountQuotas(user);
    const accounts = rows.map(account => gameAccountSummary(account, user));
    const quotaSummary = accountQuotaSummary(user, rows);
    return {
      id: user.id,
      username: user.username,
      note: user.note ?? '',
      enabled: user.enabled,
      quotaSummary,
      quotaValid: quotaSummary.activeAccounts > 0,
      createdAt: user.createdAt,
      workerState: worker?.proc ? worker.state : 'stopped',
      inviteId: user.inviteId ?? null,
      gameAccountCount: accounts.length,
      gameAccountLimit: 10,
      gameAccount: accounts[0] ?? null,
      gameAccounts: accounts,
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
      const address = clientAddress(req);
      if (!limiter.check(address)) {
        return sendJson(res, 429, { error: 'too_many_attempts', message: '尝试过于频繁，请 15 分钟后再试' });
      }
      const body = await readJsonBody(req, 4096);
      const user = store.findByName(String(body.username ?? '').trim());
      if (!user || user.role !== 'admin' || !verifyPassword(String(body.password ?? ''), user.passwordHash)) {
        return sendJson(res, 401, { error: 'bad_credentials', message: '账号或密码错误' });
      }
      limiter.reset(address);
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
      const activeQuota = users.reduce((total, user) => total + manager.accountQuotaSummary(user).activeAccounts, 0);
      return sendJson(res, 200, {
        userCount: users.length,
        activeQuota,
        runningWorkers: manager.status().filter((s) => s.worker.state === 'running').length,
        workers: manager.status(),
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        memoryMb: Math.round(process.memoryUsage().rss / 1048576),
      });
    }

    if (req.method === 'GET' && pathname === '/api/admin/users') {
      return sendJson(res, 200, { users: store.gameUsers().map(userRow) });
    }

    if (req.method === 'GET' && pathname === '/api/admin/invites') {
      return sendJson(res, 200, { invites: store.listInvites() });
    }

    const inviteMatch = /^\/api\/admin\/invites\/([a-f0-9-]+)$/.exec(pathname);
    if ((req.method === 'POST' && pathname === '/api/admin/invites') || (req.method === 'PATCH' && inviteMatch)) {
      const body = await readJsonBody(req, 4096).catch(() => null);
      if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'bad_invite', message: '邀请码配置无效' });
      const previous = inviteMatch ? store.listInvites().find(row => row.id === inviteMatch[1]) : null;
      if (inviteMatch && !previous) return sendJson(res, 404, { error: 'not_found', message: '邀请码不存在' });
      const maxUses = body.maxUses ?? previous?.maxUses;
      const days = body.days ?? previous?.days;
      if (!Number.isSafeInteger(maxUses) || maxUses < Math.max(1, previous?.uses ?? 0)) {
        return sendJson(res, 400, { error: 'bad_max_uses', message: '可用次数必须是正整数，且至少等于已使用次数' });
      }
      if (!Number.isInteger(days) || days < 0 || days > 3650) {
        return sendJson(res, 400, { error: 'bad_days', message: '赠送天数需为 0-3650 的整数' });
      }
      let expiresAt = previous?.expiresAt ?? null;
      if (body.expiresOn !== undefined) {
        const { expiresOn } = body;
        expiresAt = expiresOn === null ? null : Date.parse(expiresOn + 'T23:59:59.999+08:00') + 1;
        if (expiresOn !== null && (typeof expiresOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn)
          || !Number.isFinite(expiresAt) || beijingDay(expiresAt - 1) !== expiresOn)) {
          return sendJson(res, 400, { error: 'bad_expiry', message: '请选择有效的截止日期' });
        }
      }
      const patch = { maxUses, days, expiresAt };
      const requestedCode = typeof body.code === 'string' ? body.code.trim() : null;
      if ((body.code != null && typeof body.code !== 'string') || (requestedCode && !INVITE_CODE_PATTERN.test(requestedCode))) {
        return sendJson(res, 400, { error: 'bad_invite_code', message: '自定义邀请码支持 2–64 位字母、数字、下划线或短横线' });
      }
      if (previous) {
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
        if (requestedCode) patch.code = requestedCode;
        if (body.rotateCode === true) {
          patch.code = crypto.randomBytes(18).toString('base64url');
          patch.caseInsensitive = false;
        }
        try { return sendJson(res, 200, { invite: store.updateInvite(previous.id, patch) }); }
        catch (error) {
          if (error.code !== 'DUPLICATE_INVITE') throw error;
          return sendJson(res, 409, { error: error.code, message: error.message });
        }
      }
      try {
        const invite = store.createInvite({ ...patch, createdAt: Date.now(), createdBy: auth.user.username }, requestedCode || null);
        return sendJson(res, 201, { invite });
      } catch (error) {
        if (error.code !== 'DUPLICATE_INVITE') throw error;
        return sendJson(res, 409, { error: error.code, message: error.message });
      }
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
          availableDays: 0,
          accountQuotas: {},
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
        const body = await readJsonBody(req, 4096).catch(() => null);
        if (!validQuotaDays(body?.days)) return sendJson(res, 400, { error: 'bad_days', message: '天数需为 1–3650 的整数' });
        if (!findGameUser(user.id)) return sendJson(res, 404, { error: 'not_found', message: '用户不存在' });
        manager.syncAccountQuotas(user);
        const availableDays = user.availableDays + body.days;
        if (!Number.isSafeInteger(availableDays)) return sendJson(res, 400, { error: 'bad_days', message: '可分配余额已达上限' });
        store.updateUser(user.id, { availableDays });
        return sendJson(res, 200, { ok: true, user: userRow(user) });
      }

      if (req.method === 'GET' && action === '/config') {
        const dir = manager.userDataDir(user.id);
        const accountsData = readJsonFile(path.join(dir, 'accounts.json'));
        const accounts = accountsData?.accounts ?? [];
        const requestedId = new URL(req.url, 'http://localhost').searchParams.get('account');
        const account = requestedId ? accounts.find(row => row.id === requestedId) : accounts[0];
        if (requestedId && !account) return sendJson(res, 404, { error: 'not_found', message: '游戏角色不存在' });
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
        store.removeUser(user.id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (req.method === 'GET' && pathname === '/api/admin/logs') {
      const url = new URL(req.url, 'http://localhost');
      const records = await logs.query({
        uid: url.searchParams.get('uid') || undefined,
        account: url.searchParams.get('account') || undefined,
        level: url.searchParams.get('level') || undefined,
        category: url.searchParams.get('category') || undefined,
        keyword: url.searchParams.get('keyword') || undefined,
        from: url.searchParams.get('from') || undefined,
        to: url.searchParams.get('to') || undefined,
        limit: Math.min(Number(url.searchParams.get('limit')) || 200, 1000),
        wanted: () => !res.destroyed,
      });
      if (!res.destroyed) return sendJson(res, 200, { records });
      return;
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  return { handle };
}
