/**
 * go-to-k/cdkd#9548: `cdkd rollback` re-creating a failed delete-first replacement's old copy under
 * its old id stamps the op only after the step's save. A run stopped at ANY write after AWS answered
 * the create, the stamp's own write failing included, must leave a re-run that never sends a second
 * create: a copy whose saved identity AWS reads is recognised, and one the save never named is
 * refused before any create. Each case re-runs from the world as each write left it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  readCurrentState: vi.fn(),
  resourceIdentity: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    getProvider: () => provider,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/resource-name.js')>()),
  fallbackNamePathFor: () => undefined,
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TYPE = 'AWS::IAM::Role';
const ID = 'my-role';
const OLD_ROLE_ID = 'rid-old';

const rec = (roleId: string) => ({
  physicalId: ID,
  resourceType: TYPE,
  properties: { RoleName: ID, AssumeRolePolicyDocument: {} },
  attributes: { RoleId: roleId, Arn: `arn:aws:iam::111111111111:role/${ID}` },
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

const deleteFirstOp = (): FailedOperation => ({
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: ID,
  previousState: rec(OLD_ROLE_ID),
  attemptedProperties: { RoleName: ID, Description: 'v2' },
  oldDeletedBeforeCreate: true,
  forwardCopyLeft: false,
});

interface World {
  state: StackState;
  segments: Array<Record<string, unknown>>;
  /** The RoleId AWS holds under the name, if any. */
  live: string | undefined;
  collisions: number;
  minted: number;
}

interface Snapshot {
  after: string;
  state: StackState;
  segments: Array<Record<string, unknown>>;
  live: string | undefined;
}

let world: World;
let snapshots: Snapshot[];
let failRewrites = 0;

const snap = (after: string): void => {
  snapshots.push({
    after,
    state: structuredClone(world.state),
    segments: structuredClone(world.segments),
    live: world.live,
  });
};

function install(): void {
  world = {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: { R: rec(OLD_ROLE_ID) },
      outputs: {},
      lastModified: 1,
      destroyUnsettled: { since: 1, inFlight: ['R'], by: 'deploy', markedAt: { R: 1 } },
    } as StackState,
    segments: [{ runId: 'run-1', timestamp: 1, operations: [], failedOperations: [deleteFirstOp()] }],
    live: undefined,
    collisions: 0,
    minted: 0,
  };
  snapshots = [];
}

function restore(s: Snapshot): void {
  world.state = structuredClone(s.state);
  world.segments = structuredClone(s.segments);
  world.live = s.live;
}

function wire(): void {
  const backend = {
    ...rollbackJournalFake(),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn(async () => readAtKeyRegion(structuredClone(world.state), REGION)),
    loadRollbackJournal: vi.fn(async () =>
      (
      world.segments.length === 0
        ? null
        : { journalVersion: 1, stackName: STACK, region: REGION, segments: structuredClone(world.segments) }
      ) as unknown as RollbackJournal | null
    ),
    saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
      world.state = structuredClone(state);
      snap('save');
      return 'etag';
    }),
    stackRef: (stack: string, region: string) => `${stack} (${region})`,
    popRollbackJournalSegment: vi.fn(async () => {
      world.segments.pop();
      snap('pop');
      return world.segments.length;
    }),
    setRollbackJournalFailedOperations: vi.fn(async (_s: string, _r: string, ops: unknown[]) => {
      const segment = world.segments.at(-1)!;
      if (ops.length === 0) delete segment['failedOperations'];
      else segment['failedOperations'] = structuredClone(ops);
      snap('strip');
    }),
    rewriteRollbackJournalFailedOperations: vi.fn(
      async (
        _s: string,
        _r: string,
        rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
      ) => {
        if (failRewrites > 0) {
          failRewrites--;
          throw new Error('SlowDown');
        }
        let changed = 0;
        for (const segment of world.segments) {
          const ops = (segment['failedOperations'] as FailedOperation[] | undefined) ?? [];
          segment['failedOperations'] = ops.flatMap((op) => {
            const out = rewrite(op, segment as unknown as RollbackJournalSegment);
            if (out !== op) changed++;
            return out === null ? [] : [structuredClone(out)];
          });
        }
        snap('stamp');
        return changed;
      }
    ),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  } satisfies RollbackJournalFakeShape;
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

const run = async (): Promise<unknown> => {
  wire();
  return await rollbackCommand(STACK, {
    yes: true,
    stateBucket: 'b',
    region: REGION,
  } as unknown as Parameters<typeof rollbackCommand>[1]).then(
    () => undefined,
    (error: unknown) => error
  );
};

const markNames = (id: string): boolean =>
  (world.state.destroyUnsettled?.inFlight ?? []).includes(id);
const journaled = (): FailedOperation[] =>
  world.segments.flatMap((s) => (s['failedOperations'] as FailedOperation[] | undefined) ?? []);
const journaledAt = (p: Snapshot): FailedOperation[] =>
  p.segments.flatMap((s) => (s['failedOperations'] as FailedOperation[] | undefined) ?? []);
const warned = (): string =>
  [...vi.mocked(logger['warn'] as (m: string) => void).mock.calls, ...vi.mocked(logger['error'] as (m: string) => void).mock.calls]
    .map((c) => String(c[0]))
    .join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  failRewrites = 0;
  provider.create.mockImplementation(async (logicalId: string) => {
    if (world.live !== undefined) {
      world.collisions++;
      throw new ProvisioningError(
        'EntityAlreadyExists: Role with name my-role already exists.',
        TYPE,
        logicalId,
        ID,
        Object.assign(new Error('Role with name my-role already exists.'), {
          name: 'EntityAlreadyExists',
          $metadata: { httpStatusCode: 409 },
        })
      );
    }
    world.minted++;
    world.live = `rid-new-${world.minted}`;
    snap('create');
    return { physicalId: ID, attributes: { RoleId: world.live, Arn: rec(world.live).attributes.Arn } };
  });
  provider.delete.mockResolvedValue(undefined);
  provider.readCurrentState.mockImplementation(async () =>
    world.live !== undefined ? { RoleName: ID } : RESOURCE_NOT_FOUND
  );
  provider.resourceIdentity.mockImplementation(async () => world.live ?? RESOURCE_NOT_FOUND);
});

describe('a re-run reads the old id before re-creating an unstamped copy (#9548)', () => {
  it('a first run reads the free id once and creates the copy once', async () => {
    install();
    expect(await run()).toBeUndefined();
    expect(provider.resourceIdentity).toHaveBeenCalledTimes(1);
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(world.segments).toEqual([]);
  });

  for (const stampFailures of [0, 1, 2]) {
    it(`never sends a second create from any write after the create (${stampFailures} stamp write failures)`, async () => {
      install();
      failRewrites = stampFailures;
      await run();
      expect(provider.create).toHaveBeenCalledTimes(1);
      const created = snapshots.findIndex((s) => s.after === 'create');
      expect(created).toBeGreaterThanOrEqual(0);
      const points = snapshots.slice(created);
      expect(points[0]!.after).toBe('create');
      expect(points[1]!.after).toBe('save');
      for (const point of points) {
        restore(point);
        if (world.segments.length === 0) continue;
        world.collisions = 0;
        failRewrites = 0;
        vi.mocked(provider.create).mockClear();
        vi.mocked(logger['warn'] as () => void).mockClear();
        vi.mocked(logger['error'] as () => void).mockClear();
        vi.mocked(logger['info'] as () => void).mockClear();
        const error = await run();
        expect({ after: point.after, collisions: world.collisions }).toEqual({
          after: point.after,
          collisions: 0,
        });
        expect(provider.create).not.toHaveBeenCalled();
        if (point.after === 'create') {
          // The record still names the deleted old copy: the copy is not proven this stack's.
          expect(error).toBeInstanceOf(Error);
          // The integration test's needle.
          expect(warned()).toContain('Cannot re-create R (AWS::IAM::Role) under its old id');
          expect(journaled().map((op) => op.logicalId)).toEqual(['R']);
          expect(world.state.resources['R']?.attributes?.['RoleId']).toBe(OLD_ROLE_ID);
        } else {
          expect(error).toBeUndefined();
          expect(world.segments).toEqual([]);
          const infos = vi.mocked(logger['info'] as (m: string) => void).mock.calls.map((c) => String(c[0]));
          const stamped = journaledAt(point).some((op) => op.recreatedPhysicalId === ID);
          // The integration test's needle: an unstamped op is recognised by the read.
          expect(infos.some((m) => m.includes('Rollback: R (AWS::IAM::Role) was already re-created by an earlier rollback'))).toBe(
            !stamped && journaledAt(point).length > 0
          );
          expect(world.state.resources['R']?.attributes?.['RoleId']).toBe(world.live);
          expect({ after: point.after, marked: markNames('R') }).toEqual({ after: point.after, marked: false });
        }
      }
    });
  }

  it('sends the create when the deleted old copy still reads under its id (its delete still running)', async () => {
    install();
    world.live = OLD_ROLE_ID;
    provider.create.mockImplementation(async () => {
      world.live = 'rid-new-9';
      return { physicalId: ID, attributes: { RoleId: world.live } };
    });
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
  });

  it('refuses before any create when another role holds the name', async () => {
    install();
    world.live = 'rid-foreign';
    expect(await run()).toBeInstanceOf(Error);
    expect(provider.create).not.toHaveBeenCalled();
    expect(journaled().map((op) => op.logicalId)).toEqual(['R']);
    expect(world.state.resources['R']?.attributes?.['RoleId']).toBe(OLD_ROLE_ID);
  });

  it('sends the create, as before, when the identity read fails', async () => {
    install();
    provider.resourceIdentity.mockRejectedValue(
      Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
    );
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
  });
});
