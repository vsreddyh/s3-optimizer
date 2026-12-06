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
      { key: 'gone', class: 'nowhere', expected: 'standard', found: [] },
      { key: 'hot-in-cold', class: 'misplaced', expected: 'standard', found: ['archive'] },
      { key: 'cold-in-hot', class: 'misplaced', expected: 'archive', found: ['standard'] },
      { key: 'stray', class: 'orphan', expected: null, found: ['pool'] },
    ],
    counts: { nowhere: 1, misplaced: 2, redundant: 0, orphan: 1 },
  });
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
        { key: 'doubled', class: 'redundant', expected: 'standard', found: ['standard', 'archive'] },
        { key: 'stray', class: 'orphan', expected: null, found: ['standard', 'archive'] },
      ],
      counts: { nowhere: 0, misplaced: 0, redundant: 1, orphan: 1 },
    },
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
  const empty = { standard: [], archive: [], pool: [] };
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
