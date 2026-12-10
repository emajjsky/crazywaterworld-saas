import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { migrateIdleTreasureFleets } from '../src/treasure-loot.mjs';

const player = { playerId: '1001', guildId: '2007', worldId: 3001001, scenarioId: 1 };
const cities = [
  { id: 1, name: '水之都', guildIndex: 0 }, { id: 2, name: '山景城', guildIndex: 0 },
  { id: 10, name: '南港', guildIndex: 7 }, { id: 11, name: '北港', guildIndex: 7 },
];
const config = { tables: { '1_CityCfg': { data: cities } } };
const map = { width: 100, tileWidth: 10, tileHeight: 10,
  cityInfo: { 1: { gridIdx: 0 }, 2: { gridIdx: 99 }, 10: { gridIdx: 3 }, 11: { gridIdx: 98 }, 12: { gridIdx: 50 } } };
const fleets = [
  { buildingId: '1远征船', state: 1, cityId: 12, curGridIdx: 0, treasureLootUid: 0, owner: { playerId: player.playerId } },
  { buildingId: '2远征船', state: 2, cityId: 12, curGridIdx: 0, treasureLootUid: 0, owner: { playerId: player.playerId } },
];
const writes = [];
const client = Object.assign(new EventEmitter(), { connected: true,
  protocol: Object.fromEntries(['WorldInfo', 'MyFleets', 'OnWater', 'GuildInfo', 'MoveFleetsToCity'].flatMap(name => [[name + 'Request', {}], [name + 'Response', {}]])),
  async request(name) {
    if (name === 'WorldInfoRequest') return { cities: [{ id: 10, guildIdx: 7 }, { id: 11, guildIdx: 7 }] };
    if (name === 'MyFleetsRequest') return { fleets };
    if (name === 'OnWaterRequest') return { building: [{ buildingId: '1远征船', level: 1 }, { buildingId: '2远征船', level: 1 }] };
    if (name === 'GuildInfoRequest') return { guild: { guildId: player.guildId } };
    throw Error('意外读取 ' + name);
  },
  async sendWatch(name, body, options) {
    options.beforeSend?.(); writes.push({ name, body });
    const fleet = fleets.find(row => row.buildingId === body.buildingId[0]);
    fleet.state = 2; fleet.targetCityId = body.cityId;
  },
});
const records = {};
let nextId = 0;
const ledger = {
  keyRecords: () => records,
  reserve: (_counters, _limits, _extra, { uniqueKey, details }) => {
    const ticket = { id: ++nextId }; records[uniqueKey] = { id: ticket.id, confirmed: false, details }; return ticket;
  },
  confirm(ticket) { Object.values(records).find(row => row.id === ticket.id).confirmed = true; },
  cancel(ticket) { for (const [key, row] of Object.entries(records)) if (row.id === ticket.id) delete records[key]; },
  resolveKey(key, confirmed) { if (records[key]) records[key].confirmed = confirmed; },
  releaseCompletedKey(key) { delete records[key]; },
};
const preferences = { migrateIdleFleets: true, fleetIds: ['1远征船', '2远征船'] };
const entries = await migrateIdleTreasureFleets(client, config, player, preferences, ledger, {
  enabled: () => true, getSettings: () => ({ treasure: preferences }), mapLoader: async () => map,
});
assert.equal(writes.length, 1, '只应迁移空闲舰队');
assert.deepEqual(writes[0], { name: 'MoveFleetsToCityRequest', body: { buildingId: ['1远征船'], cityId: 10 } });
assert.equal(entries[0].status, 'confirmed');
assert.equal(Object.values(records)[0].confirmed, true);
console.log('通过：按水都与山景城地标选己方最近城池，且仅迁移空闲舰队');
