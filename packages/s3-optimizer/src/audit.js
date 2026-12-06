import { validBytes, validKey, validTier } from './index.js';

// auditDrift(): pure cross-store audit — what the engine believes vs what
// the stores actually hold. Records are claimed placement
// ([{ key, bytes?, tier, staged? }]); stores maps store names to key lists
// ({ standard: [...], archive: [...], pool: [...] }); tierMap says which
// store each tier lives in ({ 0: 'standard', 1: 'archive' }). Staged files
// are expected in poolStore (default 'pool').
// Four drift classes, worst first:
//   nowhere   — record claims a tier but the key is in NO store (doc with
//               no object anywhere; the data may be lost, not just moved).
//               Nothing recreates bytes: converge by re-uploading/restoring
//               from backup, then the record matches again.
//   misplaced — key exists, but not in its claimed store (tier says hot,
//               the only copy sits in the cold store, or vice versa).
//               Converge by putting the bytes to the expected store and
//               removing the stray copy — plan() alone won't do it, because
//               it converges on the tiering decision, not on audit's
//               expected store (a correctly-classified-but-wrongly-stored
//               object emits no move).
//   redundant — the claimed store HAS a copy, plus extra copies elsewhere
//               (unaccounted cost). Converge by removing the extra copies.
//   orphan    — key sits in stores no record claims (leaked upload,
//               manually placed object, or deleted record that missed).
//               Converge by removing from the right handle: pool orphans
//               via staging.remove(), cloud orphans via provider.remove().
// Returns { drifts: [{ key, class, expected, found }], counts } in record
// order, then store order — deterministic for CI diffing. Pure reporting:
// the engine moves bytes but never restores lost ones. Fails fast on
// corrupt inventory or unknown stores instead of auditing against a
// broken map.
export function auditDrift(records, stores, { tierMap, poolStore = 'pool' } = {}) {
  if (!Array.isArray(records)) throw new Error('bad records');
  if (!stores || typeof stores !== 'object' || Array.isArray(stores))
    throw new Error('bad stores');
  if (!tierMap || typeof tierMap !== 'object' || Array.isArray(tierMap))
    throw new Error('bad tierMap');
  for (const [tier, store] of Object.entries(tierMap)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof store !== 'string' || !store) throw new Error(`bad store for tier ${tier}`);
    if (!Object.hasOwn(stores, store)) throw new Error(`unknown store ${store}`);
  }
  if (typeof poolStore !== 'string' || !poolStore) throw new Error('bad poolStore');
  // poolStore only has to exist when something is actually staged there —
  // a cloud-only estate should not need a dummy pool: [] entry.
  let needsPool = false;
  const claimed = new Map();
  for (const r of records) {
    if (r == null || typeof r !== 'object' || Array.isArray(r)) throw new Error('bad record entry');
    validKey(r.key);
    if (claimed.has(r.key)) throw new Error(`duplicate record for ${r.key}`);
    if (r.bytes !== undefined) validBytes(r.key, r.bytes);
    if (r.staged) {
      needsPool = true;
      claimed.set(r.key, poolStore);
      continue;
    }
    const expected = tierMap[validTier(r.key, r.tier)];
    if (expected === undefined) throw new Error(`no store for tier ${r.tier}`);
    claimed.set(r.key, expected);
  }
  if (needsPool && !Object.hasOwn(stores, poolStore)) throw new Error(`unknown store ${poolStore}`);
  const actual = new Map(); // key -> stores holding it, in stores-object order
  for (const [store, keys] of Object.entries(stores)) {
    if (!Array.isArray(keys)) throw new Error(`bad listing for ${store}`);
    const seen = new Set();
    for (const k of keys) {
      if (typeof k !== 'string' || !k) throw new Error(`bad listed key in ${store}`);
      if (seen.has(k)) throw new Error(`duplicate listed key ${k} in ${store}`);
      seen.add(k);
      if (!actual.has(k)) actual.set(k, []);
      actual.get(k).push(store);
    }
  }
  const drifts = [];
  for (const [key, expected] of claimed) {
    const found = actual.get(key) ?? [];
    if (found.length === 0) {
      drifts.push({ key, class: 'nowhere', expected, found: [] });
    } else if (!found.includes(expected)) {
      drifts.push({ key, class: 'misplaced', expected, found: [...found] });
    } else if (found.length > 1) {
      // Correct copy exists, plus unaccounted extras — silent cost leak,
      // so it drifts instead of reporting clean.
      drifts.push({ key, class: 'redundant', expected, found: [...found] });
    }
  }
  // One entry per orphaned key with every location attached — per-store
  // entries would inflate counts and hide remaining copies after a
  // single-location delete.
  for (const [key, found] of actual) {
    if (!claimed.has(key)) drifts.push({ key, class: 'orphan', expected: null, found: [...found] });
  }
  const counts = { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 };
  for (const d of drifts) counts[d.class] += 1;
  return { drifts, counts };
}
