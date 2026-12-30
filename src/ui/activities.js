// Each activity owns a tab; task preferences remain scoped to the account.
let activitiesVersion = 0;
let activityExpiryTimer;
let activitiesData = null;
let activitiesAccount = null;
let activitiesReceivedAt = 0;
let selectedActivity = null;
let activityGroupSignature = '';
let discoveryVersion = 0;
// 只在当前页面暂存相邻两份快照；切号、换期、对局结束均不可继承。
let riverReview = null;
let riverNotice = null;
let riverBatch = null;
const activitySelections = new Map();
const pendingActivities = new Set();
const activityTaskEdits = new Map();
const expandedActivityGroups = new Map();
let merchantSettingsData = null, merchantSettingsOwner = null, merchantSettingsVersion = 0;
let merchantSettingsStatus = '';
const savingMerchantSettings = new Set();
let heroRaidSettingsData = null, heroRaidSettingsOwner = null, heroRaidSettingsVersion = 0;
let heroRaidSettingsStatus = '';
const savingHeroRaidSettings = new Set();
let seaMerchantSettingsData = null, seaMerchantSettingsOwner = null, seaMerchantSettingsVersion = 0;
let seaMerchantSettingsStatus = '';
const savingSeaMerchantSettings = new Set();
let merchantManualOwner = null;
let guildShipSettingsData = null, guildShipSettingsOwner = null, guildShipSettingsVersion = 0;
let guildShipSettingsStatus = '';
const savingGuildShipSettings = new Set();
let activityAutomationData = null, activityAutomationOwner = null, activityAutomationVersion = 0;
let activityAutomationStatus = '';
const savingActivityAutomation = new Set();
const weekChipMessages = new Map();

bindConsoleSlice('activities', { activitiesData, activitiesAccount, activitiesReceivedAt, selectedActivity, merchantSettingsData, merchantSettingsOwner, merchantSettingsStatus, heroRaidSettingsData, heroRaidSettingsOwner, heroRaidSettingsStatus, seaMerchantSettingsData, seaMerchantSettingsOwner, seaMerchantSettingsStatus, guildShipSettingsData, guildShipSettingsOwner, guildShipSettingsStatus, activityAutomationData, activityAutomationOwner, activityAutomationStatus }, state => {
  activitiesData = state.activitiesData;
  activitiesAccount = state.activitiesAccount;
  activitiesReceivedAt = state.activitiesReceivedAt;
  selectedActivity = state.selectedActivity;
  merchantSettingsData = state.merchantSettingsData;
  merchantSettingsOwner = state.merchantSettingsOwner;
  merchantSettingsStatus = state.merchantSettingsStatus;
  heroRaidSettingsData = state.heroRaidSettingsData;
  heroRaidSettingsOwner = state.heroRaidSettingsOwner;
  heroRaidSettingsStatus = state.heroRaidSettingsStatus;
  seaMerchantSettingsData = state.seaMerchantSettingsData;
  seaMerchantSettingsOwner = state.seaMerchantSettingsOwner;
  seaMerchantSettingsStatus = state.seaMerchantSettingsStatus;
  guildShipSettingsData = state.guildShipSettingsData;
  guildShipSettingsOwner = state.guildShipSettingsOwner;
  guildShipSettingsStatus = state.guildShipSettingsStatus;
  activityAutomationData = state.activityAutomationData;
  activityAutomationOwner = state.activityAutomationOwner;
  activityAutomationStatus = state.activityAutomationStatus;
});

function isGuildShipActivity(row) {
  return (row.sourceId ?? row.id) === 'guildShip';
}

function isSeaMerchantActivity(row) {
  return (row.sourceId ?? row.id) === 'merchant';
}

function isRiverActivity(row) {
  const id = row.sourceId ?? row.id;
  return id === 'river' || /^river:\d+:\d+$|^linkage:\d+:27$/.test(id);
}

function isHeroRaidActivity(row) {
  const id = row.sourceId ?? row.id;
  return id === 'hero-raid' || id.startsWith('hero-raid:') || row.type === 'heroRaid';
}

function activityNow() {
  return activitiesData?.serverNow ? activitiesData.serverNow + (Date.now() - activitiesReceivedAt) / 1000 : Date.now() / 1000;
}

const activityKinds = {
  limited: { tag: '限时', group: '限时活动' },
  weekly: { tag: '周期', group: '周期活动' },
  permanent: { tag: '常驻', group: '常驻活动' },
};

const activityStates = { upcoming: '未开放活动', ended: '已结束', unknown: '时间待确认' };

function activityLifecycle(row) {
  if (row.settingsOnly) return (isSeaMerchantActivity(row) || isRiverActivity(row)) ? 'unknown' : 'upcoming';
  if (row.kind === 'permanent') return 'active';
  const now = activityNow();
  if (row.startTime > 0 && row.endTime > 0 && row.endTime <= row.startTime) return 'unknown';
  if (row.endTime > 0 && row.endTime <= now) return 'ended';
  if (row.startTime > now && row.endTime > row.startTime) return 'upcoming';
  if (row.observed === false || row.lifecycle === 'unknown') return 'unknown';
  if (row.endTime > now) return 'active';
  return row.lifecycle || 'unknown';
}

function activityDate(time) {
  return time > 0 ? new Date(time * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '待确认';
}

function activityTimeLabel(row) {
  if (row.settingsOnly && (isSeaMerchantActivity(row) || isRiverActivity(row))) return activitiesData && !activitiesData.catalogOnly ? '尚未收到本期时间' : '开放状态待同步';
  if (row.settingsOnly) return activitiesData && !activitiesData.catalogOnly ? '当前未开放' : '连接后读取活动状态';
  const state = activityLifecycle(row);
  if (state === 'upcoming') return activityDate(row.startTime) + ' 开始';
  if (state === 'ended') return activityDate(row.endTime) + ' 结束';
  if (state === 'unknown') return '开放状态待同步';
  return activityRemaining(row.endTime);
}

function activityGroupOpen(state) {
  return expandedActivityGroups.get(current)?.has(state) ?? false;
}

// Arrow keys follow the visible activities and skip collapsed groups.
function activityRows() {
  const rows = [...(activitiesData?.activities || [])];
  if (current && !rows.some(row => row.weekType === 5)) {
    rows.push({ id: 'rich-merchant', name: '不差钱商人', kind: 'weekly', weekType: 5, settingsOnly: true, taskKeys: [] });
  }
  if (current && !rows.some(isHeroRaidActivity)) {
    rows.push({ id: 'hero-raid', name: '超凡英雄活动', kind: 'weekly', settingsOnly: true, taskKeys: [] });
  }
  if (current && !rows.some(row => isSeaMerchantActivity(row) && (!row.sourceId || activitiesData?.catalogOnly || activityLifecycle(row) !== 'ended'))) {
    rows.push({ id: 'merchant', name: '海商王', kind: 'weekly', settingsOnly: true, taskKeys: [] });
  }
  if (current && !rows.some(row => isRiverActivity(row) && activityLifecycle(row) !== 'ended')) {
    rows.push({ id: 'river', name: '走江踏浪', kind: 'weekly', settingsOnly: true,
      automation: { key: 'activityAutomation.river' }, taskKeys: [] });
  }
  if (current && !rows.some(isGuildShipActivity)) {
    rows.push({ id: 'guildShip', name: '联盟商船', kind: 'limited', settingsOnly: true, taskKeys: [] });
  }
  const order = Object.keys(activityKinds);
  const states = ['active', 'upcoming', 'ended', 'unknown'];
  return rows.sort((a, b) => states.indexOf(activityLifecycle(a)) - states.indexOf(activityLifecycle(b))
    || order.indexOf(a.kind) - order.indexOf(b.kind) || (a.group || '').localeCompare(b.group || '')
    || (activityLifecycle(a) === 'ended' ? (b.endTime ?? 0) - (a.endTime ?? 0) : (a.startTime ?? 0) - (b.startTime ?? 0)));
}

function activityBadge(kind, badge = el('span')) {
  badge.className = (badge.className + ' activity-badge ' + kind).trim();
  badge.textContent = activityKinds[kind].tag;
  return badge;
}

function activityRemaining(endTime) {
  if (!endTime) return '长期开放';
  const minutes = Math.max(1, Math.ceil((endTime - activityNow()) / 60));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60);
  return '剩余 ' + (days ? days + ' 天 ' + hours + ' 小时' : hours ? hours + ' 小时 ' + minutes % 60 + ' 分' : minutes + ' 分钟');
}

function paintActivityTime(node, endTime) {
  node.textContent = activityRemaining(endTime);
  node.classList.toggle('soon', Boolean(endTime) && endTime - activityNow() < 86400);
}

function activitySettingsKind(row) {
  if (!row) return null;
  if (row.weekType === 5) return 'week-order';
  if (isHeroRaidActivity(row)) return 'hero-raid';
  if (isSeaMerchantActivity(row)) return 'merchant';
  if (isRiverActivity(row)) return 'river';
  if (isGuildShipActivity(row)) return 'guild-ship';
  return 'automation:' + row.id;
}

function editingActivitySettings(section) {
  return section?.dataset.account === current && section.contains(document.activeElement);
}

function renderActivityTabs(provisional = false) {
  const rows = activityRows(), tabs = clear($('activity-tabs'));
  activityGroupSignature = rows.map(row => row.id + ':' + activityLifecycle(row)).join('|');
  const visible = rows.filter(row => activityLifecycle(row) === 'active' || activityGroupOpen(activityLifecycle(row)));
  // A live instance can replace the settings-only placeholder while its form is
  // being edited. Keep the same configuration selected across that transition.
  const editing = $('activities-list').querySelector('.activity-settings');
  if (!visible.some(row => row.id === selectedActivity) && editingActivitySettings(editing)) {
    const replacement = visible.find(row => activitySettingsKind(row) === editing.dataset.kind);
    if (replacement) setConsoleValue('activities', 'selectedActivity', replacement.id);
  }
  if (!visible.some(row => row.id === selectedActivity)) setConsoleValue('activities', 'selectedActivity', visible[0]?.id);
  if (!provisional) activitySelections.set(current, selectedActivity);
  const active = el('div', 'activity-current-tabs');
  tabs.appendChild(active);
  const containers = new Map([['active', active]]);
  for (const [state, label] of Object.entries(activityStates)) {
    const count = rows.filter(row => activityLifecycle(row) === state).length;
    if (!count) continue;
    const section = el('div', 'activity-state-group');
    const toggle = el('button', 'activity-state-toggle');
    toggle.type = 'button';
    toggle.dataset.activityGroup = state;
    toggle.setAttribute('aria-expanded', String(activityGroupOpen(state)));
    const content = el('div', 'activity-state-tabs');
    content.id = 'activity-group-' + state;
    content.hidden = !activityGroupOpen(state);
    toggle.setAttribute('aria-controls', content.id);
    toggle.append(el('span', null, label), el('span', 'dim', String(count)));
    toggle.onclick = () => {
      const expanded = expandedActivityGroups.get(current) || new Set();
      if (expanded.has(state)) expanded.delete(state); else expanded.add(state);
      expandedActivityGroups.set(current, expanded);
      renderActivityTabs();
      $('activity-tabs').querySelector('[data-activity-group=' + state + ']')?.focus();
    };
    section.append(toggle, content);
    tabs.appendChild(section);
    containers.set(state, content);
  }
  const groups = new Map();
  rows.forEach((row, index) => {
    const state = activityLifecycle(row), container = containers.get(state);
    const title = row.group || activityKinds[row.kind].group;
    if (title !== groups.get(state)) {
      groups.set(state, title);
      const heading = el('div', 'activity-group', title);
      heading.setAttribute('aria-hidden', 'true');
      container.appendChild(heading);
    }
    const button = el('button', 'activity-tab');
    button.type = 'button';
    button.id = 'activity-tab-' + index;
    button.dataset.activity = row.id;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(row.id === selectedActivity));
    button.setAttribute('aria-controls', 'activity-panel');
    button.tabIndex = row.id === selectedActivity ? 0 : -1;
    const head = el('span', 'activity-tab-head');
    head.append(el('span', 'activity-tab-name', row.name));
    if (state === 'active' && activitiesData?.status?.[row.id]?.ready) head.appendChild(el('span', 'activity-ready', activitiesData.status[row.id].badge));
    head.appendChild(activityBadge(row.kind));
    button.appendChild(head);
    const time = el('span', 'activity-tab-time', activityTimeLabel(row));
    if (state === 'active' && row.endTime) time.dataset.end = String(row.endTime);
    button.appendChild(time);
    button.onclick = () => selectActivity(row.id, true);
    button.onkeydown = event => {
      const position = visible.findIndex(item => item.id === row.id);
      const offsets = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1, Home: -position, End: visible.length - position - 1 };
      if (!(event.key in offsets)) return;
      event.preventDefault();
      selectActivity(visible[(position + offsets[event.key] + visible.length) % visible.length].id, true);
    };
    container.appendChild(button);
  });
  renderActivityDetail();
}

setInterval(() => {
  if (!activitiesData) return;
  const signature = activityRows().map(row => row.id + ':' + activityLifecycle(row)).join('|');
  if (signature !== activityGroupSignature) { renderActivityTabs(); return; }
  for (const node of document.querySelectorAll('#activity-tabs [data-end]')) paintActivityTime(node, Number(node.dataset.end));
}, 30000);

function selectActivity(id, focus = false) {
  if (riverBatch && riverBatch.id !== id) riverBatch.stop = true;
  const row = activityRows().find(item => item.id === id);
  const state = row && activityLifecycle(row);
  if (state && state !== 'active') {
    const expanded = expandedActivityGroups.get(current) || new Set();
    expanded.add(state);
    expandedActivityGroups.set(current, expanded);
  }
  setConsoleValue('activities', 'selectedActivity', id);
  activitySelections.set(current, id);
  ++discoveryVersion;
  renderActivityTabs();
  const tab = $('activity-tabs').querySelector('[aria-selected=true]');
  if (focus) tab?.focus();
  tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderActivityDetail() {
  const row = activityRows().find(item => item.id === selectedActivity);
  const panel = $('activity-panel');
  panel.hidden = !row;
  const box = $('activities-list');
  const previousSettings = box.querySelector('.activity-settings');
  const settingsKind = activitySettingsKind(row);
  panel.classList.toggle('guild-ship-panel', settingsKind === 'guild-ship');
  const saving = [savingMerchantSettings, savingHeroRaidSettings, savingSeaMerchantSettings, savingGuildShipSettings, savingActivityAutomation]
    .some(pending => pending.has(current));
  const keepSettings = !saving && previousSettings?.dataset.kind === settingsKind && editingActivitySettings(previousSettings);
  if (keepSettings) {
    // Leave the focused form attached in its original position. Recreating or
    // detaching it would lose uncommitted input, native change state and focus.
    for (const child of [...box.children]) if (child !== previousSettings) child.remove();
  } else clear(box);
  clear($('activities-order'));
  if (!row) return;
  panel.setAttribute('aria-labelledby', $('activity-tabs').querySelector('[aria-selected=true]').id);
  $('activity-title').textContent = row.group ? row.group + ' · ' + row.name : row.name;
  clear($('activity-kind')).appendChild(activityBadge(row.kind, isGuildShipActivity(row) ? component('ui-badge') : undefined));
  $('activity-end').textContent = row.settingsOnly ? activityTimeLabel(row) + '，可预先配置'
    : row.kind === 'permanent' ? '长期开放' : '开始 ' + activityDate(row.startTime) + ' · 结束 ' + activityDate(row.endTime) + '（北京时间）';
  if (row.rewardEndTime > row.endTime && row.endTime > 0) $('activity-end').textContent += ' · 奖励展示截至 ' + activityDate(row.rewardEndTime);
  const active = activityLifecycle(row) === 'active' && activitiesData && !activitiesData.catalogOnly;
  if (!keepSettings) {
    if (row.weekType === 5) renderMerchantSettings(box);
    if (isHeroRaidActivity(row)) renderHeroRaidSettings(box);
    if (isSeaMerchantActivity(row)) renderSeaMerchantSettings(box);
    if (isGuildShipActivity(row)) renderGuildShipSettings(box);
    if (row.weekType !== 5 && !isHeroRaidActivity(row) && !isSeaMerchantActivity(row) && !isGuildShipActivity(row)) renderActivityAutomation(box, row);
  }
  const settings = box.querySelector('.activity-settings');
  if (settings) {
    settings.dataset.account = current;
    settings.dataset.kind = settingsKind;
    settings.onfocusout = () => {
      // Let change/save handlers and the next focus target settle first.
      void Promise.resolve().then(() => {
        if (settings.parentElement === box && settings.dataset.account === current && !panel.contains(document.activeElement)) renderActivityDetail();
      });
    };
  }
  if (isRiverActivity(row)) {
    const input = active && activitiesData.status?.[row.id]?.boardInput;
    const running = riverBatch?.account === current && riverBatch.id === row.id;
    const auto = activityAutomationOwner === current && activityAutomationData?.settings?.['river.enabled'];
    const debug = el('details', 'activity-guide');
    debug.appendChild(el('summary', null, '手动推演与校准（仅供排查）'));
    if (auto && active) {
      const state = activitiesData.status?.[row.id];
      const bar = el('div', 'river-bar river-review'), refresh = smallButton('刷新战场');
      refresh.onclick = refreshActivities;
      bar.append(el('span', null, state?.riverRunning ? ('后台自动走江 · ' + (state.riverStatus || '等待调度'))
        : '自动走江已配置，账号开始挂机后执行。'), refresh);
      box.appendChild(bar);
    }
    if (running) {
      const run = riverBatch, bar = el('div', 'river-bar river-review');
      const stop = smallButton(run.stop ? '正在停止…' : '停止校准', true);
      stop.disabled = run.stop;
      stop.onclick = () => { run.stop = true; stop.disabled = true; stop.textContent = '正在停止…'; };
      bar.setAttribute('role', 'status');
      bar.append(el('span', null, run.message), stop);
      box.appendChild(bar);
    } else if (auto) {
      riverReview = null;
    } else if (input) renderRiverPlanner(debug, input, row);
    else if (active) {
      riverReview = null;
      const calibration = activitiesData.status?.[row.id]?.calibration;
      const section = el('section', 'river-planner'), header = el('div', 'river-bar');
      const refresh = smallButton('刷新战场');
      refresh.onclick = refreshActivities;
      header.append(el('strong', null, '走江网页校准'), refresh);
      section.appendChild(header);
      if (calibration?.action === 'start') {
        section.append(el('p', null, '当前角色没有进行中的对局。你可以在网页上开启 1 倍对局，不需要在电脑上打开游戏。'),
          riverCalibrationButton(row, calibration));
      } else section.appendChild(el('p', 'dim', calibration?.reason || '尚未读取到完整战场，请刷新活动并核对下方的进度提示。'));
      debug.appendChild(section);
    }
    if (active && !running && !auto) box.appendChild(debug);
    const replays = running ? [] : (activitiesData?.status?.[row.id]?.replays ?? []);
    for (const replay of replays) {
      const owner = current, bar = el('div', 'river-bar river-review');
      const name = replay.mode === 'auto' ? '后台挂机' : replay.mode === 'batch' ? '自动校准' : '单步校准';
      const save = smallButton('导出' + name + '回放');
      save.onclick = () => {
        if (owner === current && selectedActivity === row.id && activitiesData?.status?.[row.id]?.replays?.includes(replay)) {
          downloadRiverReplay(replay, name);
        }
      };
      bar.append(el('span', null, `最近${name} · 第 ${replay.frames[0].input.round} 回合起 · ${replay.message}`), save);
      box.appendChild(bar);
    }
    if (active && riverNotice?.account === current && riverNotice.id === row.id && !replays.some(r => r.message === riverNotice.message)) {
      box.appendChild(el('p', 'river-review', riverNotice.message));
    }
    const guide = el('details', 'activity-guide');
    guide.appendChild(el('summary', null, '走江冲分建议'));
    for (const tip of [
      '每次行动都有基础分，击杀奖励取决于目标的初始血量。当前排安全时，你可以优先击杀初始血量高、当前血量低的目标。',
      '你可以在开局时用李追远击破密卷和血瓷瓶，并在休息区留出空位。李追远升到二级、四级时，每轮的符纸数量分别增至两张、四张。',
      '秦璃的闪电能攻击整列敌人。你可以优先让她防守敌人密集的列，合成前要确认原来的列仍有人防守。',
      '单列即将失守时，火焰符可以清空整列；多列同时告急时，冰冻符可以为全队争取一轮输出。十倍模式也会消耗十倍的饮料和道具。',
      '后台会根据每一步的实际结果重新选择走法。自动领奖与自动走江互不影响，系统不会用钻石购买饮料。',
    ]) guide.appendChild(el('p', 'dim', tip));
    box.appendChild(guide);
  }
  if (row.settingsOnly) return;
  if (!activitiesData) return;
  if (!active) {
    const messages = { upcoming: '活动尚未开放。',
      ended: '本期活动已结束。',
      unknown: '活动开放状态待同步，连接后刷新可核对最新时间。' };
    box.appendChild(el('p', 'dim', messages[activityLifecycle(row)] || '连接后刷新活动状态。'));
    for (const task of (row.taskKeys || []).map(key => activitiesData.eventTasks.find(task => task.key === key)).filter(Boolean)) {
      if (row.weekType !== 5 && !isRiverActivity(row) && !isSeaMerchantActivity(row)) renderActivityTask(box, row, task);
    }
    return;
  }
  if (!isSeaMerchantActivity(row)) {
    for (const line of activitiesData.status?.[row.id]?.lines ?? []) box.appendChild(el('p', null, line));
  }
  if (row.taskKeys?.includes('holidaySign')) {
    box.appendChild(el('p', 'dim', '系统按北京时间判断签到和开奖。自动挂机只执行你单独开启的项目。'));
  }
  if (row.weekType === 4) {
    const lottery = activitiesData.lottery;
    box.appendChild(el('p', null, lottery ? '累计抽奖 ' + lottery.times + ' 次 · ' + (lottery.required == null ? '全部档位已领完' : '下一档 ' + lottery.required + ' 次' + (lottery.ready ? '（可领取）' : '')) : activitiesData.lotteryError ? '抽奖进度读取失败，详情见运行日志' : '暂无抽奖进度'));
  }
  if (row.weekType === 6) renderWeekChip(box, row);
  if (row.taskKeys?.includes('newbieLogin')) {
    const newbie = activitiesData.newbie;
    if (newbie) box.appendChild(el('p', null, '已登录 ' + newbie.loginDays + ' 天 · ' + (newbie.available.length ? '可领第 ' + newbie.available.join('、') + ' 天奖励' : '当前奖励已领完')));
  }
  const tasks = (row.taskKeys || []).map(key => activitiesData.eventTasks.find(task => task.key === key)).filter(Boolean);
  for (const task of tasks) {
    if (isSeaMerchantActivity(row)) continue;
    if (isRiverActivity(row) && (task.key === 'snowballFree' || (task.key === 'riverScore' && !activitiesData.status?.[row.id]?.hasScoreTiers))) continue;
    if (row.weekType === 5 && task.key === 'weekOrderSubmit') continue;
    renderActivityTask(box, row, task);
  }
  if (!tasks.length && row.weekType !== 5 && row.weekType !== 6 && !isHeroRaidActivity(row) && !isSeaMerchantActivity(row) && !isGuildShipActivity(row) && !row.automation) box.appendChild(el('p', 'dim', '当前活动暂未接入单次操作，可在游戏内参与。'));
  if (row.weekType === 5) renderActivityOrder();
}

// 每次确认只作用于弹窗打开时的角色和战场。只读推演与提交操作严格分离。
function riverCalibrationButton(row, calibration, session, best, batch = false) {
  const account = current, key = 'river:' + account;
  const start = calibration.action === 'start';
  const button = smallButton(start ? '1 倍开局' : batch ? '自动校准（最多 5 步）' : '只走一步（1 瓶）', false, !batch);
  const options = start ? null : JSON.stringify(session.options);
  const unavailable = () => current !== account || activitiesAccount !== account || selectedActivity !== row.id
    || !account || snapshot.connected !== true || snapshot.paused || disconnected.has(account) || !!riverBatch || $('tab-activities').classList.contains('hidden')
    || activitiesData?.catalogOnly || activityLifecycle(row) !== 'active' || pendingActivities.has(key)
    || activitiesData?.status?.[row.id]?.calibration !== calibration
    || (!start && (riverReview !== session || session.result?.best !== best || JSON.stringify(session.options) !== options));
  button.disabled = unavailable();
  button.onclick = () => {
    if (button.disabled || unavailable()) return;
    const label = accounts.find(item => item.id === account)?.title || account;
    const details = [el('p', null, '当前角色：' + label), el('p', null, start
      ? '系统将为这个角色开启真实的 1 倍对局，不会自动走棋、购买饮料或使用道具。'
      : `第 ${session.input.round} 回合：${best.action}。本次消耗 1 瓶饮料。坐标和伤害仍在校准中，实际结果可能与预测不同，甚至可能失守。`)];
    let reserve;
    if (batch) {
      const field = el('label', 'river-bar', '至少保留饮料（瓶）');
      reserve = Object.assign(el('input', 'river-reserve'), { type: 'number', min: '0', max: '50', step: '1', value: '0' });
      field.appendChild(reserve);
      details[1].textContent = `从第 ${session.input.round} 回合开始，第一步：${best.action}。本次最多走 5 步，最多使用 5 瓶饮料。每步重新推演，遇到未验证机制或预测不符即停。`;
      details.push(field, el('p', 'dim', '不会使用道具、购买饮料或另开一局。你可以随时停止后续步骤；已提交的动作无法撤销。'));
    }
    if (!start) details.push(el('p', 'dim', '服务器按角色保存最近 5 个连续单步和最近一轮自动校准回放，不包含登录信息。'));
    openConfirm(start ? '确认开启走江对局？' : batch ? '确认自动校准？' : '确认按建议走一步？', details, async () => {
      if (unavailable()) throw Error('角色或走江战场已变化，请刷新后重新确认');
      const keep = batch ? reserve.valueAsNumber : 0;
      if (batch && (!Number.isSafeInteger(keep) || keep < 0 || keep > 50 || keep >= session.input.stamina)) {
        throw Error('保留量必须是 0 至 50 之间的整数，且低于当前饮料数量');
      }
      const run = batch ? { account, id: row.id, stop: false, message: '正在核对第 1 步…' } : null;
      if (run) riverBatch = run;
      pendingActivities.add(key);
      riverNotice = null;
      try {
        renderActivityDetail();
        const payload = { activityId: row.id, key: calibration.key, action: calibration.action, confirm: true };
        if (!start) Object.assign(payload, { options: JSON.parse(options), suggestion: best.action, mode: batch ? 'batch' : 'single', reserve: keep });
        const submit = body => call('/api/activities/river/calibrate?account=' + encodeURIComponent(account), {
          method: 'POST', body: JSON.stringify(body),
        });
        let result = await submit(payload);
        if (run) {
          const canContinue = () => !run.stop && current === account && activitiesAccount === account && selectedActivity === row.id
            && !snapshot.paused && snapshot.connected === true && !disconnected.has(account) && activityLifecycle(row) === 'active'
            && !activitiesData?.catalogOnly && !$('tab-activities').classList.contains('hidden');
          for (let step = 1; step < 5 && result.next && result.steps === step; step++) {
            if (!canContinue()) break;
            run.message = result.message + ' 即将核对下一步…';
            renderActivityDetail();
            await new Promise(resolve => setTimeout(resolve, 1200));
            if (!canContinue()) break;
            result = await submit({ activityId: row.id, action: 'step', mode: 'batch', confirm: true,
              key: result.next.key, ticket: result.next.ticket });
          }
          if (result.next) result.message += ' 已停止后续校准。';
          if (riverReview === session) riverReview = null;
        }
        if (account !== current) return;
        riverNotice = { account, id: row.id, message: result.message };
        if (!start && session === riverReview) session.executed = { operation: result.operation, gain: result.gain };
      } catch (error) {
        if (account === current) riverNotice = { account, id: row.id, message: error.message };
        throw error;
      } finally {
        if (run && riverBatch === run) riverBatch = null;
        pendingActivities.delete(key);
        if (account === current) await refreshActivities();
      }
    }, start ? '确认开局' : batch ? '确认最多 5 步' : '确认消耗 1 瓶');
  };
  return button;
}

function downloadRiverReplay(replay, name = '') {
  const { frames } = replay;
  const file = new Blob([JSON.stringify(replay, null, 2)], { type: 'application/json;charset=utf-8' });
  const link = document.createElement('a'), url = URL.createObjectURL(file);
  link.href = url;
  link.download = `走江${name}回放-${frames[0].input.round}-${frames.at(-1).input.round}.json`;
  document.body.appendChild(link);
  try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

// 每份新快照都要重新核对棋盘。这里只在本地推演，不把预测状态写回活动数据。
function renderRiverPlanner(box, input, row) {
  const planner = createRiverPlanner();
  const scope = JSON.stringify([current, row.id, row.startTime]);
  if (riverReview?.scope !== scope) riverReview = null;
  const previous = riverReview;
  let recompute = false;
  const panel = el('section', 'river-planner');
  const header = el('div', 'river-bar');
  const refresh = smallButton('刷新战场');
  refresh.onclick = () => refreshActivities();
  header.append(el('strong', null, '走江网页校准 · 第 ' + input.round + ' 回合'), refresh);
  const controls = el('div', 'river-bar'), grid = el('div', 'river-board');
  const reserve = el('div'), output = el('div', 'river-advice');
  output.setAttribute('role', 'status');
  const calculate = smallButton('推演下一步', false, true);
  const formats = ['按行从上', '按行从下', '按列从上', '按列从下']
    .flatMap(text => [text + ' · 0 起', text + ' · 1 起']);
  const options = { field: previous?.options.field ?? 0, team: previous?.options.team ?? 0,
    capacity: previous?.options.capacity ?? activitiesData.status[row.id].calibration?.initialCapacity ?? Math.max(2, input.rest.length), spans: {} };
  if (options.capacity < input.rest.length) options.capacity = input.rest.length;
  const review = el('p', 'river-review');
  const tools = el('div', 'dim');
  const inventory = [['ice', '冰冻符'], ['fire', '火焰符']].map(([key, name]) => {
    const item = input.items?.[key];
    return !item ? name + '未同步' : `${name} ${item.count ?? '未知'} 张，本局已用 ${item.used}/${item.limit} 次`;
  });
  tools.textContent = inventory.join(' · ');
  // 渲染设置时可能多次重建同一个面板。只有新快照才复核，不对旧快照重复推演。
  if (previous?.input === input) {
    Object.assign(options.spans, previous.options.spans);
    review.textContent = previous.message;
  } else if (previous?.board) {
    try {
      const next = planner.decode(input, options);
      if (next.round === previous.board.round) {
        const same = JSON.stringify([input.battlefield, input.partner, input.rest, input.score]) ===
          JSON.stringify([previous.input.battlefield, previous.input.partner, previous.input.rest, previous.input.score]);
        if (same) {
          Object.assign(options.spans, previous.options.spans);
          recompute = next.frozen === previous.board.frozen && next.multiplier === previous.board.multiplier;
        }
        review.textContent = same ? '回合尚未推进，请在操作后刷新。' : '本回合战场已改变，请重新核对棋盘。';
      } else {
        const outcome = planner.compare(previous.board, next);
        if (outcome.matched) {
          Object.assign(options.spans, outcome.spans);
          // 新出现的同名大型目标没有经过占列核对，不自动套用旧的占列。
          const largeNames = new Set(previous.board.cells.filter(c => c.side).map(c => c.name));
          recompute = !next.cells.some(c => c.y === 0 && (largeNames.has(c.name) || /大型|巨型/.test(c.name)));
          review.textContent = `上回合复核相符，实际增加 ${outcome.gain} 分。` +
            (outcome.action ? '推断操作：' + outcome.action + '。' : '') +
            (outcome.order ? `本次模拟仅「${outcome.order}」符合。` : '两种攻击顺序均符合。') +
            (recompute ? '' : '请核对新目标的占列。');
        } else review.textContent = outcome.reason + '，请重新核对编号、占列和当前战场。';
      }
    } catch (error) { review.textContent = error.message; }
  }
  const session = previous?.input === input ? previous : { scope, input, options, message: review.textContent };
  riverReview = session;
  if (previous && previous.input !== input) {
    if (input.round === previous.input.round + 1) session.before = { input: previous.input, options: previous.options, executed: previous.executed };
    else if (input.round === previous.input.round && input.score === previous.input.score) session.before = previous.before;
  }
  // 仅打包 riverPlannerInput 的白名单字段和面板坐标选项，不保存会话、账号、请求或背包明细。
  const save = smallButton(session.before ? '导出两回合回放' : '导出当前战场');
  save.onclick = () => {
    if (riverReview !== session || activitiesData?.status?.[row.id]?.boardInput !== input || activitiesData?.catalogOnly) return;
    const frames = [...(session.before ? [session.before] : []), { input, options }];
    downloadRiverReplay({ format: 'river-replay-v1', frames });
  };
  header.appendChild(save);
  function resetPreview() {
    session.board = null;
    session.result = null;
    recompute = false;
    session.message = review.textContent = '';
    session.options = options;
    preview();
  }
  const addOption = (label, key, values, offset = 0) => {
    const field = el('label', null, label), control = el('select');
    values.forEach((text, i) => control.appendChild(Object.assign(el('option', null, text), { value: String(i + offset) })));
    control.value = String(options[key]);
    control.onchange = () => {
      options[key] = Number(control.value);
      if (key === 'field') options.spans = {};
      resetPreview();
    };
    field.appendChild(control); controls.appendChild(field);
  };
  addOption('敌方编号', 'field', formats);
  addOption('我方编号', 'team', formats);
  addOption('休息位', 'capacity', ['1 个', '2 个', '3 个'], 1);
  const label = unit => unit ? unit.kind + unit.power : '—';
  function preview() {
    clear(grid); clear(reserve); clear(output);
    calculate.disabled = true;
    let board;
    try { board = planner.decode(input, options); }
    catch (error) { output.textContent = error.message; return; }
    const cells = new Map(board.cells.map(c => [c.y * 5 + c.x, c]));
    for (let i = 0; i < 30; i++) {
      const cell = cells.get(i);
      if (!cell || cell.gift) {
        const text = !cell ? '·' : cell.name.endsWith('信物') ? cell.name : cell.gift === '男' ? '密卷' : '瓷瓶';
        grid.appendChild(el('span', cell ? 'river-gift' : '', text));
        continue;
      }
      const btn = el('button', 'river-target', (cell.side === -1 ? '←' : '') + cell.hp + (cell.side === 1 ? '→' : ''));
      btn.type = 'button';
      btn.title = cell.name + ' · 血量 ' + cell.hp + '/' + cell.maxHp + ' · 点击调整占列';
      btn.setAttribute('aria-label', `第${cell.y+1}行第${cell.x+1}列 ${btn.title}`);
      btn.onclick = () => {
        const sides = [0, ...(cell.x > 0 ? [-1] : []), ...(cell.x < 4 ? [1] : [])];
        options.spans[cell.index] = sides[(sides.indexOf(cell.side) + 1) % sides.length];
        resetPreview();
      };
      grid.appendChild(btn);
    }
    for (const unit of board.allies) grid.appendChild(el('span', 'river-ally', label(unit)));
    reserve.textContent = '休息区：' + (board.rest.map(label).join('、') || '空') + (board.frozen ? ' · 本轮冻结' : '');
    calculate.disabled = false;
    calculate.onclick = () => {
      if (riverReview !== session || activityLifecycle(row) !== 'active' || activitiesData?.catalogOnly
        || activitiesData?.status?.[row.id]?.boardInput !== input || snapshot.paused || snapshot.connected !== true) {
        output.textContent = '活动或连接已变化，请刷新战场。';
        return;
      }
      session.board = board;
      session.options = options;
      const { checked, best, rescue } = session.result ??= planner.choose(board);
      clear(output);
      if (!best) {
        if (rescue) {
          output.appendChild(el('strong', null, `普通走法无法稳住防线。可考虑${rescue.action}，预计消耗 ${rescue.cost} 张。`));
          output.appendChild(el('p', null, '请在游戏内确认道具效果，使用后刷新战场，再决定伙伴操作。' +
            (rescue.safeNext ? '' : '下一回合仍有失守风险。')));
        } else output.textContent = checked ? '两种攻击顺序下没有共同的安全走法，当前也未确认可行的单次救场方案。' : '当前棋盘没有可推演的伙伴操作。';
        return;
      }
      const cost = input.cost * input.multiplier;
      const waiting = !Number.isSafeInteger(input.stamina) || !Number.isSafeInteger(cost) || cost <= 0 || input.stamina < cost;
      output.appendChild(el('strong', null, (waiting ? '饮料不足或未同步，仅预演：' : '建议：') + best.action + '。'));
      output.appendChild(el('p', null, `本轮比较了 ${checked} 种操作。两种攻击顺序下，预计至少击杀 ${best.kills} 个目标，获得 ${best.recruits} 名伙伴。`));
      const gain = (input.base + best.score) * input.multiplier;
      if (Number.isSafeInteger(gain) && gain > 0) output.appendChild(el('p', 'dim', `两种模拟中较低的本步收益为 ${gain} 分，不含未来回合。`));
      const calibration = activitiesData.status[row.id].calibration;
      if (!waiting && input.multiplier === 1 && cost === 1 && calibration?.action === 'step') {
        const actions = el('div', 'river-actions');
        const batch = riverCalibrationButton(row, calibration, session, best, true);
        const reason = planner.batchBlock(input, options, best) || (calibration.initialCapacity !== 1 ? '休息位解锁状态待核对' : '');
        batch.disabled ||= !!reason;
        actions.append(riverCalibrationButton(row, calibration, session, best), batch);
        output.appendChild(actions);
        if (reason) output.appendChild(el('p', 'dim', '自动校准暂停：' + reason + '。你可以单步确认，系统会保存回放。'));
      }
      if (!best.safeNext) output.appendChild(el('p', null, '下一回合仍有失守风险，请提前检查救场道具。'));
    };
    if (session.result || recompute) calculate.onclick();
  }
  const reason = activitiesData.status[row.id].calibration?.reason;
  if (reason) tools.textContent += ' · ' + reason;
  panel.append(header, el('p', 'dim', '你可以先导出当前战场，或在网页上推演下一步。敌人显示剩余血量，男、女后面的数字表示攻击力。点击大型敌人可切换相邻占列，箭头表示额外覆盖的方向。'),
    review, controls, grid, reserve, tools, calculate, output,
    el('p', 'dim', '推演不消耗饮料。只有你确认自动校准后，网页才会逐步执行并复核，最多 5 步。切换角色或离开活动页会停止后续步骤。'));
  box.appendChild(panel);
  preview();
}

function renderWeekChipStatistics(section, plan) {
  const stats = plan.statistics;
  const format = n => n.toLocaleString('zh-CN');
  const metrics = el('dl', 'week-chip-metrics');
  function metric(label, value, unit, className) {
    const cell = el('div', className), amount = el('dd');
    amount.appendChild(el('span', null, format(value)));
    if (unit) amount.appendChild(el('span', 'week-chip-unit', unit));
    cell.append(el('dt', null, label), amount);
    metrics.appendChild(cell);
    return amount;
  }
  if (plan.round <= plan.roundLimit) {
    const amount = metric('当前积分 / 本轮积分上限', plan.score, ' / ' + format(plan.target), 'week-chip-score');
    const meter = el('progress');
    meter.max = plan.target;
    meter.value = Math.min(plan.score, plan.target);
    meter.setAttribute('aria-label', '本轮已得积分');
    meter.setAttribute('aria-valuetext', format(plan.score) + ' 分，目标 ' + format(plan.target) + ' 分');
    amount.appendChild(meter);
  }
  if (stats) {
    metric('已完成轮次', stats.completed, ' / ' + plan.roundLimit);
    metric('当前累计积分', plan.total);
  }
  if (metrics.children.length) section.appendChild(metrics);
  if (!stats) return;
  if (stats.qualified > stats.completed) section.appendChild(el('p', 'dim', '已有 ' + stats.qualified + ' 轮积分达标，领完本轮档位奖励后计入完成轮次。'));
  const inventory = el('dl', 'week-chip-inventory');
  const title = el('h4', null, '硅晶库存');
  title.id = 'week-chip-stock-title';
  inventory.setAttribute('aria-labelledby', title.id);
  for (const item of stats.inventory) {
    const cell = el('div'), term = el('dt'), art = el('span', 'week-chip-crystal');
    art.dataset.points = item.points;
    art.setAttribute('aria-hidden', 'true');
    if (item.thumbnail) {
      const img = el('img');
      img.alt = '';
      img.width = img.height = 48;
      img.onerror = () => img.remove();
      img.src = item.thumbnail;
      art.appendChild(img);
    }
    term.append(art, el('span', null, item.name));
    const count = el('dd');
    count.append(el('span', null, format(item.count)), el('span', 'week-chip-unit', ' 个'));
    cell.append(term, count);
    inventory.appendChild(cell);
  }
  const stock = el('div', 'week-chip-stock');
  stock.append(title, inventory);
  section.appendChild(stock);
}

function renderWeekChip(box, row) {
  const account = activitiesAccount, status = activitiesData.status?.[row.id], plan = status?.chip;
  const section = el('section', 'week-chip-panel');
  const heading = el('div', 'week-chip-heading'), title = el('h3', null, '硅晶加工');
  title.id = 'week-chip-title';
  section.setAttribute('aria-labelledby', title.id);
  heading.appendChild(title);
  section.appendChild(heading);
  box.appendChild(section);
  if (!plan) {
    section.appendChild(el('p', 'dim', status?.chipError || '硅晶积分和库存待同步，请刷新活动。'));
    return;
  }
  const key = account + ':' + row.id;
  heading.appendChild(el('span', 'week-chip-round', plan.round > plan.roundLimit ? '本期全部轮次已完成' : '第 ' + plan.round + ' 轮'));
  renderWeekChipStatistics(section, plan);
  const footer = el('div', 'week-chip-footer');
  let notice = plan.blockedReason;
  if (!notice && !plan.key && plan.round <= plan.roundLimit) {
    const shortfall = plan.target - (plan.statistics?.forecast ?? Math.min(plan.target, plan.score + plan.available));
    notice = !plan.gap ? '本轮已达标。' : shortfall > 0 ? '本轮还缺 ' + shortfall + ' 分。' : '开晶方案待同步，请刷新活动。';
  }
  const claimOnly = !plan.gap && plan.key;
  const button = component('ui-confirm');
  button.type = 'button';
  button.textContent = pendingActivities.has(key) ? '正在处理…' : claimOnly ? '领取本轮达标奖励' : '一键开到 ' + plan.target + ' 分';
  if (notice) {
    const note = el('p', 'week-chip-notice', notice);
    note.id = 'week-chip-notice';
    button.setAttribute('aria-describedby', note.id);
    footer.appendChild(note);
  }
  button.dataset.activityRun = 'weekChipOpen';
  const unavailable = () => account !== current || activitiesAccount !== account || snapshot.connected !== true ||
    snapshot.paused || disconnected.has(account) || activitiesData?.catalogOnly || activityLifecycle(row) !== 'active';
  button.disabled = !plan.key || pendingActivities.has(key) || unavailable();
  button.onclick = () => {
    if (button.disabled || unavailable()) return;
    const details = [];
    if (!claimOnly) {
      details.push(el('p', null, plan.items.map(item => item.name + ' ×' + item.count).join('、')));
      if (plan.gain > plan.gap) details.push(el('p', null, '超出目标 ' + (plan.gain - plan.gap) + ' 分。'));
    }
    const kinds = new Set(plan.actions?.map(step => step.kind === 'factoryRewards' ? 'factory' : step.kind));
    const rewards = ['weekly', 'gift', 'factory'].filter(kind => kinds.has(kind))
      .map(kind => ({ weekly: '本轮档位奖励', gift: '免费礼包', factory: '芯片厂可领积分奖励' })[kind]);
    if (rewards.length) details.push(el('p', null, '领取' + rewards.join('、')));
    openConfirm(claimOnly ? '领取第 ' + plan.round + ' 轮奖励' : '开启第 ' + plan.round + ' 轮硅晶', details, async () => {
      if (unavailable() || selectedActivity !== row.id || activitiesData?.status?.[row.id]?.chip?.key !== plan.key)
        throw Error('账号或开晶方案已变化，请重新查看');
      if (pendingActivities.has(key)) return;
      pendingActivities.add(key);
      weekChipMessages.delete(key);
      renderActivityDetail();
      try {
        const result = await call('/api/activities/week-chip/open?account=' + encodeURIComponent(account), {
          method: 'POST', body: JSON.stringify({ confirm: true, activityId: row.id, planKey: plan.key }),
        });
        weekChipMessages.set(key, { round: plan.round, complete: true, text: result.message });
      } catch (error) {
        weekChipMessages.set(key, { round: plan.round, text: error.message });
        throw error;
      } finally {
        pendingActivities.delete(key);
        if (account === current) await refreshActivities();
      }
    }, claimOnly ? '确认领取' : '确认开启');
  };
  footer.appendChild(button);
  section.appendChild(footer);
  const message = weekChipMessages.get(key);
  if (message && (message.round === plan.round || (message.complete && message.round + 1 === plan.round))) {
    const result = el('p', 'week-chip-result', message.text);
    result.setAttribute('role', 'status');
    section.appendChild(result);
  }
}

function renderActivityTask(box, row, task) {
  const account = activitiesAccount, key = account + ':' + row.id + ':' + task.key;
  const item = el('div', 'activity-task');
  item.appendChild(el('strong', null, task.label));
  const descriptions = {
    evilExpel: '清理当前可驱除的邪祟，并领取已达标的累计奖励。',
    edict: '完成当前解符对局；没有对局时，最多消耗 1 份贡品开局。',
    edictPass: '领取酆都法旨战令已达标的奖励，不消耗贡品。',
    compassReward: '领取已达标的积分奖励，不进行罗盘抽奖。',
    weekPass: '领取已完成任务的积分和已达标的战令奖励。',
    weekGift: '领取本期可用的免费礼包。',
    weekTimes: '领取已达标的累计抽奖次数奖励，不进行抽奖。',
    newbieLogin: '领取当前已解锁的登录奖励。',
    holidaySign: '系统只领取当天的免费签到奖励，不花钻石补签。',
    holidayActive: '系统按已达成的活跃档位依次领奖。',
    holidayCharge: '系统只领取已达标的奖励，不发起充值。',
    holidayDeal: '系统只领取当前阶段的零元特惠。',
    holidayWishGift: '系统按活动阶段领取免费礼包，不购买付费礼包。',
    holidayKoi: '系统只在开奖前抽取当天的免费号码。游戏按相同位置的数字判奖。',
    holidaySocks: '开启农田挂机并采用非原生种植时，系统按每颗种子一块空田优先种袜，剩余地块照常排产。开启收获后，系统也会收取成熟的圣诞袜。',
    holidayHarvest: '开启工坊自动交单后，系统会优先处理奖励采摘篮的订单。',
    holidayMerge: '系统会用同款棋子解锁草格，并沿着清雪目标合成地图道具。新区开放后，系统会继续处理新棋子和礼盒。',
    holidayHat: '系统会将已解锁格里的圣诞帽交给小肥强，换取圣诞饼干。',
    holidayBasket: '系统会先种树，再用 1 个采摘篮收取花坛里所有圣诞树的产物。开启自动合成与解锁后，系统可以先合成腾位，再继续采摘。',
    holidayAtlas: '系统依次领取已解锁的单品、整组和清单进度奖励。',
    holidayTickets: '开启后，系统会用背包里的圣诞礼券许愿。大奖优先沿用最近的有效选择，没有记录时采用当前奖池的第一项。',
    holidayScore: '系统会领取圣诞星愿的已达标积分奖励。',
    festivalSign: '只签当天，免费。错过的日子要花钻石补签，本工具不会补签。',
    festivalActive: '领取活跃积分已达标的档位。',
    festivalGifts: '领取今天的免费礼包，付费礼包不会购买。',
    snowballFree: '领取免费礼包和通行证已达标的免费奖励，不玩小游戏，也不买体力。',
    riverScore: '领取走江踏浪已达标的累计积分奖励。',
    riverPass: '领取走江战令已解锁的奖励，系统不会购买战令。',
    riverHelp: '领取当前渠道允许的走江踏浪免费助力奖励。',
    compassSpin: '消耗抽奖券抽奖，不花钻石。单次执行和自动运行的每一轮都按设置的张数，不足时有多少用多少。',
    weekLotterySpin: '消耗周转盘币抽奖，每次执行最多 10 次，不花钻石。',
    weekCharge: '领取累充金额已达标的档位，不充值。',
    weekHeroStar: '领取两位英雄星级都已达标的档位。',
    weekChipFree: '领取本期免费礼包。',
    weekUniqueFree: '领取本期免费礼包，翻牌需要手动选择目标，不自动进行。',
    weekOrderFinal: '全部档位完成后领取最终奖励。',
    weekOrderSubmit: '材料备齐后提交一次商人订单。',
    openRankRewards: '领取各个开服冲榜已达标的积分奖励。排名奖励由游戏在活动结束后发放。',
  };
  const progress = activitiesData.status?.[row.id]?.tasks?.[task.key];
  if (progress) {
    const line = el('span', progress.ready ? 'holiday-progress ready' : 'holiday-progress', progress.text);
    item.appendChild(line);
  }
  if (descriptions[task.key]) item.appendChild(el('p', 'dim', descriptions[task.key]));
  const bar = el('div', 'activity-controls');
  const button = smallButton(pendingActivities.has(key) ? '执行中…' : task.key === 'edict' ? '解符一次（最多 1 份贡品）' : task.key === 'weekOrderSubmit' ? '提交商人订单' : task.key === 'weekOrderFinal' ? '领取最终奖励' : '执行一次');
  button.dataset.activityRun = task.key;
  button.disabled = (task.key.startsWith('holiday') && !progress?.ready) || pendingActivities.has(key) || snapshot.connected !== true || snapshot.paused || disconnected.has(account)
    || activityLifecycle(row) !== 'active' || activitiesData.catalogOnly;
  const spinInput = task.key === 'compassSpin' ? spinCountInput(account) : null;
  button.onclick = async () => {
    if (button.disabled || account !== current || snapshot.paused || disconnected.has(account) || pendingActivities.has(key)) return;
    if (activityLifecycle(row) !== 'active' || activitiesData.catalogOnly) { refreshActivities(); return; }
    if (task.key === 'weekOrderSubmit') { confirmWeekOrderAction('submit'); return; }
    const spinCount = spinInput ? spinInput.valueAsNumber : undefined;
    if (spinInput && !spinInput.checkValidity()) { reportError(new Error('抽奖券张数必须是 1 到 ' + spinInput.max + ' 的整数'), '风水罗盘抽奖'); return; }
    pendingActivities.add(key);
    renderActivityDetail();
    try {
      const result = await call('/api/activities/run?account=' + encodeURIComponent(account), { method: 'POST', body: JSON.stringify({ activityId: row.id, taskKey: task.key, spinCount, confirm: true }) });
      if (task.key.startsWith('holiday')) {
        const issue = result?.results?.find(entry => entry.ok === false || entry.skipped);
        if (account === current && issue) reportError(new Error(issue.error || issue.reason || '进度待确认'), task.label);
      }
    } catch (error) { reportError(error, '单次执行活动'); }
    finally {
      pendingActivities.delete(key);
      if (account === current) refreshActivities();
    }
  };
  if (spinInput) {
    const field = el('label', 'activity-auto');
    field.append(el('span', null, '每次使用'), spinInput, el('span', null, '张'));
    bar.append(field);
    if (activitiesData.compassSpinEditable === false) bar.appendChild(el('span', 'dim', '在挂机配置中修改'));
  }
  if (task.key !== 'holidayHarvest') bar.appendChild(button);
  if (row.weekType !== 5 && !isRiverActivity(row)) {
    const auto = el('label', 'activity-auto');
    const toggle = component('ui-event-switch');
    toggle.dataset.autoTask = task.key;
    toggle.dataset.eventTask = 'true';
    toggle.dataset.account = account;
    toggle.setAttribute('aria-label', task.label + ' · 自动运行');
    setTaskSwitch(toggle, task.enabled);
    toggle.disabled = savingTasks.has(account + ':' + task.key);
    toggle.onclick = () => { if (current === account) toggleAutoTask(toggle); };
    auto.append(toggle, el('span', null, '自动运行'));
    bar.appendChild(auto);
  }
  item.appendChild(bar);
  box.appendChild(item);
}

function spinCountInput(account) {
  const input = component('ui-number');
  input.min = 1;
  input.max = 999;
  input.step = 1;
  input.required = true;
  input.value = activitiesData.compassSpinCount;
  input.disabled = activitiesData.compassSpinEditable === false;
  input.setAttribute('aria-label', '风水罗盘每次使用的抽奖券张数');
  input.onchange = async () => {
    const saved = activitiesData.compassSpinCount;
    if (!input.checkValidity()) {
      input.value = saved;
      reportError(new Error('抽奖券张数必须是 1 到 ' + input.max + ' 的整数'), '设置罗盘抽奖券用量');
      return;
    }
    const count = input.valueAsNumber;
    if (count === saved) return;
    try {
      await call('/api/loop/compass-spin-count?account=' + encodeURIComponent(account), { method: 'POST', body: JSON.stringify({ compassSpinCount: count }) });
      if (activitiesAccount === account && activitiesData) mutateConsoleValue('activities', 'activitiesData', nextStateValue => (nextStateValue.compassSpinCount = count));
    } catch (error) {
      input.value = saved;
      reportError(error, '设置罗盘抽奖券用量');
    }
  };
  return input;
}

function syncActivityTask(key, enabled, account) {
  if (activitiesAccount !== account) return;
  const task = activitiesData?.eventTasks.find(task => task.key === key);
  if (task) task.enabled = enabled;
}

function renderActivityAutomation(box, row) {
  const account = current;
  if (activityAutomationOwner !== account || !activityAutomationData) {
    if (!row.automation && !row.taskKeys?.length) return;
    box.appendChild(el('p', 'dim', activityAutomationStatus || '正在读取活动自动挂机配置…'));
    if (activityAutomationStatus) {
      const retry = smallButton('重新读取');
      retry.onclick = refreshActivities;
      box.appendChild(retry);
    }
    return;
  }
  const controls = activityAutomationData.controls.filter(control => control.key === row.automation?.key
    || (isRiverActivity(row) && control.key === 'activityAutomation.river')
    || control.taskKeys.some(key => row.taskKeys?.includes(key)));
  if (!controls.length) return;
  const section = el('div', 'activity-settings');
  for (const control of controls) {
    const river = control.key === 'activityAutomation.river';
    const mainLabel = river ? '自动领奖' : controls.length === 1 ? '开启自动挂机' : control.label + ' · 开启自动挂机';
    const awards = river && el('div', 'river-subsettings');
    const play = river && el('div', 'river-subsettings');
    for (const setting of [{ ...control, label: mainLabel }, ...(control.fields ?? [])]) {
      if (setting.key === 'schedule.riverScore' && activitiesData?.status?.[row.id]?.hasScoreTiers === false
        && !activityAutomationData.settings[setting.key]) continue;
      if (setting.key === 'schedule.snowballFree' && !activityAutomationData.settings[setting.key]) continue;
      const field = el('label', 'activity-auto');
      const target = !river || [control.key, 'river.enabled'].includes(setting.key) ? section
        : setting.key.startsWith('schedule.') ? awards : play;
      const enabled = activityAutomationData.settings[setting.key];
      if (setting.kind === 'number' || setting.kind === 'multiplier') {
        const multiple = setting.kind === 'multiplier';
        const input = el(multiple ? 'select' : 'input', 'river-reserve');
        if (multiple) {
          for (const value of [1, 10]) {
            const option = el('option', null, value + ' 倍');
            option.value = String(value);
            input.appendChild(option);
          }
        } else {
          input.type = 'number'; input.min = '0'; input.max = '9999'; input.step = '1';
        }
        input.value = String(enabled);
        input.dataset.activityAutomation = setting.key;
        input.setAttribute('aria-label', setting.label);
        input.disabled = savingActivityAutomation.has(account);
        input.onchange = () => {
          const value = Number(input.value);
          if (account !== current || input.disabled || value === enabled || !input.value || !Number.isSafeInteger(value)
            || value < 0 || value > 9999) { input.value = String(enabled); return; }
          return saveActivityAutomation(setting.key, value);
        };
        field.append(el('span', null, setting.label), input);
        if (!multiple) field.appendChild(el('span', null, '瓶'));
        field.appendChild(makeHelpTip(setting.label, setting.help));
        target.appendChild(field);
        continue;
      }
      const toggle = component('ui-event-switch');
      toggle.dataset.activityAutomation = setting.key;
      toggle.setAttribute('aria-label', setting.label);
      setTaskSwitch(toggle, enabled);
      toggle.disabled = savingActivityAutomation.has(account);
      toggle.onclick = () => {
        if (account === current && !toggle.disabled) return saveActivityAutomation(setting.key, !enabled);
      };
      field.append(toggle, el('span', null, setting.label));
      if (setting.help) field.appendChild(makeHelpTip(setting.label, setting.help));
      target.appendChild(field);
      if (river && setting.key === control.key) section.appendChild(awards);
      if (setting.key === 'river.enabled') section.appendChild(play);
    }
    if (river) {
      const values = activityAutomationData.settings;
      if (values[control.key] && !control.taskKeys.some(key => values['schedule.' + key])) {
        awards.appendChild(el('p', 'dim', '你尚未选择要领取的奖励，后台暂不执行领奖。'));
      }
      if (values['river.allowItems'] && !values['river.ice'] && !values['river.fire']) {
        play.appendChild(el('p', 'dim', '你尚未选择允许使用的道具，后台不会消耗符纸。'));
      }
      play.appendChild(el('p', 'dim', '后台每步都会重读战场。饮料不足时，系统会等待恢复，不用钻石补购。'));
    }
  }
  const status = el('p', 'dim', savingActivityAutomation.has(account) ? '正在保存…' : activityAutomationStatus);
  status.setAttribute('role', 'status');
  section.appendChild(status);
  box.appendChild(section);
}

async function refreshActivityAutomation(account) {
  if (!account || savingActivityAutomation.has(account)) return;
  const version = ++activityAutomationVersion;
  try {
    const data = await call('/api/activities/settings?account=' + encodeURIComponent(account));
    if (account !== current || activityAutomationOwner !== account || version !== activityAutomationVersion) return;
    setConsoleValue('activities', 'activityAutomationData', data);
    setConsoleValue('activities', 'activityAutomationStatus', '');
  } catch {
    if (account !== current || activityAutomationOwner !== account || version !== activityAutomationVersion) return;
    setConsoleValue('activities', 'activityAutomationStatus', '活动自动挂机配置读取失败，请重试。');
  }
}

async function saveActivityAutomation(key, value) {
  const account = current;
  if (!account || activityAutomationOwner !== account || !activityAutomationData || savingActivityAutomation.has(account)) return;
  const version = ++activityAutomationVersion;
  savingActivityAutomation.add(account);
  setConsoleValue('activities', 'activityAutomationStatus', '');
  renderActivityDetail();
  let failure = null;
  try {
    if (!await configFlush()) throw new Error('配置尚未保存，请先处理配置页的提示');
    if (account !== current || activityAutomationOwner !== account || version !== activityAutomationVersion) return;
    const latest = await call('/api/activities/settings?account=' + encodeURIComponent(account));
    if (account !== current || activityAutomationOwner !== account || version !== activityAutomationVersion) return;
    const saved = await call('/api/activities/settings?account=' + encodeURIComponent(account), {
      method: 'POST', body: JSON.stringify({ key, value, revision: latest.revision, baseRevision: latest.baseRevision, confirm: true }),
    });
    if (account === current && activityAutomationOwner === account && version === activityAutomationVersion) {
      setConsoleValue('activities', 'activityAutomationData', saved);
      loopSettingsRevision = saved.revision;
    }
  } catch (error) {
    failure = error;
    if (account === current && activityAutomationOwner === account) reportError(error, '保存活动自动挂机配置');
  } finally {
    savingActivityAutomation.delete(account);
    if (account === current && activityAutomationOwner === account) {
      await refreshActivityAutomation(account);
      if (account === current && activityAutomationOwner === account) {
        if (failure) setConsoleValue('activities', 'activityAutomationStatus', failure.message);
        renderActivityTabs();
      }
    }
  }
}

function renderMerchantSettings(box) {
  const account = current;
  if (merchantSettingsOwner !== account || !merchantSettingsData) {
    box.appendChild(el('p', 'dim', merchantSettingsStatus || '正在读取商人活动配置…'));
    return;
  }
  const settings = merchantSettingsData.settings;
  const section = el('div', 'activity-settings');
  for (const [key, label] of [
    ['enabled', '开启自动挂机'],
    ['autoSubmit', '自动完成商人订单'],
    ['allowDiamonds', '缺材料时允许消耗钻石'],
    ['autoFinal', '自动领取最终奖励'],
  ]) {
    const row = el('label', 'activity-auto');
    const toggle = component('ui-event-switch');
    toggle.dataset.merchantSetting = key;
    toggle.setAttribute('aria-label', label);
    setTaskSwitch(toggle, settings[key]);
    toggle.disabled = savingMerchantSettings.has(account) || (key === 'allowDiamonds' && !settings.autoSubmit);
    toggle.onclick = () => {
      if (current === account && !toggle.disabled) return saveMerchantSetting(key, !settings[key]);
    };
    row.append(toggle, el('span', null, label));
    section.appendChild(row);
  }
  section.appendChild(el('p', 'dim', '钻石补料受全局钻石开关、每日预算和保留量限制。'));
  const status = el('p', 'dim', savingMerchantSettings.has(account) ? '正在保存…' : merchantSettingsStatus);
  status.setAttribute('role', 'status');
  section.appendChild(status);
  box.appendChild(section);
}

async function refreshMerchantSettings(account) {
  if (!account || savingMerchantSettings.has(account)) return;
  const version = ++merchantSettingsVersion;
  try {
    const data = await call('/api/week-order/settings?account=' + encodeURIComponent(account));
    if (account !== current || merchantSettingsOwner !== account || version !== merchantSettingsVersion) return;
    setConsoleValue('activities', 'merchantSettingsData', data);
    setConsoleValue('activities', 'merchantSettingsStatus', '');
  } catch (error) {
    if (account !== current || merchantSettingsOwner !== account || version !== merchantSettingsVersion) return;
    setConsoleValue('activities', 'merchantSettingsStatus', '商人活动配置读取失败，请刷新重试。');
  }
}

async function saveMerchantSetting(key, enabled) {
  const account = current;
  if (!account || merchantSettingsOwner !== account || !merchantSettingsData || savingMerchantSettings.has(account)) return;
  const version = ++merchantSettingsVersion;
  savingMerchantSettings.add(account);
  setConsoleValue('activities', 'merchantSettingsStatus', '');
  renderActivityDetail();
  let failure = null;
  try {
    if (!await configFlush()) throw new Error('配置尚未保存，请先处理配置页的提示');
    if (account !== current || merchantSettingsOwner !== account || version !== merchantSettingsVersion) return;
    const latest = await call('/api/week-order/settings?account=' + encodeURIComponent(account));
    if (account !== current || merchantSettingsOwner !== account || version !== merchantSettingsVersion) return;
    const saved = await call('/api/week-order/settings?account=' + encodeURIComponent(account), {
      method: 'POST', body: JSON.stringify({ key, enabled, revision: latest.revision, baseRevision: latest.baseRevision, confirm: true }),
    });
    if (account === current && merchantSettingsOwner === account && version === merchantSettingsVersion) {
      setConsoleValue('activities', 'merchantSettingsData', saved);
      loopSettingsRevision = saved.revision;
    }
  } catch (error) {
    failure = error;
    if (account === current && merchantSettingsOwner === account) reportError(error, '保存商人活动配置');
  } finally {
    savingMerchantSettings.delete(account);
    if (account === current && merchantSettingsOwner === account) {
      await refreshMerchantSettings(account);
      if (account === current && merchantSettingsOwner === account) {
        if (failure) setConsoleValue('activities', 'merchantSettingsStatus', failure.message);
        renderActivityTabs();
      }
    }
  }
}

function renderHeroRaidSettings(box) {
  const account = current;
  if (heroRaidSettingsOwner !== account || !heroRaidSettingsData) {
    box.appendChild(el('p', 'dim', heroRaidSettingsStatus || '正在读取超凡英雄活动配置…'));
    return;
  }
  const settings = heroRaidSettingsData.settings;
  const section = el('div', 'activity-settings');
  const fields = [
    ['enabled', '开启自动挂机'],
    ['challenge', '自动挑战', '每轮挑战一个已解锁关卡或重试一次，连续战败次数跨轮累计。'],
    ['retryTimes', '战败重试次数', '本期同一关卡首次战败后的重试上限，0 表示战败即停止。'],
    ['orders', '自动完成订单', '材料足够时提交当前已解锁订单，缺料由工厂生产配置处理。'],
    ['lottery', '自动转盘抽奖', '消耗已有英雄副本抽卡券，每轮按库存抽取 1 次或 10 次。'],
    ['rewards', '自动领取达标奖励', '领取已达成的累计订单奖励和累计抽奖奖励。'],
  ];
  for (const [key, label, help] of fields) {
    const row = el('label', 'activity-auto');
    const control = component(key === 'retryTimes' ? 'ui-number' : 'ui-event-switch');
    control.dataset.heroRaidSetting = key;
    control.setAttribute('aria-label', label);
    if (help) control.setAttribute('aria-describedby', 'hero-raid-help-' + key);
    control.disabled = savingHeroRaidSettings.has(account);
    if (key === 'retryTimes') {
      control.min = 0;
      control.max = 100;
      control.step = 1;
      control.required = true;
      control.value = settings[key];
      control.onchange = () => {
        if (account !== current || control.disabled) return;
        const value = control.valueAsNumber;
        if (!Number.isInteger(value) || value < 0 || value > 100) {
          control.value = settings[key];
          reportError(new Error('战败重试次数必须是 0 到 100 的整数'), '设置超凡英雄挑战');
          return;
        }
        if (value !== settings[key]) return saveHeroRaidSetting(key, value);
      };
      row.append(el('span', null, label), control);
    } else {
      setTaskSwitch(control, settings[key]);
      control.onclick = () => {
        if (account === current && !control.disabled) return saveHeroRaidSetting(key, !settings[key]);
      };
      row.append(control, el('span', null, label));
    }
    section.appendChild(row);
    if (help) {
      const description = el('p', 'dim', help);
      description.id = 'hero-raid-help-' + key;
      section.appendChild(description);
    }
  }
  const status = el('p', 'dim', savingHeroRaidSettings.has(account) ? '正在保存…' : heroRaidSettingsStatus);
  status.setAttribute('role', 'status');
  section.appendChild(status);
  box.appendChild(section);
}

async function refreshHeroRaidSettings(account) {
  if (!account || savingHeroRaidSettings.has(account)) return;
  const version = ++heroRaidSettingsVersion;
  try {
    const data = await call('/api/hero-raid/settings?account=' + encodeURIComponent(account));
    if (account !== current || heroRaidSettingsOwner !== account || version !== heroRaidSettingsVersion) return;
    setConsoleValue('activities', 'heroRaidSettingsData', data);
    setConsoleValue('activities', 'heroRaidSettingsStatus', '');
  } catch {
    if (account !== current || heroRaidSettingsOwner !== account || version !== heroRaidSettingsVersion) return;
    setConsoleValue('activities', 'heroRaidSettingsStatus', '超凡英雄活动配置读取失败，请刷新重试。');
  }
}

async function saveHeroRaidSetting(key, value) {
  const account = current;
  if (!account || heroRaidSettingsOwner !== account || !heroRaidSettingsData || savingHeroRaidSettings.has(account)) return;
  const version = ++heroRaidSettingsVersion;
  savingHeroRaidSettings.add(account);
  setConsoleValue('activities', 'heroRaidSettingsStatus', '');
  renderActivityDetail();
  let failure = null;
  try {
    if (!await configFlush()) throw new Error('配置尚未保存，请先处理配置页的提示');
    if (account !== current || heroRaidSettingsOwner !== account || version !== heroRaidSettingsVersion) return;
    const latest = await call('/api/hero-raid/settings?account=' + encodeURIComponent(account));
    if (account !== current || heroRaidSettingsOwner !== account || version !== heroRaidSettingsVersion) return;
    const saved = await call('/api/hero-raid/settings?account=' + encodeURIComponent(account), {
      method: 'POST', body: JSON.stringify({ key: 'heroRaid.' + key, value, revision: latest.revision, baseRevision: latest.baseRevision, confirm: true }),
    });
    if (account === current && heroRaidSettingsOwner === account && version === heroRaidSettingsVersion) {
      setConsoleValue('activities', 'heroRaidSettingsData', saved);
      loopSettingsRevision = saved.revision;
    }
  } catch (error) {
    failure = error;
    if (account === current && heroRaidSettingsOwner === account) reportError(error, '保存超凡英雄活动配置');
  } finally {
    savingHeroRaidSettings.delete(account);
    if (account === current && heroRaidSettingsOwner === account) {
      await refreshHeroRaidSettings(account);
      if (account === current && heroRaidSettingsOwner === account) {
        if (failure) setConsoleValue('activities', 'heroRaidSettingsStatus', failure.message);
        renderActivityTabs();
      }
    }
  }
}

function renderSeaMerchantSettings(box) {
  const account = current;
  if (seaMerchantSettingsOwner !== account || !seaMerchantSettingsData) {
    box.appendChild(el('p', 'dim', seaMerchantSettingsStatus || '正在读取海商王配置…'));
    return;
  }
  const saving = savingSeaMerchantSettings.has(account);
  const displayed = seaMerchantSettingsData;
  const section = el('div', 'activity-settings');
  box.appendChild(section);
  const presets = el('fieldset', 'merchant-presets');
  presets.append(el('legend', '', '四天走商方案'),
    el('p', 'dim', '套用后将为当前账号开启走商、领奖和情报共享。钻石只用于升船。'));
  const choices = el('div', 'merchant-preset-choices');
  for (const preset of seaMerchantSettingsData.presets ?? []) {
    const card = el('div', 'merchant-preset');
    card.dataset.active = String(preset.active);
    card.append(el('h3', 'merchant-preset-title', preset.label),
      el('p', 'merchant-preset-description', preset.description));
    const footer = el('div', 'merchant-preset-footer');
    const budget = el('div', 'merchant-preset-budget');
    const budgetText = preset.totalPointers === null ? '按实领' : preset.totalPointers === -1 ? '按可用库存' : preset.totalPointers + ' 根';
    budget.append(el('span', '', '总针数上限'), el('strong', '', budgetText));
    const action = preset.active ? '使用中' : '套用方案';
    const button = el('button', 'merchant-preset-apply', action);
    button.type = 'button';
    button.dataset.merchantPreset = preset.id;
    button.setAttribute('aria-label', action + ' · ' + preset.label);
    button.setAttribute('aria-pressed', String(preset.active));
    button.disabled = saving || preset.active;
    button.onclick = () => {
      if (current === account && !button.disabled) return saveSeaMerchantSetting('preset', preset.id, displayed);
    };
    footer.append(budget, button);
    card.appendChild(footer);
    choices.appendChild(card);
  }
  presets.appendChild(choices);
  if (choices.children.length) section.appendChild(presets);
  const manual = el('details', 'merchant-manual-settings');
  manual.appendChild(el('summary', '', '手动调整活动设置'));
  manual.open = merchantManualOwner === account || !choices.children.length;
  manual.ontoggle = () => {
    if (current === account && manual.isConnected) merchantManualOwner = manual.open ? account : null;
  };
  section.appendChild(manual);
  renderActivitySettingsFields(manual, { data: seaMerchantSettingsData, fields: merchantActivityFields,
    statusBox: section, saving, statusText: seaMerchantSettingsStatus,
    prefix: 'sea-merchant', dataset: 'seaMerchantSetting', save: saveSeaMerchantSetting, title: '海商王',
    note: '自动升船以本期满级为目标，按实际钻石余额支付。指南针补购使用单独设置的每日预算。' });
}

function renderGuildShipSettings(box) {
  const account = current;
  if (guildShipSettingsOwner !== account || !guildShipSettingsData) {
    box.appendChild(el('p', 'dim', guildShipSettingsStatus || '正在读取联盟商船配置…'));
    return;
  }
  const section = component('ui-guild-ship-settings');
  const fieldContainers = new Map();
  for (const group of section.querySelectorAll('[data-ship-fields]')) {
    for (const key of group.dataset.shipFields.split(' ')) fieldContainers.set('guildShip.' + key, group);
  }
  renderActivitySettingsFields(box, { section, fieldContainers, data: guildShipSettingsData, fields: guildShipActivityFields,
    saving: savingGuildShipSettings.has(account), statusText: guildShipSettingsStatus,
    prefix: 'guild-ship', dataset: 'guildShipSetting', save: saveGuildShipSetting, title: '联盟商船' });
}

function renderActivitySettingsFields(box, { data, fields, saving, statusText, prefix, dataset, save, title, note, statusBox,
  section = el('div', statusBox ? 'merchant-field-list' : 'activity-settings'), fieldContainers }) {
  const account = current;
  const settings = data.settings;
  const activeFields = new Map();
  for (const field of fields) {
    const [group, key] = field.key.split('.');
    const value = settings[group][key];
    const visible = (!field.parent || activeFields.get(field.parent)) && (!field.when || field.when(settings));
    activeFields.set(field.key, visible && (field.kind !== 'switch' || value));
    if (!visible) continue;
    const row = el('div', 'config-row');
    row.dataset.kind = field.kind;
    const id = prefix + '-' + field.key.replaceAll('.', '-');
    const name = el('div', 'config-label-line');
    const label = el('label', 'config-label', field.label);
    label.htmlFor = id;
    name.appendChild(label);
    if (field.help) name.appendChild(makeHelpTip(field.label, field.help));
    const controlBox = el('div', 'config-control');
    let control, selectWrapper;
    if (field.kind === 'multi') {
      control = configMultiselect(field, id, {
        catalog: data.catalog, read: () => settings[group][key], disabled: saving,
        write: next => { if (current === account && !saving) return save(field.key, next); },
      });
    } else if (field.kind === 'choice') {
      selectWrapper = component('ui-select');
      control = selectWrapper.querySelector('select');
    } else {
      control = component(field.kind === 'switch' ? 'ui-event-switch' : 'ui-number');
    }
    control.id = id;
    control.dataset[dataset] = field.key;
    control.setAttribute('aria-label', field.label);
    control.disabled = saving;
    if (field.kind === 'switch') {
      setTaskSwitch(control, value);
      control.onclick = () => {
        if (current === account && !control.disabled) return save(field.key, !value);
      };
    } else if (field.kind !== 'multi') {
      if (field.kind === 'choice') {
        control.className = 'config-select';
        for (const [optionValue, text] of field.options) {
          const option = el('option', null, text);
          option.value = optionValue;
          control.appendChild(option);
        }
      } else {
        control.type = field.kind;
        control.required = true;
      }
      const rule = data.rules.numbers[field.key];
      if (field.kind === 'number') {
        control.min = rule.min;
        control.max = rule.max;
        control.step = 1;
      }
      control.value = value;
      control.onchange = () => {
        if (current !== account || control.disabled) return;
        const next = field.kind === 'number' ? control.valueAsNumber : control.value;
        let error = '';
        if (field.kind === 'number' && (!Number.isInteger(next) || next < rule.min || next > rule.max)) {
          error = field.label + '必须是 ' + rule.min + ' 到 ' + rule.max + ' 的整数';
        }
        if (field.kind === 'time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(next)) error = field.label + '格式无效';
        if (field.kind === 'choice' && !field.options.some(([optionValue]) => optionValue === next)) error = field.label + '选项无效';
        if (error) {
          control.value = value;
          reportError(new Error(error), '设置' + title);
          return;
        }
        if (next !== value) return save(field.key, next);
      };
    }
    if (field.unit) {
      const numberLine = el('div', 'config-number');
      numberLine.append(control, el('span', null, field.unit));
      controlBox.appendChild(numberLine);
    } else controlBox.appendChild(selectWrapper ?? control);
    row.append(name, controlBox);
    (fieldContainers?.get(field.key) ?? section).appendChild(row);
  }
  if (note) section.appendChild(el('p', 'dim', note));
  const status = el('p', 'dim', saving ? '正在保存…' : statusText);
  status.setAttribute('role', 'status');
  box.appendChild(section);
  (statusBox ?? section).appendChild(status);
}

async function refreshSeaMerchantSettings(account) {
  if (!account || savingSeaMerchantSettings.has(account)) return;
  const version = ++seaMerchantSettingsVersion;
  try {
    const data = await call('/api/merchant/settings?account=' + encodeURIComponent(account));
    if (account !== current || seaMerchantSettingsOwner !== account || version !== seaMerchantSettingsVersion) return;
    setConsoleValue('activities', 'seaMerchantSettingsData', data);
    setConsoleValue('activities', 'seaMerchantSettingsStatus', '');
  } catch {
    if (account !== current || seaMerchantSettingsOwner !== account || version !== seaMerchantSettingsVersion) return;
    setConsoleValue('activities', 'seaMerchantSettingsStatus', '海商王配置读取失败，请刷新重试。');
  }
}

async function saveSeaMerchantSetting(key, value, displayed = seaMerchantSettingsData) {
  const account = current;
  if (!account || seaMerchantSettingsOwner !== account || !seaMerchantSettingsData || savingSeaMerchantSettings.has(account)) return;
  const version = ++seaMerchantSettingsVersion;
  savingSeaMerchantSettings.add(account);
  setConsoleValue('activities', 'seaMerchantSettingsStatus', '');
  renderActivityDetail();
  let failure = null;
  try {
    if (!await configFlush()) throw new Error('配置尚未保存，请先处理配置页的提示');
    if (account !== current || seaMerchantSettingsOwner !== account || version !== seaMerchantSettingsVersion) return;
    const latest = key === 'preset' ? displayed : await call('/api/merchant/settings?account=' + encodeURIComponent(account));
    if (account !== current || seaMerchantSettingsOwner !== account || version !== seaMerchantSettingsVersion) return;
    const saved = await call('/api/merchant/settings?account=' + encodeURIComponent(account), {
      method: 'POST', body: JSON.stringify({ key, value, revision: latest.revision, baseRevision: latest.baseRevision, confirm: true }),
    });
    if (account === current && seaMerchantSettingsOwner === account && version === seaMerchantSettingsVersion) {
      setConsoleValue('activities', 'seaMerchantSettingsData', saved);
      loopSettingsRevision = saved.revision;
    }
  } catch (error) {
    failure = error;
    if (account === current && seaMerchantSettingsOwner === account) reportError(error, '保存海商王配置');
  } finally {
    savingSeaMerchantSettings.delete(account);
    if (account === current && seaMerchantSettingsOwner === account) {
      await refreshSeaMerchantSettings(account);
      if (account === current && seaMerchantSettingsOwner === account) {
        if (failure) setConsoleValue('activities', 'seaMerchantSettingsStatus', failure.message);
        renderActivityTabs();
      }
    }
  }
}

async function refreshGuildShipSettings(account) {
  if (!account || savingGuildShipSettings.has(account)) return;
  const version = ++guildShipSettingsVersion;
  try {
    const data = await call('/api/guild-ship/settings?account=' + encodeURIComponent(account));
    if (account !== current || guildShipSettingsOwner !== account || version !== guildShipSettingsVersion) return;
    setConsoleValue('activities', 'guildShipSettingsData', data);
    setConsoleValue('activities', 'guildShipSettingsStatus', '');
  } catch {
    if (account !== current || guildShipSettingsOwner !== account || version !== guildShipSettingsVersion) return;
    setConsoleValue('activities', 'guildShipSettingsStatus', '联盟商船配置读取失败，请刷新重试。');
  }
}

async function saveGuildShipSetting(key, value) {
  const account = current;
  if (!account || guildShipSettingsOwner !== account || !guildShipSettingsData || savingGuildShipSettings.has(account)) return;
  const version = ++guildShipSettingsVersion;
  savingGuildShipSettings.add(account);
  setConsoleValue('activities', 'guildShipSettingsStatus', '');
  renderActivityDetail();
  let failure = null;
  try {
    if (!await configFlush()) throw new Error('配置尚未保存，请先处理配置页的提示');
    if (account !== current || guildShipSettingsOwner !== account || version !== guildShipSettingsVersion) return;
    const latest = await call('/api/guild-ship/settings?account=' + encodeURIComponent(account));
    if (account !== current || guildShipSettingsOwner !== account || version !== guildShipSettingsVersion) return;
    const saved = await call('/api/guild-ship/settings?account=' + encodeURIComponent(account), {
      method: 'POST', body: JSON.stringify({ key, value, revision: latest.revision, baseRevision: latest.baseRevision, confirm: true }),
    });
    if (account === current && guildShipSettingsOwner === account && version === guildShipSettingsVersion) {
      setConsoleValue('activities', 'guildShipSettingsData', saved);
      loopSettingsRevision = saved.revision;
    }
  } catch (error) {
    failure = error;
    if (account === current && guildShipSettingsOwner === account) reportError(error, '保存联盟商船配置');
  } finally {
    savingGuildShipSettings.delete(account);
    if (account === current && guildShipSettingsOwner === account) {
      await refreshGuildShipSettings(account);
      if (account === current && guildShipSettingsOwner === account) {
        if (failure) setConsoleValue('activities', 'guildShipSettingsStatus', failure.message);
        renderActivityTabs();
      }
    }
  }
}

function renderActivityOrder() {
  const materials = clear($('activities-order')), data = activitiesData;
  if (data.order?.materials.length && !data.order.finished) {
    materials.appendChild(el('p', 'dim', data.order.ready
      ? '商人订单材料已齐，已预留整单用量，可提交订单或开启自动运行。'
      : '商人订单尚缺材料，可按下方报价购买，也可由已开启的自动完成按配置补料。'));
    const submit = smallButton('提交整单');
    submit.disabled = !data.order.ready;
    submit.onclick = () => confirmWeekOrderAction('submit');
    materials.appendChild(submit);
    materials.appendChild(table(['材料', '需要', '库存', '还缺', '生产地点', '当前状态', '钻石购买'], data.order.materials.map(row => {
      const cost = row.price * row.missing, buy = smallButton(cost + ' 钻');
      buy.onclick = () => confirmWeekOrderAction('buy', { itemId: row.id, quantity: row.missing, cost });
      return [row.name, String(row.required), String(row.owned), row.missing ? String(row.missing) : '已齐',
        row.seed ? '农田' : row.factory ? row.factory.name + ' · ' + row.factory.required + ' 级' : '无工厂配方',
        row.seed ? row.farmStatus : !row.factory ? '—' : row.factory.level === null ? '等级未知' : row.factory.level ? row.factory.level + ' 级' + (row.factory.constructing ? ' · 升级中' : '') : row.factory.constructing ? '建造中' : '未建造',
        row.missing && row.price ? buy : row.missing ? '无售价' : '—'];
    })));
  } else materials.textContent = data.orderError ? '未能读取材料，详情见运行日志' : !data.order ? '不差钱商人活动未开放' : data.order.finalReady ? '本期商人订单已全部交付，可领取最终奖励。' : data.order.finished ? '本期商人订单已完成' : '当前没有材料需求';
}

function confirmWeekOrderAction(action, payload = {}) {
  const account = activitiesAccount, order = activitiesData?.order;
  if (!order || account !== current) return;
  const row = order.materials.find(item => item.id === payload.itemId);
  const detail = action === 'buy'
    ? row.name + ' ×' + payload.quantity + '，共 ' + payload.cost + ' 钻石'
    : order.materials.map(item => item.name + ' ×' + item.required).join('、');
  const key = account + ':week-order:' + action + ':' + (payload.itemId || '');
  openConfirm(action === 'buy' ? '钻石购买商人订单材料' : '提交整份商人订单', [el('p', '', detail)], async () => {
    if (account !== current || account !== activitiesAccount) throw Error('账号已切换，请刷新');
    if (snapshot.paused || disconnected.has(account)) throw Error('请先连接账号并恢复运行');
    if (pendingActivities.has(key)) return;
    pendingActivities.add(key);
    try {
      await call('/api/week-order/' + action + '?account=' + encodeURIComponent(account), {
        method: 'POST', body: JSON.stringify({ confirm: true, orderKey: order.orderKey, ...payload }),
      });
    } finally {
      pendingActivities.delete(key);
      if (account === current) await refreshActivities();
    }
  });
}

async function refreshActivities() {
  if (riverBatch) riverBatch.stop = true;
  const version = ++activitiesVersion, account = current;
  clearTimeout(activityExpiryTimer);
  ++discoveryVersion;
  const changed = activitiesAccount !== account;
  if (changed) {
    riverReview = null;
    riverNotice = null;
    setConsoleValue('activities', 'activitiesAccount', account);
    setConsoleValue('activities', 'activitiesData', null);
    setConsoleValue('activities', 'selectedActivity', activitySelections.get(account) || null);
    clear($('activity-tabs'));
    $('activity-panel').hidden = true;
    for (const id of ['activities-list', 'activities-order']) clear($(id));
    setConsoleValue('activities', 'merchantSettingsOwner', account);
    setConsoleValue('activities', 'merchantSettingsData', null);
    setConsoleValue('activities', 'merchantSettingsStatus', '');
    ++merchantSettingsVersion;
    setConsoleValue('activities', 'heroRaidSettingsOwner', account);
    setConsoleValue('activities', 'heroRaidSettingsData', null);
    setConsoleValue('activities', 'heroRaidSettingsStatus', '');
    ++heroRaidSettingsVersion;
    setConsoleValue('activities', 'seaMerchantSettingsOwner', account);
    setConsoleValue('activities', 'seaMerchantSettingsData', null);
    setConsoleValue('activities', 'seaMerchantSettingsStatus', '');
    ++seaMerchantSettingsVersion;
    setConsoleValue('activities', 'guildShipSettingsOwner', account);
    setConsoleValue('activities', 'guildShipSettingsData', null);
    setConsoleValue('activities', 'guildShipSettingsStatus', '');
    ++guildShipSettingsVersion;
    setConsoleValue('activities', 'activityAutomationOwner', account);
    setConsoleValue('activities', 'activityAutomationData', null);
    setConsoleValue('activities', 'activityAutomationStatus', '');
    ++activityAutomationVersion;
  }
  if ($('tab-activities').classList.contains('hidden')) return;
  const status = $('activities-status');
  const isCurrent = () => version === activitiesVersion && account === current;
  const selectionVersion = discoveryVersion;
  const preferredSelection = activitySelections.get(account) || selectedActivity;
  const render = provisional => {
    // A partial catalog may not contain the remembered tab yet. Restore it when
    // it becomes available, unless the user has selected another tab meanwhile.
    if (selectionVersion === discoveryVersion) setConsoleValue('activities', 'selectedActivity', preferredSelection);
    renderActivityTabs(provisional);
  };
  const isUnavailable = () => !account || snapshot.connected !== true || snapshot.paused || disconnected.has(account);
  const offlineStatus = () => !account ? '请先选择账号' : snapshot.paused ? '账号已暂停，可修改活动配置'
    : snapshot.loginTimestampExpired ? '登录时间戳已过期，请在账号页重新授权' : snapshot.reconnecting ? '账号正在重连，连接恢复后将自动同步活动'
    : '账号未连接，可先配置活动';
  status.textContent = isUnavailable() ? offlineStatus() : '正在同步活动进度…';
  if (activitiesData) {
    // Keep the list visible while refreshing, but require live confirmation for
    // game actions; saved settings remain editable throughout the refresh.
    setConsoleValue('activities', 'activitiesData', { ...activitiesData, catalogOnly: true, status: {} });
  }
  if (account) render(true);

  const refreshSettings = (refresh, matches) => refresh(account).then(() => {
    if (!isCurrent() || $('tab-activities').classList.contains('hidden')) return;
    const row = activityRows().find(item => item.id === selectedActivity);
    if (row && matches(row)) renderActivityDetail();
  });
  // Configuration and live game reads are independent. A slow unrelated
  // settings endpoint must not hold the activity list or selected settings back.
  const settingsReady = Promise.all([
    refreshSettings(refreshMerchantSettings, row => row.weekType === 5),
    refreshSettings(refreshHeroRaidSettings, isHeroRaidActivity),
    refreshSettings(refreshSeaMerchantSettings, isSeaMerchantActivity),
    refreshSettings(refreshGuildShipSettings, isGuildShipActivity),
    refreshSettings(refreshActivityAutomation, row => row.weekType !== 5 && !isHeroRaidActivity(row) && !isSeaMerchantActivity(row) && !isGuildShipActivity(row)),
  ]);
  let liveSettled = false;
  let catalogRead;
  const readCatalog = () => catalogRead ??= call('/api/activities/catalog?account=' + encodeURIComponent(account)).catch(() => null);
  const unavailable = isUnavailable();
  if (account && (changed || !activitiesData || unavailable)) {
    void readCatalog().then(data => {
      if (!data || !isCurrent() || liveSettled) return;
      setConsoleValue('activities', 'activitiesData', data);
      setConsoleValue('activities', 'activitiesReceivedAt', Date.now());
      render(true);
    });
  }
  if (unavailable) {
    status.textContent = offlineStatus();
    await Promise.all([settingsReady, catalogRead]);
    return;
  }
  try {
    const data = await call('/api/activities?account=' + encodeURIComponent(account));
    liveSettled = true;
    if (!isCurrent()) return;
    if (isUnavailable()) {
      setConsoleValue('activities', 'activitiesData', { ...data, catalogOnly: true, status: {} });
      setConsoleValue('activities', 'activitiesReceivedAt', Date.now());
      status.textContent = offlineStatus();
      render(true);
      return;
    }
    // A settings save can overlap this read. Preserve the newer local value.
    for (const task of data.eventTasks) {
      const local = activityTaskEdits.get(account + ':' + task.key);
      if (local && (local.pending || local.version >= version)) task.enabled = local.enabled;
    }
    if (riverReview && !data.activities.some(row => data.status?.[row.id]?.boardInput &&
        JSON.stringify([account, row.id, row.startTime]) === riverReview.scope)) riverReview = null;
    setConsoleValue('activities', 'activitiesData', data);
    setConsoleValue('activities', 'activitiesReceivedAt', Date.now());
    status.textContent = [data.catalogError, ...(data.notes || [])].filter(Boolean).join(' ')
      || (data.activities.length ? '' : '当前没有已下发的限时或周期活动');
    render(false);
    const boundaries = data.activities.flatMap(row => [row.startTime, row.endTime]).filter(time => time > activityNow());
    if (boundaries.length) activityExpiryTimer = setTimeout(() => {
      renderActivityTabs();
      refreshActivities();
    }, Math.min(2147483647, Math.max(1, Math.ceil((Math.min(...boundaries) - activityNow()) * 1000))));
  } catch {
    liveSettled = true;
    if (!isCurrent()) return;
    const data = await readCatalog();
    if (!isCurrent()) return;
    if (data) {
      setConsoleValue('activities', 'activitiesData', data);
      setConsoleValue('activities', 'activitiesReceivedAt', Date.now());
    }
    status.textContent = activitiesData?.activities.length ? '活动同步失败，当前展示已保存的活动时间。请刷新重试。' : '活动读取失败，请刷新重试。详情见运行日志';
    render(true);
  } finally {
    await settingsReady;
  }
}
$('activities-refresh').onclick = refreshActivities;
