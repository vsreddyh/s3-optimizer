import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createS3Provider } from '../src/providers/s3.js';

function mockClient() {
  const calls = [];
  return {
    calls,
    async copyObject(params) {
      calls.push(params);
      return {};
    },
  };
}

const moves = [{ key: 'a', bytes: 10, from: 0, to: 1 }];

test('dryRun lists actions, calls nothing', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const out = await s3.transition(moves);
  assert.deepEqual(out, [{ key: 'a', from: 0, to: 1, storageClass: 'GLACIER_IR', applied: false }]);
  assert.equal(client.calls.length, 0);
});

test('apply copies with tier class and COPY directives', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const out = await s3.transition(moves, { dryRun: false });
  assert.equal(out[0].applied, true);
  assert.deepEqual(client.calls, [{
    Bucket: 'b',
    Key: 'a',
    CopySource: 'b/a',
    StorageClass: 'GLACIER_IR',
    MetadataDirective: 'COPY',
    TaggingDirective: 'COPY',
  }]);
});

test('custom tier classes and unknown tier throw', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b', tierClasses: { 0: 'STANDARD', 1: 'STANDARD_IA', 2: 'GLACIER_IR' } });
  const out = await s3.transition([{ key: 'a', bytes: 1, from: 0, to: 2 }], { dryRun: true });
  assert.equal(out[0].storageClass, 'GLACIER_IR');
  await assert.rejects(() => s3.transition([{ key: 'a', bytes: 1, from: 0, to: 9 }], { dryRun: true }), /no class/);
});

test('bad constructor args and moves throw', () => {
  assert.throws(() => createS3Provider(), /bad client/);
  assert.throws(() => createS3Provider({ bucket: 'b' }), /bad client/);
  assert.throws(() => createS3Provider({ client: mockClient() }), /bad bucket/);
  assert.throws(() => createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: { foo: 'X' } }));
  assert.throws(() => createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: null }));
});

test('only explicit dryRun:false writes', async () => {
  for (const dryRun of [undefined, null, 0, '', true]) {
    const client = mockClient();
    const s3 = createS3Provider({ client, bucket: 'b' });
    const out = await s3.transition(moves, dryRun === undefined ? {} : { dryRun });
    assert.equal(client.calls.length, 0, `dryRun=${JSON.stringify(dryRun)}`);
    assert.equal(out[0].applied, false);
  }
});

test('CopySource is URL-encoded per segment', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  await s3.transition([{ key: 'my file/a+b.txt', bytes: 1, from: 0, to: 1 }], { dryRun: false });
  assert.equal(client.calls[0].CopySource, 'b/my%20file/a%2Bb.txt');
});

test('prototype keys do not bypass the class guard', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  for (const to of ['toString', 'constructor', '__proto__', 1.5, -1, NaN, '1']) {
    await assert.rejects(() => s3.transition([{ key: 'a', bytes: 1, from: 0, to }], { dryRun: true }), /no class/);
  }
});

test('package entry re-exports provider', async () => {
  const pkg = await import('../src/index.js');
  assert.equal(typeof pkg.createS3Provider, 'function');
});
