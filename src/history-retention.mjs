const DAY_MS = 86400000;
const BEIJING_OFFSET_MS = 8 * 3600000;

// 保留北京时间今天至六天前的数据。
export function historyCutoff(now = Date.now()) {
  return (Math.floor((now + BEIJING_OFFSET_MS) / DAY_MS) - 6) * DAY_MS - BEIJING_OFFSET_MS;
}

export function untilNextHistoryDay(now = Date.now()) {
  return DAY_MS - (now + BEIJING_OFFSET_MS) % DAY_MS;
}
