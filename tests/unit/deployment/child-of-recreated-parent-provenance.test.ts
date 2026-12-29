/**
 * Verdicts come from live delete-then-re-create probes, not AWS docs: SNS DeleteTopic's claim on
 * subscriptions proved false.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  childEntryProvenance,
  childLostWithRecreatedParent,
} from '../../../src/deployment/child-of-recreated-parent.js';

const ROOT = resolve(import.meta.dirname, '../../..');

const PARENT_DELETE_SITES: Readonly<Record<string, ReadonlyArray<[string, string]>>> = {
  'AWS::SNS::Topic': [
    ['src/provisioning/providers/sns-topic/delete.ts', 'unsubscribeTopicSubscriptions('],
    ['src/provisioning/cloud-control/delete.ts', 'unsubscribeBeforeCcTopicDelete('],
    ['src/provisioning/providers/sns-topic/unsubscribe-before-delete.ts', 'UnsubscribeCommand('],
  ],
  // IAM refuses to delete a principal with inline policies, so a successful Cloud Control delete
  // has removed them.
  'AWS::IAM::Role': [['src/provisioning/providers/iam-role/delete.ts', 'DeleteRolePolicyCommand(']],
  'AWS::IAM::User': [
    ['src/provisioning/providers/iam-user-group/user-delete.ts', 'DeleteUserPolicyCommand('],
  ],
  'AWS::IAM::Group': [
    ['src/provisioning/providers/iam-user-group/group.ts', 'DeleteGroupPolicyCommand('],
  ],
};

/** Probe verdicts, pinned apart from the table so one edited back to a documentation reading fails. */
const MEASURED_VERDICTS: Readonly<Record<string, string>> = {
  'AWS::ApplicationAutoScaling::ScalingPolicy': 'deleted-by-aws',
  'AWS::CustomerProfiles::IntentDefinition': 'deleted-by-aws',
  'AWS::IAM::GroupPolicy': 'removed-by-cdkd-delete',
  'AWS::IAM::InstanceProfile': 'survives-detached',
  'AWS::IAM::ManagedPolicy': 'survives-detached',
  'AWS::IAM::Policy': 'removed-by-cdkd-delete',
  'AWS::IAM::RolePolicy': 'removed-by-cdkd-delete',
  'AWS::IAM::User': 'survives-detached',
  'AWS::IAM::UserPolicy': 'removed-by-cdkd-delete',
  'AWS::IAM::UserToGroupAddition': 'survives-detached',
  'AWS::Lambda::Alias': 'deleted-by-aws',
  'AWS::Lambda::LayerVersion': 'deleted-by-aws',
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

const MEASURED_SURVIVORS = [
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::EventSourceMapping',
  'AWS::Lambda::Url',
];

describe('child-of-recreated-parent table provenance (go-to-k/cdkd#8229)', () => {
  const entries = childEntryProvenance();

  it('reads the whole table', () => {
    expect(entries.length).toBeGreaterThanOrEqual(23);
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
