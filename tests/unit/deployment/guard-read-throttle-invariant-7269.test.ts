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
import {
  readOrphanAbsence,
  readResourceIdentity,
} from '../../../src/deployment/rollback-executor/orphan-identity.js';
import { planOrphanAdoption } from '../../../src/deployment/orphan-adoption.js';
import { listOwnedBucket, probeBucketRegion } from '../../../src/provisioning/providers/s3-bucket/adopt.js';
import { explicitNamePropertyFor } from '../../../src/provisioning/resource-name.js';
import {
  settleUnsettledPrevious,
  unsettledAfterUpdate,
} from '../../../src/deployment/unsettled-convergence.js';
import { settleUnsettled } from '../../../src/cli/commands/drift/report-json.js';
import { substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { recheckMismatchedFailedCreate } from '../../../src/deployment/rollback-executor/plan.js';
import { applySuccessRule } from '../../../src/deployment/rollback-executor/journaled-orphans/success-rule.js';
import { callerAccountOf } from '../../../src/cli/commands/destroy-runner/emulator-custom-resources.js';
import { unsettledInTransition as kinesisHook } from '../../../src/provisioning/providers/kinesis/read-state.js';
import { unsettledInTransition as neptuneHook } from '../../../src/provisioning/providers/neptune/read-state.js';
import { unsettledInTransition as lambdaHook } from '../../../src/provisioning/providers/lambda-function/read-state.js';
import { unsettledInTransition as pipesHook } from '../../../src/provisioning/providers/pipes/read-state.js';
import { unsettledInTransition as docdbHook } from '../../../src/provisioning/providers/docdb/read-state.js';
import { unsettledInTransition as firehoseHook } from '../../../src/provisioning/providers/firehose/read-state.js';
import { ENCRYPTION_KEY } from '../../../src/provisioning/providers/firehose/shared.js';
import { unsettledInTransition as ec2Hook } from '../../../src/provisioning/providers/ec2/drift.js';
import { unsettledInTransition as globalTableHook } from '../../../src/provisioning/providers/dynamodb-globaltable/unsettled-transition.js';
import { unsettledInTransition as tableHook } from '../../../src/provisioning/providers/dynamodb-table/drift.js';
import { triggerUnsettledInTransition as glueTriggerHook } from '../../../src/provisioning/providers/glue/trigger.js';
import { EMRInstanceGroupConfigProvider } from '../../../src/provisioning/providers/emr-instance-group-config-provider.js';
import { findGroupForPoll } from '../../../src/provisioning/providers/emr-instance-group-config/find-group.js';
import { CodeCommitRepositoryProvider } from '../../../src/provisioning/providers/codecommit-repository-provider.js';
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

/**
 * go-to-k/cdkd#7977: `readOrphanAbsence` confirms a not-found with a second
 * read (`ORPHAN_ABSENCE_CONFIRM_MS`). The invariant counts the first ask's
 * throttle retries only: once `read` answers `true`, the confirming read is
 * answered here and not counted.
 */
function firstAskOnly(read: (...args: unknown[]) => Promise<unknown>) {
  let answered = false;
  return async (...args: unknown[]) => {
    if (answered) return true;
    const value = await read(...args);
    if (value === true) answered = true;
    return value;
  };
}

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

// ---- an update converging what an earlier failed update left unsettled (#5498)

const unsettledArgs = (provider: Record<string, unknown>) => ({
  provider: provider as unknown as ResourceProvider,
  logicalId: 'Fn',
  physicalId: 'fn',
  resourceType: 'AWS::Lambda::Function',
  recordedProperties: { Timeout: 3 },
  names: new Set(['Timeout']),
});

/**
 * A refusal is cdkd's own error; a raw `ThrottlingException` reaching the
 * caller is not one (the hook's exhausted throttle must answer every name).
 */
const converged = (pending: Promise<unknown>): Promise<string> =>
  pending.then(
    () => 'converged',
    (error: unknown) =>
      (error as { name?: unknown } | null)?.name === 'ThrottlingException'
        ? 'raw throttle'
        : 'refused'
  );

// ---- a journaled failed-CREATE orphan beside a record under its id (#4606 / #4754)

const keptOrphan = () =>
  ({
    logicalId: 'Orphan',
    changeType: 'CREATE',
    resourceType: 'AWS::Kinesis::Stream',
    physicalId: 'orphan-stream',
    provisionedBy: 'sdk',
    physicalIdRecoveredFromError: true,
    deletionPolicy: 'Delete',
    createdResourceIdentity: 'created-token',
    attemptedProperties: { Name: 'orphan-stream' },
  }) as never;
const fixForwardRecord = {
  physicalId: 'orphan-stream-b',
  resourceType: 'AWS::Kinesis::Stream',
  provisionedBy: 'sdk',
  properties: { Name: 'orphan-stream-b' },
} as never;
const identityCtx = (provider: Record<string, unknown>) =>
  ({
    region: 'us-east-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    },
  }) as never;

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
    // go-to-k/cdkd#7975: a Cloud Control orphan's absence read.
    'rollback Cloud Control orphan absence (readResourceAbsence)',
    'gone',
    'unread',
    async (read) => {
      const answer = await readOrphanAbsence(
        {
          getProviderFor: () => ({
            provider: { readResourceAbsence: firstAskOnly(read) },
            provisionedBy: 'cc-api',
          }),
        } as never,
        { resourceType: 'AWS::Scheduler::ScheduleGroup', physicalId: 'group', provisionedBy: 'cc-api' },
        'us-east-1'
      );
      return answer === undefined ? 'unread' : 'gone';
    },
    () => true
  ),
  entry(
    // go-to-k/cdkd#7977: an SDK provider's orphan absence read.
    'rollback SDK orphan absence (readResourceAbsence)',
    'gone',
    'unread',
    async (read) => {
      const answer = await readOrphanAbsence(
        {
          getProviderFor: () => ({
            provider: { readResourceAbsence: firstAskOnly(read) },
            provisionedBy: 'sdk',
          }),
        } as never,
        { resourceType: 'AWS::SQS::Queue', physicalId: 'queue-url', provisionedBy: 'sdk' },
        'us-east-1'
      );
      return answer === undefined ? 'unread' : 'gone';
    },
    () => true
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
    'unsettled update, in-transition hook (unsettledInTransition)',
    'converged',
    'refused',
    (read) =>
      converged(
        settleUnsettledPrevious({
          ...unsettledArgs({
            unsettledInTransition: read,
            readCurrentState: async () => ({ Timeout: 5 }),
          }),
          previous: { Timeout: 3 },
        })
      ),
    () => new Set()
  ),
  entry(
    'unsettled update, live read (readCurrentState)',
    'converged',
    'refused',
    (read) =>
      converged(
        settleUnsettledPrevious({
          ...unsettledArgs({ readCurrentState: read }),
          previous: { Timeout: 3 },
        })
      ),
    () => ({ Timeout: 5 })
  ),
  entry(
    'unsettled update, live read (readUnsettled)',
    'converged',
    'refused',
    (read) =>
      converged(
        settleUnsettledPrevious({
          ...unsettledArgs({ readUnsettled: read }),
          previous: { Timeout: 3 },
        })
      ),
    () => ({ Timeout: 5 })
  ),
  entry(
    'cdkd drift clearing a settled name (unsettledInTransition)',
    'cleared',
    'kept',
    async (read) => {
      const record = await settleUnsettled(
        {
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Timeout: 3 },
          unsettledProperties: ['Timeout'],
        } as never,
        'Fn',
        () => ({ unsettledInTransition: read }) as unknown as ResourceProvider
      );
      return (record as { unsettledProperties?: unknown }).unsettledProperties === undefined
        ? 'cleared'
        : 'kept';
    },
    () => new Set()
  ),
  entry(
    'unsettled proof after the update (unsettledInTransition)',
    'settled',
    'kept',
    async (read) => {
      const kept = await unsettledAfterUpdate({
        ...unsettledArgs({
          unsettledInTransition: read,
          readCurrentState: async () => ({ Timeout: 5 }),
        }),
        desired: { Timeout: 5 },
      });
      return kept.length === 0 ? 'settled' : 'kept';
    },
    () => new Set()
  ),
  entry(
    'rollback revert of a NoEcho leaf (readCurrentState)',
    'substituted',
    'refused',
    (read) => {
      const record = {
        physicalId: 'db',
        resourceType: 'AWS::RDS::DBCluster',
        properties: { MasterUserPassword: '***' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
        noEchoLeaves: [['MasterUserPassword']],
      } as never;
      return substituteMarkedNoEchoLeaves({
        op: {},
        desired: { MasterUserPassword: '***' },
        baseline: record,
        live: record,
        logicalId: 'Db',
        ctx: {
          region: 'us-east-1',
          providerRegistry: { getProviderFor: () => ({ provider: { readCurrentState: read } }) },
        } as never,
        secrets: new Map(),
        routedVia: ['sdk'],
        stackName: 'App',
      }).then(
        (out) => (out.desired?.['MasterUserPassword'] === 'live-value' ? 'substituted' : 'unchanged'),
        () => 'refused'
      );
    },
    () => ({ MasterUserPassword: 'live-value' })
  ),
  entry(
    'rollback re-check of a kept orphan (isSameResource)',
    'reclassified',
    'skip',
    async (read) =>
      (await recheckMismatchedFailedCreate(
        keptOrphan(),
        'skip-failed-mismatch',
        { Orphan: fixForwardRecord },
        [],
        identityCtx({ isSameResource: read })
      )) === 'skip-failed-mismatch'
        ? 'skip'
        : 'reclassified',
    () => 'different'
  ),
  entry(
    "a successful deploy's settle of a journaled orphan (isSameResource)",
    'tracked',
    'demoted',
    async (read) => {
      const op = keptOrphan() as { physicalIdRecoveredFromError?: boolean };
      const { tracked } = await applySuccessRule(
        { segments: [{ ops: [op] }] } as never,
        { Orphan: fixForwardRecord },
        new Set(),
        async () => undefined,
        'App',
        { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
        undefined,
        identityCtx({ isSameResource: read })
      );
      if (tracked.has(op as never)) return 'tracked';
      return op.physicalIdRecoveredFromError === false ? 'demoted' : 'other';
    },
    () => 'same'
  ),
  entry(
    "an emulator destroy's caller account (GetCallerIdentity)",
    'read',
    'unread',
    async (read) =>
      (await callerAccountOf({ sts: { send: read } } as never)) === '111111111111'
        ? 'read'
        : 'unread',
    () => ({ Account: '111111111111' })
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
    expect(ENTRY_POINTS).toHaveLength(24);
  });

  // The reads raced against a deadline stop retrying when it passes. Under
  // fake timers: each read is answered by a throttle `readMs` after it is
  // sent, and the backoff is the real one (1s, 2s, 4s, 8s).
  describe('a read raced against a deadline stops retrying when it passes', () => {
    beforeEach(() => {
      delete guardReadRetryDelays.sleep;
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const slowThrottle = (readMs: number) =>
      vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(throttle()), readMs);
          })
      );
    // [label, drive, readMs, expected verdict, reads sent by 60 s]. The deadline
    // passes during the backoff (or the read) after the read counted; without
    // the abort the next attempts follow.
    it.each([
      [
        'rollback survivor existence (readCurrentState)',
        (read: ReturnType<typeof slowThrottle>) =>
          probeReplacedSurvivor(
            survivorScope('AWS::SNS::Topic', { readCurrentState: read }),
            'AWS::SNS::Topic',
            2_500
          ),
        0,
        'unknown',
        2,
      ],
      [
        'rollback survivor identity (resourceIdentity)',
        (read: ReturnType<typeof slowThrottle>) =>
          probeReplacedSurvivor(
            survivorScope(
              ROLE,
              { readCurrentState: async () => ({ RoleName: 'old-id' }), resourceIdentity: read },
              { RoleId: RECORDED_ROLE_ID }
            ),
            ROLE,
            2_500
          ),
        0,
        'unknown',
        2,
      ],
      [
        'rollback orphan identity (resourceIdentity)',
        (read: ReturnType<typeof slowThrottle>) =>
          readResourceIdentity(
            { getProviderFor: () => ({ provider: { resourceIdentity: read } }) } as never,
            { resourceType: ROLE, physicalId: 'role' },
            'us-east-1',
            2_500
          ),
        0,
        undefined,
        2,
      ],
      [
        'rollback Cloud Control orphan absence (readResourceAbsence)',
        (read: ReturnType<typeof slowThrottle>) =>
          readOrphanAbsence(
            {
              getProviderFor: () => ({ provider: { readResourceAbsence: read }, provisionedBy: 'cc-api' }),
            } as never,
            { resourceType: 'AWS::Scheduler::ScheduleGroup', physicalId: 'group', provisionedBy: 'cc-api' },
            'us-east-1',
            2_500
          ),
        0,
        undefined,
        2,
      ],
      [
        'rollback SDK orphan absence (readResourceAbsence)',
        (read: ReturnType<typeof slowThrottle>) =>
          readOrphanAbsence(
            {
              getProviderFor: () => ({ provider: { readResourceAbsence: read }, provisionedBy: 'sdk' }),
            } as never,
            { resourceType: 'AWS::SQS::Queue', physicalId: 'queue-url', provisionedBy: 'sdk' },
            'us-east-1',
            2_500
          ),
        0,
        undefined,
        2,
      ],
      [
        // The 30 s deadline outlasts the 15 s backoff, so it passes only for
        // reads that are slow themselves: sent at 0, 11, 23 s, the third
        // fails at 33 s, after the deadline.
        'rollback NoEcho readback (readCurrentState)',
        (read: ReturnType<typeof slowThrottle>) => {
          const record = {
            physicalId: 'db',
            resourceType: 'AWS::RDS::DBCluster',
            properties: { MasterUserPassword: '***' },
            attributes: {},
            dependencies: [],
            provisionedBy: 'sdk',
            noEchoLeaves: [['MasterUserPassword']],
          } as never;
          return substituteMarkedNoEchoLeaves({
            op: {},
            desired: { MasterUserPassword: '***' },
            baseline: record,
            live: record,
            logicalId: 'Db',
            ctx: {
              region: 'us-east-1',
              providerRegistry: {
                getProviderFor: () => ({ provider: { readCurrentState: read } }),
              },
            } as never,
            secrets: new Map(),
            routedVia: ['sdk'],
            stackName: 'App',
          }).then(
            () => 'substituted',
            () => 'refused'
          );
        },
        10_000,
        'refused',
        3,
      ],
      [
        'rollback re-check of a kept orphan (isSameResource)',
        (read: ReturnType<typeof slowThrottle>) =>
          recheckMismatchedFailedCreate(
            keptOrphan(),
            'skip-failed-mismatch',
            { Orphan: fixForwardRecord },
            [],
            identityCtx({ isSameResource: read }),
            2_500
          ),
        0,
        'skip-failed-mismatch',
        2,
      ],
    ] as const)('%s', async (_label, drive, readMs, verdict, sent) => {
      const read = slowThrottle(readMs);
      const pending = drive(read);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(pending).resolves.toBe(verdict);
      expect(read).toHaveBeenCalledTimes(sent);
    });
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

/**
 * The `unsettledInTransition` hooks answer their own failed read with every
 * name (a refusal upstream). A throttle must reach the deployment layer's
 * retry instead, so each hook rethrows it; any other failure keeps the hook's
 * answer.
 */
describe('every unsettledInTransition hook rethrows a throttle, and only a throttle (#7269)', () => {
  type Hook = (
    this: unknown,
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ) => Promise<ReadonlySet<string>>;
  const asHook = (fn: unknown): Hook => fn as Hook;
  const HOOKS: Array<[string, Hook, string, string]> = [
    ['Kinesis', asHook(kinesisHook), 'AWS::Kinesis::Stream', 'ShardCount'],
    ['Neptune', asHook(neptuneHook), 'AWS::Neptune::DBCluster', 'EngineVersion'],
    ['Lambda', asHook(lambdaHook), 'AWS::Lambda::Function', 'Timeout'],
    ['Pipes', asHook(pipesHook), 'AWS::Pipes::Pipe', 'Target'],
    ['DocDB', asHook(docdbHook), 'AWS::DocDB::DBCluster', 'EngineVersion'],
    ['Firehose', asHook(firehoseHook), 'AWS::KinesisFirehose::DeliveryStream', ENCRYPTION_KEY],
    ['EC2 subnet', asHook(ec2Hook), 'AWS::EC2::Subnet', 'Ipv6CidrBlock'],
    ['DynamoDB global table', asHook(globalTableHook), 'AWS::DynamoDB::GlobalTable', 'BillingMode'],
    ['DynamoDB table', asHook(tableHook), 'AWS::DynamoDB::Table', 'BillingMode'],
    ['Glue trigger', asHook(glueTriggerHook), 'AWS::Glue::Trigger', 'Actions'],
    [
      'EMR instance group',
      asHook(EMRInstanceGroupConfigProvider.prototype.unsettledInTransition),
      'AWS::EMR::InstanceGroupConfig',
      'InstanceCount',
    ],
    [
      'CodeCommit',
      asHook(CodeCommitRepositoryProvider.prototype.unsettledInTransition),
      'AWS::CodeCommit::Repository',
      'Triggers',
    ],
  ];

  /** A `this` whose every client and read helper sends through `send`. */
  const providerThis = (send: (...args: unknown[]) => Promise<unknown>) =>
    new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== 'string') return undefined;
          if (prop === 'getClient') return () => ({ send });
          if (prop.endsWith('Client')) return { send };
          return (...args: unknown[]) => send(...args);
        },
      }
    );

  // The EMR hook reads through `findGroupForPoll`, which absorbs a throttle
  // into `undefined` (read as "not moving") unless its transient budget is 0:
  // the hook passes 0, so the throttle reaches the retry.
  it('EMR instance group: the real findGroupForPoll rethrows a throttle under the hook', async () => {
    const send = programmed('forever', () => ({}));
    const provider = {
      getClient: () => ({ send }),
      logger: { debug: vi.fn() },
    } as Record<string, unknown>;
    provider['findGroupForPoll'] = (...args: unknown[]) =>
      (findGroupForPoll as (...a: unknown[]) => Promise<unknown>).apply(provider, args);
    await expect(
      EMRInstanceGroupConfigProvider.prototype.unsettledInTransition.call(
        provider as never,
        'ig-1',
        'Group',
        'AWS::EMR::InstanceGroupConfig',
        new Set(['InstanceCount']),
        { JobFlowId: 'j-1' }
      )
    ).rejects.toMatchObject({ name: 'ThrottlingException' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('covers every hook that answers its own failed read', () => {
    expect(HOOKS).toHaveLength(12);
  });

  for (const [label, hook, resourceType, name] of HOOKS) {
    it(`${label}: a throttle propagates; another failure still answers the name`, async () => {
      const throttled = programmed('forever', () => undefined);
      await expect(
        hook.call(providerThis(throttled), 'id', 'Id', resourceType, new Set([name]), {
          JobFlowId: 'j-1',
        })
      ).rejects.toMatchObject({ name: 'ThrottlingException' });
      expect(throttled).toHaveBeenCalled();
      const failed = programmed('other', () => undefined);
      const answer = await hook.call(providerThis(failed), 'id', 'Id', resourceType, new Set([name]), {
        JobFlowId: 'j-1',
      });
      expect(failed).toHaveBeenCalled();
      expect([...answer]).toEqual([name]);
    });
  }
});
