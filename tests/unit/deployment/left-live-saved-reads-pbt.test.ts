/**
 * Property twin of CdkdMovedIdCleanup.tla's NoDeleteUnderReader under SaveCopyReads (#9656): a
 * re-run whose registry holds only what the stopped pass saved on the journal holds every delete
 * the stopped pass's registry held for a copy a failure left, of any type and under any alias.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  registryHolders,
  type DeleteRegistry,
  type GatedDeleteKind,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import {
  leftLiveReadsOf,
  noteLeftLive,
  savedReaders,
  type LeftLiveReader,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { mergedLeftLiveReads } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const IDS = ['A', 'B', 'C', 'D'];
const TYPES = ['AWS::SSM::Parameter', 'AWS::S3::Bucket', 'Custom::Thing', 'AWS::ApiGateway::Stage'];
const RESOURCES = ['p-1', 'p-2', 'p-3'].flatMap((physicalId) =>
  TYPES.map((resourceType) => ({ physicalId, resourceType }))
);
const resource = fc.integer({ min: 0, max: RESOURCES.length - 1 });
const KINDS: GatedDeleteKind[] = [
  'new-copy',
  'readopt',
  'created',
  'recreate-leftover',
  'failed-create',
  'in-update-old',
];

const record = (index: number, dependencies: string[]): ResourceState => ({
  ...RESOURCES[index]!,
  // A stage's id is shared: its API is the scope that tells two apart.
  properties: { Name: RESOURCES[index]!.physicalId, RestApiId: `api-${index % 2}` },
  attributes: {},
  dependencies,
});

const world = fc.record({
  records: fc.dictionary(fc.constantFrom(...IDS), resource, { minKeys: 1, maxKeys: 4 }),
  copies: fc.array(
    fc.record({
      logicalId: fc.constantFrom(...IDS),
      resource,
      deps: fc.subarray(IDS),
      unknown: fc.boolean(),
      how: fc.constantFrom('policy' as const, 'failure' as const),
    }),
    { maxLength: 5 }
  ),
  rows: fc.array(fc.record({ logicalId: fc.constantFrom(...IDS), resource }), { maxLength: 2 }),
  later: resource,
});

const holders = (registry: DeleteRegistry, kind: GatedDeleteKind, logicalId: string, r: ResourceState) =>
  registryHolders(
    { kind, logicalId, physicalId: r.physicalId, resourceType: r.resourceType, properties: r.properties },
    registry
  ).leftLive;

describe("a re-run knows every read the stopped pass's failure copies held (#9656)", () => {
  it('the saved reads alone hold every delete a failure copy held', () => {
    fc.assert(
      fc.property(world, ({ records, copies, rows, later }) => {
        const state = Object.fromEntries(Object.entries(records).map(([id, r]) => [id, record(r, [])]));
        const first: LeftLiveReader[] = [];
        noteLeftLive(
          first,
          copies.map((c) => ({
            logicalId: c.logicalId,
            // A template never makes a resource depend on its own logical id.
            record: record(c.resource, c.unknown ? [] : c.deps.filter((d) => d !== c.logicalId)),
            ...(c.unknown && { readsUnknown: true as const }),
            ...(c.how === 'policy' && { byPolicy: true as const }),
          }))
        );
        // Rows this run listed: a re-run lists them too, from the state it saved.
        const listed = rows.map((row) => ({ logicalId: row.logicalId, supersededAt: 1, state: record(row.resource, []) }));
        const saved = mergedLeftLiveReads(leftLiveReadsOf(first, state, listed));
        const before: DeleteRegistry = { leftLiveReaders: first, pending: [], records: state, listedCopies: () => listed };
        const rerun: DeleteRegistry = {
          leftLiveReaders: savedReaders(saved),
          pending: [],
          records: state,
          listedCopies: () => listed,
        };
        const failed = new Set(first.filter((r) => r.byPolicy === undefined).map((r) => r.logicalId));
        const targets = [
          ...Object.entries(state),
          ...first.map((r) => [r.logicalId, r.record] as const),
          ...listed.map((row) => [row.logicalId, row.state] as const),
          // A copy the re-run makes of a logical id with no copy known at any save.
          ...IDS.map((id) => [id, record(later, [])] as const),
        ];
        for (const [logicalId, target] of targets) {
          for (const kind of KINDS) {
            const want = holders(before, kind, logicalId, target).filter((id) => failed.has(id));
            const got = holders(rerun, kind, logicalId, target);
            expect({ kind, logicalId, missing: want.filter((id) => !got.includes(id)) }).toEqual({
              kind,
              logicalId,
              missing: [],
            });
          }
          // A moved-off id is held by a policy's copy too: compare the failure copies alone.
          const failures: DeleteRegistry = { ...before, leftLiveReaders: first.filter((r) => r.byPolicy === undefined) };
          const want = holders(failures, 'moved-off', logicalId, target);
          const got = holders(rerun, 'moved-off', logicalId, target);
          expect({ kind: 'moved-off', logicalId, missing: want.filter((id) => !got.includes(id)) }).toEqual({
            kind: 'moved-off',
            logicalId,
            missing: [],
          });
        }
      }),
      { numRuns: 400 }
    );
  });

  it('holds nothing a copy a policy kept read, for a new copy (as CloudFormation)', () => {
    const state = { X: record(0, []) };
    const kept: LeftLiveReader[] = [{ logicalId: 'B', record: record(4, ['X']), byPolicy: true }];
    const rerun: DeleteRegistry = {
      leftLiveReaders: savedReaders(leftLiveReadsOf(kept, state)),
      pending: [],
      records: state,
    };
    for (const kind of ['new-copy', 'created', 'in-update-old'] as const) {
      expect(holders(rerun, kind, 'X', state.X)).toEqual([]);
    }
  });
});
