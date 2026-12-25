import http from 'node:http';
import path from 'node:path';
import { createStore } from './lib/store.mjs';
import { createWorkerManager } from './lib/workers.mjs';
import { createGatewayProxy } from './lib/proxy.mjs';
import { createLogStore } from './lib/logs.mjs';
import { createUserApi } from './lib/user-api.mjs';
import { createAdminApi } from './lib/admin.mjs';
import { authenticate } from './lib/auth.mjs';
import { msUntilNextBeijingMidnight } from './lib/quota.mjs';
import { sendJson, readJsonBody, redirect } from './lib/http.mjs';
import { pruneAccountHistory } from '../src/account-history.mjs';
import { setImmediate as yieldToRequests } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const dataDir = process.env.GW_DATA_DIR ? path.resolve(process.env.GW_DATA_DIR) : path.join(root, 'data');
const platformDir = path.join(dataDir, 'platform');
const userPort = Number(process.env.GW_USER_PORT ?? 8080);
const adminPort = Number(process.env.GW_ADMIN_PORT ?? 9080);
const internalPort = Number(process.env.GW_INTERNAL_PORT ?? 18999);
const workerPortBase = Number(process.env.GW_WORKER_PORT_BASE ?? 18000);
const userHost = process.env.GW_USER_HOST ?? '0.0.0.0';
const adminHost = process.env.GW_ADMIN_HOST ?? '0.0.0.0';
const uiDir = path.join(import.meta.dirname, 'ui');
const startedAt = Date.now();

const passthroughEnv = {};
for (const key of ['CW_PROTO_BUNDLE', 'CW_RESOURCE_APP_VERSION', 'CW_RESOURCE_DIR', 'CW_CONFIG_PACK', 'CW_PROTOCOL_LOG_MAX_BYTES']) {
  if (process.env[key]) passthroughEnv[key] = process.env[key];
}

const store = createStore(platformDir);
const logs = createLogStore(platformDir);
const manager = createWorkerManager({
  root,
  dataDir,
  store,
  portBase: workerPortBase,
  logSinkUrl: `http://127.0.0.1:${internalPort}/internal/logs`,
  passthroughEnv,
});
const proxy = createGatewayProxy({ manager });
const userApi = createUserApi({ store, manager, uiDir });
const adminApi = createAdminApi({ store, manager, logs, uiDir, startedAt });

function wrap(handler) {
  return (req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      console.error(`[gateway] ${req.method} ${req.url} 处理失败:`, error.message);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal', message: '服务内部错误' });
      else res.end();
    });
  };
}

const userServer = http.createServer(wrap(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname.startsWith('/platform/admin') || pathname.startsWith('/api/admin/')) {
    return adminApi.handle(req, res, pathname);
  }
  if (pathname.startsWith('/platform/')) {
    return userApi.handle(req, res, pathname);
  }
  const auth = authenticate(store, req, 'user');
  const wantsHtml = String(req.headers.accept || '').includes('text/html');
  if (!auth) {
    if (wantsHtml) return redirect(res, '/platform/login');
    return sendJson(res, 401, { error: 'unauthorized' });
  }
  return proxy.handle(req, res, auth.user, pathname);
}));

const adminServer = http.createServer(wrap(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname.startsWith('/platform/admin') || pathname.startsWith('/api/admin/')) {
    return adminApi.handle(req, res, pathname);
  }
  if (pathname === '/') return redirect(res, '/platform/admin');
  return sendJson(res, 404, { error: 'not_found' });
}));

const internalServer = http.createServer(wrap(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/internal/logs') {
    const uid = url.searchParams.get('uid');
    if (!uid || !store.findUser(uid)) return sendJson(res, 404, { error: 'unknown_uid' });
    const body = await readJsonBody(req, 4 * 1024 * 1024);
    const count = logs.append(uid, body.entries);
    return sendJson(res, 200, { ok: true, count });
  }
  if (req.method === 'GET' && url.pathname === '/internal/health') {
    return sendJson(res, 200, { ok: true, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) });
  }
  return sendJson(res, 404, { error: 'not_found' });
}));

async function pruneUserHistory() {
  for (const user of store.gameUsers()) {
    if (manager.get(user.id)?.proc) continue;
    pruneAccountHistory(manager.userDataDir(user.id), {
      onError: (label, error) => console.error(`[gateway] ${label}清理失败：`, error.message),
    });
    await yieldToRequests();
  }
}

function scheduleMidnight() {
  const delay = msUntilNextBeijingMidnight() + 1000;
  setTimeout(async () => {
    scheduleMidnight();
    try {
      const removed = logs.cleanup();
      console.log(`[gateway] 北京零点检查完成，压缩日志分组 ${removed} 个`);
    } catch (error) { console.error('[gateway] 后台日志清理失败：', error.message); }
    await pruneUserHistory();
  }, delay).unref();
}

async function main() {
  await logs.ready;
  await pruneUserHistory();
  store.pruneSessions();
  setInterval(() => store.pruneSessions(), 3600000).unref();
  scheduleMidnight();

  for (const user of store.gameUsers()) {
    try {
      if (manager.accountQuotaSummary(user).activeAccounts > 0) manager.ensureRunning(user);
    } catch (error) {
      console.error(`[gateway] 用户 ${user.id} 的额度初始化失败：`, error.message);
    }
  }

  internalServer.listen(internalPort, '127.0.0.1');
  userServer.listen(userPort, userHost, () => {
    console.log(`[gateway] 用户端 http://${userHost}:${userPort}（登录 /platform/login）`);
  });
  adminServer.listen(adminPort, adminHost, () => {
    console.log(`[gateway] 管理端 http://${adminHost}:${adminPort}（/platform/admin）`);
  });
  console.log(`[gateway] 数据目录 ${dataDir}，worker 端口基址 ${workerPortBase}`);
  if (store.allUsers().filter((u) => u.role === 'admin').length === 0) {
    console.log('[gateway] 尚未初始化管理员：node gateway/init-admin.mjs <用户名> <密码>');
  }
}

function shutdown() {
  console.log('[gateway] 收到退出信号，停止所有 worker…');
  manager.stopAll();
  userServer.close();
  adminServer.close();
  internalServer.close();
  setTimeout(() => process.exit(0), 6000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch(error => {
  console.error('[gateway] 启动失败：', error.message);
  process.exitCode = 1;
});
