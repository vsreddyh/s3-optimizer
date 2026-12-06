// Azure Blob provider — same engine + dryRun semantics as the S3 provider,
// different surface: no put() here (uploads go through the S3 path or a
// future Azure uploader), `container` instead of `bucket`, Azure rule and
// policy shapes instead of S3 lifecycle XML. Callers must branch on the
// provider for uploads and rule construction; analyze/plan/report output
// is provider-agnostic. Tier ids map to Blob access tiers via tierClasses,
// e.g. { 0: 'Hot', 1: 'Cool', 2: 'Archive' }.
// Client is injected so tests run offline; wrap the real JS SDK:
//   { setBlobTier: ({ container, blob, tier, rehydratePriority }) =>
//       blobServiceClient.getContainerClient(container)
//         .getBlockBlobClient(blob).setAccessTier(tier, { rehydratePriority }),
//     setLifecyclePolicy: ({ container, policy }) =>
//       new StorageManagementClient(cred, subId).managementPolicies
//         .createOrUpdate(resourceGroup, account, 'default', { policy }) }.
// Our engine only decides tier numbers — never Azure Smart Tiering.

// Azure Blob access tiers valid as lifecycle transition targets.
// No Hot: tierToHot only works on Premium Block Blob accounts.
const TRANSITION_CLASSES = new Set(['Cool', 'Cold', 'Archive']);
// All classes the provider accepts (tier 0 is always Hot).
export const AZURE_TIERS = new Set(['Hot', 'Cool', 'Cold', 'Archive']);

const HOTNESS = { Hot: 0, Cool: 1, Cold: 2, Archive: 3 };

export function normalizeTierClasses(tierClasses) {
  if (tierClasses == null || typeof tierClasses !== 'object' || Array.isArray(tierClasses))
    throw new Error('bad tierClasses');
  const merged = { 0: 'Hot', ...tierClasses };
  for (const [tier, cls] of Object.entries(merged)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof cls !== 'string' || !AZURE_TIERS.has(cls)) throw new Error(`bad class for tier ${tier}`);
  }
  if (merged[0] !== 'Hot') throw new Error('tier 0 is always Hot');
  return merged;
}

// Pure builder: transitions: [{ tier, days, prefix? }] grouped by prefix
// into one rule each. tierTo* steps must cool monotonically (Hot->Cool->
// Cold->Archive); warming throws. Prefixes are blob paths scoped under
// `container` (required when any transition has a prefix): the emitted
// prefixMatch is `container/prefix`, since Azure requires the container
// name up front. Rules WITHOUT a prefix apply account-wide — pass
// accountWide:true to acknowledge that blast radius, otherwise throws.
// deleteAfterDays is OPT-IN (default off) and must exceed the last tier
// step, since delete is evaluated independently and would otherwise wipe
// data before it ever tiers. There is no uncommitted-block cleanup —
// Azure has no age rule for uncommitted blocks, abort those via leases.
export function buildAzureLifecycle({ tierClasses, transitions = [], deleteAfterDays = null, container = null, accountWide = false } = {}) {
  const classes = normalizeTierClasses(tierClasses);
  if (!Array.isArray(transitions)) throw new Error('bad transitions');
  if (deleteAfterDays !== null && deleteAfterDays !== undefined
    && (!Number.isInteger(deleteAfterDays) || deleteAfterDays < 1))
    throw new Error('bad deleteAfterDays');
  if (typeof container !== 'string' && container !== null) throw new Error('bad container');
  const seen = new Set();
  const byFilter = new Map();
  for (const t of transitions) {
    if (t == null || typeof t !== 'object') throw new Error('bad transition entry');
    if (!Number.isInteger(t.tier) || t.tier < 1 || !Object.hasOwn(classes, t.tier))
      throw new Error(`bad transition tier ${t?.tier}`);
    const cls = classes[t.tier];
    if (!TRANSITION_CLASSES.has(cls))
      throw new Error(`bad class for tier ${t.tier} (tierToHot needs Premium)`);
    if (!Number.isInteger(t.days) || t.days < 1) throw new Error('bad transition days');
    if (t.prefix !== undefined && (typeof t.prefix !== 'string' || !t.prefix))
      throw new Error('bad transition prefix');
    const dupKey = `${t.prefix ?? ''}|${t.tier}|${t.days}`;
    if (seen.has(dupKey)) throw new Error('duplicate transition');
    seen.add(dupKey);
    const fkey = t.prefix ?? '';
    if (!byFilter.has(fkey)) byFilter.set(fkey, { prefix: t.prefix, steps: [] });
    byFilter.get(fkey).steps.push({ tier: t.tier, days: t.days, cls });
  }
  let maxDays = 0;
  for (const group of byFilter.values()) for (const s of group.steps) maxDays = Math.max(maxDays, s.days);
  if (deleteAfterDays != null && deleteAfterDays <= maxDays)
    throw new Error('deleteAfterDays must exceed the last tier step');
  const rules = [];
  const ids = new Set();
  for (const [fkey, group] of byFilter) {
    if (group.prefix && !container) throw new Error('prefix transitions need container');
    if (!group.prefix && !accountWide) throw new Error('account-wide rule needs accountWide:true');
    group.steps.sort((a, b) => a.days - b.days);
    const days = group.steps.map((s) => s.days);
    if (new Set(days).size !== days.length) throw new Error(`duplicate days for filter ${fkey || '(all)'}`);
    const tiers = group.steps.map((s) => s.tier);
    if (new Set(tiers).size !== tiers.length) throw new Error(`duplicate tier for filter ${fkey || '(all)'}`);
    for (let i = 1; i < group.steps.length; i++) {
      if (HOTNESS[group.steps[i].cls] <= HOTNESS[group.steps[i - 1].cls])
        throw new Error(`warming transition for filter ${fkey || '(all)'}`);
    }
    const rawId = `s3-optimizer-tier-${group.steps.map((s) => s.tier).join('-')}${group.prefix ? `-${group.prefix}` : ''}`;
    const id = rawId.replace(/[^A-Za-z0-9-]/g, '-');
    if (id.length > 255) throw new Error('rule ID exceeds 255 chars');
    if (ids.has(id)) throw new Error(`duplicate rule ID ${id}`);
    ids.add(id);
    rules.push({
      name: id,
      enabled: true,
      type: 'Lifecycle',
      definition: {
        filters: {
          blobTypes: ['blockBlob'],
          ...(group.prefix ? { prefixMatch: [`${container}/${group.prefix}`] } : {}),
        },
        actions: {
          baseBlob: {
            ...Object.fromEntries(group.steps.map((s) => [`tierTo${s.cls}`, { daysAfterModificationGreaterThan: s.days }])),
            ...(deleteAfterDays != null ? { delete: { daysAfterModificationGreaterThan: deleteAfterDays } } : {}),
          },
        },
      },
    });
  }
  return rules;
}

const REHYDRATE = new Set(['Standard', 'High']);

export function createAzureProvider({ client, container, tierClasses = { 0: 'Hot', 1: 'Cool', 2: 'Archive' } } = {}) {
  if (!client || typeof client !== 'object' || Array.isArray(client)) throw new Error('bad client');
  if (typeof container !== 'string' || !container) throw new Error('bad container');
  const classes = normalizeTierClasses(tierClasses);
  return {
    container,
    tierClasses: { ...classes },
    // Only an explicit dryRun:false writes. Non-atomic batch like the S3
    // provider: applies in order and throws mid-way, leaving earlier blobs
    // moved — callers needing resume must diff against a fresh analyze().
    // rehydratePriority ('Standard' default, 'High' to pay for speed) only
    // matters when warming out of Archive; cooling ignores it.
    // applied:true on an Archive source means rehydration INITIATED, not
    // completed — poll blob properties until the tier settles.
    async transition(moves, { dryRun = true, rehydratePriority = 'Standard' } = {}) {
      if (typeof client.setBlobTier !== 'function') throw new Error('client cannot transition');
      if (!REHYDRATE.has(rehydratePriority)) throw new Error('bad rehydratePriority');
      if (!Array.isArray(moves)) throw new Error('bad moves');
      const seen = new Set();
      const out = [];
      for (const m of moves) {
        if (m == null || typeof m !== 'object') throw new Error('bad move entry');
        if (typeof m.key !== 'string' || !m.key) throw new Error('bad key');
        if (seen.has(m.key)) throw new Error(`duplicate move for ${m.key}`);
        seen.add(m.key);
        if (!Number.isInteger(m.from) || m.from < 0) throw new Error(`bad from tier for ${m.key}`);
        if (!Number.isInteger(m.to) || m.to < 0 || !Object.hasOwn(classes, m.to))
          throw new Error(`no class for tier ${m.to}`);
        const cls = classes[m.to];
        if (dryRun !== false) {
          out.push({ key: m.key, from: m.from, to: m.to, storageClass: cls, applied: false });
          continue;
        }
        await client.setBlobTier({ container, blob: m.key, tier: cls, rehydratePriority });
        out.push({ key: m.key, from: m.from, to: m.to, storageClass: cls, applied: true });
      }
      return out;
    },
    // remove(): batch delete by key. Takes string keys — map selector output
    // first: remove(expired.map((e) => e.key), { dryRun: false }).
    // Only an explicit dryRun:false writes, one deleteBlob call per key
    // (Azure has no batch delete). Non-atomic like transition(): throws
    // mid-way leaving earlier blobs deleted. Empty list returns [] without
    // calling the client. Throws before any write on bad/duplicate keys.
    async remove(keys, { dryRun = true } = {}) {
      if (typeof client.deleteBlob !== 'function') throw new Error('client cannot remove');
      if (!Array.isArray(keys)) throw new Error('bad keys');
      const seen = new Set();
      for (const k of keys) {
        if (typeof k !== 'string' || !k) throw new Error('bad key');
        if (seen.has(k)) throw new Error(`duplicate key ${k}`);
        seen.add(k);
      }
      const out = [];
      for (const k of keys) {
        if (dryRun !== false) {
          out.push({ key: k, applied: false });
          continue;
        }
        await client.deleteBlob({ container, blob: k });
        out.push({ key: k, applied: true });
      }
      return out;
    },
    // Only an explicit dryRun:false writes. Single Put, atomic replace.
    // WARNING: the management policy is ACCOUNT-wide — replacing it DELETES
    // pre-existing rules not included here, including rules for OTHER
    // containers. The container label on the wrapper call is routing info
    // only; scope comes from each rule's prefixMatch.
    async setLifecycle(rules, { dryRun = true } = {}) {
      if (typeof client.setLifecyclePolicy !== 'function') throw new Error('client cannot set lifecycle');
      if (!Array.isArray(rules) || rules.length < 1) throw new Error('bad rules');
      for (const r of rules) {
        if (r == null || typeof r !== 'object' || typeof r.name !== 'string' || !r.name)
          throw new Error('bad rule entry');
        if (r.enabled !== true && r.enabled !== false) throw new Error('bad rule enabled');
        const d = r.definition;
        if (d == null || typeof d !== 'object') throw new Error('bad rule definition');
        const f = d.filters;
        if (f == null || typeof f !== 'object' || Array.isArray(f))
          throw new Error('bad rule filters');
        if (!Array.isArray(f.blobTypes) || f.blobTypes.length < 1
          || f.blobTypes.some((t) => t !== 'blockBlob' && t !== 'appendBlob'))
          throw new Error('bad rule blobTypes');
        if (f.prefixMatch !== undefined) {
          if (!Array.isArray(f.prefixMatch) || f.prefixMatch.length < 1
            || f.prefixMatch.some((p) => typeof p !== 'string' || !p))
            throw new Error('bad rule prefixMatch');
        }
        const a = d.actions;
        if (a == null || typeof a !== 'object' || typeof a.baseBlob !== 'object' || a.baseBlob === null)
          throw new Error('bad rule actions');
        const allowTiering = f.blobTypes.includes('blockBlob');
        for (const [k, v] of Object.entries(a.baseBlob)) {
          if (k === 'delete') {
            if (v == null || typeof v !== 'object' || !Number.isInteger(v.daysAfterModificationGreaterThan) || v.daysAfterModificationGreaterThan < 1)
              throw new Error('bad rule delete action');
            continue;
          }
          if (!/^tierTo(Cool|Cold|Archive)$/.test(k)) throw new Error(`bad rule action ${k}`);
          if (!allowTiering) throw new Error('tier actions need blockBlob');
          if (v == null || typeof v !== 'object' || !Number.isInteger(v.daysAfterModificationGreaterThan) || v.daysAfterModificationGreaterThan < 1)
            throw new Error('bad rule tier action');
        }
        if (r.type !== 'Lifecycle') throw new Error('bad rule type');
        if (Object.keys(a.baseBlob).length < 1) throw new Error('rule has no action');
      }
      if (dryRun !== false) return { container, rules, applied: false };
      await client.setLifecyclePolicy({ container, policy: { rules } });
      return { container, rules, applied: true };
    },
  };
}
