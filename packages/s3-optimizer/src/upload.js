import { createHash } from 'node:crypto';
import { pickTier, validKey } from './index.js';
import { UPLOAD_CLASSES, validTags } from './providers/s3.js';

// prepareUpload(): pure — hash, tier, and class for one file on write.
// fields: { age, lastRead, lastEdited, ...custom } like plan() input.
// config: { tiers, defaultFunction, thresholds, tieringFunction }.
// tierClasses maps tier id -> S3 class for tier 1+; tier 0 always STANDARD.
// Returns { key, sha256, tier, storageClass }.
// DEDUPE IS THE CALLER'S JOB: this function never sees other files, so
// the caller MUST look sha256 up in its own index and skip put() on a hit,
// and the hit only counts for the SAME key: equal bytes under a different
// key still need their own put, and a tags/storageClass-only change needs a
// re-put even when sha256 matches. Use putPrepared() below to keep the
// tier decision and the actual write in one call.
export function prepareUpload({ key, bytes, fields = {}, config = {}, tierClasses = { 0: 'STANDARD', 1: 'GLACIER_IR' } } = {}) {
  validKey(key);
  if (!(bytes instanceof Uint8Array)) throw new Error('bad bytes');
  if (fields == null || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('bad fields');
  if (tierClasses == null || typeof tierClasses !== 'object' || Array.isArray(tierClasses))
    throw new Error('bad tierClasses');
  for (const [tier, cls] of Object.entries(tierClasses)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof cls !== 'string' || !UPLOAD_CLASSES.has(cls)) throw new Error(`bad class for tier ${tier}`);
  }
  if (tierClasses[0] !== undefined && tierClasses[0] !== 'STANDARD')
    throw new Error('tier 0 is always STANDARD on upload');
  const tier = pickTier({ ...fields, key }, config);
  // Tier 0 is always STANDARD on upload; a custom tierClasses[0] is rejected
  // above, so this never silently substitutes.
  const storageClass = tier === 0 ? 'STANDARD' : tierClasses[tier];
  if (typeof storageClass !== 'string' || !UPLOAD_CLASSES.has(storageClass))
    throw new Error(`bad class for tier ${tier}`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { key, sha256, tier, storageClass };
}

// NOTE on names: plan()/analyze() `bytes` is a byte COUNT (number);
// prepareUpload()/put() take `bytes`/`body` as raw BYTES (Uint8Array).
// They are not interchangeable — passing one to the other throws.
// putPrepared(): the wired write path — takes prepareUpload()'s output so
// the tier decision can't be dropped (calling provider.put() directly with
// a default storageClass would land cold objects in STANDARD).
// Validates prepared.key/storageClass itself (allowlisted, never relies on
// provider defaults) and verifies sha256(body) matches prepared.sha256,
// so the indexed hash always describes the stored bytes.
// Returns provider.put() result ({ key, storageClass, applied }).
export async function putPrepared(provider, prepared, body, { tags, dryRun } = {}) {
  if (provider == null || typeof provider.put !== 'function') throw new Error('bad provider');
  if (prepared == null || typeof prepared !== 'object' || Array.isArray(prepared))
    throw new Error('bad prepared upload');
  validKey(prepared.key);
  if (typeof prepared.storageClass !== 'string' || !UPLOAD_CLASSES.has(prepared.storageClass))
    throw new Error('bad prepared storageClass');
  if (tags !== undefined) validTags(tags);
  if (!(body instanceof Uint8Array)) throw new Error('bad body');
  if (typeof prepared.sha256 !== 'string' || !prepared.sha256) throw new Error('bad prepared sha256');
  const actual = createHash('sha256').update(body).digest('hex');
  if (actual !== prepared.sha256) throw new Error('body does not match prepared sha256');
  return provider.put(
    { key: prepared.key, body, storageClass: prepared.storageClass, ...(tags === undefined ? {} : { tags }) },
    { ...(dryRun === undefined ? {} : { dryRun }) }
  );
}
