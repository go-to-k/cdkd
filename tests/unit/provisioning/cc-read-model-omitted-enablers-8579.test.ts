import { describe, expect, it } from 'vite-plus/test';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_READ_MODEL_OMITTED_ENABLERS,
  withMeasuredOmittedEnablersDeclared,
} from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * go-to-k/cdkd#8579: CloudFormation's update of a Redshift cluster whose
 * declared cross-region snapshot copy is off calls `EnableSnapshotCopy` with the
 * declared region and retention; Cloud Control's read model omits both, so
 * cdkd's update must re-state them.
 */

const RS = 'AWS::Redshift::Cluster';

async function sent(args: {
  patch: JsonPatchOp[];
  desired: Record<string, unknown>;
  live: Record<string, unknown> | undefined;
  readBack?: boolean;
  resourceType?: string;
}): Promise<readonly JsonPatchOp[]> {
  let out: readonly JsonPatchOp[] = [];
  await sendWithEmptyKeyRetry({
    patch: args.patch,
    desired: args.desired,
    resourceType: args.resourceType ?? RS,
    removable: () => Promise.resolve(() => false),
    desiredIsReadBack: args.readBack === true,
    retryNamedUndeclaredMembers: args.readBack !== true,
    send: (patch) => {
      out = patch;
      return Promise.resolve('ok');
    },
    readLiveModel: () => Promise.resolve(args.live),
    onRetry: () => undefined,
  });
  return out;
}

describe('withMeasuredOmittedEnablersDeclared (go-to-k/cdkd#8579)', () => {
  const desired = {
    ClusterIdentifier: 'c',
    DestinationRegion: 'us-west-2',
    SnapshotCopyManual: true,
    SnapshotCopyRetentionPeriod: 2,
  };
  const live = { ClusterIdentifier: 'c', LoggingProperties: { LogExports: [] } };

  it("re-states the declared region and retention on the issue's retention change, as CloudFormation's EnableSnapshotCopy carries them", async () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/SnapshotCopyRetentionPeriod', value: 2 }];
    expect(await sent({ patch, desired, live })).toEqual([
      ...patch,
      { op: 'add', path: '/DestinationRegion', value: 'us-west-2' },
    ]);
  });

  it('re-states them on a Tags-only update too (CloudFormation enables the copy then as well)', async () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Tags', value: [{ Key: 'k', Value: 'v' }] }];
    expect(await sent({ patch, desired, live })).toEqual([
      ...patch,
      { op: 'add', path: '/DestinationRegion', value: 'us-west-2' },
      { op: 'add', path: '/SnapshotCopyRetentionPeriod', value: 2 },
    ]);
  });

  it('never re-states SnapshotCopyManual, a drift --revert bag, another type, or an empty patch', async () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Tags', value: [] }];
    const out = await sent({ patch, desired, live });
    expect(out.map((op) => op.path)).not.toContain('/SnapshotCopyManual');
    expect(await sent({ patch, desired, live, readBack: true })).toEqual(patch);
    expect(await sent({ patch, desired, live, resourceType: 'AWS::S3::Bucket' })).toEqual(patch);
    expect(withMeasuredOmittedEnablersDeclared(RS, [], desired, live)).toEqual([]);
    expect(withMeasuredOmittedEnablersDeclared(RS, patch, desired, undefined)).toBe(patch);
  });

  it('decides every row from the four conditions, exhaustively', () => {
    let restated = 0;
    let left = 0;
    for (const [type, enabler] of Object.entries(CC_READ_MODEL_OMITTED_ENABLERS)) {
      const keys = [enabler.key, ...enabler.with];
      // Per key: declared? held by the read model? written by the patch?
      const states = keys.length * 3;
      for (let mask = 0; mask < 1 << states; mask++) {
        const bit = (k: number, f: number): boolean => ((mask >> (k * 3 + f)) & 1) === 1;
        const desired: Record<string, unknown> = { Other: 1 };
        const liveModel: Record<string, unknown> = { Other: 0 };
        const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 1 }];
        keys.forEach((k, i) => {
          if (bit(i, 0)) desired[k] = `declared-${k}`;
          if (bit(i, 1)) liveModel[k] = `live-${k}`;
          if (bit(i, 2)) patch.push({ op: 'add', path: `/${k}`, value: `written-${k}` });
        });
        const out = withMeasuredOmittedEnablersDeclared(type, patch, desired, liveModel);
        const added = out.slice(patch.length);
        // A held value is still sent when it can be set only as the feature turns on.
        const fixed = (i: number): boolean => enabler.fixedOnceOn?.keys.includes(keys[i]!) === true;
        const lostUnwritten = (i: number): boolean =>
          bit(i, 0) && (!bit(i, 1) || fixed(i)) && !bit(i, 2);
        // The update turns the feature on: it is off, or the patch writes the enabler (#9007).
        const enables = bit(0, 0) && (!bit(0, 1) || bit(0, 2));
        const expected = enables
          ? keys
              .filter((_, i) => lostUnwritten(i))
              .map((k) => ({ op: 'add', path: `/${k}`, value: `declared-${k}` }))
          : [];
        expect(added, `${type} mask ${mask}`).toEqual(expected);
        if (expected.length > 0) restated++;
        else left++;
      }
    }
    expect(restated).toBeGreaterThan(0);
    expect(left).toBeGreaterThan(0);
  });

  it('logs the re-stated keys on their own debug line, never as a respelling', async () => {
    const enabled: string[][] = [];
    const respelled: string[][] = [];
    await sendWithEmptyKeyRetry({
      patch: [{ op: 'add', path: '/Tags', value: [] }],
      desired,
      resourceType: RS,
      removable: () => Promise.resolve(() => false),
      retryNamedUndeclaredMembers: true,
      send: () => Promise.resolve('ok'),
      readLiveModel: () => Promise.resolve(live),
      onRetry: () => undefined,
      onFeatureKeysSent: (ops) => enabled.push(ops.map((op) => op.path)),
      onDeclaredSpellingSent: (paths) => respelled.push([...paths]),
    });
    expect(enabled).toEqual([['/DestinationRegion', '/SnapshotCopyRetentionPeriod']]);
    expect(respelled).toEqual([]);
  });
});
