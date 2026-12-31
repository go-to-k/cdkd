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
  import: vi.fn(),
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

/** A type cdkd records no AWS identity for: only the tag or the stamp can prove its copy. */
const NO_IDENTITY_TYPE = 'AWS::Kinesis::Stream';
let recordedType = TYPE;
let declared: Record<string, unknown> = {};

const rec = (roleId: string) => ({
  physicalId: ID,
  resourceType: recordedType,
  properties: { RoleName: ID, AssumeRolePolicyDocument: {}, Description: 'v1', ...declared },
  attributes: { RoleId: roleId, Arn: `arn:aws:iam::111111111111:role/${ID}` },
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

const TOKEN = 'token-1';
const MARKER = 'cdkd:rollback-recreate';
let journalsToken = false;

const deleteFirstOp = (): FailedOperation => ({
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: recordedType,
  provisionedBy: 'sdk',
  physicalId: ID,
  previousState: rec(OLD_ROLE_ID),
  attemptedProperties: { RoleName: ID, Description: 'v2' },
  oldDeletedBeforeCreate: true,
  forwardCopyLeft: false,
  ...(journalsToken && { recreateToken: TOKEN }),
});

type Bag = Record<string, unknown>;

interface World {
  state: StackState;
  segments: Array<Record<string, unknown>>;
  /** The RoleId AWS holds under the name, if any. */
  live: string | undefined;
  tags: Array<{ Key: string; Value: string }>;
  description: string | undefined;
  collisions: number;
  minted: number;
}

interface Snapshot {
  after: string;
  state: StackState;
  segments: Array<Record<string, unknown>>;
  live: string | undefined;
  tags: Array<{ Key: string; Value: string }>;
  description: string | undefined;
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
    tags: structuredClone(world.tags),
    description: world.description,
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
    tags: [],
    description: undefined,
    collisions: 0,
    minted: 0,
  };
  snapshots = [];
}

function restore(s: Snapshot): void {
  world.state = structuredClone(s.state);
  world.segments = structuredClone(s.segments);
  world.live = s.live;
  world.tags = structuredClone(s.tags);
  world.description = s.description;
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
    addRollbackJournalEvidence: vi.fn(async () => undefined),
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
  journalsToken = false;
  recordedType = TYPE;
  declared = {};
  provider.create.mockImplementation(async (logicalId: string, _type: string, props: Bag) => {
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
    world.tags = structuredClone((props['Tags'] as World['tags'] | undefined) ?? []);
    // AWS holds the role before the provider's later calls: a kill here leaves it half made.
    snap('create');
    world.description = props['Description'] as string | undefined;
    snap('created');
    return { physicalId: ID, attributes: { RoleId: world.live, Arn: rec(world.live).attributes.Arn } };
  });
  provider.delete.mockResolvedValue(undefined);
  provider.readCurrentState.mockImplementation(async () =>
    world.live !== undefined
      ? {
          RoleName: ID,
          AssumeRolePolicyDocument: {},
          ...(world.description !== undefined && { Description: world.description }),
          Tags: structuredClone(world.tags),
        }
      : RESOURCE_NOT_FOUND
  );
  provider.resourceIdentity.mockImplementation(async () => world.live ?? RESOURCE_NOT_FOUND);
  provider.import.mockImplementation(async () => ({
    physicalId: ID,
    attributes: { RoleId: world.live, Arn: rec('x').attributes.Arn },
  }));
  // The provider's own tag diff: what `previous` names and `desired` lacks is removed.
  provider.update.mockImplementation(
    async (_l: string, id: string, _t: string, desired: Bag, previous: Bag) => {
      const keys = (bag: Bag): string[] =>
        ((bag['Tags'] as World['tags'] | undefined) ?? []).map((tag) => tag.Key);
      const gone = keys(previous).filter((key) => !keys(desired).includes(key));
      world.tags = world.tags.filter((tag) => !gone.includes(tag.Key));
      if (desired['Description'] !== previous['Description']) {
        world.description = desired['Description'] as string | undefined;
      }
      snap(gone.length > 0 ? 'untag' : 'update');
      return { physicalId: id, wasReplaced: false };
    }
  );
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
      expect(points[1]!.after).toBe('created');
      expect(points[2]!.after).toBe('save');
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
        if (point.after === 'create' || point.after === 'created') {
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

describe('a re-run proves a copy by the tag its re-create carried (#9625)', () => {
  const carriesMarker = (): boolean => world.tags.some((tag) => tag.Key === MARKER);
  const infos = (): string =>
    vi
      .mocked(logger['info'] as (m: string) => void)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');

  beforeEach(() => {
    journalsToken = true;
  });

  it('a clean run creates once, tagged, and leaves neither the tag nor a record of it', async () => {
    install();
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(provider.create.mock.calls[0]![2]).toMatchObject({
      Tags: [{ Key: MARKER, Value: TOKEN }],
    });
    expect(world.tags).toEqual([]);
    expect(JSON.stringify(world.state)).not.toContain(MARKER);
    // The tag outlives every step that still needs it.
    const after = snapshots.map((s) => s.after);
    expect(after.indexOf('untag')).toBeGreaterThan(after.indexOf('stamp'));
  });

  for (const stampFailures of [0, 1, 2]) {
    it(`a run stopped at any write converges on the re-run (${stampFailures} stamp write failures)`, async () => {
      install();
      failRewrites = stampFailures;
      await run();
      const points = snapshots.slice(snapshots.findIndex((s) => s.after === 'create'));
      expect(points.map((p) => p.after)).toEqual(expect.arrayContaining(['create', 'created', 'save']));
      for (const point of points) {
        restore(point);
        if (world.segments.length === 0) continue;
        const { live } = world;
        world.collisions = 0;
        failRewrites = 0;
        provider.create.mockClear();
        const error = await run();
        expect({ after: point.after, error }).toEqual({ after: point.after, error: undefined });
        expect(provider.create).not.toHaveBeenCalled();
        expect({
          after: point.after,
          live: world.live,
          recorded: world.state.resources['R']?.attributes?.['RoleId'],
          description: world.description,
          segments: world.segments,
          marked: markNames('R'),
          tagged: carriesMarker(),
          inState: JSON.stringify(world.state).includes(MARKER),
        }).toEqual({
          after: point.after,
          live,
          recorded: live,
          description: 'v1',
          segments: [],
          marked: false,
          tagged: false,
          inState: false,
        });
      }
    });
  }

  it('completes a half-made copy with only what it lacks, and says it was not created again', async () => {
    install();
    await run();
    restore(snapshots.find((s) => s.after === 'create')!);
    provider.update.mockClear();
    vi.mocked(logger['info'] as () => void).mockClear();
    expect(await run()).toBeUndefined();
    const [, id, , desired, previous] = provider.update.mock.calls[0]!;
    expect(id).toBe(ID);
    expect(desired).toMatchObject({ Description: 'v1' });
    expect(previous).toEqual({ RoleName: ID, AssumeRolePolicyDocument: {} });
    // The integration test's needle.
    expect(infos()).toContain(
      'Rollback: R (AWS::IAM::Role) was already re-created by an earlier rollback that stopped before recording it'
    );
    expect(infos()).not.toContain('Rollback: re-creating R');
  });

  it('records what the completing update could not finish as unsettled', async () => {
    install();
    await run();
    restore(snapshots.find((s) => s.after === 'create')!);
    const send = provider.update.getMockImplementation()!;
    provider.update.mockImplementationOnce(async (...args: Parameters<typeof send>) => ({
      ...(await send(...args)),
      leftUnsettled: ['Description'],
      leftUnsettledItems: { Description: ['part'] },
    }));
    expect(await run()).toBeUndefined();
    expect(world.state!.resources['R']).toMatchObject({
      unsettledProperties: ['Description'],
      unsettledItems: { Description: ['part'] },
    });
  });

  it('sends no completing update for a complete copy', async () => {
    install();
    await run();
    restore(snapshots.find((s) => s.after === 'created')!);
    provider.update.mockClear();
    expect(await run()).toBeUndefined();
    // Only the tag removal.
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(world.tags).toEqual([]);
  });

  for (const [name, tags] of [
    ['untagged', []],
    ["tagged by another op's token", [{ Key: MARKER, Value: 'token-2' }]],
    ["tagged with the token under another key", [{ Key: 'other', Value: TOKEN }]],
  ] as const) {
    it(`refuses a copy that is ${name}, sending nothing`, async () => {
      install();
      world.live = 'rid-foreign';
      world.tags = [...tags];
      expect(await run()).toBeInstanceOf(Error);
      expect(warned()).toContain('Cannot re-create R (AWS::IAM::Role) under its old id');
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.update).not.toHaveBeenCalled();
      expect(world.tags).toEqual([...tags]);
      expect(journaled()).toHaveLength(1);
    });
  }

  it('refuses, keeping the journal, when completing the copy fails, and the next run finishes', async () => {
    install();
    await run();
    restore(snapshots.find((s) => s.after === 'create')!);
    provider.update.mockRejectedValueOnce(
      Object.assign(new Error('bad'), { name: 'ValidationError', $metadata: { httpStatusCode: 400 } })
    );
    provider.create.mockClear();
    expect(await run()).toBeInstanceOf(Error);
    expect(journaled()).toHaveLength(1);
    expect(world.tags).toHaveLength(1);
    expect(await run()).toBeUndefined();
    expect(world.description).toBe('v1');
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('re-creates without the tag when the caller may not tag', async () => {
    install();
    const make = provider.create.getMockImplementation()!;
    provider.create.mockImplementation(async (logicalId: string, type: string, props: Bag) => {
      if (props['Tags'] !== undefined) {
        throw new ProvisioningError(
          'not authorized to perform: iam:TagRole',
          TYPE,
          logicalId,
          ID,
          Object.assign(new Error('denied'), {
            name: 'AccessDenied',
            $metadata: { httpStatusCode: 403 },
          })
        );
      }
      return await make(logicalId, type, props);
    });
    expect(await run()).toBeUndefined();
    expect(provider.create).toHaveBeenCalledTimes(2);
    expect(provider.update).not.toHaveBeenCalled();
    expect(world.segments).toEqual([]);
  });

  it('does not resend a create refused for another reason', async () => {
    install();
    provider.create.mockRejectedValue(
      new ProvisioningError(
        'bad',
        TYPE,
        'R',
        ID,
        Object.assign(new Error('bad'), { name: 'MalformedPolicyDocument', $metadata: { httpStatusCode: 400 } })
      )
    );
    expect(await run()).toBeInstanceOf(Error);
    expect(provider.create).toHaveBeenCalledTimes(1);
  });

  it('a failed tag removal only warns', async () => {
    install();
    provider.update.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
    );
    expect(await run()).toBeUndefined();
    expect(world.segments).toEqual([]);
    expect(warned()).toContain(`the re-created R keeps the tag ${MARKER}: it could not be removed: `);
  });

  for (const stampFailures of [0, 1, 2]) {
    it(`a type with no recorded identity converges from any write too (${stampFailures} stamp write failures)`, async () => {
      recordedType = NO_IDENTITY_TYPE;
      provider.resourceIdentity.mockResolvedValue(undefined);
      install();
      failRewrites = stampFailures;
      await run();
      expect(provider.create).toHaveBeenCalledTimes(1);
      // With no stamp and no identity the tag is the only proof left, so it stays, and is named.
      const stampedAtAll = snapshots.some((s) => s.after === 'stamp');
      expect(carriesMarker()).toBe(!stampedAtAll);
      expect(warned().includes(`keeps the tag ${MARKER}`)).toBe(!stampedAtAll);
      const points = snapshots.slice(snapshots.findIndex((s) => s.after === 'create'));
      for (const point of points) {
        restore(point);
        if (world.segments.length === 0) continue;
        failRewrites = 0;
        provider.create.mockClear();
        const error = await run();
        expect({ after: point.after, error }).toEqual({ after: point.after, error: undefined });
        expect(provider.create).not.toHaveBeenCalled();
        expect({
          after: point.after,
          description: world.description,
          segments: world.segments,
          tagged: carriesMarker(),
          inState: JSON.stringify(world.state).includes(MARKER),
        }).toEqual({
          after: point.after,
          description: 'v1',
          segments: [],
          tagged: false,
          inState: false,
        });
      }
    });
  }

  it("never creates again over a leftover tag that is another op's", async () => {
    install();
    await run();
    restore(snapshots.find((s) => s.after === 'stamp')!);
    world.tags = [{ Key: MARKER, Value: 'token-2' }];
    provider.create.mockClear();
    provider.update.mockClear();
    expect(await run()).toBeUndefined();
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
    expect(world.tags).toEqual([{ Key: MARKER, Value: 'token-2' }]);
  });

  it('a restored copy whose secret is gone keeps the tag, and only warns', async () => {
    install();
    await run();
    const stamped = snapshots.find((s) => s.after === 'stamp')!;
    for (const op of journaledAt(stamped)) {
      op.previousState!.properties['Description'] = '{{resolve:secretsmanager:gone:SecretString:k}}';
    }
    restore(stamped);
    vi.mocked(logger['warn'] as () => void).mockClear();
    provider.update.mockClear();
    expect(await run()).toBeUndefined();
    expect(world.segments).toEqual([]);
    expect(provider.update).not.toHaveBeenCalled();
    expect(warned()).toContain(`the re-created R keeps the tag ${MARKER}: it could not be removed: `);
  });

  it.each<[string, () => void]>([
    [
      'the deleted copy recorded no identity',
      () => {
        delete (journaled()[0]!.previousState!.attributes as Bag)['RoleId'];
      },
    ],
    [
      'the saved copy has none',
      () => {
        const make = provider.create.getMockImplementation()!;
        provider.create.mockImplementation(async (...args: unknown[]) => ({
          ...(await make(...args)),
          attributes: {},
        }));
      },
    ],
    [
      "the forward run's own copy may be live",
      () => {
        delete journaled()[0]!.forwardCopyLeft;
      },
    ],
  ])('with no stamp the tag stays when %s', async (_name, arrange) => {
    install();
    arrange();
    failRewrites = 9;
    await run();
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(carriesMarker()).toBe(true);
    expect(warned()).toContain('the journal could not record the re-create');
  });

  it("removes the tag against the copy's own recorded identity, on the first run and on a re-run", async () => {
    install();
    await run();
    const identityOf = (call: unknown[]): unknown =>
      (call[5] as { recordedAttributes?: Bag }).recordedAttributes?.['RoleId'];
    expect(provider.update.mock.calls.map(identityOf)).toEqual(['rid-new-1']);
    restore(snapshots.find((s) => s.after === 'stamp')!);
    provider.update.mockClear();
    await run();
    expect(provider.update.mock.calls.map(identityOf)).toEqual(['rid-new-1']);
  });

  it('keeps the tag out of the record when the create reports what it sent', async () => {
    const make = provider.create.getMockImplementation()!;
    provider.create.mockImplementation(async (logicalId: string, type: string, props: Bag) => ({
      ...(await make(logicalId, type, props)),
      effectiveProperties: structuredClone(props),
    }));
    install();
    expect(await run()).toBeUndefined();
    expect(JSON.stringify(world.state)).not.toContain(MARKER);
  });

  it("a user's own tag under the key is sent and kept as declared", async () => {
    declared = { Tags: [{ Key: MARKER, Value: 'mine' }] };
    install();
    expect(await run()).toBeUndefined();
    expect(provider.create.mock.calls[0]![2]).toMatchObject({ Tags: [{ Key: MARKER, Value: 'mine' }] });
    expect(world.tags).toEqual([{ Key: MARKER, Value: 'mine' }]);
    expect(world.state.resources['R']?.properties['Tags']).toEqual([{ Key: MARKER, Value: 'mine' }]);
    expect(world.state.resources['R']?.observedProperties?.['Tags']).toEqual([
      { Key: MARKER, Value: 'mine' },
    ]);
  });
});
