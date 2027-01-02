/**
 * go-to-k/cdkd#9884: a throttled status read ended the wait after an accepted create or update, so
 * the deploy failed although AWS was still working.
 *
 * Derived from the registered providers: every read that `create()` or `update()` reaches from a
 * loop that pauses, through helpers and callbacks too, is read again on such a failure or is listed
 * here with its reason. Each read counts, not each function.
 */
import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { bareReads } from './_provider-bare-reads.js';
import { walkProviders, type ProviderWalk } from './_provider-wait-walk.js';

interface Exempt {
  /** The exact bare reads, repeats included; `helper: *` is every read of a helper `why` covers. */
  readonly reads: readonly string[];
  /** Why a failure of these reads may leave the function. */
  readonly why: string;
}

/** By the function whose loop pauses. */
const NOT_READ_AGAIN: Readonly<Record<string, Exempt>> = {
  'cloud-control/codedeploy-alias-update.ts#createDeployment': {
    reads: [
      'a command it cannot name',
      'send: DescribeServicesCommand',
      'send: a command it cannot name',
    ],
    why: 'the loop sends the write again; its client takes commands with no static type',
  },
  'cloud-control/delete.ts#deleteThroughCloudControl': {
    reads: [
      'assertRecordedIdentityBeforeCcDelete: *',
      'deleteEc2VolumeDirect: DescribeVolumesCommand',
      'run: *',
    ],
    why: 'the loop repeats the whole delete; the reads guard the next send, and each wait has its own loop',
  },
  'providers/apigateway/rest-api-endpoint-change.ts#sendRestApiPatch': {
    reads: ['a command it cannot name'],
    why: 'the loop sends the write its caller built',
  },
  'providers/docdb/cluster-delete.ts#deleteDBClusterOnce': {
    reads: ['detachFromGlobalCluster: *'],
    why: 'the confirm read below, one call up',
  },
  'providers/docdb/cluster-delete.ts#detachFromGlobalCluster': {
    reads: ['confirm: *'],
    why: 'it reads right before the detach is sent and must refuse when it cannot',
  },
  'providers/firehose/update.ts#applyUpdate': {
    reads: ['sendWhenSettled: DescribeDeliveryStreamCommand'],
    why: 'only the tags, which can be sent twice, are written before it, so the engine sends the whole update again',
  },
  'providers/iam-role/delete.ts#settledInstanceProfiles': {
    reads: ['listed: ListInstanceProfilesForRoleCommand'],
    why: 'runs before the role is changed, or after a refused delete, where the caller catches it',
  },
  'providers/lightsail-alarm-provider.ts#getAlarm': {
    reads: ['send: GetAlarmsCommand'],
    why: 'one read, which the loop itself sends again when throttled',
  },
  'providers/rds/calls.ts#sendHttpEndpointChange': {
    reads: ['a command it cannot name'],
    why: 'not a read: the enable or the disable the loop builds, whose union type has no one name',
  },
  'providers/rds/cluster-delete.ts#deleteDBClusterOnce': {
    reads: ['detachFromGlobalCluster: *'],
    why: 'the confirm read below, one call up',
  },
  'providers/rds/cluster-delete.ts#detachFromGlobalCluster': {
    reads: ['confirm: *'],
    why: 'it reads right before the detach is sent and must refuse when it cannot',
  },
  'providers/secretsmanager-secret-target-attachment-provider.ts#readCurrentValue': {
    reads: ['readWrittenVersion: GetSecretValueCommand'],
    why: 'a create reads it before its Put, so the engine sends the whole create again',
  },
  'providers/sns-topic/unsubscribe-before-delete.ts#unsubscribeTopicSubscriptions': {
    reads: ['listConfirmed: ListSubscriptionsByTopicCommand'],
    why: 'runs before DeleteTopic: a delete lists again when sent again, and the clean-up of a failed create catches a failed listing and warns',
  },
};

const walk = (edit?: (file: string, text: string) => string): ProviderWalk =>
  walkProviders(
    ['create', 'update'],
    // Runs a nested deploy with its own engine, not one AWS write.
    new Set(['AWS::CloudFormation::Stack']),
    {
      CloudControlProvider: 'cloud-control-provider.ts',
      CustomResourceProvider: 'providers/custom-resource-provider.ts',
    },
    true,
    edit
  );

/** Takes the re-read off one wait each: a function's other read, a helper, or a callback stays. */
const EDITS: readonly [file: string, from: string, to: string, at: string][] = [
  // A second read in a function that is exempt for its first.
  [
    'providers/rds/calls.ts',
    'await this.getClient().send(\n        enable',
    'await this.getClient().send(new DescribeDBClustersCommand({}));\n      await this.getClient().send(\n        enable',
    'providers/rds/calls.ts#sendHttpEndpointChange',
  ],
  [
    'cloud-control/sc-provisioned-product-tags.ts',
    'await reads.next(() => client.describeRecord(recordId))',
    'await client.describeRecord(recordId)',
    'cloud-control/sc-provisioned-product-tags.ts#applyProvisionedProductTags',
  ],
  [
    'cloud-control/ec2-instance-restart.ts',
    'reads.answer(() => stateOf(client, site.physicalId))',
    'run(() => stateOf(client, site.physicalId))',
    'cloud-control/ec2-instance-restart.ts#waitWhile',
  ],
  [
    'providers/dynamodb-globaltable/replica-protection.ts',
    'const source = await reads.next(',
    'const source = await run(',
    'providers/dynamodb-globaltable/replica-protection.ts#waitForReplicaProtectionSettled',
  ],
  [
    'providers/dynamodb-globaltable/replica-ops.ts',
    ': await reads.next(',
    ': await run(',
    'providers/dynamodb-globaltable/replica-ops.ts#waitForGlobalTableSettled',
  ],
  [
    'providers/docdb/wait.ts',
    'const live = await reads.answer(read)',
    'const live = { value: await read() }',
    'providers/docdb/instance.ts#updateDBInstance',
  ],
  [
    'cloud-control/list-entry-removals.ts',
    'await reads.next(settled)',
    'await settled()',
    'cloud-control/list-entry-removals.ts#removeKeyReplicas',
  ],
];

describe('reads of the waits of a create or an update (go-to-k/cdkd#9884)', () => {
  let found: ReturnType<typeof bareReads>;

  beforeAll(() => {
    const walked = walk();
    const waits = new Set<string>();
    for (const r of walked.types.values()) {
      for (const key of [...r.waits.keys(), ...r.loops.keys()]) waits.add(key);
    }
    expect(waits.size).toBeGreaterThan(300);
    found = bareReads(walked);
  }, 180_000);

  it('reads again whatever AWS did not answer, or gives the reason', () => {
    const actual = Object.fromEntries(
      [...found].map(([key, reads]) => {
        const whole = (NOT_READ_AGAIN[key]?.reads ?? [])
          .filter((read) => read.endsWith(': *'))
          .map((read) => read.slice(0, -1));
        const named = reads.map((read) => {
          const helper = whole.find((prefix) => read.startsWith(prefix));
          return helper ? `${helper}*` : read;
        });
        // A repeat counts, except of a helper listed whole.
        return [key, named.filter((read, i) => !read.endsWith(': *') || named.indexOf(read) === i)];
      })
    );
    expect(actual).toEqual(
      Object.fromEntries(Object.entries(NOT_READ_AGAIN).map(([key, { reads }]) => [key, reads]))
    );
  });

  it('reports a read that is no longer sent again', () => {
    const left = new Set(EDITS);
    const edited = bareReads(
      walk((file, text) => {
        let out = text;
        for (const edit of EDITS) {
          if (edit[0] !== file || !out.includes(edit[1])) continue;
          out = out.replace(edit[1], edit[2]);
          left.delete(edit);
        }
        return out;
      })
    );
    expect([...left]).toEqual([]);
    const added = [...edited].filter(([key, reads]) => {
      return JSON.stringify(reads) !== JSON.stringify(found.get(key));
    });
    expect(added.map(([key]) => key)).toEqual(
      expect.arrayContaining(EDITS.map((edit) => edit[3]))
    );
  }, 180_000);
});
