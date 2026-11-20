import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import httpProxy from 'http-proxy';
import { readJsonBody, sendJson, redirect } from './http.mjs';
import { stripExportDocument, buildSettingsImport, renameTransferLabels, TRANSFER_MAX_BYTES } from './transfer.mjs';

const BLOCKED_PATTERNS = [
  /^\/api\/capture(\/|$)/,
  /^\/api\/accounts\/alipay-login\//,
  /^\/api\/accounts\/douyin-login\//,
  /^\/api\/accounts\/wechat-login\//,
];

const STARTING_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>启动中</title><style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f6f7f9;color:#444}p{font-size:14px}</style></head><body><p>控制台启动中，请稍候…</p></body></html>`;

const HIDE_CHANNELS_CSS = '<style id="gw-channel-hide">'
  + 'button[data-login-channel="alipay"],button[data-login-channel="wechat"],'
  + 'button[data-login-channel="wechat-qr"],button[data-login-channel="douyin"],'
  + '#account-add-channels details,#account-export-only{display:none!important}'
  + '</style>';

function injectCss(html) {
  if (html.includes('</head>')) return html.replace('</head>', HIDE_CHANNELS_CSS + '</head>');
  return html + HIDE_CHANNELS_CSS;
}

// 控制台会轮询采集状态；返回空闲态避免页面弹 channel_disabled 错误，写操作仍被拦截
const CAPTURE_IDLE_STATE = {
  running: false, phase: 'idle', error: null, port: null, platform: 'wechat',
  caInstalled: false, caQueryError: null, caInstalledBefore: false, caAddedByCapture: false,
  proxy: null, proxyOn: false, originalProxy: null,
  accountId: null, capturedAt: null, startedAt: null, log: [],
  ca: { cn: null, crt: null, fingerprint: null, thumbprint: null },
  recovery: { pending: false, recoverable: false, active: false },
  qr: { kind: 'none', note: '此部署不支持微信采集，请使用手机号密码或验证码登录。' },
};

export function createGatewayProxy({ manager, store }) {
  const proxy = httpProxy.createProxyServer({ changeOrigin: true, ws: false, selfHandleResponse: true });

  proxy.on('proxyRes', (proxyRes, req, res) => {
    const type = String(proxyRes.headers['content-type'] || '');
    if (req.__gwStripExport && type.includes('application/json')) {
      const chunks = [];
      proxyRes.on('data', (chunk) => chunks.push(chunk));
      proxyRes.on('end', () => {
        let body = Buffer.concat(chunks).toString('utf8');
        if (proxyRes.statusCode === 200) {
          try { body = JSON.stringify(stripExportDocument(JSON.parse(body)), null, 2); } catch {}
        }
        const headers = { ...proxyRes.headers, 'content-length': Buffer.byteLength(body) };
        delete headers['content-encoding'];
        res.writeHead(proxyRes.statusCode, headers);
        res.end(body);
      });
      return;
    }
    if (type.includes('text/html') || type.includes('javascript')) {
      const chunks = [];
      proxyRes.on('data', (chunk) => chunks.push(chunk));
      proxyRes.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = type.includes('text/html') ? renameTransferLabels(injectCss(raw)) : renameTransferLabels(raw);
        const headers = { ...proxyRes.headers, 'content-length': Buffer.byteLength(body) };
        delete headers['content-encoding'];
        res.writeHead(proxyRes.statusCode, headers);
        res.end(body);
      });
      return;
    }
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    if (type.includes('text/event-stream')) res.flushHeaders();
    proxyRes.pipe(res);
  });

  proxy.on('error', (err, req, res) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'worker_unavailable', detail: err.code ?? err.message }));
  });

  function accountCount(uid) {
    try {
      const file = path.join(manager.userDataDir(uid), 'accounts.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data.accounts) ? data.accounts.length : 0;
    } catch {
      return 0;
    }
  }

  function checkLimits(req, uid, pathname) {
    for (const pattern of BLOCKED_PATTERNS) {
      if (pattern.test(pathname)) {
        return { status: 403, body: { error: 'channel_disabled', message: '该登录渠道已停用，请使用手机号密码或验证码登录' } };
      }
    }
    if (req.method === 'POST' && pathname === '/api/accounts/phone-login/save' && accountCount(uid) >= 1) {
      return { status: 403, body: { error: 'account_limit', message: '每个平台用户只能绑定一个游戏账号，请先删除现有账号' } };
    }
    // 上游多区服角色会新增账号条目，同样受 1 用户 1 账号硬限制。
    if (req.method === 'POST' && pathname === '/api/worlds/save-role') {
      return { status: 403, body: { error: 'account_limit', message: '每个平台用户只能绑定一个游戏账号，不支持保存多区服角色' } };
    }
    return null;
  }

  function workerFor(req, res, user) {
    const entry = manager.ensureRunning(user);
    if (!entry) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'quota_expired', message: '配额已到期，请联系管理员分配' }));
      return null;
    }
    if (entry.state !== 'running') {
      if (String(req.headers.accept || '').includes('text/html')) {
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '2' });
        res.end(STARTING_PAGE);
      } else {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '2' });
        res.end(JSON.stringify({ error: 'worker_starting' }));
      }
      return null;
    }
    return entry;
  }

  function forward(req, res, entry, payload) {
    const body = Buffer.from(JSON.stringify(payload));
    proxy.web(req, res, {
      target: `http://127.0.0.1:${entry.port}`,
      buffer: Readable.from(body),
      headers: { 'accept-encoding': 'identity', 'content-length': String(body.length) },
    });
  }

  async function handle(req, res, user, pathname) {
    // 顶层访问控制台一律套 shell（含退出/修改密码/配额顶栏），不再强依赖 sec-fetch-dest。
    // 仅排除 shell 自身的 iframe 取控制台：现代浏览器看 dest=iframe；不发 Sec-Fetch 头的
    // 客户端看 Referer 是否为 /platform/shell，两者都识别不了才会重定向，避免嵌套循环。
    if (req.method === 'GET' && pathname === '/' && String(req.headers.accept || '').includes('text/html')) {
      const dest = req.headers['sec-fetch-dest'];
      let shellFrame = dest === 'iframe';
      if (!shellFrame && !dest) {
        try { shellFrame = new URL(String(req.headers.referer || '')).pathname === '/platform/shell'; } catch {}
      }
      if (!shellFrame && dest !== 'empty') return redirect(res, '/platform/shell');
    }
    if (req.method === 'GET' && pathname === '/api/capture') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(CAPTURE_IDLE_STATE));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/accounts/export') {
      let payload;
      try { payload = await readJsonBody(req, 64 * 1024); }
      catch { return sendJson(res, 400, { error: 'bad_file', message: '导出请求无效' }); }
      const entry = workerFor(req, res, user);
      if (!entry) return;
      req.__gwStripExport = true;
      forward(req, res, entry, { ...payload, includeSettings: true });
      return;
    }
    if (req.method === 'POST' && (pathname === '/api/accounts/import/preview' || pathname === '/api/accounts/import')) {
      let payload;
      try { payload = await readJsonBody(req, TRANSFER_MAX_BYTES + 1024); }
      catch { return sendJson(res, 400, { error: 'bad_file', message: '文件不是有效 JSON 或超过 10 MB' }); }
      let rewritten;
      try { rewritten = buildSettingsImport(manager.userDataDir(user.id), payload); }
      catch (error) { return sendJson(res, error.status ?? 500, { error: error.error ?? 'import_failed', message: error.message }); }
      const entry = workerFor(req, res, user);
      if (!entry) return;
      forward(req, res, entry, rewritten);
      return;
    }
    const blocked = checkLimits(req, user.id, pathname);
    if (blocked) {
      res.writeHead(blocked.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(blocked.body));
      return;
    }
    const entry = workerFor(req, res, user);
    if (!entry) return;
    proxy.web(req, res, { target: `http://127.0.0.1:${entry.port}`, headers: { 'accept-encoding': 'identity' } });
  }

  return { handle, accountCount };
}