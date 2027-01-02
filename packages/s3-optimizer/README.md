# s3-optimizer

Give it bucket + creds. It makes storage cheap.

`s3-optimizer` is a storage-tiering engine: numbered tiers (0 is fastest,
bigger is slower), our own tiering logic only — no AWS Intelligent-Tiering,
no Azure Smart Tiering. It decides *where each file should live*; providers
execute the moves. Everything is pure and dry-run by default, so you can
preview every dollar before spending a cent.

- **Install:** `npm install s3-optimizer` (Node 24+, zero dependencies)
- **Test:** `npm test --workspace=s3-optimizer` (offline, no network, no creds)

## Quick start

```js
import {
  analyze, plan, report, createS3Provider,
} from 's3-optimizer';
import {
  S3Client, CopyObjectCommand, PutObjectCommand,
  DeleteObjectsCommand, PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';

// 1. Describe your files. currentTier is where each file lives today
//    (missing means tier 0 — new/untiered).
const files = [
  { key: 'logo.png', bytes: 245_000, age: 2, currentTier: 0 },
  { key: 'backup-2024.tar', bytes: 8_000_000_000, age: 400, currentTier: 0 },
];
const config = { defaultFunction: 'age', thresholds: { age: 30 } };

// 2. Analyze, plan, project savings (net of one transition request fee
//    per move — see "Cost truth" below).
const before = analyze(files);
const moves = plan(files, config); // [{ key: 'backup-2024.tar', bytes, from: 0, to: 1 }]
console.log(report(before, moves).savings); // > 0 means it pays

// 3. Apply through a provider. The SDK client is injected (wrapped),
//    so tests run offline and you control credentials.
const sdk = new S3Client({ region: 'us-east-1' }); // your configured client
const s3 = createS3Provider({
  client: {
    copyObject: (p) => sdk.send(new CopyObjectCommand(p)),
    putObject: (p) => sdk.send(new PutObjectCommand(p)),
    deleteObjects: (p) => sdk.send(new DeleteObjectsCommand(p)),
    putBucketLifecycleConfiguration: (p) => sdk.send(new PutBucketLifecycleConfigurationCommand(p)),
  },
  bucket: 'assets',
});
await s3.transition(moves); // dry run: [{ ..., applied: false }], zero SDK calls
await s3.transition(moves, { dryRun: false }); // for real
```

## The four inputs

1. **Env vars** — buckets, keys, regions. No defaults: `validateEnv(env)` lists
   what's missing (`['bucket', 'accessKeyId', 'secretAccessKey', 'region']`).
2. **Tiers** — default 2, preset 3, more = custom. `resolveTiers()` accepts a
   count or an array whose ids are exactly `0..n-1` (positional — cloud tier
   names don't transfer). Anything else throws.
3. **Variables per file** — default: `age`, `lastRead`, `lastEdited`
   (all in days; missing reads as 0 = newborn). Custom: `views`, `likes`,
   anything your `tieringFunction` reads.
4. **Functions** — one default check at a time (`age` is the default;
   `lastRead` / `lastEdited` available), or a custom `tieringFunction(file, config)`
   returning a tier number. Garbage return values throw instead of silently
   landing in tier 0; valid-but-high values clamp down to the top tier.

## Conventions used everywhere

- **Dry-run by default.** Every mutating call takes `{ dryRun: true }` unless
  you pass *exactly* `dryRun: false`. Missing, null, `0`, `""` all stay dry,
  so mis-wired options can't write. One exception: `staging.put()` always
  writes — pool writes have no preview (`staging.get`/`list` only read;
  `staging.remove()` and `promoteStaged()` are dry-run like the rest).
- **Fail fast, in plain words.** Bad input throws `Error` with a specific
  message (`bad key`, `duplicate file a`, `no class for tier 2`). Nothing is
  coerced, defaulted silently, or skipped — except where documented.
- **Tier 0 is fastest, always.** On S3 tier 0 is always `STANDARD`; on Azure
  it is always `Hot`. Mappings that say otherwise are rejected.
- **`bytes` means two things — never mix them.** In `plan()`/`analyze()`/
  `report()`, `bytes` is a byte **count** (number). In uploads and provider
  `put()`, `body`/`bytes` are raw **bytes** (`Uint8Array`). Passing one where
  the other belongs throws.
- **Pool files wear a flag.** Anything sitting in local staging carries
  `staged: true` and no `currentTier`. Bucket functions (`plan()`,
  `checkPromotion()`, `analyze()`) reject staged files loudly — pool files go
  through `triageStaged()`, never through bucket moves.

## Core: analyze → plan → report

```js
import { analyze, plan, report } from 's3-optimizer';

const before = analyze(files); // { count, bytes, byTier } — pure bucket stats
const moves = plan(files, config); // [{ key, bytes, from, to }] — only actual moves
const r = report(before, moves, { 0: 0.023, 1: 0.004 });
// { before, after, beforeCost, afterCost, requestCost, savings }
```

- `analyze()` groups bytes per tier. `plan()` replays `pickTier()` per file
  and drops files already where they belong.
- `report()` prices are $/GB/month per tier id (`{ 0: 0.023, 1: 0.004 }`
  default). `before.bytes` must equal the tier sum. `savings` is net of one
  transition request fee per move — see "Cost truth".
- `plan(files, { ..., minBytes })` pins cold-bound moves for files under the
  floor (warming is never pinned — warming serves reads, it never pays back
  on storage). Set the floor from your payback math, not the 128KB
  minimum-billing line (different, unmodeled knob).

## Providers

Providers execute moves. Clients are injected as tiny method bags, so tests
run offline and real SDKs get wrapped in one line:

```js
// S3 (AWS SDK v3 has no .copyObject method — wrap your configured client once)
import { createS3Provider } from 's3-optimizer';
import { S3Client, CopyObjectCommand, PutObjectCommand, DeleteObjectsCommand, PutBucketLifecycleConfigurationCommand } from '@aws-sdk/client-s3';
const sdk = new S3Client({ region: 'us-east-1' });
const s3 = createS3Provider({
  client: {
    copyObject: (p) => sdk.send(new CopyObjectCommand(p)),
    putObject: (p) => sdk.send(new PutObjectCommand(p)),
    deleteObjects: (p) => sdk.send(new DeleteObjectsCommand(p)),
    putBucketLifecycleConfiguration: (p) => sdk.send(new PutBucketLifecycleConfigurationCommand(p)),
  },
  bucket: 'assets',
  tierClasses: { 0: 'STANDARD', 1: 'GLACIER_IR' }, // tier 0 must stay STANDARD
});
```

**S3 moves** — `transition(moves, { dryRun })` copies each object onto itself
with a new storage class (same key, `MetadataDirective: COPY`). Non-atomic:
applies in order, throws mid-way without rolling back — diff against a fresh
`analyze()` to resume. Returns per-move `{ key, from, to, storageClass, applied }`.

**S3 deletes** — `remove(keys, { dryRun })` takes key strings (map selector
output first: `remove(expired.map((e) => e.key), { dryRun: false })`).
DeleteObjects chunks at 1000 keys per call and inspects per-key `Errors` —
failed keys come back `{ applied: false, error }`, never false `applied: true`.
Empty list is a no-op returning `[]`.

**S3 uploads** — `put({ key, body, storageClass, tags })`, one atomic call.
Direct-upload classes allow `STANDARD` (unlike lifecycle transitions, which
never target it). Tags are capped (10 max, key ≤ 128 chars).

**S3 lifecycle** — `buildLifecycleRules({ tierClasses, transitions, abortMultipartDays })`
groups transitions by filter into one rule each (tiers must rise strictly with
days within a filter — warming transitions throw; rule IDs are unique and
≤ 255 chars). `setLifecycle(rules, { dryRun })` validates every rule deeply
and replaces the whole bucket config atomically — pre-existing rules not
included are deleted, so read the warning in the docs before applying.

**Azure** mirrors the S3 engine with Azure shapes: `createAzureProvider({ client, container, tierClasses })`,
`transition(moves, { dryRun, rehydratePriority })` (`'Standard'` default,
`'High'` to pay for speed out of Archive), and `setLifecycle()` over the
*account-level* management policy (replacing it deletes other containers'
rules — acknowledged at the call site, not buried). Differences, not gotchas:
no `put()` (uploads go through the S3 path), `blobTypes` allowlisted,
`prefixMatch` is container-qualified (`container/blob`), account-wide rules
need explicit `accountWide: true`, and `deleteAfterDays` must exceed the
last tier step (it would otherwise wipe data before it tiers).
`applied: true` on an Archive source means rehydration *initiated* — poll
until the tier settles.

## Uploads: land at the right tier on day one

```js
import { prepareUpload, putPrepared } from 's3-optimizer';

const prepared = prepareUpload({ key, bytes: body, fields: { age: 0 }, config });
// { key, sha256, tier, storageClass } — tier picked by the same pickTier
await putPrepared(s3, prepared, body, { tags: { project: 'site' }, dryRun: false });
```

`prepareUpload()` hashes, tiers, and classifies without touching the network.
`putPrepared()` re-verifies the hash and class at write time so the decision
can't be dropped on the floor (calling `provider.put()` directly would land
cold objects in `STANDARD`). Dedupe is the caller's job: look the `sha256`
up in your index and skip `put()` on a same-key hit.

## Retention: the cold tail must not grow forever

```js
import { selectExpired, enforceQuota } from 's3-optimizer';

const expired = selectExpired(files, { maxAgeDays: 365 }); // age over TTL (missing/null age reads as 0)
const over = enforceQuota(files, { maxBytes: 10_000_000_000 }); // oldest-first evictions to fit
await s3.remove(expired.map((e) => e.key), { dryRun: false });
```

Both return `[{ key, bytes, reason }]` (`'expired'` / `'over-quota'`).
Same `age` field as tiering; ties break by key for determinism.

## Fast lane: hot files skip the nightly wait

```js
import { checkPromotion } from 's3-optimizer';

const move = checkPromotion(file, config); // move if the file wants a FASTER tier, else null
if (move) await s3.transition([move], { dryRun: false });
```

Replays the same `pickTier()` decision per view/like event, so the lane can
never disagree with the nightly job on promotions. One-way by design:
demotions stay with nightly `plan()` — that asymmetry is the anti-flap
guard (re-checks converge to `null` instead of oscillating). Always guard
the `null` — `transition([move])` unguarded throws on non-promotable events.

## Staging pool: cheap front door, direct-to-cold drain (optional 5th input)

Uploads land in cheap local storage; a cron pass drains hot files straight
to Standard and cold files directly to their cold tier — no
write-then-transition step.

```js
import { createStaging, triageStaged, promoteStaged } from 's3-optimizer';

const staging = createStaging({ client: new Minio.Client({ endPoint, accessKey, secretKey }), bucket: 'pool' });
// SeaweedFS filer: { backend: 'seaweed', filerBase: 'http://filer:8888', prefix }
// Anything else:   { backend: 'custom', adapter: { put, get, remove, list } }

await staging.put({ key, body }); // object form — body is bytes, not a count
await staging.get(key); // Buffer
const intents = triageStaged(await staging.list()); // [{ key, bytes, to }] via pickTier
await promoteStaged(staging, s3, await staging.list(), config, { dryRun: false });
```

Pool files carry `staged: true` and never touch `plan()`. `list(prefix)`
filters per backend (MinIO keys are full paths; SeaweedFS keys are relative
to the creation prefix) and stamps entries so they compose with `triageStaged()`
directly. `promoteStaged()` reads bytes, cloud-puts under the intent's class,
and deletes the pool copy **only after the put succeeds** — failed puts keep
the staged copy, unknown tiers throw before any I/O, and retries re-`list()`
instead of reusing stale arrays. Cloud must implement `put()` (Azure has none).

## Drift audit: belief vs reality

```js
import { auditDrift } from 's3-optimizer';

const { drifts, counts } = auditDrift(records, stores, { tierMap: { 0: 'standard', 1: 'archive' } });
// records: [{ key, tier }] (actual placement = currentTier, never pickTier output)
//          staged files: [{ key, staged: true }]
// stores:  { standard: ['a', ...], archive: [...], pool: [...] } — key STRINGS,
//          listed from real buckets, never partitioned from the records
```

Four classes, worst first: `nowhere` (record, copy in no store — re-upload
with the owning handle *and* class), `misplaced` (copy exists, wrong store —
put to the expected store, remove the stray, each via its store's handle),
`redundant` (correct copy plus unaccounted extras — remove the extras, never
via the handle holding the good copy), `orphan` (`expected: null` — route by
`found[]`; pool orphans via `staging.remove()`, cloud orphans via provider
`remove()`). Output is sorted (drifts by key, `found` by store) so CI diffs
stay clean. Reporting only — the engine moves bytes but never restores lost
ones. A missing listing asserts that store is empty: omit only stores you
know hold nothing. Fails fast on corrupt inventory, unknown stores, or a
tierMap that isn't tiers `0..n-1` with unique stores.

## Cost truth

`savings` is net of **one transition request fee per move** (default ≈ one
S3 copy request — pass your own for lifecycle transitions or Azure). It is
*not* full cost truth: per-GB retrieval fees, minimum-duration penalties,
and minimum-billable-size uplift are not modeled — a re-uploaded cold file
still costs more than one copy request, and sub-128KB objects still bill as
128KB in IA/IR tiers.

The payback rule of thumb: a move pays back in `fee / (rateDiff × bytes)`
months. At defaults ($0.005/1000 per request, STANDARD→IR ≈ $0.019/GB-mo),
a 150KB file never pays back in a month — `minBytes` exists to pin exactly
those moves. Set it from your fee / rate-diff / horizon, not from the 128KB
line (different, unmodeled knob). Warming is never pinned: it serves reads,
it never pays back on storage.

## Testing

`npm test --workspace=s3-optimizer` — 130+ tests across core, both providers,
uploads, retention, fast lane, staging, audit, and cost. Pure functions and
injected clients: no network, no credentials, runs in milliseconds.
