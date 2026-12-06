import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAzureProvider, buildAzureLifecycle, AZURE_TIERS } from '../src/providers/azure.js';

function mockClient() {
  const tiers = [];
  const policies = [];
  return {
    tiers, policies,
    async setBlobTier(p) { tiers.push(p); return {}; },
    async setLifecyclePolicy(p) { policies.push(p); return {}; },
  };
}

const moves = [{ key: 'a', bytes: 10, from: 0, to: 1 }];

test('azure tiers allowlisted, tier 0 is Hot', () => {
  assert.ok(AZURE_TIERS.has('Hot') && AZURE_TIERS.has('Archive'));
  assert.throws(() => createAzureProvider({ client: mockClient() }), /bad container/);
  assert.throws(() => createAzureProvider({ client: null, container: 'c' }), /bad client/);
  assert.throws(() => createAzureProvider({ client: mockClient(), container: 'c', tierClasses: { 0: 'Cool' } }), /tier 0 is always Hot/);
  assert.throws(() => createAzureProvider({ client: mockClient(), container: 'c', tierClasses: { 0: 'Hot', 1: 'Nope' } }), /bad class/);
});

test('azure transition dryRun and apply', async () => {
  const client = mockClient();
  const az = createAzureProvider({ client, container: 'c' });
  const dry = await az.transition(moves);
  assert.deepEqual(dry[0], { key: 'a', from: 0, to: 1, storageClass: 'Cool', applied: false });
  assert.equal(client.tiers.length, 0);
  const live = await az.transition(moves, { dryRun: false });
  assert.equal(live[0].applied, true);
  assert.deepEqual(client.tiers[0], { container: 'c', blob: 'a', tier: 'Cool', rehydratePriority: 'Standard' });
  await assert.rejects(() => az.transition([{ key: 'a', from: 0, to: 9 }], { dryRun: false }), /no class/);
  await assert.rejects(() => az.transition([{ key: 'a', from: 0, to: 1 }, { key: 'a', from: 0, to: 1 }], { dryRun: false }), /duplicate move/);
});

test('azure builder groups tiers and validates', () => {
  const rules = buildAzureLifecycle({
    tierClasses: { 0: 'Hot', 1: 'Cool', 2: 'Archive' },
    transitions: [{ tier: 2, days: 60 }, { tier: 1, days: 30 }],
  });
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].definition.actions.baseBlob.tierToCool, { daysAfterModificationGreaterThan: 30 });
  assert.deepEqual(rules[0].definition.actions.baseBlob.tierToArchive, { daysAfterModificationGreaterThan: 60 });
  assert.equal(rules[0].name, 's3-optimizer-tier-1-2');
  assert.throws(() => buildAzureLifecycle({ tierClasses: { 0: 'Hot' }, transitions: [{ tier: 1, days: 1 }] }), /bad transition tier/);
  assert.throws(() => buildAzureLifecycle({ tierClasses: { 0: 'Hot', 1: 'Cool' }, transitions: [{ tier: 1, days: 30 }, { tier: 1, days: 60 }] }), /duplicate tier/);
  assert.throws(() => buildAzureLifecycle({
    tierClasses: { 0: 'Hot', 1: 'Hot' }, transitions: [{ tier: 1, days: 30 }],
  }), /tierToHot needs Premium/);
  assert.throws(() => buildAzureLifecycle({
    tierClasses: { 0: 'Hot', 1: 'Archive', 2: 'Cool' },
    transitions: [{ tier: 1, days: 30 }, { tier: 2, days: 60 }],
  }), /warming transition/);
  assert.throws(() => buildAzureLifecycle({
    tierClasses: { 0: 'Hot', 1: 'Cool' },
    transitions: [{ tier: 1, days: 30, prefix: 'a/b' }, { tier: 1, days: 30, prefix: 'a-b' }],
  }), /duplicate rule ID/);
  const withDelete = buildAzureLifecycle({
    tierClasses: { 0: 'Hot', 1: 'Cool' }, transitions: [{ tier: 1, days: 30 }], deleteAfterDays: 365,
  });
  assert.deepEqual(withDelete[0].definition.actions.baseBlob.delete, { daysAfterModificationGreaterThan: 365 });
});

test('azure setLifecycle validates and applies', async () => {
  const client = mockClient();
  const az = createAzureProvider({ client, container: 'c' });
  const rules = buildAzureLifecycle({ tierClasses: { 0: 'Hot', 1: 'Cool' }, transitions: [{ tier: 1, days: 30 }] });
  const dry = await az.setLifecycle(rules);
  assert.equal(dry.applied, false);
  assert.equal(client.policies.length, 0);
  const live = await az.setLifecycle(rules, { dryRun: false });
  assert.equal(live.applied, true);
  assert.deepEqual(client.policies[0], { container: 'c', policy: { rules } });
  await assert.rejects(() => az.setLifecycle([], { dryRun: false }), /bad rules/);
  await assert.rejects(() => az.setLifecycle([{ name: '' }], { dryRun: false }), /bad rule/);
  await assert.rejects(() => az.setLifecycle([{ name: 'x', enabled: true }], { dryRun: false }), /bad rule definition/);
  await assert.rejects(() => az.setLifecycle([{
    name: 'x', enabled: true, definition: { filters: { blobTypes: ['blockBlob'] }, actions: { baseBlob: {} } },
  }], { dryRun: false }), /no action/);
  await assert.rejects(() => az.setLifecycle([{
    name: 'x', enabled: true,
    definition: { filters: { blobTypes: ['blockBlob'] }, actions: { baseBlob: { tierToCool: { daysAfterModificationGreaterThan: 0 } } } },
  }], { dryRun: false }), /bad rule tier action/);
  await assert.rejects(() => az.setLifecycle([{
    name: 'x', enabled: true,
    definition: { filters: {}, actions: { baseBlob: {} } },
  }], { dryRun: false }), /bad rule filters/);
});

test('rehydratePriority validated and forwarded', async () => {
  const client = mockClient();
  const az = createAzureProvider({ client, container: 'c' });
  await assert.rejects(() => az.transition(moves, { dryRun: false, rehydratePriority: 'Fast' }), /bad rehydratePriority/);
  await az.transition(moves, { dryRun: false, rehydratePriority: 'High' });
  assert.equal(client.tiers[0].rehydratePriority, 'High');
});
