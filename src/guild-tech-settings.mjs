import { rowsForSeason } from './season-config.mjs';

// 赛季切换会改变编号，第一、二赛季还曾重新分配编号尾数。按科技类型和名称匹配，
// 保留「世界」和「职级世界」的同名科技，以及各自独立的 I–IV 前置节点。
const signature = row => JSON.stringify([row.type, row.name || row.techId]);
const category = type => type === '世界' ? '世界发展' : type === '英雄' ? '世界战斗' : '职级科技';

export function guildTechCatalog(config, season) {
  const definitions = config?.tables?.GuildTechCfg?.data ?? [];
  const ids = new Map(), limits = {};
  for (const row of definitions) {
    const key = signature(row);
    if (!ids.has(key)) ids.set(key, []);
    ids.get(key).push(String(row.techId));
    limits[row.techId] = 0;
  }
  for (const row of config?.tables?.TechUnlockCfg?.data ?? []) {
    if (Object.hasOwn(limits, row.techId) && Number.isSafeInteger(row.maxLevel)) {
      limits[row.techId] = Math.max(limits[row.techId], row.maxLevel);
    }
  }
  const current = rowsForSeason(definitions, season || Number.MAX_SAFE_INTEGER);
  const options = current.map(row => ({
    value: String(row.techId), label: row.name || '科技 ' + row.techId, category: category(row.type),
    group: row.group?.replace(/\s+/g, ' ') || '其他', ids: ids.get(signature(row)), maxLevel: limits[row.techId],
  }));
  return { guildTech: options, guildTechLimits: limits };
}

export function canAutoUpgradeTech(preference, option, level) {
  if (!preference.autoTech || !option || !preference.techIds?.length) return false;
  const ids = option.ids.filter(id => preference.techIds.includes(id));
  return ids.length > 0 && ids.every(id => level < (preference.techLevels?.[id] ?? Infinity));
}
