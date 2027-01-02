/**
 * go-to-k/cdkd#9977: once a deploy's credentials expire, neither its state nor its journal can be
 * written, so the creates in progress are journaled shortly before. Driven through
 * `DeployEngine.deploy`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import {
  reportCreatedResource,
  reportCreateRequest,
} from '../../../src/provisioning/created-resource-sink.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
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

interface Session {
  sessionToken?: string;
  expiration?: Date;
}

describe('the journal written before the credentials expire (go-to-k/cdkd#9977)', () => {
  let append: ReturnType<typeof vi.fn>;
  let drop: ReturnType<typeof vi.fn>;
  let saveState: ReturnType<typeof vi.fn>;
  let readSession: ReturnType<typeof vi.fn>;
  let identityRead: () => Promise<string | undefined>;
  let sessionDead: boolean;
  /** What AWS answers for the slow create's identity; without one the next deploy deletes nothing. */
  let identity: string | undefined;
  let settleSlow: { resolve: () => void; fail: (error: Error) => void } | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    sessionDead = false;
    identity = 'identity-1';
    identityRead = async () => identity;
    settleSlow = undefined;
  });
  afterEach(() => vi.useRealTimers());

  function deploy(
    session: () => Session | undefined,
    report: (logicalId: string) => void = (id) => reportCreatedResource(id, TYPE, 'phys-slow'),
    options: Record<string, unknown> = {}
  ): Promise<unknown> {
    const provider = {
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
      delete: vi.fn().mockResolvedValue(undefined),
      resourceIdentity: vi.fn(() => identityRead()),
    };
    const state: StackState = {
      version: 8,
      stackName: STACK,
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: Date.now(),
    };
    append = vi.fn(() => (sessionDead ? Promise.reject(expired()) : Promise.resolve()));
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
    const changes = new Map([create(FAST), create(SLOW)]);
    const template: CloudFormationTemplate = {
      Resources: { [FAST]: { Type: TYPE, Properties: {} }, [SLOW]: { Type: TYPE, Properties: {} } },
    };
    let etag = 0;
    saveState = vi.fn(() =>
      sessionDead ? Promise.reject(expired()) : Promise.resolve(`e${++etag}`)
    );
    const deploying = new DeployEngine(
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
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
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
        hasChanges: vi.fn().mockReturnValue(true),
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
    ).deploy(STACK, template);
    deploying.catch(() => undefined);
    return deploying;
  }

  const slowInFlight = async (): Promise<void> => {
    // The engine's first lazy imports take real time, which fake timers do not pass.
    for (let i = 0; i < 5000 && settleSlow === undefined; i++) {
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
    const deploying = deploy(in20Minutes(), (id) => reportCreateRequest(id, TYPE, 'token-1'));
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    const op = segmentOf(0).failedOperations!.find((o) => o.logicalId === SLOW)!;
    expect(op).toMatchObject({
      provisionedBy: 'cc-api',
      pendingCloudControlRequest: { requestToken: 'token-1' },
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

  it('supersedes the checkpoint before the cleanup deletes when its drop fails', async () => {
    const deploying = deploy(in20Minutes());
    await slowInFlight();
    await vi.advanceTimersByTimeAsync(19 * MINUTE);
    drop.mockRejectedValue(new Error('503'));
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
    expect(errors()).toContain('picked up by the next deploy');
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
      new RegExp(`cdkd import ${STACK} --resource '?Slow=phys-slow'?\\n  cdkd deploy ${STACK}`)
    );
  });
});
