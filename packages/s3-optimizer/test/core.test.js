import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEnv, resolveTiers, pickTier, plan, analyze, report } from '../src/index.js';

test('env has no defaults — missing fields listed', () => {
  assert.deepEqual(validateEnv({}), ['bucket', 'accessKeyId', 'secretAccessKey', 'region']);
  assert.deepEqual(validateEnv({ bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', region: 'r' }), []);
});

test('tiers default to 2', () => {
  assert.equal(resolveTiers().length, 2);
  assert.equal(resolveTiers(3).length, 3);
  assert.equal(resolveTiers(5).length, 5);
});

test('default checks: age, lastRead, lastEdited', () => {
  assert.equal(pickTier({ key: 'a', age: 40 }, { defaultFunction: 'age', thresholds: { age: 30 } }), 1);
  assert.equal(pickTier({ key: 'a', age: 5 }, { defaultFunction: 'age', thresholds: { age: 30 } }), 0);
  assert.equal(pickTier({ key: 'a', lastRead: 40 }, { defaultFunction: 'lastRead', thresholds: { lastRead: 30 } }), 1);
  assert.equal(pickTier({ key: 'a', lastEdited: 40 }, { defaultFunction: 'lastEdited', thresholds: { lastEdited: 30 } }), 1);
});

test('custom function wins', () => {
  const custom = () => 1;
  assert.equal(pickTier({ key: 'a', age: 1 }, { tieringFunction: custom }), 1);
});

test('plan only lists moves', () => {
  const out = plan(
    [{ key: 'a', age: 40, bytes: 50, currentTier: 0 }, { key: 'b', age: 5, bytes: 60, currentTier: 0 }],
    { defaultFunction: 'age', thresholds: { age: 30 } }
  );
  assert.deepEqual(out, [{ key: 'a', bytes: 50, from: 0, to: 1 }]);
});

test('analyze counts bytes by tier', () => {
  const a = analyze([
    { key: 'a', bytes: 100, currentTier: 0 },
    { key: 'b', bytes: 200, currentTier: 1 },
  ]);
  assert.equal(a.count, 2);
  assert.equal(a.bytes, 300);
  assert.deepEqual(a.byTier, { 0: 100, 1: 200 });
});

test('report shows savings', () => {
  const before = { count: 1, bytes: 1000000000, byTier: { 0: 1000000000 } };
  const moves = [{ key: 'a', bytes: 1000000000, from: 0, to: 1 }];
  const r = report(before, moves, { 0: 0.023, 1: 0.004 });
  assert.ok(r.savings > 0);
  assert.equal(r.after[1], 1000000000);
});

test('end to end: analyze -> plan -> report has real savings', () => {
  const files = [{ key: 'a', bytes: 1000000000, age: 40, currentTier: 0 }];
  const before = analyze(files);
  const moves = plan(files, { defaultFunction: 'age', thresholds: { age: 30 } });
  const r = report(before, moves);
  assert.ok(r.savings > 0);
  assert.equal(r.after[0], 0);
  assert.equal(r.after[1], 1000000000);
});

test('plan minBytes pins chilling tiny files, never warming', () => {
  const old = { key: 'tiny-cold', bytes: 100, age: 90, currentTier: 0 };
  const young = { key: 'tiny-hot', bytes: 100, age: 1, currentTier: 1 };
  // no floor: both move
  assert.equal(plan([old], { defaultFunction: 'age' }).length, 1);
  assert.equal(plan([young], { defaultFunction: 'age' }).length, 1);
  // floor: cold-bound tiny file stays put (filtered as no-move)...
  assert.deepEqual(plan([old], { defaultFunction: 'age', minBytes: 1000 }), []);
  // ...at the floor it still moves...
  assert.equal(plan([{ ...old, bytes: 1000 }], { defaultFunction: 'age', minBytes: 1000 }).length, 1);
  // ...and warming is never pinned: it serves reads (latency + avoided
  // retrieval fees), it never pays back on storage — access decision, not
  // storage bet, so the floor only blocks the cold-bound direction
  assert.equal(plan([young], { defaultFunction: 'age', minBytes: 1000 }).length, 1);
  assert.throws(() => plan([old], { minBytes: -1 }), /bad minBytes/);
  assert.throws(() => plan([old], { minBytes: 1.5 }), /bad minBytes/);
});

test('report throws on missing price, unknown tier, over-move', () => {
  const before = { count: 1, bytes: 10, byTier: { 0: 10 } };
  assert.throws(() => report(before, [{ key: 'a', bytes: 10, from: 0, to: 2 }], { 0: 0.023 }));
  assert.throws(() => report(before, [{ key: 'a', bytes: 99, from: 0, to: 1 }]));
  const r = report(before, []);
  assert.notEqual(r.before, before.byTier); // copy, not alias
});

test('report throws on duplicate move key', () => {
  const before = { count: 1, bytes: 100, byTier: { 0: 100 } };
  const dup = [
    { key: 'a', bytes: 40, from: 0, to: 1 },
    { key: 'a', bytes: 40, from: 0, to: 1 },
  ];
  assert.throws(() => report(before, dup));
});

test('missing bytes throw, negative bytes throw', () => {
  const before = { count: 1, bytes: 10, byTier: { 0: 10 } };
  assert.throws(() => report(before, [{ key: 'a', from: 0, to: 1 }]));
  assert.throws(() => report(before, [{ key: 'a', bytes: -5, from: 0, to: 1 }]));
  assert.throws(() => analyze([{ key: 'x', bytes: -50, currentTier: 0 }]));
  // 0-byte file is honest: listed, no storage effect — but the move still
  // pays the request fee, so net savings go slightly negative
  const r = report(before, [{ key: 'z', bytes: 0, from: 0, to: 1 }]);
  assert.equal(r.requestCost, 0.000005);
  assert.equal(r.savings, -0.000005);
});

test('report nets request fees out of savings', () => {
  const before = { count: 2, bytes: 2000000000, byTier: { 0: 2000000000 } };
  const moves = [
    { key: 'a', bytes: 1000000000, from: 0, to: 1 },
    { key: 'b', bytes: 1000000000, from: 0, to: 1 },
  ];
  const r = report(before, moves, { 0: 0.023, 1: 0.004 });
  assert.equal(r.requestCost, 2 * 0.000005);
  assert.equal(r.savings, r.beforeCost - r.afterCost - r.requestCost);
  const custom = report(before, moves, { 0: 0.023, 1: 0.004 }, { requestCostPerMove: 0.01 });
  assert.equal(custom.requestCost, 0.02);
  assert.ok(custom.savings < r.savings);
  const free = report(before, moves, { 0: 0.023, 1: 0.004 }, { requestCostPerMove: 0 });
  assert.equal(free.savings, free.beforeCost - free.afterCost);
  assert.throws(() => report(before, moves, { 0: 0.023, 1: 0.004 }, { requestCostPerMove: -1 }), /bad requestCostPerMove/);
  assert.throws(() => report(before, moves, { 0: 0.023, 1: 0.004 }, { requestCostPerMove: NaN }), /bad requestCostPerMove/);
});

test('non-finite bytes throw, missing key throws', () => {
  assert.throws(() => analyze([{ key: 'x', bytes: '100', currentTier: 0 }]));
  assert.throws(() => analyze([{ key: 'x', bytes: NaN, currentTier: 0 }]));
  assert.throws(() => analyze([{ key: 'x', currentTier: 0 }]));
  assert.throws(() => analyze([{ bytes: 10, currentTier: 0 }]));
  const before = { count: 1, bytes: 100, byTier: { 0: 100 } };
  assert.throws(() => report(before, [{ key: 'a', bytes: '40', from: 0, to: 1 }]));
  assert.throws(() => report(before, [{ key: 'a', bytes: NaN, from: 0, to: 1 }]));
  assert.throws(() => report(before, [{ bytes: 5, from: 0, to: 1 }]));
  assert.throws(() => plan([{ age: 40, bytes: 10, currentTier: 0 }], {}));
});

test('defaults cap at tier 1: tiers 3 needs custom function for tier 2', () => {
  const out = plan(
    [{ key: 'a', age: 400, bytes: 10, currentTier: 0 }],
    { tiers: 3, defaultFunction: 'age', thresholds: { age: 30 } }
  );
  assert.deepEqual(out, [{ key: 'a', bytes: 10, from: 0, to: 1 }]);
  const custom = plan(
    [{ key: 'a', age: 400, bytes: 10, currentTier: 0 }],
    { tiers: 3, tieringFunction: () => 2 }
  );
  assert.deepEqual(custom, [{ key: 'a', bytes: 10, from: 0, to: 2 }]);
});

test('resolveTiers output feeds plan: array tiers reach tier 2', () => {
  const tiers = resolveTiers(3);
  const out = plan(
    [{ key: 'a', age: 400, bytes: 10, currentTier: 0 }],
    { tiers, tieringFunction: () => 2 }
  );
  assert.deepEqual(out, [{ key: 'a', bytes: 10, from: 0, to: 2 }]);
});

test('bad currentTier throws in analyze and plan', () => {
  assert.throws(() => analyze([{ key: 'x', bytes: 10, currentTier: 1.5 }]));
  assert.throws(() => analyze([{ key: 'x', bytes: 10, currentTier: 'hot' }]));
  assert.throws(() => analyze([{ key: 'x', bytes: 10, currentTier: -1 }]));
  assert.throws(() => plan([{ key: 'a', bytes: 10, age: 40, currentTier: 1.5 }], {}));
});

test('unknown defaultFunction throws, garbage custom function throws', () => {
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { defaultFunction: 'lastread' }));
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { defaultFunction: 'gae' }));
  assert.throws(() => pickTier({ key: 'a', age: 1 }, { tiers: 3, tieringFunction: () => 1.5 }));
  assert.throws(() => pickTier({ key: 'a', age: 1 }, { tiers: 3, tieringFunction: () => NaN }));
  assert.throws(() => pickTier({ key: 'a', age: 1 }, { tiers: 3, tieringFunction: () => '2' }));
  assert.throws(() => pickTier({ key: 'a', age: 1 }, { tiers: 3, tieringFunction: () => -1 }));
  // high-but-valid still clamps down
  assert.equal(pickTier({ key: 'a', age: 1 }, { tiers: 3, tieringFunction: () => 99 }), 2);
});

test('report validates before and to-tier', () => {
  assert.throws(() => report({ count: 1, bytes: 100, byTier: { 0: '100' } }, [], { 0: 0.023 }));
  assert.throws(() => report(
    { count: 1, bytes: 10, byTier: { 0: 10 } },
    [{ key: 'a', bytes: 5, from: 0, to: 1.5 }], { 0: 0.023, 1: 0.004, '1.5': 0.001 }
  ));
});

test('bad tier count throws, string tiers throw', () => {
  for (const bad of [0, -1, 2.5, NaN, '3', [], null]) {
    assert.throws(() => pickTier({ key: 'a', age: 1 }, { tiers: bad, tieringFunction: () => 0 }), `tiers=${JSON.stringify(bad)}`);
  }
  assert.throws(() => resolveTiers(0));
  assert.throws(() => resolveTiers(-1));
  assert.throws(() => resolveTiers(2.5));
  assert.throws(() => resolveTiers('3'));
  assert.throws(() => resolveTiers(null));
  assert.throws(() => resolveTiers([]));
  assert.throws(() => resolveTiers([{ id: 5 }, { id: 99 }]));
  assert.throws(() => pickTier({ key: 'a', age: 1 }, { tiers: [{ id: 5 }, { id: 99 }], tieringFunction: () => 0 }));
});

test('bad prices throw, malformed before/moves throw', () => {
  const before = { count: 1, bytes: 100, byTier: { 0: 100 } };
  assert.throws(() => report(before, [], { 0: NaN, 1: 0.004 }));
  assert.throws(() => report(before, [], { 0: Infinity, 1: 0.004 }));
  assert.throws(() => report(before, [], { 0: -0.05, 1: 0.004 }));
  assert.throws(() => report(before, [], { 0: '0.023', 1: 0.004 }));
  assert.throws(() => report(before, [], null));
  assert.throws(() => report({ count: 0, bytes: 0 }, []));
  assert.throws(() => report({ count: 1, bytes: 10, byTier: { 0: 10 } }, undefined));
  // unused-tier typo still throws (all prices validated upfront)
  assert.throws(() => report(before, [], { 0: 0.023, 1: 0.004, 2: 'free' }));
  // byTier array / null rejected; bytes mismatch rejected
  assert.throws(() => report({ count: 1, bytes: 100, byTier: [] }, []));
  assert.throws(() => report({ count: 0, bytes: 0, byTier: null }, []));
  assert.throws(() => report({ count: 1, bytes: 999999, byTier: { 0: 10 } }, []));
  // null entries and non-arrays
  assert.throws(() => report(before, [null]));
  assert.throws(() => analyze([null]));
  assert.throws(() => analyze('nope'));
  assert.throws(() => plan([null], {}));
  assert.throws(() => plan(undefined, {}));
});

test('plan validates bytes fail-fast', () => {
  assert.throws(() => plan([{ key: 'a', age: 40, currentTier: 0 }], { defaultFunction: 'age', thresholds: { age: 30 } }));
  assert.throws(() => plan([{ key: 'a', bytes: '100', age: 40, currentTier: 0 }], {}));
  assert.throws(() => plan([{ key: 'a', bytes: NaN, age: 40, currentTier: 0 }], {}));
  assert.throws(() => plan([{ key: 'a', bytes: 1.5, age: 40, currentTier: 0 }], {}));
});

test('keys must be non-empty strings', () => {
  assert.throws(() => analyze([{ key: '', bytes: 10, currentTier: 0 }]));
  assert.throws(() => plan([{ key: 123, bytes: 10, age: 40, currentTier: 0 }], {}));
  assert.throws(() => report({ count: 1, bytes: 10, byTier: { 0: 10 } },
    [{ key: '', bytes: 5, from: 0, to: 1 }]));
});

test('before.count validated, byTier null rejected', () => {
  assert.throws(() => report({ count: 0, bytes: 0, byTier: null }, []));
  assert.throws(() => report({ count: -1, bytes: 10, byTier: { 0: 10 } }, []));
  assert.throws(() => report({ count: 1.5, bytes: 10, byTier: { 0: 10 } }, []));
  const r = report({ count: 1, bytes: 10, byTier: { 0: 10 } }, []);
  assert.equal(r.beforeCost >= 0, true);
});

test('non-numeric variable or threshold throws', () => {
  assert.throws(() => pickTier({ key: 'a', age: 'abc' }, { defaultFunction: 'age', thresholds: { age: 30 } }));
  assert.throws(() => pickTier({ key: 'a', age: '100' }, { defaultFunction: 'age', thresholds: { age: 30 } }));
  assert.throws(() => pickTier({ key: 'a', age: 1000 }, { defaultFunction: 'age', thresholds: { age: 'abc' } }));
  assert.throws(() => pickTier({ key: 'a', age: NaN }, { defaultFunction: 'age', thresholds: { age: 30 } }));
  // missing reads as 0 (documented): newborn stays tier 0
  assert.equal(pickTier({ key: 'a' }, { defaultFunction: 'age', thresholds: { age: 30 } }), 0);
  // missing threshold defaults to 30 (documented)
  assert.equal(pickTier({ key: 'a', age: 5 }, { defaultFunction: 'age' }), 0);
  assert.equal(pickTier({ key: 'a', age: 40 }, { defaultFunction: 'age' }), 1);
});

test('pickTier rejects malformed file', () => {
  assert.throws(() => pickTier(null, {}));
  assert.throws(() => pickTier(undefined, {}));
  assert.throws(() => pickTier('x', {}));
});

test('duplicate keys rejected in analyze and plan', () => {
  const dup = [
    { key: 'a', bytes: 10, age: 40, currentTier: 0 },
    { key: 'a', bytes: 10, age: 40, currentTier: 0 },
  ];
  assert.throws(() => analyze(dup));
  assert.throws(() => plan(dup, { defaultFunction: 'age', thresholds: { age: 30 } }));
});

test('before.bytes required', () => {
  assert.throws(() => report({ count: 1, byTier: { 0: 10 } }, [], { 0: 0.023, 1: 0.004 }));
});

test('falsy defaultFunction throws, non-object thresholds throw', () => {
  for (const bad of ['', 0, false]) {
    assert.throws(() => pickTier({ key: 'a', age: 40 }, { defaultFunction: bad, thresholds: { age: 30 } }));
  }
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { defaultFunction: 'age', thresholds: 'abc' }));
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { defaultFunction: 'age', thresholds: 123 }));
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { defaultFunction: 'age', thresholds: [] }));
  // null container = missing (documented)
  assert.equal(pickTier({ key: 'a', age: 5 }, { defaultFunction: 'age', thresholds: null }), 0);
});

test('non-object config throws', () => {
  assert.throws(() => pickTier({ key: 'a', age: 40 }, 'abc'));
  assert.throws(() => pickTier({ key: 'a', age: 40 }, 123));
  assert.throws(() => pickTier({ key: 'a', age: 40 }, null));
  assert.throws(() => pickTier({ key: 'a', age: 40 }, []));
  assert.throws(() => plan([{ key: 'a', bytes: 10, age: 40, currentTier: 0 }], null));
});

test('pickTier validates file and key', () => {
  assert.throws(() => pickTier([], {}));
  assert.throws(() => pickTier(Object.assign([], { key: 'a', age: 40 }),
    { defaultFunction: 'age', thresholds: { age: 30 } }));
  assert.throws(() => pickTier({ age: 40 }, { defaultFunction: 'age', thresholds: { age: 30 } }));
  assert.throws(() => pickTier({ key: '', age: 40 }, { defaultFunction: 'age', thresholds: { age: 30 } }));
  assert.throws(() => pickTier({ key: 123, age: 40 }, { defaultFunction: 'age', thresholds: { age: 30 } }));
});

test('non-function tieringFunction throws, null/undefined means default', () => {
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { tieringFunction: 'foo' }));
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { tieringFunction: 123 }));
  assert.throws(() => pickTier({ key: 'a', age: 5 }, { tieringFunction: [] }));
  assert.equal(pickTier({ key: 'a', age: 40 },
    { tieringFunction: null, defaultFunction: 'age', thresholds: { age: 30 } }), 1);
  assert.equal(pickTier({ key: 'a', age: 40 },
    { tieringFunction: undefined, defaultFunction: 'age', thresholds: { age: 30 } }), 1);
});

test('non-canonical byTier keys and price keys throw', () => {
  for (const badTier of ['', '00', '0.0', ' 1', '1 ']) {
    assert.throws(() => report({ count: 1, bytes: 10, byTier: { [badTier]: 10 } }, [],
      { 0: 0.023, 1: 0.004 }), `byTier ${JSON.stringify(badTier)}`);
  }
  const before = { count: 1, bytes: 10, byTier: { 0: 10 } };
  assert.throws(() => report(before, [], { 0: 0.023, 1: 0.004, foo: 0.01 }));
  assert.throws(() => report(before, [], { 0: 0.023, '-1': 0.01 }));
  assert.throws(() => report(before, [], { 0: 0.023, '1.5': 0.01 }));
});

test('missing defaultFunction means age (documented)', () => {
  assert.equal(pickTier({ key: 'a', age: 40 }, {}), 1);
  assert.equal(pickTier({ key: 'a', age: 40 }, { defaultFunction: null }), 1);
  assert.equal(pickTier({ key: 'a', age: 5 }, {}), 0);
});

test('null count throws, missing count fine', () => {
  assert.throws(() => report({ count: null, bytes: 10, byTier: { 0: 10 } }, [], { 0: 0.023 }));
  const r = report({ bytes: 10, byTier: { 0: 10 } }, [], { 0: 0.023 });
  assert.equal(r.beforeCost >= 0, true);
});

test('missing currentTier means tier 0 (documented)', () => {
  assert.deepEqual(analyze([{ key: 'a', bytes: 10 }]).byTier, { 0: 10 });
  const out = plan([{ key: 'a', bytes: 10, age: 40 }], { defaultFunction: 'age', thresholds: { age: 30 } });
  assert.deepEqual(out, [{ key: 'a', bytes: 10, from: 0, to: 1 }]);
});
