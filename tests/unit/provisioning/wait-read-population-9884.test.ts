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

/** The function whose loop pauses -> why a failure of its read may leave it. */
const NOT_READ_AGAIN: Readonly<Record<string, string>> = {
  'cloud-control/codedeploy-alias-update.ts#createDeployment':
    'the loop sends the write again; its client takes commands with no static type',
  'cloud-control/delete.ts#deleteThroughCloudControl':
    'the loop repeats the whole delete; the reads guard the next send, and each wait has its own loop',
  'providers/apigateway/rest-api-endpoint-change.ts#sendRestApiPatch':
    'the loop sends the write its caller built',
  'providers/docdb/cluster-delete.ts#deleteDBClusterOnce':
    'the confirm read below, one call up',
  'providers/docdb/cluster-delete.ts#detachFromGlobalCluster':
    'only `confirm`, which reads right before the detach is sent and must refuse when it cannot',
  'providers/iam-role/delete.ts#settledInstanceProfiles':
    'runs before the role is changed, or after a refused delete, where the caller catches it',
  'providers/lightsail-alarm-provider.ts#getAlarm':
    'one read, which the loop itself sends again when throttled',
  'providers/rds/calls.ts#sendHttpEndpointChange': 'the loop sends the write its caller built',
  'providers/rds/cluster-delete.ts#deleteDBClusterOnce': 'the confirm read below, one call up',
  'providers/rds/cluster-delete.ts#detachFromGlobalCluster':
    'only `confirm`, which reads right before the detach is sent and must refuse when it cannot',
  'providers/sns-topic/unsubscribe-before-delete.ts#unsubscribeTopicSubscriptions':
    'runs before DeleteTopic; the delete is sent again from this listing',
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
    expect([...found].map(([key]) => key).sort()).toEqual(Object.keys(NOT_READ_AGAIN).sort());
  });

  it('lets only the confirm read out of the global-cluster detach', () => {
    for (const engine of ['docdb', 'rds']) {
      const reads = found.get(`providers/${engine}/cluster-delete.ts#detachFromGlobalCluster`);
      expect(reads?.filter((read) => !read.startsWith('confirm: '))).toEqual([]);
    }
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
    const added = [...edited.keys()].filter((key) => !found.has(key));
    expect(added).toEqual(expect.arrayContaining(EDITS.map((edit) => edit[3])));
  }, 180_000);
});
