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
import {
  deadlineSleep,
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';

/** `{ SlidingWindow: {} }` exactly is the evaluation window AWS uses when none is set. */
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

/** PutMetricAlarm members AWS refuses beside EvaluationCriteria (the PromQL form). */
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

// Detect throttling from the SDK's own error only, never from cdkd's prose.
function isAlarmWriteThrottle(error: unknown): boolean {
  return (
    isThrottlingError(error) || (error instanceof Error && error.message.includes('Rate exceeded'))
  );
}

export class CloudWatchAlarmProvider implements ResourceProvider {
  private cloudWatchClient: CloudWatchClient;
  private logger = getLogger().child('CloudWatchAlarmProvider');

  /**
   * Keeps AWS text (may name the caller's ARN) out of messages. `build` runs twice: keep it
   * side-effect-free, with `error` as `cause`.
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
        'ActionConfiguration',
        'WarmUpConfiguration',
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

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): CfnTagEntry[] {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Must make no AWS call: it also runs before a replacement's delete. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): CfnTagEntry[] {
    return refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  }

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
      // Send Tags through PutMetricAlarm on create only: on update it does not remove tags.
      const createParams = this.buildAlarmParams(alarmName, properties);
      if (desiredTags.length > 0) {
        createParams.Tags = desiredTags.map(({ Key, Value }) => ({ Key, Value }));
      }

      await this.sendWithThrottleRetry('PutMetricAlarm', logicalId, () =>
        this.cloudWatchClient.send(new PutMetricAlarmCommand(createParams))
      );

      this.logger.debug(`Successfully created CloudWatch alarm ${logicalId}: ${alarmName}`);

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

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating CloudWatch alarm ${logicalId}: ${physicalId}`);
    // The physical id is a name: a wrong-region client would act on a same-named alarm cdkd does
    // not manage.
    assertRegionMatch(
      context?.expectedRegion ? await this.cloudWatchClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      await this.sendWithThrottleRetry('PutMetricAlarm', logicalId, () =>
        this.cloudWatchClient.send(
          new PutMetricAlarmCommand(this.buildAlarmParams(physicalId, properties))
        )
      );

      this.logger.debug(`Successfully updated CloudWatch alarm ${logicalId}`);

      const alarmArn = await this.getAlarmArn(physicalId);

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

  throttleDelaysMs: readonly number[] = [
    1_000, 2_000, 4_000, 8_000, 16_000, 20_000, 20_000, 20_000,
  ];

  throttleJitter: () => number = () => Math.random();

  throttleSleep: (ms: number) => Promise<void> = (ms) => deadlineSleep(ms);

  /** Only for writes safe to resend: PutMetricAlarm overwrites, and a gone alarm reads as deleted. */
  private async sendWithThrottleRetry(
    label: 'PutMetricAlarm' | 'DeleteAlarms',
    logicalId: string,
    send: () => Promise<unknown>
  ): Promise<void> {
    let lastRefusal: unknown;
    for (let retry = 0; ; retry++) {
      throwIfDeadlineExpired(lastRefusal);
      try {
        await send();
        return;
      } catch (error) {
        const ceiling = this.throttleDelaysMs[retry];
        if (ceiling === undefined || !isAlarmWriteThrottle(error)) throw error;
        lastRefusal = error;
        const delay = Math.round(ceiling / 2 + (this.throttleJitter() * ceiling) / 2);
        this.logger.debug(
          safeMsg`${label} for ${logicalId} was throttled; retrying in ${delay}ms (retry ${retry + 1}/${this.throttleDelaysMs.length})`
        );
        await deadlineRetrySleep(delay, error, (ms) => this.throttleSleep(ms));
      }
    }
  }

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
      // Only the typed not-found above means gone; another NotFound class must not read as
      // "already deleted".
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readAlarmAbsence(this.cloudWatchClient, physicalId, resourceType, context);
  }

  private async getAlarmArn(alarmName: string): Promise<string> {
    try {
      const response = await this.cloudWatchClient.send(
        // Omitted, `AlarmTypes` means metric alarms only.
        new DescribeAlarmsCommand({
          AlarmNames: [alarmName],
          AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
        })
      );
      const arn = response.MetricAlarms?.[0]?.AlarmArn;
      if (arn) {
        return arn;
      }
      const compositeArn = response.CompositeAlarms?.[0]?.AlarmArn;
      if (compositeArn) {
        return compositeArn;
      }
    } catch (error) {
      this.logger.debug(
        `Failed to describe alarm ${alarmName}, constructing ARN from config: ${describeAwsFailure(error).detail}`
      );
    }
    try {
      const region =
        (await this.cloudWatchClient.config.region()) || ambientRegion() || 'us-east-1';
      const { partition } = derivePartitionAndUrlSuffix(region);
      return `arn:${partition}:cloudwatch:${region}:*:alarm:${alarmName}`;
    } catch {
      const { partition } = derivePartitionAndUrlSuffix(ambientRegion() ?? '');
      return `arn:${partition}:cloudwatch:*:*:alarm:${alarmName}`;
    }
  }

  private async applyTagDiff(
    resourceArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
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

  private buildAlarmParams(
    alarmName: string,
    properties: Record<string, unknown>
  ): PutMetricAlarmCommandInput {
    // `drift --revert` sends readCurrentState placeholders back: omit '' and empty Metrics, which
    // AWS rejects or which clear values.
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
      ExtendedStatistic: emptyToUndefined(properties['ExtendedStatistic']),
      EvaluateLowSampleCountPercentile: emptyToUndefined(
        properties['EvaluateLowSampleCountPercentile']
      ),
      ThresholdMetricId: emptyToUndefined(properties['ThresholdMetricId']),
      // PutMetricAlarm replaces the whole configuration, so a member left out is removed.
      ActionConfiguration: properties['ActionConfiguration'],
      WarmUpConfiguration: properties['WarmUpConfiguration'],
      EvaluationWindow: properties['EvaluationWindow'],
      EvaluationCriteria: properties['EvaluationCriteria'],
      EvaluationInterval: properties['EvaluationInterval'] as number | undefined,
    };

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
      params['MetricName'] = emptyToUndefined(properties['MetricName']);
      params['Namespace'] = emptyToUndefined(properties['Namespace']);
      params['Period'] = properties['Period'] as number | undefined;
      params['Statistic'] = emptyToUndefined(properties['Statistic']) as Statistic | undefined;
      params['Dimensions'] = properties['Dimensions'] as
        | Array<{ Name: string; Value: string }>
        | undefined;
      // PutMetricAlarm refuses even an empty Dimensions beside EvaluationCriteria; a non-empty one
      // goes to AWS to be refused.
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

  readonly getDriftReadbackKeys = alarmReadbackKeys;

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

    // Emit placeholders for both metric and metric-math forms so a console-side ADD or form switch
    // shows as drift.
    const result: Record<string, unknown> = {};
    // PromQL alarms get no metric members or EvaluationWindow, placeholders included: `drift
    // --revert` would send them and be refused.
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

    if (!promql && alarm.ExtendedStatistic !== undefined) {
      result['ExtendedStatistic'] = alarm.ExtendedStatistic;
    }
    if (alarm.EvaluateLowSampleCountPercentile !== undefined) {
      result['EvaluateLowSampleCountPercentile'] = alarm.EvaluateLowSampleCountPercentile;
    }
    if (!promql && alarm.ThresholdMetricId !== undefined) {
      result['ThresholdMetricId'] = alarm.ThresholdMetricId;
    }
    if (alarm.ActionConfiguration !== undefined) {
      result['ActionConfiguration'] = alarm.ActionConfiguration;
    }
    if (alarm.WarmUpConfiguration !== undefined) {
      result['WarmUpConfiguration'] = alarm.WarmUpConfiguration;
    }
    // AWS may report or omit the default `SlidingWindow: {}`, so omit it either way.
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
    // PromQL only: PutMetricAlarm refuses EvaluationInterval on a metric alarm.
    if (promql && alarm.EvaluationInterval !== undefined) {
      result['EvaluationInterval'] = alarm.EvaluationInterval;
    }

    if (alarm.AlarmArn) {
      try {
        const tagsResp = await this.cloudWatchClient.send(
          new ListTagsForResourceCommand({ ResourceARN: alarm.AlarmArn })
        );
        const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
        result['Tags'] = tags;
      } catch (err) {
        if (!this.isNotFound(err)) throw err;
        this.logger.debug(
          `CloudWatch ListTagsForResource(${alarm.AlarmArn}) failed: ${describeAwsFailure(err).detail}`
        );
      }
    }
    return result;
  }

  /**
   * AWS showing no window holds the default one. Never drop the default instead: a key only AWS
   * shows is not compared, so an older window would pass.
   */
  canonicalizeUnsettledProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return resourceType === 'AWS::CloudWatch::Alarm' &&
      Object.hasOwn(properties, 'EvaluationWindow') &&
      properties['EvaluationWindow'] === undefined
      ? { ...properties, EvaluationWindow: { SlidingWindow: {} } }
      : properties;
  }

  /**
   * The readback omits the default window, so drop it from the baseline too; safe for revert, as
   * absent stores the same window.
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
   * Keeps EvaluationWindow compared while the template is on the default, so a console-set window
   * shows. PromQL alarms take none.
   */
  getDriftAbsentMeansDefaultKeys(
    resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[] {
    if (resourceType !== 'AWS::CloudWatch::Alarm') return [];
    if (properties['EvaluationCriteria'] !== undefined) {
      // A console switch to the metric form must revert without sending metric members beside
      // EvaluationCriteria.
      return [...PROMQL_EXCLUDED_MEMBERS].filter((key) => properties[key] === undefined);
    }
    // Likewise compare the PromQL pair, so a console switch to PromQL is reverted.
    const keys = ['EvaluationCriteria', 'EvaluationInterval'];
    const declared = properties['EvaluationWindow'];
    if (declared === undefined || isDefaultEvaluationWindow(declared))
      keys.push('EvaluationWindow');
    return keys;
  }

  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['AlarmName']) return undefined;
    return generatedNameFor('AWS::CloudWatch::Alarm', logicalId);
  }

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
          // Omitted, `AlarmTypes` means metric alarms only, but a composite alarm holds the name
          // too.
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

    // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so that tag never
    // exists.
    return null;
  }

  private isNotFound(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const name = (err as { name?: string }).name ?? '';
    return name === 'ResourceNotFoundException' || name === 'ResourceNotFound';
  }
}
