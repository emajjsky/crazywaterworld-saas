import fs from 'node:fs';
import path from 'node:path';

export const TRANSFER_MAX_BYTES = 10 * 1024 * 1024;
const PORTABLE_KEYS = ['id', 'label', 'url', 'login', 'loginFrameHex', 'source', 'capturedAt', 'addedAt', 'lastSeen'];

function fail(status, error, message) {
  throw Object.assign(new Error(message), { status, error });
}

// 导出只保留挂机配置；凭证、实名、角色资料一律不出网关。
export function stripExportDocument(document) {
  if (!document || !Array.isArray(document.accounts)) return document;
  return {
    format: document.format, version: 1, exportedAt: document.exportedAt, includeSettings: true,
    accounts: document.accounts.map((row) => ({ settings: row?.settings ?? null })),
  };
}

// 界面文案改为「导入/导出配置」：HTML 里是渲染后的原文，JS 包里是 Unicode 转义。
export function renameTransferLabels(text) {
  return text
    .replaceAll('\\u5BFC\\u5165\\u8D26\\u53F7', '\\u5BFC\\u5165\\u914D\\u7F6E')
    .replaceAll('\\u5BFC\\u51FA\\u8D26\\u53F7', '\\u5BFC\\u51FA\\u914D\\u7F6E')
    .replaceAll('已导入账号', '\u0000cw-keep\u0000')
    .replaceAll('「导入账号」恢复备份', '「导入配置」套用挂机配置')
    .replaceAll('导入账号', '导入配置')
    .replaceAll('导出账号', '导出配置')
    .replaceAll('\u0000cw-keep\u0000', '已导入账号');
}

function settingsFromDocument(document) {
  const rows = document?.accounts;
  if (!document || typeof document !== 'object' || !Array.isArray(rows) || !rows.length) {
    fail(400, 'bad_file', '请选择本控制台导出的配置文件');
  }
  const row = rows.find((item) => item && typeof item === 'object' && item.settings && typeof item.settings === 'object');
  if (!row) fail(400, 'bad_file', '文件中没有挂机配置，请选择「导出账号及配置」生成的文件');
  return row.settings;
}

// 导入重写为「把文件中的配置套用到本人已有账号」，账号行只从本机数据构建，文件里的任何凭证都不会进入 worker。
export function buildSettingsImport(userDataDir, payload) {
  const settings = settingsFromDocument(payload?.document);
  let store;
  try {
    store = JSON.parse(fs.readFileSync(path.join(userDataDir, 'accounts.json'), 'utf8'));
  } catch {
    store = null;
  }
  const accounts = Array.isArray(store?.accounts) ? store.accounts : [];
  if (!accounts.length) fail(403, 'account_required', '请先绑定游戏账号，再导入配置');
  const target = accounts.find(account => account.id === store.activeId) ?? accounts[0];
  return {
    document: {
      format: 'crazywaterworld-accounts', version: 1, includeSettings: true,
      activeId: target.id,
      accounts: [{ ...Object.fromEntries(PORTABLE_KEYS.map(key => [key, target[key] ?? null])), settings }],
    },
    token: payload.token,
    confirm: payload.confirm,
  };
}
