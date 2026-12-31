/**
 * go-to-k/cdkd#9445: every reversal and `maskedValuesLeft` stamp is journaled through one
 * `PendingReversalStamps`, and none is for an op whose step recorded a skip, or a failure before its
 * save: a re-run would take the step as done.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { PendingReversalStamps } from '../../../src/deployment/rollback-executor/reversal-stamp.js';
import { noteRevertOnRecreatedCopy } from '../../../src/deployment/rollback-executor/cross-run-identity-skip.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const op = (): CompletedOperation =>
  ({ logicalId: 'T', changeType: 'UPDATE', resourceType: 'AWS::IAM::Role', physicalId: 'role-d' }) as CompletedOperation;
const setup = () => {
  const record = vi.fn(async () => true);
  return { record, stamps: new PendingReversalStamps(record), result: { skipped: 0, failures: 0 } };
};

describe('the stamp choke point refuses a skipped or failed step (#9445)', () => {
  it('stamps a step that landed', async () => {
    const { record, stamps, result } = setup();
    const o = op();
    stamps.begin(o, result);
    stamps.addMaskedValuesLeft(o, { ...o, maskedValuesLeft: [] });
    await stamps.flush();
    stamps.end(o);
    expect(record).toHaveBeenCalledTimes(1);
    expect(o.maskedValuesLeft).toEqual([]);
  });

  for (const [what, count] of [['skip', 'skipped'], ['failure', 'failures']] as const) {
    it(`journals nothing for a step that recorded a ${what} before its save`, async () => {
      const { record, stamps, result } = setup();
      const o = op();
      stamps.begin(o, result);
      result[count]++;
      stamps.addMaskedValuesLeft(o, { ...o, maskedValuesLeft: [] });
      stamps.add(o, () => ({ newCopy: 'deleted' }) as never);
      await stamps.flush();
      stamps.end(o);
      await stamps.flush();
      expect(record).not.toHaveBeenCalled();
      expect(o.maskedValuesLeft).toBeUndefined();
    });
  }

  it('leaves no stamp in memory on a refused step that set one on the op itself, and keeps one loaded before it', () => {
    const { stamps, result } = setup();
    const set = op();
    stamps.begin(set, result);
    set.maskedValuesLeft = [];
    result.skipped++;
    stamps.addMaskedValuesLeft(set, set);
    stamps.end(set);
    expect(set.maskedValuesLeft).toBeUndefined();

    const loaded = { ...op(), maskedValuesLeft: ['Password'] } as CompletedOperation;
    stamps.begin(loaded, result);
    loaded.maskedValuesLeft = [];
    result.skipped++;
    stamps.addMaskedValuesLeft(loaded, loaded);
    stamps.end(loaded);
    expect(loaded.maskedValuesLeft).toEqual(['Password']);
  });

  it('drops a pending stamp when the step records a skip after it, and keeps one a later save owes on a failure (#9452)', async () => {
    const skipped = setup();
    const a = op();
    skipped.stamps.begin(a, skipped.result);
    skipped.stamps.add(a, () => ({ newCopy: 'deleted' }) as never);
    skipped.result.skipped++;
    skipped.stamps.end(a);
    await skipped.stamps.flush();
    expect(skipped.record).not.toHaveBeenCalled();

    const failed = setup();
    const b = op();
    failed.stamps.begin(b, failed.result);
    failed.stamps.add(b, () => ({ newCopy: 'deleted' }) as never);
    failed.result.failures++;
    failed.stamps.end(b);
    await failed.stamps.flush();
    expect(failed.record).toHaveBeenCalledTimes(1);
  });
});

describe('a revert on a re-created copy whose id AWS minted needs no stamp (#9445)', () => {
  const rec = (physicalId: string, resourceType: string): ResourceState => ({ physicalId, resourceType, properties: {} });
  const moves = { recreatedCopy: () => true, withMoves: <T,>(r: T) => r } as never;

  it('stamps a reusable name, not a minted id', () => {
    const named = op();
    noteRevertOnRecreatedCopy(named, rec('role-d', 'AWS::IAM::Role'), moves);
    expect(named.maskedValuesLeft).toEqual([]);
    const minted = { ...op(), resourceType: 'AWS::EC2::SecurityGroup' } as CompletedOperation;
    noteRevertOnRecreatedCopy(minted, rec('sg-0123', 'AWS::EC2::SecurityGroup'), moves);
    expect(minted.maskedValuesLeft).toBeUndefined();
  });

  it('leaves a record with no addressable id alone, never throwing', () => {
    const none = { ...op(), resourceType: 'AWS::EC2::SecurityGroup' } as CompletedOperation;
    const record = { resourceType: 'AWS::EC2::SecurityGroup', properties: {} } as unknown as ResourceState;
    expect(() => noteRevertOnRecreatedCopy(none, record, moves)).not.toThrow();
    expect(none.maskedValuesLeft).toBeUndefined();
  });
});
