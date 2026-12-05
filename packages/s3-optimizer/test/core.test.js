import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEnv, resolveTiers, pickTier, plan } from '../src/index.js';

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
  assert.equal(pickTier({ age: 40 }, { defaultFunction: 'age', thresholds: { age: 30 } }), 1);
  assert.equal(pickTier({ age: 5 }, { defaultFunction: 'age', thresholds: { age: 30 } }), 0);
  assert.equal(pickTier({ lastRead: 40 }, { defaultFunction: 'lastRead', thresholds: { lastRead: 30 } }), 1);
  assert.equal(pickTier({ lastEdited: 40 }, { defaultFunction: 'lastEdited', thresholds: { lastEdited: 30 } }), 1);
});

test('custom function wins', () => {
  const custom = () => 1;
  assert.equal(pickTier({ age: 1 }, { tieringFunction: custom }), 1);
});

test('plan only lists moves', () => {
  const out = plan(
    [{ key: 'a', age: 40, currentTier: 0 }, { key: 'b', age: 5, currentTier: 0 }],
    { defaultFunction: 'age', thresholds: { age: 30 } }
  );
  assert.deepEqual(out, [{ key: 'a', from: 0, to: 1 }]);
});
