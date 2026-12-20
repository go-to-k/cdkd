import { describe, expect, it } from 'vite-plus/test';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { decideCcReadbackOmittedRemoval } from '../../../src/provisioning/cc-readback-omitted-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * go-to-k/cdkd#8740: `CreateCacheCluster` with `NotificationTopicArn` can leave
 * the notification off (measured under CloudFormation and Cloud Control alike),
 * and the Cloud Control read model then omits the key. CloudFormation's next
 * update sends the declared topic and AWS turns it on; cdkd's Cloud Control
 * update must re-state it the same way. A removal of a topic the read model
 * omits is one AWS never held, so it is not refused.
 */

const CC = 'AWS::ElastiCache::CacheCluster';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:topic';

async function sent(
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  live: Record<string, unknown> | undefined,
  readBack = false
): Promise<readonly JsonPatchOp[]> {
  let out: readonly JsonPatchOp[] = [];
  await sendWithEmptyKeyRetry({
    patch,
    desired,
    resourceType: CC,
    removable: () => Promise.resolve(() => false),
    desiredIsReadBack: readBack,
    retryNamedUndeclaredMembers: !readBack,
    send: (p) => {
      out = p;
      return Promise.resolve('ok');
    },
    readLiveModel: () => Promise.resolve(live),
    onRetry: () => undefined,
  });
  return out;
}

const desired = { Engine: 'redis', NumCacheNodes: 1, NotificationTopicArn: TOPIC, SnapshotRetentionLimit: 2 };
const removal: JsonPatchOp[] = [{ op: 'remove', path: '/AutoMinorVersionUpgrade' }];

describe('CacheCluster NotificationTopicArn on the Cloud Control route (go-to-k/cdkd#8740)', () => {
  it('re-states the declared topic on any update while the read model omits it', async () => {
    const live = { Engine: 'redis', NumCacheNodes: 1, SnapshotRetentionLimit: 3 };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/SnapshotRetentionLimit', value: 2 }];
    expect(await sent(patch, desired, live)).toEqual([
      ...patch,
      { op: 'add', path: '/NotificationTopicArn', value: TOPIC },
    ]);
    expect(await sent(removal, desired, live)).toEqual([
      ...removal,
      { op: 'add', path: '/NotificationTopicArn', value: TOPIC },
    ]);
  });

  it('sends nothing more once AWS holds the topic, for an undeclared one, or on a drift --revert', async () => {
    const held = { Engine: 'redis', NotificationTopicArn: TOPIC };
    expect(await sent(removal, desired, held)).toEqual(removal);
    const { NotificationTopicArn: _t, ...undeclared } = desired;
    expect(await sent(removal, undeclared, { Engine: 'redis' })).toEqual(removal);
    expect(await sent(removal, desired, { Engine: 'redis' }, true)).toEqual(removal);
  });

  it('does not refuse removing a topic the read model proved omitted (AWS holds none)', () => {
    const record = {
      provisionedBy: 'cc-api' as const,
      properties: { NotificationTopicArn: TOPIC },
      observedProperties: { Engine: 'redis' },
      ccReadModelOmittedKeys: ['NotificationTopicArn'],
    };
    expect(decideCcReadbackOmittedRemoval(CC, 'NotificationTopicArn', record)).toEqual({
      refused: false,
      warned: false,
    });
    // Another omitted key of the type keeps the class's refusal.
    expect(
      decideCcReadbackOmittedRemoval(CC, 'PreferredMaintenanceWindow', {
        ...record,
        properties: { PreferredMaintenanceWindow: 'sun:05:00-sun:06:00' },
        ccReadModelOmittedKeys: ['PreferredMaintenanceWindow'],
      }).refused
    ).toBe(true);
  });
});
