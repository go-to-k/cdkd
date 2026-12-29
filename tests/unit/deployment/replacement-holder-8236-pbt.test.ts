import fc from 'fast-check';
import { expect, it, vi } from 'vite-plus/test';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { createFirstThenDeleteOld } from '../../../src/deployment/deploy-engine/replacement/create-first.js';
import { replaceCreateFirst } from '../../../src/deployment/deploy-engine/update-replace/create-first.js';
import {
  deployStackRecordsView,
  getStackRecords,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { stackRecordHoldingKey } from '../../../src/provisioning/foreign-create-holder.js';
import type { ResourceState } from '../../../src/types/state.js';

// HolderScope, CdkdReplacementHolder.tla:64. Drive both replacement arms down
// to provider.create. Stop at its ownership read, before any cleanup delete.
const plans = ['ordinary', 'renamed', 'lost', 'retained', 'renamedRetained',
  'differentType', 'renamedDifferentType'] as const;

async function probe(plan: typeof plans[number], logicalId: string, currentResource: ResourceState,
  check: () => void) {
  const stop = new Error('probe complete');
  const provider = { create: async () => {
    await Promise.resolve();
    check();
    throw stop;
  } };
  const deps = {
    options: {},
    logger: { info: () => {} },
    replacementRun: {
      oldDeletedBeforeCreate: new Set(),
      noteAbandonedCreate: (_: string, fn: () => Promise<unknown>) => fn(),
    },
    guardedReplacementCreate: (_: unknown, fn: () => Promise<unknown>) => fn(),
    withRetry: (fn: () => Promise<unknown>) => fn(),
    secretsRun: () => ({ secretNameNeedles: new Map(), perResourceSecrets: new Map() }),
  };
  const input = {
    logicalId, currentResource, oldResourceType: currentResource.resourceType,
    resourceType: plan.toLowerCase().includes('differenttype') ? 'Custom::Other' : currentResource.resourceType,
    resolvedProps: {}, stackName: 'Stack',
  };
  const run = plan.startsWith('renamed')
    ? createFirstThenDeleteOld({} as never, deps as never, {
        ...input, createProvider: provider, createProps: {}, secrets: new Map(),
        retainOld: plan === 'renamedRetained',
      } as never)
    : replaceCreateFirst(deps as never, {
        ...input, replaceProvider: provider, replaceProps: {}, updateSecrets: new Map(),
        replaceDecision: { provisionedBy: 'sdk' },
        updateReplacePolicy: plan === 'retained' ? 'Retain' : 'Delete',
        lostWithParent: plan === 'lost' ? 'Parent' : undefined,
      } as never);
  await expect(run).rejects.toBe(stop);
}

it.each([
  ['AWS::EC2::SubnetNetworkAclAssociation', 'sdk', 'does not implement final snapshots', {}],
  // go-to-k/cdkd#8543: a record the Cloud Control hand-off cannot take.
  ['AWS::Neptune::DBCluster', 'cc-api', 'managed via the Cloud Control API route', { GlobalClusterIdentifier: 'g1' }],
] as const)('refuses a Snapshot on %s before dispatch without retrying', async (type, route, reason, properties) => {
  const create = vi.fn();
  const result = replaceCreateFirst({ options: {}, logger: { info: vi.fn() } } as never, {
    logicalId: 'Resource', oldResourceType: type, resourceType: type,
    currentResource: { resourceType: type, provisionedBy: route, physicalId: 'old', properties },
    updateReplacePolicy: 'Snapshot', replaceProvider: { create },
  } as never);
  const error = await result.catch((cause: unknown) => cause);
  expect(error).toMatchObject({ code: 'FINAL_SNAPSHOT_UNSUPPORTED', message: expect.stringContaining(reason) });
  expect(isMarkedNonRetryable(error)).toBe(true);
  expect(create).not.toHaveBeenCalled();
});

it('only the caller can match its still-owned old key during overlapping updates (#8236)', async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), fc.integer(), async (prefix, key) => {
    const record = (id: string) => ({
      resourceType: 'Custom::Resource', physicalId: prefix + id, properties: { Key: key },
      attributes: {}, dependencies: [],
    }) as ResourceState;
    const records = { A: record('a'), B: record('b'), Settled: record('s') };
    const view = deployStackRecordsView(records, records, new Set(), id => id !== 'Settled');
    const find = (id: string) => stackRecordHoldingKey(false,
      write => write.physicalId === prefix + id && write.properties?.['Key'] === String(key));
    await withStackRecords(view, async () => {
      for (const plan of plans) {
        await Promise.all((['A','B'] as const).map(id => probe(plan, id, records[id], () => {
          const own = plan === 'ordinary' || plan === 'renamed';
          expect(find(id.toLowerCase())).toBe(own ? id : undefined);
          expect(find(id === 'A' ? 'b' : 'a')).toBeUndefined();
          expect(find('s')).toBe('Settled');
          expect(find('outside')).toBeUndefined();
          expect([...getStackRecords()!.live()].map(([lid]) => lid)).toEqual(['Settled']);
          expect([...getStackRecords()!.survivors()].map(([lid]) => lid)).toEqual(['Settled']);
          withStackRecords(undefined, () => expect(find(id.toLowerCase())).toBeUndefined());
        })));
        expect(find('a')).toBeUndefined();
        expect(find('b')).toBeUndefined();
      }
    });
  }), { seed: Number(process.env['CDKD_PBT_SEED'] ?? 8236), numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 20) });
});
