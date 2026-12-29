/**
 * Property twin of CdkdMovedIdCleanup.tla's NoAttemptReadDeleted (#9667): over random failed ops
 * (change type, whether AWS may hold the write, journaled reads or none, what the attempt spells)
 * random landed and failed reverts, every rollback delete kind is held exactly while a failed
 * UPDATE AWS may hold, whose revert has not landed, may read its target, and the hold names it.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  registryHolders,
  settleRevertedAttempt,
  type GatedDeleteKind,
} from '../../../src/deployment/rollback-executor/delete-gate.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';

const SSM = 'AWS::SSM::Parameter';
const IDS = ['A', 'B', 'C', 'T'];
const KINDS: GatedDeleteKind[] = ['new-copy', 'readopt', 'created', 'moved-off', 'in-update-old', 'recreate-leftover', 'failed-create'];
const idOf = (logicalId: string): string => `${logicalId.toLowerCase()}-1`;

const op = fc.record({
  logicalId: fc.constantFrom(...IDS),
  changeType: fc.constantFrom('UPDATE' as const, 'CREATE' as const, 'DELETE' as const),
  held: fc.constantFrom('accepted', 'marked', 'running', 'run', 'none'),
  numeric: fc.boolean(),
  reads: fc.option(fc.subarray(IDS), { nil: undefined }),
  spells: fc.option(fc.constantFrom(...IDS), { nil: undefined }),
  previous: fc.subarray(IDS),
  unreverted: fc.boolean(),
});
type Op = typeof op extends fc.Arbitrary<infer T> ? T : never;

const failedOp = (o: Op): FailedOperation =>
  ({
    logicalId: o.logicalId,
    changeType: o.changeType,
    resourceType: SSM,
    provisionedBy: 'sdk',
    physicalId: idOf(o.logicalId),
    previousState: { physicalId: idOf(o.logicalId), resourceType: SSM, properties: { Value: 'old' }, attributes: {}, dependencies: o.previous.filter((id) => id !== o.logicalId) },
    // A numeric-only attempt changes no string the old record holds.
    attemptedProperties: o.numeric && o.spells === undefined
      ? { Value: 'old', Tier: 2 }
      : { Value: o.spells === undefined ? 'new' : `ref:${idOf(o.spells)}` },
    ...(o.held === 'accepted' && { acceptedWrite: true }),
    ...(o.held === 'marked' && { ownUpdateMarked: true }),
    ...(o.held === 'running' && { pendingCloudControlRequest: { requestToken: 'r' } }),
    ...(o.reads !== undefined && { reads: o.reads.filter((id) => id !== o.logicalId) }),
  }) as unknown as FailedOperation;

/** The oracle, from the ops alone: which failed UPDATEs may still read `target`. */
function expected(ops: readonly Op[], landed: ReadonlySet<string>, target: string): string[] {
  return [
    ...new Set(
      ops
        .filter(
          (o) =>
            o.changeType === 'UPDATE' &&
            // The automatic rollback's live view answers by logical id.
            (o.held !== 'none' || ops.some((p) => p.logicalId === o.logicalId && p.held === 'run')) &&
            o.logicalId !== target &&
            !landed.has(o.logicalId) &&
            (o.reads === undefined || o.reads.includes(target) || o.spells === target)
        )
        .map((o) => o.logicalId)
    ),
  ].sort();
}

describe('a failed update holds what its attempt may read until its revert lands (#9667)', () => {
  it('every delete kind is held exactly by the unreverted attempts that may read it', () => {
    fc.assert(
      fc.property(
        fc.array(op, { maxLength: 4 }),
        fc.subarray(IDS),
        fc.constantFrom(...KINDS),
        fc.constantFrom(...IDS),
        (ops, landedIds, kind, target) => {
          const failed = ops.map(failedOp);
          const options = segmentCleanupOptions(true, {}, undefined, {
            failedOperations: failed,
            mayHold: (id) => ops.some((o) => o.logicalId === id && o.held === 'run'),
          });
          const registry = { leftLiveReaders: options.leftLiveReaders, pending: [] };
          for (const [i, f] of failed.entries()) {
            if (ops[i]!.unreverted) settleRevertedAttempt(registry, f, false);
          }
          const landed = new Set(landedIds);
          for (const f of failed) if (landed.has(f.logicalId)) settleRevertedAttempt(registry, f, true);
          const holders = registryHolders(
            { kind, logicalId: target, physicalId: idOf(target), resourceType: SSM, properties: { Value: 'v' } },
            registry
          );
          expect(holders.attempting).toEqual(expected(ops, landed, target));
        }
      ),
      { numRuns: 500 }
    );
  });
});

describe('a read only a DependsOn names holds nothing; a value read holds every kind', () => {
  // Gate sends nothing spelling Holder's ids; `orderingOnly` says its read of Holder is a DependsOn.
  const gate = (held: Record<string, unknown>, orderingOnly?: string[]): FailedOperation =>
    ({
      logicalId: 'Gate',
      changeType: 'UPDATE',
      resourceType: 'Custom::Gate',
      provisionedBy: 'sdk',
      physicalId: 'gate-1',
      previousState: { physicalId: 'gate-1', resourceType: 'Custom::Gate', properties: { Fail: 'no' }, attributes: {}, dependencies: ['Holder'] },
      attemptedProperties: { Fail: 'yes', Encoded: 'aG9sZGVyLTk=' },
      reads: ['Holder'],
      ...(orderingOnly !== undefined && { orderingOnly }),
      ...held,
    }) as unknown as FailedOperation;
  const holders = (op: FailedOperation, kind: GatedDeleteKind) => {
    const options = segmentCleanupOptions(true, {}, undefined, { failedOperations: [op] });
    return registryHolders(
      { kind, logicalId: 'Holder', physicalId: 'holder-9', resourceType: 'Custom::Holder', properties: {} },
      { leftLiveReaders: options.leftLiveReaders, pending: [] }
    ).attempting;
  };
  for (const held of [{ acceptedWrite: true }, { ownUpdateMarked: true }, { pendingCloudControlRequest: { requestToken: 'r' } }]) {
    for (const kind of KINDS) {
      it(`${kind}, ${Object.keys(held)[0]}`, () => {
        expect(holders(gate(held, ['Holder']), kind)).toEqual([]);
        // A value derived from Holder's id (Fn::Base64 of its Ref) spells nothing, so the read holds.
        expect(holders(gate(held), kind)).toEqual(['Gate']);
      });
    }
  }
});
