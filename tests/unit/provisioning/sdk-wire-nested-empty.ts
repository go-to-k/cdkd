/**
 * go-to-k/cdkd#7943: a NESTED member's removal must never make `update()`
 * send an empty string in its place. API Gateway refused the `''` replace a
 * dropped `AccessLogSetting` member sent ("Access Log value must not be
 * empty"), failing a deploy CloudFormation completes; an empty placeholder is
 * the reset no API documents, so a removal that needs a reset sends a real one
 * (a `remove` op, a default value) measured against CloudFormation, and one
 * CloudFormation keeps sends nothing.
 *
 * The harness's `update-remove` probe of every nested path (`probe`, in
 * `sdk-wire-harness.ts`) passes both sides' command inputs here; every
 * provider the wire cases cover is in scope, not only patch-op builders.
 * `NESTED_EMPTY_SENDS` lists each empty send its struct's measurement admits:
 * the struct's row in `sdk-wire-nested-removals.ts` cites a CloudFormation A/B
 * of removing one of its members. That is per STRUCT, not per send: only
 * EventBridge's DLQ `Arn` (#7773) and Lambda's `KMSKeyArn` (#7881) had the `''`
 * itself probed against the raw API; CloudFront documents `''` as "none"; the
 * ELBv2 attribute `Value` and Pipes `InputTemplate` rows rest on the struct's
 * #7683 row alone. A row's evidence is that row's
 * (derived in `sdk-wire-nested-empty.test.ts`), so an `UNMEASURED_NESTED`
 * struct, the shape #7943's `AccessLogSetting` had, can never list one.
 * `REQUIRED_MEMBERS_ONLY` rows: CloudFormation refuses the template that drops
 * the member, so no valid template reaches the send.
 *
 * Bounds: only the template path (the probe's `update()` takes no
 * `replayingState` / `desiredFromAwsReadback` context, so a `''` sent only on a
 * rollback replay or a `drift --revert` is out of reach); only an exact `''` (not `'null'` or `' '`); only a send on the
 * removed member's own name (an SDK rename is out of reach); only a nested
 * path `nestedRemovalStruct` admits (no list element, no tag top level); no
 * probe where either run throws; and list indices fold to `*`, so an empty
 * send the unremoved run already makes at the same `<command> <where>` hides
 * one more on another element.
 */
import { REQUIRED_MEMBERS_ONLY } from './sdk-wire-nested-removals.js';

/** A row's evidence: its struct's measured nested-removal row. */
type Evidence = `#${number}` | typeof REQUIRED_MEMBERS_ONLY;

/** Resource type -> `<probe label> <command> <where>` -> its struct's measurement. */
export const NESTED_EMPTY_SENDS: Readonly<Record<string, Readonly<Record<string, Evidence>>>> = {
  'AWS::CloudFront::Distribution': {
    // UpdateDistribution takes the whole config; '' is the documented "none".
    'DistributionConfig.DefaultRootObject UpdateDistributionCommand DistributionConfig.DefaultRootObject':
      '#7683',
    'DistributionConfig.WebACLId UpdateDistributionCommand DistributionConfig.WebACLId': '#7683',
  },
  'AWS::DynamoDB::Table': {
    'StreamSpecification.Tags.0.Value TagResourceCommand Tags.*.Value': REQUIRED_MEMBERS_ONLY,
    'StreamSpecification.Tags.1.Value TagResourceCommand Tags.*.Value': REQUIRED_MEMBERS_ONLY,
  },
  'AWS::ElasticLoadBalancingV2::Listener': {
    'ListenerAttributes.0.Value ModifyListenerAttributesCommand Attributes.*.Value': '#7683',
    'ListenerAttributes.1.Value ModifyListenerAttributesCommand Attributes.*.Value': '#7683',
  },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': {
    'LoadBalancerAttributes.0.Value ModifyLoadBalancerAttributesCommand Attributes.*.Value': '#7683',
    'LoadBalancerAttributes.1.Value ModifyLoadBalancerAttributesCommand Attributes.*.Value': '#7683',
  },
  'AWS::ElasticLoadBalancingV2::TargetGroup': {
    'TargetGroupAttributes.0.Value ModifyTargetGroupAttributesCommand Attributes.*.Value': '#7683',
    'TargetGroupAttributes.1.Value ModifyTargetGroupAttributesCommand Attributes.*.Value': '#7683',
  },
  'AWS::Events::EventBus': {
    // #7773: `{ Arn: '' }` clears the DLQ, as CloudFormation does.
    'DeadLetterConfig.Arn UpdateEventBusCommand DeadLetterConfig.Arn': '#7773',
  },
  'AWS::Lambda::EventInvokeConfig': {
    'DestinationConfig.OnFailure.Destination UpdateFunctionEventInvokeConfigCommand DestinationConfig.OnFailure.Destination':
      REQUIRED_MEMBERS_ONLY,
    'DestinationConfig.OnSuccess.Destination UpdateFunctionEventInvokeConfigCommand DestinationConfig.OnSuccess.Destination':
      REQUIRED_MEMBERS_ONLY,
  },
  'AWS::Lambda::EventSourceMapping': {
    'DestinationConfig.OnFailure.Destination UpdateEventSourceMappingCommand DestinationConfig.OnFailure.Destination':
      '#7683',
  },
  'AWS::Lambda::Function': {
    // #7881 (PR #7886): a raw probe showed `KMSKeyArn: ''` clears the key, as
    // CloudFormation does.
    'DurableConfig.KMSKeyArn UpdateFunctionConfigurationCommand DurableConfig.KMSKeyArn': '#7881',
  },
  'AWS::Pipes::Pipe': {
    'EnrichmentParameters.InputTemplate UpdatePipeCommand EnrichmentParameters.InputTemplate':
      '#7683',
    'TargetParameters.InputTemplate UpdatePipeCommand TargetParameters.InputTemplate': '#7683',
  },
  'AWS::S3::Bucket': {
    // `Filter: {Prefix: ''}` is S3's every-key scope, the V2 form of a rule
    // with no scope; S3 holds it and reads it back (#1755).
    'LifecycleConfiguration.Rules.0.Prefix PutBucketLifecycleConfigurationCommand LifecycleConfiguration.Rules.*.Filter.Prefix':
      '#7683',
  },
};

/** This file, as a failure message names it. */
export const NESTED_EMPTY_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-nested-empty.ts';

/** Whether `value` is a JSON Patch operation (`{op, path, value?}`). */
function isPatchOp(value: unknown): value is { op: string; path: string; value?: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v['op'] === 'string' && typeof v['path'] === 'string';
}

/**
 * Every empty string one recorded run's command inputs (`[command, input]`
 * JSON lines) carry, each as `<command> <where>`: a JSON Patch operation's
 * `op path`, otherwise the member path (list indices as `*`).
 */
export function emptySends(inputs: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (command: string, value: unknown, at: string): void => {
    if (value === '') {
      out.push(`${command} ${at}`);
      return;
    }
    if (isPatchOp(value)) {
      if (value.value === '') out.push(`${command} ${value.op} ${value.path}`);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(command, item, `${at}.*`);
      return;
    }
    for (const [key, member] of Object.entries(value)) {
      walk(command, member, at === '' ? key : `${at}.${key}`);
    }
  };
  for (const line of inputs) {
    const [command, input] = JSON.parse(line) as [string, unknown];
    walk(command, input, '');
  }
  return out;
}

/** A send's last location segment, lowercased (`replace /a/bC` -> `bc`). */
function sendLeaf(send: string): string {
  return (send.split(/[ ./]/).pop() ?? '').toLowerCase();
}

/**
 * The empty sends `removed` (update with `member` removed) carries beyond
 * `kept` (the same desired side with nothing removed), as a multiset, that
 * land on the removed member's own name (case-insensitive: `Format` and
 * `/accessLogSettings/format` alike). An empty value of ANOTHER member is a
 * default the call builds whole (S3's lifecycle `Filter.Prefix: ''`, which
 * matches every key), sent because the removal changed the call, not a
 * placeholder for what the template dropped. A member the SDK spells under
 * another name is out of reach here (`sdk-wire-member-renames.ts`).
 */
export function emptySendsOfRemoval(
  member: string,
  removed: readonly string[],
  kept: readonly string[]
): string[] {
  const left = new Map<string, number>();
  for (const s of emptySends(kept)) left.set(s, (left.get(s) ?? 0) + 1);
  const extra: string[] = [];
  for (const s of emptySends(removed)) {
    const n = left.get(s) ?? 0;
    if (n > 0) left.set(s, n - 1);
    else if (sendLeaf(s) === member.toLowerCase()) extra.push(s);
  }
  return extra;
}

/** The failure for empty sends of `resourceType` no row of the ledger lists. */
export function unrecordedNestedEmptyMessage(resourceType: string, sends: readonly string[]): string {
  return (
    `${resourceType}: removing a nested member makes update() send an empty string ` +
    `(${sends.join('; ')}). An API refuses or misreads an empty placeholder (go-to-k/cdkd#7943: ` +
    '"Access Log value must not be empty"): keep the member where CloudFormation keeps it, or ' +
    `send a real, measured reset; a send measured right goes in ${NESTED_EMPTY_LEDGER_FILE}.`
  );
}
