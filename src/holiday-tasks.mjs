// 双旦的通用子活动与其他节日共用协议，不能仅凭子类型放行。
export const holidayTasks = {
  holidayFood: [21, '美食盛宴（做菜互助）'],
  holidayFoodReward: [21, '美食盛宴 · 积分领奖'],
  holidayBingo: [18, '九宫格 · 连线与全清领奖'],
  holidaySign: [11, '每日签到'],
  holidayActive: [11, '活跃度奖励'],
  holidayCharge: [13, '每日累充 · 仅领已达标奖励'],
  holidayDeal: [6, '每日特惠 · 仅领零元档'],
  holidayWishGift: [10, '星愿与盛宴免费礼包'],
  holidayKoi: [20, '双旦礼遇 · 免费抽号'],
  holidaySocks: [0, '种袜得礼 · 优先种植'],
  holidayMerge: [31, '圣诞派对 · 自动合成与解锁'],
  holidayHarvest: [31, '圣诞派对 · 工坊采摘篮订单优先'],
  holidayHat: [31, '圣诞派对 · 圣诞帽换饼干'],
  holidayBasket: [31, '圣诞派对 · 使用采摘篮'],
  holidayAtlas: [31, '圣诞派对 · 圣诞清单'],
  holidayTickets: [19, '圣诞星愿 · 使用圣诞礼券'],
  holidayScore: [19, '圣诞星愿 · 积分奖励'],
};
export const holidayKeys = Object.keys(holidayTasks);
export const holidayBoardKeys = ['holidayMerge', 'holidayHat', 'holidayBasket'];
export const isHoliday = row => ['双旦活动', '2026双旦活动'].includes(row?.type);
export const sockId = '活动26双旦_圣诞袜';
export const basketId = '活动26双旦_采摘篮';
export const ticketId = '活动26双旦_抽奖券';
export const seedId = '活动26双旦_圣诞种子';
export function holidaySub(row, key, now, windowOf) {
  if (!isHoliday(row)) return null;
  const type = holidayTasks[key][0];
  const candidates = type ? (row.subActivity ?? []).filter(s => s.subActivityType === type)
    : (row.limitTimeItem ?? []).filter(s => s.item === '2026双旦活动' || s.item === sockId);
  if (!type && !candidates.length) candidates.push(row);
  const live = candidates.filter(s => {
    const window = windowOf(row, s);
    return window && window.startTime <= now && now < window.endTime;
  });
  return live.length === 1 ? live[0] : null;
}
