/**
 * go-to-k/cdkd#8750: a record a pre-#8745 failure left with `NumNodeGroups`
 * unsettled kept failing, because the unsettled re-send re-added a key no
 * update applies; and a `NotUpdatable` refusal marked the refused patch's
 * keys, so the rollback and every later deploy re-sent them. The class closure
 * over the never-applied table is `write-only-kept-beside-population-8085`'s.
 */
import { describe, it, expect } from 'vite-plus/test';
import { unsettledWithoutNeverApplied } from '../../../src/provisioning/write-only-kept-immutable.js';
import {
  markTouchedKeysOnFailure,
  refusedPatchTouchedKeys,
} from '../../../src/provisioning/cloud-control/failed-update-marks.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { refusedKeysOr } from '../../../src/deployment/deploy-engine/update-in-place/update-failure-remedy.js';

const RG = 'AWS::ElastiCache::ReplicationGroup';
const GROUP = {
  Engine: 'redis',
  EngineVersion: '7.0',
  ReplicationGroupDescription: 'rg',
  NumNodeGroups: 1,
  NodeGroupConfiguration: [{ NodeGroupId: '0001', ReplicaCount: 1 }],
  ClusterMode: 'enabled',
};
const LEFT = new Set(['EngineVersion', 'NumNodeGroups', 'NodeGroupConfiguration']);

describe("an old record's unsettled shard keys are not re-sent unchanged (go-to-k/cdkd#8750)", () => {
  it("drops the record's unchanged NumNodeGroups / NodeGroupConfiguration, keeps the rest", () => {
    expect([...(unsettledWithoutNeverApplied(RG, LEFT, GROUP, GROUP) ?? [])]).toEqual(['EngineVersion']);
  });

  it('keeps a changed one (refused visibly, never silently dropped)', () => {
    const out = unsettledWithoutNeverApplied(RG, LEFT, { ...GROUP, NumNodeGroups: 2 }, GROUP);
    expect(out?.has('NumNodeGroups')).toBe(true);
  });
});

describe('a NotUpdatable refusal marks nothing unsettled (go-to-k/cdkd#8750)', () => {
  const ops = [
    { op: 'add', path: '/NumNodeGroups', value: 1 },
    { op: 'remove', path: '/ClusterMode' },
  ];
  const refusal = (code: string) =>
    new CloudControlOperationFailedError('UPDATE failed for RgB: Immutable', RG, 'RgB', 'rg-1', code, 'UPDATE');

  it('leaves the touched keys on the error for the remedy instead', async () => {
    const marks = new Set<string>();
    const error = refusal('NotUpdatable');
    await expect(
      markTouchedKeysOnFailure(Promise.reject(error), ops, { markUnsettled: (k) => marks.add(k) })
    ).rejects.toBe(error);
    expect(marks.size).toBe(0);
    expect([...(refusedPatchTouchedKeys(error) ?? [])].sort()).toEqual(['ClusterMode', 'NumNodeGroups']);
    // Through a wrapping cause too.
    expect(refusedPatchTouchedKeys(new Error('wrapped', { cause: error }))?.size).toBe(2);
    // The NotUpdatable remedy reads them in place of the run's marks (#8739's wording).
    expect(refusedKeysOr(error, undefined)?.has('NumNodeGroups')).toBe(true);
    expect(refusedKeysOr(new Error('other'), new Set(['X']))).toEqual(new Set(['X']));
  });

  it('still marks a handler failure that may have applied part of the patch', async () => {
    const marks = new Set<string>();
    const error = refusal('InvalidRequest');
    await expect(
      markTouchedKeysOnFailure(Promise.reject(error), ops, { markUnsettled: (k) => marks.add(k) })
    ).rejects.toBe(error);
    expect([...marks].sort()).toEqual(['ClusterMode', 'NumNodeGroups']);
    expect(refusedPatchTouchedKeys(error)).toBeUndefined();
  });
});
