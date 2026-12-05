import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { prepareUpload } from '../src/upload.js';

const buf = (s) => Buffer.from(s);

test('prepareUpload hashes, tiers, and classes', () => {
  const out = prepareUpload({ key: 'a', bytes: buf('hello'), fields: { age: 5 }, config: { defaultFunction: 'age', thresholds: { age: 30 } } });
  assert.equal(out.sha256, createHash('sha256').update(buf('hello')).digest('hex'));
  assert.deepEqual(out, { key: 'a', sha256: out.sha256, tier: 0, storageClass: 'STANDARD' });
  const old = prepareUpload({ key: 'a', bytes: buf('hello'), fields: { age: 40 }, config: { defaultFunction: 'age', thresholds: { age: 30 } } });
  assert.equal(old.tier, 1);
  assert.equal(old.storageClass, 'GLACIER_IR');
});

test('prepareUpload validates everything', () => {
  assert.throws(() => prepareUpload());
  assert.throws(() => prepareUpload({ key: '', bytes: buf('x') }));
  assert.throws(() => prepareUpload({ key: 'a', bytes: 'x' }));
  assert.throws(() => prepareUpload({ key: 'a', bytes: buf('x'), fields: null }));
  assert.throws(() => prepareUpload({ key: 'a', bytes: buf('x'), fields: [], }));
  assert.throws(() => prepareUpload({ key: 'a', bytes: buf('x'), config: 'x' }));
  assert.throws(() => prepareUpload({ key: 'a', bytes: buf('x'), tierClasses: { 0: 'STANDARD' }, config: { tiers: 2, tieringFunction: () => 1 } }));
  const custom = prepareUpload({
    key: 'a', bytes: buf('x'), config: { tiers: 3, tieringFunction: () => 2 },
    tierClasses: { 0: 'STANDARD', 1: 'STANDARD_IA', 2: 'GLACIER_IR' },
  });
  assert.equal(custom.storageClass, 'GLACIER_IR');
});

test('prepareUpload validates every tierClasses entry upfront', () => {
  const hot = { key: 'a', bytes: buf('x'), fields: { age: 5 }, config: { defaultFunction: 'age', thresholds: { age: 30 } } };
  assert.throws(() => prepareUpload({ ...hot, tierClasses: { foo: 'X' } }), /bad tier/);
  assert.throws(() => prepareUpload({ ...hot, tierClasses: { 0: 'STANDARD', 1: 'TYPO' } }), /bad class/);
  assert.throws(() => prepareUpload({ ...hot, tierClasses: { 0: 'STANDARD_IA' } }), /tier 0 is always STANDARD/);
});

test('same bytes different keys share sha256 but need separate puts', () => {
  const a = prepareUpload({ key: 'a', bytes: buf('same'), fields: { age: 5 }, config: {} });
  const b = prepareUpload({ key: 'b', bytes: buf('same'), fields: { age: 5 }, config: {} });
  assert.equal(a.sha256, b.sha256);
  assert.notEqual(a.key, b.key);
});

test('count-bytes and body-bytes are not interchangeable', () => {
  assert.throws(() => prepareUpload({ key: 'a', bytes: 10, fields: {}, config: {} }), /bad bytes/);
});
