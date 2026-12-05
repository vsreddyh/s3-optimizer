import { createHash } from 'node:crypto';
import { pickTier, validKey } from './index.js';

// prepareUpload(): pure — hash, tier, and class for one file on write.
// fields: { age, lastRead, lastEdited, ...custom } like plan() input.
// config: { tiers, defaultFunction, thresholds, tieringFunction }.
// tierClasses maps tier id -> S3 class for tier 1+; tier 0 always STANDARD.
// Returns { key, sha256, tier, storageClass }. The caller dedupes by sha256
// against its own index — this function never sees other files.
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
