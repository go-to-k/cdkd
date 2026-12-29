/**
 * Property twin of CdkdMovedIdCleanup.tla's NoDeleteUnderReader and NoAliasDeleteUnderReader
 * under UnknownReads and ResourceIdentity (#9651): over random registries (copies of a few logical
 * ids naming a few resources, two of them API stages scoped by their API), a copy that may read
 * the target holds every copy delete, and a confirmed delete retires exactly the entries naming
 * the deleted resource.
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
// Two stages of one name on two APIs, and two plain resources: four resources, three ids.
const RESOURCES = [
  { physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: 'api-1' } },
  { physicalId: 'prod', resourceType: STAGE, properties: { RestApiId: 'api-2' } },
  { physicalId: 'p-1', resourceType: SSM, properties: {} },
  { physicalId: 'p-2', resourceType: SSM, properties: {} },
];

const record = (resource: number, dependencies: string[]): ResourceState => ({
  ...RESOURCES[resource]!,
  attributes: {},
  dependencies,
});

const entry = fc.record({
  logicalId: fc.constantFrom(...IDS),
  resource: fc.integer({ min: 0, max: RESOURCES.length - 1 }),
  deps: fc.subarray(IDS),
  unknown: fc.boolean(),
});
const world = fc.record({
  entries: fc.array(entry, { maxLength: 5 }),
  // A record of a logical id names one resource, or the id has none.
  records: fc.dictionary(fc.constantFrom(...IDS), fc.integer({ min: 0, max: RESOURCES.length - 1 }), { maxKeys: 4 }),
  target: fc.record({ logicalId: fc.constantFrom(...IDS), resource: fc.integer({ min: 0, max: RESOURCES.length - 1 }) }),
});

const same = (a: number, b: number): boolean => a === b;

describe('the registry reads and matches monotonically (#9651)', () => {
  it('every copy that may read the target holds its delete', () => {
    fc.assert(
      fc.property(world, ({ entries, records, target }) => {
        const readers: LeftLiveReader[] = entries.map((e) => ({
          logicalId: e.logicalId,
          record: record(e.resource, e.deps),
          ...(e.unknown && { readsUnknown: true as const }),
        }));
        const registry: DeleteRegistry = {
          leftLiveReaders: readers,
          pending: [],
          records: Object.fromEntries(Object.entries(records).map(([id, r]) => [id, record(r, [])])),
        };
        // The oracle: the logical ids naming the target's resource; a copy of its own logical id
        // recorded there is not left live; one naming the target resource is the target.
        const aliases = new Set([
          target.logicalId,
          ...Object.entries(records).filter(([, r]) => same(r, target.resource)).map(([id]) => id),
          ...entries.filter((e) => same(e.resource, target.resource)).map((e) => e.logicalId),
        ]);
        const want = new Set(
          entries
            .filter((e) => records[e.logicalId] === undefined || !same(records[e.logicalId]!, e.resource))
            .filter((e) => e.logicalId !== target.logicalId && !same(e.resource, target.resource))
            .filter((e) => e.unknown || e.deps.some((d) => aliases.has(d)))
            .map((e) => e.logicalId)
        );
        for (const kind of ['new-copy', 'created', 'failed-create'] as const) {
          const got = registryHolders(
            { kind, logicalId: target.logicalId, ...RESOURCES[target.resource]! },
            registry
          ).leftLive;
          expect(new Set(got)).toEqual(want);
        }
      })
    );
  });

  it('a confirmed delete retires exactly the entries naming that resource', () => {
    fc.assert(
      fc.property(world, ({ entries, target }) => {
        const registry: DeleteRegistry = {
          leftLiveReaders: entries.map((e) => ({ logicalId: e.logicalId, record: record(e.resource, e.deps) })),
          pending: [],
        };
        confirmGone(registry, RESOURCES[target.resource]!);
        expect(registry.leftLiveReaders.map((r) => r.record)).toEqual(
          entries.filter((e) => !same(e.resource, target.resource)).map((e) => record(e.resource, e.deps))
        );
      })
    );
  });
});
