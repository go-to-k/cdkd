/**
 * Property twin of CdkdMovedIdCleanup.tla's MonotoneMerge (#9651): whatever order the seeds and
 * leave-live notes of a run arrive in, and however their copies merge (one logical id's id and
 * type, scopes known, masked or absent), the registry holds every delete some note alone says a
 * copy reads. The oracle reads each note on its own and never merges anything.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { registryHolders, type DeleteRegistry } from '../../../src/deployment/rollback-executor/delete-gate.js';
import { noteLeftLive, type LeftLiveReader } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState } from '../../../src/types/state.js';

const STAGE = 'AWS::ApiGateway::Stage';
const SSM = 'AWS::SSM::Parameter';
const TARGET = { logicalId: 'T', physicalId: 't-1', resourceType: SSM, properties: {} };

const note = fc.record({
  logicalId: fc.constantFrom('A', 'B'),
  physicalId: fc.constantFrom('p-1'),
  stage: fc.boolean(),
  api: fc.constantFrom<string | undefined>('api-1', 'api-2', '***', undefined),
  deps: fc.subarray(['T']),
  unknown: fc.boolean(),
  seeded: fc.boolean(),
  // Noted kept by a policy (Retain, Snapshot, --orphan) rather than left by a failure.
  policy: fc.boolean(),
  // The note says its copy cannot name the target (made after its record was written).
  excludes: fc.boolean(),
});
type Note = typeof note extends fc.Arbitrary<infer N> ? N : never;

const reader = (n: Note): LeftLiveReader => {
  const record: ResourceState = {
    physicalId: n.physicalId,
    resourceType: n.stage ? STAGE : SSM,
    properties: n.stage && n.api !== undefined ? { RestApiId: n.api } : {},
    attributes: {},
    dependencies: [...n.deps],
  };
  return {
    logicalId: n.logicalId,
    record,
    ...(n.seeded && !n.policy && { seeded: true as const }),
    ...(n.policy && { byPolicy: true as const }),
    ...(n.unknown && { readsUnknown: true as const }),
    ...(n.excludes && { namesNone: [TARGET] }),
  };
};

// Independent of the code: a note on its own reads the target when it may read anything or
// depends on it, and does not say it cannot name it. For a new copy's or a created resource's
// delete, a copy every note of which is a policy's (a seed says nothing) does not hold, as in
// CloudFormation; any other note of the same copy, in any order, makes it hold.
const copyKey = (n: Note): string =>
  JSON.stringify([n.logicalId, n.physicalId, n.stage, n.stage && n.api !== undefined ? n.api : null]);
const oracle = (notes: readonly Note[], policyHolds: boolean): Set<string> => {
  const policyOnly = (key: string): boolean => {
    const group = notes.filter((n) => copyKey(n) === key);
    return group.some((n) => n.policy) && group.every((n) => n.policy || n.seeded);
  };
  return new Set(
    notes
      .filter((n) => !n.excludes && (n.unknown || n.deps.includes('T')))
      .filter((n) => policyHolds || !policyOnly(copyKey(n)))
      .map((n) => n.logicalId)
  );
};

describe('a merge of notes only adds readers, in any order (#9651)', () => {
  it('holds at least every reader a single note shows', () => {
    fc.assert(
      fc.property(fc.array(note, { maxLength: 6 }).chain((notes) => fc.tuple(fc.constant(notes), fc.shuffledSubarray(notes, { minLength: notes.length }))), ([notes, order]) => {
        const leftLive: LeftLiveReader[] = [];
        for (const n of order) noteLeftLive(leftLive, [reader(n)]);
        const registry: DeleteRegistry = { leftLiveReaders: leftLive, pending: [] };
        for (const kind of ['new-copy', 'created', 'failed-create', 'moved-off', 'in-update-old'] as const) {
          const got = new Set(
            registryHolders({ kind, ...TARGET, ...((kind === 'moved-off' || kind === 'in-update-old') && { record: { physicalId: 't-1', attributes: {} } }) }, registry).leftLive
          );
          for (const id of oracle(notes, kind === 'moved-off')) {
            expect(got.has(id), `${kind} ${id}`).toBe(true);
          }
        }
      }),
      { numRuns: 1000 }
    );
  });
});
