import { authenticate, createSession, verifyPassword, hashPassword, sessionCookieName, setCookieHeader, clearCookieHeader } from './auth.mjs';
import { sendJson, readJsonBody, serveStatic, redirect, createRateLimiter } from './http.mjs';
import { INVITE_CODE_PATTERN } from './store.mjs';

const USER_SESSION_MAX_AGE = 24 * 3600;

export function createUserApi({ store, manager, uiDir }) {
  const limiter = createRateLimiter({ max: 10, windowMs: 15 * 60000 });
  const registerLimiter = createRateLimiter({ max: 15, windowMs: 15 * 60000 });
  setInterval(() => { limiter.sweep(); registerLimiter.sweep(); }, 60000).unref();

  function clientKey(req) {
    return req.socket.remoteAddress ?? 'unknown';
  }

  function publicUser(user) {
    const quotaSummary = manager.accountQuotaSummary(user);
    return {
      username: user.username,
      quotaSummary,
      hasGameAccount: quotaSummary.totalAccounts > 0,
    };
  }

  async function handle(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/platform/register') {
      const auth = authenticate(store, req, 'user');
      if (auth) return redirect(res, '/platform/shell');
      return serveStatic(res, uiDir, 'register.html');
    }
    if (req.method === 'GET' && pathname === '/platform/login') {
      const auth = authenticate(store, req, 'user');
      if (auth) return redirect(res, '/platform/shell');
      return serveStatic(res, uiDir, 'login.html');
    }
    if (req.method === 'GET' && pathname === '/platform/expired') {
      return redirect(res, '/platform/shell');
    }
    if (req.method === 'GET' && pathname === '/platform/style.css') {
      return serveStatic(res, uiDir, 'style.css');
    }
    if (req.method === 'GET' && pathname === '/platform/shell') {
      const auth = authenticate(store, req, 'user');
      if (!auth) return redirect(res, '/platform/login');
      return serveStatic(res, uiDir, 'shell.html');
    }

    if (req.method === 'POST' && pathname === '/platform/api/login') {
      if (!limiter.check(clientKey(req))) {
        return sendJson(res, 429, { error: 'too_many_attempts', message: '尝试过于频繁，请 15 分钟后再试' });
      }
      const body = await readJsonBody(req, 4096);
      const username = String(body.username ?? '').trim();
      const password = String(body.password ?? '');
      const user = store.findByName(username);
      if (!user || user.role !== 'user' || !verifyPassword(password, user.passwordHash)) {
        return sendJson(res, 401, { error: 'bad_credentials', message: '账号或密码错误' });
      }
      if (!user.enabled) {
        return sendJson(res, 403, { error: 'disabled', message: '账号已停用，请联系管理员' });
      }
      limiter.reset(clientKey(req));
      const token = createSession(store, user.id, 'user');
      res.setHeader('set-cookie', setCookieHeader(sessionCookieName('user'), token, USER_SESSION_MAX_AGE));
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }

    if (req.method === 'POST' && pathname === '/platform/api/register') {
      if (!registerLimiter.check(clientKey(req))) {
        return sendJson(res, 429, { error: 'too_many_attempts', message: '注册尝试过于频繁，请稍后再试' });
      }
      const body = await readJsonBody(req, 4096).catch(() => null);
      const username = typeof body?.username === 'string' ? body.username.trim() : '';
      const password = body?.password;
      const code = typeof body?.code === 'string' ? body.code.trim() : '';
      if (!/^[a-zA-Z0-9_-]{2,32}$/.test(username)) {
        return sendJson(res, 400, { error: 'bad_username', message: '用户名需为 2-32 位字母、数字、下划线或横线' });
      }
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return sendJson(res, 400, { error: 'bad_password', message: '密码需为 8-128 位' });
      }
      if (!INVITE_CODE_PATTERN.test(code)) {
        return sendJson(res, 400, { error: 'INVALID_INVITE', message: '请填写有效的邀请码' });
      }
      let user;
      try {
        user = store.registerUser({
          id: store.newId(), username, passwordHash: hashPassword(password), role: 'user',
          enabled: true, createdAt: Date.now(),
        }, code);
      } catch (error) {
        if (error.code === 'DUPLICATE_NAME' || error.code === 'INVALID_INVITE') {
          return sendJson(res, 400, { error: error.code, message: error.message });
        }
        throw error;
      }
      const token = createSession(store, user.id, 'user');
      res.setHeader('set-cookie', setCookieHeader(sessionCookieName('user'), token, USER_SESSION_MAX_AGE));
      return sendJson(res, 201, { ok: true, user: publicUser(user) });
    }

    const auth = authenticate(store, req, 'user');
    if (!auth) return sendJson(res, 401, { error: 'unauthorized' });

    if (req.method === 'POST' && pathname === '/platform/api/logout') {
      store.dropSession(auth.token);
      res.setHeader('set-cookie', clearCookieHeader(sessionCookieName('user')));
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/platform/api/me') {
      return sendJson(res, 200, publicUser(auth.user));
    }
    if (req.method === 'POST' && pathname === '/platform/api/account-quota') {
      const body = await readJsonBody(req, 4096).catch(() => null);
      if (typeof body?.accountId !== 'string' || body.confirm !== true) {
        return sendJson(res, 400, { error: 'bad_quota', message: '请选择游戏角色并确认分配天数' });
      }
      const user = authenticate(store, req, 'user')?.user;
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      try {
        manager.assignQuota(user, body.accountId, body.days, user.username);
      } catch (error) {
        if (!error.status) throw error;
        return sendJson(res, error.status, { error: error.code, message: error.message });
      }
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (req.method === 'POST' && pathname === '/platform/api/password') {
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

    return sendJson(res, 404, { error: 'not_found' });
  }

  return { handle, publicUser };
}
