import { pickTier, validBytes, validKey, validTier } from './index.js';

// Fast lane — single-file promotion check for view/like hot paths.
// The nightly plan() converges everything in both directions; this answers
// "does THIS file need the fast tier right now" right after a view/like
// event, using the same pickTier() decision (same thresholds, same custom
// function), so the fast lane can never disagree with the nightly job.
// One-way only: returns a { key, bytes, from, to } move when the file wants
// a FASTER tier (to < from), null otherwise. Demotions stay with the
// nightly pass — that asymmetry is the anti-flap guard: burst traffic
// re-checking the same file converges (first check moves, re-checks after
// applying return null) instead of oscillating.
// Feed the move straight into provider.transition([move], { dryRun: false }).
export function checkPromotion(file, config = {}) {
  if (file == null || typeof file !== 'object' || Array.isArray(file))
    throw new Error('bad file entry');
  validKey(file.key);
  const size = validBytes(file.key, file.bytes);
  const from = validTier(file.key, file.currentTier ?? 0);
  const to = pickTier(file, config);
  if (to >= from) return null;
  return { key: file.key, bytes: size, from, to };
}
