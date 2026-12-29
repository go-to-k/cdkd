/**
 * destroy-runner `DeletionPolicy: Snapshot` gating (issue #1352) — the
 * template-less twin of the deploy engine's DELETE-branch gating, covering
 * both `cdkd destroy` and `cdkd state destroy` (both route through
 * `runDestroyForStack`). Both polarities of `ctx.skipFinalSnapshot` pinned.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

const runnerWarn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: runnerWarn,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));

const mockEc2Client = { send: vi.fn() };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: () => ({ ec2: mockEc2Client }),
}));

const mockCreatePreDeleteFinalSnapshot = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/final-snapshot.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/final-snapshot.js')
  >('../../../src/provisioning/final-snapshot.js');
  return {
    ...actual,
    createPreDeleteFinalSnapshot: mockCreatePreDeleteFinalSnapshot,
  };
});
// go-to-k/cdkd#6047: the live read-replica read, stubbed so no case reads AWS
// (a standalone instance by default).
const mockDescribeDBInstanceInRegion = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../../../src/provisioning/providers/rds/read-replica.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/rds/read-replica.js')
  >('../../../src/provisioning/providers/rds/read-replica.js');
  return { ...actual, describeDBInstanceInRegion: mockDescribeDBInstanceInRegion };
});

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import { TRANSIENT_RESOLUTION_MESSAGE } from '../../../src/provisioning/secret-principal-resolution.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { THROTTLED_DELETE_BUDGET_MS } from '../../../src/cli/commands/destroy-runner/delete-retry.js';

const REGION = 'us-east-1';

function res(extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys-id',
    resourceType: 'AWS::RDS::DBInstance',
    properties: {},
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

// The under-lock re-read (#5220) needs to see the record each case destroys.
// `makeState` is always evaluated as an ARGUMENT to `runDestroyForStack`
// immediately before `makeCtx` (left-to-right argument evaluation), or into
// a local the case spreads WITHOUT overriding `resources` (every case but
// the one that hands its own ctx a `getState`), so tracking the last call
// here is what `makeCtx`'s default `getState` (below) echoes back.
let lastMadeState: StackState | undefined;

function makeState(resources: Record<string, ResourceState>): StackState {
  const state: StackState = {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
  };
  lastMadeState = state;
  return state;
}

describe('runDestroyForStack — DeletionPolicy: Snapshot (#1352)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();

  /** `makeCtx` whose under-lock re-read (#5220) returns `state` itself. */
  function ctxFor(state: StackState, extra: Record<string, unknown> = {}) {
    const ctx = makeCtx(extra);
    (ctx.stateBackend as unknown as { getState: unknown }).getState = vi.fn(async () => ({
      state,
      etag: 'e',
    }));
    return ctx;
  }

  function makeCtx(extra: Record<string, unknown> = {}) {
    return {
      stateBackend: {
        saveState: mockSaveState,
        deleteState: mockDeleteState,
        getState: vi.fn(async () =>
          lastMadeState ? { state: lastMadeState, etag: 'e' } : null
        ),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      // The runner sources the EBS-snapshot client from the active
      // region-scoped clients ((destroyAwsClients ?? baseAwsClients).ec2).
      baseAwsClients: { ec2: mockEc2Client } as unknown as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      ...extra,
    };
  }

  function deleteContextArg(): Record<string, unknown> {
    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    return mockProviderDelete.mock.calls[0][4] as Record<string, unknown>;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSaveState.mockResolvedValue('"etag"');
    mockDeleteState.mockResolvedValue(undefined);
    mockProviderDelete.mockResolvedValue(undefined);
    mockCreatePreDeleteFinalSnapshot.mockResolvedValue('snap-unit');
    mockDescribeDBInstanceInRegion.mockResolvedValue({});
  });

  it.each([false, true])('keeps a resource with protection only in the last AWS read (removeProtection=%s, #8310)', async (removeProtection) => {
    const state = makeState({
      Dashboard: res({
        resourceType: 'AWS::CloudTrail::Dashboard',
        provisionedBy: 'cc-api',
        properties: { TerminationProtectionEnabled: false },
        observedProperties: { TerminationProtectionEnabled: true },
      }),
    });
    const record = vi.fn();
    const result = await runDestroyForStack('TestStack', state, makeCtx({
      removeProtection, eventRecorder: { record },
    }));
    expect(result.errorCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(mockProviderDelete).not.toHaveBeenCalled();
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'RESOURCE_FAILED',
      error: expect.objectContaining({ message: expect.stringContaining('TerminationProtectionEnabled') }),
    }));
  });

  // go-to-k/cdkd#6770: neither a destroy nor a deploy's teardown of a removed
  // nested child (the same runner, without `stackDestroy`) tells a role or
  // group delete the stack still holds it, so both refuse an out-of-stack
  // instance profile or user instead of stripping it.
  it.each([
    ['a stack destroy', { stackDestroy: true }],
    ["a deploy's nested-child teardown", {}],
  ])('%s: the DeleteContext carries no stackHoldersStillAttached', async (_what, extra) => {
    await runDestroyForStack(
      'TestStack',
      makeState({ R: res({ resourceType: 'AWS::IAM::Role' }) }),
      makeCtx(extra)
    );
    expect(deleteContextArg()).not.toHaveProperty('stackHoldersStillAttached');
  });

  // go-to-k/cdkd#4150: the secret-principal opt-in reaches the provider only
  // when the CALLER (cdkd destroy / state destroy) sets it, carrying the
  // stack's producer-region evidence plus any a parent passed down.
  it('ctx.resolveSecretDerivedPrincipals: the DeleteContext carries own + inherited producer regions', async () => {
    const state = {
      ...makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) }),
      outputReads: [{ sourceStack: 'Producer', sourceRegion: 'us-west-2', outputKey: 'K' }],
    } as unknown as StackState;
    await runDestroyForStack(
      'TestStack',
      state,
      makeCtx({ resolveSecretDerivedPrincipals: { inheritedProducerRegions: ['eu-west-1'] } })
    );
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toEqual({
      importedProducerRegions: ['us-west-2', 'eu-west-1'],
      retryMemo: { detached: new Set() },
    });
  });

  it('the opt-in carries how the principals were trimmed, whatever the policy document holds', async () => {
    const REF = '{{resolve:secretsmanager:n:SecretString:r::}}';
    await runDestroyForStack(
      'TestStack',
      makeState({
        Pol: res({
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', PolicyDocument: { Sid: REF }, Roles: [REF] },
          referenceProvenance: { [REF]: { trimmedAt: { '/properties/Roles/0': 'both' } } },
        } as Partial<ResourceState>),
      }),
      makeCtx({ resolveSecretDerivedPrincipals: {} })
    );
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toMatchObject({
      recordedTrims: new Map([[REF, 'both']]),
    });
  });

  it('go-to-k/cdkd#4879: the opt-in carries the regions the deleted record\'s v12 provenance names', async () => {
    const REF = '{{resolve:secretsmanager:n:SecretString:r::}}';
    await runDestroyForStack(
      'TestStack',
      makeState({
        Pol: res({
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: [REF] },
          referenceProvenance: { [REF]: { region: 'us-west-2' } },
        } as Partial<ResourceState>),
      }),
      makeCtx({ resolveSecretDerivedPrincipals: {} })
    );
    const optIn = deleteContextArg()['resolveSecretDerivedPrincipals'] as Record<string, unknown>;
    expect(optIn['recordedRegions']).toEqual(new Map([[REF, 'us-west-2']]));
  });

  it('go-to-k/cdkd#4879: a record without provenance adds no recorded regions', async () => {
    await runDestroyForStack(
      'TestStack',
      makeState({ Pol: res({ resourceType: 'AWS::IAM::Policy' }) }),
      makeCtx({ resolveSecretDerivedPrincipals: {} })
    );
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).not.toHaveProperty(
      'recordedRegions'
    );
  });

  // go-to-k/cdkd#2115: the stack-destroy flag reaches the provider only when
  // the CALLER (cdkd destroy / state destroy, or a nested delete forwarding its
  // own) sets it — the provider tests pass it by hand, so this pins the wiring.
  it.each([
    ['set by the caller', { stackDestroy: true }, true],
    ['explicitly false', { stackDestroy: false }, false],
    ['absent (a deploy-reached nested removal)', {}, false],
  ])('ctx.stackDestroy %s: the DeleteContext carries it only when true', async (_what, extra, carried) => {
    await runDestroyForStack(
      'TestStack',
      makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) }),
      makeCtx(extra)
    );
    if (carried) {
      expect(deleteContextArg()['stackDestroy']).toBe(true);
    } else {
      expect(deleteContextArg()).not.toHaveProperty('stackDestroy');
    }
  });

  it('go-to-k/cdkd#4156: a destroy of an AWS::IAM::Policy is handed no inline-policy claim predicate', async () => {
    await runDestroyForStack(
      'TestStack',
      makeState({ P: res({ resourceType: 'AWS::IAM::Policy' }) }),
      makeCtx()
    );
    expect(Object.keys(deleteContextArg())).not.toContain('inlinePolicyClaimed');
  });

  it('a transient secret-resolution failure is retried, and when retries run out the record stays', async () => {
    const transient = () =>
      new Error(TRANSIENT_RESOLUTION_MESSAGE, {
        cause: Object.assign(new Error("Key 'k' does not exist"), {
          name: 'ThrottlingException',
          $metadata: {},
        }),
      });
    mockProviderDelete.mockImplementation(() => Promise.reject(transient()));
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof runDestroyForStack>>;
    try {
      const run = runDestroyForStack(
        'TestStack',
        makeState({ Pol: res({ resourceType: 'AWS::IAM::Policy' }) }),
        makeCtx({ resolveSecretDerivedPrincipals: {} })
      );
      await vi.advanceTimersByTimeAsync(THROTTLED_DELETE_BUDGET_MS);
      result = await run;
    } finally {
      vi.useRealTimers();
    }
    // Retried (a throttle in the cause), then an ERROR: the cause's
    // "does not exist" never reads as already deleted.
    expect(mockProviderDelete.mock.calls.length).toBeGreaterThan(4);
    expect(result.errorCount).toBe(1);
    const saved = mockSaveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.resources['Pol']).toBeDefined();
  });

  it('every retry of ONE delete shares the same opt-in object (and so its retryMemo)', async () => {
    vi.useFakeTimers();
    try {
      mockProviderDelete
        .mockRejectedValueOnce(new Error('Failed to delete Pol: Too Many Requests'))
        .mockResolvedValueOnce(undefined);
      const run = runDestroyForStack(
        'TestStack',
        makeState({ Pol: res({ resourceType: 'AWS::IAM::Policy' }) }),
        makeCtx({ resolveSecretDerivedPrincipals: {} })
      );
      await vi.advanceTimersByTimeAsync(5000);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(mockProviderDelete).toHaveBeenCalledTimes(2);
    const [first, second] = mockProviderDelete.mock.calls.map(
      (c) => (c[4] as Record<string, unknown>)['resolveSecretDerivedPrincipals']
    );
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  // go-to-k/cdkd#4887: a nested child destroyed ON ITS OWN does not know the
  // regions its parent reads from. It is still opted in, marked incomplete, so
  // a token its v12 record places in a region resolves there and every other
  // region-less token keeps the skip (the hint names the remedy).
  it('a nested child destroyed ON ITS OWN is opted in with incomplete evidence; through its parent it is complete', async () => {
    const REF = '{{resolve:secretsmanager:n:SecretString:r::}}';
    const child = {
      ...makeState({
        Q: res({
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: [REF] },
        }),
      }),
      outputReads: [{ sourceStack: 'Producer', sourceRegion: 'us-west-2', outputKey: 'K' }],
      parentStack: 'Parent',
    } as unknown as StackState;
    const hint = 'destroy it through its parent stack';
    const hinted = () => runnerWarn.mock.calls.some((c) => String(c[0]).includes(hint));
    const reset = () => {
      vi.clearAllMocks();
      mockSaveState.mockResolvedValue('"etag"');
      mockProviderDelete.mockResolvedValue(undefined);
    };
    await runDestroyForStack('Parent~Child', child, ctxFor(child, { resolveSecretDerivedPrincipals: {} }));
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toEqual({
      importedProducerRegions: ['us-west-2'],
      producerRegionsIncomplete: true,
      retryMemo: { detached: new Set() },
    });
    expect(hinted()).toBe(true);
    // Every region-less token recorded in a region: opted in, and no hint.
    reset();
    const recordedChild = {
      ...child,
      resources: {
        Q: res({
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: [REF] },
          referenceProvenance: { [REF]: { region: 'us-west-2' } },
        } as Partial<ResourceState>),
      },
    } as unknown as StackState;
    await runDestroyForStack('Parent~Child', recordedChild, ctxFor(recordedChild, { resolveSecretDerivedPrincipals: {} }));
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toMatchObject({
      producerRegionsIncomplete: true,
      recordedRegions: new Map([[REF, 'us-west-2']]),
    });
    expect(hinted()).toBe(false);
    // No opt-in (a deploy's nested removal): no hint, even with the record.
    reset();
    await runDestroyForStack('Parent~Child', child, ctxFor(child));
    expect(deleteContextArg()).not.toHaveProperty('resolveSecretDerivedPrincipals');
    expect(hinted()).toBe(false);
    // No such record: no hint.
    reset();
    await runDestroyForStack(
      'Parent~Child',
      { ...makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) }), parentStack: 'Parent' } as unknown as StackState,
      makeCtx({ resolveSecretDerivedPrincipals: {} })
    );
    expect(hinted()).toBe(false);
    // Through the parent: complete evidence, no marker, no hint.
    reset();
    await runDestroyForStack(
      'Parent~Child',
      child,
      ctxFor(child, { resolveSecretDerivedPrincipals: { inheritedProducerRegions: [] } })
    );
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toEqual({
      importedProducerRegions: ['us-west-2'],
      retryMemo: { detached: new Set() },
    });
    expect(hinted()).toBe(false);
    // Through a parent that was itself destroyed on its own: the marker is
    // inherited, never read as complete.
    reset();
    await runDestroyForStack(
      'Parent~Child~Grandchild',
      child,
      ctxFor(child, {
        resolveSecretDerivedPrincipals: {
          inheritedProducerRegions: ['eu-west-1'],
          producerRegionsIncomplete: true,
        },
      })
    );
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toEqual({
      importedProducerRegions: ['us-west-2', 'eu-west-1'],
      producerRegionsIncomplete: true,
      retryMemo: { detached: new Set() },
    });
    expect(hinted()).toBe(true);
  });

  it('go-to-k/cdkd#4887: a top-level stack with no parent is never marked incomplete', async () => {
    await runDestroyForStack(
      'TestStack',
      makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) }),
      makeCtx({ resolveSecretDerivedPrincipals: {} })
    );
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).not.toHaveProperty(
      'producerRegionsIncomplete'
    );
  });

  it('without the runner option the DeleteContext carries no opt-in', async () => {
    const state = makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(deleteContextArg()).not.toHaveProperty('resolveSecretDerivedPrincipals');
  });

  it('a malformed imports / outputReads contributes nothing and fails no delete', async () => {
    const state = {
      ...makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) }),
      imports: {},
      outputReads: [null, 7, { sourceRegion: 5 }],
    } as unknown as StackState;
    const result = await runDestroyForStack(
      'TestStack',
      state,
      makeCtx({ resolveSecretDerivedPrincipals: {} })
    );
    expect(result.errorCount).toBe(0);
    expect(deleteContextArg()['resolveSecretDerivedPrincipals']).toMatchObject({
      importedProducerRegions: [],
    });
  });

  it('a skipped secret-derived principal record keeps the producer evidence in the persisted snapshot', async () => {
    // The first destroy read the reference `ambiguous` and skipped: a re-run
    // must still see the cross-region read, or it classifies it `local`.
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'x' });
    const imports = [
      { sourceStack: 'Producer', sourceRegion: 'us-west-2', exportName: 'E' },
    ];
    const state = {
      ...makeState({
        Pol: res({
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: ['{{resolve:secretsmanager:n:SecretString:r::}}'] },
        }),
      }),
      imports,
    } as unknown as StackState;
    await runDestroyForStack('TestStack', state, makeCtx({ resolveSecretDerivedPrincipals: {} }));
    const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Pol']).toBeDefined();
    expect(saved.imports).toEqual(imports);
  });

  it('a remaining NESTED STACK row keeps the producer evidence too (its child inherits it)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'x' });
    const outputReads = [
      { sourceStack: 'Producer', sourceRegion: 'us-west-2', outputKey: 'K' },
    ];
    const state = {
      ...makeState({ Child: res({ resourceType: 'AWS::CloudFormation::Stack' }) }),
      outputReads,
    } as unknown as StackState;
    await runDestroyForStack('TestStack', state, makeCtx({ resolveSecretDerivedPrincipals: {} }));
    const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputReads).toEqual(outputReads);
    expect(saved).not.toHaveProperty('imports');
  });

  it('a remaining nested stack row on a NON-resolving run (a deploy) strips the evidence', async () => {
    // Only a resolving destroy hands its regions down to a child; without the
    // option, keeping them would refuse the producer's destroy for nothing.
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'x' });
    const state = {
      ...makeState({ Child: res({ resourceType: 'AWS::CloudFormation::Stack' }) }),
      outputReads: [{ sourceStack: 'Producer', sourceRegion: 'us-west-2', outputKey: 'K' }],
    } as unknown as StackState;
    await runDestroyForStack('TestStack', state, makeCtx());
    const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Child']).toBeDefined();
    expect(saved).not.toHaveProperty('outputReads');
  });

  it('a DELETED secret-derived record beside a skipped row: the evidence is stripped', async () => {
    mockProviderDelete.mockImplementation((id: string) =>
      Promise.resolve(id === 'Q' ? { outcome: 'skipped', reason: 'x' } : undefined)
    );
    const state = {
      ...makeState({
        Q: res({ resourceType: 'AWS::SQS::Queue' }),
        Pol: res({
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: 'p', Roles: ['{{resolve:secretsmanager:n:SecretString:r::}}'] },
        }),
      }),
      imports: [{ sourceStack: 'Producer', sourceRegion: 'us-west-2', exportName: 'E' }],
    } as unknown as StackState;
    await runDestroyForStack('TestStack', state, makeCtx({ resolveSecretDerivedPrincipals: {} }));
    const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Pol']).toBeUndefined();
    expect(saved.resources['Q']).toBeDefined();
    expect(saved).not.toHaveProperty('imports');
  });

  it('once no such record remains, the snapshot strips the evidence as before', async () => {
    mockProviderDelete.mockImplementation((id: string) =>
      Promise.resolve(id === 'Q' ? { outcome: 'skipped', reason: 'x' } : undefined)
    );
    const state = {
      ...makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) }),
      imports: [{ sourceStack: 'Producer', sourceRegion: 'us-west-2', exportName: 'E' }],
    } as unknown as StackState;
    await runDestroyForStack('TestStack', state, makeCtx({ resolveSecretDerivedPrincipals: {} }));
    const saved = mockSaveState.mock.calls.at(-1)![2] as StackState;
    expect(saved).not.toHaveProperty('imports');
  });

  it('Tier A type: threads a generated finalSnapshotIdentifier into the DeleteContext', async () => {
    const state = makeState({ Db: res({ deletionPolicy: 'Snapshot' }) });
    const result = await runDestroyForStack('TestStack', state, makeCtx());
    expect(result.errorCount).toBe(0);
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(
      /^phys-id-final-\d{8}-\d{6}$/
    );
  });

  it('ctx.skipFinalSnapshot: true — plain delete, no identifier (opt-out polarity)', async () => {
    const state = makeState({ Db: res({ deletionPolicy: 'Snapshot' }) });
    await runDestroyForStack('TestStack', state, makeCtx({ skipFinalSnapshot: true }));
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('policy absent on a type whose CFn default is Delete — plain delete, no snapshot machinery', async () => {
    const state = makeState({ Q: res({ resourceType: 'AWS::SQS::Queue' }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    expect(mockCreatePreDeleteFinalSnapshot).not.toHaveBeenCalled();
  });

  describe('issue #4030: an absent policy is CloudFormation default Snapshot for RDS', () => {
    it.each([
      ['a standalone DBInstance', res()],
      ['a DBCluster', res({ resourceType: 'AWS::RDS::DBCluster' })],
    ])('%s: threads a generated finalSnapshotIdentifier', async (_label, resource) => {
      const state = makeState({ Db: resource });
      const result = await runDestroyForStack('TestStack', state, makeCtx());
      expect(result.errorCount).toBe(0);
      expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-id-final-/);
    });

    it('a cluster-member DBInstance keeps the plain delete (its CFn default is Delete)', async () => {
      const state = makeState({ Db: res({ properties: { DBClusterIdentifier: 'c1' } }) });
      await runDestroyForStack('TestStack', state, makeCtx());
      expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    });

    it('an explicit Delete keeps the plain delete', async () => {
      const state = makeState({ Db: res({ deletionPolicy: 'Delete' }) });
      await runDestroyForStack('TestStack', state, makeCtx());
      expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    });

    it('--skip-final-snapshot opts out, and says so to the provider (issue #4029)', async () => {
      const state = makeState({ Db: res() });
      await runDestroyForStack('TestStack', state, makeCtx({ skipFinalSnapshot: true }));
      expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
      expect(deleteContextArg()['skipFinalSnapshot']).toBe(true);
    });

    it('without --skip-final-snapshot the context carries no opt-out', async () => {
      const state = makeState({ Db: res() });
      await runDestroyForStack('TestStack', state, makeCtx());
      expect(deleteContextArg()).not.toHaveProperty('skipFinalSnapshot');
    });

    it.each([
      ['a standalone DBInstance', res({ provisionedBy: 'cc-api' })],
      ['a DBCluster', res({ resourceType: 'AWS::RDS::DBCluster', provisionedBy: 'cc-api' })],
      // go-to-k/cdkd#8543: CloudFormation's default is Delete for it, so the policy is explicit.
      [
        'a DocDB cluster',
        res({ resourceType: 'AWS::DocDB::DBCluster', provisionedBy: 'cc-api', deletionPolicy: 'Snapshot' }),
      ],
    ])(
      'go-to-k/cdkd#7906: cc-api-routed %s: the identifier goes to the Cloud Control provider, which hands it to the SDK provider',
      async (_label, resource) => {
        const state = makeState({ Db: resource });
        const result = await runDestroyForStack('TestStack', state, makeCtx());
        expect(result.errorCount).toBe(0);
        expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-id-final-/);
        expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
      }
    );
  });

  it('issue #3993: threads the recorded DeletionPolicy into the DeleteContext', async () => {
    const state = makeState({ Db: res({ deletionPolicy: 'Delete' }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
    expect(deleteContextArg()).not.toHaveProperty('owedItems');
  });

  it("issue #4157: threads the deleted record's attributes into the DeleteContext", async () => {
    const attributes = { RepositoryId: 'id-recorded-4157' };
    const state = makeState({ Db: res({ deletionPolicy: 'Delete', attributes, acceptedCreateOnlyDrops: ['SnapshotIdentifier'], unsettledProperties: ['Replicas'], unsettledItems: { 'Replicas.ScalableTargets.eu-west-1.All': ['-'] } }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(deleteContextArg()['recordedAttributes']).toEqual(attributes);
    expect(deleteContextArg()['recordedCreateOnlyDrops']).toEqual(['SnapshotIdentifier']);
    expect(deleteContextArg()['owedItems']).toEqual(
      new Map([['Replicas.ScalableTargets.eu-west-1.All', new Set(['-'])]])
    );
  });

  it("go-to-k/cdkd#4043: threads the deleted record's noEchoLeaves into the DeleteContext", async () => {
    const noEchoLeaves = [['MasterUserPassword']];
    const state = makeState({ Db: res({ deletionPolicy: 'Delete', noEchoLeaves }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(deleteContextArg()['recordedNoEchoLeaves']).toEqual(noEchoLeaves);
  });

  it("go-to-k/cdkd#6309: threads the deleted record's typedPayloadLeaves into the DeleteContext", async () => {
    const typedPayloadLeaves = [['Count']];
    const state = makeState({ Db: res({ deletionPolicy: 'Delete', typedPayloadLeaves }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(deleteContextArg()['recordedTypedPayloadLeaves']).toEqual(typedPayloadLeaves);
  });

  it.each([
    // A standalone RDS instance: CloudFormation's absent default is Snapshot.
    ['AWS::RDS::DBInstance', 'Snapshot'],
    // Issue #4029: every other type's absent default is Delete, which lets a
    // Cloud Control-routed Neptune cluster avoid its handler's snapshot.
    ['AWS::Neptune::DBCluster', 'Delete'],
    ['AWS::SQS::Queue', 'Delete'],
  ])('an absent recorded policy on %s reaches the provider as %s', async (resourceType, expected) => {
    const state = makeState({ Db: res({ resourceType }) });
    await runDestroyForStack('TestStack', state, makeCtx({ skipFinalSnapshot: true }));
    expect(deleteContextArg()['deletionPolicy']).toBe(expected);
  });

  it('AWS::EC2::Volume: pre-delete snapshot dispatcher runs before the plain delete', async () => {
    const testStart = Date.now();
    const state = makeState({
      Vol: res({ resourceType: 'AWS::EC2::Volume', deletionPolicy: 'Snapshot' }),
    });
    const ctx = makeCtx();
    const result = await runDestroyForStack('TestStack', state, ctx);
    expect(result.errorCount).toBe(0);
    expect(mockCreatePreDeleteFinalSnapshot).toHaveBeenCalledWith(
      'AWS::EC2::Volume',
      'phys-id',
      'Vol',
      ctx.baseAwsClients,
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: {} } }
    );
    // go-to-k/cdkd#6473: the attempt start this delete began at.
    const attempt = (mockCreatePreDeleteFinalSnapshot.mock.calls[0]![5] as { attemptStartedAt: number })
      .attemptStartedAt;
    expect(attempt).toBeGreaterThanOrEqual(testStart);
    expect(attempt).toBeLessThanOrEqual(Date.now());
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('AWS::ElastiCache::ReplicationGroup: routed through the dispatcher (#1353)', async () => {
    const state = makeState({
      Cache: res({
        resourceType: 'AWS::ElastiCache::ReplicationGroup',
        deletionPolicy: 'Snapshot',
        attributes: { FromTheRecord: 'x' },
      }),
    });
    const result = await runDestroyForStack('TestStack', state, makeCtx());
    expect(result.errorCount).toBe(0);
    expect(mockCreatePreDeleteFinalSnapshot).toHaveBeenCalledWith(
      'AWS::ElastiCache::ReplicationGroup',
      'phys-id',
      'Cache',
      expect.anything(),
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: { FromTheRecord: 'x' } } }
    );
  });

  it('unsupported Snapshot-tagged type: per-resource error, resource preserved in state', async () => {
    const state = makeState({
      Cluster: res({ resourceType: 'AWS::S3::Bucket', deletionPolicy: 'Snapshot' }),
    });
    const result = await runDestroyForStack('TestStack', state, makeCtx());
    expect(result.errorCount).toBe(1);
    expect(mockProviderDelete).not.toHaveBeenCalled();
    // State file NOT deleted — the resource is still live in AWS.
    expect(mockDeleteState).not.toHaveBeenCalled();
  });

  it.each([
    ['an RDS cluster recording an unresolved GlobalClusterIdentifier', 'AWS::RDS::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
    ['a Neptune cluster in a global cluster', 'AWS::Neptune::DBCluster', { GlobalClusterIdentifier: 'g1' }],
  ])(
    'go-to-k/cdkd#7906: cc-api-routed %s: refused from the record before any delete',
    async (_label, resourceType, properties) => {
      const state = makeState({
        Cl: res({ resourceType, properties, deletionPolicy: 'Snapshot', provisionedBy: 'cc-api' }),
      });
      const record = vi.fn();
      const result = await runDestroyForStack('TestStack', state, makeCtx({ eventRecorder: { record } }));
      expect(result.errorCount).toBe(1);
      expect(mockProviderDelete).not.toHaveBeenCalled();
      expect(mockDeleteState).not.toHaveBeenCalled();
      const failed = record.mock.calls
        .map((c) => c[0] as { eventType: string; error?: { message?: string; code?: string } })
        .filter((e) => e.eventType === 'RESOURCE_FAILED');
      expect(failed).toHaveLength(1);
      expect(failed[0].error?.message).toContain('which has no final-snapshot delete parameter');
    }
  );

  // go-to-k/cdkd#8543: no snapshot-capable type lacks a hand-off any more (DocDB
  // gained one), so the refusal is the record-dependent one.
  it('cc-api-routed atomic record with no SDK hand-off (a Neptune cluster in a global cluster): per-resource refusal, no delete, state preserved', async () => {
    const state = makeState({
      Db: res({
        resourceType: 'AWS::Neptune::DBCluster',
        deletionPolicy: 'Snapshot',
        provisionedBy: 'cc-api',
        properties: { GlobalClusterIdentifier: 'g1' },
      }),
    });
    const record = vi.fn();
    const result = await runDestroyForStack('TestStack', state, makeCtx({ eventRecorder: { record } }));
    expect(result.errorCount).toBe(1);
    expect(mockProviderDelete).not.toHaveBeenCalled();
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(mockDescribeDBInstanceInRegion).not.toHaveBeenCalled();
    // WHICH error refused: the real builder's text, as the failure event records it.
    const failed = record.mock.calls
      .map((c) => c[0] as { eventType: string; error?: { message?: string } })
      .filter((e) => e.eventType === 'RESOURCE_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0].error?.message).toContain('which has no final-snapshot delete parameter');
  });

  it('go-to-k/cdkd#6047: cc-api-routed live read replica — deleted without a snapshot, not refused', async () => {
    mockDescribeDBInstanceInRegion.mockResolvedValueOnce({
      ReadReplicaSourceDBInstanceIdentifier: 'source-db',
    });
    const state = makeState({
      Db: res({ deletionPolicy: 'Snapshot', provisionedBy: 'cc-api' }),
    });
    const result = await runDestroyForStack('TestStack', state, makeCtx());
    expect(result.errorCount).toBe(0);
    expect(mockProviderDelete).toHaveBeenCalledTimes(1);
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    // The policy still reaches Cloud Control, so its RDS delegation (#3993)
    // stays off and the delete goes to DeleteResource, whose handler skips a
    // replica's snapshot itself.
    expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
    expect(deleteContextArg()).not.toHaveProperty('skipFinalSnapshot');
    expect(mockDescribeDBInstanceInRegion).toHaveBeenCalledWith('phys-id', REGION);
  });

  it.each([
    ['not a live replica', () => mockDescribeDBInstanceInRegion.mockResolvedValueOnce({})],
    [
      'unreadable',
      () => mockDescribeDBInstanceInRegion.mockRejectedValueOnce(new Error('Rate exceeded')),
    ],
    [
      'already gone (go-to-k/cdkd#7906 run evidence)',
      () =>
        mockDescribeDBInstanceInRegion.mockRejectedValueOnce(
          Object.assign(new Error('DBInstance phys-id not found.'), {
            name: 'DBInstanceNotFoundFault',
          })
        ),
    ],
  ])(
    'go-to-k/cdkd#7906: cc-api-routed, %s — deleted with the final snapshot, not refused',
    async (_label, arrange) => {
      arrange();
      const state = makeState({
        Db: res({ deletionPolicy: 'Snapshot', provisionedBy: 'cc-api' }),
      });
      const result = await runDestroyForStack('TestStack', state, makeCtx());
      expect(mockDescribeDBInstanceInRegion).toHaveBeenCalledTimes(1);
      expect(result.errorCount).toBe(0);
      expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-id-final-/);
    }
  );

  it('go-to-k/cdkd#6047: the SDK route never asks (its provider reads the instance itself)', async () => {
    const state = makeState({ Db: res({ deletionPolicy: 'Snapshot' }) });
    await runDestroyForStack('TestStack', state, makeCtx());
    expect(mockDescribeDBInstanceInRegion).not.toHaveBeenCalled();
    expect(deleteContextArg()['finalSnapshotIdentifier']).toEqual(expect.any(String));
  });

  it('cc-api-routed atomic type + skipFinalSnapshot: true — deletes plainly (opt-out)', async () => {
    const state = makeState({
      Db: res({ deletionPolicy: 'Snapshot', provisionedBy: 'cc-api' }),
    });
    const result = await runDestroyForStack(
      'TestStack',
      state,
      makeCtx({ skipFinalSnapshot: true })
    );
    expect(result.errorCount).toBe(0);
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('EBS snapshot failure whose message contains "does not exist" is NOT read as already-deleted', async () => {
    // The snapshot-wait wrapper (issue #1352 reviewer catch): a raw
    // InvalidSnapshot.NotFound from the wait poll must surface as a
    // per-resource FAILURE — the runner's "not found = already deleted"
    // heuristic would otherwise drop the live, un-snapshotted volume from
    // state without deleting it.
    const { CdkdError } = await import('../../../src/utils/error-handler.js');
    mockCreatePreDeleteFinalSnapshot.mockRejectedValueOnce(
      new CdkdError(
        'Failed while waiting for final snapshot snap-x of Vol (vol-1): The snapshot does not exist.',
        'FINAL_SNAPSHOT_FAILED'
      )
    );
    const state = makeState({
      Vol: res({ resourceType: 'AWS::EC2::Volume', deletionPolicy: 'Snapshot' }),
    });
    const result = await runDestroyForStack('TestStack', state, makeCtx());
    expect(result.errorCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(mockProviderDelete).not.toHaveBeenCalled();
    expect(mockDeleteState).not.toHaveBeenCalled();
  });

  it('unsupported type + skipFinalSnapshot: true — deletes plainly (explicit opt-out)', async () => {
    const state = makeState({
      Cluster: res({ resourceType: 'AWS::S3::Bucket', deletionPolicy: 'Snapshot' }),
    });
    const result = await runDestroyForStack(
      'TestStack',
      state,
      makeCtx({ skipFinalSnapshot: true })
    );
    expect(result.errorCount).toBe(0);
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });
});

describe('nested-stack --skip-final-snapshot threading (source pin)', () => {
  // `cdkd deploy --skip-final-snapshot` reaches a whole-nested-stack removal
  // only through ctx.options (the parent DeployEngineOptions); destroy paths
  // thread ctx.destroyOptions. Pin BOTH reads on live (uncommented) lines so
  // neither direction silently regresses (reviewer catch, issue #1352).
  it('NestedStackProvider.delete reads the flag from destroyOptions AND options', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(
      new URL(
        // `delete()`'s body, in the provider's companion directory (go-to-k/cdkd#5835).
        '../../../src/provisioning/providers/nested-stack/delete.ts',
        import.meta.url
      ),
      'utf8'
    );
    const liveLines = src.split('\n').filter((l) => !l.trim().startsWith('//'));
    expect(
      liveLines.some((l) => l.includes('ctx.destroyOptions?.skipFinalSnapshot === true'))
    ).toBe(true);
    expect(liveLines.some((l) => l.includes('ctx.options?.skipFinalSnapshot === true'))).toBe(
      true
    );
  });
});
