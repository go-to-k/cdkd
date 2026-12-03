/**
 * go-to-k/cdkd#7627: the create probes of `sdk-wire-harness.ts` whose
 * `refuseCreate` may disagree with `create()` (`refuseCreateMismatch`), as
 * `<resource type> <bag name> <probe label>` -> why. Exact: a key the probe no
 * longer reports fails, so a fixed entry must leave the list.
 */
/**
 * `AWS::DynamoDB::GlobalTable` probes whose refusal `create()` makes only
 * after `await client.config.region()`: the cross-region create's
 * ResourcePolicy refusal, which compares a replica's region with the client's. A synchronous `refuseCreate` cannot read the region, so these
 * still refuse after the delete until the async pre-flight hook of
 * go-to-k/cdkd#7632 lands. `<bag> <probe label>`.
 */
const GLOBAL_TABLE_AFTER_REGION_READ = ['single-region create-vary:Replicas.0.Region'];

export const REFUSE_CREATE_EXEMPT: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    GLOBAL_TABLE_AFTER_REGION_READ.map((key) => [
      `AWS::DynamoDB::GlobalTable ${key}`,
      'refused after the region read, which a synchronous refuseCreate cannot make (go-to-k/cdkd#7632)',
    ])
  ),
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
 * Types whose `create()` refuses a template before its first AWS call while
 * the provider does not implement `refuseCreate` -> why. Empty since
 * go-to-k/cdkd#7627 wired every cased provider: a provider that starts
 * refusing before its first call implements `refuseCreate`, it is not listed
 * here. A listed type that implements it, or no longer refuses anything
 * before its first call, fails.
 */
export const REFUSE_CREATE_UNWIRED: Readonly<Record<string, string>> = {
};

export const REFUSE_CREATE_EXEMPT_FILE = 'tests/unit/provisioning/sdk-wire-refuse-create-exempt.ts';

/** The exemptions of one bag, by probe label. */
export function refuseCreateExemptFor(
  resourceType: string,
  bagName: string
): Record<string, string> {
  const prefix = `${resourceType} ${bagName} `;
  return Object.fromEntries(
    Object.entries(REFUSE_CREATE_EXEMPT)
      .map(([key, why]) => [key.startsWith(prefix) ? key.slice(prefix.length) : '', why] as const)
      // A probe label opens with its kind: a bag name ending where another
      // starts (`table-level` / `table-level provisioned`) is not this bag.
      .filter(([label]) => /^(create|replay:)/.test(label))
  );
}
