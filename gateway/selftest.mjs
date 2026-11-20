import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beijingDay, addDays, grantDays, remainingDays, isQuotaValid, msUntilNextBeijingMidnight } from './lib/quota.mjs';
import { createStore, MAX_USERS } from './lib/store.mjs';
import { hashPassword, verifyPassword, createSession, readCookie } from './lib/auth.mjs';
import { createLogStore } from './lib/logs.mjs';
import { createStateCache } from './lib/state.mjs';
import { createGatewayProxy } from './lib/proxy.mjs';
import { stripExportDocument, buildSettingsImport, renameTransferLabels } from './lib/transfer.mjs';

const gatewayDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(gatewayDir, '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-gateway-test-'));
let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`通过：${name}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

await test('配额：北京日与加减天数', () => {
  const now = Date.parse('2026-11-19T16:30:00Z');
  assert.equal(beijingDay(now), '2026-11-20');
  assert.equal(addDays('2026-11-19', 3), '2026-11-22');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  const ms = msUntilNextBeijingMidnight(now);
  assert.ok(ms > 0 && ms <= 86400000);
});

await test('配额：分配当天起算 N 个自然日，顺延与到期重算', () => {
  const now = Date.parse('2026-11-19T02:00:00Z');
  const user = { enabled: true, expiresOn: null };
  assert.equal(grantDays(user, 3, now), '2026-11-21');
  assert.equal(remainingDays(user, now), 3);
  assert.ok(isQuotaValid(user, now));
  assert.equal(grantDays(user, 2, now), '2026-11-23');
  const expired = { enabled: true, expiresOn: '2026-11-10' };
  assert.ok(!isQuotaValid(expired, now));
  assert.equal(remainingDays(expired, now), 0);
  assert.equal(grantDays(expired, 1, now), '2026-11-19');
  const disabled = { enabled: false, expiresOn: '2027-01-01' };
  assert.ok(!isQuotaValid(disabled, now));
  const endOfDay = Date.parse('2026-11-21T15:59:59Z');
  assert.ok(isQuotaValid({ enabled: true, expiresOn: '2026-11-21' }, endOfDay));
  assert.ok(!isQuotaValid({ enabled: true, expiresOn: '2026-11-21' }, endOfDay + 1000));
});

await test('存储：20 用户上限、重名拒绝、删除级联会话', () => {
  const dir = path.join(temporary, 'store');
  const store = createStore(dir);
  for (let i = 0; i < MAX_USERS; i += 1) {
    store.addUser({ id: `u${i}`, username: `user${i}`, role: 'user', enabled: true });
  }
  assert.throws(() => store.addUser({ id: 'extra', username: 'extra', role: 'user' }), /上限/);
  assert.throws(() => store.addUser({ id: 'dup', username: 'user0', role: 'user' }), /已存在/);
  store.addUser({ id: 'admin1', username: 'admin1', role: 'admin', enabled: true });
  const token = createSession(store, 'u0', 'user');
  assert.ok(store.getSession(token));
  store.removeUser('u0');
  assert.equal(store.getSession(token), null);
  assert.equal(store.gameUsers().length, MAX_USERS - 1);
  const reopened = createStore(dir);
  assert.equal(reopened.findByName('user1').username, 'user1');
});

await test('认证：scrypt 哈希、错误密码、会话过期与类型隔离', () => {
  const stored = hashPassword('Qwer1234.');
  assert.ok(verifyPassword('Qwer1234.', stored));
  assert.ok(!verifyPassword('wrong', stored));
  assert.ok(!verifyPassword('Qwer1234.', 'garbage'));
  const dir = path.join(temporary, 'auth');
  const store = createStore(dir);
  store.addUser({ id: 'a', username: 'a', role: 'user', enabled: true });
  const token = createSession(store, 'a', 'user');
  assert.equal(readCookie({ headers: { cookie: `x=1; cw_session=${token}; y=2` } }, 'cw_session'), token);
  store.putSession(token, { uid: 'a', kind: 'user', expiresAt: Date.now() - 1 });
  store.pruneSessions();
  assert.equal(store.getSession(token), null);
});

await test('日志：按日写入、过滤查询、7 天清理、级联删除用户日志', () => {
  const dir = path.join(temporary, 'logs');
  const logs = createLogStore(dir);
  const today = beijingDay();
  logs.append('u1', [{ t: Date.now(), level: 'info', category: '任务', message: '完成日常', account: 'acc1', accountName: '账号一' }]);
  logs.append('u2', [{ t: Date.now(), level: 'error', category: '登录', message: '凭证失效' }]);
  assert.equal(logs.query({ uid: 'u1' }).length, 1);
  assert.equal(logs.query({ level: 'error' })[0].uid, 'u2');
  assert.equal(logs.query({ keyword: '日常' })[0].message, '完成日常');
  const oldDay = addDays(today, -8);
  fs.writeFileSync(path.join(dir, 'logs', `${oldDay}.jsonl`), `${JSON.stringify({ uid: 'u1', t: 1, message: '旧' })}\n`);
  const keepDay = addDays(today, -6);
  fs.writeFileSync(path.join(dir, 'logs', `${keepDay}.jsonl`), `${JSON.stringify({ uid: 'u1', t: 2, message: '保留' })}\n`);
  assert.equal(logs.cleanup(), 1);
  assert.ok(!fs.existsSync(path.join(dir, 'logs', `${oldDay}.jsonl`)));
  assert.ok(fs.existsSync(path.join(dir, 'logs', `${keepDay}.jsonl`)));
  logs.removeUser('u1');
  assert.equal(logs.query({ uid: 'u1' }).length, 0);
  assert.equal(logs.query({ uid: 'u2' }).length, 1);
});

await test('传输：导出剥离身份字段，导入只套用配置到已有账号', () => {
  const settings = { format: 'crazywaterworld-automation', version: 14, settings: { gold: { enabled: true } } };
  const doc = {
    format: 'crazywaterworld-accounts', version: 1, exportedAt: 'x', includeSettings: true, activeId: 'acc1',
    accounts: [{ id: 'acc1', label: '俊霖哥哥', url: 'wss://g/ws', login: { eworldParams: { openId: 'acc1' }, eworldClientInfo: { birthday: '1998-07-19' } },
      loginFrameHex: null, source: 'phone', capturedAt: 'x', addedAt: 'x', lastSeen: { nickname: '俊霖哥哥' }, settings }],
  };
  const stripped = stripExportDocument(doc);
  assert.deepEqual(Object.keys(stripped.accounts[0]), ['settings']);
  assert.ok(!('activeId' in stripped));
  const text = JSON.stringify(stripped);
  assert.ok(!text.includes('1998-07-19') && !text.includes('俊霖哥哥') && !text.includes('openId'));

  const dir = path.join(temporary, 'transfer');
  fs.mkdirSync(dir, { recursive: true });
  assert.throws(() => buildSettingsImport(dir, { document: stripped }), (e) => e.status === 403 && e.error === 'account_required');
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ version: 1, activeId: 'acc1',
    accounts: [{ id: 'acc1', label: '已有账号', url: 'wss://g/ws', login: { eworldParams: { openId: 'acc1' } }, source: 'phone' }] }));
  const injected = { ...stripped, accounts: [{ id: 'evil', login: { eworldParams: { openId: 'evil' } }, settings }] };
  const rebuilt = buildSettingsImport(dir, { document: injected, token: 't', confirm: true });
  assert.equal(rebuilt.document.accounts.length, 1);
  assert.equal(rebuilt.document.accounts[0].id, 'acc1');
  assert.deepEqual(rebuilt.document.accounts[0].settings, settings);
  assert.equal(rebuilt.token, 't');
  assert.equal(rebuilt.confirm, true);
  assert.deepEqual(buildSettingsImport(dir, { document: injected }).document, rebuilt.document, '重写必须确定性，预览与导入的 token 才能一致');
  assert.throws(() => buildSettingsImport(dir, { document: { accounts: [{}] } }), (e) => e.status === 400);
  const renamed = renameTransferLabels('"\\u5BFC\\u5165\\u8D26\\u53F7" "\\u5BFC\\u51FA\\u8D26\\u53F7" 确认导入账号 通过「导入账号」恢复备份。已导入账号 >导入账号</button> >导出账号</button>');
  assert.ok(renamed.includes('\\u5BFC\\u5165\\u914D\\u7F6E') && renamed.includes('\\u5BFC\\u51FA\\u914D\\u7F6E'));
  assert.ok(renamed.includes('确认导入配置') && renamed.includes('「导入配置」套用挂机配置'));
  assert.ok(renamed.includes('>导入配置</button>') && renamed.includes('>导出配置</button>'));
  assert.ok(renamed.includes('已导入账号'), '渠道兜底文案不受影响');
});

await test('状态缓存：TTL 新鲜度、观看窗口、查询计数与级联清理', () => {
  const s = createStateCache();
  assert.ok(s.isStatePath('/api/overview'));
  assert.ok(!s.isStatePath('/api/accounts'));
  const now = 1_000_000;
  assert.equal(s.isFresh('u', '/api/overview', now), false);
  s.set('u', '/api/overview', { a: 1 }, now);
  assert.equal(s.isFresh('u', '/api/overview', now + 29_999), true);
  assert.equal(s.isFresh('u', '/api/overview', now + 30_000), false);
  assert.deepEqual(s.get('u', '/api/overview').data, { a: 1 });
  assert.equal(s.stats('u', now).watching, false);
  s.touch('u', now);
  assert.equal(s.stats('u', now + 59_999).watching, true);
  assert.equal(s.stats('u', now + 60_000).watching, false);
  assert.equal(s.watchingCount(now + 1000), 1);
  s.countQuery('u');
  s.countQuery('u');
  assert.equal(s.stats('u', now).queries, 2);
  s.clearUser('u');
  assert.equal(s.get('u', '/api/overview'), null);
  assert.equal(s.stats('u', now).lastSeen, null);
  assert.equal(s.watchingCount(now), 0);
});

await test('代理缓存：回源回填、新鲜命中、上游故障回退陈旧、未就绪 503', async () => {
  let hits = 0;
  let mode = 'ok';
  const upstream = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(mode === 'fail' ? 500 : 200, { 'content-type': 'application/json' });
    res.end(mode === 'fail' ? '{"error":"boom"}' : JSON.stringify({ overview: true, n: hits }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  let workerState = 'running';
  const manager = { ensureRunning: () => ({ state: workerState, port: upPort }), userDataDir: () => temporary, get: () => null, status: () => [] };
  const s = createStateCache();
  const proxy = createGatewayProxy({ manager, store: {}, state: s });
  const front = http.createServer((req, res) => {
    proxy.handle(req, res, { id: 'u1', enabled: true }, new URL(req.url, 'http://localhost').pathname);
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${front.address().port}`;
  const hdr = { 'x-gw-dashboard': '1' };
  try {
    const first = await fetch(`${base}/api/overview`, { headers: hdr });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-gw-cached'), '0');
    assert.equal(first.headers.get('x-gw-stale'), '0');
    assert.equal(hits, 1);
    const second = await fetch(`${base}/api/overview`, { headers: hdr });
    assert.equal(second.headers.get('x-gw-cached'), '1');
    assert.equal(hits, 1, '新鲜命中不应回源');
    s.set('u1', '/api/overview', { overview: true, n: 1 }, Date.now() - 999_999);
    mode = 'fail';
    const stale = await fetch(`${base}/api/overview`, { headers: hdr });
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get('x-gw-stale'), '1');
    assert.equal(stale.headers.get('x-gw-cached'), '1');
    assert.deepEqual(await stale.json(), { overview: true, n: 1 });
    s.clearUser('u1');
    workerState = 'starting';
    const starting = await fetch(`${base}/api/overview`, { headers: hdr });
    assert.equal(starting.status, 503);
    assert.equal((await starting.json()).error, 'worker_starting');
    const plain = await fetch(`${base}/api/overview`);
    assert.equal(plain.status, 503, '无 dashboard 头走普通代理分支');
  } finally {
    await new Promise((r) => front.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

const userPort = await freePort();
const adminPort = await freePort();
const internalPort = await freePort();
const workerBase = await freePort();
const dataDir = path.join(temporary, 'runtime');
const env = {
  ...process.env,
  GW_DATA_DIR: dataDir,
  GW_USER_PORT: String(userPort),
  GW_ADMIN_PORT: String(adminPort),
  GW_INTERNAL_PORT: String(internalPort),
  GW_WORKER_PORT_BASE: String(workerBase),
};
delete env.CW_PROTO_BUNDLE;

const init = spawnSync(process.execPath, [path.join(gatewayDir, 'init-admin.mjs'), 'root', 'Admin1234.'], { env, encoding: 'utf8' });
assert.equal(init.status, 0, init.stderr);

const gateway = spawn(process.execPath, [path.join(gatewayDir, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let gatewayLog = '';
gateway.stdout.on('data', (c) => { gatewayLog += c; });
gateway.stderr.on('data', (c) => { gatewayLog += c; });

async function waitHealthy() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${internalPort}/internal/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`网关未启动：${gatewayLog.slice(-800)}`);
}

function cookieJar() {
  let cookie = '';
  return {
    capture(res) {
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
    },
    header() {
      return cookie ? { cookie } : {};
    },
  };
}

const userBase = `http://127.0.0.1:${userPort}`;
const adminBase = `http://127.0.0.1:${adminPort}`;
const adminJar = cookieJar();
const userJar = cookieJar();
let uid = null;

try {
  await waitHealthy();

  await test('HTTP：管理员登录与错误密码', async () => {
    const bad = await fetch(`${adminBase}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 'wrong' }) });
    assert.equal(bad.status, 401);
    const res = await fetch(`${adminBase}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 'Admin1234.' }) });
    assert.equal(res.status, 200);
    adminJar.capture(res);
    assert.ok(adminJar.header().cookie);
  });

  await test('HTTP：创建用户、上限提示、用户登录', async () => {
    const res = await fetch(`${adminBase}/api/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ username: 'alice', password: 'Alice1234.', note: '测试用户' }) });
    assert.equal(res.status, 200);
    const data = await res.json();
    uid = data.user.id;
    assert.equal(data.user.note, '测试用户');
    assert.equal(data.user.quotaValid, false);
    const login = await fetch(`${userBase}/platform/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'Alice1234.' }) });
    assert.equal(login.status, 200);
    userJar.capture(login);
    const me = await (await fetch(`${userBase}/platform/api/me`, { headers: userJar.header() })).json();
    assert.equal(me.username, 'alice');
    assert.equal(me.quotaValid, false);
    assert.equal(me.remainingDays, 0);
  });

  await test('HTTP：未登录与无配额的拦截', async () => {
    const anon = await fetch(`${userBase}/api/accounts`, { headers: { accept: 'application/json' } });
    assert.equal(anon.status, 401);
    const anonHtml = await fetch(`${userBase}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(anonHtml.status, 302);
    assert.equal(anonHtml.headers.get('location'), '/platform/login');
    const noQuota = await fetch(`${userBase}/api/accounts`, { headers: { accept: 'application/json', ...userJar.header() } });
    assert.equal(noQuota.status, 403);
    assert.equal((await noQuota.json()).error, 'quota_expired');
    const html = await fetch(`${userBase}/`, { headers: { accept: 'text/html', ...userJar.header() }, redirect: 'manual' });
    assert.equal(html.headers.get('location'), '/platform/expired');
  });

  await test('HTTP：分配配额后剩 3 天，代理进入 worker 启动流程', async () => {
    const res = await fetch(`${adminBase}/api/admin/users/${uid}/quota`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ days: 3 }) });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user.remainingDays, 3);
    assert.equal(data.user.expiresOn, addDays(beijingDay(), 2));
    assert.equal(data.user.allocations.length, 1);
    const me = await (await fetch(`${userBase}/platform/api/me`, { headers: userJar.header() })).json();
    assert.equal(me.quotaValid, true);
    const proxied = await fetch(`${userBase}/api/accounts`, { headers: { accept: 'application/json', ...userJar.header() } });
    assert.ok([502, 503].includes(proxied.status), `本机无协议包，worker 无法就绪，期望 502/503，实际 ${proxied.status}`);
  });

  await test('HTTP：dashboard 路由鉴权与静态资源', async () => {
    const anon = await fetch(`${userBase}/platform/dashboard`, { redirect: 'manual' });
    assert.equal(anon.status, 302);
    assert.equal(anon.headers.get('location'), '/platform/login');
    const page = await fetch(`${userBase}/platform/dashboard`, { headers: userJar.header() });
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('/platform/dashboard.js'));
    assert.equal((await fetch(`${userBase}/platform/dashboard.js`)).status, 200);
    assert.equal((await fetch(`${userBase}/platform/dashboard.css`)).status, 200);
  });

  await test('HTTP：dashboard 需求驱动拉取与观看监控', async () => {
    const res = await fetch(`${userBase}/api/overview`, { headers: { 'x-gw-dashboard': '1', ...userJar.header() } });
    assert.ok([502, 503].includes(res.status), `本机 worker 未就绪，期望 502/503，实际 ${res.status}`);
    const overview = await (await fetch(`${adminBase}/api/admin/overview`, { headers: adminJar.header() })).json();
    assert.ok(overview.watchingUsers >= 1, '发起 dashboard 请求后应记为正在观看');
    const users = await (await fetch(`${adminBase}/api/admin/users`, { headers: adminJar.header() })).json();
    const row = users.users.find((u) => u.id === uid);
    assert.equal(row.presence.watching, true);
    assert.equal(row.presence.queries, 0, 'worker 未就绪不应计入实际查询');
    assert.ok(row.presence.lastSeen > 0);
  });

  await test('HTTP：停用渠道被屏蔽，采集状态返回空闲', async () => {
    for (const [method, route] of [['POST', '/api/capture/start'], ['POST', '/api/accounts/alipay-login/start'], ['POST', '/api/accounts/douyin-login/start'], ['POST', '/api/accounts/wechat-login/start'], ['GET', '/api/accounts/wechat-login/status'], ['POST', '/api/accounts/wechat-login/save']]) {
      const res = await fetch(`${userBase}${route}`, { method, headers: { 'content-type': 'application/json', ...userJar.header() }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(res.status, 403, route);
      assert.equal((await res.json()).error, 'channel_disabled', route);
    }
    const state = await fetch(`${userBase}/api/capture`, { headers: userJar.header() });
    assert.equal(state.status, 200);
    const body = await state.json();
    assert.equal(body.running, false);
    assert.equal(body.phase, 'idle');
    assert.equal(body.recovery.pending, false);
  });

  await test('HTTP：顶层访问控制台套用 shell，iframe 请求不重定向', async () => {
    const top = await fetch(`${userBase}/`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'document', ...userJar.header() }, redirect: 'manual' });
    assert.equal(top.status, 302);
    assert.equal(top.headers.get('location'), '/platform/shell');
    const embedded = await fetch(`${userBase}/`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe', ...userJar.header() }, redirect: 'manual' });
    assert.notEqual(embedded.status, 302, 'iframe 请求不能被重定向，否则 shell 嵌套循环');
    const legacy = await fetch(`${userBase}/`, { headers: { accept: 'text/html', ...userJar.header() }, redirect: 'manual' });
    assert.equal(legacy.status, 302, '不发 sec-fetch-dest 的客户端顶层访问也应套 shell');
    assert.equal(legacy.headers.get('location'), '/platform/shell');
  });

  await test('HTTP：未绑定账号时导入配置被拒', async () => {
    const document = { format: 'crazywaterworld-accounts', version: 1, includeSettings: true,
      accounts: [{ settings: { format: 'crazywaterworld-automation', version: 14, settings: {} } }] };
    const res = await fetch(`${userBase}/api/accounts/import/preview`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: JSON.stringify({ document }) });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'account_required');
  });

  await test('HTTP：1 用户 1 游戏账号硬限制', async () => {
    const userDir = path.join(dataDir, 'users', uid);
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'accounts.json'), JSON.stringify({ version: 1, activeId: 'acc1', accounts: [{ id: 'acc1', label: '已有账号' }] }));
    const res = await fetch(`${userBase}/api/accounts/phone-login/save`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: '{}' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'account_limit');
    const document = { format: 'crazywaterworld-accounts', version: 1, includeSettings: true,
      accounts: [{ settings: { format: 'crazywaterworld-automation', version: 14, settings: {} } }] };
    for (const route of ['/api/accounts/import/preview', '/api/accounts/export']) {
      const transfer = await fetch(`${userBase}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: JSON.stringify(route.endsWith('export') ? { all: true } : { document }) });
      assert.ok([502, 503].includes(transfer.status), `${route} 不再按渠道拦截，本机无协议包期望 502/503，实际 ${transfer.status}`);
      assert.notEqual((await transfer.json()).error, 'channel_disabled');
    }
  });

  await test('HTTP：管理端查看配置不含凭据、备注修改', async () => {
    const res = await fetch(`${adminBase}/api/admin/users/${uid}/config`, { headers: adminJar.header() });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.account.id, 'acc1');
    assert.ok(!('login' in data.account), '配置视图不得包含登录凭据');
    assert.ok(!('loginFrameHex' in data.account));
    const patch = await fetch(`${adminBase}/api/admin/users/${uid}`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ note: '改备注' }) });
    assert.equal((await patch.json()).user.note, '改备注');
  });

  await test('HTTP：日志上报与查询', async () => {
    const sink = await fetch(`http://127.0.0.1:${internalPort}/internal/logs?uid=${uid}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [{ t: Date.now(), level: 'warn', category: '舰队', message: '维修等待', account: 'acc1', accountName: '已有账号' }] }) });
    assert.equal(sink.status, 200);
    const bad = await fetch(`http://127.0.0.1:${internalPort}/internal/logs?uid=nonexist`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [{}] }) });
    assert.equal(bad.status, 404);
    const logs = await (await fetch(`${adminBase}/api/admin/logs?uid=${uid}&level=warn`, { headers: adminJar.header() })).json();
    assert.equal(logs.records.length, 1);
    assert.equal(logs.records[0].message, '维修等待');
  });

  await test('HTTP：修改密码与停用生效', async () => {
    const wrong = await fetch(`${userBase}/platform/api/password`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: JSON.stringify({ oldPassword: 'bad', newPassword: 'NewPass123.' }) });
    assert.equal(wrong.status, 401);
    const ok = await fetch(`${userBase}/platform/api/password`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: JSON.stringify({ oldPassword: 'Alice1234.', newPassword: 'NewPass123.' }) });
    assert.equal(ok.status, 200);
    const disable = await fetch(`${adminBase}/api/admin/users/${uid}`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ enabled: false }) });
    assert.equal(disable.status, 200);
    const blocked = await fetch(`${userBase}/platform/api/me`, { headers: userJar.header() });
    assert.equal(blocked.status, 401);
    const relogin = await fetch(`${userBase}/platform/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'NewPass123.' }) });
    assert.equal(relogin.status, 403);
    await fetch(`${adminBase}/api/admin/users/${uid}`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ enabled: true }) });
    const login2 = await fetch(`${userBase}/platform/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'NewPass123.' }) });
    assert.equal(login2.status, 200);
    userJar.capture(login2);
  });

  await test('HTTP：管理员自助修改密码', async () => {
    const wrong = await fetch(`${adminBase}/api/admin/password`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ oldPassword: 'bad', newPassword: 'Root5678.' }) });
    assert.equal(wrong.status, 401);
    const weak = await fetch(`${adminBase}/api/admin/password`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ oldPassword: 'Admin1234.', newPassword: '123' }) });
    assert.equal(weak.status, 400);
    const ok = await fetch(`${adminBase}/api/admin/password`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ oldPassword: 'Admin1234.', newPassword: 'Root5678.' }) });
    assert.equal(ok.status, 200);
    const stillAuthed = await fetch(`${adminBase}/api/admin/overview`, { headers: adminJar.header() });
    assert.equal(stillAuthed.status, 200);
    const oldLogin = await fetch(`${adminBase}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 'Admin1234.' }) });
    assert.equal(oldLogin.status, 401);
    const newLogin = await fetch(`${adminBase}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 'Root5678.' }) });
    assert.equal(newLogin.status, 200);
    adminJar.capture(newLogin);
  });

  await test('HTTP：级联删除清理目录、日志与会话', async () => {
    const res = await fetch(`${adminBase}/api/admin/users/${uid}`, { method: 'DELETE', headers: adminJar.header() });
    assert.equal(res.status, 200);
    assert.ok(!fs.existsSync(path.join(dataDir, 'users', uid)), '用户数据目录应被删除');
    const logs = await (await fetch(`${adminBase}/api/admin/logs?uid=${uid}`, { headers: adminJar.header() })).json();
    assert.equal(logs.records.length, 0);
    const me = await fetch(`${userBase}/platform/api/me`, { headers: userJar.header() });
    assert.equal(me.status, 401);
    const overview = await (await fetch(`${adminBase}/api/admin/overview`, { headers: adminJar.header() })).json();
    assert.equal(overview.userCount, 0);
    assert.equal(overview.userLimit, 20);
  });

  console.log(`\n网关自测 ${passed} 项全部通过`);
} finally {
  gateway.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1500));
  try { gateway.kill('SIGKILL'); } catch {}
  fs.rmSync(temporary, { recursive: true, force: true });
}