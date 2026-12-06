import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPromotion } from '../src/fastlane.js';

test('fast lane promotes a hot file stuck in a slow tier', () => {
  // default age check: age <= 30 -> tier 0. Young file parked in tier 1.
  assert.deepEqual(
    checkPromotion({ key: 'hot', bytes: 100, age: 2, currentTier: 1 }),
    { key: 'hot', bytes: 100, from: 1, to: 0 },
  );
  // already fast -> nothing to do
  assert.equal(checkPromotion({ key: 'hot', bytes: 100, age: 2, currentTier: 0 }), null);
  // untiered file defaults to tier 0 and wants tier 0 -> nothing to do
  assert.equal(checkPromotion({ key: 'new', bytes: 100, age: 0 }), null);
});

test('fast lane never demotes — demotions stay with the nightly pass', () => {
  // old file (age 90 -> tier 1) sitting in tier 0: plan() would demote it,
  // but the fast lane leaves it for the nightly convergence.
  assert.equal(checkPromotion({ key: 'cold', bytes: 100, age: 90, currentTier: 0 }), null);
});

test('burst traffic converges instead of flapping', () => {
  const velocity = {
    tiers: 2,
    tieringFunction: (f) => (f.views > 1000 ? 0 : 1),
  };
  const viral = { key: 'viral', bytes: 50, views: 5000, currentTier: 1 };
  const first = checkPromotion(viral, velocity);
  assert.deepEqual(first, { key: 'viral', bytes: 50, from: 1, to: 0 });
  // same event re-checked before applying: identical move, no oscillation
  assert.deepEqual(checkPromotion(viral, velocity), first);
  // after the move applies, re-checks settle to null
  assert.equal(checkPromotion({ ...viral, currentTier: 0 }, velocity), null);
  // a merely popular file never triggers, no matter how often checked
  const warm = { key: 'warm', bytes: 50, views: 900, currentTier: 1 };
  for (let i = 0; i < 10; i++) assert.equal(checkPromotion(warm, velocity), null);
});

test('fast lane validates like plan()', () => {
  assert.throws(() => checkPromotion(null), /bad file entry/);
  assert.throws(() => checkPromotion({ bytes: 1 }), /bad key/);
  assert.throws(() => checkPromotion({ key: 'a', bytes: -1 }), /bad bytes/);
  assert.throws(() => checkPromotion({ key: 'a', bytes: 1, currentTier: -1 }), /bad tier/);
  assert.throws(() => checkPromotion({ key: 'a', bytes: 1 }, { tieringFunction: 'x' }), /bad tieringFunction/);
});
