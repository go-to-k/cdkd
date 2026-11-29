/**
 * go-to-k/cdkd#7269 (a recurrence of #2566): every AWS read a pre-flight guard
 * bases a verdict on, iterated over one input space. Each entry point is run
 * with its read programmed four ways:
 *
 * - `ok`        answers: the answered verdict, one call.
 * - `once`      throttled once, then answers: the SAME answered verdict, two
 *               calls. This is the defect: before #7269 a single throttle was
 *               the refusing / unverified verdict.
 * - `forever`   throttled on every attempt: the guard's existing refusal,
 *               after the bounded retry.
 * - `other`     a non-throttle failure: the existing refusal, ONE call (no
 *               retry for anything that is not a throttle).
 *
 * Remove the retry at any site and its `once` case fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const ledger = vi.hoisted(() => ({
  recorded: new Map<string, { resourceType: string; name: string; firstSentAt: number }>(),
}));
vi.mock('../../../src/provisioning/providers/create-token-ledger.js', () => ({
  recordedAdoptingCreates: vi.fn(async () => ledger.recorded),
  recordAdoptingCreates: vi.fn(async () => undefined),
  settleAdoptingCreates: vi.fn(async () => undefined),
  noteAbandonedRun: vi.fn(async () => true),
  ledgerAbandonedAt: vi.fn(async () => undefined),
}));

import {
  GUARD_READ_MAX_THROTTLE_RETRIES,
  guardReadRetryDelays,
} from '../../../src/deployment/guard-read-retry.js';
import {
  GeneratedNameGuard,
  type GeneratedNameGuardInput,
} from '../../../src/deployment/generated-name-guard.js';
import { verifyRestoreSourceIdentity } from '../../../src/deployment/restore-source-identity.js';
import { probeReplacedSurvivor } from '../../../src/deployment/rollback-executor/replaced-survivor.js';
import { readResourceIdentity } from '../../../src/deployment/rollback-executor/orphan-identity.js';
import { planOrphanAdoption } from '../../../src/deployment/orphan-adoption.js';
import { listOwnedBucket, probeBucketRegion } from '../../../src/provisioning/providers/s3-bucket/adopt.js';
import { explicitNamePropertyFor } from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, StackOrphanRecord } from '../../../src/types/state.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';

type Mode = 'ok' | 'once' | 'forever' | 'other';
const MODES: readonly Mode[] = ['ok', 'once', 'forever', 'other'];

const throttle = (): Error =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $metadata: { httpStatusCode: 400 },
  });
const otherFailure = (): Error =>
  Object.assign(new Error('internal'), {
    name: 'InternalFailure',
    $metadata: { httpStatusCode: 500 },
  });

/** A read answering `answer` after the failures `mode` asks for. */
function programmed<T>(mode: Mode, answer: () => T) {
  let calls = 0;
  return vi.fn(async (..._args: unknown[]) => {
    calls++;
    if (mode === 'other') throw otherFailure();
    if (mode === 'forever' || (mode === 'once' && calls === 1)) throw throttle();
    return answer();
  });
}

const expectedCalls: Record<Mode, number> = {
  ok: 1,
  once: 2,
  forever: GUARD_READ_MAX_THROTTLE_RETRIES + 1,
  other: 1,
};

// ---- the generated-name guard (#4705) --------------------------------------

const QUEUE = 'AWS::SQS::Queue';
const URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/gen-A';
const KEPT_AT = Date.parse('2026-09-01T00:00:00Z');

const createA: ResourceChange = {
  logicalId: 'A',
  changeType: 'CREATE',
  resourceType: QUEUE,
  desiredProperties: {},
};

function guardInput(
  provider: Record<string, unknown>,
  extra: Partial<GeneratedNameGuardInput> = {}
): GeneratedNameGuardInput {
  return {
    stackName: 'App',
    region: 'us-east-1',
    changes: [createA],
    providerFor: () => ({
      provider: {
        generatedCreateName: () => 'gen-A',
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        ...provider,
      } as unknown as ResourceProvider,
      provisionedBy: 'sdk',
    }),
    records: {},
    orphans: undefined,
    loadJournal: async () => null,
    loadRetained: async () => null,
    accountInfo: async () => ({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
    timing: { cooldownMs: 0 },
    ...extra,
  };
}

const guardVerdict = async (input: GeneratedNameGuardInput): Promise<string> =>
  (await GeneratedNameGuard.start(input)!.verdict('A')!).kind;

// ---- the rollback survivor probe (#2631 / #6655) ----------------------------

function survivorScope(oldType: string, provider: Record<string, unknown>, attributes = {}) {
  const op = {
    logicalId: 'Old',
    changeType: 'UPDATE',
    resourceType: oldType,
    provisionedBy: 'sdk',
    physicalId: 'new-id',
    previousState: {
      physicalId: 'old-id',
      resourceType: oldType,
      properties: {},
      attributes,
      dependencies: [],
      provisionedBy: 'sdk',
    },
    oldResourceRetained: false,
    oldResourceMaySurvive: 'kept',
  } as unknown as CompletedOperation;
  return {
    op,
    ctx: {
      region: 'us-east-1',
      logger: {} as never,
      providerRegistry: {
        getProviderFor: () => ({ provider }),
        getProvider: () => provider,
      } as never,
    },
    secrets: new Map(),
    isInterrupted: undefined,
  };
}

// ---- orphan re-adoption (#6655) ---------------------------------------------

const ROLE = 'AWS::IAM::Role';
const RECORDED_ROLE_ID = 'AROARECORDED0001';

async function adoption(provider: Record<string, unknown>): Promise<string> {
  const record: StackOrphanRecord = {
    logicalId: 'KeptRole',
    orphanedAt: 1,
    state: {
      physicalId: 'cdkd-sandbox-KeptRole',
      resourceType: ROLE,
      properties: {},
      attributes: { RoleId: RECORDED_ROLE_ID },
      deletionPolicy: 'Retain',
    },
  };
  const outcome = await planOrphanAdoption({
    records: [record],
    managedLogicalIds: new Set(),
    template: {
      Resources: { KeptRole: { Type: ROLE, Properties: {} } },
    } as CloudFormationTemplate,
    stackName: 'MyStack',
    region: 'us-east-1',
    getProvider: () => provider as unknown as ResourceProvider,
    nameProperties: (t) => {
      const real = explicitNamePropertyFor(t);
      return real === undefined ? [] : [real];
    },
    readSiblingClaims: async () => new Set<string>(),
    logger: { debug: vi.fn() },
  });
  if (Object.keys(outcome.adopted).length === 0) return 'not adopted';
  return outcome.warnings.length === 0 ? 'adopted' : 'adopted unverified';
}

/**
 * One guard read entry point: `run` drives the guard with `read` in place of
 * its AWS read and returns the verdict as text.
 */
interface EntryPoint {
  name: string;
  run(mode: Mode): Promise<{ verdict: string; calls: number }>;
  answered: string;
  refused: string;
}

function entry(
  name: string,
  answered: string,
  refused: string,
  drive: (read: ReturnType<typeof programmed>, mode: Mode) => Promise<string>,
  answer: () => unknown
): EntryPoint {
  return {
    name,
    answered,
    refused,
    run: async (mode) => {
      const read = programmed(mode, answer);
      const verdict = await drive(read, mode);
      return { verdict, calls: read.mock.calls.length };
    },
  };
}

const ENTRY_POINTS: EntryPoint[] = [
  entry(
    'generated-name lookup, batch (lookupNames)',
    'free',
    'failed',
    (read) => guardVerdict(guardInput({ lookupNames: read })),
    () => new Map()
  ),
  entry(
    'generated-name lookup, per name (import)',
    'free',
    'failed',
    (read) => guardVerdict(guardInput({ import: read })),
    () => null
  ),
  entry(
    'generated-name license by a kept resource (holderCreatedAt)',
    'licensed',
    'failed',
    (read) =>
      guardVerdict(
        guardInput(
          { lookupNames: async () => new Map([['gen-A', URL]]), holderCreatedAt: read },
          {
            loadRetained: async () => [
              { logicalId: 'A', resourceType: QUEUE, physicalId: URL, keptAt: KEPT_AT },
            ],
          }
        )
      ),
    () => KEPT_AT - 86_400_000
  ),
  entry(
    "generated-name license by this stack's intent (holderCreatedAt)",
    'licensed',
    'failed',
    async (read) => {
      ledger.recorded = new Map([
        ['A', { resourceType: QUEUE, name: 'gen-A', firstSentAt: KEPT_AT }],
      ]);
      return guardVerdict(
        guardInput({ lookupNames: async () => new Map([['gen-A', URL]]), holderCreatedAt: read })
      );
    },
    () => KEPT_AT + 1_000
  ),
  entry(
    'restore source identity, DB cluster (import)',
    'verified',
    'refused',
    (read) =>
      verifyRestoreSourceIdentity({
        resourceType: 'AWS::RDS::DBCluster',
        logicalId: 'Db',
        physicalId: 'db-cluster',
        properties: { SourceDbClusterResourceId: 'cluster-SOURCE' },
        attributes: {},
        stackName: 'App',
        region: 'us-east-1',
        provider: () => ({ import: read }) as unknown as ResourceProvider,
      }).then(
        () => 'verified',
        () => 'refused'
      ),
    () => ({ physicalId: 'db-cluster', attributes: { DBClusterResourceId: 'cluster-LIVE' } })
  ),
  entry(
    'restore source identity, DB instance (resourceIdentity)',
    'verified',
    'refused',
    (read) =>
      verifyRestoreSourceIdentity({
        resourceType: 'AWS::RDS::DBInstance',
        logicalId: 'Db',
        physicalId: 'db-instance',
        properties: { SourceDbiResourceId: 'db-SOURCE' },
        attributes: {},
        stackName: 'App',
        region: 'us-east-1',
        provider: () => ({ resourceIdentity: read }) as unknown as ResourceProvider,
      }).then(
        () => 'verified',
        () => 'refused'
      ),
    () => 'db-LIVE'
  ),
  entry(
    'rollback survivor existence (readCurrentState)',
    'identity-unverified',
    'unknown',
    (read) =>
      probeReplacedSurvivor(survivorScope('AWS::SNS::Topic', { readCurrentState: read }), 'AWS::SNS::Topic'),
    () => ({ DisplayName: 'old' })
  ),
  entry(
    'rollback survivor identity (resourceIdentity)',
    'exists',
    'identity-unread',
    (read) =>
      probeReplacedSurvivor(
        survivorScope(
          ROLE,
          { readCurrentState: async () => ({ RoleName: 'old-id' }), resourceIdentity: read },
          { RoleId: RECORDED_ROLE_ID }
        ),
        ROLE
      ),
    () => RECORDED_ROLE_ID
  ),
  entry(
    'rollback orphan identity (resourceIdentity)',
    'token',
    'unread',
    async (read) => {
      const answer = await readResourceIdentity(
        { getProviderFor: () => ({ provider: { resourceIdentity: read } }) } as never,
        { resourceType: ROLE, physicalId: 'role' },
        'us-east-1'
      );
      return answer === undefined ? 'unread' : String(answer);
    },
    () => 'token'
  ),
  entry(
    'orphan re-adoption existence (import)',
    'adopted',
    'not adopted',
    (read) => adoption({ import: read }),
    () => ({ physicalId: 'cdkd-sandbox-KeptRole', attributes: { RoleId: RECORDED_ROLE_ID } })
  ),
  entry(
    'orphan re-adoption identity (resourceIdentity)',
    'adopted',
    'adopted unverified',
    (read) =>
      adoption({
        import: async () => ({ physicalId: 'cdkd-sandbox-KeptRole', attributes: {} }),
        resourceIdentity: read,
      }),
    () => RECORDED_ROLE_ID
  ),
  entry(
    'S3 bucket region probe (GetBucketLocation)',
    'region',
    'indeterminate',
    async (read) =>
      (await probeBucketRegion.call({ resolveOwnedBucketRegion: read } as never, 'bucket')).kind,
    () => 'us-east-1'
  ),
  entry(
    "S3 account's bucket list (ListBuckets)",
    'listed',
    'unknown',
    async (read) => {
      const listed = await listOwnedBucket.call(
        { s3Client: { send: read }, logger: { debug: vi.fn() } } as never,
        'bucket'
      );
      return 'unknown' in listed ? 'unknown' : listed.bucket !== undefined ? 'listed' : 'absent';
    },
    () => ({ Buckets: [{ Name: 'bucket' }] })
  ),
];

describe('every pre-flight guard read retries a throttle, and only a throttle (#7269)', () => {
  beforeEach(() => {
    ledger.recorded = new Map();
    guardReadRetryDelays.sleep = async () => {};
  });
  afterEach(() => {
    delete guardReadRetryDelays.sleep;
  });

  it('covers every entry point the class names', () => {
    expect(ENTRY_POINTS).toHaveLength(13);
  });

  // The two reads raced against a deadline stop retrying when it passes:
  // with the real backoff, a retry would send a second read at 1 s.
  it.each([
    [
      'rollback survivor probe',
      (read: ReturnType<typeof programmed>) =>
        probeReplacedSurvivor(
          survivorScope('AWS::SNS::Topic', { readCurrentState: read }),
          'AWS::SNS::Topic',
          30
        ),
      'unknown',
    ],
    [
      'rollback orphan identity',
      (read: ReturnType<typeof programmed>) =>
        readResourceIdentity(
          { getProviderFor: () => ({ provider: { resourceIdentity: read } }) } as never,
          { resourceType: ROLE, physicalId: 'role' },
          'us-east-1',
          30
        ),
      undefined,
    ],
  ] as const)('%s: no read is retried past its deadline', async (_label, drive, verdict) => {
    delete guardReadRetryDelays.sleep;
    const read = programmed('forever', () => 'never');
    await expect(drive(read)).resolves.toBe(verdict);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(read).toHaveBeenCalledTimes(1);
  });

  for (const point of ENTRY_POINTS) {
    describe(point.name, () => {
      for (const mode of MODES) {
        const want = mode === 'ok' || mode === 'once' ? point.answered : point.refused;
        it(`${mode}: ${want} after ${expectedCalls[mode]} call(s)`, async () => {
          const { verdict, calls } = await point.run(mode);
          expect(verdict).toBe(want);
          expect(calls).toBe(expectedCalls[mode]);
        });
      }
    });
  }
});
