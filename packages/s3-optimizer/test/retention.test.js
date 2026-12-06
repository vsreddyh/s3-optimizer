import test from 'node:test';
import assert from 'node:assert/strict';
import { selectExpired, enforceQuota } from '../src/retention.js';
import { createS3Provider } from '../src/providers/s3.js';
import { createAzureProvider } from '../src/providers/azure.js';

test('selectExpired picks files older than maxAgeDays', () => {
  const files = [
    { key: 'new', bytes: 10, age: 5 },
    { key: 'old', bytes: 20, age: 90 },
    { key: 'edge', bytes: 30, age: 30 },
    { key: 'no-age', bytes: 40 },
  ];
  assert.deepEqual(selectExpired(files, { maxAgeDays: 30 }), [
    { key: 'old', bytes: 20, reason: 'expired' },
  ]);
  assert.deepEqual(selectExpired([], { maxAgeDays: 30 }), []);
  assert.throws(() => selectExpired('nope', { maxAgeDays: 30 }), /bad files/);
  assert.throws(() => selectExpired(files, {}), /bad maxAgeDays/);
  assert.throws(() => selectExpired(files, { maxAgeDays: 0 }), /bad maxAgeDays/);
  assert.throws(() => selectExpired([null], { maxAgeDays: 30 }), /bad file entry/);
  assert.throws(() => selectExpired([{ bytes: 1 }], { maxAgeDays: 30 }), /bad key/);
  assert.throws(() => selectExpired([{ key: 'a', bytes: -1 }], { maxAgeDays: 30 }), /bad bytes/);
  assert.throws(() => selectExpired(
    [{ key: 'a', bytes: 1 }, { key: 'a', bytes: 1 }], { maxAgeDays: 30 }), /duplicate file/);
  assert.throws(() => selectExpired([{ key: 'a', bytes: 1, age: -2 }], { maxAgeDays: 30 }), /bad age/);
  // null age reads as 0, matching the core tiering default (numVar)
  assert.deepEqual(selectExpired([{ key: 'a', bytes: 1, age: null }], { maxAgeDays: 30 }), []);
});

test('enforceQuota evicts oldest first until under quota', () => {
  const files = [
    { key: 'fresh', bytes: 10, age: 1 },
    { key: 'mid', bytes: 10, age: 20 },
    { key: 'stale', bytes: 10, age: 60 },
  ];
  assert.deepEqual(enforceQuota(files, { maxBytes: 100 }), []);
  assert.deepEqual(enforceQuota(files, { maxBytes: 30 }), []);
  assert.deepEqual(enforceQuota(files, { maxBytes: 25 }), [
    { key: 'stale', bytes: 10, reason: 'over-quota' },
  ]);
  assert.deepEqual(enforceQuota(files, { maxBytes: 0 }), [
    { key: 'stale', bytes: 10, reason: 'over-quota' },
    { key: 'mid', bytes: 10, reason: 'over-quota' },
    { key: 'fresh', bytes: 10, reason: 'over-quota' },
  ]);
  // ties break by key for determinism
  const tied = [
    { key: 'b', bytes: 10, age: 5 },
    { key: 'a', bytes: 10, age: 5 },
  ];
  assert.deepEqual(enforceQuota(tied, { maxBytes: 10 }), [
    { key: 'a', bytes: 10, reason: 'over-quota' },
  ]);
  assert.throws(() => enforceQuota('nope', { maxBytes: 1 }), /bad files/);
  assert.throws(() => enforceQuota(files, {}), /bad maxBytes/);
  assert.throws(() => enforceQuota(files, { maxBytes: -1 }), /bad maxBytes/);
  assert.throws(() => enforceQuota(
    [{ key: 'a', bytes: 1 }, { key: 'a', bytes: 1 }], { maxBytes: 0 }), /duplicate file/);
  assert.throws(() => enforceQuota([{ key: 'a', bytes: 1, age: 'old' }], { maxBytes: 0 }), /bad age/);
  // null age reads as 0, matching the core tiering default (numVar)
  assert.deepEqual(enforceQuota([{ key: 'a', bytes: 10, age: null }], { maxBytes: 10 }), []);
});

test('s3 remove dryRuns by default and deletes in one call', async () => {
  const calls = [];
  const s3 = createS3Provider({
    client: { deleteObjects: async (p) => { calls.push(p); } },
    bucket: 'b',
  });
  assert.deepEqual(await s3.remove(['a', 'b']), [
    { key: 'a', applied: false }, { key: 'b', applied: false },
  ]);
  assert.equal(calls.length, 0);
  assert.deepEqual(await s3.remove(['a', 'b'], { dryRun: false }), [
    { key: 'a', applied: true }, { key: 'b', applied: true },
  ]);
  assert.deepEqual(calls, [{ Bucket: 'b', Delete: { Objects: [{ Key: 'a' }, { Key: 'b' }] } }]);
  assert.deepEqual(await s3.remove([], { dryRun: false }), []);
  assert.equal(calls.length, 1);
  await assert.rejects(() => s3.remove('a', { dryRun: false }), /bad keys/);
  await assert.rejects(() => s3.remove([''], { dryRun: false }), /bad key/);
  await assert.rejects(() => s3.remove(['a', 'a'], { dryRun: false }), /duplicate key/);
  const noCap = createS3Provider({ client: {}, bucket: 'b' });
  await assert.rejects(() => noCap.remove(['a'], { dryRun: false }), /cannot remove/);
});

test('s3 remove chunks at 1000 keys and surfaces per-key errors', async () => {
  const calls = [];
  const big = Array.from({ length: 2500 }, (_, i) => `k${i}`);
  const s3 = createS3Provider({
    client: { deleteObjects: async (p) => { calls.push(p); } },
    bucket: 'b',
  });
  const out = await s3.remove(big, { dryRun: false });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].Delete.Objects.length, 1000);
  assert.equal(calls[1].Delete.Objects.length, 1000);
  assert.equal(calls[2].Delete.Objects.length, 500);
  assert.equal(out.length, 2500);
  assert.ok(out.every((r) => r.applied === true));

  const failing = createS3Provider({
    client: {
      deleteObjects: async () => ({ Errors: [{ Key: 'b', Message: 'AccessDenied' }] }),
    },
    bucket: 'b',
  });
  assert.deepEqual(await failing.remove(['a', 'b'], { dryRun: false }), [
    { key: 'a', applied: true },
    { key: 'b', applied: false, error: 'AccessDenied' },
  ]);
});

test('azure remove dryRuns by default and deletes blob by blob', async () => {
  const calls = [];
  const az = createAzureProvider({
    client: { deleteBlob: async (p) => { calls.push(p); } },
    container: 'c',
  });
  assert.deepEqual(await az.remove(['a', 'b']), [
    { key: 'a', applied: false }, { key: 'b', applied: false },
  ]);
  assert.equal(calls.length, 0);
  assert.deepEqual(await az.remove(['a', 'b'], { dryRun: false }), [
    { key: 'a', applied: true }, { key: 'b', applied: true },
  ]);
  assert.deepEqual(calls, [
    { container: 'c', blob: 'a' }, { container: 'c', blob: 'b' },
  ]);
  assert.deepEqual(await az.remove([], { dryRun: false }), []);
  await assert.rejects(() => az.remove(['a', 'a'], { dryRun: false }), /duplicate key/);
  const noCap = createAzureProvider({ client: {}, container: 'c' });
  await assert.rejects(() => noCap.remove(['a'], { dryRun: false }), /cannot remove/);
});
