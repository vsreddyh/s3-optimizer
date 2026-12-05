// S3 provider — executes tier moves via same-key CopyObject.
// Client is injected as { copyObject(params) } so tests run offline.
// A real AWS SDK v3 client has no .copyObject method — wrap it:
//   { copyObject: (p) => s3.send(new CopyObjectCommand(p)) }.
// Tier ids map to S3 storage classes via tierClasses,
// e.g. { 0: 'STANDARD', 1: 'GLACIER_IR' }.
// Our engine only decides tier numbers — never Intelligent-Tiering.

export function createS3Provider({ client, bucket, tierClasses = { 0: 'STANDARD', 1: 'GLACIER_IR' } } = {}) {
  if (!client || typeof client.copyObject !== 'function') throw new Error('bad client');
  if (typeof bucket !== 'string' || !bucket) throw new Error('bad bucket');
  if (tierClasses == null || typeof tierClasses !== 'object' || Array.isArray(tierClasses))
    throw new Error('bad tierClasses');
  for (const [tier, cls] of Object.entries(tierClasses)) {
    if (!/^(0|[1-9]\d*)$/.test(tier)) throw new Error(`bad tier ${tier}`);
    if (typeof cls !== 'string' || !cls) throw new Error(`bad class for tier ${tier}`);
  }
  const classes = { ...tierClasses };
  return {
    bucket,
    tierClasses: { ...classes },
    // moves: [{ key, bytes, from, to }] from plan().
    // Only an explicit dryRun:false applies writes — any other value
    // (missing, null, 0, "") stays dry, so mis-wired options can't write.
    // Non-atomic: applies in order and throws mid-way, returning nothing
    // on error — already-applied moves are not rolled back. Callers needing
    // resume must diff against a fresh analyze().
    // Returns [{ key, from, to, storageClass, applied }].
    async transition(moves, { dryRun = true } = {}) {
      if (!Array.isArray(moves)) throw new Error('bad moves');
      const out = [];
      for (const m of moves) {
        if (m == null || typeof m !== 'object') throw new Error('bad move entry');
        if (typeof m.key !== 'string' || !m.key) throw new Error('bad key');
        if (!Number.isInteger(m.to) || m.to < 0 || !Object.hasOwn(classes, m.to))
          throw new Error(`no class for tier ${m.to}`);
        const cls = classes[m.to];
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
