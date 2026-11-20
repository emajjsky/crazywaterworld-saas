import path from 'node:path';
import { authenticate, createSession, verifyPassword, hashPassword, sessionCookieName, setCookieHeader, clearCookieHeader } from './auth.mjs';
import { isQuotaValid, remainingDays } from './quota.mjs';
import { sendJson, readJsonBody, serveStatic, redirect, createRateLimiter } from './http.mjs';

const USER_SESSION_MAX_AGE = 24 * 3600;

export function createUserApi({ store, proxy, uiDir }) {
  const limiter = createRateLimiter({ max: 10, windowMs: 15 * 60000 });
  setInterval(() => limiter.sweep(), 60000).unref();

  function clientKey(req) {
    return req.socket.remoteAddress ?? 'unknown';
  }

  function publicUser(user) {
    return {
      username: user.username,
      expiresOn: user.expiresOn ?? null,
      remainingDays: remainingDays(user),
      quotaValid: isQuotaValid(user),
      hasGameAccount: proxy.accountCount(user.id) > 0,
    };
  }

  async function handle(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/platform/login') {
      const auth = authenticate(store, req, 'user');
      if (auth) return redirect(res, isQuotaValid(auth.user) ? '/platform/shell' : '/platform/expired');
      return serveStatic(res, uiDir, 'login.html');
    }
    if (req.method === 'GET' && pathname === '/platform/expired') {
      return serveStatic(res, uiDir, 'expired.html');
    }
    if (req.method === 'GET' && pathname === '/platform/style.css') {
      return serveStatic(res, uiDir, 'style.css');
    }
    if (req.method === 'GET' && pathname === '/platform/shell') {
      const auth = authenticate(store, req, 'user');
      if (!auth) return redirect(res, '/platform/login');
      if (!isQuotaValid(auth.user)) return redirect(res, '/platform/expired');
      return serveStatic(res, uiDir, 'shell.html');
    }
    if (req.method === 'GET' && pathname === '/platform/dashboard') {
      const auth = authenticate(store, req, 'user');
      if (!auth) return redirect(res, '/platform/login');
      if (!isQuotaValid(auth.user)) return redirect(res, '/platform/expired');
      return serveStatic(res, uiDir, 'dashboard.html');
    }
    if (req.method === 'GET' && pathname === '/platform/dashboard.js') {
      return serveStatic(res, uiDir, 'dashboard.js');
    }
    if (req.method === 'GET' && pathname === '/platform/dashboard.css') {
      return serveStatic(res, uiDir, 'dashboard.css');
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