import test from 'node:test';
import assert from 'node:assert/strict';
import { auditDrift } from '../src/audit.js';

const tierMap = { 0: 'standard', 1: 'archive' };

test('auditDrift reports nowhere, misplaced, and orphan with counts', () => {
  const records = [
    { key: 'ok-hot', bytes: 10, tier: 0 },
    { key: 'ok-cold', bytes: 20, tier: 1 },
    { key: 'gone', bytes: 5, tier: 0 },
    { key: 'hot-in-cold', bytes: 5, tier: 0 },
    { key: 'cold-in-hot', bytes: 5, tier: 1 },
    { key: 'pooled', bytes: 5, staged: true },
  ];
  const stores = {
    standard: ['ok-hot', 'cold-in-hot'],
    archive: ['ok-cold', 'hot-in-cold'],
    pool: ['pooled', 'stray'],
  };
  // 'gone' is in no store; the crossed pair is in each other's store;
  // 'stray' sits in the pool with no record claiming it
  assert.deepEqual(auditDrift(records, stores, { tierMap }), {
    drifts: [
      { key: 'cold-in-hot', class: 'misplaced', expected: 'archive', found: ['standard'] },
      { key: 'gone', class: 'nowhere', expected: 'standard', found: [] },
      { key: 'hot-in-cold', class: 'misplaced', expected: 'standard', found: ['archive'] },
      { key: 'stray', class: 'orphan', expected: null, found: ['pool'] },
    ],
    counts: { nowhere: 1, misplaced: 2, redundant: 0, orphan: 1 },
  });
});

test('same inventory in different build order diffs clean', () => {
  const records = [
    { key: 'b', tier: 0 },
    { key: 'a', tier: 1 },
  ];
  const storesA = { standard: ['b'], archive: ['a'], pool: [] };
  const storesB = { pool: [], archive: ['a'], standard: ['b'] };
  const fromA = auditDrift(records, storesA, { tierMap });
  const fromB = auditDrift([...records].reverse(), storesB, { tierMap });
  assert.deepEqual(fromA, fromB);
  assert.deepEqual(fromA.drifts, []);
  // found arrays are store-sorted regardless of listing order
  const multi = auditDrift([{ key: 'd', tier: 0 }], { pool: ['d'], archive: ['d'], standard: ['d'] }, { tierMap });
  assert.deepEqual(multi.drifts, [
    { key: 'd', class: 'redundant', expected: 'standard', found: ['archive', 'pool', 'standard'] },
  ]);
});

test('empty and gapped tierMaps throw', () => {
  assert.throws(() => auditDrift([], { pool: [] }, { tierMap: {} }), /bad tierMap/);
  assert.throws(
    () => auditDrift([], { standard: [], archive: [] }, { tierMap: { 0: 'standard', 2: 'archive' } }),
    /no gaps/,
  );
  // ...even when the missing tier is never claimed
  assert.throws(
    () => auditDrift([{ key: 'a', tier: 0 }], { standard: ['a'] }, { tierMap: { 0: 'standard', 2: 'archive' } }),
    /no gaps/,
  );
});

test('records build from currentTier, never pickTier output', () => {
  const files = [
    { key: 'a', bytes: 5, age: 90, currentTier: 1 },
    { key: 'b', bytes: 5, age: 1, staged: true },
  ];
  const records = files.map((f) => f.staged
    ? { key: f.key, bytes: f.bytes, staged: true }
    : { key: f.key, bytes: f.bytes, tier: f.currentTier ?? 0 });
  const stores = { standard: [], archive: ['a'], pool: ['b'] };
  assert.deepEqual(auditDrift(records, stores, { tierMap }).counts,
    { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 });
});

test('extra copies report redundant, orphans aggregate locations', () => {
  const stores = {
    standard: ['doubled', 'stray'],
    archive: ['doubled', 'stray'],
    pool: [],
  };
  assert.deepEqual(
    auditDrift([{ key: 'doubled', tier: 0 }], stores, { tierMap }),
    {
      drifts: [
        { key: 'doubled', class: 'redundant', expected: 'standard', found: ['archive', 'standard'] },
        { key: 'stray', class: 'orphan', expected: null, found: ['archive', 'standard'] },
      ],
      counts: { nowhere: 0, misplaced: 0, redundant: 1, orphan: 1 },
    },
  );
});

test('duplicate tierMap values and tier conflicts throw', () => {
  const stores = { standard: ['a'], archive: [] };
  assert.throws(
    () => auditDrift([], stores, { tierMap: { 0: 'standard', 1: 'standard' } }),
    /duplicate tier store standard/,
  );
  assert.throws(
    () => auditDrift([{ key: 'a', tier: 0, currentTier: 1 }], stores, { tierMap }),
    /conflicting tiers for a/,
  );
  assert.throws(
    () => auditDrift([{ key: 'a', tier: 0, currentTier: 0 }], stores, { tierMap }),
    /conflicting tiers for a/,
  );
});

test('staged records carrying a tier claim throw', () => {
  const stores = { standard: [], archive: [], pool: ['a'] };
  assert.throws(
    () => auditDrift([{ key: 'a', staged: true, tier: 999 }], stores, { tierMap }),
    /staged file has tier claim/,
  );
  assert.throws(
    () => auditDrift([{ key: 'a', staged: true, tier: 1 }], stores, { tierMap }),
    /staged file has tier claim/,
  );
  assert.throws(
    () => auditDrift([{ key: 'a', staged: true, currentTier: 0 }], stores, { tierMap }),
    /staged file has tier claim/,
  );
});

test('unused tiers need no listing, but unknown store names throw', () => {
  // single-store inventory: tier 1 unused, no archive key at all — fine
  assert.deepEqual(
    auditDrift([{ key: 'a', tier: 0 }], { standard: ['a'] }, { tierMap }),
    { drifts: [], counts: { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 } },
  );
  // ...but a claimed tier whose store is missing still fails fast
  assert.throws(
    () => auditDrift([{ key: 'a', tier: 1 }], { standard: [] }, { tierMap }),
    /unknown store archive/,
  );
  // ...and so does a listing under a name no map knows (typo'd tierMap
  // would otherwise silently orphan the whole store)
  assert.throws(
    () => auditDrift([], { standard: [], cdn: ['x'] }, { tierMap }),
    /unknown store cdn/,
  );
});

test('staged is a strict flag — truthy non-true fails like everywhere else', () => {
  const stores = { standard: [], archive: [], pool: ['a'] };
  for (const staged of [1, 'yes', 0, false]) {
    assert.throws(
      () => auditDrift([{ key: 'a', staged }], stores, { tierMap }),
      /bad staged flag/,
    );
  }
  // exactly true still works
  assert.deepEqual(auditDrift([{ key: 'a', staged: true }], stores, { tierMap }).counts,
    { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 });
});

test('stores take key strings — object listings must be mapped first', () => {
  const listObjs = [{ key: 'a', bytes: 5, age: 1, staged: true }];
  assert.throws(
    () => auditDrift([{ key: 'a', staged: true }], { standard: [], archive: [], pool: listObjs }, { tierMap }),
    /bad listed key/,
  );
  // the documented mapping composes
  const stores = { standard: [], archive: [], pool: listObjs.map((e) => e.key) };
  assert.deepEqual(auditDrift([{ key: 'a', staged: true }], stores, { tierMap }), {
    drifts: [],
    counts: { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 },
  });
});

test('poolStore collision is lazy like existence', () => {
  // a lone store literally named 'pool' with zero staged files audits as
  // an ordinary tier store — the namespace split only matters in use
  assert.deepEqual(
    auditDrift([{ key: 'a', tier: 0 }], { pool: ['a'] }, { tierMap: { 0: 'pool' } }),
    { drifts: [], counts: { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 } },
  );
  // ...but a staged file under a colliding poolStore still fails fast
  assert.throws(
    () => auditDrift(
      [{ key: 'a', tier: 0 }, { key: 's', staged: true }],
      { pool: ['a', 's'] }, { tierMap: { 0: 'pool' } },
    ),
    /poolStore collides with tier store pool/,
  );
});

test('colliding poolStore is fine until staged records need it', () => {
  // ...but a staged file under a colliding poolStore still fails fast
  // (covered in the laziness test above); without staged records the
  // colliding name audits as an ordinary tier store
  assert.deepEqual(
    auditDrift([], { standard: [] }, { tierMap: { 0: 'standard' }, poolStore: 'standard' }).counts,
    { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 },
  );
});

test('cloud-only estates need no pool store', () => {
  assert.deepEqual(
    auditDrift([{ key: 'a', tier: 0 }], { standard: ['a'], archive: [] }, { tierMap }),
    { drifts: [], counts: { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 } },
  );
  // ...but a staged record without one still fails fast
  assert.throws(
    () => auditDrift([{ key: 'a', staged: true }], { standard: [], archive: [] }, { tierMap }),
    /unknown store pool/,
  );
});

test('clean estate audits empty', () => {
  const stores = { standard: ['a'], archive: ['b'], pool: ['c'] };
  const records = [
    { key: 'a', tier: 0 },
    { key: 'b', tier: 1 },
    { key: 'c', staged: true },
  ];
  assert.deepEqual(auditDrift(records, stores, { tierMap }), {
    drifts: [],
    counts: { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 },
  });
  assert.deepEqual(auditDrift([], { standard: [], archive: [], pool: [] }, { tierMap }).counts,
    { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 });
});

test('auditDrift fails fast on corrupt inventory or unknown stores', () => {
  const stores = { standard: ['a'], archive: [], pool: [] };
  assert.throws(() => auditDrift('nope', stores, { tierMap }), /bad records/);
  assert.throws(() => auditDrift([], null, { tierMap }), /bad stores/);
  assert.throws(() => auditDrift([], stores), /bad tierMap/);
  assert.throws(() => auditDrift([], stores, { tierMap: { 0: '' } }), /bad store for tier/);
  assert.throws(() => auditDrift([], stores, { tierMap: { 0: 'missing' } }), /unknown store/);
  // a bad poolStore only bites when staged records actually need it
  const empty = { standard: [], archive: [] };
  assert.deepEqual(auditDrift([], empty, { tierMap, poolStore: 'missing' }).counts,
    { nowhere: 0, misplaced: 0, redundant: 0, orphan: 0 });
  assert.throws(
    () => auditDrift([{ key: 'a', staged: true }], stores, { tierMap, poolStore: 'missing' }),
    /unknown store/,
  );
  assert.throws(() => auditDrift([null], stores, { tierMap }), /bad record entry/);
  assert.throws(() => auditDrift([{ key: 'a', tier: 0 }, { key: 'a', tier: 1 }], stores, { tierMap }), /duplicate record/);
  assert.throws(() => auditDrift([{ key: 'a', bytes: -1, tier: 0 }], stores, { tierMap }), /bad bytes/);
  assert.throws(() => auditDrift([{ key: 'a', tier: 9 }], stores, { tierMap }), /no store for tier/);
});
