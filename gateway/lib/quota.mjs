const DAY_MS = 86400000;

export function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10);
}

export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function isQuotaValid(user, now = Date.now()) {
  return Boolean(user.enabled && user.expiresOn && beijingDay(now) <= user.expiresOn);
}

export function remainingDays(user, now = Date.now()) {
  if (!user.expiresOn) return 0;
  const today = beijingDay(now);
  if (today > user.expiresOn) return 0;
  return Math.round((Date.parse(`${user.expiresOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS) + 1;
}

export function grantDays(user, days, now = Date.now()) {
  const today = beijingDay(now);
  const base = user.expiresOn && user.expiresOn >= today ? user.expiresOn : addDays(today, -1);
  user.expiresOn = addDays(base, days);
  return user.expiresOn;
}

export function msUntilNextBeijingMidnight(now = Date.now()) {
  const shifted = now + 8 * 3600000;
  return DAY_MS - (shifted % DAY_MS);
}