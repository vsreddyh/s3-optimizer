import { validBytes, validKey, validTier } from './index.js';

// auditDrift(): pure cross-store audit — what the engine believes vs what
// the stores actually hold. Records are claimed placement
// ([{ key, bytes?, tier, staged? }]); stores maps store names to KEY
// STRINGS ({ standard: ['a', ...], ... }) — map list()/selector objects
// first ({ pool: (await staging.list()).map((e) => e.key) }), the same
// mapping step the remove() paths document. List REAL stores (SDK bucket /
// container listings) — partitioning engine files by currentTier rebuilds
// the claim as the inventory and audits clean by construction, even when
// the real bucket differs. A missing listing asserts that
// store is EMPTY: omit only stores you know hold nothing — orphans and
// misplaced copies in an unlisted store are invisible, so when in doubt,
// list it (even as []). tierMap says which store each tier lives in
// ({ 0: 'standard', 1: 'archive' }); tier stores must be unique — two tiers
// sharing one store would make drift between them invisible, so a
// duplicate value throws. Every listed store must be a tierMap value or
// poolStore, but unused tiers need no listing. poolStore must
// differ from every tier store (pool and cloud are different namespaces).
// Staged files are expected in poolStore (default 'pool', only required
// when staged records exist — and only then must it differ from every tier
// store, since the namespace split only matters in use); staged is a
// strict flag (exactly true or absent — truthy 1/'yes' fails like everywhere
// else), and a staged record carrying tier/currentTier is contradictory and
// throws, as is a cloud record carrying both tier and currentTier (one claim
// per record — merged records must pick one).
// Placement only: bytes are validated for shape (corrupt size fails fast)
// but never compared — stores carry key strings, so size cannot drift.
// Build records from engine files by ACTUAL placement, never desired:
// tier means currentTier (missing reads as 0, like plan()), NOT pickTier()
// output — auditing desired placement reports false drift on every file the
// decision wants to move. Staged pool files keep their flag:
//   files.map((f) => f.staged
//     ? { key: f.key, bytes: f.bytes, staged: true }
//     : { key: f.key, bytes: f.bytes, tier: f.currentTier ?? 0 })
// Four drift classes, worst first:
//   nowhere   — record claims a tier but the key is in NO store (doc with
//               no object anywhere; the data may be lost, not just moved).
//               Nothing recreates bytes: converge by re-uploading with the
//               handle AND storage class owning the expected store —
//               staging.put() when expected is the pool, cloud put with the
//               tier's class otherwise. Audit reports store names, not tier
//               ids, so reverse-lookup first: tier = the tierMap key whose
//               value is drift.expected, then tierClasses[tier]. Never the
//               put default — STANDARD would land a cold-expected object back
//               in the hot tier and still drift. Then the record matches again.
//   misplaced — key exists, but not in its claimed store (tier says hot,
//               the only copy sits in the cold store, or vice versa).
//               Converge with the handles owning each side: put the bytes to
//               the expected store with its class (staging.put when expected
//               is the pool, cloud put with the tier's class otherwise —
//               reverse-lookup the tier id from drift.expected first, as
//               drifts carry store names; the put default is STANDARD and
//               would misplace a cold-expected object) and remove the stray copy from its
//               store (staging.remove() for pool strays, provider remove()
//               for cloud strays). plan() alone won't do it, because it
//               converges on the tiering decision, not on audit's expected
//               store (a correctly-classified-but-wrongly-stored object
//               emits no move).
//   redundant — the claimed store HAS a copy, plus extra copies elsewhere
//               (unaccounted cost). Converge by removing the extras from
//               their stores (pool extras via staging.remove(), cloud
//               extras via provider remove()) — removing via the wrong
//               handle deletes the good copy and turns this into misplaced.
//   orphan    — key sits in stores no record claims (leaked upload,
//               manually placed object, or deleted record that missed).
//               expected is always null for orphans — route by found[], not
//               by filtering expected. Converge by removing from the right
//               handle: pool orphans via staging.remove(), cloud orphans via
//               provider remove().
// Returns { drifts: [{ key, class, expected, found }], counts } — drifts
// sorted by key, found sorted by store, so the same logical inventory
// diffs clean no matter what order records/listings were built in
// (counts is a fixed-shape tally, keyed by class). Pure reporting:
// the engine moves bytes but never restores lost ones. Fails fast on
// corrupt inventory or unknown stores instead of auditing against a
// broken map.
export function auditDrift(records, stores, { tierMap, poolStore = 'pool' } = {}) {
  if (!Array.isArray(records)) throw new Error('bad records');
  if (!stores || typeof stores !== 'object' || Array.isArray(stores))
    throw new Error('bad stores');
  if (!tierMap || typeof tierMap !== 'object' || Array.isArray(tierMap))
    throw new Error('bad tierMap');
  // Tier stores must be unique: two tiers sharing one store would make
  // drift between them invisible (every file expects the same store).
  const seenStores = new Set();
  for (const [tier, store] of Object.entries(tierMap)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof store !== 'string' || !store) throw new Error(`bad store for tier ${tier}`);
    if (seenStores.has(store)) throw new Error(`duplicate tier store ${store}`);
    seenStores.add(store);
  }
  // Tier ids must be contiguous 0..n-1 like the engine's own tiers
  // (resolveTiers enforces it) — a gapped map reports clean on a broken
  // map instead of failing fast.
  const ids = Object.keys(tierMap).map(Number).sort((a, b) => a - b);
  if (ids.length < 1) throw new Error('bad tierMap');
  if (ids.some((id, i) => id !== i))
    throw new Error('tierMap must list tiers 0..n-1 with no gaps');
  if (typeof poolStore !== 'string' || !poolStore) throw new Error('bad poolStore');
  // Every listed store must be a known name (a tierMap value or poolStore)
  // — otherwise a typo'd tierMap would silently orphan a whole store
  // instead of throwing a config error. Unused tiers need no listing.
  const known = new Set([...Object.values(tierMap), poolStore]);
  for (const name of Object.keys(stores)) {
    if (!known.has(name)) throw new Error(`unknown store ${name}`);
  }
  // poolStore only has to exist when something is actually staged there —
  // a cloud-only estate should not need a dummy pool: [] entry.
  let needsPool = false;
  const claimed = new Map();
  for (const r of records) {
    if (r == null || typeof r !== 'object' || Array.isArray(r)) throw new Error('bad record entry');
    validKey(r.key);
    if (claimed.has(r.key)) throw new Error(`duplicate record for ${r.key}`);
    if (r.bytes !== undefined) validBytes(r.key, r.bytes);
    if (r.staged !== undefined && r.staged !== true)
      throw new Error(`bad staged flag for ${r.key}`);
    if (r.staged === true) {
      // A staged file lives in no cloud tier — a co-present tier claim is
      // contradictory (which store is expected?), so fail instead of
      // silently auditing against one half of a corrupt record.
      if (r.tier !== undefined || r.currentTier !== undefined)
        throw new Error(`staged file has tier claim ${r.key}`);
      needsPool = true;
      claimed.set(r.key, poolStore);
      continue;
    }
    const expected = tierMap[validTier(r.key, r.tier)];
    if (expected === undefined) throw new Error(`no store for tier ${r.tier}`);
    // A cloud record carries one claim: tier. A co-present currentTier
    // means a merged record with two sources of truth — fail instead of
    // auditing one half and believing a corrupt record matches.
    if (r.currentTier !== undefined) throw new Error(`conflicting tiers for ${r.key}`);
    // Like poolStore, tier stores are only required when actually claimed —
    // a tier with zero files should not force a dummy empty listing.
    if (!Object.hasOwn(stores, expected)) throw new Error(`unknown store ${expected}`);
    claimed.set(r.key, expected);
  }
  // Like existence, the pool/cloud namespace split only matters when the
  // pool is actually used — a lone store literally named 'pool' with zero
  // staged files audits as an ordinary tier store. With staged records, a
  // colliding poolStore would collapse both expectations to one string.
  if (needsPool) {
    if (Object.values(tierMap).includes(poolStore))
      throw new Error(`poolStore collides with tier store ${poolStore}`);
    if (!Object.hasOwn(stores, poolStore)) throw new Error(`unknown store ${poolStore}`);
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
  for (const d of drifts) {
    d.found.sort();
    counts[d.class] += 1;
  }
  // Canonical order for CI diffing: same logical inventory diffs clean
  // no matter what order the records/listings were built in (found arrays
  // sorted above; each key appears at most once across all classes).
  drifts.sort((a, b) => (a.key < b.key ? -1 : 1));
  return { drifts, counts };
}
