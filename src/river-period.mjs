// 新版 SCAllActivity.snowball 是独立期次，不是 WeekInfo 的周活动类型。
// 旧版仍可能只发子活动 27。两条路径共用设置，但新期次优先，不能跨期提交。
export const riverTasks = ['riverScore', 'riverPass', 'riverHelp', 'snowballFree'];
export const riverId = row => `river:${row.period}:${row.startTime}`;
export const isRiverId = id => id === 'river' || /^river:\d+:\d+$|^linkage:\d+:27$/.test(id);

export function riverPeriod(value) {
  const { period, startTime, endTime } = value ?? {};
  if (![period, startTime, endTime].every(n => Number.isSafeInteger(n) && n > 0) || endTime <= startTime) return null;
  return { period, startTime, endTime };
}

export function openRiverPeriod(client, now) {
  const row = riverPeriod(client?.riverWindow);
  return row && row.startTime <= now && now < row.endTime ? row : null;
}

// 周期榜使用期次，旧联动日榜仍使用原活动 ID。请求仅用于读取榜单。
export function riverRank(row) {
  return { key: 'activity:' + row.period + ':9', label: '走江踏浪累计榜', kind: 'festival',
    activityId: String(row.period), type: 9, scoreLabel: '积分' };
}
