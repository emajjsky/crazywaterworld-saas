export function farmPlantMode(farm) {
  if (farm?.customPlant === true) return 'custom';
  if (farm?.autoPlant === true) return 'demand';
  return ['demand', 'custom', 'native'].includes(farm?.plantMode) ? farm.plantMode : 'demand';
}

export function farmPlantingEnabled(farm) {
  return farm?.plantingEnabled === true || farm?.autoPlant === true || farm?.customPlant === true;
}

export function farmUsesManualPlanting(farm) {
  return farmPlantingEnabled(farm) && ['demand', 'custom'].includes(farmPlantMode(farm));
}

export function farmUsesNativePlanting(farm) {
  return farmPlantingEnabled(farm) && farmPlantMode(farm) === 'native';
}
