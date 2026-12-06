import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createStaging, triageStaged, promoteStaged, STAGING_BACKENDS } from '../src/staging.js';
import { plan, analyze } from '../src/index.js';
import { checkPromotion } from '../src/fastlane.js';

test('staging backends are minio, seaweed, custom', () => {
  assert.ok(STAGING_BACKENDS.has('minio') && STAGING_BACKENDS.has('seaweed') && STAGING_BACKENDS.has('custom'));
});

test('triageStaged routes pooled files by tier decision', () => {
  const files = [
    { key: 'hot', bytes: 10, age: 1, staged: true },
    { key: 'cold', bytes: 20, age: 90, staged: true },
  ];
  assert.deepEqual(triageStaged(files), [
    { key: 'hot', bytes: 10, to: 0 },
    { key: 'cold', bytes: 20, to: 1 },
  ]);
  assert.deepEqual(triageStaged([]), []);
  // custom signals work — velocity decides, not age
  const v = { key: 'v', bytes: 5, views: 9999, staged: true };
  assert.deepEqual(
    triageStaged([v], { tiers: 2, tieringFunction: (f) => (f.views > 1000 ? 0 : 1) }),
    [{ key: 'v', bytes: 5, to: 0 }],
  );
  assert.throws(() => triageStaged('nope'), /bad files/);
  assert.throws(() => triageStaged([null]), /bad file entry/);
  assert.throws(() => triageStaged([{ key: 'a', bytes: 1 }]), /not staged/);
  assert.throws(() => triageStaged([{ key: 'a', bytes: 1, staged: true, currentTier: 0 }]), /has currentTier/);
  assert.throws(() => triageStaged([
    { key: 'a', bytes: 1, staged: true }, { key: 'a', bytes: 1, staged: true },
  ]), /duplicate file/);
});

test('minio backend maps to the minio-js client', async () => {
  const calls = [];
  const store = new Map([['old', { bytes: Buffer.from('data'), mtime: new Date(Date.now() - 90 * 86400000) }]]);
  const client = {
    putObject: async (b, k, body) => { calls.push(['put', b, k]); store.set(k, { bytes: Buffer.from(body), mtime: new Date() }); },
    getObject: async (b, k) => {
      calls.push(['get', b, k]);
      if (!store.has(k)) throw new Error('NoSuchKey');
      return Readable.from([store.get(k).bytes]);
    },
    removeObject: async (b, k) => { calls.push(['remove', b, k]); store.delete(k); },
    listObjectsV2: (b, prefix) => {
      calls.push(['list', b, prefix]);
      return Readable.from([...store.entries()].map(([name, v]) => ({ name, size: v.bytes.length, lastModified: v.mtime })));
    },
  };
  const staging = createStaging({ client, bucket: 'pool' });
  assert.equal(staging.backend, 'minio');
  await staging.put({ key: 'new', body: Buffer.from('hi') });
  assert.deepEqual(await staging.get('new'), Buffer.from('hi'));
  const entries = await staging.list();
  assert.equal(entries.length, 2);
  assert.ok(entries.find((e) => e.key === 'old' && e.age > 80));
  assert.deepEqual(await staging.remove(['new'], { dryRun: false }), [{ key: 'new', applied: true }]);
  assert.deepEqual(await staging.remove(['x']), [{ key: 'x', applied: false }]);
  assert.ok(!store.has('new'));
  await assert.rejects(() => staging.put({ key: '', body: Buffer.from('x') }), /bad key/);
  await assert.rejects(() => staging.get('missing'), /NoSuchKey/);
  assert.throws(() => createStaging({ backend: 'minio', client: {}, bucket: 'pool' }), /cannot stage/);
});

test('minio objects without lastModified read as age 0, not NaN', async () => {
  const client = {
    putObject: async () => {},
    getObject: async () => { throw new Error('empty'); },
    removeObject: async () => {},
    listObjectsV2: () => Readable.from([{ name: 'odd', size: 5 }]),
  };
  const staging = createStaging({ client, bucket: 'pool' });
  const listed = await staging.list();
  assert.deepEqual(listed, [{ key: 'odd', bytes: 5, age: 0, staged: true }]);
  // composes into triage instead of throwing bad age and blocking the drain
  assert.deepEqual(triageStaged(listed), [{ key: 'odd', bytes: 5, to: 0 }]);
});

test('corrupt backend listings throw instead of draining partially', async () => {
  const minioBad = (items) => createStaging({
    backend: 'minio',
    client: {
      putObject: async () => {},
      getObject: async () => { throw new Error('empty'); },
      removeObject: async () => {},
      listObjectsV2: () => Readable.from(items),
    },
    bucket: 'pool',
  });
  await assert.rejects(() => minioBad([{ size: 5 }]).list(), /bad staging listing/);
  await assert.rejects(() => minioBad([{ name: '', size: 5 }]).list(), /bad staging listing/);
  await assert.rejects(() => minioBad([[1]]).list(), /bad staging listing/);
  await assert.rejects(() => minioBad([{ name: 'a' }]).list(), /bad staging listing/);
  await assert.rejects(() => minioBad([{ name: 'a', size: -1 }]).list(), /bad staging listing/);
  // null cannot travel a real object stream, so the adapter never sees it;
  // the JSON-based seaweed path below covers null entries instead

  const seaweedBad = (entries) => createStaging({
    backend: 'seaweed',
    filerBase: 'http://filer:8888',
    fetchFn: async () => ({
      ok: true, status: 200,
      json: async () => ({ Entries: entries, ShouldDisplayLoadMore: false, LastFileName: '' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
  });
  await assert.rejects(() => seaweedBad([null]).list(), /bad staging listing/);
  await assert.rejects(() => seaweedBad([42]).list(), /bad staging listing/);
  await assert.rejects(() => seaweedBad([{ FullPath: 123 }]).list(), /bad staging listing/);
  // corrupt size is backend corruption, not a directory — throws instead of
  // vanishing into the dir skip and masquerading as a completed drain
  await assert.rejects(() => seaweedBad([{ FullPath: '/a', FileSize: 'huge' }]).list(), /bad staging listing/);
  await assert.rejects(() => seaweedBad([{ FullPath: '/a', chunks: [{ size: 'x' }] }]).list(), /bad staging listing/);
  await assert.rejects(() => seaweedBad([{ FullPath: '/a', chunks: [null] }]).list(), /bad staging listing/);
});

test('seaweed backend speaks the filer HTTP API', async () => {
  const calls = [];
  const files = new Map([['cold', { size: 20, mtime: '2026-09-01T00:00:00Z' }]]);
  const fetchFn = async (url, opts = {}) => {
    calls.push([opts.method ?? 'GET', url]);
    const u = new URL(url);
    if ((opts.method ?? 'GET') === 'PUT') {
      files.set(u.pathname.slice(1), { size: opts.body.length, mtime: new Date().toISOString() });
      return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    if (opts.method === 'DELETE') {
      if (!files.has(u.pathname.slice(1))) return { ok: false, status: 404 };
      files.delete(u.pathname.slice(1));
      return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    if (u.pathname === '/' && u.searchParams.get('limit')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          Entries: [...files.entries()].map(([name, f]) => ({
            FullPath: `/${name}`, Mtime: f.mtime, chunks: [{ size: f.size }],
          })),
          ShouldDisplayLoadMore: false, LastFileName: '',
        }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    const f = files.get(u.pathname.slice(1));
    if (!f) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new Uint8Array(f.size).buffer };
  };
  const staging = createStaging({ backend: 'seaweed', filerBase: 'http://filer:8888', fetchFn });
  assert.equal(staging.backend, 'seaweed');
  const listed = await staging.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].key, 'cold');
  assert.equal(listed[0].bytes, 20);
  assert.ok(listed[0].age > 30);
  assert.equal((await staging.get('cold')).length, 20);
  await staging.put({ key: 'hot', body: Buffer.from('hello') });
  assert.ok(calls.some(([m, u]) => m === 'PUT' && u === 'http://filer:8888/hot'));
  await staging.remove(['hot'], { dryRun: false });
  assert.ok(!files.has('hot'));
  await assert.rejects(() => staging.get('missing'), /failed: 404/);
  assert.throws(() => createStaging({ backend: 'seaweed' }), /bad filerBase/);
});

test('seaweed list() with a prefix skips entries outside it', async () => {
  const fetchFn = async () => ({
    ok: true, status: 200,
    json: async () => ({
      Entries: [
        { FullPath: '/pool/ok', Mtime: '2026-09-01T00:00:00Z', chunks: [{ size: 7 }] },
        { FullPath: '/other/bad', Mtime: '2026-09-01T00:00:00Z', chunks: [{ size: 7 }] },
        { FullPath: '/pool', Mtime: '2026-09-01T00:00:00Z' },
      ],
      ShouldDisplayLoadMore: false, LastFileName: '',
    }),
    arrayBuffer: async () => new ArrayBuffer(0),
  });
  const staging = createStaging({ backend: 'seaweed', filerBase: 'http://filer:8888', prefix: 'pool', fetchFn });
  const listed = await staging.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].key, 'ok');
  // keys are relative to the creation prefix: scope with the relative path
  assert.deepEqual((await staging.list('o')).map((e) => e.key), ['ok']);
  assert.deepEqual(await staging.list('pool/'), []);
});

test('custom backend accepts any adapter with the four functions', async () => {
  const mem = new Map();
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => { mem.set(k, b); return { key: k, bytes: b.length }; },
      get: async (k) => mem.get(k),
      remove: async (ks) => { ks.forEach((k) => mem.delete(k)); return ks.map((key) => ({ key, applied: true })); },
      list: async () => [...mem.entries()].map(([key, b]) => ({ key, bytes: b.length, age: 0 })),
    },
  });
  await staging.put({ key: 'a', body: Buffer.from('x') });
  assert.equal((await staging.list()).length, 1);
  assert.throws(() => createStaging({ backend: 'custom', adapter: { put() {} } }), /cannot get/);
  assert.throws(() => createStaging({ backend: 'nope' }), /bad staging backend/);
});

test('pool list() feeds triageStaged() with no mapping step', async () => {
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async () => Buffer.from('x'),
      remove: async (ks) => ks.map((key) => ({ key, applied: true })),
      list: async () => [
        { key: 'hot', bytes: 10, age: 1 },
        { key: 'cold', bytes: 20, age: 90 },
      ],
    },
  });
  // the exact sequence the README shows for the cron pass
  assert.deepEqual(triageStaged(await staging.list()), [
    { key: 'hot', bytes: 10, to: 0 },
    { key: 'cold', bytes: 20, to: 1 },
  ]);
});

test('triageStaged honors the same minBytes floor', () => {
  const cold = { key: 'c', bytes: 100, age: 90, staged: true };
  assert.deepEqual(triageStaged([cold]), [{ key: 'c', bytes: 100, to: 1 }]);
  // under the floor: uploads to Standard instead of paying cold minimums
  // on bytes that never pay back (the pool has no "stay")
  assert.deepEqual(triageStaged([cold], { minBytes: 1000 }), [{ key: 'c', bytes: 100, to: 0 }]);
  assert.deepEqual(triageStaged([{ ...cold, bytes: 1000 }], { minBytes: 1000 }), [{ key: 'c', bytes: 1000, to: 1 }]);
  assert.throws(() => triageStaged([cold], { minBytes: -1 }), /bad minBytes/);
});

test('plan() and checkPromotion() reject pool files loudly', () => {
  const staged = { key: 'a', bytes: 2, age: 90, staged: true };
  assert.throws(() => plan([staged]), /use triageStaged/);
  assert.throws(() => checkPromotion(staged), /use triageStaged/);
  assert.throws(() => analyze([staged]), /bucket stats/);
  // unstaged residents still flow as before
  assert.deepEqual(plan([{ key: 'a', bytes: 2, age: 90 }]), [
    { key: 'a', bytes: 2, from: 0, to: 1 },
  ]);
});

test('staging.list() throws on malformed keys instead of skipping them', async () => {
  const bad = (entries) => createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async () => Buffer.from('x'),
      remove: async (ks) => ks.map((key) => ({ key, applied: true })),
      list: async () => entries,
    },
  });
  await assert.rejects(() => bad([{ bytes: 5, age: 0 }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 123, bytes: 5 }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([null]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 'a', bytes: 'huge' }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 'a', bytes: -1 }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 'a', bytes: 5, age: 'huge' }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 'a', bytes: 5, age: NaN }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 'a', bytes: 5, age: -1 }]).list(), /bad staging listing/);
  // null age reads as 0 downstream, so list() lets it through and triage
  // still composes
  assert.deepEqual(triageStaged(await bad([{ key: 'a', bytes: 5, age: null }]).list()), [
    { key: 'a', bytes: 5, to: 0 },
  ]);
  // pool entries must not carry a cloud tier — fail at listing, not triage
  await assert.rejects(() => bad([{ key: 'a', bytes: 5, age: 0, currentTier: 0 }]).list(), /bad staging listing/);
  // ...nor a conflicting staged flag — only an absent stamp gets filled in
  await assert.rejects(() => bad([{ key: 'a', bytes: 5, age: 0, staged: false }]).list(), /bad staging listing/);
  await assert.rejects(() => bad([{ key: 'a', bytes: 5, age: 0, staged: 'yes' }]).list(), /bad staging listing/);
});

test('direct remove() validates the receipt like promoteStaged() does', async () => {
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async () => Buffer.from('x'),
      remove: async (ks) => ks.map(() => ({ key: 'WRONG', applied: true })),
      list: async () => [],
    },
  });
  await assert.rejects(() => staging.remove(['a'], { dryRun: false }), /bad staging remove result/);
  const honest = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async () => Buffer.from('x'),
      remove: async (ks) => ks.map((key) => ({ key, applied: false })),
      list: async () => [],
    },
  });
  // honest applied:false passes through with the right key (caller decides)
  assert.deepEqual(await honest.remove(['a'], { dryRun: false }), [{ key: 'a', applied: false }]);
});

test('seaweed list() throws instead of truncating past 1000 pages', async () => {
  let n = 0;
  const staging = createStaging({
    backend: 'seaweed',
    filerBase: 'http://filer:8888',
    fetchFn: async () => {
      n += 1;
      return {
        ok: true, status: 200,
        json: async () => ({
          Entries: [{ FullPath: `/f${n}`, Mtime: '2026-09-01T00:00:00Z', chunks: [{ size: 1 }] }],
          ShouldDisplayLoadMore: true, LastFileName: `f${n}`,
        }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    },
  });
  await assert.rejects(() => staging.list(), /too large/);
});

test('scoped list() skips out-of-scope corruption instead of failing on it', async () => {
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async () => Buffer.from('x'),
      remove: async (ks) => ks.map((key) => ({ key, applied: true })),
      // ignores the prefix arg, like a naive adapter would
      list: async () => [
        { key: 'hot/ok', bytes: 1, age: 0 },
        { key: 'cold/bad', bytes: 'huge', age: 0 },
      ],
    },
  });
  // scoped drain sees only its scope, matching minio server-side filtering
  assert.deepEqual(await staging.list('hot/'), [
    { key: 'hot/ok', bytes: 1, age: 0, staged: true },
  ]);
  // full inventory still fails loudly on the same corruption
  await assert.rejects(() => staging.list(), /bad staging listing/);
});

test('a failed drain resumes from a fresh list(), not the stale array', async () => {
  const staged = new Map([
    ['a', Buffer.from('a')],
    ['b', Buffer.from('b')],
  ]);
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async (k) => {
        if (!staged.has(k)) throw new Error(`NoSuchKey ${k}`);
        return staged.get(k);
      },
      remove: async (ks) => { ks.forEach((k) => staged.delete(k)); return ks.map((key) => ({ key, applied: true })); },
      list: async () => [...staged.keys()].map((key) => ({ key, bytes: 1, age: 1 })),
    },
  });
  const flaky = { put: async ({ key }) => { if (key === 'b') throw new Error('boom-b'); } };
  const files = [
    { key: 'a', bytes: 1, age: 1, staged: true },
    { key: 'b', bytes: 1, age: 1, staged: true },
  ];
  await assert.rejects(() => promoteStaged(staging, flaky, files, {}, { dryRun: false }), /boom-b/);
  assert.deepEqual([...staged.keys()], ['b']); // 'a' drained, 'b' kept
  await assert.rejects(() => promoteStaged(staging, flaky, files, {}, { dryRun: false }), /NoSuchKey a/);
  const good = { put: async () => {} };
  assert.deepEqual(await promoteStaged(staging, good, await staging.list(), {}, { dryRun: false }), [
    { key: 'b', bytes: 1, to: 0, storageClass: 'STANDARD', applied: true },
  ]);
  assert.equal(staged.size, 0);
});

test('promoteStaged reports fetched body bytes, not stale input bytes', async () => {
  const staged = new Map([['big-claim', Buffer.from('tiny')]]);
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async (k) => staged.get(k),
      remove: async (ks) => { ks.forEach((k) => staged.delete(k)); return ks.map((key) => ({ key, applied: true })); },
      list: async () => [],
    },
  });
  const cloud = { put: async () => {} };
  // input claims 999 bytes, pool holds 4: the drain uploads 4 and says 4,
  // so downstream accounting (report()) never sees the stale number
  assert.deepEqual(
    await promoteStaged(
      staging, cloud,
      [{ key: 'big-claim', bytes: 999, age: 1, staged: true }], {}, { dryRun: false },
    ),
    [{ key: 'big-claim', bytes: 4, to: 0, storageClass: 'STANDARD', applied: true }],
  );
  // dry-run echoes the validated input bytes without reading the pool —
  // documented as accounting-unsafe, locked here so the divergence is visible
  assert.deepEqual(
    await promoteStaged(staging, cloud, [{ key: 'big-claim', bytes: 999, age: 1, staged: true }]),
    [{ key: 'big-claim', bytes: 999, to: 0, storageClass: 'STANDARD', applied: false }],
  );
});

test('promoteStaged throws when the pool delete reports failure', async () => {
  const staged = new Map([['a', Buffer.from('a')]]);
  const puts = [];
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async (k) => staged.get(k),
      remove: async (ks) => ks.map((key) => ({ key, applied: false })),
      list: async () => [],
    },
  });
  const cloud = { put: async ({ key }) => { puts.push(key); } };
  await assert.rejects(
    () => promoteStaged(staging, cloud, [{ key: 'a', bytes: 1, age: 1, staged: true }], {}, { dryRun: false }),
    /pool delete failed for a/,
  );
  assert.ok(staged.has('a')); // pool copy kept — retry after re-list()
  assert.deepEqual(puts, ['a']); // cloud copy exists — retry re-uploads idempotently
  const malformed = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async (k) => staged.get(k),
      remove: async () => ({}),
      list: async () => [],
    },
  });
  await assert.rejects(
    () => promoteStaged(malformed, cloud, [{ key: 'a', bytes: 1, age: 1, staged: true }], {}, { dryRun: false }),
    /bad staging remove result/,
  );
});

test('promoteStaged checks the cloud put result and the remove key', async () => {
  const setup = (cloudPut, remove) => {
    const pool = new Map([['a', Buffer.from('hello')]]);
    const staging = createStaging({
      backend: 'custom',
      adapter: {
        put: async (k, b) => ({ key: k, bytes: b.length }),
        get: async (k) => pool.get(k),
        remove,
        list: async () => [],
      },
    });
    return { pool, staging, cloud: { put: cloudPut } };
  };
  const file = [{ key: 'a', bytes: 5, age: 0, staged: true }];
  // explicit applied:false from the cloud: no pool delete, no applied:true
  let s = setup(async () => ({ key: 'a', applied: false }), async (ks) => ks.map((key) => ({ key, applied: true })));
  await assert.rejects(
    () => promoteStaged(s.staging, s.cloud, file, {}, { dryRun: false }),
    /cloud put failed for a/,
  );
  assert.ok(s.pool.has('a'));
  // clouds without an applied field (raw SDK metadata) still count when
  // they don't throw
  s = setup(async () => ({ $metadata: {} }), async (ks) => { ks.forEach((k) => s.pool.delete(k)); return ks.map((key) => ({ key, applied: true })); });
  assert.deepEqual(
    await promoteStaged(s.staging, s.cloud, file, {}, { dryRun: false }),
    [{ key: 'a', bytes: 5, to: 0, storageClass: 'STANDARD', applied: true }],
  );
  // right shape, wrong key: the pool still holds the file, so fail loudly
  s = setup(async () => {}, async (ks) => ks.map(() => ({ key: 'WRONG', applied: true })));
  await assert.rejects(
    () => promoteStaged(s.staging, s.cloud, file, {}, { dryRun: false }),
    /bad staging remove result/,
  );
  assert.ok(s.pool.has('a'));
});

test('promoteStaged takes explicit tierClasses for 3+ tiers', async () => {
  const staged = new Map([['mid', Buffer.from('mid')]]);
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async (k) => staged.get(k),
      remove: async (ks) => { ks.forEach((k) => staged.delete(k)); return ks.map((key) => ({ key, applied: true })); },
      list: async () => [],
    },
  });
  const puts = [];
  const cloud = { put: async ({ key, storageClass }) => { puts.push({ key, storageClass }); } };
  const config = { tiers: 3, tieringFunction: () => 2 };
  const tierClasses = { 0: 'STANDARD', 1: 'STANDARD_IA', 2: 'GLACIER_IR' };
  assert.deepEqual(
    await promoteStaged(staging, cloud, [{ key: 'mid', bytes: 3, age: 1, staged: true }], config, { dryRun: false, tierClasses }),
    [{ key: 'mid', bytes: 3, to: 2, storageClass: 'GLACIER_IR', applied: true }],
  );
  assert.deepEqual(puts, [{ key: 'mid', storageClass: 'GLACIER_IR' }]);
  // the S3-provider position (inside config, next to tiers) works too
  staged.set('mid', Buffer.from('mid'));
  assert.deepEqual(
    await promoteStaged(staging, cloud,
      [{ key: 'mid', bytes: 3, age: 1, staged: true }],
      { tiers: 3, tieringFunction: () => 2, tierClasses },
      { dryRun: false }),
    [{ key: 'mid', bytes: 3, to: 2, storageClass: 'GLACIER_IR', applied: true }],
  );
});

test('the documented fill path composes: put → list → remove(mapped keys)', async () => {
  const mem = new Map();
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => { mem.set(k, Buffer.from(b)); return { key: k, bytes: b.length }; },
      get: async (k) => mem.get(k),
      remove: async (ks) => { ks.forEach((k) => mem.delete(k)); return ks.map((key) => ({ key, applied: true })); },
      list: async () => [...mem.entries()].map(([key, b]) => ({ key, bytes: b.length, age: 0 })),
    },
  });
  // object form only — positional and count-shaped calls fail loudly
  await assert.rejects(() => staging.put('a', Buffer.from('x')), /bad key|body/);
  await assert.rejects(() => staging.put({ key: 'a', bytes: 5 }), /bad body/);
  await staging.put({ key: 'a', body: Buffer.from('x') });
  // list() objects go to remove() only via key mapping
  await assert.rejects(async () => staging.remove(await staging.list(), { dryRun: false }), /bad key/);
  assert.deepEqual(
    await staging.remove((await staging.list()).map((e) => e.key), { dryRun: false }),
    [{ key: 'a', applied: true }],
  );
  assert.equal(mem.size, 0);
});

test('promoteStaged needs an S3-style cloud — Azure has no upload path', async () => {
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async () => Buffer.from('x'),
      remove: async (ks) => ks.map((key) => ({ key, applied: true })),
      list: async () => [{ key: 'a', bytes: 1, age: 1 }],
    },
  });
  const azureLike = { container: 'c', tierClasses: { 0: 'Hot' } };
  const files = await staging.list();
  await assert.rejects(() => promoteStaged(staging, azureLike, files), /cloud cannot put/);
  await assert.rejects(
    () => promoteStaged(staging, azureLike, files, {}, { dryRun: false }),
    /cloud cannot put/,
  );
});

test('creation prefix is seaweed-only — minio/custom scope via list(prefix)', () => {
  const client = {
    putObject: async () => {},
    getObject: async () => { throw new Error('empty'); },
    removeObject: async () => {},
    listObjectsV2: () => Readable.from([]),
  };
  assert.throws(
    () => createStaging({ backend: 'minio', client, bucket: 'pool', prefix: 'my-scope' }),
    /no creation prefix/,
  );
  assert.throws(
    () => createStaging({ backend: 'custom', prefix: 'scope', adapter: { put() {}, get() {}, remove() {}, list() {} } }),
    /no creation prefix/,
  );
  // minio/custom without prefix still construct fine
  assert.equal(createStaging({ backend: 'minio', client, bucket: 'pool' }).backend, 'minio');
});

test('pool triage with a non-age signal routes signal-less files hot', () => {
  // documents the engine rule, not a bug: missing signals read as 0
  // (newborn → hot). A lastRead-configured drain over age-only pool
  // inventory sends even 90-day-old files to STANDARD — drain pools with
  // the age check unless the adapter emits your signal.
  assert.deepEqual(
    triageStaged([{ key: 'old', bytes: 5, age: 90, staged: true }], { defaultFunction: 'lastRead' }),
    [{ key: 'old', bytes: 5, to: 0 }],
  );
});

test('staging.list(prefix) filters identically on every backend', async () => {
  const mem = new Map([['hot/a', 1], ['cold/b', 2]]);
  const custom = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => ({ key: k, bytes: b.length }),
      get: async (k) => Buffer.from('x'),
      remove: async (ks) => ks.map((key) => ({ key, applied: true })),
      list: async () => [...mem.keys()].map((key) => ({ key, bytes: mem.get(key), age: 0 })),
    },
  });
  assert.deepEqual((await custom.list('hot/')).map((e) => e.key), ['hot/a']);
  assert.equal((await custom.list()).length, 2);
  await assert.rejects(() => custom.list(42), /bad staging prefix/);

  const seen = [];
  const minio = createStaging({
    backend: 'minio',
    client: {
      putObject: async () => {},
      getObject: async () => { throw new Error('empty'); },
      removeObject: async () => {},
      listObjectsV2: (b, prefix) => {
        seen.push(prefix);
        return Readable.from([{ name: 'hot/a', size: 1 }, { name: 'cold/b', size: 2 }]);
      },
    },
    bucket: 'pool',
  });
  assert.deepEqual((await minio.list('hot/')).map((e) => e.key), ['hot/a']);
  assert.deepEqual(seen, ['hot/']); // forwarded server-side too
});

test('promoteStaged drains the pool put-then-delete', async () => {
  const staged = new Map([
    ['hot', Buffer.from('H'.repeat(10))],
    ['cold', Buffer.from('C'.repeat(20))],
  ]);
  const staging = createStaging({
    backend: 'custom',
    adapter: {
      put: async (k, b) => { staged.set(k, Buffer.from(b)); return { key: k, bytes: b.length }; },
      get: async (k) => staged.get(k),
      remove: async (ks) => { ks.forEach((k) => staged.delete(k)); return ks.map((key) => ({ key, applied: true })); },
      list: async () => [],
    },
  });
  const puts = [];
  const cloud = { put: async ({ key, body, storageClass }) => { puts.push({ key, storageClass, n: body.length }); } };
  const files = [
    { key: 'hot', bytes: 10, age: 1, staged: true },
    { key: 'cold', bytes: 20, age: 90, staged: true },
  ];
  // dry run touches nothing
  assert.deepEqual(await promoteStaged(staging, cloud, files), [
    { key: 'hot', bytes: 10, to: 0, storageClass: 'STANDARD', applied: false },
    { key: 'cold', bytes: 20, to: 1, storageClass: 'GLACIER_IR', applied: false },
  ]);
  assert.equal(puts.length, 0);
  assert.equal(staged.size, 2);
  const live = await promoteStaged(staging, cloud, files, {}, { dryRun: false });
  assert.deepEqual(live, [
    { key: 'hot', bytes: 10, to: 0, storageClass: 'STANDARD', applied: true },
    { key: 'cold', bytes: 20, to: 1, storageClass: 'GLACIER_IR', applied: true },
  ]);
  assert.deepEqual(puts, [
    { key: 'hot', storageClass: 'STANDARD', n: 10 },
    { key: 'cold', storageClass: 'GLACIER_IR', n: 20 },
  ]);
  assert.equal(staged.size, 0); // pool copies deleted only after successful puts
  // a failed put keeps the staged copy — no data loss
  staged.set('hot', Buffer.from('H'.repeat(10)));
  const badCloud = { put: async () => { throw new Error('boom'); } };
  await assert.rejects(
    () => promoteStaged(staging, badCloud, [{ key: 'hot', bytes: 10, age: 1, staged: true }], {}, { dryRun: false }),
    /boom/,
  );
  assert.ok(staged.has('hot'));
  // promoteStaged takes staged files, not triage intents — it re-triages
  // internally, so passing triageStaged() output throws instead of
  // double-deciding or misreading intent fields as file metadata
  await assert.rejects(
    () => promoteStaged(staging, cloud, [{ key: 'hot', bytes: 10, to: 0 }], {}, { dryRun: false }),
    /not staged/,
  );
  await assert.rejects(() => promoteStaged({}, cloud, files, {}, { dryRun: false }), /bad staging handle/);
  await assert.rejects(() => promoteStaged(staging, {}, files, {}, { dryRun: false }), /cannot put/);
  // pool drained above, so re-stage cold: tier 2 has no class in the default map.
  // The class check runs before any I/O, so nothing is uploaded half-way.
  staged.set('cold', Buffer.from('C'.repeat(20)));
  const putsBefore = puts.length;
  await assert.rejects(
    () => promoteStaged(staging, cloud, files, { tiers: 3, tieringFunction: () => 2 }, { dryRun: false }),
    /no class for tier/,
  );
  assert.equal(puts.length, putsBefore);
});
