import { exactAutomationId, automationWireId } from './automation-policy.mjs';
import { clock, dayOf, natural, positive, table } from './activity-actions.mjs';
import { festivalTaskWindow } from './activity-availability.mjs';
import { holidaySub, isHoliday } from './holiday-tasks.mjs';
import { rowsForSeason } from './season-config.mjs';
import { claimOnce } from './extra-free-rewards.mjs';

const distinct = (rows, key) => Array.isArray(rows) && new Set(rows.map(row => row[key])).size === rows.length;
const validTasks = tasks => distinct(tasks, 'taskId') && tasks.every(t => positive(t.taskId) && natural(t.progress));

// 推送只包含发生变化的格子，不替换整张九宫格，也不跨活动或跨期合并。
export function applyBingoUpdate(client, body) {
  const id = exactAutomationId(body?.activityId);
  if (!id || !validTasks(body.task)) return;
  const rows = client.festivals?.filter(row => isHoliday(row) && exactAutomationId(row.activityId) === id);
  if (rows?.length !== 1) return;
  const sub = holidaySub(rows[0], 'holidayBingo', clock(client), festivalTaskWindow);
  const detail = sub?.bingoTaskDetail;
  if (!validTasks(detail?.task)) return;
  const tasks = new Map(detail.task.map(t => [t.taskId, t]));
  for (const t of body.task) tasks.set(t.taskId, t);
  detail.task = [...tasks.values()];
}

function bingoPlan({ config, row, sub, now, ledger }) {
  const detail = sub.bingoTaskDetail, season = detail?.taskSeason;
  const window = festivalTaskWindow(row, sub);
  if (!window || !positive(season) || !validTasks(detail.task) || !distinct(detail.dayRecord, 'day')) return null;
  const tasks = rowsForSeason(table(config, 'YuanDanActivityTaskCfg'), season);
  if (!tasks.length || !distinct(tasks, 'taskId')) return null;
  const seasonGroup = tasks[0].season;
  const progress = new Map(detail.task.map(t => [t.taskId, t.progress]));
  const prefix = `bingo:${exactAutomationId(row.activityId)}:${row.startTime}:${window.startTime}:${seasonGroup}:`;
  const records = ledger?.keyRecords(prefix) ?? {};
  const candidates = [], confirmed = [];
  const today = Math.min(7, dayOf(now) - dayOf(window.startTime) + 1);
  let complete = 0;
  for (let day = 1; day <= today; day++) {
    const record = detail.dayRecord.find(r => r.day === day);
    const cells = tasks.filter(t => t.day === day);
    const lines = table(config, 'YuanDanTaskLinkCfg').filter(t => t.day === day);
    if (cells.length !== 9 || !distinct(cells, 'taskSerial') || lines.length !== 8 || !distinct(lines, 'linkId')
      || !cells.every(t => positive(t.taskId) && positive(t.taskSerial) && t.taskSerial <= 9 && positive(t.taskTarget))
      || record && (!Array.isArray(record.claimedLine) || typeof record.claimedFull !== 'boolean')) continue;
    const done = new Set(cells.filter(t => progress.get(t.taskId) >= t.taskTarget).map(t => t.taskSerial));
    complete += done.size;
    function add(lineId, claimed, eligible, rewards) {
      const key = prefix + day + ':' + lineId;
      if (claimed) {
        if (records[key]?.confirmed === false) confirmed.push(key);
      } else if (eligible && !records[key] && rewards?.length) candidates.push({ key, day, lineId, rewards });
    }
    for (const { linkId, taskSeq, rewards } of lines) {
      if (!positive(linkId) || !Array.isArray(taskSeq) || taskSeq.length !== 3 || new Set(taskSeq).size !== 3) continue;
      add(linkId, record?.claimedLine.includes(linkId), taskSeq.every(seq => done.has(seq)), rewards);
    }
    const full = table(config, 'YuanDanTaskRewardCfg').filter(t => t.season === seasonGroup && t.day === day);
    if (full.length === 1) add(0, record?.claimedFull, done.size === 9, full[0].rewards);
  }
  return { candidates, confirmed, text: `已完成 ${complete}/${today * 9} 格 · 可领 ${candidates.length} 项`, ready: !!candidates.length };
}

export function bingoView(ctx) {
  return bingoPlan(ctx) ?? { text: '连线进度或赛季尚未同步', ready: false };
}

export async function runBingo({ client, config, row, sub, ledger, allowed, emit, scheduler, matchesReward }) {
  const plan = () => bingoPlan({ config, row, sub, ledger, now: clock(client) });
  const state = plan();
  scheduler?.defer('holidayBingo', Math.min(scheduler.nextDay(), scheduler.now() + (state?.candidates.length > 9 ? 15 : 180)));
  if (!state || !ledger) return emit({ skipped: true, reason: '连线进度、赛季或记录尚未同步' });
  for (const key of state.confirmed) ledger.resolveKey(key, true);
  if (!state.ready) return emit({ skipped: true, reason: state.text });
  for (const { key, day, lineId, rewards } of state.candidates.slice(0, 9)) {
    if (!allowed()) break;
    const body = { activityId: automationWireId(row.activityId), day };
    if (lineId) body.lineId = lineId;
    let sent = false, rewarded = false;
    const onReward = msg => {
      if (sent && msg.name === 'GotRewardResponse' && matchesReward(msg.body, rewards)) rewarded = true;
    };
    client.on('message', onReward);
    try {
      await claimOnce(client, { ledger, key, title: `九宫格第 ${day} 天 · ${lineId ? '连线 ' + lineId : '全清'}`,
        request: lineId ? 'ClaimBingoTaskLineRequest' : 'ClaimBingoTaskFinishRequest', body, response: null,
        enabled: allowed, report: emit, beforeSend() {
          // 预留后账本已含本次记录，发送前仅按最新游戏数据复核。
          if (!allowed() || !bingoPlan({ config, row, sub, now: clock(client) })?.candidates.some(c => c.key === key)) {
            throw Object.assign(Error('连线状态已变化'), { notSent: true });
          }
          sent = true;
        }, verify: () => rewarded || plan()?.confirmed.includes(key) });
    } finally { client.off('message', onReward); }
  }
}
