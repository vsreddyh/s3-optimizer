import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createS3Provider, buildLifecycleRules } from '../src/providers/s3.js';

function mockClient() {
  const calls = [];
  const puts = [];
  const lifecycle = [];
  return {
    calls,
    puts,
    lifecycle,
    async copyObject(params) {
      calls.push(params);
      return {};
    },
    async putObject(params) {
      puts.push(params);
      return {};
    },
    async putBucketLifecycleConfiguration(params) {
      lifecycle.push(params);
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
  assert.throws(() => createS3Provider(null), /bad client/);
  assert.throws(() => createS3Provider({ bucket: 'b' }), /bad client/);
  assert.throws(() => createS3Provider({ client: mockClient() }), /bad bucket/);
  assert.throws(() => createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: { foo: 'X' } }));
  assert.throws(() => createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: { 0: 'STANDARD', 1: 'TYPO' } }), /bad class/);
  assert.throws(() => createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: null }));
});

test('put-only client constructs; transition demands copyObject even dry', async () => {
  const s3 = createS3Provider({ client: { putObject: async () => ({}) }, bucket: 'b' });
  await assert.rejects(() => s3.transition(moves), /cannot transition/);
  await assert.rejects(() => s3.transition(moves, { dryRun: false }), /cannot transition/);
});

test('put checks client before dryRun', async () => {
  const s3 = createS3Provider({ client: { copyObject: async () => ({}) }, bucket: 'b' });
  await assert.rejects(() => s3.put({ key: 'a', body: Buffer.from('x') }), /cannot put/);
});

test('put and prepareUpload reject unknown storage classes', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  await assert.rejects(() => s3.put({ key: 'a', body: Buffer.from('x'), storageClass: 'TYPO' }), /bad storageClass/);
  const std = await s3.put({ key: 'a', body: Buffer.from('x'), storageClass: 'STANDARD' });
  assert.equal(std.applied, false);
  const { prepareUpload } = await import('../src/upload.js');
  assert.throws(() => prepareUpload({
    key: 'a', bytes: Buffer.from('x'), fields: { age: 40 },
    config: { tiers: 2, tieringFunction: () => 1 }, tierClasses: { 0: 'STANDARD', 1: 'TYPO' },
  }), /bad class for tier 1/);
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

test('transition validates target classes against known S3 classes', async () => {
  const client = mockClient();
  assert.throws(() => createS3Provider({ client, bucket: 'b', tierClasses: { 0: 'STANDARD', 1: 'TYPO' } }), /bad class/);
});

test('transition allows warming back to tier 0 (STANDARD copy)', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const out = await s3.transition([{ key: 'a', bytes: 10, from: 1, to: 0 }], { dryRun: false });
  assert.equal(out[0].storageClass, 'STANDARD');
  assert.equal(out[0].applied, true);
  assert.equal(client.calls[0].StorageClass, 'STANDARD');
  // plan -> transition round-trip for a cooled file
  const { plan } = await import('../src/index.js');
  const moves = plan([{ key: 'a', bytes: 10, currentTier: 1, age: 5 }], { defaultFunction: 'age', thresholds: { age: 30 } });
  assert.deepEqual(moves, [{ key: 'a', bytes: 10, from: 1, to: 0 }]);
  const applied = await s3.transition(moves, { dryRun: false });
  assert.equal(applied[0].applied, true);
});

test('put enforces tag limits', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const body = Buffer.from('x');
  const many = {};
  for (let i = 0; i < 11; i++) many['k' + i] = 'v';
  await assert.rejects(() => s3.put({ key: 'a', body, tags: many }), /too many tags/);
  await assert.rejects(() => s3.put({ key: 'a', body, tags: { ['k'.repeat(129)]: 'v' } }), /bad tag/);
  await assert.rejects(() => s3.put({ key: 'a', body, tags: { k: 'v'.repeat(257) } }), /bad tag/);
});

test('put uploads with class and tags, strict dryRun', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const body = Buffer.from('hi');
  const dry = await s3.put({ key: 'a', body, storageClass: 'STANDARD', tags: { tier: '0' } });
  assert.equal(dry.applied, false);
  assert.equal(client.puts.length, 0);
  const live = await s3.put({ key: 'a', body, storageClass: 'STANDARD', tags: { tier: '0' } }, { dryRun: false });
  assert.equal(live.applied, true);
  assert.deepEqual(client.puts[0], {
    Bucket: 'b', Key: 'a', Body: body, StorageClass: 'STANDARD', Tagging: 'tier=0',
  });
  const untagged = await s3.put({ key: 'a', body }, { dryRun: false });
  assert.ok(!('Tagging' in client.puts[1]));
  assert.ok(untagged.applied);
  await assert.rejects(() => s3.put({ key: '', body }, { dryRun: false }), /bad key/);
  await assert.rejects(() => s3.put({ key: 'a', body: 'x' }, { dryRun: false }), /bad body/);
  await assert.rejects(() => s3.put({ key: 'a', body, storageClass: '' }, { dryRun: false }), /bad storageClass/);
  await assert.rejects(() => s3.put({ key: 'a', body, tags: { '': 'v' } }, { dryRun: false }), /bad tag/);
  await assert.rejects(() => s3.put({ key: 'a', body, tags: { k: 1 } }, { dryRun: false }), /bad tag/);
  for (const dryRun of [null, 0, '']) {
    const c = mockClient();
    const p = createS3Provider({ client: c, bucket: 'b' });
    await p.put({ key: 'a', body }, { dryRun });
    assert.equal(c.puts.length, 0);
  }
  const noPut = mockClient();
  delete noPut.putObject;
  await assert.rejects(() => createS3Provider({ client: noPut, bucket: 'b' }).put({ key: 'a', body }, { dryRun: false }), /cannot put/);
});

test('package entry re-exports put helpers', async () => {
  const pkg = await import('../src/index.js');
  assert.equal(typeof pkg.prepareUpload, 'function');
  assert.equal(typeof pkg.putPrepared, 'function');
});

test('putPrepared wires tier decision into put', async () => {
  const { putPrepared } = await import('../src/upload.js');
  const client = mockClient();
  const { createS3Provider } = await import('../src/providers/s3.js');
  const s3 = createS3Provider({ client, bucket: 'b' });
  const body = Buffer.from('hello');
  const { prepareUpload } = await import('../src/upload.js');
  const prepared = prepareUpload({ key: 'a', bytes: body, fields: { age: 40 }, config: { defaultFunction: 'age', thresholds: { age: 30 } } });
  assert.equal(prepared.storageClass, 'GLACIER_IR');
  const dry = await putPrepared(s3, prepared, body);
  assert.equal(dry.applied, false);
  assert.equal(client.puts.length, 0);
  const live = await putPrepared(s3, prepared, body, { dryRun: false });
  assert.equal(live.applied, true);
  assert.equal(client.puts[0].StorageClass, 'GLACIER_IR');
  await assert.rejects(() => putPrepared(null, prepared, body), /bad provider/);
  await assert.rejects(() => putPrepared({}, prepared, body), /bad provider/);
  await assert.rejects(() => putPrepared(s3, null, body), /bad prepared/);
  await assert.rejects(() => putPrepared(s3, [], body), /bad prepared/);
  await assert.rejects(() => putPrepared(s3, { ...prepared, storageClass: '' }, body, { dryRun: false }), /bad prepared storageClass/);
  await assert.rejects(() => putPrepared(s3, { key: '', storageClass: 'GLACIER_IR', sha256: prepared.sha256 }, body, { dryRun: false }), /bad key/);
  await assert.rejects(() => putPrepared(s3, { ...prepared, sha256: 123 }, body, { dryRun: false }), /bad prepared sha256/);
  await assert.rejects(() => putPrepared(s3, { ...prepared, sha256: '' }, body, { dryRun: false }), /bad prepared sha256/);
  await assert.rejects(() => putPrepared(s3, { ...prepared, sha256: 'nope' }, body, { dryRun: false }), /body does not match/);
  await assert.rejects(() => putPrepared(s3, prepared, Buffer.from('different'), { dryRun: false }), /body does not match/);
  await assert.rejects(() => putPrepared(s3, prepared, 'nope', { dryRun: false }), /bad body/);
});

test('putPrepared allowlists storageClass itself', async () => {
  const { putPrepared } = await import('../src/upload.js');
  const lax = { put: async () => ({ applied: true }) };
  const body = Buffer.from('x');
  const sha = (await import('../src/upload.js')).prepareUpload({ key: 'a', bytes: body, fields: {}, config: {} }).sha256;
  await assert.rejects(() => putPrepared(lax, { key: 'a', storageClass: 'TYPO', sha256: sha }, body, { dryRun: false }), /bad prepared storageClass/);
  const ok = await putPrepared(lax, { key: 'a', storageClass: 'GLACIER_IR', sha256: sha }, body, { dryRun: false });
  assert.equal(ok.applied, true);
});

test('tier 0 is always STANDARD everywhere', async () => {
  const { prepareUpload } = await import('../src/upload.js');
  assert.throws(() => prepareUpload({ key: 'a', bytes: Buffer.from('x'), fields: {}, config: {}, tierClasses: { 0: 'STANDARD_IA' } }), /tier 0 is always STANDARD/);
  assert.throws(() => createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: { 0: 'STANDARD_IA', 1: 'GLACIER_IR' } }), /tier 0 is always STANDARD/);
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD_IA' }, transitions: [] }), /tier 0 is always STANDARD/);
});

test('fields.key cannot override the target key', async () => {
  const { prepareUpload } = await import('../src/upload.js');
  const out = prepareUpload({
    key: 'a', bytes: Buffer.from('x'),
    fields: { key: 'b', age: 40 }, config: { defaultFunction: 'age', thresholds: { age: 30 } },
  });
  assert.equal(out.key, 'a');
  const keyed = prepareUpload({
    key: 'a', bytes: Buffer.from('x'), fields: {},
    config: { tiers: 2, tieringFunction: (f) => (f.key === 'a' ? 0 : 1) },
  });
  assert.equal(keyed.tier, 0); // tiered as 'a', not as any fields.key
});

test('package entry re-exports everything', async () => {
  const pkg = await import('../src/index.js');
  assert.equal(typeof pkg.createS3Provider, 'function');
  assert.equal(typeof pkg.buildLifecycleRules, 'function');
});

test('buildLifecycleRules: tier transition + abort rule', () => {
  const rules = buildLifecycleRules({
    tierClasses: { 0: 'STANDARD', 1: 'GLACIER_IR' },
    transitions: [{ tier: 1, days: 1 }],
  });
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0].Transitions, [{ Days: 1, StorageClass: 'GLACIER_IR' }]);
  assert.equal(rules[1].AbortIncompleteMultipartUpload.DaysAfterInitiation, 7);
});

test('buildLifecycleRules validates everything', () => {
  assert.throws(() => buildLifecycleRules());
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD' }, transitions: 'x' }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD' }, transitions: [{ tier: 0, days: 1 }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD' }, transitions: [{ tier: 1, days: 1 }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: 'X' }, transitions: [{ tier: 1, days: 0 }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD' }, transitions: [{ tier: 1, days: 1 }], abortMultipartDays: 0 }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD' }, transitions: [null] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD' }, transitions: [{ tier: 1, days: 1, prefix: '' }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: '' }, transitions: [{ tier: 1, days: 1 }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: 123 }, transitions: [{ tier: 1, days: 1 }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: 'X' }, transitions: [{ tier: 1, days: 1 }, { tier: 1, days: 1 }] }));
  assert.throws(() => buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: 'X' }, transitions: [{ tier: 1, days: 30, prefix: 'a' }, { tier: 2, days: 30, prefix: 'a' }] }, /duplicate days/));
});

test('whole-bucket Filter uses empty Prefix', () => {
  const rules = buildLifecycleRules({
    tierClasses: { 0: 'STANDARD', 1: 'GLACIER_IR' },
    transitions: [{ tier: 1, days: 1 }],
  });
  assert.deepEqual(rules[0].Filter, { Prefix: '' });
  assert.deepEqual(rules[1].Filter, { Prefix: '' });
});

test('transition StorageClass allowlisted to the S3 waterfall', () => {
  for (const bad of ['X', 'STANDARD', '', 123]) {
    assert.throws(() => buildLifecycleRules({
      tierClasses: { 0: 'STANDARD', 1: bad }, transitions: [{ tier: 1, days: 1 }],
    }), /bad class/);
  }
  for (const good of ['STANDARD_IA', 'ONEZONE_IA', 'INTELLIGENT_TIERING', 'GLACIER', 'GLACIER_IR', 'DEEP_ARCHIVE']) {
    const rules = buildLifecycleRules({
      tierClasses: { 0: 'STANDARD', 1: good }, transitions: [{ tier: 1, days: 1 }],
    });
    assert.equal(rules[0].Transitions[0].StorageClass, good);
  }
});

test('same filter groups into one rule with sorted transitions', () => {
  const rules = buildLifecycleRules({
    tierClasses: { 0: 'STANDARD', 1: 'STANDARD_IA', 2: 'GLACIER_IR' },
    transitions: [{ tier: 2, days: 60 }, { tier: 1, days: 30 }],
  });
  assert.equal(rules.length, 2); // grouped rule + abort rule
  assert.deepEqual(rules[0].Transitions, [
    { Days: 30, StorageClass: 'STANDARD_IA' },
    { Days: 60, StorageClass: 'GLACIER_IR' },
  ]);
  assert.equal(rules[0].ID, 's3-optimizer-tier-1-2');
});

test('cross-filter ID collision throws', () => {
  assert.throws(() => buildLifecycleRules({
    tierClasses: { 0: 'STANDARD', 1: 'STANDARD_IA', 2: 'GLACIER_IR' },
    transitions: [
      { tier: 1, days: 30, prefix: 'x' },
      { tier: 2, days: 60, prefix: 'x' },
      { tier: 1, days: 30, prefix: '2-x' },
    ],
  }), /duplicate rule ID/);
});

test('duplicate tier per filter and warming transitions throw', () => {
  const tc = { 0: 'STANDARD', 1: 'STANDARD_IA', 2: 'GLACIER_IR' };
  assert.throws(() => buildLifecycleRules({
    tierClasses: tc, transitions: [{ tier: 1, days: 30 }, { tier: 1, days: 60 }],
  }), /duplicate tier/);
  assert.throws(() => buildLifecycleRules({
    tierClasses: tc, transitions: [{ tier: 2, days: 30 }, { tier: 1, days: 60 }],
  }), /warming/);
  assert.throws(() => buildLifecycleRules({
    tierClasses: tc, transitions: [{ tier: 1, days: 30 }, { tier: 1, days: 30, prefix: 'a' }, { tier: 1, days: 30 }],
  }), /duplicate transition/);
});

test('setLifecycle validates rule transitions and filters', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const bad = { ID: 'x', Status: 'Enabled', Filter: { Prefix: '' }, Transitions: [{ Days: 1, StorageClass: 'TYPO' }] };
  await assert.rejects(() => s3.setLifecycle([bad], { dryRun: false }), /bad transition class/);
  await assert.rejects(() => s3.setLifecycle([{ ID: 'x', Status: 'Enabled', Filter: {} }], { dryRun: false }), /bad rule filter/);
  await assert.rejects(() => s3.setLifecycle([{ ID: 'x', Status: 'Enabled', Filter: { Prefix: '' }, Transitions: [{ Days: 0, StorageClass: 'GLACIER_IR' }] }], { dryRun: false }), /bad transition days/);
  await assert.rejects(() => s3.setLifecycle([{ ID: 'x', Filter: { Prefix: '' } }], { dryRun: false }), /bad rule status/);
  await assert.rejects(() => s3.setLifecycle([{ ID: 'x', Status: 'Enabled', Filter: { Prefix: '' } }], { dryRun: false }), /no action/);
  await assert.rejects(() => s3.setLifecycle([{ ID: 'x', Status: 'Enabled', Filter: { Prefix: '' }, Transitions: [] }], { dryRun: false }), /no action/);
  await assert.rejects(() => s3.setLifecycle([{ ID: 'x', Status: 'Enabled', Filter: { Prefix: '' }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 0 } }], { dryRun: false }), /bad abort rule/);
});

test('transition validates from tier', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  await assert.rejects(() => s3.transition([{ key: 'a', bytes: 1, from: 'evil', to: 1 }], { dryRun: false }), /bad from tier/);
  await assert.rejects(() => s3.transition([{ key: 'a', bytes: 1, from: -5, to: 1 }], { dryRun: false }), /bad from tier/);
});

test('missing tier 0 defaults to STANDARD everywhere', async () => {
  const { normalizeTierClasses } = await import('../src/providers/s3.js');
  assert.deepEqual(normalizeTierClasses({ 1: 'GLACIER_IR' }), { 0: 'STANDARD', 1: 'GLACIER_IR' });
  const s3 = createS3Provider({ client: mockClient(), bucket: 'b', tierClasses: { 1: 'GLACIER_IR' } });
  assert.equal(s3.tierClasses[0], 'STANDARD');
  const out = await s3.transition([{ key: 'a', bytes: 1, from: 1, to: 0 }], { dryRun: true });
  assert.equal(out[0].storageClass, 'STANDARD');
});

test('putPrepared validates tags locally', async () => {
  const { putPrepared, prepareUpload } = await import('../src/upload.js');
  const lax = { put: async () => ({ applied: true }) };
  const body = Buffer.from('x');
  const p = prepareUpload({ key: 'a', bytes: body, fields: {}, config: {} });
  const many = {};
  for (let i = 0; i < 11; i++) many['k' + i] = 'v';
  await assert.rejects(() => putPrepared(lax, p, body, { tags: many }), /too many tags/);
});

test('abort opt-out and empty warning', () => {
  const off = buildLifecycleRules({
    tierClasses: { 0: 'STANDARD', 1: 'GLACIER_IR' },
    transitions: [{ tier: 1, days: 1 }],
    abortMultipartDays: false,
  });
  assert.equal(off.length, 1);
  assert.ok(off.every((r) => r.ID !== 's3-optimizer-abort-multipart'));
  const empty = buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: 'GLACIER_IR' } });
  assert.equal(empty.length, 1); // abort-only: applying replaces bucket config
  assert.throws(() => buildLifecycleRules({
    tierClasses: { 0: 'STANDARD' }, abortMultipartDays: 'x',
  }));
});

test('setLifecycle dryRun vs apply', async () => {
  const client = mockClient();
  const s3 = createS3Provider({ client, bucket: 'b' });
  const rules = buildLifecycleRules({ tierClasses: { 0: 'STANDARD', 1: 'GLACIER_IR' }, transitions: [{ tier: 1, days: 1 }] });
  const dry = await s3.setLifecycle(rules);
  assert.equal(dry.applied, false);
  assert.equal(client.lifecycle.length, 0);
  const live = await s3.setLifecycle(rules, { dryRun: false });
  assert.equal(live.applied, true);
  assert.deepEqual(client.lifecycle[0], { Bucket: 'b', LifecycleConfiguration: { Rules: rules } });
  await assert.rejects(() => s3.setLifecycle([], { dryRun: false }), /bad rules/);
  await assert.rejects(() => s3.setLifecycle([{ ID: '' }], { dryRun: false }), /bad rule/);
});
