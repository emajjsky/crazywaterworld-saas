import { waitForChallenge } from './battle-pacing.mjs';
import { toNumber } from './client.mjs';
import { strongestExpeditionFormation } from './lineups.mjs';
import { formationSignature } from './saved-lineups.mjs';
import { wireUid } from './hero-equipment.mjs';

const rows = (config, table) => config?.tables?.[table]?.data ?? [];
const read = client => client.request('ExpeditionInfoRequest', {}, 'ExpeditionInfoResponse');
const skip = reason => ({ label: '自动远征', skipped: true, reason });
const positive = value => Number.isSafeInteger(value) && value > 0;

export async function runExpedition(client, protocol, config, player, { enabled, ledger, wait } = {}) {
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
  const passed = info.passedStage ?? 0;
  if (!stages.length || stages.some(id => !positive(id)) || new Set(stages).size !== stages.length || (passed !== 0 && !stages.includes(passed))) {
    return skip('远征关卡配置与服务器进度不一致');
  }
  const stage = stages.find(id => id > passed);
  const sameRound = fresh => fresh?.raidId === info.raidId && fresh.endTime === info.endTime;
  const operationKey = suffix => 'expedition:' + info.raidId + ':' + info.endTime + ':' + suffix;
  const beforeSend = () => {
    if (!active() || now() >= info.endTime) throw Object.assign(new Error('自动远征已暂停或本期远征已结束'), { notSent: true });
  };

  async function submit(suffix, request, write, confirmed) {
    const key = operationKey(suffix);
    if (ledger.hasKey(key)) return skip('本次操作已提交，等待远征进度更新');
    beforeSend();
    const token = ledger.reserve({}, {}, {}, { uniqueKey: key });
    let acknowledged = false;
    try {
      await write();
      acknowledged = true;
      const fresh = await read(client);
      if (sameRound(fresh) && confirmed(fresh)) {
        ledger.confirm(token);
        return { label: '自动远征', ok: true, note: stage ? '已通过远征关卡 ' + stage : '已领取远征通关奖励' };
      }
      return skip(stage ? '服务器尚未确认通关，本期该关不会自动重试' : '服务器尚未确认领奖，等待进度更新');
    } catch (error) {
      if (!acknowledged && (error.notSent || error.prompt && error.request === request)) ledger.cancel(token);
      throw error;
    }
  }

  if (!stage) {
    if (info.gotFinal) return { ...skip('本期远征已完成'), nextCheck: info.endTime };
    const request = 'ExpeditionGotFinalRewardRequest';
    if (!protocol[request]) return skip('当前游戏协议不支持领取远征通关奖励');
    return submit('reward', request, () => client.sendWatch(request, { raidId: info.raidId }, { beforeSend }), fresh => fresh.gotFinal === true);
  }
  if (info.stageBuff?.length) return skip('请先在游戏内选择本关的远征增益');
  const request = 'ExpeditionChallengeRequest';
  const saveRequest = 'ExpeditionSaveFormationRequest';
  if (![request, 'ExpeditionChallengeResponse', saveRequest, 'ExpeditionSaveFormationResponse', 'AllHeroRequest', 'AllHeroResponse'].every(name => protocol[name])) {
    return skip('当前游戏协议不支持自动远征挑战');
  }
  if (ledger.hasKey(operationKey(stage))) return skip('本期该关已挑战，等待远征进度更新');
  const formation = await strongestExpeditionFormation(client, config, player, info);
  if (!formation) return skip('本期没有可用的远征阵容');

  const signature = formationSignature(formation);
  const signatureOf = value => value && formationSignature(value);
  const livingIds = heroes => (heroes ?? []).filter(hero => toNumber(hero.hp) > 0).map(hero => hero.heroId).sort().join('\n');
  const beforeHeroes = livingIds(info.hero);
  const unchanged = fresh => sameRound(fresh) && (fresh.passedStage ?? 0) === passed && !fresh.stageBuff?.length
    && livingIds(fresh.hero) === beforeHeroes;
  await waitForChallenge(client, { wait, beforeSend });
  let fresh = await read(client);
  if (!unchanged(fresh) || signatureOf(fresh.formation) !== signatureOf(info.formation)) return skip('远征状态已变化，下轮重新选择');
  if (signatureOf(fresh.formation) !== signature) {
    const reply = await client.request(saveRequest, {
      raidId: info.raidId, formation: { ...formation, petUid: wireUid(formation.petUid) },
    }, 'ExpeditionSaveFormationResponse', 15000, beforeSend);
    if (signatureOf(reply?.formation) !== signature) throw new Error('服务器未确认远征阵容');
    fresh = await read(client);
    if (!unchanged(fresh) || signatureOf(fresh.formation) !== signature) return skip('远征阵容尚未同步，下轮重新检查');
  }
  return submit(stage, request, async () => {
    const reply = await client.request(request, { raidId: info.raidId, stageId: stage }, 'ExpeditionChallengeResponse', 15000, beforeSend);
    if (reply?.raidId !== info.raidId || reply.stageId !== stage) throw new Error('远征挑战回执与当前关卡不符');
  }, updated => stages.includes(updated.passedStage) && updated.passedStage >= stage);
}
