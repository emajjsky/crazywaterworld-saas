// 新协议将海商王从全量活动中拆出。undefined 表示与海商王无关，null 表示明确清空。
export function merchantWindowPush(name, body) {
  if (name !== 'SCTradeOpen' && !(name === 'SCAllActivity' && body && 'trade' in body)) return undefined;
  const { period, startTime, endTime } = body?.trade ?? {};
  if (![period, startTime, endTime].every(value => Number.isSafeInteger(value) && value > 0) || endTime <= startTime) return null;
  return { period, startTime, endTime };
}
