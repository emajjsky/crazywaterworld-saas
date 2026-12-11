export function farmPlantMode(farm) {
  if (farm?.customPlant === true) return 'custom';
  if (farm?.autoPlant === true) return 'demand';
  return ['demand', 'custom', 'native'].includes(farm?.plantMode) ? farm.plantMode : 'demand';
}

export function farmPlantingEnabled(farm) {
  return farm?.plantingEnabled === true || farm?.autoPlant === true || farm?.customPlant === true;
}

const automaticFarmRotation = new Map();

function farmAccountKey(player) {
  const worldId = player?.worldId, playerId = player?.playerId;
  return worldId != null && playerId != null ? String(worldId) + ':' + String(playerId) : null;
}

export function farmRotationStart(player, cropCount) {
  const key = farmAccountKey(player);
  return key && cropCount > 0 ? (automaticFarmRotation.get(key) ?? 0) % cropCount : 0;
}

export function advanceFarmRotation(player, cropIndex, cropCount) {
  const key = farmAccountKey(player);
  if (key && Number.isSafeInteger(cropIndex) && cropIndex >= 0 && cropCount > 0) {
    automaticFarmRotation.set(key, (cropIndex + 1) % cropCount);
  }
}

export function farmUsesManualPlanting(farm, vipLevel = 0) {
  const mode = farmPlantMode(farm);
  return farmPlantingEnabled(farm) && (mode === 'demand' || mode === 'custom' || mode === 'native' && vipLevel < 6);
}

export function farmUsesNativePlanting(farm, vipLevel = 0) {
  return farmPlantingEnabled(farm) && farmPlantMode(farm) === 'native' && vipLevel >= 6;
}
