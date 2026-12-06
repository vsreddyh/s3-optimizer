import { validBytes, validKey, validTier } from './index.js';

// auditDrift(): pure cross-store audit — what the engine believes vs what
// the stores actually hold. Records are claimed placement
// ([{ key, bytes?, tier, staged? }]); stores maps store names to key lists
// ({ standard: [...], archive: [...], pool: [...] }); tierMap says which
// store each tier lives in ({ 0: 'standard', 1: 'archive' }). Staged files
// are expected in poolStore (default 'pool').
// Three drift classes, worst first:
//   nowhere   — record claims a tier but the key is in NO store (doc with
//               no object anywhere; the data may be lost, not just moved).
//   misplaced — key exists, but not in its claimed store (tier says hot,
//               the only copy sits in the cold store, or vice versa).
//   orphan    — key sits in a store no record claims (leaked upload,
//               manually placed object, or deleted record that missed).
// Returns { drifts: [{ key, class, expected, found }], counts } in record
// order, then store order — deterministic for CI diffing. Pure reporting:
// converging is the caller's job (plan()/triageStaged()/remove() already
// do every fix this can surface). Fails fast on corrupt inventory or an
// unknown store instead of auditing against a broken map.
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
  if (!Object.hasOwn(stores, poolStore)) throw new Error(`unknown store ${poolStore}`);
  const claimed = new Map();
  for (const r of records) {
    if (r == null || typeof r !== 'object' || Array.isArray(r)) throw new Error('bad record entry');
    validKey(r.key);
    if (claimed.has(r.key)) throw new Error(`duplicate record for ${r.key}`);
    if (r.bytes !== undefined) validBytes(r.key, r.bytes);
    const expected = r.staged ? poolStore : tierMap[validTier(r.key, r.tier)];
    if (expected === undefined) throw new Error(`no store for tier ${r.tier}`);
    claimed.set(r.key, expected);
  }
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
    if (found.includes(expected)) continue;
    drifts.push({
      key,
      class: found.length === 0 ? 'nowhere' : 'misplaced',
      expected,
      found: [...found],
    });
  }
  for (const [store, keys] of Object.entries(stores)) {
    for (const key of keys) {
      if (!claimed.has(key)) drifts.push({ key, class: 'orphan', expected: null, found: [store] });
    }
  }
  const counts = { nowhere: 0, misplaced: 0, orphan: 0 };
  for (const d of drifts) counts[d.class] += 1;
  return { drifts, counts };
}
