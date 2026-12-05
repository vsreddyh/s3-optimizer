// S3 provider — executes tier moves via same-key CopyObject.
// Client is injected ({ copyObject }) so tests run offline; pass a real
// AWS SDK v3 S3Client wrapper in production. Tier ids map to S3 storage
// classes via tierClasses, e.g. { 0: 'STANDARD', 1: 'GLACIER_IR' }.
// Our engine only decides tier numbers — never Intelligent-Tiering.

export function createS3Provider({ client, bucket, tierClasses = { 0: 'STANDARD', 1: 'GLACIER_IR' } }) {
  if (!client || typeof client.copyObject !== 'function') throw new Error('bad client');
  if (!bucket || typeof bucket !== 'string') throw new Error('bad bucket');
  for (const [tier, cls] of Object.entries(tierClasses)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof cls !== 'string' || !cls) throw new Error(`bad class for tier ${tier}`);
  }
  return {
    bucket,
    tierClasses: { ...tierClasses },
    // moves: [{ key, bytes, from, to }] from plan(). dryRun lists actions
    // without calling S3. Returns [{ key, from, to, storageClass, applied }].
    async transition(moves, { dryRun = true } = {}) {
      if (!Array.isArray(moves)) throw new Error('bad moves');
      const out = [];
      for (const m of moves) {
        if (m == null || typeof m !== 'object') throw new Error('bad move entry');
        if (typeof m.key !== 'string' || !m.key) throw new Error('bad key');
        const cls = tierClasses[m.to];
        if (!cls) throw new Error(`no class for tier ${m.to}`);
        if (dryRun) {
          out.push({ key: m.key, from: m.from, to: m.to, storageClass: cls, applied: false });
          continue;
        }
        await client.copyObject({
          Bucket: bucket,
          Key: m.key,
          CopySource: `${bucket}/${m.key}`,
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
