/**
 * Generated over the journal shapes and every place a record can name a copy: a retained old copy
 * is listed exactly when the op kept it and nothing the stack records names it, decided on the end
 * state rather than on which arm skipped. The oracle below is written from the journal fields, not
 * from the code under test.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';
import {
  keepUnrecordedRetainedCopies,
  recordedCopies,
  retainedCopiesKeeper,
  unrecordedRetainedCopies,
} from '../../../src/deployment/rollback-executor/retained-copies.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';

const T = 'AWS::SNS::Topic';
const U = 'AWS::SQS::Queue';

const changeTypes = ['UPDATE', 'CREATE', 'DELETE'] as const;
const oldIds = ['o', '', undefined] as const;
const newIds = ['n', 'o'] as const;
const wasReplaced = [undefined, false] as const;
const deletedFirst = [undefined, true] as const;
const retainedFlags = [true, false, undefined] as const;
const policies = ['Retain', 'Delete', undefined] as const;
const oldTypes = [T, U] as const;
const locations = [
  'none',
  'resources',
  'resources-other-type',
  'resources-other-id',
  'orphans',
  'superseded',
  'imported',
  'malformed',
] as const;
type Location = (typeof locations)[number];

const copy = (resourceType: string, physicalId: string) => ({ resourceType, physicalId });

function records(location: Location, oldType: string): Iterable<unknown> {
  const own = copy(oldType, 'o');
  const other = copy(oldType === T ? U : T, 'o');
  const resources = { R: copy(T, 'n') } as Record<string, ReturnType<typeof copy>>;
  switch (location) {
    case 'resources':
      return recordedCopies({ ...resources, Q: own });
    case 'resources-other-type':
      return recordedCopies({ ...resources, Q: other });
    case 'resources-other-id':
      return recordedCopies({ ...resources, Q: copy(oldType, 'x') });
    case 'orphans':
      return recordedCopies(resources, { orphans: [{ logicalId: 'R', orphanedAt: 1, state: own }] });
    case 'superseded':
      return recordedCopies(resources, {
        supersededResources: [{ logicalId: 'R', supersededAt: 1, state: own }],
      });
    case 'imported':
      return [...recordedCopies(resources), { logicalId: 'R', ...own }];
    case 'malformed':
      return recordedCopies(resources, { orphans: 'x', supersededResources: [null, {}] });
    default:
      return recordedCopies(resources);
  }
}

describe('retained old copies a replay leaves unrecorded: generated (#9444)', () => {
  it('lists a copy iff the op kept it and no record names it', () => {
    const hits = new Map<Location, number>();
    let cases = 0;
    let listed = 0;
    for (const changeType of changeTypes)
      for (const oldId of oldIds)
        for (const newId of newIds)
          for (const replaced of wasReplaced)
            for (const first of deletedFirst)
              for (const retained of retainedFlags)
                for (const policy of policies)
                  for (const oldType of oldTypes)
                    for (const location of locations) {
                      const op = {
                        logicalId: 'R',
                        changeType,
                        resourceType: T,
                        physicalId: newId,
                        ...(replaced !== undefined && { wasReplaced: replaced }),
                        ...(first !== undefined && { oldDeletedBeforeCreate: first }),
                        ...(retained !== undefined && { oldResourceRetained: retained }),
                        ...(oldId !== undefined && {
                          previousState: {
                            physicalId: oldId,
                            resourceType: oldType,
                            properties: {},
                            attributes: {},
                            dependencies: [],
                            ...(policy !== undefined && { updateReplacePolicy: policy }),
                          },
                        }),
                      } as unknown as CompletedOperation;
                      const keptByOp =
                        changeType === 'UPDATE' &&
                        typeof oldId === 'string' &&
                        oldId !== '' &&
                        first !== true &&
                        (retained ?? policy === 'Retain') &&
                        ((oldId !== newId && replaced !== false) || oldType !== T);
                      const named = location === 'resources' || location === 'orphans' ||
                        location === 'superseded' || location === 'imported';
                      const expected = keptByOp && !named;
                      const got = unrecordedRetainedCopies(
                        [op],
                        records(location, oldType) as never
                      );
                      cases++;
                      expect(got, JSON.stringify({ op, location })).toEqual(
                        expected ? [{ logicalId: 'R', resourceType: oldType, physicalId: 'o'}] : []
                      );
                      if (keptByOp) hits.set(location, (hits.get(location) ?? 0) + 1);
                      if (expected) listed++;
                    }
    expect(cases).toBe(3 * 3 * 2 * 2 * 2 * 3 * 3 * 2 * locations.length);
    // Every location is reached by an op that kept its copy, and both verdicts occur.
    for (const location of locations) expect(hits.get(location) ?? 0).toBeGreaterThan(0);
    expect(listed).toBeGreaterThan(0);
    expect(listed).toBeLessThan(cases);
  });

  it('a retained access key copy goes through the kept-key choke point before the write', async () => {
    const order: string[] = [];
    const keep = vi.fn(async (entry: { physicalId: string }) => {
      order.push(`key ${entry.physicalId}`);
    });
    const op = {
      logicalId: 'K',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::AccessKey',
      physicalId: 'AKIANEW',
      oldResourceRetained: true,
      previousState: { physicalId: 'AKIAOLD', resourceType: 'AWS::IAM::AccessKey', properties: {} },
    } as unknown as CompletedOperation;
    const kept = await withStackAccessKeys(
      false,
      () =>
        keepUnrecordedRetainedCopies({
          operations: [op],
          records: [],
          write: async (entries) => {
            order.push(`write ${entries.map((e) => e.physicalId).join(',')}`);
          },
          stackName: 'S',
          logger: { warn: vi.fn(), error: vi.fn() },
          mask: (t) => t,
        }),
      undefined,
      keep as never
    );
    expect(kept).toBe(true);
    expect(order).toEqual(['key AKIAOLD', 'write AKIAOLD']);
  });

  it('an orphan entry a later orphan of the same logical id replaces names nothing', async () => {
    const backend = {
      loadRetainedRecord: vi.fn(async () => null),
      saveRetainedResources: vi.fn(async () => undefined),
    };
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'n',
      oldResourceRetained: true,
      previousState: { physicalId: 'o', resourceType: T, properties: {} },
    } as unknown as CompletedOperation;
    const keeper = retainedCopiesKeeper(
      { backend, stackName: 'S', region: 'r', logger: { warn: vi.fn(), error: vi.fn() } },
      {},
      () => ({
        resources: {},
        base: { orphans: [{ logicalId: 'R', orphanedAt: 1, state: copy(T, 'o') as never }] },
        superseded: {},
        minted: [{ logicalId: 'R', orphanedAt: 2, state: copy(T, 'x') as never }],
      })
    );
    await keeper({ operations: [op] } as never);
    expect(backend.saveRetainedResources).toHaveBeenCalledTimes(1);
  });

  it('a record of an equal id on another parent does not name the copy', () => {
    const STAGE = 'AWS::ApiGateway::Stage';
    const op = {
      logicalId: 'Stage',
      changeType: 'UPDATE',
      resourceType: STAGE,
      physicalId: 'prod',
      wasReplaced: true,
      oldResourceRetained: true,
      previousState: { physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: 'api-a' } },
      properties: { RestApiId: 'api-b' },
    } as unknown as CompletedOperation;
    const onB = { resourceType: STAGE, physicalId: 'prod', properties: { RestApiId: 'api-b' } };
    const onA = { resourceType: STAGE, physicalId: 'prod', properties: { RestApiId: 'api-a' } };
    expect(unrecordedRetainedCopies([op], [onB])).toEqual([
      {
        logicalId: 'Stage',
        resourceType: STAGE,
        physicalId: 'prod',
        identity: { properties: { RestApiId: 'api-a' } },
      },
    ]);
    expect(unrecordedRetainedCopies([op], [onA])).toEqual([]);
    // An import's mark carries no bag: it cannot show which API, so it names no Stage copy.
    expect(unrecordedRetainedCopies([op], [{ resourceType: STAGE, physicalId: 'prod' }])).toHaveLength(1);
  });

  it("an earlier run's stamped reversal accounts for the copy, and keptAt is the segment's", () => {
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'n',
      oldResourceRetained: true,
      previousState: { physicalId: 'o', resourceType: T, properties: {} },
    } as unknown as CompletedOperation;
    const stamped = { ...op, reversal: { newCopy: 'retained', oldCopy: 'readopted' } };
    expect(unrecordedRetainedCopies([stamped as CompletedOperation], [])).toEqual([]);
    expect(unrecordedRetainedCopies([op], [], 42)).toEqual([
      { logicalId: 'R', resourceType: T, physicalId: 'o', keptAt: 42},
    ]);
  });

  it("the warning is masked with the segment's own secret-name bags", async () => {
    const own: unknown[] = [];
    const ctx = {
      maskStackSecretNames: (bags: readonly unknown[]) => {
        own.push(...bags);
        return (text: string) => text.replaceAll('o-secret', '***');
      },
    };
    const warn = vi.fn();
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'n',
      oldResourceRetained: true,
      previousState: { physicalId: 'o-secret', resourceType: T, properties: {} },
    } as unknown as CompletedOperation;
    const backend = {
      loadRetainedRecord: vi.fn(async () => null),
      saveRetainedResources: vi.fn(async () => undefined),
    };
    const keeper = retainedCopiesKeeper(
      { backend, stackName: 'S', region: 'r', logger: { warn, error: vi.fn() } },
      ctx as never,
      () => ({ resources: {}, base: {}, superseded: {}, minted: [] })
    );
    expect(await keeper({ operations: [op], timestamp: 1 } as never)).toBe(true);
    expect(own).toHaveLength(1);
    expect(own[0]).toBeInstanceOf(Map);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('o-secret');
  });

  it('an unsaved view names nothing: a re-adopt only in memory still lists the copy', async () => {
    const backend = {
      loadRetainedRecord: vi.fn(async () => null),
      saveRetainedResources: vi.fn(async () => undefined),
    };
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'n',
      oldResourceRetained: true,
      previousState: { physicalId: 'o', resourceType: T, properties: {} },
    } as unknown as CompletedOperation;
    const keeper = retainedCopiesKeeper(
      { backend, stackName: 'S', region: 'r', logger: { warn: vi.fn(), error: vi.fn() } },
      {},
      () => undefined
    );
    expect(await keeper({ operations: [op] } as never)).toBe(true);
    expect(backend.saveRetainedResources).toHaveBeenCalledTimes(1);
  });

  it('lists a copy two ops of one segment kept only once', () => {
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'n',
      oldResourceRetained: true,
      previousState: { physicalId: 'o', resourceType: T, properties: {} },
    } as unknown as CompletedOperation;
    expect(unrecordedRetainedCopies([op, { ...op, physicalId: 'm' }], [])).toHaveLength(1);
  });
});
