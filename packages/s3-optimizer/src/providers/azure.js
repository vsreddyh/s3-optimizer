// Azure Blob provider — mirrors the S3 provider shape so callers swap
// providers without changing pipeline code. Tier ids map to Blob access
// tiers via tierClasses, e.g. { 0: 'Hot', 1: 'Cool', 2: 'Archive' }.
// Client is injected so tests run offline:
//   { setBlobTier: (p) => blobClient.setAccessTier(p.tier),
//     setLifecyclePolicy: (p) => blobServiceClient.setProperties(...) }.
// Our engine only decides tier numbers — never Azure Smart Tiering.

// Azure Blob access tiers (upload + transition targets).
export const AZURE_TIERS = new Set(['Hot', 'Cool', 'Cold', 'Archive']);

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
// into one lifecycle rule each, plus always-on delete of incomplete
// multipart-equivalent (uncommitted blocks have no age rule in Azure;
// callers should abort via leases — documented, not silently skipped).
export function buildAzureLifecycle({ tierClasses, transitions = [], deleteAfterDays = null } = {}) {
  const classes = normalizeTierClasses(tierClasses);
  if (!Array.isArray(transitions)) throw new Error('bad transitions');
  if (deleteAfterDays !== null && deleteAfterDays !== undefined
    && (!Number.isInteger(deleteAfterDays) || deleteAfterDays < 1))
    throw new Error('bad deleteAfterDays');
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
  const ids = new Set();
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
    const id = `s3-optimizer-tier-${group.steps.map((s) => s.tier).join('-')}${group.prefix ? `-${group.prefix}` : ''}`;
    if (id.length > 255) throw new Error('rule ID exceeds 255 chars');
    if (ids.has(id)) throw new Error(`duplicate rule ID ${id}`);
    ids.add(id);
    rules.push({
      name: id,
      enabled: true,
      type: 'Lifecycle',
      definition: {
        filters: group.prefix ? { prefixMatch: [group.prefix] } : {},
        actions: {
          baseBlob: Object.fromEntries(group.steps.map((s) => [`tierTo${s.cls}`, { daysAfterModificationGreaterThan: s.days }])),
          ...(deleteAfterDays != null ? { delete: { daysAfterModificationGreaterThan: deleteAfterDays } } : {}),
        },
      },
    });
  }
  return rules;
}

export function createAzureProvider({ client, container, tierClasses = { 0: 'Hot', 1: 'Cool', 2: 'Archive' } } = {}) {
  if (!client || typeof client !== 'object' || Array.isArray(client)) throw new Error('bad client');
  if (typeof container !== 'string' || !container) throw new Error('bad container');
  const classes = normalizeTierClasses(tierClasses);
  return {
    container,
    tierClasses: { ...classes },
    // Only an explicit dryRun:false writes. Atomic per blob.
    async transition(moves, { dryRun = true } = {}) {
      if (typeof client.setBlobTier !== 'function') throw new Error('client cannot transition');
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
        await client.setBlobTier({ container, blob: m.key, tier: cls });
        out.push({ key: m.key, from: m.from, to: m.to, storageClass: cls, applied: true });
      }
      return out;
    },
    // Only an explicit dryRun:false writes. Single Put, atomic replace.
    // WARNING: replacing the management policy DELETES pre-existing rules
    // not included here.
    async setLifecycle(rules, { dryRun = true } = {}) {
      if (typeof client.setLifecyclePolicy !== 'function') throw new Error('client cannot set lifecycle');
      if (!Array.isArray(rules) || rules.length < 1) throw new Error('bad rules');
      for (const r of rules) {
        if (r == null || typeof r !== 'object' || typeof r.name !== 'string' || !r.name)
          throw new Error('bad rule entry');
        if (r.enabled !== true && r.enabled !== false) throw new Error('bad rule enabled');
      }
      if (dryRun !== false) return { container, rules, applied: false };
      await client.setLifecyclePolicy({ container, policy: { rules } });
      return { container, rules, applied: true };
    },
  };
}
