import { pickTier, validBytes, validKey } from './index.js';
import { normalizeTierClasses } from './providers/s3.js';

// Staging pool — the optional 5th input. Uploads land in cheap local storage
// (MinIO, SeaweedFS, or a custom backend) and a cron pass drains them to the
// cloud: hot files go straight to Standard, cold files skip Standard and go
// directly to their cold tier (one write instead of write-then-transition).
// Pool files are NOT S3 objects in our model — plan()/transition() assume a
// bucket-resident object to copy, so staged files go through triageStaged()
// (upload intents) and never through plan(): plan() and checkPromotion()
// both reject staged:true loudly, and pool list() output carries the stamp
// so it feeds triageStaged() with no mapping step.
//
// Backend selection mirrors tiers (default minio, preset seaweed, custom):
//   createStaging({ client, bucket })                          -> minio (default)
//   createStaging({ backend: 'seaweed', filerBase, prefix })    -> seaweed filer
//   createStaging({ backend: 'custom', adapter: { put, get, remove, list } })
// Clients are injected so tests run offline. A real MinIO client is wrapped:
//   { client: new Minio.Client({ endPoint, accessKey, secretKey }), bucket }.
// SeaweedFS uses its filer HTTP API (PUT/GET/DELETE /path, JSON listing with
// lastFileName pagination) via global fetch, or an injected fetchFn.
export const STAGING_BACKENDS = new Set(['minio', 'seaweed', 'custom']);

function validClient(client, backend) {
  if (!client || typeof client !== 'object' || Array.isArray(client))
    throw new Error(`bad staging client for ${backend}`);
  return client;
}

async function streamToBytes(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c)));
}

function collectStream(stream) {
  return new Promise((resolve, reject) => {
    const items = [];
    stream.on('data', (d) => items.push(d));
    stream.on('end', () => resolve(items));
    stream.on('error', reject);
  });
}

function minioAdapter(client, bucket) {
  if (typeof bucket !== 'string' || !bucket) throw new Error('bad staging bucket');
  if (typeof client.putObject !== 'function'
    || typeof client.getObject !== 'function'
    || typeof client.removeObject !== 'function'
    || typeof client.listObjectsV2 !== 'function')
    throw new Error('minio client cannot stage');
  return {
    async put(key, body) {
      await client.putObject(bucket, key, body);
      return { key, bytes: body.length };
    },
    async get(key) {
      return streamToBytes(await client.getObject(bucket, key));
    },
    // Per-key deletes (minio-js has no atomic batch remove) — non-atomic.
    async remove(keys) {
      for (const key of keys) await client.removeObject(bucket, key);
      return keys.map((key) => ({ key, applied: true }));
    },
    async list(prefix = '') {
      const items = await collectStream(client.listObjectsV2(bucket, prefix, true));
      if (!Array.isArray(items)) throw new Error('bad staging listing');
      // Corrupt entries throw like the outer wrapper does for custom
      // adapters — a silent skip would masquerade as a completed drain.
      return items.map((o) => {
        if (o == null || typeof o !== 'object' || Array.isArray(o)) throw new Error('bad staging listing');
        if (typeof o.name !== 'string' || !o.name) throw new Error('bad staging listing');
        // A missing/corrupt size is backend corruption, not a 0-byte file:
        // defaulting to 0 would mask a partial listing as an empty object.
        if (!Number.isInteger(o.size) || o.size < 0) throw new Error('bad staging listing');
        // lastModified can be missing on odd objects — read as age 0
        // (newborn) instead of emitting NaN, which would throw in
        // triageStaged and block the whole cron drain.
        const t = new Date(o.lastModified).getTime();
        return {
          key: o.name,
          bytes: o.size,
          age: Number.isNaN(t) ? 0 : Math.max(0, (Date.now() - t) / 86400000),
        };
      });
    },
  };
}

function seaweedAdapter(filerBase, { prefix = '', fetchFn = null } = {}) {
  if (typeof filerBase !== 'string' || !/^https?:\/\//.test(filerBase))
    throw new Error('bad filerBase');
  if (typeof prefix !== 'string') throw new Error('bad staging prefix');
  const fetchImpl = fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('no fetch for seaweed staging');
  const base = filerBase.replace(/\/+$/, '');
  const dir = prefix.replace(/^\/+|\/+$/g, '');
  const url = (key) => `${base}/${dir ? `${dir}/` : ''}${key.split('/').map(encodeURIComponent).join('/')}`;
  const fail = async (res, what) => {
    throw new Error(`seaweed ${what} failed: ${res.status}`);
  };
  return {
    async put(key, body) {
      const res = await fetchImpl(url(key), { method: 'PUT', body });
      if (!res.ok) await fail(res, 'put');
      return { key, bytes: body.length };
    },
    async get(key) {
      const res = await fetchImpl(url(key));
      if (!res.ok) await fail(res, 'get');
      return Buffer.from(await res.arrayBuffer());
    },
    // One DELETE per key — non-atomic like the minio path.
    async remove(keys) {
      for (const key of keys) {
        const res = await fetchImpl(url(key), { method: 'DELETE' });
        if (!res.ok) await fail(res, 'remove');
      }
      return keys.map((key) => ({ key, applied: true }));
    },
    async list() {
      // Filer JSON listing paginates via lastFileName; entries with chunks
      // are files (chunkless entries are directories and skipped).
      const out = [];
      let lastFileName = '';
      // Page cap is a runaway guard, not a result limit: if the filer still
      // claims more after 1000 pages (1M entries), throw instead of
      // returning a prefix that looks like a complete inventory.
      for (let page = 0; ; page++) {
        const q = `?limit=1000${lastFileName ? `&lastFileName=${encodeURIComponent(lastFileName)}` : ''}`;
        const res = await fetchImpl(`${base}/${dir ? `${dir}/` : ''}${q}`, {
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) await fail(res, 'list');
        const data = await res.json();
        const entries = data?.Entries;
        if (!Array.isArray(entries)) throw new Error('bad seaweed listing');
        for (const e of entries) {
          // Structurally corrupt entries throw (same as the outer wrapper
          // for custom adapters). Directories — valid paths with no file
          // payload — are the only legitimate skips below.
          if (e == null || typeof e !== 'object' || Array.isArray(e)
            || typeof e.FullPath !== 'string' || !e.FullPath)
            throw new Error('bad staging listing');
          const full = e.FullPath.replace(/^\/+/, '');
          // Skip entries outside the prefix dir — without this, slicing a
          // foreign path produces a garbage key that promoteStaged() would
          // then upload to the cloud.
          if (dir && full !== dir && !full.startsWith(`${dir}/`)) continue;
          const rel = dir ? full.slice(dir.length + 1) : full;
          if (!rel) continue;
          // A present-but-corrupt FileSize is backend corruption, not a
          // directory — throw like everywhere else instead of vanishing
          // into the dir skip and masquerading as a completed drain.
          if (e.FileSize !== undefined
            && (typeof e.FileSize !== 'number' || !Number.isInteger(e.FileSize) || e.FileSize < 0))
            throw new Error('bad staging listing');
          const bytes = typeof e.FileSize === 'number' ? e.FileSize
            : Array.isArray(e.chunks) ? e.chunks.reduce((s, c) => {
              if (c == null || typeof c !== 'object' || !Number.isInteger(c.size) || c.size < 0)
                throw new Error('bad staging listing');
              return s + c.size;
            }, 0)
            : null;
          if (bytes == null) continue; // directory entry
          const mtime = Date.parse(e.Mtime);
          out.push({
            key: rel,
            bytes,
            age: Number.isNaN(mtime) ? 0 : Math.max(0, (Date.now() - mtime) / 86400000),
          });
        }
        if (!data.ShouldDisplayLoadMore || !data.LastFileName || data.LastFileName === lastFileName) break;
        if (page >= 999) throw new Error('seaweed listing too large (1000 pages)');
        lastFileName = data.LastFileName;
      }
      return out;
    },
  };
}

export function createStaging({ backend = 'minio', client, bucket, filerBase, prefix, fetchFn, adapter } = {}) {
  if (!STAGING_BACKENDS.has(backend)) throw new Error(`bad staging backend ${backend}`);
  let inner;
  if (backend === 'custom') {
    if (!adapter || typeof adapter !== 'object') throw new Error('custom staging needs adapter');
    if (prefix !== undefined) throw new Error('custom staging has no creation prefix — scope via list(prefix)');
    for (const fn of ['put', 'get', 'remove', 'list']) {
      if (typeof adapter[fn] !== 'function') throw new Error(`custom staging adapter cannot ${fn}`);
    }
    inner = adapter;
  } else if (backend === 'minio') {
    if (prefix !== undefined) throw new Error('minio staging has no creation prefix — scope via list(prefix)');
    inner = minioAdapter(validClient(client, backend), bucket);
  } else {
    inner = seaweedAdapter(filerBase, { prefix, fetchFn });
  }
  return {
    backend,
    async put({ key, body } = {}) {
      validKey(key);
      if (!(body instanceof Uint8Array)) throw new Error('bad body');
      return inner.put(key, body);
    },
    async get(key) {
      validKey(key);
      return inner.get(key);
    },
    // Only an explicit dryRun:false deletes. Minio/seaweed deletes run
    // per-key and are non-atomic; custom adapters follow their own path.
    async remove(keys, { dryRun = true } = {}) {
      if (!Array.isArray(keys)) throw new Error('bad keys');
      const seen = new Set();
      for (const k of keys) {
        validKey(k);
        if (seen.has(k)) throw new Error(`duplicate key ${k}`);
        seen.add(k);
      }
      if (keys.length < 1) return [];
      if (dryRun !== false) return keys.map((key) => ({ key, applied: false }));
      // Validate the receipt like promoteStaged() does: the adapter must
      // report every requested key with a boolean applied — a wrong-key or
      // misshapen success would masquerade as a completed delete. An honest
      // applied:false passes through (caller decides, as with S3 remove).
      const res = await inner.remove(keys);
      if (!Array.isArray(res) || res.length !== keys.length) throw new Error('bad staging remove result');
      const wanted = new Set(keys);
      const got = new Set();
      for (const r of res) {
        if (r == null || typeof r !== 'object' || Array.isArray(r)
          || typeof r.key !== 'string' || !wanted.has(r.key) || typeof r.applied !== 'boolean')
          throw new Error('bad staging remove result');
        got.add(r.key);
      }
      if (got.size !== keys.length) throw new Error('bad staging remove result');
      return res;
    },
    async list(prefix = '') {
      // Key-prefix filter, applied here so all backends behave identically:
      // minio also pushes it to listObjectsV2 server-side, seaweed and
      // custom adapters filter through this same line.
      if (typeof prefix !== 'string') throw new Error('bad staging prefix');
      const entries = await inner.list(prefix);
      if (!Array.isArray(entries)) throw new Error('bad staging listing');
      // Pool inventory IS staged — stamp it so list() feeds triageStaged()
      // directly with no mapping step for operators to forget.
      const out = [];
      for (const e of entries) {
        if (e == null || typeof e !== 'object' || Array.isArray(e))
          throw new Error('bad staging listing');
        if (typeof e.key !== 'string' || !e.key) throw new Error('bad staging listing');
        // Scope first, validate second: out-of-scope keys are skipped
        // before their bytes/age are inspected, so a scoped drain matches
        // minio's server-side filtering instead of failing on corruption
        // it was never asked about. Full inventory (prefix '') validates
        // everything.
        if (!e.key.startsWith(prefix)) continue;
        // Malformed sizes/ages throw (fail loudly, like the rest of the
        // validation) so corruption fails at list() time instead of
        // surfacing a step later in triageStaged(). Age mirrors triage's
        // own rule (missing/null reads as 0, otherwise finite and >= 0).
        if (!Number.isInteger(e.bytes) || e.bytes < 0) throw new Error('bad staging listing');
        const listAge = e.age ?? 0;
        if (typeof listAge !== 'number' || !Number.isFinite(listAge) || listAge < 0)
          throw new Error('bad staging listing');
        // A staged file must not carry a cloud tier: pool inventory with
        // currentTier is a confused adapter echoing bucket rows, and
        // triageStaged() would reject it a step later — fail here instead.
        if (e.currentTier !== undefined) throw new Error('bad staging listing');
        // Same for a conflicting staged flag: only an absent stamp gets
        // filled in. An adapter explicitly saying staged:false (or a
        // non-boolean) is contradicting itself — overwriting it would
        // bypass triageStaged()'s strict check and mask the adapter bug.
        if (e.staged !== undefined && e.staged !== true) throw new Error('bad staging listing');
        out.push({ ...e, staged: true });
      }
      return out;
    },
  };
}

// triageStaged(): pure — which cloud tier each pooled file deserves.
// Input is pool inventory: staged files carry `staged: true` and NO
// currentTier (missing currentTier on a resident file means tier 0 —
// confusing the two would re-upload bucket objects, so non-staged files
// and staged files WITH a currentTier both throw).
// Output is upload intents [{ key, bytes, to }] for cloud put(), reusing
// the same pickTier() decision as everything else — cold files land
// directly in their cold tier without ever touching Standard.
// minBytes (same floor as plan(), different fallback — see below): files
// under the floor triage to tier 0 instead of cold. plan() pins to `from`
// (stay, then filtered as no-move); the pool has no "stay", so triage
// collapses to 0 — with 3+ tiers a tier-2-bound tiny file lands on
// Standard, skipping every middle tier. That is intentional (a pooled file
// must upload somewhere, and Standard has no minimums), but it is not
// "stay": do not expect nearest-cold behavior from the pool floor.
// Signal caveat: built-in pool listings carry age only (minio lastModified
// and seaweed Mtime both map to it). Missing signals read as 0 (newborn →
// hot), so draining with defaultFunction lastRead/lastEdited — or a custom
// function on views/likes — routes every file to the fast tier unless the
// adapter's list() emits those fields. Drain pools with the age check
// unless you know the inventory carries your signal.
export function triageStaged(files, config = {}) {
  if (!Array.isArray(files)) throw new Error('bad files');
  const minBytes = config.minBytes ?? 0;
  if (!Number.isInteger(minBytes) || minBytes < 0) throw new Error('bad minBytes');
  const seen = new Set();
  return files.map((f) => {
    if (f == null || typeof f !== 'object' || Array.isArray(f)) throw new Error('bad file entry');
    validKey(f.key);
    if (seen.has(f.key)) throw new Error(`duplicate file for ${f.key}`);
    seen.add(f.key);
    if (f.staged !== true) throw new Error(`not staged: ${f.key}`);
    if (f.currentTier !== undefined) throw new Error(`staged file has currentTier: ${f.key}`);
    const size = validBytes(f.key, f.bytes);
    let to = pickTier(f, config);
    if (to > 0 && size < minBytes) to = 0;
    return { key: f.key, bytes: size, to };
  });
}

// promoteStaged(): drains pooled files to the cloud. Takes STAGED FILES
// (pool inventory — pass staging.list() output here, NOT triageStaged()
// output) and re-triages internally, so there is exactly one decision point.
// For each intent it reads the bytes from staging, puts them to the cloud
// under the intent's tier class, and deletes the staged copy ONLY after the
// put succeeds — that order is the whole point: put-then-delete can orphan
// a cloud copy on crash, but delete-then-put would lose data.
// Non-atomic across files like transition(): applies in order and throws
// mid-way, losing the successful prefix — a retry with the SAME array then
// fails on the already-drained keys, so re-list() before retrying and drain
// the fresh inventory instead of reusing a stale one.
// tierClasses maps tier ids to cloud storage classes and defaults to
// { 0: 'STANDARD', 1: 'GLACIER_IR' }. Supply a mapping covering every tier
// your decision can reach: the default checks only ever return 0/1, so
// plain age-based configs never need one — but a custom tieringFunction
// reaching tier 2+ throws `no class for tier` before any I/O without it.
// Read from the options object, with config.tierClasses as fallback (the
// S3-provider position), so operators who put it alongside tiers/thresholds
// still drain fine; an explicit options mapping wins when both are present.
// Only an explicit dryRun:false performs any I/O; otherwise returns the
// intents with applied:false. Dry-run echoes the input's validated bytes
// without reading the pool — only live results carry fetched byte counts,
// so never pipe dry-run output into report()/accounting.
// Cloud must implement put() (the S3 provider does; Azure has no put path
// and throws here).
export async function promoteStaged(staging, cloud, stagedFiles, config = {}, { dryRun = true, tierClasses } = {}) {
  if (!staging || typeof staging.get !== 'function' || typeof staging.remove !== 'function')
    throw new Error('bad staging handle');
  if (!cloud || typeof cloud.put !== 'function') throw new Error('cloud cannot put');
  const classes = normalizeTierClasses(tierClasses ?? config.tierClasses ?? { 0: 'STANDARD', 1: 'GLACIER_IR' });
  const intents = triageStaged(stagedFiles, config);
  for (const intent of intents) {
    if (!Object.hasOwn(classes, intent.to)) throw new Error(`no class for tier ${intent.to}`);
  }
  if (dryRun !== false) {
    return intents.map((i) => ({ ...i, storageClass: classes[i.to], applied: false }));
  }
  const out = [];
  for (const intent of intents) {
    const storageClass = classes[intent.to];
    const body = await staging.get(intent.key);
    if (!(body instanceof Uint8Array)) throw new Error(`bad staged bytes for ${intent.key}`);
    // Byte counts come from the fetched body, not the input array — a
    // stale/hand-built files list must not rewrite accounting downstream.
    // (Dry-run has no fetch, so it echoes the validated input bytes.)
    // Only an explicit applied:false fails the put: cloud handles are
    // foreign (any SDK wrapper), so shapes without an applied field —
    // e.g. raw SDK metadata — count as success when they don't throw.
    const putRes = await cloud.put({ key: intent.key, body, storageClass }, { dryRun: false });
    if (putRes != null && typeof putRes === 'object' && 'applied' in putRes && putRes.applied !== true)
      throw new Error(`cloud put failed for ${intent.key}`);
    // applied:true means drained — uploaded AND deleted. A remove that
    // reports applied:false (or a malformed result) throws instead of
    // masquerading as a completed drain; the cloud copy already exists, so
    // retrying after re-list() re-uploads idempotently and retries delete.
    // (Adapters that claim applied:true without deleting violate the
    // createStaging contract — that lie is undetectable without re-reading.)
    const removed = await staging.remove([intent.key], { dryRun: false });
    if (!Array.isArray(removed) || removed.length !== 1
      || removed[0] == null || typeof removed[0] !== 'object'
      || removed[0].key !== intent.key)
      throw new Error('bad staging remove result');
    if (removed[0].applied !== true) throw new Error(`pool delete failed for ${intent.key}`);
    out.push({ key: intent.key, bytes: body.length, to: intent.to, storageClass, applied: true });
  }
  return out;
}
