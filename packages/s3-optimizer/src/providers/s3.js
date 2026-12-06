// Lifecycle — age-based auto-transition without any worker.
// Pure builder: transitions: [{ tier, days, prefix? }] grouped by filter
// into one Rule per filter (canonical tier-down pattern: tiers must rise
// strictly with days within a filter — warming transitions throw).
// Abort of incomplete multipart uploads defaults to 7 days; pass
// abortMultipartDays: false to omit it.
// Tier ids map through the same tierClasses as transition(), so tier 2+ needs explicit classes.
// Rule IDs are unique across filters and capped at 255 chars (S3 limits).
// Abort-only output REPLACES the whole bucket config on apply (deletes
// existing rules) — warned here, not just at setLifecycle. An empty []
// (transitions: [] + abort off) is rejected by setLifecycle; to clear a
// bucket use the AWS SDK directly.
// Transition targets are allowlisted to the S3 waterfall (no STANDARD or
// REDUCED_REDUNDANCY — nothing transitions *to* those; tier 0 only ever
// appears as a source).
const TRANSITION_CLASSES = new Set([
  'STANDARD_IA', 'ONEZONE_IA', 'INTELLIGENT_TIERING',
  'GLACIER', 'GLACIER_IR', 'DEEP_ARCHIVE',
]);
// // Direct-upload classes (PutObject) — STANDARD and REDUCED_REDUNDANCY
// allowed here, unlike transitions.
export const UPLOAD_CLASSES = new Set([
  'STANDARD', 'REDUCED_REDUNDANCY', 'STANDARD_IA', 'ONEZONE_IA',
  'INTELLIGENT_TIERING', 'GLACIER', 'GLACIER_IR', 'DEEP_ARCHIVE',
]);
export function validTags(tags) {
  if (tags == null || typeof tags !== 'object' || Array.isArray(tags)) throw new Error('bad tags');
  const entries = Object.entries(tags);
  if (entries.length > 10) throw new Error('too many tags');
  for (const [k, v] of entries) {
    if (typeof k !== 'string' || !k || k.length > 128) throw new Error('bad tag');
    if (typeof v !== 'string' || v.length > 256) throw new Error('bad tag');
  }
  return tags;
}

export function normalizeTierClasses(tierClasses) {
  if (tierClasses == null || typeof tierClasses !== 'object' || Array.isArray(tierClasses))
    throw new Error('bad tierClasses');
  const merged = { 0: 'STANDARD', ...tierClasses };
  for (const [tier, cls] of Object.entries(merged)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof cls !== 'string' || !UPLOAD_CLASSES.has(cls)) throw new Error(`bad class for tier ${tier}`);
  }
  if (merged[0] !== 'STANDARD') throw new Error('tier 0 is always STANDARD');
  return merged;
}
export function buildLifecycleRules({ tierClasses, transitions = [], abortMultipartDays = 7 } = {}) {
  const classes = normalizeTierClasses(tierClasses);
  if (!Array.isArray(transitions)) throw new Error('bad transitions');
  if (abortMultipartDays !== false
    && (!Number.isInteger(abortMultipartDays) || abortMultipartDays < 1))
    throw new Error('bad abortMultipartDays');
  const seen = new Set();
  const byFilter = new Map();
  for (const t of transitions) {
    if (t == null || typeof t !== 'object') throw new Error('bad transition entry');
    if (!Number.isInteger(t.tier) || t.tier < 1 || !Object.hasOwn(classes, t.tier))
      throw new Error(`bad transition tier ${t?.tier}`);
    if (!Number.isInteger(t.days) || t.days < 1) throw new Error('bad transition days');
    if (t.prefix !== undefined && (typeof t.prefix !== 'string' || !t.prefix))
      throw new Error('bad transition prefix');
    const dupKey = `${t.prefix ?? ''}|${t.tier}|${t.days}`;
    if (seen.has(dupKey)) throw new Error('duplicate transition');
    seen.add(dupKey);
    const fkey = t.prefix ?? '';
    if (!byFilter.has(fkey)) byFilter.set(fkey, { prefix: t.prefix, steps: [] });
    byFilter.get(fkey).steps.push({ tier: t.tier, days: t.days, cls: classes[t.tier] });
  }
  const rules = [];
  const ids = new Set(['s3-optimizer-abort-multipart']);
  for (const [fkey, group] of byFilter) {
    group.steps.sort((a, b) => a.days - b.days);
    const days = group.steps.map((s) => s.days);
    if (new Set(days).size !== days.length) throw new Error(`duplicate days for filter ${fkey || '(all)'}`);
    const tiers = group.steps.map((s) => s.tier);
    if (new Set(tiers).size !== tiers.length) throw new Error(`duplicate tier for filter ${fkey || '(all)'}`);
    for (let i = 1; i < group.steps.length; i++) {
      if (group.steps[i].tier <= group.steps[i - 1].tier)
        throw new Error(`warming transition for filter ${fkey || '(all)'}`);
    }
    const id = group.prefix
      ? `s3-optimizer-tier-${group.steps.map((s) => s.tier).join('-')}-${group.prefix}`
      : (group.steps.length === 1 && group.steps[0].tier === 1 ? 's3-optimizer-cold' : `s3-optimizer-tier-${group.steps.map((s) => s.tier).join('-')}`);
    if (id.length > 255) throw new Error('rule ID exceeds 255 chars');
    if (ids.has(id)) throw new Error(`duplicate rule ID ${id}`);
    ids.add(id);
    rules.push({
      ID: id,
      Status: 'Enabled',
      // Whole-bucket is { Prefix: '' } — S3 rejects an empty Filter: {}.
      Filter: { Prefix: group.prefix ?? '' },
      Transitions: group.steps.map((s) => {
        if (!TRANSITION_CLASSES.has(s.cls)) throw new Error(`bad class for tier ${s.tier}`);
        return { Days: s.days, StorageClass: s.cls };
      }),
    });
  }
  if (abortMultipartDays !== false) {
    rules.push({
      ID: 's3-optimizer-abort-multipart',
      Status: 'Enabled',
      Filter: { Prefix: '' },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: abortMultipartDays },
    });
  }
  return rules;
}
// S3 provider — executes tier moves via same-key CopyObject.
// Client is injected as { copyObject(params) } so tests run offline.
// A real AWS SDK v3 client has no .copyObject method — wrap it:
//   { copyObject: (p) => s3.send(new CopyObjectCommand(p)) }.
// Tier ids map to S3 storage classes via tierClasses,
// e.g. { 0: 'STANDARD', 1: 'GLACIER_IR' }.
// Our engine only decides tier numbers — never Intelligent-Tiering.

// Tier 0 is always STANDARD everywhere: tier 0 means fastest, and no S3
// API transitions *to* Standard. A custom tierClasses[0] is rejected so the
// same mapping object behaves identically on upload, transition, and
// lifecycle paths.
export function createS3Provider(config = {}) {
  if (config == null || typeof config !== 'object' || Array.isArray(config))
    throw new Error('bad client');
  const { client, bucket, tierClasses = { 0: 'STANDARD', 1: 'GLACIER_IR' } } = config;
  if (!client || typeof client !== 'object') throw new Error('bad client');
  if (typeof bucket !== 'string' || !bucket) throw new Error('bad bucket');
  const classes = normalizeTierClasses(tierClasses);
  return {
    bucket,
    tierClasses: { ...classes },
    // Lifecycle: rules from buildLifecycleRules(). Only explicit
    // dryRun:false writes, via { putBucketLifecycleConfiguration } — a real
    // v3 client needs wrapping, like copyObject:
    //   { putBucketLifecycleConfiguration: (p) => s3.send(new PutBucketLifecycleConfigurationCommand(p)) }.
    // WARNING: PutBucketLifecycleConfiguration REPLACES the whole bucket
    // config — pre-existing rules not included here are deleted. Single Put
    // call: atomic replace (succeeds or fails whole), unlike transition()
    // which applies move-by-move.
    async setLifecycle(rules, { dryRun = true } = {}) {
      if (typeof client.putBucketLifecycleConfiguration !== 'function')
        throw new Error('client cannot set lifecycle');
      if (!Array.isArray(rules) || rules.length < 1) throw new Error('bad rules');
      for (const r of rules) {
        if (r == null || typeof r !== 'object' || typeof r.ID !== 'string' || !r.ID)
          throw new Error('bad rule entry');
        if (r.Status !== 'Enabled' && r.Status !== 'Disabled') throw new Error('bad rule status');
        if (r.Filter !== undefined
          && (r.Filter == null || typeof r.Filter !== 'object' || Array.isArray(r.Filter)
            || typeof r.Filter.Prefix !== 'string'))
          throw new Error('bad rule filter');
        const hasTransitions = Array.isArray(r.Transitions) && r.Transitions.length > 0;
        const hasAbort = r.AbortIncompleteMultipartUpload !== undefined;
        if (!hasTransitions && !hasAbort) throw new Error('rule has no action');
        if (hasAbort) {
          const a = r.AbortIncompleteMultipartUpload;
          if (a == null || typeof a !== 'object' || !Number.isInteger(a.DaysAfterInitiation) || a.DaysAfterInitiation < 1)
            throw new Error('bad abort rule');
        }
        if (hasTransitions) {
          for (const tr of r.Transitions) {
            if (tr == null || typeof tr !== 'object') throw new Error('bad transition');
            if (!Number.isInteger(tr.Days) || tr.Days < 1) throw new Error('bad transition days');
            if (typeof tr.StorageClass !== 'string' || !TRANSITION_CLASSES.has(tr.StorageClass))
              throw new Error(`bad transition class ${tr?.StorageClass}`);
          }
        }
      }
      if (dryRun !== false) return { bucket, rules, applied: false };
      await client.putBucketLifecycleConfiguration({
        Bucket: bucket,
        LifecycleConfiguration: { Rules: rules },
      });
      return { bucket, rules, applied: true };
    },
    // put(): single-object upload with class + optional tags.
    // Only an explicit dryRun:false writes. Atomic single call.
    // body must be bytes (Buffer/Uint8Array); tags is { k: v } strings.
    async put({ key, body, storageClass = 'STANDARD', tags = {} } = {}, { dryRun = true } = {}) {
      if (typeof client.putObject !== 'function') throw new Error('client cannot put');
      if (typeof key !== 'string' || !key) throw new Error('bad key');
      if (!(body instanceof Uint8Array)) throw new Error('bad body');
      if (typeof storageClass !== 'string' || !UPLOAD_CLASSES.has(storageClass))
        throw new Error(`bad storageClass ${storageClass}`);
      validTags(tags);
      if (dryRun !== false) return { key, storageClass, applied: false };
      const Tagging = Object.entries(tags).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
      await client.putObject({
        Bucket: bucket,
        Key: key,
        Body: body,
        StorageClass: storageClass,
        ...(Tagging ? { Tagging } : {}),
      });
      return { key, storageClass, applied: true };
    },
    // remove(): batch delete by key. Takes string keys — map selector output
    // first: remove(expired.map((e) => e.key), { dryRun: false }).
    // Only an explicit dryRun:false writes, via DeleteObjects chunked to
    // <=1000 keys per call (the S3 limit). DeleteObjects returns 200 with
    // per-key Errors on partial failure without throwing, so each response's
    // Errors are inspected: failed keys come back as { key, applied: false,
    // error } instead of being marked deleted. Empty list is a no-op
    // returning [] without calling the client, so select-then-remove
    // pipelines need no special-casing when nothing expired. Throws before
    // any write on bad/duplicate keys.
    async remove(keys, { dryRun = true } = {}) {
      if (typeof client.deleteObjects !== 'function') throw new Error('client cannot remove');
      if (!Array.isArray(keys)) throw new Error('bad keys');
      const seen = new Set();
      for (const k of keys) {
        if (typeof k !== 'string' || !k) throw new Error('bad key');
        if (seen.has(k)) throw new Error(`duplicate key ${k}`);
        seen.add(k);
      }
      if (keys.length < 1) return [];
      if (dryRun !== false) return keys.map((key) => ({ key, applied: false }));
      const failed = new Map();
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const res = await client.deleteObjects({
          Bucket: bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })) },
        });
        const errs = res?.Errors ?? res?.errors ?? [];
        if (!Array.isArray(errs)) throw new Error('bad delete response');
        for (const e of errs) {
          if (e == null || typeof e !== 'object' || typeof e.Key !== 'string' || !e.Key)
            throw new Error('bad delete response');
          failed.set(e.Key, typeof e.Message === 'string' && e.Message ? e.Message : 'delete failed');
        }
      }
      return keys.map((key) => (failed.has(key)
        ? { key, applied: false, error: failed.get(key) }
        : { key, applied: true }));
    },
    // moves: [{ key, bytes, from, to }] from plan().
    // Only an explicit dryRun:false applies writes — any other value
    // (missing, null, 0, "") stays dry, so mis-wired options can't write.
    // Non-atomic: applies in order and throws mid-way, returning nothing
    // on error — already-applied moves are not rolled back. Callers needing
    // resume must diff against a fresh analyze().
    // Returns [{ key, from, to, storageClass, applied }].
    async transition(moves, { dryRun = true } = {}) {
      if (typeof client.copyObject !== 'function') throw new Error('client cannot transition');
      if (!Array.isArray(moves)) throw new Error('bad moves');
      const out = [];
      for (const m of moves) {
        if (m == null || typeof m !== 'object') throw new Error('bad move entry');
        if (typeof m.key !== 'string' || !m.key) throw new Error('bad key');
        if (!Number.isInteger(m.from) || m.from < 0) throw new Error(`bad from tier for ${m.key}`);
        if (!Number.isInteger(m.to) || m.to < 0 || !Object.hasOwn(classes, m.to))
          throw new Error(`no class for tier ${m.to}`);
        const cls = classes[m.to];
        // Copies accept any real S3 class including STANDARD: plan() emits
        // warming moves back to tier 0 and they must apply. Lifecycle
        // Transitions are the narrower set (no STANDARD or REDUCED_REDUNDANCY)
        // — enforced in buildLifecycleRules, not here. Typos still fail here, not at AWS.
        if (!UPLOAD_CLASSES.has(cls)) throw new Error(`bad class for tier ${m.to}`);
        if (dryRun !== false) {
          out.push({ key: m.key, from: m.from, to: m.to, storageClass: cls, applied: false });
          continue;
        }
        await client.copyObject({
          Bucket: bucket,
          Key: m.key,
          CopySource: `${bucket}/${m.key.split('/').map(encodeURIComponent).join('/')}`,
          StorageClass: cls,
          MetadataDirective: 'COPY',
          TaggingDirective: 'COPY',
        });
        out.push({ key: m.key, from: m.from, to: m.to, storageClass: cls, applied: true });
      }
      return out;
    },
  };
}
