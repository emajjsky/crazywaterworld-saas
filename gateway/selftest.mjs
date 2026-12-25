import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beijingDay, addDays, grantDays, remainingDays, isQuotaValid, msUntilNextBeijingMidnight } from './lib/quota.mjs';
import { createStore } from './lib/store.mjs';
import { accountQuotaSummary, assignAccountDays, quotaForAccount, syncAccountQuotas } from './lib/account-quota.mjs';
import { hashPassword, verifyPassword, createSession, readCookie } from './lib/auth.mjs';
import { createLogStore } from './lib/logs.mjs';
import { stripExportDocument, buildSettingsImport, renameTransferLabels } from './lib/transfer.mjs';
import { clientAddress } from './lib/http.mjs';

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

await test('角色额度：从余额分配、有效期顺延、到期后续期与旧额度迁移', () => {
  const now = Date.parse('2026-11-19T02:00:00Z');
  const user = { id: 'quota-user', enabled: true, availableDays: 12, accountQuotas: {} };
  Object.assign(user, assignAccountDays(user, 'role-a', 7, 'root', now));
  assert.equal(user.availableDays, 5);
  assert.deepEqual(quotaForAccount(user.accountQuotas, 'role-a', now), {
    assigned: true, days: 7, expiresOn: addDays(beijingDay(now), 6), remainingDays: 7, valid: true,
  });
  assert.throws(() => assignAccountDays(user, 'role-b', 6, 'root', now), /不足/);
  assert.deepEqual(accountQuotaSummary(user, [{ id: 'role-a' }, { id: 'role-b' }], now), {
    availableDays: 5, assignedAccounts: 1, activeAccounts: 1, totalAccounts: 2,
  });
  Object.assign(user, assignAccountDays(user, 'role-a', 2, 'root', now));
  assert.equal(user.availableDays, 3);
  assert.equal(quotaForAccount(user.accountQuotas, 'role-a', now).expiresOn, '2026-11-27');
  const afterExpiry = Date.parse('2026-11-30T16:30:00Z');
  Object.assign(user, assignAccountDays(user, 'role-a', 1, 'root', afterExpiry));
  assert.equal(user.availableDays, 2);
  assert.deepEqual(quotaForAccount(user.accountQuotas, 'role-a', afterExpiry), {
    assigned: true, days: 10, expiresOn: '2026-12-01', remainingDays: 1, valid: true,
  });

  const dir = path.join(temporary, 'legacy-account-quota');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'old-role', url: 'ws://fixture', login: {} }] }));
  const legacy = { id: 'legacy', enabled: true, expiresOn: addDays(beijingDay(now), 2) };
  syncAccountQuotas(legacy, dir, { saveUser: (id, patch) => Object.assign(legacy, patch), now });
  assert.equal(legacy.availableDays, 0);
  assert.equal(legacy.accountQuotas['old-role'].expiresOn, addDays(beijingDay(now), 2));
});

await test('存储：可创建超过 20 位用户、重名拒绝、删除级联会话', () => {
  const dir = path.join(temporary, 'store');
  const store = createStore(dir);
  for (let i = 0; i < 25; i += 1) {
    store.addUser({ id: `u${i}`, username: `user${i}`, role: 'user', enabled: true });
  }
  assert.throws(() => store.addUser({ id: 'dup', username: 'user0', role: 'user' }), /已存在/);
  store.addUser({ id: 'admin1', username: 'admin1', role: 'admin', enabled: true });
  const token = createSession(store, 'u0', 'user');
  assert.ok(store.getSession(token));
  store.removeUser('u0');
  assert.equal(store.getSession(token), null);
  assert.equal(store.gameUsers().length, 24);
  const reopened = createStore(dir);
  assert.equal(reopened.findByName('user1').username, 'user1');
});

await test('游戏角色：第十一张卡片被拒绝，满额时仍可更新已有角色', () => {
  const accountsUrl = new URL('../src/accounts.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { upsertAccount } from ${JSON.stringify(accountsUrl)};
    const store = { accounts: [], activeId: null };
    const role = (worldId) => ({ source: 'phone', url: 'ws://fixture.invalid', login: { worldId, eworldParams: { openId: 'fixture' } } });
    for (let id = 1; id <= 10; id++) upsertAccount(store, role(id));
    assert.throws(() => upsertAccount(store, role(11)), /最多绑定 10 个/);
    assert.equal(upsertAccount(store, role(10)).created, false);
    assert.equal(store.accounts.length, 10);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, CW_GATEWAY_WORKER: '1' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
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

await test('登录来源：仅信任本机反向代理转发的客户端 IP', () => {
  assert.equal(clientAddress({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.8' } }), '203.0.113.8');
  assert.equal(clientAddress({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.8, 127.0.0.1' } }), '203.0.113.8');
  assert.equal(clientAddress({ socket: { remoteAddress: '198.51.100.9' }, headers: { 'x-forwarded-for': '203.0.113.8' } }), '198.51.100.9');
});

await test('日志：迁移旧文件、按角色限量保留、过滤查询、重启和级联删除', async () => {
  const dir = path.join(temporary, 'logs');
  const logDir = path.join(dir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const today = beijingDay();
  const dayFile = day => path.join(logDir, day + '.jsonl');
  const oldDay = addDays(today, -8), keepDay = addDays(today, -6);
  fs.writeFileSync(dayFile(oldDay), `${JSON.stringify({ uid: 'old', t: 1, message: '旧' })}\n`);
  fs.writeFileSync(dayFile(keepDay), `${JSON.stringify({ uid: 'keep', t: 2, message: '保留' })}\n`);
  fs.writeFileSync(dayFile(today), Array.from({ length: 1800 }, (_, t) => JSON.stringify({ uid: 'busy', t, account: 'acc1', message: String(t) })).join('\n') + '\n损坏行');
  let logs = createLogStore(dir);
  await logs.ready;
  assert.equal((await logs.query({ uid: 'old' })).length, 0);
  assert.equal((await logs.query({ uid: 'keep', to: keepDay }))[0].message, '保留');
  assert.equal((await logs.query({ uid: 'keep', from: today })).length, 0);
  for (const day of [oldDay, keepDay, today]) assert.ok(!fs.existsSync(dayFile(day)));
  const top = async () => (await logs.query({ uid: 'busy', account: 'acc1', limit: 5000 })).map(row => row.t);
  assert.deepEqual(await top(), Array.from({ length: 1000 }, (_, i) => 1799 - i));
  logs.append('busy', [...Array.from({ length: 400 }, (_, i) => ({ t: 1800 + i, account: 'acc1' })), { t: 1, account: 'acc1' }]);
  logs.append('busy', [{ t: 1, account: 'acc2', message: '安静角色' }]);
  assert.deepEqual(await top(), Array.from({ length: 1000 }, (_, i) => 2199 - i));
  assert.equal((await logs.query({ uid: 'busy', account: 'acc2' }))[0].message, '安静角色');
  logs.append('busy', [{ t: 2200, account: 'acc2', level: 'error' }, { t: 2198, account: 'acc2', level: 'error' }]);
  assert.deepEqual(logs.query({ uid: 'busy', limit: 2 }).map(row => row.t), [2200, 2199]);
  assert.deepEqual(logs.query({ uid: 'busy', level: 'error', limit: 2 }).map(row => row.t), [2200, 2198]);
  assert.deepEqual(logs.query({ uid: 'missing', account: 'acc1', limit: 2 }), []);
  logs.append('u1', [{ t: Date.now(), level: 'info', category: '任务', message: '完成日常', account: 'acc1', accountName: '账号一' }]);
  logs.append('u2', [{ t: Date.now(), level: 'error', category: '登录', message: '凭证失效' }]);
  assert.equal((await logs.query({ uid: 'u1' })).length, 1);
  assert.equal((await logs.query({ level: 'error' }))[0].uid, 'u2');
  assert.equal((await logs.query({ keyword: '日常' }))[0].message, '完成日常');
  const boundary = Date.parse(`${keepDay}T00:00:00+08:00`);
  assert.equal(logs.append('aged', [{ t: boundary - 1, message: '过期' }, { t: boundary, message: '边界' }]), 1);
  assert.deepEqual(logs.query({ uid: 'aged' }).map(row => row.message), ['边界']);
  logs.removeUser('aged');
  logs.removeUser('u1');
  logs = createLogStore(dir);
  await logs.ready;
  assert.equal((await logs.query({ uid: 'u1' })).length, 0);
  assert.equal((await logs.query({ uid: 'u2' })).length, 1);
  assert.deepEqual(await top(), Array.from({ length: 1000 }, (_, i) => 2199 - i));
  assert.equal(fs.readdirSync(path.join(logDir, 'recent')).length, 4);
  logs.append('u3', [90, 3, 72, 111, 9].map(t => ({ t, message: String(t) })));
  assert.deepEqual((await logs.query({ uid: 'u3', limit: 2 })).map(row => row.t), [111, 90]);
  assert.ok(logs.cleanup(Date.now() + 7 * 86400000) >= 5);
  assert.deepEqual(await logs.query(), []);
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
  GW_USER_HOST: '127.0.0.1',
  GW_ADMIN_HOST: '127.0.0.1',
  CW_RESOURCE_AUTO_UPDATE: '0',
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
let invitedUsers = 0;

function jsonRequest(base, pathname, method, body, jar) {
  return fetch(base + pathname, { method, headers: { 'content-type': 'application/json', ...jar?.header() },
    body: body === undefined ? undefined : JSON.stringify(body) });
}

async function waitWorker(jar) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const res = await fetch(userBase + '/api/accounts', { headers: jar.header() });
    if (res.ok) return res.json();
    await res.text();
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('控制台 worker 未就绪');
}

try {
  await waitHealthy();

  await test('HTTP：用户端口提供管理员登录页', async () => {
    const redirect = await fetch(`${userBase}/platform/admin`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/platform/admin/login');

    const page = await fetch(`${userBase}/platform/admin/login`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<h1>管理端<\/h1>/);

    const unauthorized = await fetch(`${userBase}/api/admin/overview`);
    assert.equal(unauthorized.status, 401);
    assert.equal((await unauthorized.json()).error, 'unauthorized');
  });

  await test('HTTP：管理员登录与错误密码', async () => {
    const bad = await fetch(`${adminBase}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 'wrong' }) });
    assert.equal(bad.status, 401);
    const res = await fetch(`${adminBase}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'root', password: 'Admin1234.' }) });
    assert.equal(res.status, 200);
    adminJar.capture(res);
    assert.ok(adminJar.header().cookie);
  });

  await test('HTTP：用户登录失败不会触发全站共享的15分钟封锁', async () => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const res = await jsonRequest(userBase, '/platform/api/login', 'POST', { username: 'missing-user', password: 'wrong' });
      assert.equal(res.status, 401);
    }
  });

  await test('HTTP：邀请码注册、并发核销、修改次数与停用', async () => {
    const page = await fetch(userBase + '/platform/register');
    assert.match(await page.text(), /注册并登录/);
    assert.equal((await jsonRequest(adminBase, '/api/admin/invites', 'POST', { maxUses: 1, days: 7 })).status, 401);
    const create = await jsonRequest(adminBase, '/api/admin/invites', 'POST', { code: 'haomao666', maxUses: 1, days: 7 }, adminJar);
    assert.equal(create.status, 201);
    const { invite } = await create.json();
    assert.equal(invite.code, 'haomao666');
    const duplicate = await jsonRequest(adminBase, '/api/admin/invites', 'POST', { code: 'HAOMAO666', maxUses: 1, days: 7 }, adminJar);
    assert.equal(duplicate.status, 409);
    const signup = username => jsonRequest(userBase, '/platform/api/register', 'POST',
      { username, password: 'Fixture1234.', code: 'HAOMAO666' });
    const first = await Promise.all([signup('invite_a'), signup('invite_b')]);
    assert.deepEqual(first.map(res => res.status).sort(), [201, 400]);
    const winner = first.find(res => res.status === 201);
    assert.ok(winner.headers.get('set-cookie'));
    const registered = (await winner.json()).user;
    assert.equal(registered.quotaSummary.availableDays, 7);
    assert.equal(registered.quotaSummary.totalAccounts, 0);
    const invitePath = '/api/admin/invites/' + invite.id;
    const edited = await jsonRequest(adminBase, invitePath, 'PATCH', { maxUses: 3, days: 0 }, adminJar);
    assert.equal((await edited.json()).invite.uses, 1);
    assert.equal((await signup(registered.username)).status, 400);
    const second = await signup('invite_c');
    assert.equal(second.status, 201);
    assert.equal((await second.json()).user.quotaSummary.availableDays, 0);
    await jsonRequest(adminBase, invitePath, 'PATCH', { enabled: false }, adminJar);
    assert.equal((await signup('invite_d')).status, 400);
    const listed = await (await jsonRequest(adminBase, '/api/admin/invites', 'GET', undefined, adminJar)).json();
    assert.equal(listed.invites[0].uses, 2);
    assert.equal(listed.invites[0].code, invite.code, '管理员列表应持续显示已生成的邀请码');
    assert.ok(!('digest' in listed.invites[0]));
    const rotated = await jsonRequest(adminBase, invitePath, 'PATCH', { rotateCode: true }, adminJar);
    const rotatedInvite = (await rotated.json()).invite;
    assert.equal(rotatedInvite.code.length, 24, '旧邀请码可以换发并立即显示新码');
    const relisted = await (await jsonRequest(adminBase, '/api/admin/invites', 'GET', undefined, adminJar)).json();
    assert.equal(relisted.invites.find(row => row.id === invite.id).code, rotatedInvite.code);
    const expiry = await jsonRequest(adminBase, '/api/admin/invites', 'POST',
      { maxUses: 1, days: 7, expiresOn: addDays(beijingDay(), -1) }, adminJar);
    const past = (await expiry.json()).invite;
    const expired = await jsonRequest(userBase, '/platform/api/register', 'POST',
      { username: 'invite_e', password: 'Fixture1234.', code: past.code });
    assert.equal(expired.status, 400);
    invitedUsers = 2;
  });

  await test('HTTP：创建用户与用户登录', async () => {
    const res = await fetch(`${adminBase}/api/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ username: 'alice', password: 'Alice1234.', note: '测试用户' }) });
    assert.equal(res.status, 200);
    const data = await res.json();
    uid = data.user.id;
    assert.equal(data.user.note, '测试用户');
    assert.equal(data.user.quotaSummary.availableDays, 0);
    const login = await fetch(`${userBase}/platform/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'Alice1234.' }) });
    assert.equal(login.status, 200);
    userJar.capture(login);
    const me = await (await fetch(`${userBase}/platform/api/me`, { headers: userJar.header() })).json();
    assert.equal(me.username, 'alice');
    assert.equal(me.quotaSummary.availableDays, 0);
    assert.equal(me.quotaSummary.activeAccounts, 0);
  });

  await test('HTTP：无配额用户仍可登录并查看控制台', async () => {
    const anon = await fetch(`${userBase}/api/accounts`, { headers: { accept: 'application/json' } });
    assert.equal(anon.status, 401);
    const anonHtml = await fetch(`${userBase}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(anonHtml.status, 302);
    assert.equal(anonHtml.headers.get('location'), '/platform/login');
    const noQuota = await waitWorker(userJar);
    assert.deepEqual(noQuota.accounts, []);
    const html = await fetch(`${userBase}/`, { headers: { accept: 'text/html', ...userJar.header() }, redirect: 'manual' });
    assert.equal(html.headers.get('location'), '/platform/shell');
  });

  await test('HTTP：未绑定账号时导入配置被拒', async () => {
    const document = { format: 'crazywaterworld-accounts', version: 1, includeSettings: true,
      accounts: [{ settings: { format: 'crazywaterworld-automation', version: 14, settings: {} } }] };
    const res = await fetch(`${userBase}/api/accounts/import/preview`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: JSON.stringify({ document }) });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'account_required');
  });

await test('HTTP：用户从余额分配和续期，重复确认只扣一次余额', async () => {
    const userDir = path.join(dataDir, 'users', uid);
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'accounts.json'), JSON.stringify({ version: 1, activeId: 'acc1',
      accounts: [{ id: 'acc1', label: '测试角色', url: 'ws://fixture.invalid', source: 'phone',
        login: { worldId: 1001001, eworldParams: { openId: 'fixture' } } }] }));
    const credited = await fetch(`${adminBase}/api/admin/users/${uid}/quota`, { method: 'POST', headers: { 'content-type': 'application/json', ...adminJar.header() }, body: JSON.stringify({ days: 7 }) });
    assert.equal(credited.status, 200);
    const me = await (await fetch(`${userBase}/platform/api/me`, { headers: userJar.header() })).json();
    assert.equal(me.quotaSummary.availableDays, 7);
    const allocation = await fetch(`${userBase}/platform/api/account-quota`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...userJar.header() },
      body: JSON.stringify({ accountId: 'acc1', days: 3, confirm: true }) });
    assert.equal(allocation.status, 200);
    const allocated = await allocation.json();
    assert.equal(allocated.user.quotaSummary.availableDays, 4);
    assert.equal(allocated.user.quotaSummary.activeAccounts, 1);
    const initialFrame = await fetch(`${userBase}/`, {
      headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe', ...userJar.header() },
      redirect: 'manual',
    });
    if (initialFrame.status === 503) {
      const page = await initialFrame.text();
      assert.match(initialFrame.headers.get('cache-control') ?? '', /no-store/);
      assert.match(page, /fetch\('\/api\/accounts'/);
      assert.match(page, /gw_retry/);
    } else {
      assert.equal(initialFrame.status, 200, '首次 iframe 请求应返回启动提示或已就绪的控制台');
    }
    const proxied = await waitWorker(userJar);
    assert.equal(proxied.accounts.length, 1);
    assert.equal(proxied.accounts[0].platformQuota.days, 3);
    assert.equal(proxied.accounts[0].platformQuota.valid, true);
    const settings = await fetch(`${userBase}/api/settings?account=acc1`, { headers: { ...userJar.header(), 'accept-encoding': 'gzip' } });
    assert.equal(settings.status, 200);
    assert.equal(settings.headers.get('content-encoding'), 'gzip');
    assert.ok((await settings.json()).settings.loop);
    const currentExpiry = proxied.accounts[0].platformQuota.expiresOn;
    const renew = (days, expectedExpiresOn) => jsonRequest(userBase, '/platform/api/account-quota', 'POST', {
      accountId: 'acc1', days, expectedExpiresOn, confirm: true,
    }, userJar);
    const responses = await Promise.all([renew(2, currentExpiry), renew(2, currentExpiry)]);
    const renewed = responses.find(res => res.status === 200);
    const duplicate = responses.find(res => res.status === 409);
    assert.ok(renewed && duplicate, '两次基于同一到期日的确认应只有一次成功');
    assert.equal((await renewed.json()).user.quotaSummary.availableDays, 2);
    assert.equal((await duplicate.json()).error, 'quota_changed');
    const updated = (await waitWorker(userJar)).accounts[0].platformQuota;
    assert.equal(updated.days, 5);
    assert.equal(updated.expiresOn, addDays(currentExpiry, 2));
    assert.equal(updated.availableDays, 2);
    const insufficient = await renew(3, updated.expiresOn);
    assert.equal(insufficient.status, 409);
    assert.equal((await insufficient.json()).error, 'insufficient_days');
  });

  await test('HTTP：云端保留微信扫码与 APP 登录，停用其他扫码和本机采集', async () => {
    const capture = await fetch(`${userBase}/api/capture/start`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...userJar.header() }, body: '{}' });
    assert.equal(capture.status, 403);
    assert.equal((await capture.json()).error, 'channel_disabled');
    const html = await fetch(`${userBase}/`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe', ...userJar.header() } });
    const page = await html.text();
    assert.ok(page.includes('data-login-channel="wechat-qr"'));
    assert.ok(page.includes('data-login-channel="phone"'));
    assert.doesNotMatch(page, /data-login-channel="(alipay|douyin-qr)"/);
    assert.match(page, /gw-channel-hide/);
    for (const channel of ['alipay', 'douyin']) {
      const status = await fetch(`${userBase}/api/accounts/${channel}-login/status`, { headers: userJar.header() });
      assert.equal(status.status, 404);
    }
    const wechat = await fetch(`${userBase}/api/accounts/wechat-login/status`, { headers: userJar.header() });
    assert.equal(wechat.status, 200);
    const state = await fetch(`${userBase}/api/capture`, { headers: userJar.header() });
    assert.equal(state.status, 200);
    const body = await state.json();
    assert.equal(body.running, false);
    assert.equal(body.phase, 'idle');
    assert.equal(body.recovery.pending, false);
  });

  await test('HTTP：网关压缩平台页面和控制台资源，并保留条件请求与实时事件', async () => {
    const css = fs.readdirSync(path.join(import.meta.dirname, '../src/ui/dist/client/assets'))
      .find(name => name.startsWith('homeland-') && name.endsWith('.css'));
    assert.ok(css);
    const headers = { accept: 'text/html', 'sec-fetch-dest': 'iframe', ...userJar.header() };
    for (const target of ['/platform/login', '/platform/shell', '/platform/admin/admin.js', '/', '/ui/console-client.js', `/ui/assets/${css}`]) {
      const access = target === '/platform/login' ? {} : headers;
      const gzip = await fetch(userBase + target, { headers: { ...access, 'accept-encoding': 'gzip' } });
      const identity = await fetch(userBase + target, { headers: { ...access, 'accept-encoding': 'gzip;q=0, *;q=1' } });
      assert.equal(gzip.status, 200, target);
      assert.match(gzip.headers.get('vary'), /accept-encoding/i);
      assert.equal(gzip.headers.get('content-encoding'), 'gzip', target);
      assert.equal(identity.headers.get('content-encoding'), null, target);
      const [body, plain] = await Promise.all([gzip.text(), identity.text()]);
      assert.equal(body, plain, target);
      assert.ok(Number(gzip.headers.get('content-length')) < Buffer.byteLength(plain), target);
      console.log(`  ${target} ${Buffer.byteLength(plain)} → ${gzip.headers.get('content-length')} bytes`);
      const etag = gzip.headers.get('etag');
      if (etag) {
        const again = await fetch(userBase + target, { headers: { ...access, 'if-none-match': etag } });
        assert.equal(again.status, 304, target);
        assert.match(again.headers.get('vary'), /accept-encoding/i);
      }
    }
    const stream = await fetch(`${userBase}/api/events?account=acc1`, { headers: { ...userJar.header(), 'accept-encoding': 'gzip' } });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    assert.equal(stream.headers.get('content-encoding'), null);
    await stream.body.cancel();
  });

  await test('HTTP：顶层访问控制台套用 shell，iframe 请求不重定向', async () => {
    const top = await fetch(`${userBase}/`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'document', ...userJar.header() }, redirect: 'manual' });
    assert.equal(top.status, 302);
    assert.equal(top.headers.get('location'), '/platform/shell');
    const embedded = await fetch(`${userBase}/`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe', ...userJar.header() }, redirect: 'manual' });
    assert.notEqual(embedded.status, 302, 'iframe 请求不能被重定向，否则 shell 嵌套循环');
    const legacyTop = await fetch(`${userBase}/`, { headers: { accept: 'text/html', ...userJar.header() }, redirect: 'manual' });
    assert.equal(legacyTop.status, 302, '不发 sec-fetch-dest 的客户端顶层访问也必须套 shell，否则无退出顶栏');
    assert.equal(legacyTop.headers.get('location'), '/platform/shell');
    const legacyFrame = await fetch(`${userBase}/`, { headers: { accept: 'text/html', referer: `${userBase}/platform/shell`, ...userJar.header() }, redirect: 'manual' });
    assert.notEqual(legacyFrame.status, 302, '无 Sec-Fetch 头时 shell iframe 靠 Referer 识别，不能重定向');
  });

  await test('HTTP：手机号与区服保存均由角色 worker 校验，云端不导出凭据', async () => {
    const userDir = path.join(dataDir, 'users', uid);
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'accounts.json'), JSON.stringify({ version: 1, activeId: 'acc1',
      accounts: [{ id: 'acc1', label: '已有账号', url: 'ws://fixture.invalid', source: 'phone', lastSeen: { worldId: 1001022 },
        login: { worldId: 1001001, eworldParams: { openId: 'fixture' } } }] }));
    const adminUsers = await (await jsonRequest(adminBase, '/api/admin/users', 'GET', undefined, adminJar)).json();
    assert.equal(adminUsers.users.find(row => row.id === uid).gameAccount.worldId, 1001022, '后台展示合服后的实际区服');
    assert.equal(adminUsers.users.find(row => row.id === uid).gameAccountCount, 1, '管理员应看到用户已绑定角色数量');
    const res = await fetch(`${userBase}/api/accounts/phone-login/save`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: '{}' });
    assert.equal(res.status, 400);
    const role = await jsonRequest(userBase, '/api/worlds/save-role', 'POST', {}, userJar);
    assert.equal(role.status, 400, '缺少确认字段时由 worker 拒绝，且不会连接游戏');
    const credential = await fetch(userBase + '/api/accounts/credential?reveal=1', { headers: userJar.header() });
    assert.equal(credential.status, 403);
    const document = { format: 'crazywaterworld-accounts', version: 1, includeSettings: true,
      accounts: [{ settings: { format: 'crazywaterworld-automation', version: 14, settings: {} } }] };
    for (const route of ['/api/accounts/import/preview', '/api/accounts/export']) {
      const transfer = await fetch(`${userBase}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...userJar.header() }, body: JSON.stringify(route.endsWith('export') ? { all: true } : { document }) });
      assert.ok([200, 400].includes(transfer.status), `${route} 应转发至 worker，实际 ${transfer.status}`);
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
    assert.equal(overview.userCount, invitedUsers);
  });

  console.log(`\n网关自测 ${passed} 项全部通过`);
} finally {
  gateway.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1500));
  try { gateway.kill('SIGKILL'); } catch {}
  fs.rmSync(temporary, { recursive: true, force: true });
}
