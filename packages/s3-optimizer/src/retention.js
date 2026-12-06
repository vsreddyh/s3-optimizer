import { validBytes, validKey } from './index.js';

// Retention — TTL expiry plus quota enforcement. Pure selectors; the provider
// deletes what they return. TTL uses the same `age` (days) field as tiering,
// and a missing/null age reads as 0 (newborn, never expires early) —
// matching the core tiering default. Quotas evict
// oldest first (ties broken by key for determinism).
// Both return [{ key, bytes, reason }] with reason 'expired' | 'over-quota'.
export function selectExpired(files, { maxAgeDays } = {}) {
  if (!Array.isArray(files)) throw new Error('bad files');
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1) throw new Error('bad maxAgeDays');
  const seen = new Set();
  const out = [];
  for (const f of files) {
    if (f == null || typeof f !== 'object') throw new Error('bad file entry');
    validKey(f.key);
    const size = validBytes(f.key, f.bytes);
    if (seen.has(f.key)) throw new Error(`duplicate file for ${f.key}`);
    seen.add(f.key);
    const age = f.age ?? 0;
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) throw new Error(`bad age for ${f.key}`);
    if (age > maxAgeDays) out.push({ key: f.key, bytes: size, reason: 'expired' });
  }
  return out;
}

export function enforceQuota(files, { maxBytes } = {}) {
  if (!Array.isArray(files)) throw new Error('bad files');
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new Error('bad maxBytes');
  const seen = new Set();
  let total = 0;
  const rows = files.map((f) => {
    if (f == null || typeof f !== 'object') throw new Error('bad file entry');
    validKey(f.key);
    if (seen.has(f.key)) throw new Error(`duplicate file for ${f.key}`);
    seen.add(f.key);
    const size = validBytes(f.key, f.bytes);
    const age = f.age ?? 0;
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) throw new Error(`bad age for ${f.key}`);
    total += size;
    return { key: f.key, bytes: size, age };
  });
  if (total <= maxBytes) return [];
  rows.sort((a, b) => b.age - a.age || (a.key < b.key ? -1 : 1));
  const out = [];
  for (const r of rows) {
    if (total <= maxBytes) break;
    out.push({ key: r.key, bytes: r.bytes, reason: 'over-quota' });
    total -= r.bytes;
  }
  return out;
}
