import { describe, expect, it, vi } from 'vite-plus/test';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  withMeasuredOffFeatureSettingsRemoved,
} from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { settleClearedSiblings } from '../../../src/provisioning/cloud-control/cleared-sibling-resend.js';
import { offFeatureRemovalsFor } from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import { absentDeclaredKeyResender } from '../../../src/provisioning/cloud-control/update-absent-declared-keys.js';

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

  it('keeps the removal on the re-send after an empty-member refusal (#7799)', async () => {
    // The read model's empty, undeclared Tags is refused; the retry removes it.
    const live = { ClusterIdentifier: 'c', LoggingProperties: LOGGED, Tags: [] };
    const window: JsonPatchOp = { op: 'replace', path: '/PreferredMaintenanceWindow', value: 'w' };
    const sends: (readonly JsonPatchOp[])[] = [];
    await sendWithEmptyKeyRetry({
      patch: [window],
      desired: { ClusterIdentifier: 'c', PreferredMaintenanceWindow: 'w' },
      resourceType: RS,
      removable: () => Promise.resolve(() => false),
      retryNamedUndeclaredMembers: true,
      send: (patch) => {
        sends.push(patch);
        if (sends.length === 1) {
          const refusal = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
          return Promise.reject(Object.assign(new Error(refusal), { name: 'ValidationException' }));
        }
        return Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry: () => undefined,
    });
    expect(sends).toHaveLength(2);
    expect(sends[1]).toContainEqual({ op: 'remove', path: '/Tags' });
    for (const patch of sends) expect(patch).toContainEqual({ op: 'remove', path: '/LoggingProperties' });
  });

  it("removes it from #8175's cleared-sibling re-send too, which goes on top of the read model", async () => {
    const window = 'sun:05:00-sun:05:30';
    const send = vi.fn().mockResolvedValue({ PreferredMaintenanceWindow: window });
    const fresh = { ClusterIdentifier: 'c', LoggingProperties: LOGGED };
    const settle = (resourceType: string) =>
      settleClearedSiblings({
        logicalId: 'C',
        resourceType,
        previous: { PreferredMaintenanceWindow: window, NodeType: 'ra3.large' },
        desired: { PreferredMaintenanceWindow: window, NodeType: 'ra3.xlplus' },
        observedBefore: { PreferredMaintenanceWindow: window, NodeType: 'ra3.large' },
        live: fresh,
        sent: ['NodeType'],
        writeOnly: new Set<string>(),
        budget: { used: false, restored: [], pending: [], refused: [] },
        reread: () => Promise.resolve(fresh),
        send,
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      } satisfies Parameters<typeof settleClearedSiblings>[0]);
    const add = { op: 'add', path: '/PreferredMaintenanceWindow', value: window };
    await settle(RS);
    expect(send).toHaveBeenLastCalledWith([add, { op: 'remove', path: '/LoggingProperties' }]);
    await settle('AWS::CloudFormation::StackSet');
    expect(send).toHaveBeenLastCalledWith([add]);
  });

  it.each([undefined, ''])(
    'never sends back a copy setting that went with the DestinationRegion the update cleared (%j, #9007)',
    async (region) => {
      const copy = { SnapshotCopyGrantName: 'g', SnapshotCopyRetentionPeriod: 3 };
      const previous = { ...copy, DestinationRegion: 'us-east-2', NodeType: 'ra3.large' };
      const gone = { ClusterIdentifier: 'c', NodeType: 'ra3.large' };
      const settle = async (desired: Record<string, unknown>) => {
        const send = vi.fn().mockResolvedValue(gone);
        const warn = vi.fn();
        const out = await settleClearedSiblings({
          logicalId: 'C',
          resourceType: RS,
          previous,
          desired: { NodeType: 'ra3.large', ...copy, ...desired },
          observedBefore: previous,
          heldBeforeSend: previous,
          live: gone,
          sent: ['DestinationRegion'],
          writeOnly: new Set<string>(),
          budget: { used: false, restored: [], pending: [], refused: [] },
          reread: () => Promise.resolve(gone),
          send,
          warn,
          info: vi.fn(),
          debug: vi.fn(),
        });
        return { sends: send.mock.calls.length, lost: out.stillLost, warned: warn.mock.calls.length };
      };
      const off = await settle(region === undefined ? {} : { DestinationRegion: region });
      expect(off).toEqual({ sends: 0, lost: [], warned: 0 });
      // While the copy stays declared, a lost setting is still recovered.
      const on = await settle({ DestinationRegion: 'us-west-1' });
      expect(on).toMatchObject({ sends: 1, lost: Object.keys(copy) });
    }
  );

  it('sends as generated when no model was read (#6294; update() refuses a throttled one first, #8814)', async () => {
    // No model read sends as generated (#6294); a declared key needs no read;
    // nor does another type or a read-back bag.
    for (const over of [
      {},
      { desired: { ...desired, LoggingProperties: LOGGED } },
      { resourceType: 'AWS::S3::Bucket' },
      { desiredIsReadBack: true, retryNamedUndeclaredMembers: false },
    ]) {
      const send = vi.fn().mockResolvedValue('ok');
      await sendWithEmptyKeyRetry({
        patch: [TAGS],
        desired,
        resourceType: RS,
        removable: () => Promise.resolve(() => false),
        retryNamedUndeclaredMembers: true,
        send,
        readLiveModel: () => Promise.resolve(undefined),
        onRetry: () => undefined,
        ...over,
      });
      expect(send).toHaveBeenCalledWith([TAGS]);
    }
  });

  it('recomputes the removal from the latest read on every re-send', async () => {
    // The pre-send read holds no setting; the retry's fresh read does, and the re-send removes it.
    const before = { ClusterIdentifier: 'c', Tags: [] };
    const live = { ClusterIdentifier: 'c', LoggingProperties: LOGGED, Tags: [] };
    let reads = 0;
    const sends: (readonly JsonPatchOp[])[] = [];
    const window: JsonPatchOp = { op: 'replace', path: '/PreferredMaintenanceWindow', value: 'w' };
    await sendWithEmptyKeyRetry({
      patch: [window],
      desired: { ClusterIdentifier: 'c', PreferredMaintenanceWindow: 'w' },
      resourceType: RS,
      removable: () => Promise.resolve(() => false),
      retryNamedUndeclaredMembers: true,
      send: (patch) => {
        sends.push(patch);
        if (sends.length === 1) {
          const refusal = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
          return Promise.reject(Object.assign(new Error(refusal), { name: 'ValidationException' }));
        }
        return Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(reads++ === 0 ? before : live),
      onRetry: () => undefined,
    });
    expect(sends[0]).not.toContainEqual({ op: 'remove', path: '/LoggingProperties' });
    expect(sends.at(-1)).toContainEqual({ op: 'remove', path: '/LoggingProperties' });
  });

  it("drops the removal on a re-send once the latest read no longer holds the key (Cloud Control refuses a remove of an absent path)", async () => {
    const before = { ClusterIdentifier: 'c', LoggingProperties: LOGGED, Tags: [] };
    const after = { ClusterIdentifier: 'c', Tags: [] };
    let reads = 0;
    const sends: (readonly JsonPatchOp[])[] = [];
    const window: JsonPatchOp = { op: 'replace', path: '/PreferredMaintenanceWindow', value: 'w' };
    await sendWithEmptyKeyRetry({
      patch: [window],
      desired: { ClusterIdentifier: 'c', PreferredMaintenanceWindow: 'w' },
      resourceType: RS,
      removable: () => Promise.resolve(() => false),
      retryNamedUndeclaredMembers: true,
      send: (patch) => {
        sends.push(patch);
        if (sends.length === 1) {
          const refusal = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
          return Promise.reject(Object.assign(new Error(refusal), { name: 'ValidationException' }));
        }
        return Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(reads++ === 0 ? before : after),
      onRetry: () => undefined,
    });
    expect(sends[0]).toContainEqual({ op: 'remove', path: '/LoggingProperties' });
    expect(sends).toHaveLength(2);
    expect(sends[1]).not.toContainEqual({ op: 'remove', path: '/LoggingProperties' });
  });

  it("adds it to #8181's absent-key re-send from that re-send's fresh read, given the type", async () => {
    const refusal = Object.assign(new Error('Model validation failed (#: required key [NodeType] not found)'), {
      name: 'ValidationException',
    });
    for (const [resourceType, expectRemove] of [[RS, true], [undefined, false]] as const) {
      const send = vi
        .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
        .mockRejectedValueOnce(refusal)
        .mockResolvedValueOnce('ok');
      const resend = absentDeclaredKeyResender({
        desired: { NodeType: 'ra3.large', Tags: [] },
        previous: { NodeType: 'ra3.large', Tags: [{ Key: 'k', Value: 'v' }] },
        writeOnly: new Set(),
        schema: () => Promise.resolve({ createOnly: [], readOnly: [] }),
        readLiveModel: () => Promise.resolve({ ClusterIdentifier: 'c', LoggingProperties: LOGGED }),
        send,
        onResend: () => undefined,
        ...(resourceType ? { resourceType } : {}),
      });
      await resend([{ op: 'remove', path: '/Tags' }]);
      const last = send.mock.calls.at(-1)![0];
      expect(last).toContainEqual({ op: 'add', path: '/NodeType', value: 'ra3.large' });
      if (expectRemove) expect(last).toContainEqual({ op: 'remove', path: '/LoggingProperties' });
      else expect(last).not.toContainEqual({ op: 'remove', path: '/LoggingProperties' });
    }
  });

  it("drops a stale removal from #8181's re-send when its fresh read no longer holds the key", async () => {
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValueOnce(
        Object.assign(new Error('Model validation failed (#: required key [NodeType] not found)'), {
          name: 'ValidationException',
        })
      )
      .mockResolvedValueOnce('ok');
    const resend = absentDeclaredKeyResender({
      desired: { NodeType: 'ra3.large', Tags: [] },
      previous: { NodeType: 'ra3.large', Tags: [{ Key: 'k', Value: 'v' }] },
      writeOnly: new Set(),
      schema: () => Promise.resolve({ createOnly: [], readOnly: [] }),
      readLiveModel: () => Promise.resolve({ ClusterIdentifier: 'c' }),
      send,
      onResend: () => undefined,
      resourceType: RS,
    });
    await resend([{ op: 'remove', path: '/Tags' }, { op: 'remove', path: '/LoggingProperties' }]);
    expect(send.mock.calls[0]![0]).toContainEqual({ op: 'remove', path: '/LoggingProperties' });
    expect(send.mock.calls[1]![0]).not.toContainEqual({ op: 'remove', path: '/LoggingProperties' });
    expect(send.mock.calls[1]![0]).toContainEqual({ op: 'add', path: '/NodeType', value: 'ra3.large' });
  });

  it('never turns a patch into an empty request when its only op is a stale removal', () => {
    const only: JsonPatchOp[] = [{ op: 'remove', path: '/LoggingProperties' }];
    expect(offFeatureRemovalsFor(RS, only, {}, { ClusterIdentifier: 'c' })).toBe(only);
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
