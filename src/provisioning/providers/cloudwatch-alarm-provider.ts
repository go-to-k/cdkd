import {
  CloudWatchClient,
  PutMetricAlarmCommand,
  DeleteAlarmsCommand,
  DescribeAlarmsCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type Statistic,
  type ComparisonOperator,
  type StandardUnit,
  type PutMetricAlarmCommandInput,
} from '@aws-sdk/client-cloudwatch';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { generatedNameFor } from '../resource-name.js';
import { chunks, withApiLimit } from '../name-lookup.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { readAlarmAbsence } from './cloudwatch-alarm/absence.js';
import { alarmReadbackKeys } from './cloudwatch-alarm/readback-keys.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  type CfnTagEntry,
} from '../tag-list.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceNotFound,
  ResourceImportResult,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  isThrottlingError,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deadlineSleep, deadlineRetrySleep } from '../../deployment/resource-deadline.js';

/**
 * A throttled alarm write (go-to-k/cdkd#4774, #4781): the SDK error by name or
 * status, or by CloudWatch's `Rate exceeded` text, which the destroy's own
 * classifier also reads. Only the SDK's own error is read here, never cdkd's
 * prose; an AWS message quoting an alarm whose NAME holds that text costs at
 * most the bounded retry budget before it fails as it would have.
 */
/**
 * go-to-k/cdkd#5524: `{ SlidingWindow: {} }` exactly -- the evaluation window
 * an alarm uses when none is set. A sliding window has no options, so any
 * other member (or a non-empty `SlidingWindow`) is not the default.
 */
function isDefaultEvaluationWindow(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'SlidingWindow') return false;
  const sliding = (value as Record<string, unknown>)['SlidingWindow'];
  return (
    sliding !== null &&
    typeof sliding === 'object' &&
    !Array.isArray(sliding) &&
    Object.keys(sliding).length === 0
  );
}

/**
 * go-to-k/cdkd#5524: every PutMetricAlarm member AWS refuses beside
 * `EvaluationCriteria` (the PromQL form), per `PutMetricAlarmInput`'s
 * documentation in @aws-sdk/client-cloudwatch 3.1156.0, plus
 * `EvaluationWindow`, which that documentation excludes for PromQL alarms.
 */
const PROMQL_EXCLUDED_MEMBERS: readonly string[] = [
  'Namespace',
  'MetricName',
  'Dimensions',
  'Period',
  'Unit',
  'Statistic',
  'ExtendedStatistic',
  'Metrics',
  'Threshold',
  'ComparisonOperator',
  'ThresholdMetricId',
  'EvaluationPeriods',
  'DatapointsToAlarm',
  'EvaluationWindow',
];

function isAlarmWriteThrottle(error: unknown): boolean {
  return (
    isThrottlingError(error) || (error instanceof Error && error.message.includes('Rate exceeded'))
  );
}

/**
 * AWS CloudWatch Alarm Provider
 *
 * Implements resource provisioning for AWS::CloudWatch::Alarm using the CloudWatch SDK.
 * This is required because CloudWatch Alarm is not supported by Cloud Control API.
 */
export class CloudWatchAlarmProvider implements ResourceProvider {
  private cloudWatchClient: CloudWatchClient;
  private logger = getLogger().child('CloudWatchAlarmProvider');

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}), so a create-first
   * replacement still recognises the collision. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain). A delete catch tests not-found
   * before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
   */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CloudWatch::Alarm',
      new Set([
        'AlarmName',
        'ComparisonOperator',
        'EvaluationPeriods',
        'Threshold',
        'ActionsEnabled',
        'AlarmActions',
        'AlarmDescription',
        'DatapointsToAlarm',
        'InsufficientDataActions',
        'OKActions',
        'TreatMissingData',
        'Unit',
        'Metrics',
        'MetricName',
        'Namespace',
        'Period',
        'Statistic',
        'Dimensions',
        'Tags',
        'ExtendedStatistic',
        'EvaluateLowSampleCountPercentile',
        'ThresholdMetricId',
        // go-to-k/cdkd#2762: PutMetricAlarm members with the CFn spelling.
        'ActionConfiguration',
        'WarmUpConfiguration',
        // go-to-k/cdkd#5524: the last three, also with the CFn spelling.
        'EvaluationWindow',
        'EvaluationCriteria',
        'EvaluationInterval',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.cloudWatchClient = awsClients.cloudWatch;
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): CfnTagEntry[] {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Every check `create()` makes on the bag before any AWS call; makes no call. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): CfnTagEntry[] {
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
    return refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  }

  /**
   * Create a CloudWatch alarm
   */
  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating CloudWatch alarm ${logicalId}`);
    const desiredTags = this.createPreflight(logicalId, resourceType, properties, context);

    const alarmName =
      (properties['AlarmName'] as string | undefined) ||
      (this.generatedCreateName(resourceType, logicalId, properties) as string);

    try {
      // PutMetricAlarm carries a `Tags` param for tags-on-create. On UPDATE
      // tags are managed separately via TagResource / UntagResource (the
      // PutMetricAlarm `Tags` param is replace-only and does not remove
      // tags), so only the create path sends Tags through PutMetricAlarm.
      const createParams = this.buildAlarmParams(alarmName, properties);
      if (desiredTags.length > 0) {
        createParams.Tags = desiredTags.map(({ Key, Value }) => ({ Key, Value }));
      }

      await this.sendWithThrottleRetry('PutMetricAlarm', logicalId, () =>
        this.cloudWatchClient.send(new PutMetricAlarmCommand(createParams))
      );

      this.logger.debug(`Successfully created CloudWatch alarm ${logicalId}: ${alarmName}`);

      // Fetch the actual ARN from AWS (includes correct region and account)
      const alarmArn = await this.getAlarmArn(alarmName);

      return {
        physicalId: alarmName,
        attributes: {
          Arn: alarmArn,
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create CloudWatch alarm ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
  }

  /**
   * Update a CloudWatch alarm
   *
   * PutMetricAlarm is idempotent - calling it with the same alarm name updates the alarm.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating CloudWatch alarm ${logicalId}: ${physicalId}`);
    // go-to-k/cdkd#2613: the physical id is a NAME, so a client in another
    // region than the state record would act on a same-named resource cdkd
    // does not manage. Refuse before any call; the client's region is
    // resolved only when there is one to compare with.
    assertRegionMatch(
      context?.expectedRegion ? await this.cloudWatchClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      await this.sendWithThrottleRetry('PutMetricAlarm', logicalId, () =>
        this.cloudWatchClient.send(
          new PutMetricAlarmCommand(this.buildAlarmParams(physicalId, properties))
        )
      );

      this.logger.debug(`Successfully updated CloudWatch alarm ${logicalId}`);

      // Fetch the actual ARN from AWS (includes correct region and account)
      const alarmArn = await this.getAlarmArn(physicalId);

      // Apply tag diff. CloudWatch's TagResource takes [{Key, Value}] arrays
      // keyed by ResourceARN.
      await this.applyTagDiff(
        alarmArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );

      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          Arn: alarmArn,
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update CloudWatch alarm ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /**
   * The throttle backoff ceilings of {@link sendWithThrottleRetry}, one per
   * retry (go-to-k/cdkd#4774, #4781). Each wait is drawn from
   * `[ceiling/2, ceiling)`, so the retries hold back at least ~45s and at most
   * ~91s in total — longer than the destroy's whole per-resource retry
   * (5s + 10s + 20s), which a stack of a few hundred alarms exhausts against
   * CloudWatch's request quota. Tests shorten them.
   */
  throttleDelaysMs: readonly number[] = [
    1_000, 2_000, 4_000, 8_000, 16_000, 20_000, 20_000, 20_000,
  ];

  /** The jitter source for {@link throttleDelaysMs}, in `[0, 1)`; tests pin it. */
  throttleJitter: () => number = () => Math.random();

  /** The one wait {@link sendWithThrottleRetry} makes; tests replace it. */
  throttleSleep: (ms: number) => Promise<void> = (ms) => deadlineSleep(ms);

  /**
   * Send one alarm write (`PutMetricAlarm` / `DeleteAlarms`), retrying a
   * throttle with jittered backoff ({@link throttleDelaysMs}).
   *
   * Each alarm is written by its own call and a deploy or destroy runs them in
   * parallel, so a stack with many alarms meets CloudWatch's `Throttling`
   * (`Rate exceeded`). Retrying here, with jitter, comes before the engine's
   * retry, whose schedule re-sends every throttled alarm at the same moments.
   * Both calls are safe to resend: `PutMetricAlarm` overwrites the alarm of
   * that name, and `DeleteAlarms` of a gone alarm reads as already deleted.
   * Any other failure, and a throttle past the budget, is thrown unchanged.
   */
  private async sendWithThrottleRetry(
    label: 'PutMetricAlarm' | 'DeleteAlarms',
    logicalId: string,
    send: () => Promise<unknown>
  ): Promise<void> {
    for (let retry = 0; ; retry++) {
      try {
        await send();
        return;
      } catch (error) {
        const ceiling = this.throttleDelaysMs[retry];
        if (ceiling === undefined || !isAlarmWriteThrottle(error)) throw error;
        const delay = Math.round(ceiling / 2 + (this.throttleJitter() * ceiling) / 2);
        this.logger.debug(
          safeMsg`${label} for ${logicalId} was throttled; retrying in ${delay}ms (retry ${retry + 1}/${this.throttleDelaysMs.length})`
        );
        await deadlineRetrySleep(delay, error, (ms) => this.throttleSleep(ms));
      }
    }
  }

  /**
   * Delete a CloudWatch alarm
   *
   * A throttled `DeleteAlarms` is retried by {@link sendWithThrottleRetry}
   * (go-to-k/cdkd#4774).
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting CloudWatch alarm ${logicalId}: ${physicalId}`);

    try {
      await this.sendWithThrottleRetry('DeleteAlarms', logicalId, () =>
        this.cloudWatchClient.send(
          new DeleteAlarmsCommand({
            AlarmNames: [physicalId],
          })
        )
      );

      this.logger.debug(`Successfully deleted CloudWatch alarm ${logicalId}`);
    } catch (error) {
      if (error instanceof Error && error.name === 'ResourceNotFound') {
        const clientRegion = await this.cloudWatchClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Alarm ${physicalId} does not exist, skipping deletion`);
        return;
      }

      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete CloudWatch alarm ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /** go-to-k/cdkd#7977: whether the alarm named `physicalId` is gone (`./cloudwatch-alarm/absence.ts`). */
  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readAlarmAbsence(this.cloudWatchClient, physicalId, resourceType, context);
  }

  /**
   * Get the actual alarm ARN from AWS via DescribeAlarms.
   * Falls back to constructing an ARN from client config if the describe call fails.
   */
  private async getAlarmArn(alarmName: string): Promise<string> {
    try {
      const response = await this.cloudWatchClient.send(
        // Omitted, `AlarmTypes` means metric alarms only, which made the
        // composite read below unreachable (go-to-k/cdkd#4180).
        new DescribeAlarmsCommand({
          AlarmNames: [alarmName],
          AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
        })
      );
      const arn = response.MetricAlarms?.[0]?.AlarmArn;
      if (arn) {
        return arn;
      }
      // Also check CompositeAlarms
      const compositeArn = response.CompositeAlarms?.[0]?.AlarmArn;
      if (compositeArn) {
        return compositeArn;
      }
    } catch (error) {
      this.logger.debug(
        `Failed to describe alarm ${alarmName}, constructing ARN from config: ${describeAwsFailure(error).detail}`
      );
    }
    // Fallback: construct ARN from client config. The PARTITION is derived
    // from the region through the same closed mapping `${AWS::Partition}`
    // uses (issue #1815) — a hardcoded `arn:aws:` is structurally valid but
    // simply WRONG in `aws-cn` / `aws-us-gov`, and nothing downstream rejects
    // it because it is recorded into state and served as the `Arn` attribute.
    try {
      const region =
        (await this.cloudWatchClient.config.region()) || ambientRegion() || 'us-east-1';
      const { partition } = derivePartitionAndUrlSuffix(region);
      return `arn:${partition}:cloudwatch:${region}:*:alarm:${alarmName}`;
    } catch {
      // `config.region()` THREW, so there is no region in hand for the region
      // segment — hence the `*` wildcard, which predates this change.
      //
      // NOTE this arm is very nearly DEAD in production, and the `AWS_REGION`
      // read below is correspondingly near-inert. A real SDK region provider
      // resolves FROM `AWS_REGION` (among other sources), so "region() throws
      // while AWS_REGION is set" is a combination the runtime does not
      // normally produce: in practice reaching this arm means no region could
      // be resolved from anywhere, and the derived partition is the
      // commercial `aws`. It is written this way so the arm cannot silently
      // claim commercial in some future configuration where the two sources
      // ARE decoupled, and the unit test pins the stated behavior — but do
      // not read the test as evidence of a live non-commercial path here.
      const { partition } = derivePartitionAndUrlSuffix(ambientRegion() ?? '');
      return `arn:${partition}:cloudwatch:*:*:alarm:${alarmName}`;
    }
  }

  /**
   * Apply a diff between old and new CFn-shape Tags arrays via CloudWatch's
   * `TagResource` / `UntagResource` APIs (keyed by `ResourceARN`).
   */
  private async applyTagDiff(
    resourceArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    // go-to-k/cdkd#3994: both sides are read through `planTagDiff`; an
    // unreadable record untags nothing.
    const plan = planTagDiff(oldTagsRaw, newTagsRaw);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
    const tagsToRemove = plan.remove;

    if (tagsToRemove.length > 0) {
      await this.cloudWatchClient.send(
        new UntagResourceCommand({ ResourceARN: resourceArn, TagKeys: tagsToRemove })
      );
      this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from alarm ${resourceArn}`);
    }
    if (tagsToAdd.length > 0) {
      await this.cloudWatchClient.send(
        new TagResourceCommand({ ResourceARN: resourceArn, Tags: tagsToAdd })
      );
      this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on alarm ${resourceArn}`);
    }
  }

  /**
   * Build PutMetricAlarm parameters from CDK properties
   */
  private buildAlarmParams(
    alarmName: string,
    properties: Record<string, unknown>
  ): PutMetricAlarmCommandInput {
    // `readCurrentState` always-emits placeholder values for every
    // user-controllable top-level key so the drift comparator can detect
    // a console-side ADD on a key the alarm wasn't templated with. That
    // makes `cdkd drift --revert` round-trip those placeholders back
    // through this method (Class 1 / Class 2 in
    // docs/provider-rules.md#readcurrentstate-for-drift-detection):
    //
    //   - Class 1 (type-discriminator): `Metrics: []` is the metric-math
    //     discriminator. An empty array IS truthy in JS, so a naive
    //     `if (properties['Metrics'])` would route a metric-style alarm
    //     into the metric-math branch and ship `Metrics: []` to AWS —
    //     which rejects (mixed-form / "Insufficient metrics"). The
    //     correct gate is "non-empty array".
    //
    //   - Class 2 (structurally-incomplete-when-empty): `MetricName: ''`,
    //     `Namespace: ''`, `Statistic: ''`, `Unit: ''`,
    //     `TreatMissingData: ''` are the always-emit string placeholders.
    //     Shipping them verbatim to `PutMetricAlarm` rejects ("MetricName
    //     must be at least 1 character", invalid Statistic / Unit enum).
    //     `AlarmDescription: ''` is also coerced for consistency: AWS
    //     accepts an empty `AlarmDescription` but the placeholder reaching
    //     AWS would silently CLEAR an existing description on a no-drift
    //     round-trip — silent fail mode. Translate '' → undefined so the
    //     field is omitted from the AWS call.
    const emptyToUndefined = (v: unknown): string | undefined =>
      typeof v === 'string' && v === '' ? undefined : (v as string | undefined);

    const params: Record<string, unknown> = {
      AlarmName: alarmName,
      ComparisonOperator: properties['ComparisonOperator'] as ComparisonOperator | undefined,
      EvaluationPeriods: properties['EvaluationPeriods'] as number,
      Threshold: properties['Threshold'] as number | undefined,
      ActionsEnabled: properties['ActionsEnabled'] as boolean | undefined,
      AlarmActions: properties['AlarmActions'] as string[] | undefined,
      AlarmDescription: emptyToUndefined(properties['AlarmDescription']),
      DatapointsToAlarm: properties['DatapointsToAlarm'] as number | undefined,
      InsufficientDataActions: properties['InsufficientDataActions'] as string[] | undefined,
      OKActions: properties['OKActions'] as string[] | undefined,
      TreatMissingData: emptyToUndefined(properties['TreatMissingData']),
      Unit: emptyToUndefined(properties['Unit']) as StandardUnit | undefined,
      // Direct PutMetricAlarm passthrough fields. ExtendedStatistic is the
      // single-metric extended statistic (e.g. 'p99'), mutually exclusive
      // with Statistic (no extra validation — CDK does none either).
      // ThresholdMetricId references a metric-math expression for an
      // anomaly-detection band. EvaluateLowSampleCountPercentile is the
      // 'evaluate' / 'ignore' low-sample-count mode. The two string fields
      // are coerced '' -> undefined so a readCurrentState placeholder never
      // ships a rejectable empty value back through the update round-trip.
      ExtendedStatistic: emptyToUndefined(properties['ExtendedStatistic']),
      EvaluateLowSampleCountPercentile: emptyToUndefined(
        properties['EvaluateLowSampleCountPercentile']
      ),
      ThresholdMetricId: emptyToUndefined(properties['ThresholdMetricId']),
      // go-to-k/cdkd#2762: the CFn spelling of both is the SDK member's, down
      // to every nested key, so the declared value is forwarded as is.
      // PutMetricAlarm replaces the whole alarm configuration, so a member
      // left out (a removal) stores the alarm without it: no warm-up, no tag
      // propagation.
      ActionConfiguration: properties['ActionConfiguration'],
      WarmUpConfiguration: properties['WarmUpConfiguration'],
      // go-to-k/cdkd#5524: the same holds for these three. EvaluationWindow is
      // a union (`SlidingWindow: {}` or `WallClockWindow: { Timezone }`) and
      // EvaluationCriteria one (`PromQLCriteria: { Query, PendingPeriod,
      // RecoveryPeriod }`), both spelled as the SDK spells them. A removal
      // stores the alarm on AWS's default: a sliding window, or the metric
      // form.
      EvaluationWindow: properties['EvaluationWindow'],
      EvaluationCriteria: properties['EvaluationCriteria'],
      EvaluationInterval: properties['EvaluationInterval'] as number | undefined,
    };

    // Metrics array (math expressions / composite metrics).
    // Truthy-gate fix: `[]` is truthy in JS — gate on non-empty array.
    const metricsValue = properties['Metrics'];
    if (Array.isArray(metricsValue) && metricsValue.length > 0) {
      const metrics = metricsValue as Array<Record<string, unknown>>;
      params['Metrics'] = metrics.map((m) => {
        const entry: Record<string, unknown> = {
          Id: m['Id'] as string,
        };
        if (m['Expression'] !== undefined) entry['Expression'] = m['Expression'];
        if (m['Label'] !== undefined) entry['Label'] = m['Label'];
        if (m['ReturnData'] !== undefined) entry['ReturnData'] = m['ReturnData'];
        if (m['Period'] !== undefined) entry['Period'] = m['Period'];
        // A cross-account metric: CDK emits `AccountId` when the metric's
        // account differs from the stack's. Omitted, the alarm watches the
        // same-named metric in the alarm's own account (go-to-k/cdkd#3723).
        if (m['AccountId'] !== undefined) entry['AccountId'] = m['AccountId'];
        if (m['MetricStat'] !== undefined) {
          const stat = m['MetricStat'] as Record<string, unknown>;
          const metric = stat['Metric'] as Record<string, unknown>;
          entry['MetricStat'] = {
            Metric: {
              MetricName: metric['MetricName'],
              Namespace: metric['Namespace'],
              Dimensions: metric['Dimensions'],
            },
            Period: stat['Period'],
            Stat: stat['Stat'],
            Unit: stat['Unit'],
          };
        }
        return entry;
      });
    } else {
      // Simple metric alarm (MetricName / Namespace / Dimensions). Empty
      // string placeholders → undefined so they never reach AWS.
      params['MetricName'] = emptyToUndefined(properties['MetricName']);
      params['Namespace'] = emptyToUndefined(properties['Namespace']);
      params['Period'] = properties['Period'] as number | undefined;
      params['Statistic'] = emptyToUndefined(properties['Statistic']) as Statistic | undefined;
      params['Dimensions'] = properties['Dimensions'] as
        | Array<{ Name: string; Value: string }>
        | undefined;
      // go-to-k/cdkd#5524, Class 1: a PromQL alarm (EvaluationCriteria) takes
      // none of the metric members, and PutMetricAlarm refuses `Dimensions`
      // beside it even when empty. An EMPTY list adds nothing to any alarm
      // (PutMetricAlarm replaces the whole configuration either way), so it
      // is dropped there; a non-empty one is a template error and goes to AWS
      // as declared, to be refused as CloudFormation would.
      if (
        properties['EvaluationCriteria'] !== undefined &&
        Array.isArray(params['Dimensions']) &&
        (params['Dimensions'] as unknown[]).length === 0
      ) {
        delete params['Dimensions'];
      }
    }

    return params as unknown as PutMetricAlarmCommandInput;
  }

  /**
   * Adopt an existing CloudWatch alarm into cdkd state.
   *
   * Lookup order:
   *  1. `--resource` override or `Properties.AlarmName` → verify via `DescribeAlarms`.
   *  2. `DescribeAlarms` paginated, then `ListTagsForResource(AlarmArn)` per
   *     alarm to match `aws:cdk:path`.
   */
  readonly getDriftReadbackKeys = alarmReadbackKeys; // go-to-k/cdkd#8234

  /**
   * Read the AWS-current CloudWatch Alarm configuration in CFn-property shape.
   *
   * Issues `DescribeAlarms` filtered by `AlarmNames=[physicalId]` and
   * surfaces the keys cdkd's `create()` accepts (`AlarmName`,
   * `AlarmDescription`, `MetricName`, `Namespace`, `Statistic`,
   * `ComparisonOperator`, `Threshold`, `EvaluationPeriods`, `Period`,
   * `DatapointsToAlarm`, `ActionsEnabled`, `AlarmActions`,
   * `OKActions`, `InsufficientDataActions`, `TreatMissingData`, `Unit`,
   * `Dimensions`, `Metrics`), plus, when AWS reports them,
   * `ExtendedStatistic`, `EvaluateLowSampleCountPercentile`,
   * `ThresholdMetricId`, `ActionConfiguration`, `WarmUpConfiguration`,
   * `EvaluationWindow`, `EvaluationCriteria` and `EvaluationInterval`. A
   * PromQL alarm (one with `EvaluationCriteria`) gets none of the metric
   * members, placeholders included.
   *
   * `DescribeAlarms` returns the result via either `MetricAlarms` (single-
   * metric form) or `CompositeAlarms` (composite form). cdkd's provider
   * only handles the single-metric form, so we look at `MetricAlarms` only.
   *
   * Returns `RESOURCE_NOT_FOUND` when the alarm is gone (no matching `MetricAlarms`).
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const resp = await this.cloudWatchClient.send(
      new DescribeAlarmsCommand({ AlarmNames: [physicalId], AlarmTypes: ['MetricAlarm'] })
    );
    const alarm = resp.MetricAlarms?.[0];
    if (!alarm) return RESOURCE_NOT_FOUND;

    // CloudWatch alarms are fully replaced by PutMetricAlarm on update,
    // so almost every field is mutable. Always emit placeholders so a
    // console-side ADD on a property the alarm wasn't templated with at
    // deploy time surfaces as drift. The single-metric form
    // (MetricName / Namespace / Statistic / Period / Dimensions) and the
    // metric-math form (Metrics array) are mutually exclusive — both
    // sets get placeholders so a user switching from one form to the
    // other on the same alarm is detected.
    const result: Record<string, unknown> = {};
    // go-to-k/cdkd#5524, Class 1 (docs/provider-rules.md): a PromQL alarm
    // carries `EvaluationCriteria`, and PutMetricAlarm refuses every metric
    // member beside it -- Namespace, MetricName, Dimensions, Period, Unit,
    // Statistic, ExtendedStatistic, Metrics, Threshold, ComparisonOperator,
    // ThresholdMetricId, EvaluationPeriods, DatapointsToAlarm -- and
    // EvaluationWindow too. None of them is emitted for such an alarm, the
    // always-emit placeholders included: `cdkd drift --revert` sends this bag
    // to update(). A console-side ADD of one of them beside the criteria is
    // impossible; a console SWITCH of the whole alarm to the metric form is
    // not, and getDriftAbsentMeansDefaultKeys below names those members for a
    // PromQL template so the switch is reported and reverted.
    const promql = alarm.EvaluationCriteria !== undefined;
    if (alarm.AlarmName !== undefined) result['AlarmName'] = alarm.AlarmName;
    result['AlarmDescription'] = alarm.AlarmDescription ?? '';
    if (!promql) {
      result['MetricName'] = alarm.MetricName ?? '';
      result['Namespace'] = alarm.Namespace ?? '';
      result['Statistic'] = alarm.Statistic ?? '';
      if (alarm.ComparisonOperator !== undefined) {
        result['ComparisonOperator'] = alarm.ComparisonOperator;
      }
      if (alarm.Threshold !== undefined) result['Threshold'] = alarm.Threshold;
      if (alarm.EvaluationPeriods !== undefined) {
        result['EvaluationPeriods'] = alarm.EvaluationPeriods;
      }
      if (alarm.Period !== undefined) result['Period'] = alarm.Period;
      if (alarm.DatapointsToAlarm !== undefined) {
        result['DatapointsToAlarm'] = alarm.DatapointsToAlarm;
      }
    }
    result['ActionsEnabled'] = alarm.ActionsEnabled ?? true;
    result['AlarmActions'] = alarm.AlarmActions ? [...alarm.AlarmActions] : [];
    result['OKActions'] = alarm.OKActions ? [...alarm.OKActions] : [];
    result['InsufficientDataActions'] = alarm.InsufficientDataActions
      ? [...alarm.InsufficientDataActions]
      : [];
    result['TreatMissingData'] = alarm.TreatMissingData ?? '';
    if (!promql) {
      result['Unit'] = alarm.Unit ?? '';
      result['Dimensions'] = (alarm.Dimensions ?? []).map((d) => ({
        ...(d.Name !== undefined ? { Name: d.Name } : {}),
        ...(d.Value !== undefined ? { Value: d.Value } : {}),
      }));
      result['Metrics'] = (alarm.Metrics ?? []).map((m) => m as unknown as Record<string, unknown>);
    }

    // Emit-when-present (NOT always-emit) for the extended-statistic /
    // anomaly-detection / low-sample-count fields. Unlike the always-emit
    // placeholders above, these are surfaced only when AWS reports a value:
    // PutMetricAlarm echoes back exactly what create()/update() sent, so
    // emit-when-present can't drop a templated value, and emitting them
    // unconditionally would break the "AWS minimum response" key-set
    // regression test (cloudwatch-alarm-provider-readcurrentstate.test.ts).
    if (!promql && alarm.ExtendedStatistic !== undefined) {
      result['ExtendedStatistic'] = alarm.ExtendedStatistic;
    }
    if (alarm.EvaluateLowSampleCountPercentile !== undefined) {
      result['EvaluateLowSampleCountPercentile'] = alarm.EvaluateLowSampleCountPercentile;
    }
    if (!promql && alarm.ThresholdMetricId !== undefined) {
      result['ThresholdMetricId'] = alarm.ThresholdMetricId;
    }
    // go-to-k/cdkd#2762: emit-when-present, as the three above. The SDK shape
    // of both is the CFn one, so the value is carried as read.
    if (alarm.ActionConfiguration !== undefined) {
      result['ActionConfiguration'] = alarm.ActionConfiguration;
    }
    if (alarm.WarmUpConfiguration !== undefined) {
      result['WarmUpConfiguration'] = alarm.WarmUpConfiguration;
    }
    // go-to-k/cdkd#5524: emit-when-present too, in the SDK shape, which is
    // the CFn one -- except at the default. AWS may report `SlidingWindow: {}`
    // on an alarm that declares no window, or omit it on one that declares
    // it, so the default is omitted either way and the two read the same.
    // getDriftAbsentMeansDefaultKeys below keeps the key compared, the shape
    // docs/provider-rules.md gives for a readback that omits its default.
    if (
      !promql &&
      alarm.EvaluationWindow !== undefined &&
      !isDefaultEvaluationWindow(alarm.EvaluationWindow)
    ) {
      result['EvaluationWindow'] = alarm.EvaluationWindow;
    }
    if (alarm.EvaluationCriteria !== undefined) {
      result['EvaluationCriteria'] = alarm.EvaluationCriteria;
    }
    // PromQL-only: PutMetricAlarm refuses EvaluationInterval on an alarm
    // configured with MetricName or Metrics, so a value AWS might report on a
    // metric alarm must not reach `drift --revert`'s update().
    if (promql && alarm.EvaluationInterval !== undefined) {
      result['EvaluationInterval'] = alarm.EvaluationInterval;
    }

    // Tags via ListTagsForResource (uses the alarm ARN from DescribeAlarms).
    if (alarm.AlarmArn) {
      try {
        const tagsResp = await this.cloudWatchClient.send(
          new ListTagsForResourceCommand({ ResourceARN: alarm.AlarmArn })
        );
        const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
        result['Tags'] = tags;
      } catch (err) {
        // go-to-k/cdkd#6759: only a gone alarm omits the key; any other
        // failure throws, so `cdkd drift` reports the alarm not compared.
        if (!this.isNotFound(err)) throw err;
        this.logger.debug(
          `CloudWatch ListTagsForResource(${alarm.AlarmArn}) failed: ${describeAwsFailure(err).detail}`
        );
      }
    }
    return result;
  }

  /**
   * go-to-k/cdkd#5524: the readback omits the default window, so a BASELINE
   * that spells it -- the template bag, on a record with no
   * `observedProperties` -- would otherwise report `{ SlidingWindow: {} }`
   * against an absent readback as drift. That baseline member is dropped,
   * keyed on the baseline itself being exactly the default and the readback
   * carrying no window. Dropping it is safe for `drift --revert`, which sends
   * the returned baseline: PutMetricAlarm stores an absent window as the same
   * sliding window. Every other pair is returned by identity.
   */
  async canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    if (
      resourceType !== 'AWS::CloudWatch::Alarm' ||
      !isDefaultEvaluationWindow(baseline['EvaluationWindow']) ||
      aws['EvaluationWindow'] !== undefined
    ) {
      return { baseline, aws };
    }
    const trimmed = { ...baseline };
    delete trimmed['EvaluationWindow'];
    return { baseline: trimmed, aws };
  }

  /**
   * go-to-k/cdkd#5524: the readback omits the default window, so a baseline on
   * the default carries no `EvaluationWindow`, and the baseline-keys-only walk
   * would never notice a wall-clock window set in the console. Naming the key
   * keeps it compared, and `drift --revert` sends it absent, which
   * PutMetricAlarm (a full replace) stores as the default sliding window.
   * Only while the template is on the default too, and never for a PromQL
   * alarm, which takes no window at all. A metric alarm also names
   * `EvaluationCriteria` / `EvaluationInterval`, the PromQL-only pair.
   */
  getDriftAbsentMeansDefaultKeys(
    resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[] {
    if (resourceType !== 'AWS::CloudWatch::Alarm') return [];
    if (properties['EvaluationCriteria'] !== undefined) {
      // A PromQL template: a console switch to the metric form surfaces the
      // metric members on the AWS side only, and `drift --revert` builds its
      // bag on that readback, so without this it would send them beside
      // EvaluationCriteria, which PutMetricAlarm refuses. Named, each is
      // compared and sent absent, which stores the PromQL alarm the template
      // declares. A member the template itself declares is left out: that
      // template is refused by AWS anyway, and it is not on its default.
      return [...PROMQL_EXCLUDED_MEMBERS].filter((key) => properties[key] === undefined);
    }
    // A metric alarm: a console switch to PromQL would surface only as the
    // metric members' drift, and the revert would then send them beside the
    // PromQL members. Naming both keeps them compared and sends them absent,
    // which PutMetricAlarm stores as the metric alarm the template declares.
    const keys = ['EvaluationCriteria', 'EvaluationInterval'];
    const declared = properties['EvaluationWindow'];
    if (declared === undefined || isDefaultEvaluationWindow(declared))
      keys.push('EvaluationWindow');
    return keys;
  }

  /** go-to-k/cdkd#4705: the name `create()` sends when the template names none. */
  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['AlarmName']) return undefined;
    return generatedNameFor('AWS::CloudWatch::Alarm', logicalId);
  }

  /**
   * go-to-k/cdkd#4705: `DescribeAlarms` by `AlarmNames`, exact names, 100 per
   * call (its maximum), metric AND composite alarms (a composite alarm holds
   * the name too), the chunks in parallel through one run-wide limiter of 3:
   * N alarms cost ceil(N/100) calls in about one round trip, where serial
   * `AlarmNamePrefix` pages would cost ceil(M/100) round trips for M existing
   * alarms under the prefix.
   */
  async lookupNames(_resourceType: string, names: readonly string[]): Promise<Map<string, string>> {
    const wanted = new Set(names);
    const found = new Map<string, string>();
    await Promise.all(
      chunks(names, 100).map((chunk) =>
        withApiLimit('cloudwatch:DescribeAlarms', 3, async () => {
          const resp = await this.cloudWatchClient.send(
            new DescribeAlarmsCommand({
              AlarmNames: chunk,
              AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
              MaxRecords: 100,
            })
          );
          for (const alarm of [...(resp.MetricAlarms ?? []), ...(resp.CompositeAlarms ?? [])]) {
            const name = alarm.AlarmName;
            if (name !== undefined && wanted.has(name)) found.set(name, name);
          }
        })
      )
    );
    return found;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'AlarmName');
    if (explicit) {
      try {
        const resp = await this.cloudWatchClient.send(
          // Both types: omitted, `AlarmTypes` means metric alarms only, so a
          // composite alarm holding the name read as free (go-to-k/cdkd#4180).
          new DescribeAlarmsCommand({
            AlarmNames: [explicit],
            AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
          })
        );
        return resp.MetricAlarms?.[0] || resp.CompositeAlarms?.[0]
          ? { physicalId: explicit, attributes: {} }
          : null;
      } catch (err) {
        if (this.isNotFound(err)) return null;
        throw err;
      }
    }

    // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so
    // that tag never exists on a real resource and the walk could not match
    // (issue #1134). Auto-mode import resolves ids from CloudFormation's
    // DescribeStackResources or the template's physical-name property; an alarm
    // reaching here needs an explicit `--resource` override.
    return null;
  }

  private isNotFound(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const name = (err as { name?: string }).name ?? '';
    return name === 'ResourceNotFoundException' || name === 'ResourceNotFound';
  }
}
