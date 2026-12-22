export const REFUSE_CREATE_EXEMPT: Readonly<Record<string, string>> = {
  'AWS::CloudWatch::Alarm anomaly band create:Metrics.0.MetricStat.Metric':
    'a TypeError reading MetricStat.Metric, not a refusal: Metric is required by the CloudFormation schema inside MetricStat, so no template that validates omits it',
  'AWS::CloudWatch::Alarm anomaly band replay:create:Metrics.0.MetricStat.Metric':
    'the same TypeError on the state-replay pass: a record that validated carried MetricStat.Metric',
  'AWS::Scheduler::Schedule every declared property create:Target':
    'a TypeError reading Target.EcsParameters, not a refusal: Target is required by the CloudFormation schema, so no template that validates omits it',
  'AWS::Scheduler::Schedule every declared property replay:create:Target':
    'the same TypeError on the state-replay pass: a record that validated carried Target',
};

/**
 * A provider that refuses before its first call should implement `refuseCreate`, not be listed
 * here.
 */
export const REFUSE_CREATE_UNWIRED: Readonly<Record<string, string>> = {
};

export const REFUSE_CREATE_EXEMPT_FILE = 'tests/unit/provisioning/sdk-wire-refuse-create-exempt.ts';

export function refuseCreateExemptFor(
  resourceType: string,
  bagName: string
): Record<string, string> {
  const prefix = `${resourceType} ${bagName} `;
  return Object.fromEntries(
    Object.entries(REFUSE_CREATE_EXEMPT)
      .map(([key, why]) => [key.startsWith(prefix) ? key.slice(prefix.length) : '', why] as const)
      // One bag name can prefix another (`table-level` / `table-level provisioned`), so the rest
      // must start with a probe kind.
      .filter(([label]) => /^(create|replay:)/.test(label))
  );
}
