import { createHash } from 'node:crypto';
import { pickTier, validKey } from './index.js';

// prepareUpload(): pure — hash, tier, and class for one file on write.
// fields: { age, lastRead, lastEdited, ...custom } like plan() input.
// config: { tiers, defaultFunction, thresholds, tieringFunction }.
// tierClasses maps tier id -> S3 class for tier 1+; tier 0 always STANDARD.
// Returns { key, sha256, tier, storageClass }.
// DEDUPE IS THE CALLER'S JOB: this function never sees other files, so
// the caller MUST look sha256 up in its own index and skip put() on a hit,
// otherwise the same bytes are stored twice. Use putPrepared() below to
// keep the tier decision and the actual write in one call.
export function prepareUpload({ key, bytes, fields = {}, config = {}, tierClasses = { 0: 'STANDARD', 1: 'GLACIER_IR' } } = {}) {
  validKey(key);
  if (!(bytes instanceof Uint8Array)) throw new Error('bad bytes');
  if (fields == null || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('bad fields');
  if (tierClasses == null || typeof tierClasses !== 'object' || Array.isArray(tierClasses))
    throw new Error('bad tierClasses');
  const tier = pickTier({ key, ...fields }, config);
  const storageClass = tier === 0 ? 'STANDARD' : tierClasses[tier];
  if (typeof storageClass !== 'string' || !storageClass) throw new Error(`no class for tier ${tier}`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { key, sha256, tier, storageClass };
}

// putPrepared(): the wired write path — takes prepareUpload()'s output so
// the tier decision can't be dropped (calling provider.put() directly with
// a default storageClass would land cold objects in STANDARD).
// Returns provider.put() result ({ key, storageClass, applied }).
export async function putPrepared(provider, prepared, body, { tags, dryRun } = {}) {
  if (provider == null || typeof provider.put !== 'function') throw new Error('bad provider');
  if (prepared == null || typeof prepared !== 'object') throw new Error('bad prepared upload');
  return provider.put(
    { key: prepared.key, body, storageClass: prepared.storageClass, ...(tags === undefined ? {} : { tags }) },
    { ...(dryRun === undefined ? {} : { dryRun }) }
  );
}
