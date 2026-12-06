// s3-optimizer core — 4 inputs, numbered tiers, our own logic.
// 0 is fastest, bigger is slower. No AWS/Azure smart tiering.
export { createS3Provider, buildLifecycleRules, normalizeTierClasses, validTags, UPLOAD_CLASSES } from './providers/s3.js';
export { createAzureProvider, buildAzureLifecycle, AZURE_TIERS } from './providers/azure.js';
export { prepareUpload, putPrepared } from './upload.js';
export { selectExpired, enforceQuota } from './retention.js';
export { checkPromotion } from './fastlane.js';
export { createStaging, triageStaged, promoteStaged, STAGING_BACKENDS } from './staging.js';
export { auditDrift } from './audit.js';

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
// Number must be a positive integer; array must be non-empty with ids
// exactly 0..n-1 (positional — cloud tier ids don't transfer).
// Anything else throws, here or in tierCount when callers bypass this helper.
export function resolveTiers(tiers) {
  if (tiers === undefined) return [{ id: 0 }, { id: 1 }]; // default 2
  if (typeof tiers === 'number') {
    if (!Number.isInteger(tiers) || tiers < 1) throw new Error(`bad tier count ${tiers}`);
    return Array.from({ length: tiers }, (_, id) => ({ id }));
  }
  if (Array.isArray(tiers)) {
    if (tiers.length < 1) throw new Error('tiers array must not be empty');
    tiers.forEach((entry, i) => {
      if (entry == null || typeof entry !== 'object' || entry.id !== i)
        throw new Error(`bad tier entry at index ${i}`);
    });
    return tiers;
  }
  throw new Error(`bad tiers ${tiers}`);
}

// Input 3 + 4: default variables and checks.
// file: { age, lastRead, lastEdited, ...custom }
// config: { defaultFunction: 'age' | 'lastRead' | 'lastEdited', thresholds, tiers, tieringFunction }
function validConfig(config) {
  if (typeof config !== 'object' || config === null || Array.isArray(config))
    throw new Error('bad config');
  return config;
}

export function pickTier(file, config = {}) {
  validConfig(config);
  if (file == null || typeof file !== 'object' || Array.isArray(file)) throw new Error('bad file entry');
  validKey(file.key);
  if (config.tieringFunction !== undefined && config.tieringFunction !== null
    && typeof config.tieringFunction !== 'function') throw new Error('bad tieringFunction');
  if (typeof config.tieringFunction === 'function') {
    return clampTier(config.tieringFunction(file, config), config);
  }
  return clampTier(defaultCheck(file, config), config);
}

function numVar(key, name, value) {
  if (value == null) return 0; // missing reads as 0 (documented default)
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`bad ${name} for ${key}`);
  return value;
}

function numThr(kind, value) {
  if (value === undefined) return 30; // missing threshold defaults to 30
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`bad threshold for ${kind}`);
  return value;
}

export const defaultFunctions = {
  age: (file, t) => numVar(file.key, 'age', file.age) > numThr('age', t) ? 1 : 0,
  lastRead: (file, t) => numVar(file.key, 'lastRead', file.lastRead) > numThr('lastRead', t) ? 1 : 0,
  lastEdited: (file, t) => numVar(file.key, 'lastEdited', file.lastEdited) > numThr('lastEdited', t) ? 1 : 0,
};

function defaultCheck(file, config) {
  // NOTE: default functions are binary — they only ever return tier 0 or 1.
  // With tiers: 3+, reaching tier 2+ requires a custom tieringFunction.
  // Defaults: threshold 30 when config.thresholds[kind] missing (a null
  // or missing thresholds container also means missing; any other
  // non-object container throws). A missing variable reads as 0
  // (newborn / never read / never edited); present variables must be
  // finite numbers.
  // NOTE: no defaultFunction means age (the default); null also means age.
  // Any other unknown name throws (strict names).
  const kind = config.defaultFunction ?? 'age';
  const fn = defaultFunctions[kind];
  if (!fn) throw new Error(`unknown defaultFunction ${kind}`);
  if (config.thresholds !== undefined && config.thresholds !== null) {
    if (typeof config.thresholds !== 'object' || Array.isArray(config.thresholds))
      throw new Error('bad thresholds');
  }
  const threshold = numThr(kind, config.thresholds?.[kind]);
  const maxTier = tierCount(config) - 1;
  const wanted = fn(file, threshold);
  return wanted === 0 ? 0 : Math.min(1, maxTier);
}

export function tierCount(config) {
  const t = config.tiers;
  if (t === undefined) return 2;
  if (Array.isArray(t)) {
    if (t.length < 1) throw new Error('tiers array must not be empty');
    t.forEach((entry, i) => {
      if (entry == null || typeof entry !== 'object' || entry.id !== i)
        throw new Error(`bad tier entry at index ${i}`);
    });
    return t.length;
  }
  if (!Number.isInteger(t) || t < 1) throw new Error(`bad tier count ${t}`);
  return t;
}

export function validTier(key, value) {
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`bad tier for ${key}`);
  return value;
}
export function validBytes(key, value) {
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`bad bytes for ${key}`);
  return value;
}

export function validKey(value) {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error('bad key');
  return value;
}

function clampTier(tier, config) {
  // Garbage from a custom function throws — silently landing in tier 0
  // (most expensive) would be the opposite of intended savings.
  // Valid integers above max clamp down.
  if (!Number.isInteger(tier)) throw new Error(`bad tier from tieringFunction`);
  if (tier < 0) throw new Error(`negative tier from tieringFunction`);
  return Math.min(tier, tierCount(config) - 1);
}

// plan(): pure — list of { key, bytes, from, to }.
// bytes are validated here (fail fast) so every emitted move carries a
// finite non-negative integer size; report() re-validates on receipt.
// Throws on missing/non-string/empty key, malformed entries,
// bad currentTier.
// NOTE: missing currentTier means tier 0 (new/untiered file) — but pooled
// files are NOT new/untiered residents: anything with staged:true belongs to
// triageStaged() and is rejected here, so a pool listing piped to plan()
// fails loudly instead of emitting copies for objects that don't exist.
// minBytes pins cold-bound moves for files under the floor: a transition
// request fee makes chilling tiny files unprofitable. Set it from YOUR
// payback math (fee / rate-diff / horizon — ~263KB at defaults for one
// month), NOT from the 128KB cold minimum-billing line: that is a
// different, unmodeled knob (report() costs actual bytes, no uplift).
// Warming moves are never pinned — not because they pay back (they don't:
// tier 0 storage costs more AND the move pays the request), but because
// warming serves reads: latency plus the per-read retrieval fees it avoids
// dwarf the one-time request. Chilling is a storage bet; warming is an
// access decision, so the floor only ever blocks the cold-bound direction.
export function plan(files, config = {}) {
  if (!Array.isArray(files)) throw new Error('bad files');
  validConfig(config);
  const minBytes = config.minBytes ?? 0;
  if (!Number.isInteger(minBytes) || minBytes < 0) throw new Error('bad minBytes');
  const seen = new Set();
  return files.map((f) => {
    if (f == null || typeof f !== 'object') throw new Error('bad file entry');
    validKey(f.key);
    if (f.staged) throw new Error(`staged file ${f.key}: use triageStaged`);
    if (seen.has(f.key)) throw new Error(`duplicate file ${f.key}`);
    seen.add(f.key);
    const from = validTier(f.key, f.currentTier ?? 0);
    const size = validBytes(f.key, f.bytes);
    let to = pickTier(f, config);
    if (to > from && size < minBytes) to = from;
    return { key: f.key, bytes: size, from, to };
  }).filter((p) => p.from !== p.to);
}

// analyze(): pure bucket stats — no network.
// files: [{ key, bytes, age, lastRead, lastEdited, currentTier }]
// NOTE: missing currentTier means tier 0 (new/untiered file) — but pooled
// files are rejected (staged:true throws): bucket stats must never be fed
// pool inventory, or tier-0 bytes and cost projections inflate.
// Throws on malformed entries (null/undefined/non-object).
export function analyze(files) {
  if (!Array.isArray(files)) throw new Error('bad files');
  const total = { count: 0, bytes: 0, byTier: {} };
  const seen = new Set();
  for (const f of files) {
    if (f == null || typeof f !== 'object') throw new Error('bad file entry');
    validKey(f.key);
    if (f.staged) throw new Error(`staged file ${f.key}: bucket stats exclude the pool`);
    if (seen.has(f.key)) throw new Error(`duplicate file ${f.key}`);
    seen.add(f.key);
    const size = validBytes(f.key, f.bytes);
    total.count += 1;
    total.bytes += size;
    const t = validTier(f.key, f.currentTier ?? 0);
    total.byTier[t] = (total.byTier[t] ?? 0) + size;
  }
  return total;
}

// report(): before/after bytes + projected monthly cost.
// prices: $/GB/month per tier id. Default covers 2 tiers only — callers
// with 3+ tiers MUST supply prices for every tier id, otherwise throws.
// Throws on: tier with no/bad price (every entry in prices checked upfront),
// unknown/bad from/to tier, over-draw, duplicate move key,
// missing/non-integer/negative bytes, bad/missing key,
// malformed before/moves/count, before.bytes disagreeing with byTier sum.
// Cost derives from byTier only; before.bytes is required and must equal
// the tier sum, and before.count is informational only (cost never uses it;
// present count must still be a non-negative integer).
// Savings are NET of one transition request fee per move — not full cost
// truth. Every move subtracts requestCostPerMove (default $0.000005 ≈ one
// S3 CopyObject request at $0.005/1000, us-east-1 — pass your own for
// lifecycle transitions, Azure copies, or future prices). NOT modeled:
// per-GB retrieval fees (warming from cold costs more than one copy),
// minimum-duration/early-delete penalties, minimum-billable-size uplift
// (sub-128KB objects bill as 128KB in IA/IR tiers). A 0-byte move still
// pays the request, so moving tiny files can report negative savings —
// that is the signal minBytes in plan() acts on, not a rounding error.
// NOTE: missing currentTier means tier 0 (new/untiered file) in analyze
// and plan. In report, moves carry explicit from/to (validated, never defaulted).
export function report(before, moves, prices = { 0: 0.023, 1: 0.004 }, { requestCostPerMove = 0.000005 } = {}) {
  if (typeof requestCostPerMove !== 'number' || !Number.isFinite(requestCostPerMove) || requestCostPerMove < 0)
    throw new Error('bad requestCostPerMove');
  if (before == null || typeof before.byTier !== 'object' || before.byTier === null || Array.isArray(before.byTier))
    throw new Error('bad before.byTier');
  if (before.count !== undefined && (!Number.isInteger(before.count) || before.count < 0))
    throw new Error('bad before.count');
  if (!Array.isArray(moves)) throw new Error('bad moves');
  if (prices == null || typeof prices !== 'object' || Array.isArray(prices)) throw new Error('bad prices');
  for (const [t, p] of Object.entries(prices)) {
    if (!/^(0|[1-9]\d*)$/.test(t)) throw new Error(`bad price tier ${t}`);
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0)
      throw new Error(`bad price for tier ${t}`);
  }
  // Cost derives from byTier only; before.bytes is required and must equal
  // the tier sum.
  // Tier ids are canonical decimal strings: "0", "1", ... — "", "00",
  // "0.0" and the like throw instead of missing their price later.
  for (const [t, b] of Object.entries(before.byTier)) {
    if (!/^(0|[1-9]\d*)$/.test(t)) throw new Error(`bad tier ${t}`);
    validBytes(`before tier ${t}`, b);
  }
  const tierSum = Object.values(before.byTier).reduce((s, b) => s + b, 0);
  if (before.bytes == null) throw new Error('missing before.bytes');
  if (before.bytes !== tierSum) throw new Error('before.bytes disagrees with byTier');
  const gb = (b) => b / 1000 ** 3; // decimal GB to match $/GB billing
  const priceOf = (t) => {
    const p = prices[t];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0)
      throw new Error(`bad price for tier ${t}`);
    return p;
  };
  const costOf = (byTier) =>
    Object.entries(byTier).reduce((s, [t, b]) => {
      if (!(t in prices)) throw new Error(`no price for tier ${t}`);
      return s + gb(b) * priceOf(t);
    }, 0);
  const after = { ...before.byTier };
  const seen = new Set();
  for (const m of moves) {
    if (m == null || typeof m !== 'object') throw new Error('bad move entry');
    validKey(m.key);
    if (seen.has(m.key)) throw new Error(`duplicate move for ${m.key}`);
    seen.add(m.key);
    if (m.bytes == null) throw new Error(`missing bytes for ${m.key}`);
    const size = validBytes(m.key, m.bytes);
    validTier(`${m.key} from-tier`, m.from);
    validTier(`${m.key} to-tier`, m.to);
    if (!(m.from in after)) throw new Error(`unknown from-tier ${m.from}`);
    if (!(m.to in prices) && !(m.to in after)) throw new Error(`unknown to-tier ${m.to}`);
    if ((after[m.from] ?? 0) < size) throw new Error(`over-move from tier ${m.from}`);
    after[m.from] -= size;
    after[m.to] = (after[m.to] ?? 0) + size;
  }
  const beforeCost = costOf(before.byTier);
  const afterCost = costOf(after);
  const requestCost = moves.length * requestCostPerMove;
  return { before: { ...before.byTier }, after, beforeCost, afterCost, requestCost, savings: beforeCost - afterCost - requestCost };
}
