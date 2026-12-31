/**
 * go-to-k/cdkd#9651: the delete gate is the one registry verdict of every rollback delete, read at
 * send time. Each kind's read relation is driven over every registry entry shape; the send refuses
 * a held target before any mark or AWS call, also when the decision to send came earlier.
 *
 * NoDeleteUnderReader, RegistryRead, QueuedRead (CdkdMovedIdCleanup.tla) -> every row.
 */
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  confirmGone,
  EMPTY_DELETE_REGISTRY,
  gatedDeleteSend,
  registryHolders,
  ROLLBACK_DELETE_HELD,
  type DeleteRegistry,
  type GatedDeleteKind,
  type GatedDeleteTarget,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import {
  holdingEntries,
  type LeftLiveReader,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { seedMayBeLive } from '../../../src/deployment/rollback-executor/left-live-seed.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { deleteChangedNothing } from '../../../src/provisioning/delete-started.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CdkdError } from '../../../src/utils/error-handler.js';

const rec = (physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType: 'Custom::Thing',
  properties,
  attributes: {},
  dependencies,
});

type Entry = { shape: string; reader: LeftLiveReader };
type Read = 'depends' | 'names-id' | 'both' | 'neither';

/** An entry of each shape the registry holds, reading the target T (`t-id`) as `read` says. */
function entries(read: Read): Entry[] {
  const deps = read === 'depends' || read === 'both' ? ['T'] : [];
  const props = read === 'names-id' || read === 'both' ? { Up: 't-id' } : { Up: 'other' };
  const r = rec('l-id', props, deps);
  return [
    { shape: 'unrecorded', reader: { logicalId: 'L', record: r } },
    { shape: 'policy', reader: { logicalId: 'L', record: r, byPolicy: true } },
    { shape: 'attempt', reader: { logicalId: 'L', record: { ...r, dependencies: [] }, attempt: true } },
    { shape: 'saved', reader: { logicalId: 'L', record: { ...r, properties: { reads: props.Up } }, saved: true } },
    // No record says what the copy reads: whatever its bag or dependencies hold, it reads anything.
    { shape: 'unknown', reader: { logicalId: 'L', record: r, seeded: true, readsUnknown: true } },
  ];
}

/** What each kind holds for: `true` for an entry shape and read that must keep the target. */
function expected(kind: GatedDeleteKind, shape: string, read: Read): boolean {
  if (shape === 'unknown') return true;
  switch (kind) {
    case 'new-copy':
    case 'readopt':
    case 'kept-copy':
    case 'created':
    case 'recreate-leftover':
    case 'failed-create':
      // CloudFormation deletes under a Retain-kept reader; a failed op's own revert decides for it.
      return shape === 'unrecorded' && (read === 'depends' || read === 'both');
    case 'moved-off':
      // An attempt's leaves may land on any resource: its dependencies say nothing.
      if (shape === 'attempt') return read === 'names-id' || read === 'both';
      // A copy left live reads what it depends on, however its bag spells it; a saved read names
      // the id it holds.
      if (shape === 'saved') return read === 'both';
      return read === 'depends' || read === 'both';
    case 'in-update-old':
      // A provider's in-update delete is CloudFormation's new-copy delete: failures only.
      return shape === 'unrecorded' && (read === 'depends' || read === 'both');
  }
}

const KINDS: GatedDeleteKind[] = ['new-copy', 'readopt', 'kept-copy', 'created', 'moved-off', 'in-update-old', 'recreate-leftover', 'failed-create'];
const READS: Read[] = ['depends', 'names-id', 'both', 'neither'];
const target = (kind: GatedDeleteKind): GatedDeleteTarget => ({
  kind,
  logicalId: 'T',
  physicalId: 't-id',
  resourceType: 'Custom::Thing',
  ...((kind === 'moved-off' || kind === 'in-update-old') && {
    record: { physicalId: 't-id', attributes: {} },
  }),
});

describe('registryHolders: one verdict per kind over every registry entry (#9651)', () => {
  for (const kind of KINDS) {
    for (const read of READS) {
      for (const { shape, reader } of entries(read)) {
        const want = expected(kind, shape, read);
        it(`${kind}: a ${shape} entry that ${read === 'neither' ? 'does not read' : `${read}`} the target ${want ? 'holds' : 'does not hold'} it`, () => {
          const registry: DeleteRegistry = { leftLiveReaders: [reader], pending: [] };
          expect(registryHolders(target(kind), registry).leftLive).toEqual(want ? ['L'] : []);
        });
      }
    }
  }

  for (const kind of KINDS) {
    for (const read of READS) {
      // A queued moved-off id is held like an unrecorded copy: the cleanup may still keep it.
      const want = expected(kind, 'unrecorded', read);
      it(`${kind}: an unlisted queued moved-off id that ${read} the target ${want ? 'holds' : 'does not hold'} it`, () => {
        const deps = read === 'depends' || read === 'both' ? ['T'] : [];
        const props = read === 'names-id' || read === 'both' ? { Up: 't-id' } : { Up: 'other' };
        const registry = {
          leftLiveReaders: [],
          pending: [{ logicalId: 'K', sent: rec('k-id', props, deps), superseded: undefined }],
        } as unknown as DeleteRegistry;
        expect(registryHolders(target(kind), registry).queued).toEqual(want ? ['K'] : []);
      });
    }
  }

  it('a leftover is held by a copy naming it inside an ARN or path', () => {
    for (const kind of ['recreate-leftover', 'failed-create'] as const) {
      for (const leaf of ['arn:aws:iam::123456789012:role/t-id', 'arn:aws:sqs:us-east-1:123456789012:t-id']) {
        const reader: LeftLiveReader = { logicalId: 'L', record: rec('l-id', { Up: leaf }, ['T']) };
        expect(registryHolders(target(kind), { leftLiveReaders: [reader], pending: [] }).leftLive).toEqual(['L']);
      }
    }
  });

  it("two failed creates whose attempts name each other's ids never hold each other", () => {
    const attempt = (id: string, names: string): LeftLiveReader => ({
      logicalId: id,
      attempt: true,
      record: rec('', { Tags: [{ Key: 'pair', Value: names }] }, []),
    });
    const registry: DeleteRegistry = {
      leftLiveReaders: [attempt('A', 'b-id'), attempt('B', 'a-id')],
      pending: [],
    };
    const of = (logicalId: string, physicalId: string) =>
      registryHolders({ kind: 'failed-create', logicalId, physicalId, resourceType: 'Custom::Thing' }, registry);
    expect(of('A', 'a-id')).toEqual({ leftLive: [], queued: [], attempting: [] });
    expect(of('B', 'b-id')).toEqual({ leftLive: [], queued: [], attempting: [] });
  });

  it("a seeded reader holds a new copy it names by an attribute of the copy's own entry", () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [
        {
          logicalId: 'T',
          seeded: true,
          record: { ...rec('https://sqs.example/123/t-q', {}), attributes: { Arn: 'arn:aws:sqs:us-east-1:123:t-q' } },
        },
        { logicalId: 'L', seeded: true, record: rec('l-id', { Queue: 'arn:aws:sqs:us-east-1:123:t-q' }, ['T']) },
      ],
      pending: [],
    };
    const held = registryHolders(
      {
        kind: 'new-copy',
        logicalId: 'T',
        physicalId: 'https://sqs.example/123/t-q',
        resourceType: 'Custom::Thing',
      },
      registry
    );
    expect(held.leftLive).toEqual(['L']);
  });

  it('the target itself never holds itself', () => {
    for (const kind of KINDS) {
      const self: LeftLiveReader = { logicalId: 'T', record: rec('t-id', { Up: 't-id' }, ['T']) };
      const h = registryHolders(target(kind), { leftLiveReaders: [self], pending: [] });
      expect([...h.leftLive, ...h.queued]).toEqual([]);
    }
  });

  it('the plan asks the same verdict over an empty registry', () => {
    for (const kind of KINDS) {
      expect(registryHolders(target(kind), EMPTY_DELETE_REGISTRY)).toEqual({ leftLive: [], queued: [], attempting: [] });
    }
  });
});

describe('the gated send (#9651)', () => {
  const scope = () => {
    const calls: string[] = [];
    const provider = {
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
      }),
    } as unknown as ResourceProvider;
    const marks = {
      beforeDelete: vi.fn(async () => undefined),
      settle: vi.fn(),
    };
    const registry: DeleteRegistry = { leftLiveReaders: [], pending: [] };
    const send = gatedDeleteSend({
      target: { kind: 'new-copy', logicalId: 'T', physicalId: 't-id', resourceType: 'Custom::Thing' },
      registry,
      provider,
      resourceType: 'Custom::Thing',
      properties: {},
      context: {},
      printing: { ctx: {}, op: { logicalId: 'T' }, secrets: new Map() } as never,
      retry: { logger: { debug: vi.fn(), warn: vi.fn() } as never, isInterrupted: undefined, mask: (t: string) => t },
      marks: { marks: marks as never },
    });
    return { calls, registry, marks, send };
  };

  it('sends when nothing left live reads the target', async () => {
    const s = scope();
    await s.send();
    expect(s.calls).toEqual(['delete T t-id']);
    expect(s.marks.beforeDelete).toHaveBeenCalledTimes(1);
  });

  it('a send decided before a copy was left live re-reads the registry and refuses', async () => {
    const s = scope();
    s.registry.leftLiveReaders.push({ logicalId: 'L', record: rec('l-id', {}, ['T']) });
    const error = await s.send().catch((e: unknown) => e);
    expect(s.calls).toEqual([]);
    expect(s.marks.beforeDelete).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(CdkdError);
    expect((error as CdkdError).code).toBe(ROLLBACK_DELETE_HELD);
    expect(String((error as Error).message)).toContain('L, left in AWS by this rollback without a record, still reads it');
    expect(deleteChangedNothing(error)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('refuses while an unlisted moved-off id still queued reads the target', async () => {
    const s = scope();
    s.registry.pending.push({ logicalId: 'K', sent: rec('k-id', {}, ['T']), superseded: undefined } as never);
    const error = await s.send().catch((e: unknown) => e);
    expect(s.calls).toEqual([]);
    expect(String((error as Error).message)).toContain('K, an unlisted id this rollback moved off');
  });
});

describe('the registry keys every match on logical id, physical id and type (#9651)', () => {
  const copy = (type: string): LeftLiveReader => ({
    logicalId: 'X',
    seeded: true,
    record: { ...rec('same-name', { Up: 't-id' }, ['T']), resourceType: type },
  });

  it("confirming one type's copy gone never lets another type's go", () => {
    const registry: DeleteRegistry = { leftLiveReaders: [copy('AWS::S3::Bucket')], pending: [] };
    confirmGone(registry, 'X', { physicalId: 'same-name', resourceType: 'AWS::SSM::Parameter' });
    expect(registry.leftLiveReaders).toHaveLength(1);
    confirmGone(registry, 'X', { physicalId: 'same-name', resourceType: 'AWS::S3::Bucket' });
    expect(registry.leftLiveReaders).toHaveLength(0);
  });

  it("a record of another type with the same id does not count as recording the copy", () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [copy('AWS::IAM::User')],
      pending: [],
      records: { X: { ...rec('same-name', {}), resourceType: 'AWS::IAM::Role' } },
    };
    expect(holdingEntries(registry)).toHaveLength(1);
    registry.records = { X: { ...rec('same-name', {}, ['T']), resourceType: 'AWS::IAM::User' } };
    expect(holdingEntries(registry)).toHaveLength(0);
  });

  it('a seeded copy reads what its record depends on, whatever its bag names', () => {
    const registry: DeleteRegistry = {
      leftLiveReaders: [
        { logicalId: 'T', seeded: true, record: { ...rec('t-id-1', {}), attributes: { Type: 'String' } } },
        { logicalId: 'L', seeded: true, record: rec('l-id', { Type: 'String' }, ['T']) },
      ],
      pending: [],
    };
    const held = registryHolders(
      { kind: 'new-copy', logicalId: 'T', physicalId: 't-id-1', resourceType: 'Custom::Thing' },
      registry
    );
    expect(held.leftLive).toEqual(['L']);
  });

  it('a created resource no record names any more is not seeded (a later segment re-made it)', () => {
    const queue = { leftLiveReaders: [] as LeftLiveReader[] };
    seedMayBeLive(queue, { Q: { ...rec('remade', {}), resourceType: 'AWS::SQS::Queue' } }, {
      completed: [
        { logicalId: 'Q', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue', physicalId: 'old', properties: {} },
      ],
    });
    expect(queue.leftLiveReaders.map((r) => r.record.physicalId)).toEqual([]);
  });
});

describe('only a confirmed removal lets a copy go (#9651)', () => {
  for (const [label, answer, gone] of [
    ['nothing returned', undefined, true],
    ['deleted', { outcome: 'deleted' }, true],
    ['deleted, a part left in place', { outcome: 'deleted', leftInPlace: 'its statement stays' }, false],
    ['handed over', { outcome: 'deleted', handedOver: true }, false],
    ['skipped', { outcome: 'skipped', reason: 'kept' }, false],
  ] as const) {
    it(`${label}: ${gone ? 'retired' : 'kept'}`, async () => {
      const registry: DeleteRegistry = {
        leftLiveReaders: [{ logicalId: 'T', seeded: true, record: rec('t-id', {}) }],
        pending: [],
      };
      const send = gatedDeleteSend({
        target: { kind: 'new-copy', logicalId: 'T', physicalId: 't-id', resourceType: 'Custom::Thing' },
        registry,
        provider: { delete: vi.fn(async () => answer) } as unknown as ResourceProvider,
        resourceType: 'Custom::Thing',
        properties: {},
        context: {},
        printing: { ctx: {}, op: { logicalId: 'T' }, secrets: new Map() } as never,
        retry: { logger: { debug: vi.fn(), warn: vi.fn() } as never, isInterrupted: undefined, mask: (t: string) => t },
      });
      await send();
      expect(registry.leftLiveReaders).toHaveLength(gone ? 0 : 1);
    });
  }

  it.each([
    ['another record names the object: retired', 't-id', 0, 0],
    ['no other record names it: deleted and retired', 'other', 1, 0],
  ])('%s', async (_name, held, sends, left) => {
    const type = 'AWS::Glue::Trigger';
    const holder = { ...rec(held, {}), resourceType: type };
    const registry: DeleteRegistry = {
      leftLiveReaders: [{ logicalId: 'T', seeded: true, record: { ...rec('t-id', {}), resourceType: type } }],
      pending: [],
    };
    const remove = vi.fn(async () => undefined);
    const send = gatedDeleteSend({
      target: { kind: 'created', logicalId: 'T', physicalId: 't-id', resourceType: type },
      registry,
      provider: { delete: remove } as unknown as ResourceProvider,
      resourceType: type,
      properties: {},
      context: {},
      printing: { ctx: {}, op: { logicalId: 'T' }, secrets: new Map() } as never,
      retry: { logger: { debug: vi.fn(), warn: vi.fn() } as never, isInterrupted: undefined, mask: (t: string) => t },
    });
    const view = { live: () => [], survivors: () => [['Old', holder] as const] };
    await withStackRecords(view, send);
    expect(remove).toHaveBeenCalledTimes(sends);
    expect(registry.leftLiveReaders).toHaveLength(left);
  });
});
