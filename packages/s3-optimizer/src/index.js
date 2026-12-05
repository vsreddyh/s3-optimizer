// s3-optimizer core — picks tier 0..N
// 0 is fastest, bigger is slower.

export function pickTier(file, config) {
  const fn = config.tieringFunction || defaultCheck;
  return fn(file, config);
}

function defaultCheck(file, config) {
  const kind = config.defaultFunction || 'age';
  const limit = config.thresholds?.[kind] ?? 30;
  const value = file[kind] ?? file.age ?? 0;
  // old files go down, young stay in 0
  if (value > limit) return Math.min(1, (config.tiers ?? 2) - 1);
  return 0;
}
