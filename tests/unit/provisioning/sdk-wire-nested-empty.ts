/**
 * A removal must not send `''` as a placeholder (AWS may refuse it); list one only if that member's
 * nested-removal row is measured, or CloudFormation requires the member.
 */
/** CloudFormation refuses the template without the member (`isCfnRequiredMember`). */
export const CFN_REQUIRED = 'cfn-required';

type Evidence = `#${number}` | typeof CFN_REQUIRED;

export const NESTED_EMPTY_SENDS: Readonly<Record<string, Readonly<Record<string, Evidence>>>> = {
  'AWS::CloudFront::Distribution': {
    // UpdateDistribution takes the whole config; '' is the documented "none".
    'DistributionConfig.DefaultRootObject UpdateDistributionCommand DistributionConfig.DefaultRootObject':
      '#7683',
    // CloudFormation keeps a removed policy attached, and its later delete fails; cdkd detaches it.
    'DistributionConfig.ContinuousDeploymentPolicyId UpdateDistributionCommand DistributionConfig.ContinuousDeploymentPolicyId':
      '#9760',
    'DistributionConfig.WebACLId UpdateDistributionCommand DistributionConfig.WebACLId': '#9760',
  },
  'AWS::DynamoDB::Table': {
    'StreamSpecification.Tags.0.Value TagResourceCommand Tags.*.Value': CFN_REQUIRED,
    'StreamSpecification.Tags.1.Value TagResourceCommand Tags.*.Value': CFN_REQUIRED,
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
    // `{ Arn: '' }` clears the DLQ, as CloudFormation does.
    'DeadLetterConfig.Arn UpdateEventBusCommand DeadLetterConfig.Arn': '#7773',
  },
  'AWS::Lambda::EventInvokeConfig': {
    'DestinationConfig.OnFailure.Destination UpdateFunctionEventInvokeConfigCommand DestinationConfig.OnFailure.Destination':
      CFN_REQUIRED,
    'DestinationConfig.OnSuccess.Destination UpdateFunctionEventInvokeConfigCommand DestinationConfig.OnSuccess.Destination':
      CFN_REQUIRED,
  },
  'AWS::Lambda::EventSourceMapping': {
    'DestinationConfig.OnFailure.Destination UpdateEventSourceMappingCommand DestinationConfig.OnFailure.Destination':
      '#7683',
  },
  'AWS::Lambda::Function': {
    // `KMSKeyArn: ''` clears the key, as CloudFormation does.
    'DurableConfig.KMSKeyArn UpdateFunctionConfigurationCommand DurableConfig.KMSKeyArn': '#9760',
  },
  'AWS::Pipes::Pipe': {
    'EnrichmentParameters.InputTemplate UpdatePipeCommand EnrichmentParameters.InputTemplate':
      '#9760',
    'TargetParameters.InputTemplate UpdatePipeCommand TargetParameters.InputTemplate': '#9760',
  },
  'AWS::S3::Bucket': {
    'ReplicationConfiguration.Rules.0.Prefix PutBucketReplicationCommand ReplicationConfiguration.Rules.*.Prefix':
      '#9937',
    // `Filter: {Prefix: ''}` is S3's every-key scope; S3 holds it and reads it back.
    'LifecycleConfiguration.Rules.0.Prefix PutBucketLifecycleConfigurationCommand LifecycleConfiguration.Rules.*.Filter.Prefix':
      '#9760',
  },
};

export const NESTED_EMPTY_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-nested-empty.ts';

function isPatchOp(value: unknown): value is { op: string; path: string; value?: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v['op'] === 'string' && typeof v['path'] === 'string';
}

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

function sendLeaf(send: string): string {
  return (send.split(/[ ./]/).pop() ?? '').toLowerCase();
}

/**
 * Only the removed member's own name counts: other empties are defaults the call builds (S3
 * lifecycle `Filter.Prefix: ''`).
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

export function unrecordedNestedEmptyMessage(resourceType: string, sends: readonly string[]): string {
  return (
    `${resourceType}: removing a nested member makes update() send an empty string ` +
    `(${sends.join('; ')}). An API refuses or misreads an empty placeholder (go-to-k/cdkd#7943: ` +
    '"Access Log value must not be empty"): keep the member where CloudFormation keeps it, or ' +
    `send a real, measured reset; a send measured right goes in ${NESTED_EMPTY_LEDGER_FILE}.`
  );
}
