import { describe, expect, it } from 'vite-plus/test';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  withMeasuredOffFeatureSettingsRemoved,
} from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * go-to-k/cdkd#8800: a Redshift cluster's read model keeps
 * `LoggingProperties` after audit logging is turned off, and Cloud Control's
 * update handler turned logging back on from it on an unrelated tag change.
 * CloudFormation's request omits the undeclared key and leaves logging off,
 * so cdkd's request must remove it.
 */

const RS = 'AWS::Redshift::Cluster';
const LOGGED = { BucketName: 'b', S3KeyPrefix: 'rs/', LogExports: [] };
const TAGS: JsonPatchOp = { op: 'add', path: '/Tags', value: [{ Key: 'k', Value: 'v2' }] };

async function sent(args: {
  patch: JsonPatchOp[];
  desired: Record<string, unknown>;
  live: Record<string, unknown> | undefined;
  readBack?: boolean;
  resourceType?: string;
  onFeatureKeysSent?: (ops: readonly JsonPatchOp[]) => void;
}): Promise<readonly JsonPatchOp[]> {
  let out: readonly JsonPatchOp[] = [];
  await sendWithEmptyKeyRetry({
    patch: args.patch,
    desired: args.desired,
    resourceType: args.resourceType ?? RS,
    // Every member removable: the up-front empty-member pass must not reach into the removed key.
    removable: () => Promise.resolve(() => true),
    desiredIsReadBack: args.readBack === true,
    retryNamedUndeclaredMembers: args.readBack !== true,
    send: (patch) => {
      out = patch;
      return Promise.resolve('ok');
    },
    readLiveModel: () => Promise.resolve(args.live),
    onRetry: () => undefined,
    ...(args.onFeatureKeysSent ? { onFeatureKeysSent: args.onFeatureKeysSent } : {}),
  });
  return out;
}

describe('withMeasuredOffFeatureSettingsRemoved (go-to-k/cdkd#8800)', () => {
  const desired = { ClusterIdentifier: 'c', Tags: [{ Key: 'k', Value: 'v2' }] };

  it("removes the kept LoggingProperties on the issue's tag-only update, as CloudFormation's request omits it", async () => {
    const live = { ClusterIdentifier: 'c', LoggingProperties: LOGGED, Tags: [] };
    expect(await sent({ patch: [TAGS], desired, live })).toEqual([
      TAGS,
      { op: 'remove', path: '/LoggingProperties' },
    ]);
  });

  it("leaves a never-logged cluster's read-back alone (#8579's measured request)", async () => {
    const live = { ClusterIdentifier: 'c', LoggingProperties: { LogExports: [] } };
    expect(await sent({ patch: [TAGS], desired, live })).toEqual([TAGS]);
  });

  it('never touches a declared or written key, a drift --revert bag, another type, an empty patch or a failed read', async () => {
    const live = { ClusterIdentifier: 'c', LoggingProperties: LOGGED };
    const logging = { ...desired, LoggingProperties: LOGGED };
    expect(await sent({ patch: [TAGS], desired: logging, live })).toEqual([TAGS]);
    const removal: JsonPatchOp[] = [{ op: 'remove', path: '/LoggingProperties' }];
    expect(await sent({ patch: removal, desired, live })).toEqual(removal);
    // A read-back bag keeps its own empty-member removals (#8078); never this key's.
    const revert = await sent({ patch: [TAGS], desired, live, readBack: true });
    expect(revert.map((op) => op.path)).not.toContain('/LoggingProperties');
    const other = await sent({ patch: [TAGS], desired, live, resourceType: 'AWS::S3::Bucket' });
    expect(other.map((op) => op.path)).not.toContain('/LoggingProperties');
    expect(withMeasuredOffFeatureSettingsRemoved(RS, [], desired, live)).toEqual([]);
    const patch = [TAGS];
    expect(withMeasuredOffFeatureSettingsRemoved(RS, patch, desired, undefined)).toBe(patch);
  });

  it('goes out beside a re-stated #8579 enabler, and reports both ops on the one hook', async () => {
    const both = { ...desired, DestinationRegion: 'us-west-2' };
    const live = { ClusterIdentifier: 'c', LoggingProperties: LOGGED };
    const reported: JsonPatchOp[][] = [];
    const out = await sent({
      patch: [TAGS],
      desired: both,
      live,
      onFeatureKeysSent: (ops) => reported.push([...ops]),
    });
    const added = [
      { op: 'add', path: '/DestinationRegion', value: 'us-west-2' },
      { op: 'remove', path: '/LoggingProperties' },
    ];
    expect(out).toEqual([TAGS, ...added]);
    expect(reported).toEqual([added]);
  });

  it('decides every row from declared / held / written, over every read-back shape, exhaustively', () => {
    const declaredShapes: [string, unknown][] = [
      ['absent', undefined],
      ['null', null],
      ['value', { BucketName: 'declared' }],
    ];
    const liveShapes: [string, unknown, boolean][] = [
      ['absent', undefined, false],
      ['null', null, false],
      ['empty string', '', false],
      ['empty map', {}, false],
      ['empty list member', { LogExports: [] }, false],
      ['empty nested', { LogExports: [''], S3KeyPrefix: '' }, false],
      ['bucket', { BucketName: 'b' }, true],
      ['bucket and prefix', LOGGED, true],
      ['exports only', { LogDestinationType: 'cloudwatch', LogExports: ['useractivitylog'] }, true],
      ['scalar', 'x', true],
    ];
    let removed = 0;
    let left = 0;
    for (const [type, keys] of Object.entries(CC_READ_MODEL_OFF_FEATURE_SETTINGS)) {
      for (const key of keys) {
        for (const [dName, dValue] of declaredShapes) {
          for (const [lName, lValue, holds] of liveShapes) {
            for (const write of [false, true]) {
              const desiredBag: Record<string, unknown> = { Other: 1 };
              if (dName !== 'absent') desiredBag[key] = dValue;
              const liveModel: Record<string, unknown> = { Other: 0 };
              if (lName !== 'absent') liveModel[key] = lValue;
              const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 1 }];
              if (write) patch.push({ op: 'add', path: `/${key}/BucketName`, value: 'w' });
              const out = withMeasuredOffFeatureSettingsRemoved(type, patch, desiredBag, liveModel);
              const expectRemove = dValue === undefined || dValue === null ? holds && !write : false;
              const expected = expectRemove ? [...patch, { op: 'remove', path: `/${key}` }] : patch;
              expect(out, `${type} ${key} declared=${dName} live=${lName} write=${write}`).toEqual(
                expected
              );
              if (expectRemove) removed++;
              else left++;
            }
          }
        }
      }
    }
    expect(removed).toBeGreaterThan(0);
    expect(left).toBeGreaterThan(0);
  });
});
