import { waitForChallenge } from './battle-pacing.mjs';
import { toNumber } from './client.mjs';
import { strongestExpeditionFormation } from './lineups.mjs';
import { formationSignature } from './saved-lineups.mjs';
import { wireUid } from './hero-equipment.mjs';

const rows = (config, table) => config?.tables?.[table]?.data ?? [];
const read = client => client.request('ExpeditionInfoRequest', {}, 'ExpeditionInfoResponse');
const skip = reason => ({ label: '自动远征', skipped: true, reason });
const positive = value => Number.isSafeInteger(value) && value > 0;
const sameRound = (fresh, info) => fresh?.raidId === info.raidId && fresh.endTime === info.endTime;
const livingIds = heroes => (heroes ?? []).filter(hero => toNumber(hero.hp) > 0).map(hero => hero.heroId).sort().join('\n');
const preferredBuff = info => {
  const available = info.stageBuff ?? [];
  if (info.hero?.some(hero => toNumber(hero.hp) <= 0) && available.includes(1002)) return 1002;
  return [1001, 1002].find(id => available.includes(id)) ?? available[0];
};

export async function runExpedition(client, protocol, config, player, { enabled, ledger, wait, settings } = {}) {
  const unlockedAt = rows(config, 'ModuleOpenCfg').find(row => row.moduleId === '远征')?.playerLevel;
  if (!positive(unlockedAt)) return skip('缺少远征开放等级配置');
  if (!(player?.level >= unlockedAt)) return skip('远征在角色 ' + unlockedAt + ' 级开放');
  if (!enabled?.()) return skip('自动远征已暂停');
  if (!ledger) return skip('远征操作记录不可用');
  if (!protocol?.ExpeditionInfoRequest || !protocol.ExpeditionInfoResponse) return skip('当前游戏协议不支持读取远征');

  const epoch = client.connectionEpoch;
  const active = () => enabled() && client.connected !== false && client.connectionEpoch === epoch;
  const info = await read(client);
  if (!info?.raidId || !info.hero?.length) return skip('请先在游戏内开启本期远征并选择参战英雄');
  const now = () => Math.floor((Date.now() + (client.serverClockOffsetMs || 0)) / 1000);
  if (!positive(info.endTime) || info.endTime <= now()) return skip('本期远征已结束或时间尚未同步');
  const stages = rows(config, 'ExpeditionStageCfg').filter(row => row.raidId === info.raidId).map(row => row.stageId).sort((a, b) => a - b);
  if (!stages.length || stages.some(id => !positive(id)) || new Set(stages).size !== stages.length
    || (info.passedStage !== 0 && !stages.includes(info.passedStage))) return skip('远征关卡配置与服务器进度不一致');
  const key = suffix => 'expedition:' + info.raidId + ':' + info.endTime + ':' + suffix;
  const beforeSend = () => {
    if (!active() || now() >= info.endTime) throw Object.assign(new Error('自动远征已暂停或本期远征已结束'), { notSent: true });
  };

  async function tracked(suffix, request, response, body, confirm) {
    const operationKey = key(suffix);
    if (ledger.hasKey(operationKey)) return null;
    beforeSend();
    const token = ledger.reserve({}, {}, {}, { uniqueKey: operationKey });
    let sent = false;
    try {
      const reply = await client.request(request, body, response, 15000, beforeSend);
      sent = true;
      if (!confirm(reply)) return null;
      ledger.confirm(token);
      return reply;
    } catch (error) {
      if (!sent && (error.notSent || error.prompt && error.request === request)) ledger.cancel(token);
      throw error;
    }
  }

  const results = [];
  if (settings?.sweep !== false && protocol.ExpeditionSweepRequest && protocol.ExpeditionSweepResponse) {
    for (const raidId of [...new Set(info.passedRaid ?? [])].filter(id => positive(id) && id !== info.raidId)) {
      const reply = await tracked('sweep:' + raidId, 'ExpeditionSweepRequest', 'ExpeditionSweepResponse', { raidId },
        value => positive(value?.endTime) && positive(value?.passedStage));
      if (reply) results.push('已扫荡远征副本 ' + raidId);
    }
  }

  if (settings?.freePass && protocol.BattlePassRequest && protocol.BattlePassResponse
    && protocol.BattlePassGotRewardRequest && protocol.BattlePassGotRewardResponse) {
    const pass = await client.request('BattlePassRequest', { type: 1 }, 'BattlePassResponse');
    if (positive(pass?.endTime) && pass.endTime > now() && Array.isArray(pass.got)) {
      const tiers = rows(config, 'ExpeditionBattlePassCfg').filter(tier => tier.reqScore <= pass.score && tier.freeReward?.length);
      const unclaimed = tiers.filter(tier => !pass.got.find(item => item.stage === tier.rwdId)?.freeGot);
      if (unclaimed.length && pass.activePay === true) results.push('远征战令包含付费档位，本轮未发送通用领奖请求');
      else if (unclaimed.length) {
        const reply = await tracked('free-pass:' + pass.endTime + ':' + pass.score, 'BattlePassGotRewardRequest', 'BattlePassGotRewardResponse', { type: 1 },
          async value => {
            if (!Array.isArray(value?.got)) return false;
            const after = await client.request('BattlePassRequest', { type: 1 }, 'BattlePassResponse');
            return after.endTime === pass.endTime && unclaimed.every(tier => after.got?.find(item => item.stage === tier.rwdId)?.freeGot);
          });
        if (reply) results.push('已领取远征免费战令奖励');
      }
    }
  }

  let current = await read(client);
  if (!sameRound(current, info)) return { label: '自动远征', ok: results.length > 0, note: results.join('；'), skipped: results.length === 0, reason: '远征周期已变化，下轮重新读取' };
  if (current.stageBuff?.length && settings?.challenge !== false) {
    if (!protocol.ExpeditionChooseBuffRequest || !protocol.ExpeditionChooseBuffResponse) return skip('当前游戏协议不支持自动选择远征增益');
    const buffId = preferredBuff(current);
    const chosen = await tracked('buff:' + (current.passedStage ?? 0), 'ExpeditionChooseBuffRequest', 'ExpeditionChooseBuffResponse',
      { raidId: info.raidId, buffId }, value => Array.isArray(value?.hero));
    if (!chosen) return results.length ? { label: '自动远征', ok: true, note: results.join('；') } : skip('远征增益选择尚未确认');
    results.push('已选择远征增益');
    current = await read(client);
    if (!sameRound(current, info) || current.stageBuff?.length) return skip('远征增益尚未同步，下轮重新检查');
  }

  const challengeEnabled = settings?.challenge !== false;
  let challenged = 0;
  let terminalReason = '';
  while (challengeEnabled && active()) {
    const passed = current.passedStage ?? 0;
    const stage = stages.find(id => id > passed);
    if (!stage) break;
    if (settings?.minHpPercent > 0) {
      const lowestPercent = await lowestHeroHealthPercent(client, protocol, current);
      if (lowestPercent !== null && lowestPercent < settings.minHpPercent) { terminalReason = '英雄血量低于 ' + settings.minHpPercent + '%，已停止挑战'; break; }
    }
    if (settings?.stopOnDeath !== false && current.hero.some(hero => toNumber(hero.hp) <= 0)
      && !current.stageBuff?.includes(1002)) { terminalReason = '英雄阵亡，已按设置停止挑战'; break; }
    if (current.stageBuff?.length) {
      if (!protocol.ExpeditionChooseBuffRequest || !protocol.ExpeditionChooseBuffResponse) { terminalReason = '当前游戏协议不支持自动选择远征增益'; break; }
      const buffId = preferredBuff(current);
      const chosen = await tracked('buff:' + passed, 'ExpeditionChooseBuffRequest', 'ExpeditionChooseBuffResponse', { raidId: info.raidId, buffId }, value => Array.isArray(value?.hero));
      if (!chosen) { terminalReason = '远征增益选择尚未确认'; break; }
      current = await read(client);
      if (!sameRound(current, info) || current.stageBuff?.length) { terminalReason = '远征增益尚未同步'; break; }
    }
    if (settings?.stopOnDeath !== false && current.hero.some(hero => toNumber(hero.hp) <= 0)
      && !current.stageBuff?.includes(1002)) { terminalReason = '英雄阵亡，已按设置停止挑战'; break; }
    const operationKey = key('stage:' + stage);
    if (ledger.hasKey(operationKey)) { terminalReason = '第 ' + stage + ' 关已提交，等待服务器进度更新'; break; }
    const formation = await strongestExpeditionFormation(client, config, player, current);
    if (!formation) { terminalReason = '本期没有可用的远征阵容'; break; }
    const signature = formationSignature(formation);
    const signatureOf = value => value && formationSignature(value);
    const previousPassed = current.passedStage ?? 0;
    const previousLiving = livingIds(current.hero);
    const unchanged = fresh => sameRound(fresh, info) && (fresh.passedStage ?? 0) === previousPassed
      && livingIds(fresh.hero) === previousLiving;
    if (!protocol.ExpeditionChallengeRequest || !protocol.ExpeditionChallengeResponse
      || !protocol.ExpeditionSaveFormationRequest || !protocol.ExpeditionSaveFormationResponse) { terminalReason = '当前游戏协议不支持自动远征挑战'; break; }
    await waitForChallenge(client, { wait, beforeSend });
    let fresh = await read(client);
    if (!unchanged(fresh)) { terminalReason = '远征状态已变化，下轮重新选择'; break; }
    if (signatureOf(fresh.formation) !== signature) {
      const reply = await client.request('ExpeditionSaveFormationRequest', {
        raidId: info.raidId, formation: { ...formation, petUid: wireUid(formation.petUid) },
      }, 'ExpeditionSaveFormationResponse', 15000, beforeSend);
      if (signatureOf(reply?.formation) !== signature) throw new Error('服务器未确认远征阵容');
      fresh = await read(client);
      if (!unchanged(fresh) || signatureOf(fresh.formation) !== signature) { terminalReason = '远征阵容尚未同步'; break; }
    }
    const reply = await tracked('stage:' + stage, 'ExpeditionChallengeRequest', 'ExpeditionChallengeResponse', { raidId: info.raidId, stageId: stage },
      value => value?.raidId === info.raidId && value.stageId === stage);
    if (!reply) { terminalReason = '服务器尚未确认第 ' + stage + ' 关，本关不会自动重试'; break; }
    challenged++;
    current = await read(client);
    if (!sameRound(current, info) || (current.passedStage ?? 0) < stage) { terminalReason = '服务器尚未确认第 ' + stage + ' 关'; break; }
    const lowestPercent = await lowestHeroHealthPercent(client, protocol, current);
    if (settings?.stopOnDeath !== false && current.hero.some(hero => toNumber(hero.hp) <= 0)
      && !current.stageBuff?.includes(1002)) { terminalReason = '英雄阵亡，已按设置停止挑战'; break; }
    if (settings?.minHpPercent > 0 && lowestPercent !== null && lowestPercent < settings.minHpPercent) { terminalReason = '英雄血量低于 ' + settings.minHpPercent + '%，已停止挑战'; break; }
  }

  if (!challengeEnabled) terminalReason = terminalReason || '自动挑战新关已关闭';
  if (settings?.finalReward !== false && (current.passedStage ?? 0) >= stages.at(-1) && !current.gotFinal
    && protocol.ExpeditionGotFinalRewardRequest) {
    const operationKey = key('final-reward');
    let reward = null;
    if (!ledger.hasKey(operationKey)) {
      beforeSend();
      const token = ledger.reserve({}, {}, {}, { uniqueKey: operationKey });
      let sent = false;
      try {
        await client.sendWatch('ExpeditionGotFinalRewardRequest', { raidId: info.raidId }, { beforeSend });
        sent = true;
        if ((await read(client)).gotFinal === true) { ledger.confirm(token); reward = true; }
      } catch (error) {
        if (!sent && (error.notSent || error.prompt && error.request === 'ExpeditionGotFinalRewardRequest')) ledger.cancel(token);
        throw error;
      }
    }
    if (reward) results.push('已领取远征最终奖励');
  }
  if (challenged) results.unshift('已连续挑战 ' + challenged + ' 关');
  if (terminalReason) results.push(terminalReason);
  if (!results.length) return current.gotFinal ? { ...skip('本期远征已完成'), nextCheck: current.endTime } : skip('当前没有可执行的远征操作');
  return { label: '自动远征', ok: challenged > 0 || results.some(value => value.startsWith('已')), note: results.join('；'), nextCheck: current.gotFinal ? current.endTime : undefined };
}

async function lowestHeroHealthPercent(client, protocol, info) {
  if (!protocol.AllHeroRequest || !protocol.AllHeroResponse) return null;
  const heroes = await client.request('AllHeroRequest', {}, 'AllHeroResponse');
  const health = new Map((heroes.heroes ?? []).map(hero => [hero.heroId,
    toNumber(hero.attributes?.find(attribute => attribute.attr === 1)?.value)]));
  const ratios = (info.hero ?? []).filter(hero => toNumber(hero.hp) > 0).map(hero => {
    const maxHp = health.get(hero.heroId);
    return Number.isFinite(maxHp) && maxHp > 0 ? toNumber(hero.hp) * 100 / maxHp : null;
  }).filter(value => value !== null);
  return ratios.length ? Math.min(...ratios) : null;
}
