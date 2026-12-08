import fs from 'node:fs';
import path from 'node:path';
import { addDays, beijingDay, remainingDays } from './quota.mjs';

export function quotaForAccount(accountQuotas, accountId, now = Date.now()) {
  const quota = Object.hasOwn(accountQuotas ?? {}, accountId) ? accountQuotas[accountId] : null;
  return {
    assigned: Boolean(quota),
    days: quota?.days ?? null,
    expiresOn: quota?.expiresOn ?? null,
    remainingDays: remainingDays(quota ?? {}, now),
    valid: Boolean(quota && beijingDay(now) <= quota.expiresOn),
  };
}

export function accountQuotaSummary(user, accounts, now = Date.now()) {
  const quotas = accounts.map(account => quotaForAccount(user.accountQuotas, account.id, now));
  return {
    availableDays: user.availableDays ?? 0,
    assignedAccounts: quotas.filter(quota => quota.assigned).length,
    activeAccounts: user.enabled ? quotas.filter(quota => quota.valid).length : 0,
    totalAccounts: accounts.length,
  };
}

export function syncAccountQuotas(user, dataDir, { saveUser, now = Date.now() }) {
  let accounts = [];
  try {
    const document = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'));
    accounts = Array.isArray(document.accounts)
      ? document.accounts.filter(row => typeof row?.id === 'string' && row.url && row.login)
      : [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (!Number.isSafeInteger(user.availableDays)) {
    const accountQuotas = { ...user.accountQuotas };
    const days = remainingDays(user, now);
    if (user.expiresOn) {
      for (const account of accounts) {
        if (!Object.hasOwn(accountQuotas, account.id)) {
          accountQuotas[account.id] = {
            days, expiresOn: user.expiresOn, allocatedAt: now, by: '旧版用户额度迁移',
          };
        }
      }
    }
    saveUser(user.id, { accountQuotas, availableDays: accounts.length ? 0 : days });
  }

  const file = path.join(dataDir, 'account-quotas.json');
  const content = JSON.stringify({ enabled: user.enabled, availableDays: user.availableDays ?? 0, accounts: user.accountQuotas ?? {} });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let existing;
  try { existing = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (content !== existing) {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, file);
  }
  return accounts;
}

export function validQuotaDays(days) {
  return Number.isInteger(days) && days >= 1 && days <= 3650;
}

export function assignAccountDays(user, accountId, days, by, now = Date.now()) {
  const key = accountId;
  const accountQuotas = user.accountQuotas ?? {};
  if (Object.hasOwn(accountQuotas, key)) {
    throw Object.assign(new Error('该游戏角色的额度已经分配，不能修改或再次分配'), { status: 409, code: 'quota_locked' });
  }
  if (!validQuotaDays(days)) {
    throw Object.assign(new Error('天数需为 1–3650 的整数'), { status: 400, code: 'bad_days' });
  }
  if (days > user.availableDays) {
    throw Object.assign(new Error('可分配天数不足'), { status: 409, code: 'insufficient_days' });
  }
  const quota = { days, expiresOn: addDays(beijingDay(now), days - 1), allocatedAt: now, by };
  return { accountQuotas: { ...accountQuotas, [key]: quota }, availableDays: user.availableDays - days };
}
