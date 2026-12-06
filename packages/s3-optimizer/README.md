# s3-optimizer

Give it bucket + creds. It makes storage cheap.

Inputs:
1. Env vars — buckets, keys, regions. No defaults.
2. Tiers — default 2 tiers, preset 3 tiers, more = custom. 0 is fastest, bigger is slower.
3. Variables per file — default: age, last read, last edited. Custom: views, likes.
4. Functions — default: age check, last read check, last edited check. Custom: user function.

Only our brain. No Amazon Intelligent Tiering. No Azure Smart Tiering.

Retention — the cold tail does not grow forever:
- `selectExpired(files, { maxAgeDays })` lists files older than the TTL.
- `enforceQuota(files, { maxBytes })` lists oldest-first evictions to fit a byte budget.
- `provider.remove(expired.map((e) => e.key), { dryRun: false })` deletes them (selectors return `{ key, bytes, reason }` objects — map to key strings first). S3 deletes via DeleteObjects chunked to 1000 keys per call, reporting per-key failures; Azure deletes blob by blob (no batch delete exists). Dry-run by default like everything else.

Fast lane — hot files skip the nightly wait:
- `checkPromotion(file, config)` replays the same tier decision for one file after a view/like event. Returns a move only when the file wants a *faster* tier; otherwise null. Only pass a non-null move on:
  `const move = checkPromotion(file, config); if (move) await provider.transition([move], { dryRun: false });`
- Demotions stay with the nightly `plan()` pass — the lane only promotes, so burst traffic converges instead of flapping.
