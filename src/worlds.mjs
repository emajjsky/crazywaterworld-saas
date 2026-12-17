import { GameClient } from './client.mjs';
import { toNumber } from './client.mjs';
import { worldName } from './world-name.mjs';
import { uidText } from './hero-equipment.mjs';

// The gateway is not world-scoped: one socket serves the whole account, and the world
// is chosen by LoginRequest.worldId (0 means "wherever this account last was"). So both
// listing worlds and entering one happen on the same kind of connection.
export const CURRENT_WORLD = 0;

// protobufjs hands back int64 as { low, high, unsigned } with no Long library installed.
// Collapse those back to numbers so the output is readable and JSON-safe.
export function normalize(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value !== 'object') return value;
  if (typeof value.low === 'number' && typeof value.high === 'number') return toNumber(value);
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = normalize(item);
  return out;
}

// AccountRoleInfo (world list) and PlayerInfo (login) carry the same identity fields
// under different names, so accept either.
export function describeRole(info) {
  if (!info) return null;
  const role = normalize(info);
  const exactId = uidText(info.id ?? info.playerId);
  return {
    id: exactId && !Number.isSafeInteger(Number(exactId)) ? exactId : role.id ?? role.playerId,
    nickname: role.nickname,
    level: role.level,
    power: role.power,
    appId: role.appId,
    channelId: role.channelId,
    worldId: role.worldId,
    worldName: worldName(role.worldId),
    bornWorldId: role.bornWorldId,
    bornWorldName: worldName(role.bornWorldId),
    roleCreateTime: role.roleCreateTime,
    lastLoginTime: role.lastLoginTime,
    ...(role.newRole === undefined ? {} : { newRole: role.newRole }),
  };
}

// GameWorldInfo.worldId is the key the server-select screen uses, which is the world the
// role was *born* in. roleInfo.worldId is where the role actually lives now — after a
// world merge the two differ, and the server resolves the requested key to the successor.
export function describeWorld(world) {
  const value = normalize(world);
  return { worldId: value.worldId, worldName: worldName(value.worldId), tag: value.tag, role: describeRole(world.roleInfo) };
}

// Pure query. Returns the worlds this account has roles on, which is exactly what the
// game's server-select screen renders.
export async function listWorlds(client, timeout = 10000) {
  const body = await client.request('GameWorldListRequest', {}, 'GameWorldListResponse', timeout);
  return {
    latestGroupId: normalize(body.latestGroupId),
    recentWorlds: (body.recentWorlds || []).map(describeWorld),
  };
}

// All worlds inside a group, not just the ones this account has visited.
export async function listGroup(client, groupId, timeout = 10000) {
  const body = await client.request('GameWorldGroupListRequest', { groupId }, 'GameWorldGroupListResponse', timeout);
  return (body.worlds || []).map(describeWorld);
}

// Entering a world is just a login that names it. `newRole` in the returned PlayerInfo
// means the server created a fresh role there, so callers must not treat an arbitrary
// worldId as a read.
export async function enterWorld({ url, login, protocol, client = new GameClient({ url, protocol }) }, worldId, timeout = 15000) {
  try {
    const response = await client.connect({ ...login, worldId });
    return { client, player: normalize(response.playerInfo), initSeqNo: response.initSeqNo };
  } catch (error) {
    client.stop();
    throw error;
  }
}

// 区服入口和实际所在服可能不同。只接受列表中唯一且属于原角色的入口。
export async function connectSavedRole(client, account, { active, canRefresh, onRefresh }) {
  const { login } = account;
  const expected = uidText(account.roleId);
  const check = () => {
    if (!active()) throw Object.assign(Error('区服刷新已取消'), { recoverable: false });
  };
  const matches = reply => !reply?.playerInfo?.newRole && expected &&
    uidText(reply?.playerInfo?.playerId ?? reply?.playerInfo?.id) === expected;
  const mismatch = () => Object.assign(Error('登录返回的角色与保存记录不一致，无法唯一确认入口，请在添加账号时核对角色'), { recoverable: false });
  let response;
  try {
    response = await client.connect(login);
  } catch (error) {
    const rejection = error.loginResponse;
    const result = client.protocol?.LoginResult;
    const worldRejected = [result?.FORBIDDEN_NEW_ROLE ?? 5, result?.SERVER_NOT_OPEN ?? 101].includes(rejection?.result)
      || [result?.PARAM_ERROR ?? 2, result?.LOGIN_UNKNOWN_ERROR ?? 100].includes(rejection?.result)
        && /合服|区服|服务器不存在|world|server not open/i.test(rejection?.errorMessage ?? '');
    if (!expected || !toNumber(login.worldId) || !worldRejected || !canRefresh()) throw error;
  }
  check();
  if (response && (!account.roleId && !response.playerInfo?.newRole || matches(response))) return { response };
  if (!expected || !canRefresh()) throw mismatch();
  onRefresh();
  // 最近角色只用于读取角色列表，禁止对它执行挂机或发送登录完成通知。
  if (!response) {
    response = await client.connect({ ...login, worldId: CURRENT_WORLD });
    check();
  }
  const { recentWorlds } = await listWorlds(client);
  check();
  const choices = recentWorlds.filter(row => uidText(row.role?.id) === expected);
  const worldId = choices[0]?.worldId;
  if (choices.length !== 1 || !Number.isSafeInteger(worldId) || worldId <= 0
    || recentWorlds.filter(row => row.worldId === worldId).length !== 1 || !canRefresh(worldId)) throw mismatch();
  if (!matches(response)) {
    if (worldId === toNumber(login.worldId)) throw mismatch();
    client.stop();
    response = await client.connect({ ...login, worldId });
    check();
  }
  if (!matches(response)) throw mismatch();
  return { response, worldId };
}
