import { isRiverId, riverTasks } from './river-period.mjs';

// Activity gates preserve the saved action switches across periods.
const feastFields = [
  { key: 'feast.strategy', label: '做菜策略', kind: 'choice', options: { final: '先做每日推荐，最后一天做完（推荐）', today: '只做当日推荐', all: '全部制作' }, help: '系统按北京时间和美食盛宴的结束时间判断最后一天，在允许的菜谱中优先选取总积分最高的组合。' },
  { key: 'feast.reserve', label: '做菜保留食材', kind: 'number', help: '每种食材分别保留，做菜和赠送都不会动用这部分库存。' },
  { key: 'feast.ask', label: '自动求助食材', help: '优先求助能补齐推荐菜的食材，并自动领取盟友送来的食材。' },
  { key: 'feast.gift', label: '自动赠送食材', help: '仅响应本盟的活动求助。默认只送给指定盟友，名单为空时不赠送。' },
  { key: 'feast.giftReserve', label: '协助食材保留', kind: 'number', help: '日常赠送时，每种食材至少保留该数量，且不动用能做菜的材料。' },
  { key: 'feast.target', label: '赠送对象', kind: 'choice', options: { selected: '指定盟友', all: '任意盟友' } },
  { key: 'feast.memberIds', label: '盟友角色 ID', kind: 'ids', help: '多个角色 ID 请用逗号分隔。名单为空时不赠送。' },
  { key: 'feast.surplus', label: '最后一天赠送剩余食材', help: '只在活动最后一天的指定时间后放宽协助保留量。系统仍会保留做菜所需的食材和做菜保留量。' },
  { key: 'feast.giftTime', label: '全部赠送时间（北京时间）', kind: 'time' },
].map(field => ({ ...field, taskKeys: ['holidayFood'] }));

export const activityAutomationFields = [
  { key: 'schedule.holidayFood', label: '美食盛宴（做菜互助）', taskKeys: ['holidayFood'], fields: feastFields },
  { key: 'merchant.enabled', label: '海商王', taskKeys: ['merchantTrade', 'merchantRewards', 'tradeTasks'] },
  { key: 'weekOrder.enabled', label: '不差钱商人', taskKeys: ['weekOrderSubmit', 'weekOrderFinal'] },
  { key: 'heroRaid.enabled', label: '超凡英雄活动', taskKeys: ['heroRaid.enabled'] },
  { key: 'guildShip.enabled', label: '联盟商船', taskKeys: ['guildShip.enabled'] },
  { key: 'activityAutomation.weekPass', label: '勇士战令', taskKeys: ['weekPass'] },
  { key: 'activityAutomation.weekCharge', label: '累计充值', taskKeys: ['weekCharge'] },
  { key: 'activityAutomation.weekHeroStar', label: '英雄升星', taskKeys: ['weekHeroStar'] },
  { key: 'activityAutomation.weekLottery', label: '幸运转盘', taskKeys: ['weekGift', 'weekTimes', 'weekLotterySpin'] },
  { key: 'activityAutomation.weekChip', label: '芯片活动', taskKeys: ['weekChipFree'] },
  { key: 'activityAutomation.weekUnique', label: '周翻牌', taskKeys: ['weekUniqueFree'] },
  { key: 'activityAutomation.compass', label: '龙王罗盘', taskKeys: ['compassSpin', 'compassReward'] },
  { key: 'activityAutomation.edict', label: '酆都法旨', taskKeys: ['edict', 'edictPass'] },
  { key: 'activityAutomation.evilExpel', label: '驱邪除祟', taskKeys: ['evilExpel'] },
  { key: 'activityAutomation.festivalDaily', label: '每日签到与活跃', taskKeys: ['festivalSign', 'festivalActive', 'festivalActiveRewards'] },
  { key: 'activityAutomation.festivalGifts', label: '每日免费礼包', taskKeys: ['festivalGifts', 'festivalFreeGift', 'compassDaily', 'compassAdGift'] },
  { key: 'activityAutomation.river', label: '走江踏浪', taskKeys: riverTasks, fields: [
    { key: 'river.enabled', label: '自动走江活动', taskKeys: [], help: '与领奖独立。账号挂机期间，后台会自动开局、续局和逐步推演；关闭网页不影响运行。' },
    { key: 'river.multiplier', label: '使用倍率', kind: 'multiplier', taskKeys: [], help: '新局按所选倍率开启。未达十倍门槛时先用一倍；已有一倍局继续完成，不会自动接管超出所选倍率的对局。' },
    { key: 'river.reserve', label: '保留能量饮料', kind: 'number', taskKeys: [], help: '系统只使用超出保留量的饮料，余量不足一步时会等待恢复。' },
    { key: 'river.allowItems', label: '允许使用走江道具', taskKeys: [], help: '只有普通走法都无法守住防线时，系统才会尝试下方选中的道具。' },
    { key: 'river.ice', label: '冰冻符', parent: 'river.allowItems', taskKeys: [] },
    { key: 'river.fire', label: '火焰符', parent: 'river.allowItems', taskKeys: [] },
    { key: 'schedule.riverPass', label: '领取达标战令奖励', taskKeys: ['riverPass'], help: '系统只领取已解锁档位，不会购买战令。' },
    { key: 'schedule.riverHelp', label: '领取免费及广告助力', taskKeys: ['riverHelp'], help: '系统只领取本期开放的免费和可用广告礼包，不购买体力。' },
    { key: 'schedule.riverScore', label: '领取独立积分奖励', taskKeys: ['riverScore'], help: '仅在本期存在独立积分奖励表时生效，战令另行领取。' },
    { key: 'schedule.snowballFree', label: '兼容旧版免费领奖', taskKeys: ['snowballFree', 'riverHelp', 'riverScore'], help: '此旧开关仅用于保留历史选择。关闭后，系统按上方的细项执行。' },
  ] },
  { key: 'activityAutomation.newbie', label: '新手七日登录', taskKeys: ['newbieLogin'] },
  { key: 'activityAutomation.beauty', label: '海上风采大赛', taskKeys: ['beautyVotes', 'beautyGift'], fields: [
    { key: 'schedule.beautyVotes', label: '每天投给当前最高票选手', taskKeys: ['beautyVotes'],
      help: '限时活动，每天投够3票即停；已投票数计入目标，同票按编号升序选择。' },
    { key: 'schedule.beautyGift', label: '领取每日投票礼包', taskKeys: ['beautyGift'],
      help: '活动开放期间，当天累计投够3票后领取一次；与自动投票分别控制。' },
  ] },
  { key: 'activityAutomation.fish', label: '钓鱼图鉴', taskKeys: ['fishBook'] },
  { key: 'activityAutomation.vip', label: 'VIP 每日奖励', taskKeys: ['vipDaily'] },
  { key: 'activityAutomation.pirates', label: '海盗战报奖励', taskKeys: ['campaignReports', 'battleReportRewards'] },
  { key: 'activityAutomation.openRank', label: '开服冲榜', taskKeys: ['openRankRewards', 'pirateRankRewards', 'warRankRewards'] },
];

export const activityAutomationSettingFields = activityAutomationFields.flatMap(control => [control, ...(control.fields ?? [])]);

export const activityAutomationDefaults = Object.fromEntries(activityAutomationFields
  .filter(field => field.key.startsWith('activityAutomation.')).map(field => [field.key.split('.')[1], false]));

const controls = new Map(activityAutomationFields.map(field => [field.key, field]));
const taskControls = new Map(activityAutomationFields.flatMap(field => field.taskKeys.map(key => [key, field])));
const weeklyControls = {
  1: 'activityAutomation.weekPass', 2: 'activityAutomation.weekCharge', 3: 'activityAutomation.weekHeroStar',
  4: 'activityAutomation.weekLottery', 5: 'weekOrder.enabled',
  6: 'activityAutomation.weekChip', 7: 'activityAutomation.weekUnique',
};
const linkageControls = {
  6: 'activityAutomation.festivalGifts', 10: 'activityAutomation.festivalGifts', 11: 'activityAutomation.festivalDaily',
  28: 'activityAutomation.compass', 29: 'activityAutomation.edict', 30: 'activityAutomation.evilExpel',
};

export function activityAutomationControl(row) {
  if (!row || typeof row !== 'object') return null;
  const source = row.sourceId ?? row.id;
  const id = typeof source === 'string' ? source : '';
  if (isRiverId(id)) return controls.get('activityAutomation.river');
  if (id === 'merchant') return controls.get('merchant.enabled');
  if (id === 'guildShip') return controls.get('guildShip.enabled');
  if (id === 'hero-raid' || id.startsWith('hero-raid:') || row.type === 'heroRaid') return controls.get('heroRaid.enabled');
  if (row.weekType != null) return controls.get(weeklyControls[row.weekType]) ?? null;
  if (id === 'rich-merchant') return controls.get('weekOrder.enabled');
  if (id.startsWith('weekly:')) return controls.get(weeklyControls[id.split(':')[1]]) ?? null;
  if (id.startsWith('linkage:')) return controls.get(linkageControls[id.split(':').at(-1)]) ?? null;
  if (id.startsWith('newbie:')) return controls.get('activityAutomation.newbie');
  if (id === 'openrank' || id.startsWith('openrank:')) return controls.get('activityAutomation.openRank');
  const key = { beauty: 'beauty', fish: 'fish', vip: 'vip', pirates: 'pirates' }[id];
  return key ? controls.get('activityAutomation.' + key) : null;
}

function controlEnabled(settings, key) {
  const [group, field] = key.split('.');
  const value = settings?.[group]?.[field];
  return ['heroRaid.enabled', 'guildShip.enabled'].includes(key) ? value === true : value !== false;
}

export function weeklyActivityEnabled(settings, type) {
  const key = weeklyControls[type];
  return !key || controlEnabled(settings, key);
}

const supplyTypes = [4, 6, 7];

export function activityTaskEnabled(settings, key) {
  if (key === 'weekSupplyFree') return settings?.schedule?.weekSupplyFree === true || supplyTypes.some(type => weeklyActivityEnabled(settings, type));
  const control = taskControls.get(key);
  return !control || controlEnabled(settings, control.key);
}

export function activityTaskBlocker(settings, key) {
  if (activityTaskEnabled(settings, key)) return null;
  if (key === 'weekSupplyFree') return supplyTypes.map(type => controls.get(weeklyControls[type]).label).join('、') + '均已关闭';
  return taskControls.get(key).label;
}

export function activityProductionEnabled(settings, source) {
  if (source === 'petAdvance') return !settings || !!(settings.loop?.world && settings.pet?.enabled && settings.pet.advance);
  if (source === 'petFeed') return !settings || !!(settings.loop?.world && settings.pet?.enabled && settings.pet.feed);
  if (source === 'merchant') return controlEnabled(settings, 'weekOrder.enabled');
  if (source === 'heroRaid') return settings?.heroRaid?.enabled !== false;
  return true;
}
