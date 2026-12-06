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
- `provider.remove(keys, { dryRun: false })` deletes them (S3: one DeleteObjects call, Azure: blob by blob). Dry-run by default like everything else.
