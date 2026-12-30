/**
 * go-to-k/cdkd#9656: every writer and reader of the journal's `leftLiveReads` for the reads of a
 * copy a failure left live: the reads it saves (`leftLiveReadsOf`), the journal's shape and merge,
 * what a re-run makes of them (`savedReaders`), each gated delete kind they hold, and the confirmed
 * delete of the reader's copy that lets them go.
 *
 * NoDeleteUnderReader (CdkdMovedIdCleanup.tla, SaveCopyReads) -> the `holds` cases.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  gatedDeleteSend,
  registryHolders,
  type DeleteRegistry,
  type GatedDeleteKind,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import { withLeftLiveReads } from '../../../src/deployment/rollback-executor/left-live-reads.js';
import { failedOpsSetter } from '../../../src/cli/commands/rollback/deferred-readers.js';
import {
  leftLiveReadersOf,
  leftLiveReadsOf,
  savedReaders,
  type LeftLiveReader,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { mergedLeftLiveReads, parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  EQUAL_ID_HOOK_TYPES,
  equalIdScopeBag,
  equalIdScopeOf,
} from '../../../src/deployment/type-change-guard.js';

const SSM = 'AWS::SSM::Parameter';
const BUCKET = 'AWS::S3::Bucket';
const CR = 'Custom::Thing';

const rec = (physicalId: string, resourceType: string, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType,
  properties: { Name: physicalId },
  attributes: {},
  dependencies,
});

const STATE = { X: rec('/x-2', SSM), R: rec('r-2', CR), B: rec('b-1', BUCKET, ['X']) };
const LEFT_B = { logicalId: 'B', physicalId: 'b-2', resourceType: BUCKET };
// The copy's own entry: what it reads by logical id, for an id with no copy known yet.
const ownB = (reads: string[]) => ({
  logicalId: 'B',
  physicalId: 'b-2',
  readers: [],
  leftBy: [{ ...LEFT_B, reads }],
});

describe('what a stopped pass saves of the copies it left live (#9656)', () => {
  const B_COPY: LeftLiveReader = { logicalId: 'B', record: rec('b-2', BUCKET, ['X', 'R']) };
  const reads = (reader: LeftLiveReader, extra: LeftLiveReader[] = []) =>
    leftLiveReadsOf([reader, ...extra], STATE);

  it('a copy a failure left saves a read of each copy of every id it reads, of every type', () => {
    expect(reads(B_COPY)).toEqual([
      ownB(['X', 'R']),
      { logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] },
      // A custom resource's id: also the moved-id cleanup's read, as before.
      { logicalId: 'R', physicalId: 'r-2', readers: ['B'], leftBy: [LEFT_B] },
    ]);
  });

  it('and of each copy the registry or a listed row names under that id', () => {
    const xCopy: LeftLiveReader = { logicalId: 'X', record: rec('/x-3', SSM), seeded: true };
    const row = { logicalId: 'X', supersededAt: 1, state: rec('/x-4', SSM) };
    expect(leftLiveReadsOf([{ ...B_COPY, record: rec('b-2', BUCKET, ['X']) }, xCopy], STATE, [row])).toEqual([
      ownB(['X']),
      { logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] },
      { logicalId: 'X', physicalId: '/x-3', readers: [], leftBy: [LEFT_B] },
      { logicalId: 'X', physicalId: '/x-4', readers: [], leftBy: [LEFT_B] },
    ]);
  });

  it('a copy with no record of its reads saves a read of every id but its own', () => {
    const saved = reads({ logicalId: 'B', record: rec('b-2', BUCKET), readsUnknown: true });
    expect(saved[0]).toEqual({ logicalId: 'B', physicalId: 'b-2', readers: [], leftBy: [{ ...LEFT_B, readsUnknown: true }] });
    const others = saved.slice(1);
    expect(others.map((r) => r.logicalId).sort()).toEqual(['R', 'X']);
    expect(others.every((r) => JSON.stringify(r.leftBy) === JSON.stringify([LEFT_B]))).toBe(true);
  });

  for (const [name, reader] of [
    ['a copy a policy kept', { ...B_COPY, byPolicy: true }],
    ['a seeded copy no site noted (a re-run seeds it again)', { ...B_COPY, seeded: true }],
    ['a copy whose deferred delete is undecided', { ...B_COPY, waiting: true }],
    ['a copy its own record names with its reads', { logicalId: 'B', record: rec('b-1', BUCKET, ['X']) }],
  ] as const) {
    it(`saves no failure read for ${name}`, () => {
      expect(reads(reader as LeftLiveReader).filter((r) => r.leftBy !== undefined)).toEqual([]);
    });
  }

  for (const [name, record] of [
    ['no physical id', { ...rec('', BUCKET, ['X']) }],
    ['no type', { ...rec('b-2', '', ['X']) }],
  ] as const) {
    it(`saves nothing for a copy with ${name}, which the journal would refuse`, () => {
      expect(reads({ logicalId: 'B', record }).filter((r) => r.leftBy !== undefined)).toEqual([]);
    });
  }

  it("saves no failure read for a failed op's attempt (its own revert decides for it)", () => {
    const attempt: LeftLiveReader = { logicalId: 'B', attempt: true, record: rec('b-2', BUCKET, ['X']) };
    expect(reads(attempt).filter((r) => r.leftBy !== undefined)).toEqual([]);
  });
});

describe("the journal's shape for them (#9656)", () => {
  const body = (leftLiveReads: unknown) =>
    JSON.stringify({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], leftLiveReads }],
    });

  it('parses the reader copies a failure left', () => {
    const read = { logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] };
    expect(parseRollbackJournal(body([read]), 'S').segments[0]?.leftLiveReads).toEqual([read]);
  });

  for (const leftBy of [{}, [{ logicalId: 'B', physicalId: 'b-2' }], [{ ...LEFT_B, physicalId: '' }], ['B']]) {
    it(`refuses a malformed reader copy list ${JSON.stringify(leftBy)}`, () => {
      expect(() =>
        parseRollbackJournal(body([{ logicalId: 'X', physicalId: '/x-2', readers: [], leftBy }]), 'S')
      ).toThrow(/leftLiveReads must be an array/);
    });
  }

  it('a merge unions reader copies per read, once each, and keeps a read with none bare', () => {
    const other = { logicalId: 'C', physicalId: 'c-2', resourceType: SSM };
    expect(
      mergedLeftLiveReads(
        [{ logicalId: 'X', physicalId: '/x-2', readers: ['N'] }],
        [{ logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [other, LEFT_B] }],
        [{ logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] }],
        [{ logicalId: 'R', physicalId: 'r-2', readers: ['N'] }]
      )
    ).toEqual([
      { logicalId: 'X', physicalId: '/x-2', readers: ['N'], leftBy: [LEFT_B, other] },
      { logicalId: 'R', physicalId: 'r-2', readers: ['N'] },
    ]);
  });
});

describe('what a re-run holds for them (#9656)', () => {
  const saved = () =>
    savedReaders([{ logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] }]);
  const registry = (): DeleteRegistry => ({ leftLiveReaders: saved(), pending: [], records: {} });
  const holders = (reg: DeleteRegistry, kind: GatedDeleteKind, logicalId: string, physicalId: string) =>
    registryHolders({ kind, logicalId, physicalId, resourceType: SSM, properties: { Name: physicalId } }, reg)
      .leftLive;

  for (const kind of ['new-copy', 'readopt', 'created', 'recreate-leftover', 'failed-create', 'in-update-old', 'moved-off'] as const) {
    it(`holds the ${kind} delete of the copy it read`, () => {
      expect(holders(registry(), kind, 'X', '/x-2')).toEqual(['B']);
    });
  }

  for (const kind of ['new-copy', 'in-update-old', 'moved-off'] as const) {
    it(`holds the ${kind} delete of any other copy of the logical id it read, as the stopped pass did`, () => {
      expect(holders(registry(), kind, 'X', '/x-9')).toEqual(['B']);
    });

    it(`holds the ${kind} delete of the copy it read under a logical id the re-run knows no alias of`, () => {
      expect(holders(registry(), kind, 'Y', '/x-2')).toEqual(['B']);
    });
  }

  it("the copy's own entry holds what it reads by logical id, not whatever shares its id", () => {
    const reg: DeleteRegistry = { leftLiveReaders: savedReaders([ownB(['X'])]), pending: [] };
    expect(holders(reg, 'new-copy', 'X', '/x-9')).toEqual(['B']);
    expect(holders(reg, 'new-copy', 'Y', 'b-2')).toEqual([]);
  });

  it("holds nothing of the reader's own logical id, nor another id's other copy", () => {
    expect(holders(registry(), 'new-copy', 'B', '/x-2')).toEqual([]);
    expect(holders(registry(), 'new-copy', 'Y', '/y-1')).toEqual([]);
  });

  it('a read a policy-kept copy saved (readers only) holds no new copy, as CloudFormation', () => {
    const reg: DeleteRegistry = {
      leftLiveReaders: savedReaders([{ logicalId: 'X', physicalId: '/x-2', readers: ['B'] }]),
      pending: [],
    };
    expect(holders(reg, 'new-copy', 'X', '/x-2')).toEqual([]);
    expect(holders(reg, 'in-update-old', 'X', '/x-2')).toEqual([]);
  });
});

describe("a confirmed delete of the reader's copy lets its saved reads go (#9656)", () => {
  const send = (registry: DeleteRegistry, logicalId: string, physicalId: string, resourceType: string) =>
    gatedDeleteSend({
      target: { kind: 'new-copy', logicalId, physicalId, resourceType, properties: { Name: physicalId } },
      registry,
      provider: { delete: vi.fn(async () => undefined) } as unknown as ResourceProvider,
      resourceType,
      properties: {},
      context: {},
      printing: { ctx: {}, op: { logicalId }, secrets: new Map() } as never,
      retry: { logger: { debug: vi.fn(), warn: vi.fn() } as never, isInterrupted: undefined, mask: (t: string) => t },
    })();
  const registry = (): DeleteRegistry => ({
    leftLiveReaders: savedReaders([{ logicalId: 'X', physicalId: '/x-2', readers: ['N'], leftBy: [LEFT_B] }]),
    pending: [],
  });
  const failed = (reg: DeleteRegistry) => reg.leftLiveReaders.filter((r) => r.failed === true).length;

  it("goes once B's copy is deleted, and the plain saved read stays", async () => {
    const reg = registry();
    await send(reg, 'B', 'b-2', BUCKET);
    expect(failed(reg)).toBe(0);
    expect(reg.leftLiveReaders.map((r) => r.logicalId)).toEqual(['N']);
  });

  for (const [name, logicalId, physicalId, type] of [
    ["B's other copy", 'B', 'b-1', BUCKET],
    ["another logical id's copy of that id", 'C', 'b-2', BUCKET],
    ['a copy of that id of another type', 'B', 'b-2', SSM],
  ] as const) {
    it(`stays when ${name} is deleted`, async () => {
      const reg = registry();
      await send(reg, logicalId, physicalId, type);
      expect(failed(reg)).toBe(1);
    });
  }
});

describe("`cdkd rollback`'s reads writer saves the copies its listed rows name (#9656)", () => {
  it('a read through a row this run listed names that row\'s copy', async () => {
    const backend = { addRollbackJournalEvidence: vi.fn(async () => undefined) };
    const host = { supersededResources: [{ logicalId: 'X', supersededAt: 1, state: rec('/x-3', SSM) }] };
    leftLiveReadersOf(host).push({ logicalId: 'B', record: rec('b-2', BUCKET, ['X']) });
    const evidence = { replaying: vi.fn() } as unknown as Parameters<typeof withLeftLiveReads>[0];
    const saver = withLeftLiveReads(
      evidence,
      backend,
      { stackName: 'S', region: 'us-east-1', logger: { warn: vi.fn() }, host, stateResources: { X: rec('/x-2', SSM) } },
      () => false,
      vi.fn()
    );
    saver.replaying([] as never, { timestamp: 1 } as never);
    expect(await saver.saveReads()).toBe(true);
    expect(backend.addRollbackJournalEvidence).toHaveBeenCalledWith(
      'S',
      'us-east-1',
      {
        leftLiveReads: [
          ownB(['X']),
          { logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] },
          { logicalId: 'X', physicalId: '/x-3', readers: [], leftBy: [LEFT_B] },
        ],
      },
      { timestamp: 1 }
    );
  });
});

describe('a seeded copy is saved before its segment leaves the journal (#9656)', () => {
  const saverFor = (host: object, evidence: Record<string, unknown> = {}) => {
    const backend = { addRollbackJournalEvidence: vi.fn(async () => undefined) };
    const saver = withLeftLiveReads(
      { replaying: vi.fn(), pop: vi.fn(), markLeft: vi.fn(async () => true), save: vi.fn(), ...evidence } as never,
      backend,
      { stackName: 'S', region: 'us-east-1', logger: { warn: vi.fn() }, host, stateResources: { X: rec('/x-2', SSM) } },
      () => false,
      vi.fn()
    );
    saver.replaying([] as never, { timestamp: 1 } as never);
    return { saver, backend };
  };
  const seededHost = (listed: boolean) => {
    const host = listed ? { supersededResources: [{ logicalId: 'B', supersededAt: 1, state: rec('b-2', BUCKET, ['X']) }] } : {};
    leftLiveReadersOf(host).push({ logicalId: 'B', record: rec('b-2', BUCKET, ['X']), seeded: true });
    return host;
  };
  const savedB = [ownB(['X']), { logicalId: 'X', physicalId: '/x-2', readers: [], leftBy: [LEFT_B] }];

  it('a pop saves it first', async () => {
    const { saver, backend } = saverFor(seededHost(false));
    await saver.pop([] as never, [] as never, {} as never, {});
    expect(backend.addRollbackJournalEvidence).toHaveBeenCalledWith('S', 'us-east-1', { leftLiveReads: savedB }, { timestamp: 1 });
  });

  it("a nested child's markLeft saves it first", async () => {
    const { saver, backend } = saverFor(seededHost(false));
    expect(await saver.markLeft([] as never, {} as never, {})).toBe(true);
    expect(backend.addRollbackJournalEvidence).toHaveBeenCalledWith('S', 'us-east-1', { leftLiveReads: savedB }, { timestamp: 1 });
  });

  it("a failed-op strip saves the seeded copies of the ops' logical ids it may remove, and no other", async () => {
    const host = seededHost(false);
    leftLiveReadersOf(host).push({ logicalId: 'C', record: rec('c-2', BUCKET, ['X']), seeded: true });
    const { saver, backend } = saverFor(host);
    const setOps = vi.fn(async () => undefined);
    const set = failedOpsSetter({ setRollbackJournalFailedOperations: setOps }, 'S', 'us-east-1', saver.saveReads);
    await set([], [{ logicalId: 'B' } as never]);
    expect(backend.addRollbackJournalEvidence).toHaveBeenCalledWith('S', 'us-east-1', { leftLiveReads: savedB }, { timestamp: 1 });
    expect(setOps).toHaveBeenCalledTimes(1);
  });

  it('a step save does not: the segment still seeds it, and a later delete would leave its read', async () => {
    const { saver, backend } = saverFor(seededHost(false));
    expect(await saver.saveReads()).toBe(true);
    await saver.save();
    expect(backend.addRollbackJournalEvidence).not.toHaveBeenCalled();
  });

  it('a pop does not save one a listed row names: the state keeps that row', async () => {
    const { saver, backend } = saverFor(seededHost(true));
    await saver.pop([] as never, [] as never, {} as never, {});
    expect(backend.addRollbackJournalEvidence).not.toHaveBeenCalled();
  });
});

describe('a saved read of a copy whose id is shared carries its scope (#9656)', () => {
  const STAGE = 'AWS::ApiGateway::Stage';
  const stage = (api: string): ResourceState => ({
    physicalId: 'prod',
    resourceType: STAGE,
    properties: { RestApiId: api, StageName: 'prod', Variables: { token: 'resolved-secret' } },
    attributes: {},
    dependencies: ['X'],
  });
  const saved = () => leftLiveReadsOf([{ logicalId: 'S', record: stage('api-2') }], STATE);
  const registry = (): DeleteRegistry => ({ leftLiveReaders: savedReaders(saved()), pending: [] });
  const sendStage = (reg: DeleteRegistry, api: string) =>
    gatedDeleteSend({
      target: { kind: 'new-copy', logicalId: 'S', physicalId: 'prod', resourceType: STAGE, properties: stage(api).properties },
      registry: reg,
      provider: { delete: vi.fn(async () => undefined) } as unknown as ResourceProvider,
      resourceType: STAGE,
      properties: {},
      context: {},
      printing: { ctx: {}, op: { logicalId: 'S' }, secrets: new Map() } as never,
      retry: { logger: { debug: vi.fn(), warn: vi.fn() } as never, isInterrupted: undefined, mask: (t: string) => t },
    })();

  it('saves the scope with the reader copy, and no other member of its bag', () => {
    expect(saved().find((r) => r.logicalId === 'X')?.leftBy).toEqual([
      { logicalId: 'S', physicalId: 'prod', resourceType: STAGE, scope: { RestApiId: 'api-2' } },
    ]);
    expect(JSON.stringify(saved())).not.toContain('resolved-secret');
  });

  it("saves a custom resource reader's service token alone", () => {
    const cr: ResourceState = {
      physicalId: 'k-2',
      resourceType: CR,
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', Secret: 'resolved-secret' },
      attributes: {},
      dependencies: ['X'],
    };
    const reads = leftLiveReadsOf([{ logicalId: 'K', record: cr }], STATE);
    expect(reads.find((r) => r.logicalId === 'X')?.leftBy?.[0]?.scope).toEqual({
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h',
    });
    expect(JSON.stringify(reads)).not.toContain('resolved-secret');
  });

  it("goes once that stage's own copy is deleted", async () => {
    const reg = registry();
    await sendStage(reg, 'api-2');
    expect(reg.leftLiveReaders).toEqual([]);
  });

  it("stays when the same id on another API is deleted", async () => {
    const reg = registry();
    await sendStage(reg, 'api-1');
    expect(reg.leftLiveReaders.length).toBe(2);
  });
});

describe('the saved scope keeps every member the identity reads (#9656)', () => {
  const full = {
    FunctionName: 'fn',
    SourceSecurityGroupName: 'sg-name',
    SourceSecurityGroupId: 'sg-1',
    CidrIp: '10.0.0.0/8',
    CidrIpv6: '::/0',
    SourcePrefixListId: 'pl-1',
    GroupName: 'g',
    DatabaseName: 'db',
    CatalogId: 'c',
    ConnectionInput: { Name: 'conn', Other: 'x' },
    RestApiId: 'api',
    ApiId: 'api2',
    Description: 'not a scope',
  };
  for (const type of [...EQUAL_ID_HOOK_TYPES, 'AWS::Glue::Connection']) {
    it(`${type}: the identity reads the same scope from the saved bag`, () => {
      const bag = equalIdScopeBag(type, full);
      expect(bag).toBeDefined();
      expect(equalIdScopeOf(type, bag)).toEqual(equalIdScopeOf(type, full));
      expect(bag).not.toHaveProperty('Description');
    });
  }
});
