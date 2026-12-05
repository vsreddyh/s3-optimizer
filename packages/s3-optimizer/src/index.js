// s3-optimizer core — 4 inputs, numbered tiers, our own logic.
// 0 is fastest, bigger is slower. No AWS/Azure smart tiering.

// Input 1: env vars — no defaults. Must have buckets, keys, regions.
export function validateEnv(env = {}) {
  const missing = [];
  if (!env.bucket) missing.push('bucket');
  if (!env.accessKeyId) missing.push('accessKeyId');
  if (!env.secretAccessKey) missing.push('secretAccessKey');
  if (!env.region) missing.push('region');
  return missing;
}

// Input 2: tiers — default 2, preset 3, more = custom.
export function resolveTiers(tiers) {
  if (!tiers) return [{ id: 0 }, { id: 1 }]; // default 2
  if (typeof tiers === 'number') {
    return Array.from({ length: tiers }, (_, id) => ({ id }));
  }
  return tiers;
}

// Input 3 + 4: default variables and checks.
// file: { age, lastRead, lastEdited, ...custom }
// config: { defaultFunction: 'age' | 'lastRead' | 'lastEdited', thresholds, tiers, tieringFunction }
export function pickTier(file, config = {}) {
  if (typeof config.tieringFunction === 'function') {
    return clampTier(config.tieringFunction(file, config), config);
  }
  return clampTier(defaultCheck(file, config), config);
}

export const defaultFunctions = {
  age: (file, t) => (file.age ?? 0) > t ? 1 : 0,
  lastRead: (file, t) => (file.lastRead ?? 0) > t ? 1 : 0,
  lastEdited: (file, t) => (file.lastEdited ?? 0) > t ? 1 : 0,
};

function defaultCheck(file, config) {
  const kind = config.defaultFunction || 'age';
  const fn = defaultFunctions[kind] || defaultFunctions.age;
  const threshold = config.thresholds?.[kind] ?? 30;
  const maxTier = (typeof config.tiers === 'number' ? config.tiers : 2) - 1;
  const wanted = fn(file, threshold);
  return wanted === 0 ? 0 : Math.min(1, maxTier);
}

function clampTier(tier, config) {
  const n = typeof config.tiers === 'number' ? config.tiers : 2;
  if (!Number.isInteger(tier) || tier < 0) return 0;
  return Math.min(tier, n - 1);
}

// plan(): pure — list of { key, from, to }
export function plan(files, config = {}) {
  return files.map((f) => ({
    key: f.key,
    from: f.currentTier ?? 0,
    to: pickTier(f, config),
  })).filter((p) => p.from !== p.to);
}
