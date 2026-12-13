/**
 * go-to-k/cdkd#8229: every entry of the "lost with its re-created parent"
 * table rests on a live same-name delete-then-re-create probe, never on a
 * documentation quote. The SNS API reference says `DeleteTopic` "deletes a
 * topic and all its subscriptions"; measured, the subscription stayed live
 * and delivered to the topic re-created under the same name.
 *
 * Over the WHOLE table: each entry names its measurement, its verdict agrees
 * with its mode, and each `removed-by-cdkd-delete` verdict names, per parent
 * type, the delete code that removes it on every route. A new entry, or a new
 * parent type on an old one, fails here until it carries both.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  childEntryProvenance,
  childLostWithRecreatedParent,
} from '../../../src/deployment/child-of-recreated-parent.js';

const ROOT = resolve(import.meta.dirname, '../../..');

/**
 * Per parent type, the delete code that removes a `removed-by-cdkd-delete`
 * child before the parent's own delete: on the SDK route and on Cloud
 * Control. Each site must spell its call.
 */
const PARENT_DELETE_SITES: Readonly<Record<string, ReadonlyArray<[string, string]>>> = {
  'AWS::SNS::Topic': [
    ['src/provisioning/providers/sns-topic/delete.ts', 'unsubscribeTopicSubscriptions('],
    ['src/provisioning/cloud-control/delete.ts', 'unsubscribeBeforeCcTopicDelete('],
    ['src/provisioning/providers/sns-topic/unsubscribe-before-delete.ts', 'UnsubscribeCommand('],
  ],
  // The IAM Cloud Control handlers remove inline policies themselves: IAM
  // refuses the principal's delete otherwise (DeleteConflict), so a
  // DeleteResource that succeeds removed them.
  'AWS::IAM::Role': [['src/provisioning/providers/iam-role/delete.ts', 'DeleteRolePolicyCommand(']],
  'AWS::IAM::User': [
    ['src/provisioning/providers/iam-user-group/user-delete.ts', 'DeleteUserPolicyCommand('],
  ],
  'AWS::IAM::Group': [
    ['src/provisioning/providers/iam-user-group/group.ts', 'DeleteGroupPolicyCommand('],
  ],
};

/**
 * The verdict each entry's live probe returned (go-to-k/cdkd#8229, the
 * table on the issue). Pinned here, apart from the table, so a verdict
 * edited back to a documentation reading (the SNS subscription as
 * `deleted-by-aws`) fails.
 */
const MEASURED_VERDICTS: Readonly<Record<string, string>> = {
  'AWS::ApplicationAutoScaling::ScalingPolicy': 'deleted-by-aws',
  'AWS::IAM::GroupPolicy': 'removed-by-cdkd-delete',
  'AWS::IAM::InstanceProfile': 'survives-detached',
  'AWS::IAM::ManagedPolicy': 'survives-detached',
  'AWS::IAM::Policy': 'removed-by-cdkd-delete',
  'AWS::IAM::RolePolicy': 'removed-by-cdkd-delete',
  'AWS::IAM::User': 'survives-detached',
  'AWS::IAM::UserPolicy': 'removed-by-cdkd-delete',
  'AWS::IAM::UserToGroupAddition': 'survives-detached',
  'AWS::Lambda::Alias': 'deleted-by-aws',
  'AWS::Lambda::Permission': 'deleted-by-aws',
  'AWS::Lambda::Version': 'deleted-by-aws',
  'AWS::Logs::LogStream': 'deleted-by-aws',
  'AWS::Logs::MetricFilter': 'deleted-by-aws',
  'AWS::Logs::SubscriptionFilter': 'deleted-by-aws',
  'AWS::S3::BucketPolicy': 'deleted-by-aws',
  'AWS::SNS::Subscription': 'removed-by-cdkd-delete',
  'AWS::SNS::TopicInlinePolicy': 'deleted-by-aws',
  'AWS::SNS::TopicPolicy': 'deleted-by-aws',
  'AWS::SQS::QueueInlinePolicy': 'deleted-by-aws',
  'AWS::SQS::QueuePolicy': 'deleted-by-aws',
};

/** Measured to SURVIVE the parent's delete (go-to-k/cdkd#8229 and the Lambda guide). */
const MEASURED_SURVIVORS = [
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::EventSourceMapping',
  'AWS::Lambda::Url',
];

describe('child-of-recreated-parent table provenance (go-to-k/cdkd#8229)', () => {
  const entries = childEntryProvenance();

  it('reads the whole table', () => {
    // A floor, so an empty or unreadable table cannot pass vacuously.
    expect(entries.length).toBeGreaterThanOrEqual(21);
  });

  it.each(entries.map((e) => [e.childType, e] as const))(
    '%s names the probe it rests on',
    (_type, entry) => {
      expect(entry.issue).toMatch(/^go-to-k\/cdkd#\d+$/);
      expect(['deleted-by-aws', 'removed-by-cdkd-delete', 'survives-detached']).toContain(
        entry.verdict
      );
    }
  );

  it('every entry carries the verdict its probe measured', () => {
    expect(Object.fromEntries(entries.map((e) => [e.childType, e.verdict]))).toEqual(
      MEASURED_VERDICTS
    );
  });

  it.each(entries.map((e) => [e.childType, e] as const))(
    '%s: its verdict agrees with its mode',
    (_type, entry) => {
      // Only a child that survives detached is re-attached in place.
      expect(entry.verdict === 'survives-detached').toBe(entry.mode === 'reattach');
    }
  );

  it.each(
    entries
      .filter((e) => e.verdict === 'removed-by-cdkd-delete')
      .map((e) => [e.childType, e] as const)
  )('%s: every parent type deletes it first, on every route', (_type, entry) => {
    for (const parentType of entry.parentTypes) {
      expect(Object.hasOwn(PARENT_DELETE_SITES, parentType), parentType).toBe(true);
      for (const [file, needle] of PARENT_DELETE_SITES[parentType]!) {
        expect(readFileSync(resolve(ROOT, file), 'utf8'), `${file}: ${needle}`).toContain(needle);
      }
    }
  });

  it.each(MEASURED_SURVIVORS)('%s survives its parent, so it is not in the table', (type) => {
    expect(entries.map((e) => e.childType)).not.toContain(type);
    expect(
      childLostWithRecreatedParent({
        resourceType: type,
        templateProperties: { FunctionName: { Ref: 'Fn' } },
        recreatedUnderSameId: new Set(['Fn']),
        recordedTypeOf: () => 'AWS::Lambda::Function',
      })
    ).toBeUndefined();
  });
});
