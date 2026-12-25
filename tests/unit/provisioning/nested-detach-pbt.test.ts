/**
 * Property test of the real nested-child detach and its two refusals, the twin of the TLA+ model
 * `specs/tla/nested-detach/CdkdNestedDetach.tla` (go-to-k/cdkd#9241):
 *
 *   KeptNamed -> at every point of a move a kill can stop, some record names the kept resources.
 *   NoDeleteInUse -> a destroy of the copy is refused while the kept child's own record lives.
 *   NoAdoption -> a re-added row's child load refuses a record that still holds them.
 *   NoForeignDelete -> a copy whose source went another way (a Delete removal) is never destroyed.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints, pasted into
 * the `fc.assert` parameters below.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  detachKeptNestedChild,
  refuseInertDetachedCopy,
  retainedChildStackName,
  refuseDetachingSource,
} from '../../../src/deployment/retained-nested-child.js';
import { refuseKeptChildRecord } from '../../../src/provisioning/providers/nested-stack/kept-child-create.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import {
  FakeDetachBackend,
  REGION,
  TABLE,
  NESTED_ROW,
  childRecord,
  NO_EXPORTS,
} from './_nested-detach-backend.js';

const ID = '0b9a1f4e-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const WRITES = new Set(['saveState', 'deleteState', 'saveRetainedResources']);

type Step =
  | { kind: 'run'; killAt: number | undefined; killOp?: 'deleteState' | 'saveAfterDelete' }
  | { kind: 'destroyCopy' }
  | { kind: 'reAdd' }
  | { kind: 'deleteOld' }
  | { kind: 'newLifetime' };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant('run' as const),
    killAt: fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
  }),
  fc.constant({ kind: 'destroyCopy' as const }),
  fc.constant({ kind: 'reAdd' as const }),
  fc.constant({ kind: 'deleteOld' as const }),
  fc.constant({ kind: 'newLifetime' as const })
);

function namesTable(b: FakeDetachBackend): string[] {
  return [...b.states.values()]
    .filter((s) => s.state.resources['T']?.physicalId === 'kept-table')
    .map((s) => s.state.stackName);
}

describe('nested-detach property (CdkdNestedDetach.tla)', () => {
  it('holds KeptNamed, NoDeleteInUse and NoAdoption over kills, re-runs and outside commands', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.boolean(), fc.array(step, { maxLength: 8 }), async (grand, legacy, steps) => {
        const b = new FakeDetachBackend();
        const backend = b as unknown as S3StateBackend;
        b.put(childRecord('P~A', grand ? { ...TABLE, G: NESTED_ROW } : { ...TABLE }, { stackInstanceId: ID }));
        if (grand) b.put(childRecord('P~A~G', { ...TABLE }));
        const copy = retainedChildStackName('P', 'A', REGION, ID);
        // Legacy: a cdkd before the fix dropped the row and left the child record in place.
        let rowDropped = legacy;
        let keptLive = true;
        for (const s of steps) {
          if (s.kind === 'run' && !rowDropped) {
            let writes = 0;
            let deleted = false;
            b.failOn = (op) => {
              if (s.killOp === 'saveAfterDelete') {
                if (op === 'deleteState') deleted = true;
                return deleted && op === 'saveState';
              }
              if (s.killOp !== undefined) return op === s.killOp;
              return WRITES.has(op) && s.killAt !== undefined && ++writes === s.killAt;
            };
            try {
              await detachKeptNestedChild(backend, NO_EXPORTS, 'P', 'A', REGION);
              rowDropped = true;
            } catch {
              // A kill: the row stays, the command may be re-run.
            }
            b.failOn = undefined;
          } else if (s.kind === 'deleteOld' && !rowDropped) {
            // Instead of a re-run, the row is removed with a Delete policy: the nested delete
            // destroys the source and every resource it names.
            const source = b.read('P~A', REGION);
            if (source === undefined) continue;
            // The nested delete refuses a source a move marked.
            try {
              refuseDetachingSource('P~A', source);
            } catch {
              continue;
            }
            for (const name of ['P~A~G', 'P~A']) await b.deleteState(name, REGION);
            if (source.resources['T'] !== undefined) keptLive = false;
            rowDropped = true;
          } else if (s.kind === 'newLifetime' && rowDropped && b.read('P~A', REGION) === undefined) {
            // A row re-added with Retain: a new child lifetime under the same id, whose own
            // move may later run (and be killed) beside the first lifetime's stale copy.
            b.put(
              childRecord('P~A', { R: { physicalId: 'new-queue', resourceType: 'AWS::SQS::Queue', properties: {} } }, {
                stackInstanceId: '11111111-2222-4333-8444-555555555555',
              })
            );
            rowDropped = false;
          } else if (s.kind === 'destroyCopy') {
            const read = b.read(copy, REGION);
            if (read === undefined) continue;
            try {
              await refuseInertDetachedCopy(backend, copy, read);
            } catch {
              continue;
            }
            // NoDeleteInUse: the kept child's own record no longer names them.
            expect(b.read('P~A', REGION)?.resources['T']).toBeUndefined();
            // NoForeignDelete: a copy destroys only kept resources still live, never names a
            // later lifetime may have reused.
            expect(keptLive).toBe(true);
            for (const name of namesTable(b)) await b.deleteState(name, REGION);
            keptLive = false;
          } else if (s.kind === 'reAdd' && rowDropped) {
            const child = b.read('P~A', REGION);
            const refused = await refuseKeptChildRecord(
              { stateBackend: backend, parentStackName: 'P', parentRegion: REGION },
              'A',
              'P~A',
              child
            ).then(
              () => false,
              () => true
            );
            // NoAdoption: a load the guard lets through holds none of the kept resources.
            if (!refused) expect(child?.resources['T']).toBeUndefined();
            if (child?.resources['T'] !== undefined) expect(refused).toBe(true);
          }
          // KeptNamed.
          if (keptLive) expect(namesTable(b).length).toBeGreaterThan(0);
        }
      }),
      {
        numRuns: 300,
        examples: [
          // The move's source delete fails after the removing marks; a Delete removal must then
          // refuse the marked source, or the re-run completes a copy whose resources are gone.
          [
            false,
            false,
            [
              { kind: 'run', killAt: undefined, killOp: 'deleteState' },
              { kind: 'deleteOld' },
              { kind: 'newLifetime' },
              { kind: 'run', killAt: undefined, killOp: 'saveAfterDelete' },
              { kind: 'run', killAt: undefined },
              { kind: 'destroyCopy' },
            ],
          ],
          // A stale copy (killed before any mark, then a Delete removal) beside a second
          // lifetime whose move is killed after its source went: the re-run must not complete it.
          [
            false,
            false,
            [
              { kind: 'run', killAt: 2 },
              { kind: 'deleteOld' },
              { kind: 'newLifetime' },
              { kind: 'run', killAt: undefined, killOp: 'saveAfterDelete' },
              { kind: 'run', killAt: undefined },
              { kind: 'destroyCopy' },
            ],
          ],
        ],
      }
    );
  });
});
