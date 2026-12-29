/**
 * Property twin of CdkdMovedIdCleanup.tla's NoRegistryDeleteUnderReader under UnknownReads and
 * ResourceIdentity (#9651): from a ground truth of which resources each live copy reads (two of
 * them API stages scoped by their API, one with no readable API), every copy that reads the target
 * holds its delete, and a confirmed delete retires exactly the entries proven to name it.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  confirmGone,
  registryHolders,
  type DeleteRegistry,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import type { LeftLiveReader } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState } from '../../../src/types/state.js';

const STAGE = 'AWS::ApiGateway::Stage';
const SSM = 'AWS::SSM::Parameter';
const IDS = ['A', 'B', 'C', 'D'];
// Two stages of one name on two APIs, one whose API is masked, and two plain resources: five
// resources, three ids. An unreadable scope is never proven to be another resource.
const RESOURCES = [
  { physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: 'api-1' } },
  { physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: 'api-2' } },
  { physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: '***' } },
  { physicalId: 'p-1', resourceType: SSM, properties: {} },
  { physicalId: 'p-2', resourceType: SSM, properties: {} },
];
const MASKED = 2;
const resource = fc.integer({ min: 0, max: RESOURCES.length - 1 });

const record = (index: number, dependencies: string[]): ResourceState => ({
  ...RESOURCES[index]!,
  attributes: {},
  dependencies,
});

// Ground truth: which resources each live copy reads. Its record's dependencies are derived from
// that (every logical id whose record names a resource it reads), never from the code's rules.
const world = fc.record({
  records: fc.dictionary(fc.constantFrom(...IDS), resource, { maxKeys: 4 }),
  copies: fc.array(
    fc.record({
      logicalId: fc.constantFrom(...IDS),
      resource,
      reads: fc.subarray([0, 1, 2, 3, 4]),
      unknown: fc.boolean(),
    }),
    { maxLength: 5 }
  ),
  target: fc.record({ logicalId: fc.constantFrom(...IDS), resource }),
});

describe('the registry reads and matches monotonically (#9651)', () => {
  it('every live copy that reads the target resource holds its delete', () => {
    fc.assert(
      fc.property(world, ({ records, copies, target }) => {
        const namedBy = (index: number): string[] =>
          Object.entries(records).filter(([, r]) => r === index).map(([id]) => id);
        const readers: LeftLiveReader[] = copies.map((c) => ({
          logicalId: c.logicalId,
          record: record(c.resource, c.unknown ? [] : c.reads.flatMap(namedBy)),
          ...(c.unknown && { readsUnknown: true as const }),
        }));
        const registry: DeleteRegistry = {
          leftLiveReaders: readers,
          pending: [],
          records: Object.fromEntries(Object.entries(records).map(([id, r]) => [id, record(r, [])])),
        };
        // A live reader: not the target's own logical id, not the target resource itself, not
        // recorded by its own logical id's record, and reading the target (or unknown).
        const truth = copies.filter(
          (c) =>
            c.logicalId !== target.logicalId &&
            c.resource !== target.resource &&
            (records[c.logicalId] !== c.resource || c.resource === MASKED) &&
            (c.unknown || (c.reads.includes(target.resource) && namedBy(target.resource).length > 0))
        );
        for (const kind of ['new-copy', 'created', 'failed-create'] as const) {
          const got = new Set(
            registryHolders({ kind, logicalId: target.logicalId, ...RESOURCES[target.resource]! }, registry).leftLive
          );
          for (const c of truth) expect(got.has(c.logicalId), `${kind} ${c.logicalId}`).toBe(true);
        }
      })
    );
  });

  it('a confirmed delete retires exactly the entries proven to name that resource', () => {
    fc.assert(
      fc.property(world, ({ copies, target }) => {
        const registry: DeleteRegistry = {
          leftLiveReaders: copies.map((c) => ({ logicalId: c.logicalId, record: record(c.resource, []) })),
          pending: [],
        };
        confirmGone(registry, target.logicalId, RESOURCES[target.resource]!);
        // A masked API never proves the stage, not even its own: it is never let go.
        const proven = (index: number): boolean => index === target.resource && index !== MASKED;
        expect(registry.leftLiveReaders.map((r) => r.record)).toEqual(
          copies.filter((c) => !proven(c.resource)).map((c) => record(c.resource, []))
        );
      })
    );
  });
});
