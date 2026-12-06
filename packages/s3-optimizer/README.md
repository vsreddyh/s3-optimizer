# s3-optimizer

Give it bucket + creds. It makes storage cheap.

Inputs:
1. Env vars — buckets, keys, regions. No defaults.
2. Tiers — default 2 tiers, preset 3 tiers, more = custom. 0 is fastest, bigger is slower.
3. Variables per file — default: age, last read, last edited. Custom: views, likes.
4. Functions — default: age check, last read check, last edited check. Custom: user function.

Only our brain. No Amazon Intelligent Tiering. No Azure Smart Tiering.

Cost truth — fees are part of savings:
- `report(before, moves, prices, { requestCostPerMove })` nets transition request fees out of savings (default ≈ one S3 copy request; pass your own for lifecycle transitions or Azure). Moving tiny files can report negative savings — that is the signal, not a bug.
- `plan(files, { ..., minBytes })` pins cold-bound moves for files under the floor (warming is never pinned). Set it from the 128KB cold minimum-billing line or your own payback math.

Retention — the cold tail does not grow forever:
- `selectExpired(files, { maxAgeDays })` lists files older than the TTL.
- `enforceQuota(files, { maxBytes })` lists oldest-first evictions to fit a byte budget.
- `provider.remove(expired.map((e) => e.key), { dryRun: false })` deletes them (selectors return `{ key, bytes, reason }` objects — map to key strings first). S3 deletes via DeleteObjects chunked to 1000 keys per call, reporting per-key failures; Azure deletes blob by blob (no batch delete exists). Dry-run by default like everything else.

Fast lane — hot files skip the nightly wait:
- `checkPromotion(file, config)` replays the same tier decision for one file after a view/like event. Returns a move only when the file wants a *faster* tier; otherwise null. Only pass a non-null move on:
  `const move = checkPromotion(file, config); if (move) await provider.transition([move], { dryRun: false });`
- Demotions stay with the nightly `plan()` pass — the lane only promotes, so burst traffic converges instead of flapping.

Staging pool — optional 5th input. Uploads land in cheap local storage and a
cron pass drains them to the cloud (hot straight to Standard, cold directly
to their cold tier — no write-then-transition step):
- `createStaging({ client, bucket })` — MinIO (default). `{ backend: 'seaweed', filerBase }` for SeaweedFS filer, or `{ backend: 'custom', adapter: { put, get, remove, list } }` for anything else. Clients are injected; tests run offline.
- `triageStaged(files, config)` — pure: staged files (`staged: true`, no `currentTier`) to upload intents `[{ key, bytes, to }]` using the same `pickTier` (same `minBytes` floor — under-floor files triage to tier 0 since the pool has no "stay"). Pool `list()` output already carries the stamp, so `triageStaged(await staging.list())` composes directly; `plan()`/`checkPromotion()` reject staged files loudly. Pool listings carry `age` only, and missing signals read as hot — so drain with the age check unless your adapter's `list()` emits the signal your function reads (`lastRead`/`views`/…), or ancient files land on Standard.

Drift audit — what the engine believes vs what the stores actually hold:
- `auditDrift(records, stores, { tierMap, poolStore })` — pure: records claim placement (`{ key, tier }` — a record carrying both `tier` and `currentTier` throws as conflicting — staged files `{ key, staged: true }` — a staged record carrying a tier claim throws), `stores` maps store names to key *strings* (map `list()`/selector objects first: `{ pool: (await staging.list()).map((e) => e.key) }`; a missing listing asserts that store is empty, so omit only stores you know hold nothing). `tierMap` maps tier ids to store names (values must be unique — shared stores hide inter-tier drift; `poolStore` defaults to `'pool'` — only required when staged records exist, and only then must it differ from every tier store (a lone store literally named `'pool'` with zero staged files audits as an ordinary tier store); unused tiers need no listing). Reports `nowhere` (record, copy in no store — re-upload with the handle AND storage class owning the expected store: `staging.put()` for pool, cloud put with the tier's class (reverse-lookup the tier id from `drift.expected` first — drifts carry store names — then `tierClasses[tier]`; never the `STANDARD` default), `misplaced` (copy exists, wrong store — put to the expected store with that store's handle and class, remove the stray with its store's handle), `redundant` (correct copy plus extras — remove extras via their stores' handles; the wrong handle deletes the good copy), `orphan` (store copy, no record — `expected` is always `null`, so route by `found[]`: pool orphans via `staging.remove()`, cloud orphans via provider `remove()`), with `drifts` sorted by key (`found` sorted by store) for CI diffing (same inventory diffs clean no matter the build order). Placement only — `bytes` are validated, never compared. Build records from actual placement — `{ key, tier: f.currentTier ?? 0 }`, staged files `{ key, staged: true }` (exactly `true`; `tier`+`currentTier` together throw, staged with any tier claim throws) — never `pickTier()` output (auditing desired placement reports false drift). Build `stores` from real listings (SDK bucket/container lists mapped to key strings), never by partitioning engine files (tautologically clean). Reporting only. Fails fast on corrupt inventory, unknown stores, or a tierMap that isn't tiers 0..n-1 with unique stores.
- Fill the pool with `staging.put({ key, body })` (`body` is bytes, not a count — positional `(key, body)` fails). Read back with `staging.get(key)`. Delete with key strings only: `staging.remove(entries.map((e) => e.key), { dryRun: false })` — passing `list()` objects straight in throws `bad key`.
- `promoteStaged(staging, cloud, stagedFiles, config, { dryRun, tierClasses })` — takes pool files (`staging.list()` output, not triage output — it re-triages internally), reads bytes from the pool, puts to the cloud under the intent's tier class, deletes the pool copy only after the put succeeds. Cloud is an S3 provider handle — Azure has no upload path, so an Azure cloud throws `cloud cannot put` (even dry-run; tier classes are S3 names). `applied: true` means drained (uploaded *and* deleted) — a pool delete that reports failure throws instead. `tierClasses` defaults to tiers 0–1; only configs whose decision can reach tier 2+ (custom functions) must supply a wider mapping — in the options object, or next to `tiers` in `config` as fallback. Non-atomic across files: on a mid-batch throw, re-`list()` and drain the fresh inventory instead of retrying the stale array. Dry-run echoes input bytes without reading the pool — only live results are accounting-safe. Dry-run by default.
- `staging.list(prefix)` — pool inventory with a key-prefix filter, stamped `staged: true` so it feeds `triageStaged()` / `promoteStaged()` directly. The filter applies to the keys `list()` returns: full bucket keys on MinIO, keys relative to the creation `prefix` on SeaweedFS (a Seaweed pool created with `prefix: 'pool'` lists `ok`, not `pool/ok`, so scope it with `list('o')`, not `list('pool/')`).
