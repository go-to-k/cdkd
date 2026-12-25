/**
 * go-to-k/cdkd#9244: a replaced old copy is listed in `supersededResources` unless another record
 * of the stack names the same resource; a record of another type under the same id (a bucket's
 * policy, a queue's policy) only shares the id. Driven through every entry point that records an
 * old copy, over generated sets of other records. Property twin of `ForwardCopiesTracked` and
 * `NoForeignDelete` (specs/tla/superseded-entries/CdkdSupersededEntries.tla:217, :208): the
 * deferral never deletes inline, and the next deploy refuses a copy while any record holds its id.
 */
import fc from 'fast-check';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  deleteReplacedAfterCreate,
  recordSupersededForDeferral,
} from '../../../src/deployment/deploy-engine/replacement/delete-replaced.js';
import { deleteOldIdAfterDeploy } from '../../../src/deployment/deploy-engine/replacement/cleanup-old-id.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import { ACCESS_KEY_REFUSED_SKIP_REASON } from '../../../src/deployment/stack-access-keys.js';
import { supersededHolderOf, supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9244);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 200);

const OLD_ID = 'old-id';
const PLAIN = 'AWS::Lambda::WebFunctionRevision';
/** Equal ids name two resources when the functions differ. */
const PERMISSION = 'AWS::Lambda::Permission';
const ACCESS_KEY = 'AWS::IAM::AccessKey';
const CUSTOM = 'Custom::Thing';
const OTHER_TYPES = ['AWS::S3::BucketPolicy', 'AWS::SQS::QueuePolicy'] as const;

type Entry = 'core' | 'deferral' | 'inline-failure' | 'inline-access-key-skip' | 'custom-old-id';

const SUBJECT_TYPES: Record<Entry, readonly string[]> = {
  core: [PLAIN, PERMISSION],
  deferral: [PLAIN, PERMISSION],
  'inline-failure': [PLAIN, PERMISSION],
  'inline-access-key-skip': [ACCESS_KEY],
  'custom-old-id': [CUSTOM],
};

interface Other {
  sameType: boolean;
  otherType: (typeof OTHER_TYPES)[number];
  sharesId: boolean;
  functionName: 'fn-a' | 'fn-b';
}

const otherArb: fc.Arbitrary<Other> = fc.record({
  sameType: fc.boolean(),
  otherType: fc.constantFrom(...OTHER_TYPES),
  sharesId: fc.boolean(),
  functionName: fc.constantFrom('fn-a' as const, 'fn-b' as const),
});

const caseArb = fc
  .constantFrom<Entry>('core', 'deferral', 'inline-failure', 'inline-access-key-skip', 'custom-old-id')
  .chain((entry) =>
    fc.record({
      entry: fc.constant(entry),
      subjectType: fc.constantFrom(...SUBJECT_TYPES[entry]),
      others: fc.array(otherArb, { maxLength: 3 }),
    })
  );

function record(physicalId: string, resourceType: string, functionName: string): ResourceState {
  return {
    physicalId,
    resourceType,
    properties: { FunctionName: functionName },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  } as ResourceState;
}

/** Written from the issue, not from `namesSameResource`. */
function namesSameResource(subject: ResourceState, other: ResourceState): boolean {
  if (other.physicalId !== subject.physicalId || other.resourceType !== subject.resourceType) {
    return false;
  }
  return !(
    subject.resourceType === PERMISSION &&
    subject.properties['FunctionName'] !== other.properties['FunctionName']
  );
}

const quiet = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

async function recordOldCopy(
  entry: Entry,
  subject: ResourceState,
  resources: Record<string, ResourceState>,
  host: Pick<StackState, 'supersededResources'>
): Promise<ResourceProvider> {
  const run = new ReplacementRunState();
  run.supersededHost = host;
  run.deferredReplacedDeletes = new Map();
  const deps = {
    options: {},
    providerRegistry: () => ({}),
    stackRegion: 'us-east-1',
    logger: quiet,
    secretsRun: () => new SecretsRunState(),
    deployStateResources: () => resources,
    interrupted: () => false,
    inlinePolicyClaimedFor: () => undefined,
  } as never;
  const provider = {
    delete: vi.fn(async () => {
      if (entry === 'inline-access-key-skip') {
        return { outcome: 'skipped' as const, reason: ACCESS_KEY_REFUSED_SKIP_REASON };
      }
      throw Object.assign(new Error('ResourceInUseException: the old copy is in use'), {
        name: 'ResourceInUseException',
      });
    }),
  } as unknown as ResourceProvider;
  if (entry === 'core') {
    recordSupersededForDeferral(run, deps, 'Subject', subject, {
      updateReplacePolicy: undefined,
      finalSnapshotIdentifier: undefined,
      noEchoDeleteValues: undefined,
      inlinePolicyClaimed: undefined,
    });
    return provider;
  }
  if (entry === 'custom-old-id') {
    await deleteOldIdAfterDeploy(run, deps, {
      logicalId: 'Subject',
      oldResource: subject,
      deleteProvider: provider,
      deleteProvisionedBy: 'sdk',
      updateReplacePolicy: undefined,
      secrets: new Map(),
      noEchoDeleteValues: async () => undefined,
    });
    return provider;
  }
  await deleteReplacedAfterCreate(
    run,
    deps,
    'Subject',
    subject.resourceType,
    subject,
    provider,
    subject.properties,
    undefined,
    // Snapshot on a type with no snapshot keeps the delete inline, where a failure records it.
    entry === 'deferral' ? undefined : 'Snapshot',
    new Map(),
    'sdk'
  );
  return provider;
}

describe('a replaced old copy is recorded unless a record names the same resource (go-to-k/cdkd#9244)', () => {
  it('records it exactly when no other record names the same resource, and the next deploy refuses it while any record holds the id', async () => {
    const reached = new Map<string, number>();
    await fc.assert(
      fc.asyncProperty(caseArb, async ({ entry, subjectType, others }) => {
        const subject = record(OLD_ID, subjectType, 'fn-a');
        const resources: Record<string, ResourceState> = {
          Subject: record('new-id', subjectType, 'fn-a'),
        };
        others.forEach((o, i) => {
          resources[`Other${i}`] = record(
            o.sharesId ? OLD_ID : `other-${i}`,
            o.sameType ? subjectType : o.otherType,
            o.functionName
          );
        });
        const host: Pick<StackState, 'supersededResources'> = {};

        const provider = await recordOldCopy(entry, subject, resources, host);

        const othersOnly = Object.entries(resources).filter(([id]) => id !== 'Subject');
        const named = othersOnly.some(([, r]) => namesSameResource(subject, r));
        const sharedByOtherType = othersOnly.some(
          ([, r]) => r.physicalId === OLD_ID && r.resourceType !== subjectType
        );
        const rows = supersededResourcesOf(host);
        expect(rows.map((r) => `${r.logicalId}:${r.state.physicalId}`)).toEqual(
          named ? [] : ['Subject:old-id']
        );
        const sameTypeOther = othersOnly.some(
          ([, r]) => r.physicalId === OLD_ID && r.resourceType === subjectType && !namesSameResource(subject, r)
        );
        const shape = `${entry}/${
          named ? 'named' : sameTypeOther ? 'sameTypeOther' : sharedByOtherType ? 'shared' : 'free'
        }`;
        if (entry === 'deferral') expect(provider.delete).not.toHaveBeenCalled();
        reached.set(shape, (reached.get(shape) ?? 0) + 1);

        for (const row of rows) {
          // A recorded copy has no record of the same resource, so only another type can hold it.
          expect(supersededHolderOf(row, resources) !== undefined).toBe(sharedByOtherType);
          // The other records move off the id (their reference follows the replacement).
          const moved = Object.fromEntries(
            Object.entries(resources).map(([id, r]) => [
              id,
              id === 'Subject' ? r : { ...r, physicalId: `${r.physicalId}-moved` },
            ])
          );
          expect(supersededHolderOf(row, moved)).toBeUndefined();
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    // Each entry point met a free id, an id shared with another type and a record of the same resource.
    for (const entry of ['core', 'deferral', 'inline-failure', 'inline-access-key-skip', 'custom-old-id']) {
      expect(reached.get(`${entry}/free`) ?? 0).toBeGreaterThan(0);
      expect(reached.get(`${entry}/shared`) ?? 0).toBeGreaterThan(0);
      expect(reached.get(`${entry}/named`) ?? 0).toBeGreaterThan(0);
    }
    // A same-type record sharing the id that names another resource (a permission on another function).
    for (const entry of ['core', 'deferral', 'inline-failure']) {
      expect(reached.get(`${entry}/sameTypeOther`) ?? 0).toBeGreaterThan(0);
    }
  });
});
