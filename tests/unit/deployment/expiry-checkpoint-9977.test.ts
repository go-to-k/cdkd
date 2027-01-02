/**
 * go-to-k/cdkd#9977: once a deploy's credentials expire, neither its state nor its journal can be
 * written, so the creates in progress are journaled shortly before. Driven through
 * `DeployEngine.deploy`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import {
  CreatedResourceSink,
  reportCreatedResource,
  reportCreateRequest,
} from '../../../src/provisioning/created-resource-sink.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { CloudControlWaitAbandonedError } from '../../../src/provisioning/cloud-control/shared.js';
import { ExpiryCheckpointer } from '../../../src/deployment/deploy-engine/execute/expiry-checkpoint.js';
import { reportExpiredCredentials } from '../../../src/deployment/deploy-engine/execute/expired-credentials-report.js';
import {
  recordLogOnlyValue,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { getPriorAttempts } from '../../../src/deployment/prior-attempt-scope.js';
import { nextDeployTakesOver } from '../../../src/deployment/cc-pending-requests.js';
import { settleInFlightCreates } from '../../../src/deployment/deploy-engine/execute/force-quit-flush.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { startedCredentialReaders } from '../../../src/deployment/credential-rotation-marks.js';
import { ProvisioningError, ResourceTimeoutError, StateError } from '../../../src/utils/error-handler.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const schema = vi.hoisted(() => ({
  fields: undefined as readonly string[] | undefined,
  readOnly: undefined as ReadonlySet<string> | undefined,
  failing: false,
}));
vi.mock('../../../src/provisioning/cc-import-identifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/cc-import-identifier.js')>()),
  getPrimaryIdentifierFields: () => Promise.resolve(schema.fields),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/read-only-properties.js')>()),
  getTopLevelReadOnlyProperties: () =>
    schema.failing ? Promise.reject(new Error('throttled')) : Promise.resolve(schema.readOnly),
}));

const TYPE = 'AWS::AppSync::Resolver';
const STACK = 'expiry-checkpoint-test';
const FAST = 'Fast';
const SLOW = 'Slow';
const MINUTE = 60_000;

const expired = (): Error =>
  Object.assign(new Error('The security token included in the request is expired'), {
    name: 'ExpiredToken',
    $metadata: { httpStatusCode: 400 },
  });

const alreadyExists = (): Error =>
  Object.assign(new Error('Slow already exists'), {
    name: 'ResourceAlreadyExistsException',
    $metadata: { httpStatusCode: 409 },
  });

/** The state backend's own error, with AWS's as its cause. */
const unsaved = (): Error => new StateError('Failed to save state', expired());

interface Before {
  resources?: StackState['resources'];
  segment?: RollbackJournalSegment;
  create?: string[];
  remove?: string[];
}

interface Session {
  sessionToken?: string;
  expiration?: Date;
}

describe('the journal written before the credentials expire (go-to-k/cdkd#9977)', () => {
  let append: ReturnType<typeof vi.fn>;
  let drop: ReturnType<typeof vi.fn>;
  let saveState: ReturnType<typeof vi.fn>;
  let loadJournal: ReturnType<typeof vi.fn>;
  let readSession: ReturnType<typeof vi.fn>;
  let identityRead: () => Promise<string | undefined>;
  let sessionDead: boolean;
  let engine: DeployEngine;
  /** What AWS answers for the slow create's identity; without one the next deploy deletes nothing. */
  let identity: string | undefined;
  let provider: Record<'create' | 'update' | 'delete' | 'resourceIdentity', ReturnType<typeof vi.fn>>;
  let settleSlow: { resolve: () => void; fail: (error: Error) => void } | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    sessionDead = false;
    schema.fields = undefined;
    schema.readOnly = undefined;
    schema.failing = false;
    identity = 'identity-1';
    identityRead = async () => identity;
    settleSlow = undefined;
  });
  afterEach(() => vi.useRealTimers());

  function deploy(
    session: () => Session | undefined,
    report: (logicalId: string) => void = (id) => reportCreatedResource(id, TYPE, 'phys-slow'),
    options: Record<string, unknown> = {},
    before: Before = {}
  ): Promise<unknown> {
    provider = {
      create: vi.fn((logicalId: string) => {
        if (logicalId !== SLOW) return Promise.resolve({ physicalId: 'phys-fast', attributes: {} });
        report(logicalId);
        return new Promise((resolve, reject) => {
          settleSlow = {
            resolve: () => resolve({ physicalId: 'phys-slow', attributes: {} }),
            fail: reject,
          };
        });
      }),
      update: vi.fn(),
      delete: vi.fn(async (..._args: unknown[]) => undefined),
      resourceIdentity: vi.fn(() => identityRead()),
    };
    const state: StackState = {
      version: 8,
      stackName: STACK,
      region: 'us-east-1',
      resources: before.resources ?? {},
      outputs: {},
      lastModified: Date.now(),
    };
    append = vi.fn(() => (sessionDead ? Promise.reject(unsaved()) : Promise.resolve()));
    drop = vi.fn().mockResolvedValue(1);
    readSession = vi.fn(async () => session());
    const create = (logicalId: string): [string, ResourceChange] => [
      logicalId,
      {
        logicalId,
        changeType: 'CREATE',
        resourceType: TYPE,
        desiredProperties: {},
        propertyChanges: [],
      } as unknown as ResourceChange,
    ];
    const changes = new Map((before.create ?? [FAST, SLOW]).map(create));
    for (const logicalId of before.remove ?? []) {
      changes.set(logicalId, {
        logicalId,
        changeType: 'DELETE',
        resourceType: TYPE,
        currentProperties: {},
        propertyChanges: [],
      } as unknown as ResourceChange);
    }
    const template: CloudFormationTemplate = {
      Resources: { [FAST]: { Type: TYPE, Properties: {} }, [SLOW]: { Type: TYPE, Properties: {} } },
    };
    let etag = 0;
    saveState = vi.fn(() =>
      sessionDead ? Promise.reject(unsaved()) : Promise.resolve(`e${++etag}`)
    );
    engine = new DeployEngine(
      {
        s3Client: { config: { credentials: readSession } },
        getState: vi.fn().mockResolvedValue({ state, etag: 'e0' }),
        saveState,
        stackInstanceIdForFirstWrite: vi
          .fn()
          .mockResolvedValue('00000000-0000-4000-8000-000000000000'),
        listStacks: vi.fn().mockResolvedValue([]),
        appendRollbackJournalSegment: append,
        dropRollbackJournalSegments: drop,
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        loadRollbackJournal: (loadJournal = vi.fn(async () =>
          before.segment === undefined
            ? null
            : {
                journalVersion: 1,
                stackName: STACK,
                region: 'us-east-1',
                segments: [structuredClone(before.segment)],
              }
        )),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        stackRef: (stack: string) => stack,
        readOwnStateWrite: vi.fn().mockRejectedValue(unsaved()),
        popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([[FAST, SLOW]]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(changes),
        hasChanges: vi.fn().mockReturnValue(changes.size > 0),
        filterByType: vi.fn((all: Map<string, ResourceChange>, type: string) =>
          [...all.values()].filter((c) => c.changeType === type)
        ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        getCloudControlProvider: vi.fn().mockReturnValue(provider),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { concurrency: 4, noRollback: false, ...options },
      'us-east-1'
    );
    const deploying = engine.deploy(STACK, template);
    deploying.catch(() => undefined);
    return deploying;
  }

  const slowInFlight = async (): Promise<void> => {
    // The engine's first lazy imports take real time, which fake timers do not pass.
    const giveUpAt = performance.now() + 20_000;
    for (let i = 0; settleSlow === undefined && performance.now() < giveUpAt; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (i % 50 === 0) await vi.advanceTimersByTimeAsync(1);
    }
    expect(settleSlow).toBeDefined();
    await vi.advanceTimersByTimeAsync(100);
  };
  const segmentOf = (call: number): RollbackJournalSegment => append.mock.calls[call]![2];
  const errors = (): string => vi.mocked(getLogger().error).mock.calls.flat().join('\n');
  const in20Minutes = (): (() => Session) => {
    const expiration = new Date(Date.now() + 20 * MINUTE);
    return () => ({ sessionToken: 't', expiration });
  };

  it('journals the create in progress once, shortly before a known expiration', async () => {
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(18 * MINUTE);
    expect(append).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1.5 * MINUTE);
    expect(append).toHaveBeenCalledOnce();
    expect(segmentOf(0)).toMatchObject({
      reason: 'interrupted',
      operations: [expect.objectContaining({ logicalId: FAST })],
      failedOperations: [
        expect.objectContaining({
          logicalId: SLOW,
          changeType: 'CREATE',
          physicalId: 'phys-slow',
          physicalIdRecoveredFromError: true,
        }),
      ],
    });
    settleSlow!.resolve();
    await expect(deploying).resolves.toMatchObject({ created: 2 });
    expect(drop).toHaveBeenCalledOnce();
    expect(drop.mock.calls[0]![2](segmentOf(0))).toBe(true);
    expect(drop.mock.calls[0]![2]({ ...segmentOf(0), timestamp: 1 })).toBe(false);
  });

  it.each<[string, () => Session | undefined]>([
    ['the identity has no session token', () => ({})],
    ['the SDK renews the session', () => ({
      sessionToken: 't',
      expiration: new Date(Date.now() + 5 * MINUTE),
    })],
    ['the client resolves no identity', () => undefined],
  ])('writes nothing when %s', async (_why, session) => {
    const deploying = deploy(session);
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    settleSlow!.resolve();
    await expect(deploying).resolves.toMatchObject({ created: 2 });
    expect(append).not.toHaveBeenCalled();
    expect(drop).not.toHaveBeenCalled();
  });

  it('journals after ten minutes when the session tells no expiration, and only once', async () => {
    const deploying = deploy(() => ({ sessionToken: 't' }));
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(append).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(append).toHaveBeenCalledOnce();
    settleSlow!.resolve();
    await deploying;
  });

  it('journals the request token of a Cloud Control create, which has no id yet', async () => {
    const deploying = deploy(in20Minutes(), (id) => 
      reportCreateRequest(id, TYPE, { requestToken: 'token-1', acceptedAt: 1_700_000_000_000 })
    );
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    const op = segmentOf(0).failedOperations!.find((o) => o.logicalId === SLOW)!;
    expect(op).toMatchObject({
      provisionedBy: 'cc-api',
      pendingCloudControlRequest: { requestToken: 'token-1', acceptedAt: 1_700_000_000_000 },
    });
    expect(op.physicalId).toBeUndefined();
    settleSlow!.resolve();
    await deploying;
  });

  it('replaces the checkpoint with the segment of a deploy that fails before the expiration', async () => {
    const deploying = deploy(in20Minutes(), undefined, { noRollback: true });
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    settleSlow!.fail(new Error('refused'));
    await expect(deploying).rejects.toThrow();
    expect(append).toHaveBeenCalledTimes(2);
    expect(segmentOf(1).reason).toBe('no-rollback-failure');
    const replaces = append.mock.calls[1]![5] as (segment: RollbackJournalSegment) => boolean;
    expect(replaces(segmentOf(0))).toBe(true);
    expect(replaces(segmentOf(1))).toBe(false);
  });

  it.each([
    ['is refused', () => Promise.reject(new Error('503'))],
    ['removes nothing', () => Promise.resolve(0)],
  ])('supersedes the checkpoint before the cleanup deletes when its drop %s', async (_how, answer) => {
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    drop.mockImplementation(answer);
    saveState.mockClear();
    settleSlow!.resolve();
    await expect(deploying).resolves.toMatchObject({ created: 2 });
    const stamped = saveState.mock.calls
      .map(([, , state]) => (state as StackState).supersededJournalSegments)
      .filter((segments) => segments !== undefined);
    // Once before the cleanup, once in the final save.
    expect(stamped.length).toBeGreaterThanOrEqual(2);
    expect(stamped[0]).toEqual([
      expect.objectContaining({ timestamp: segmentOf(0).timestamp }),
    ]);
  });

  it('a force-quit does not wait for the reads before a checkpoint', async () => {
    identityRead = () => new Promise(() => {});
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(18.6 * MINUTE);
    const flushed = startForceQuitFlushes().done;
    await vi.advanceTimersByTimeAsync(10);
    await expect(flushed).resolves.toEqual([STACK]);
    expect(append).toHaveBeenCalledOnce();
    settleSlow!.resolve();
    await expect(deploying).rejects.toThrow();
  });

  it('reads an identity again when AWS did not answer, and writes what it learns', async () => {
    identity = undefined;
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(18.6 * MINUTE);
    expect(append).toHaveBeenCalledOnce();
    identity = 'identity-1';
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    expect(append).toHaveBeenCalledTimes(2);
    expect(segmentOf(1).failedOperations![0]).toMatchObject({
      createdResourceIdentity: 'identity-1',
    });
    settleSlow!.resolve();
    await deploying;
  });

  it('writes a learned identity at the next look when that write failed', async () => {
    identity = undefined;
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(18.6 * MINUTE);
    identity = 'identity-1';
    append.mockRejectedValueOnce(new Error('timed out'));
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(segmentOf(append.mock.calls.length - 1).failedOperations![0]).toMatchObject({
      createdResourceIdentity: 'identity-1',
    });
    expect(append).toHaveBeenCalledTimes(3);
    settleSlow!.resolve();
    await deploying;
  });

  it('asks no identity for a create that already failed: its name can have a new owner', async () => {
    identity = undefined;
    const deploying = deploy(in20Minutes());
    provider.create.mockImplementationOnce(async () => {
      reportCreatedResource(FAST, TYPE, 'phys-fast');
      throw markCreatedBeforeFailure(new Error('made, then failed'), FAST, TYPE, 'phys-fast');
    });
    await slowInFlight();
    identity = 'identity-of-a-stranger';
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    const ops = segmentOf(append.mock.calls.length - 1).failedOperations!;
    const of = (id: string) => ops.find((o) => o.logicalId === id)!;
    expect(of(SLOW).createdResourceIdentity).toBe('identity-of-a-stranger');
    expect(of(FAST).physicalId).toBe('phys-fast');
    expect(of(FAST).createdResourceIdentity).toBeUndefined();
    settleSlow!.resolve();
    await expect(deploying).rejects.toThrow();
  });

  it('asks the identity of a create that only outlived its deadline: AWS may still run it', async () => {
    const deploying = deploy(in20Minutes());
    provider.create.mockImplementationOnce(async () => {
      reportCreatedResource(FAST, TYPE, 'phys-fast');
      throw new ResourceTimeoutError(FAST, TYPE, 'us-east-1', 61_000, 'CREATE', 60_000);
    });
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    const ops = segmentOf(append.mock.calls.length - 1).failedOperations!;
    expect(ops.find((o) => o.logicalId === FAST)).toMatchObject({
      physicalId: 'phys-fast',
      createdResourceIdentity: 'identity-1',
    });
    settleSlow!.resolve();
    await expect(deploying).rejects.toThrow();
  });

  it('stops asking for an identity AWS never gives', async () => {
    identity = undefined;
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19.9 * MINUTE);
    expect(provider.resourceIdentity).toHaveBeenCalledTimes(3);
    expect(append).toHaveBeenCalledOnce();
    settleSlow!.resolve();
    await deploying;
  });

  it.each([
    [
      'holds a secret, which the journal masks',
      () => {
        engine.attemptedResolvedProps.set(SLOW, { Name: 'hunter2-secret' });
        engine.secretsRun.perResourceSecrets.set(
          SLOW,
          new Map([['hunter2-secret', '{{resolve:secretsmanager:s}}']])
        );
      },
    ],
    ['has a schema that cannot be read', () => (schema.failing = true)],
  ])('promises no takeover of a create that %s', async (_what, arrange) => {
    schema.fields = ['Id'];
    schema.readOnly = new Set(['Id']);
    const deploying = deploy(in20Minutes(), (id) => {
      reportCreateRequest(id, TYPE, { requestToken: 'token-1', acceptedAt: Date.now() });
      arrange();
    });
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    sessionDead = true;
    settleSlow!.fail(
      new CloudControlWaitAbandonedError(
        'stopped waiting', TYPE, SLOW, 'token-1', 'CREATE', undefined, expired()
      )
    );
    await expect(deploying).rejects.toThrow();
    expect(append).toHaveBeenCalled();
    expect(errors()).toContain('cannot pick them up by itself');
    expect(errors()).not.toContain('hunter2-secret');
  });

  it('writes without the identity when its read hangs', async () => {
    identityRead = () => new Promise(() => {});
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    expect(append).toHaveBeenCalledOnce();
    settleSlow!.resolve();
    await deploying;
  });

  it('a create does not read the deploy’s own checkpoint as an earlier attempt', async () => {
    let seen: unknown;
    const deploying = deploy(in20Minutes());
    provider.create.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 19 * MINUTE));
      loadJournal.mockImplementation(async () => ({
        journalVersion: 1,
        stackName: STACK,
        region: 'us-east-1',
        segments: [
          { ...structuredClone(segmentOf(0)), operations: [], failedOperations: [
            {
              logicalId: FAST,
              changeType: 'CREATE',
              resourceType: TYPE,
              physicalId: 'phys-own',
              physicalIdRecoveredFromError: true,
            },
          ] },
        ],
      }));
      seen = await getPriorAttempts(FAST)!.provenOrphanIds!();
      return { physicalId: 'phys-fast', attributes: {} };
    });
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19.5 * MINUTE);
    settleSlow!.resolve();
    await deploying;
    expect(seen).toEqual([]);
  });

  it('asks AWS for an identity once, and keeps the answer in every later checkpoint', async () => {
    const read = vi.fn(async () => identity);
    identityRead = read;
    const deploying = deploy(in20Minutes());
    append.mockRejectedValueOnce(new Error('503'));
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    expect(append).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledOnce();
    expect(segmentOf(1).failedOperations![0]).toMatchObject({
      createdResourceIdentity: 'identity-1',
    });
    settleSlow!.resolve();
    await deploying;
  });

  it.each<[string, readonly string[] | undefined, ReadonlySet<string> | undefined, boolean]>([
    ['a generated id', ['Id'], new Set(['Id']), true],
    ['a creation time', ['Name'], new Set(['CreateTime']), true],
    ['neither, only an ARN', ['Arn'], new Set(['Arn']), false],
    ['no schema', undefined, undefined, false],
  ])('a Cloud Control create whose type has %s', async (_what, fields, readOnly, takenOver) => {
    schema.fields = fields;
    schema.readOnly = readOnly;
    const deploying = deploy(in20Minutes(), (id) =>
      reportCreateRequest(id, TYPE, { requestToken: 'token-1', acceptedAt: Date.now() })
    );
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    sessionDead = true;
    settleSlow!.fail(
      new CloudControlWaitAbandonedError(
        'stopped waiting',
        TYPE,
        SLOW,
        'token-1',
        'CREATE',
        undefined,
        expired()
      )
    );
    await expect(deploying).rejects.toThrow();
    expect(errors().includes('rollback journal recorded creates')).toBe(takenOver);
    expect(errors().includes('cannot pick them up by itself')).toBe(!takenOver);
  });

  it('writes the checkpoint again when an operation only finishes', async () => {
    let finishFast!: () => void;
    const deploying = deploy(in20Minutes());
    provider.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFast = () => resolve({ physicalId: 'phys-fast', attributes: {} });
        })
    );
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(18.6 * MINUTE);
    expect(append).toHaveBeenCalledOnce();
    expect(segmentOf(0).operations).toEqual([]);
    finishFast();
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    expect(append).toHaveBeenCalledTimes(2);
    expect(segmentOf(1).operations).toEqual([expect.objectContaining({ logicalId: FAST })]);
    settleSlow!.resolve();
    await deploying;
  });

  it('waits for a checkpoint already sent before it ends', async () => {
    let landed!: () => void;
    const deploying = deploy(in20Minutes());
    append.mockImplementationOnce(() => new Promise<void>((resolve) => (landed = resolve)));
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(18.6 * MINUTE);
    expect(append).toHaveBeenCalledOnce();
    let ended = false;
    void deploying.then(() => (ended = true));
    settleSlow!.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ended).toBe(false);
    expect(drop).not.toHaveBeenCalled();
    landed();
    await deploying;
    expect(drop).toHaveBeenCalledOnce();
  });

  it('drops the checkpoint before the cleanup deletes', async () => {
    const old = { physicalId: 'phys-old', resourceType: TYPE, properties: {} };
    const deploying = deploy(in20Minutes(), undefined, {}, {
      resources: { Old: old },
      remove: ['Old'],
    });
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    settleSlow!.resolve();
    await deploying;
    expect(provider.delete).toHaveBeenCalledOnce();
    expect(drop.mock.invocationCallOrder[0]).toBeLessThan(
      provider.delete.mock.invocationCallOrder[0]!
    );
  });

  describe('the next deploy reads the checkpoint', () => {
    const written = async (): Promise<RollbackJournalSegment> => {
      const deploying = deploy(in20Minutes());
      await slowInFlight();
      await vi.advanceTimersByTimeAsync(19 * MINUTE);
      const segment = structuredClone(segmentOf(0));
      settleSlow!.resolve();
      await deploying;
      settleSlow = undefined;
      return segment;
    };

    it('deletes the resource no state records, then creates it', async () => {
      const segment = await written();
      const deploying = deploy(() => ({}), undefined, {}, { segment, create: [SLOW] });
      provider.create.mockRejectedValueOnce(
        new ProvisioningError('Failed to create Slow', TYPE, SLOW, undefined, alreadyExists())
      );
      await slowInFlight();
      expect(provider.delete.mock.calls.map((call) => call[1])).toEqual(['phys-slow']);
      settleSlow!.resolve();
      await deploying;
      expect(provider.delete).toHaveBeenCalledOnce();
    });

    it('deletes nothing when the state records the resource', async () => {
      const segment = await written();
      await deploy(() => ({}), undefined, {}, {
        segment,
        create: [FAST],
        resources: { [SLOW]: { physicalId: 'phys-slow', resourceType: TYPE, properties: {} } },
      });
      expect(provider.delete).not.toHaveBeenCalled();
    });
  });

  it('imports a finished create whose save failed', async () => {
    const deploying = deploy(() => ({ sessionToken: 't' }));
    await slowInFlight();
    sessionDead = true;
    settleSlow!.resolve();
    await expect(deploying).rejects.toThrow();
    expect(errors()).toMatch(/cdkd import \S+ .*Slow=phys-slow/);
  });

  const failExpired = (): void => {
    sessionDead = true;
    settleSlow!.fail(
      markCreatedBeforeFailure(
        new ProvisioningError('Failed to create Slow', TYPE, SLOW, undefined, expired()),
        SLOW,
        TYPE,
        'phys-slow'
      )
    );
  };

  it('points at the journal, not at an import, when the checkpoint holds the create', async () => {
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    failExpired();
    await expect(deploying).rejects.toThrow();
    expect(append).toHaveBeenCalledOnce();
    expect(errors()).toContain('rollback journal recorded creates');
    expect(errors()).toContain(`cdkd deploy ${STACK}`);
    expect(errors()).not.toContain('cdkd import');
  });

  it('prints the import when the journaled create cannot be told from another resource', async () => {
    identity = undefined;
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    failExpired();
    await expect(deploying).rejects.toThrow();
    expect(append).toHaveBeenCalledOnce();
    expect(errors()).toContain(`cdkd import ${STACK} --resource`);
  });

  it('prints a command that imports a create no checkpoint holds', async () => {
    const deploying = deploy(() => ({ sessionToken: 't' }));
    await slowInFlight();
    failExpired();
    await expect(deploying).rejects.toThrow();
    expect(append).not.toHaveBeenCalled();
    expect(errors()).toMatch(
      new RegExp(`cdkd force-unlock ${STACK}\\n  cdkd import ${STACK} --resource '?Slow=phys-slow'?\\n  cdkd deploy ${STACK}`)
    );
  });
});

it('a journaled key rotation keeps the new key: a reader can start after the checkpoint', async () => {
  const rotation = {
    logicalId: 'Key',
    changeType: 'UPDATE',
    resourceType: 'AWS::IAM::AccessKey',
    physicalId: 'AKIA-NEW',
    previousState: { physicalId: 'AKIA-OLD' },
    readersPresent: true,
    readerStarted: false,
  } as never;
  expect(startedCredentialReaders(rotation, false)).toEqual([]);
  const append = vi.fn(async (..._args: unknown[]) => undefined);
  const logger = { debug: vi.fn(), warn: vi.fn() };
  const stateBackend = {
    s3Client: {
      config: {
        credentials: async () => ({
          sessionToken: 't',
          expiration: new Date(Date.now() + MINUTE),
        }),
      },
    },
    appendRollbackJournalSegment: append,
  };
  const checkpointer = new ExpiryCheckpointer(
    {
      engine: {
        logger,
        stateBackend,
        journalCheckpoint: { recorded: new Set(), timestamps: new Set() },
        rollbackDeps: () => ({
          logger,
          stateBackend,
          stackRegion: 'us-east-1',
          options: {},
          secretsRun: () => ({ perResourceSecrets: new Map(), perResourceTemplateProps: new Map() }),
          noEchoRun: () => ({}),
          noEchoDeps: () => ({}),
        }),
      },
      stackName: STACK,
      newResources: {},
      completedOperations: [rotation],
      failedOperations: [],
      reportedCreatesToSettle: [],
      inFlightCreatedSinks: new Map(),
    } as never,
    { saveChain: () => Promise.resolve(), executors: () => [] } as never,
    false
  );
  checkpointer.start();
  await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
  await checkpointer.stop();
  const [written] = (append.mock.calls[0]![2] as RollbackJournalSegment).operations;
  expect(written).toMatchObject({ logicalId: 'Key', physicalId: 'AKIA-NEW' });
  expect(startedCredentialReaders(written!, false)).not.toEqual([]);
});

it.each([true, false])('tells to delete a replacement’s unsaved new copy, never an id only spelled anew (replaced: %s)', (wasReplaced) => {
  const error = vi.fn();
  const saved = { Rep: { physicalId: 'old', resourceType: TYPE, properties: {} } };
  reportExpiredCredentials(
    {
      engine: {
        logger: { error },
        options: {},
        secretsRun: { perResourceSecrets: new Map(), secretNameNeedles: new Map() },
        journalCheckpoint: { recorded: new Set(), timestamps: new Set() },
      },
      stackName: STACK,
      newResources: saved,
      failedOperations: [],
      completedOperations: [
        {
          logicalId: 'Rep',
          changeType: 'UPDATE',
          resourceType: TYPE,
          physicalId: 'new',
          wasReplaced,
          previousState: saved.Rep,
        },
      ],
    } as never,
    saved as never
  );
  const text = error.mock.calls.flat().join('\n');
  expect(text.includes('new, the new copy of a replacement')).toBe(wasReplaced);
  expect(text.includes('Delete the listed copy in AWS')).toBe(wasReplaced);
  expect(text).not.toContain('cdkd import');
});

const reportOf = (physicalId: string, over: Record<string, unknown> = {}): string => {
  const secrets: RecordedSecretValues = new Map();
  recordLogOnlyValue(secrets, 's3cr3t-value');
  const error = vi.fn();
  reportExpiredCredentials(
    {
      engine: {
        logger: { error },
        options: {},
        secretsRun: {
          perResourceSecrets: new Map([['R', secrets]]),
          secretNameNeedles: new Map(),
        },
        journalCheckpoint: { recorded: new Set(), timestamps: new Set() },
        ...over,
      },
      stackName: 'Root~Child',
      failedOperations: [],
      completedOperations: [{ logicalId: 'R', changeType: 'CREATE', resourceType: TYPE, physicalId }],
    } as never,
    {}
  );
  return error.mock.calls.flat().join('\n');
};

it('never prints an id that holds a secret', () => {
  const text = reportOf('name-s3cr3t-value');
  expect(text).toContain("--resource '<logical-id=physical-id>'");
  expect(text).not.toContain('s3cr3t-value');
});

it('offers no import inside a nested stack, and names the root', () => {
  const text = reportOf('plain', { options: { parentStackInfo: { parentStack: 'Root' } } });
  expect(text).toMatch(/cdkd force-unlock Root '?Root~Child'?\n {2}cdkd deploy Root$/m);
  expect(text).toContain('delete that resource in AWS');
  expect(text).not.toContain('cdkd import');
});

it('lists no nested row the state already holds', () => {
  const error = vi.fn();
  const row = {
    logicalId: 'Child',
    resourceType: 'AWS::CloudFormation::Stack',
    physicalId: 'arn:cdkd:child',
  };
  reportExpiredCredentials(
    {
      engine: {
        logger: { error },
        options: {},
        secretsRun: { perResourceSecrets: new Map(), secretNameNeedles: new Map() },
        journalCheckpoint: { recorded: new Set(), timestamps: new Set() },
      },
      stackName: STACK,
      failedOperations: [{ ...row, changeType: 'CREATE' }],
      completedOperations: [],
    } as never,
    { Child: { ...row, properties: {} } } as never
  );
  const text = error.mock.calls.flat().join('\n');
  expect(text).toContain(`cdkd deploy ${STACK}`);
  expect(text).not.toContain('arn:cdkd:child');
});

describe('a Cloud Control request still running at the checkpoint', () => {
  const settle = async (op: FailedOperation, policy?: string): Promise<FailedOperation[]> => {
    const sink = new CreatedResourceSink(op.logicalId, TYPE, 2);
    sink.request = { requestToken: 'token-1', acceptedAt: 5 };
    const ops = [op];
    await settleInFlightCreates(
      {
        engine: {
          attemptedResolvedProps: new Map([[op.logicalId, { Name: 'n' }]]),
          replacementRun: {
            attemptedNameGeneration: new Map([[op.logicalId, 3]]),
            oldDeletedBeforeCreate: new Map(),
          },
        },
        template: {
          Resources: {
            [op.logicalId]: { Type: TYPE, ...(policy !== undefined && { DeletionPolicy: policy }) },
          },
        },
        newResources: {},
        inFlightCreatedSinks: new Map([[op.logicalId, sink]]),
      } as never,
      ops
    );
    return ops;
  };
  const pendingCloudControlRequest = expect.objectContaining({
    requestToken: 'token-1',
    acceptedAt: 5,
  });

  it('a replacement’s copy, or one holding a secret, is not promised to the next deploy', async () => {
    schema.fields = ['Id'];
    schema.readOnly = new Set(['Id', 'CreateTime']);
    const op = {
      logicalId: 'R',
      changeType: 'CREATE',
      resourceType: TYPE,
      attemptedProperties: { Name: 'n' },
      pendingCloudControlRequest: { requestToken: 't', abandonedAt: 1, acceptedAt: 1 },
    } as unknown as FailedOperation;
    expect(await nextDeployTakesOver(op)).toBe(true);
    for (const over of [
      { pendingReplacementOf: { physicalId: 'old', resourceType: TYPE } },
      { attemptedProperties: { Name: '{{resolve:secretsmanager:s}}' } },
      { attemptedProperties: undefined },
    ]) {
      expect(await nextDeployTakesOver({ ...op, ...over } as FailedOperation)).toBe(false);
    }
  });

  it('a create keeps its policy and its name generation', async () => {
    const [op] = await settle(
      { logicalId: 'R', changeType: 'CREATE', resourceType: TYPE } as FailedOperation,
      'Retain'
    );
    expect(op).toMatchObject({
      pendingCloudControlRequest,
      deletionPolicy: 'Retain',
      nameGeneration: 2,
    });
  });

  it('a replacement adds the create of its new copy beside the update', async () => {
    const previousState = { physicalId: 'old', resourceType: TYPE, properties: {} };
    const ops = await settle({
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TYPE,
      previousState,
    } as FailedOperation);
    expect(ops).toHaveLength(2);
    expect(ops[1]).toMatchObject({
      changeType: 'CREATE',
      pendingCloudControlRequest,
      pendingReplacementOf: { physicalId: 'old', resourceType: TYPE },
      attemptedProperties: { Name: 'n' },
      nameGeneration: 3,
    });
  });
});
