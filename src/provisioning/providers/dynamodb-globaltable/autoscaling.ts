import {
  ApplicationAutoScalingClient,
  DescribeScalableTargetsCommand,
  DescribeScalingPoliciesCommand,
  RegisterScalableTargetCommand,
  PutScalingPolicyCommand,
  DeleteScalingPolicyCommand,
  DeregisterScalableTargetCommand,
  type DescribeScalableTargetsCommandOutput,
  type DescribeScalingPoliciesCommandOutput,
} from '@aws-sdk/client-application-auto-scaling';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isRefusedByName, type DeleteProgress } from '../../delete-started.js';
import { coerceCfnInteger } from '../../config-shape.js';
import { withRetry } from '../../../deployment/retry.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { isThrottlingError } from '../../../deployment/retryable-errors.js';
import {
  AUTO_SCALING_TEARDOWN_MAX_RETRIES,
  autoScalingRetriesWithinDeleteBudget,
} from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import { maskDeep } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markUnsettled } from './projection.js';
import {
  applyRegionalTarget,
  leaveRemovedReplicaTargets,
  scalingPropertyKey,
} from './scaling-leftovers.js';
import {
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import {
  isDynamoDBScalableDimension,
  autoScalingTargetKey,
  autoScalingResourceId,
  autoScalingRetryDelays,
  DESCRIBE_SCALABLE_TARGETS_BATCH,
  type DynamoDBScalableDimension,
  type AutoScalingTargetSpec,
} from './capacity.js';
import { deepEqual } from './gsi-diff.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/** Delete the policy before deregistering the target (AWS requires it). AWS failures only warn. */
export async function applyAutoScalingDiff(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  dimension: DynamoDBScalableDimension,
  oldSettings: Record<string, unknown> | undefined,
  newSettings: Record<string, unknown> | undefined,
  client?: ApplicationAutoScalingClient,
  indexName?: string,
  budget?: ElapsedBudget,
  maskSecrets: SecretMasker = (text) => text,
  progress?: DeleteProgress
): Promise<{ minCapacity: number; maxCapacity: number; policyRefused?: true } | 'refused' | void> {
  const autoScalingKey = scalingPropertyKey({ dimension, indexName });
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  // Retries are funded only from surplus delete budget; at zero the call is still issued once.
  const asMaxRetries = autoScalingRetriesWithinDeleteBudget(
    budget,
    AUTO_SCALING_TEARDOWN_MAX_RETRIES
  );
  const isWrite = dimension.endsWith('WriteCapacityUnits');
  const metricType = isWrite
    ? 'DynamoDBWriteCapacityUtilization'
    : 'DynamoDBReadCapacityUtilization';
  // Keep the table-level policy name unchanged, or existing policies on deployed tables are
  // orphaned.
  const resourceId = autoScalingResourceId(tableName, indexName);
  const policyName = `${metricType}:${resourceId}`;

  const asClient = client ?? (await this.getLocalAutoScalingClient());

  const oldEnabled = oldSettings !== undefined && oldSettings !== null;
  const newEnabled = newSettings !== undefined && newSettings !== null;

  if (!oldEnabled && !newEnabled) {
    return;
  }

  const watch = startInterruptWatch(maskSecrets(`DynamoDB auto-scaling for ${tableName}`));
  // A cleanup after a Ctrl-C must still run, so only one that arrives here stops the second write.
  const interruptedBefore = watch.isInterrupted();
  const checkBeforeSecondWrite = (): void => {
    if (!interruptedBefore && watch.isInterrupted()) throw watch.onInterrupted();
    throwIfDeadlineExpired();
  };
  try {
    throwIfDeadlineExpired();
    if (newEnabled) {
      // Not `Number()`: must read the value as `pickAutoScalingCapacity` does.
      const minCapacity = coerceCfnInteger(newSettings!['MinCapacity'] ?? 0);
      const maxCapacity = coerceCfnInteger(newSettings!['MaxCapacity'] ?? 0);
      if (minCapacity === undefined || maxCapacity === undefined) {
        warn(
          `Cannot apply auto-scaling diff on ${tableName} (${dimension}): ` +
            `MinCapacity / MaxCapacity must be integers CloudFormation accepts ` +
            `(an optional sign and decimal digits; no surrounding whitespace, hex, ` +
            `exponent or decimal point), got ` +
            // Mask the raw values: whole-value masking works at any length.
            `${maskSecrets(String(newSettings!['MinCapacity']))} / ` +
            `${maskSecrets(String(newSettings!['MaxCapacity']))}`
        );
        return;
      }
      try {
        markUnsettled(autoScalingKey);
        await withRetry(
          () =>
            asClient.send(
              new RegisterScalableTargetCommand({
                ServiceNamespace: 'dynamodb',
                ResourceId: resourceId,
                ScalableDimension: dimension,
                MinCapacity: minCapacity,
                MaxCapacity: maxCapacity,
              })
            ),
          `${resourceId} (${dimension})`,
          {
            stopAtResourceDeadline: true,
            // Do not pass `isThrottlingError` directly: `isRetryable` gets `(message, error)`, so
            // it would never retry.
            isRetryable: (_message, error) => isThrottlingError(error),
            maxRetries: asMaxRetries,
            isInterrupted: watch.isInterrupted,
            onInterrupted: watch.onInterrupted,
            ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
          }
        );
        if (progress) progress.registered = true;
      } catch (err) {
        if (isInterruptedWaitError(err)) throw err;
        warn(
          `Could not register auto-scaling target on ${tableName} (${dimension}): ` +
            `${describeAwsFailure(err).detail}. ` +
            `Run: ${pasteableAwsCommand(maskSecrets)`aws application-autoscaling register-scalable-target --service-namespace dynamodb --resource-id ${resourceId} --scalable-dimension ${dimension} --min-capacity ${String(minCapacity)} --max-capacity ${String(maxCapacity)}`.render()}`
        );
        return 'refused';
      }

      const tttCfg = (newSettings!['TargetTrackingScalingPolicyConfiguration'] ?? {}) as Record<
        string,
        unknown
      >;
      const targetValue = Number(tttCfg['TargetValue']);
      if (!Number.isFinite(targetValue)) {
        warn(
          `Auto-scaling target registered on ${tableName} (${dimension}) but ` +
            `TargetValue is missing or non-numeric — skipping PutScalingPolicy. ` +
            `Provide TargetTrackingScalingPolicyConfiguration.TargetValue in the template.`
        );
        return { minCapacity, maxCapacity };
      }
      const targetTrackingConfig: Record<string, unknown> = {
        PredefinedMetricSpecification: { PredefinedMetricType: metricType },
        TargetValue: targetValue,
      };
      for (const cooldown of ['ScaleInCooldown', 'ScaleOutCooldown'] as const) {
        const raw = tttCfg[cooldown];
        if (raw === undefined) continue;
        const seconds = coerceCfnInteger(raw);
        if (seconds === undefined) {
          warn(
            `Auto-scaling policy on ${tableName} (${dimension}): ` +
              `TargetTrackingScalingPolicyConfiguration.${cooldown} is not an integer ` +
              `CloudFormation accepts (got ${JSON.stringify(maskDeep(raw, maskSecrets))?.slice(0, 80)}), ` +
              `so it is omitted and the service default applies.`
          );
          continue;
        }
        targetTrackingConfig[cooldown] = seconds;
      }
      if (tttCfg['DisableScaleIn'] !== undefined) {
        targetTrackingConfig['DisableScaleIn'] = Boolean(tttCfg['DisableScaleIn']);
      }
      checkBeforeSecondWrite();
      try {
        markUnsettled(autoScalingKey);
        await withRetry(
          () =>
            asClient.send(
              new PutScalingPolicyCommand({
                PolicyName: policyName,
                ServiceNamespace: 'dynamodb',
                ResourceId: resourceId,
                ScalableDimension: dimension,
                PolicyType: 'TargetTrackingScaling',
                TargetTrackingScalingPolicyConfiguration: targetTrackingConfig as never,
              })
            ),
          `${policyName}`,
          {
            stopAtResourceDeadline: true,
            isRetryable: (_message, error) => isThrottlingError(error),
            maxRetries: asMaxRetries,
            isInterrupted: watch.isInterrupted,
            onInterrupted: watch.onInterrupted,
            ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
          }
        );
        this.logger.debug(
          maskSecrets(`Upserted auto-scaling policy ${policyName} on ${tableName} (${dimension})`)
        );
      } catch (err) {
        if (isInterruptedWaitError(err)) throw err;
        warn(
          `Could not put auto-scaling policy on ${tableName} (${dimension}): ` +
            `${describeAwsFailure(err).detail}. ` +
            `Run: ${pasteableAwsCommand(maskSecrets)`aws application-autoscaling put-scaling-policy --policy-name ${policyName} --service-namespace dynamodb --resource-id ${resourceId} --scalable-dimension ${dimension} --policy-type TargetTrackingScaling`.render()}`
        );
        return { minCapacity, maxCapacity, policyRefused: true };
      }
      return { minCapacity, maxCapacity };
    }

    // Already gone is success; match name and message, as the SDK does not always type-name the
    // error.
    const isObjectNotFound = (err: unknown): boolean => {
      if (!(err instanceof Error)) return false;
      const name = (err as Error & { name?: string }).name ?? '';
      const msg = err.message ?? '';
      return (
        name === 'ObjectNotFoundException' ||
        msg.includes('No scaling policy found') ||
        msg.includes('No scalable target found')
      );
    };
    try {
      markUnsettled(autoScalingKey);
      await withRetry(
        () =>
          asClient.send(
            new DeleteScalingPolicyCommand({
              PolicyName: policyName,
              ServiceNamespace: 'dynamodb',
              ResourceId: resourceId,
              ScalableDimension: dimension,
            })
          ),
        `${resourceId} (${dimension})`,
        {
          stopAtResourceDeadline: true,
          isRetryable: (_message, error) => isThrottlingError(error),
          maxRetries: asMaxRetries,
          isInterrupted: watch.isInterrupted,
          onInterrupted: watch.onInterrupted,
          ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
        }
      );
      if (progress) progress.stripped = true;
    } catch (err) {
      if (isInterruptedWaitError(err)) throw err;
      if (progress && !isObjectNotFound(err) && !isRefusedByName(err)) progress.stripped = true;
      if (!isObjectNotFound(err)) {
        warn(
          `Could not delete auto-scaling policy on ${tableName} (${dimension}): ` +
            `${describeAwsFailure(err).detail}. ` +
            `Run: ${pasteableAwsCommand(maskSecrets)`aws application-autoscaling delete-scaling-policy --policy-name ${policyName} --service-namespace dynamodb --resource-id ${resourceId} --scalable-dimension ${dimension}`.render()}`
        );
      }
    }
    checkBeforeSecondWrite();
    try {
      markUnsettled(autoScalingKey);
      await withRetry(
        () =>
          asClient.send(
            new DeregisterScalableTargetCommand({
              ServiceNamespace: 'dynamodb',
              ResourceId: resourceId,
              ScalableDimension: dimension,
            })
          ),
        `${resourceId} (${dimension})`,
        {
          stopAtResourceDeadline: true,
          isRetryable: (_message, error) => isThrottlingError(error),
          maxRetries: asMaxRetries,
          isInterrupted: watch.isInterrupted,
          onInterrupted: watch.onInterrupted,
          ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
        }
      );
      if (progress) progress.stripped = true;
      this.logger.debug(
        maskSecrets(`Deregistered auto-scaling target ${resourceId} (${dimension})`)
      );
    } catch (err) {
      if (isInterruptedWaitError(err)) throw err;
      if (progress && !isObjectNotFound(err) && !isRefusedByName(err)) progress.stripped = true;
      if (!isObjectNotFound(err)) {
        warn(
          `Could not deregister auto-scaling target on ${tableName} (${dimension}): ` +
            `${describeAwsFailure(err).detail}. ` +
            `Run: ${pasteableAwsCommand(maskSecrets)`aws application-autoscaling deregister-scalable-target --service-namespace dynamodb --resource-id ${resourceId} --scalable-dimension ${dimension}`.render()}`
        );
        return 'refused';
      }
    }
  } finally {
    watch.dispose();
  }
}

/**
 * Requires both target and policy: a target alone scales nothing. `null` means unknown, so upsert
 * all.
 */
export async function probeRegisteredTargets(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  specs: AutoScalingTargetSpec[],
  localRegion: string,
  maskSecrets: SecretMasker = (text) => text
): Promise<Set<string> | null> {
  const byRegion = new Map<string, AutoScalingTargetSpec[]>();
  for (const spec of specs) {
    const list = byRegion.get(spec.region);
    if (list) list.push(spec);
    else byRegion.set(spec.region, [spec]);
  }

  const indexPrefix = `${autoScalingResourceId(tableName)}/index/`;
  const keyOf = (resourceId: string, dimension: string, region: string): string => {
    const suffix = resourceId.startsWith(indexPrefix) ? resourceId.slice(indexPrefix.length) : '';
    return `${region}|${dimension}|${suffix}`;
  };

  const present = new Set<string>();
  for (const [region, regionSpecs] of byRegion) {
    const resourceIds = [
      ...new Set(regionSpecs.map((s) => autoScalingResourceId(tableName, s.indexName))),
    ];
    const client = await this.autoScalingClientForRegion(region, localRegion);
    const targets = new Set<string>();
    const policies = new Set<string>();
    for (let i = 0; i < resourceIds.length; i += DESCRIBE_SCALABLE_TARGETS_BATCH) {
      const batch = resourceIds.slice(i, i + DESCRIBE_SCALABLE_TARGETS_BATCH);
      try {
        // Paginate: the API caps a page well below the batch size.
        let nextToken: string | undefined;
        do {
          const res: DescribeScalableTargetsCommandOutput = await client.send(
            new DescribeScalableTargetsCommand({
              ServiceNamespace: 'dynamodb',
              ResourceIds: batch,
              ...(nextToken ? { NextToken: nextToken } : {}),
            })
          );
          for (const target of res.ScalableTargets ?? []) {
            if (!target.ResourceId || !target.ScalableDimension) continue;
            targets.add(keyOf(target.ResourceId, target.ScalableDimension, region));
          }
          nextToken = res.NextToken;
        } while (nextToken);

        let policyToken: string | undefined;
        do {
          const res: DescribeScalingPoliciesCommandOutput = await client.send(
            new DescribeScalingPoliciesCommand({
              ServiceNamespace: 'dynamodb',
              ...(policyToken ? { NextToken: policyToken } : {}),
            })
          );
          for (const policy of res.ScalingPolicies ?? []) {
            if (!policy.ResourceId || !policy.ScalableDimension) continue;
            if (policy.PolicyType !== 'TargetTrackingScaling') continue;
            policies.add(keyOf(policy.ResourceId, policy.ScalableDimension, region));
          }
          policyToken = res.NextToken;
        } while (policyToken);
      } catch (err) {
        this.logger.debug(
          maskSecrets(
            `Could not probe existing auto-scaling targets on ${tableName} in ${region}: ` +
              `${describeAwsFailure(err).detail} — re-asserting every target instead.`
          )
        );
        return null;
      }
    }
    for (const key of targets) {
      if (policies.has(key)) present.add(key);
    }
  }
  return present;
}

/**
 * Unchanged targets are still upserted unless known to exist, which backfills never-registered
 * ones.
 */
export async function reconcileAutoScalingTargets(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  previousSpecs: AutoScalingTargetSpec[],
  desiredSpecs: AutoScalingTargetSpec[],
  localRegion: string,
  alreadyApplied: ReadonlySet<string> = new Set(),
  maskSecrets: SecretMasker = (text) => text
): Promise<void> {
  // A dynamic skip-set: a dimension skipped by its diff gate must still be backfilled here.
  const previousSpecsToUse = previousSpecs.filter(
    (s) => !alreadyApplied.has(autoScalingTargetKey(s))
  );
  const desiredSpecsToUse = desiredSpecs.filter(
    (s) => !alreadyApplied.has(autoScalingTargetKey(s))
  );

  const previousByKey = new Map<string, AutoScalingTargetSpec>();
  for (const spec of previousSpecsToUse) {
    previousByKey.set(autoScalingTargetKey(spec), spec);
  }

  const registered =
    desiredSpecsToUse.length > 0 && previousSpecsToUse.length > 0
      ? await this.probeRegisteredTargets(tableName, desiredSpecsToUse, localRegion, maskSecrets)
      : new Set<string>();

  const handled = new Set<string>();
  for (const spec of desiredSpecsToUse) {
    const key = autoScalingTargetKey(spec);
    handled.add(key);
    const previous = previousByKey.get(key);
    if (
      registered?.has(key) &&
      previous !== undefined &&
      deepEqual(previous.settings, spec.settings)
    ) {
      continue;
    }
    const client = await this.autoScalingClientForRegion(spec.region, localRegion);
    await applyRegionalTarget(
      this,
      tableName,
      spec,
      previous?.settings,
      spec.settings,
      client,
      maskSecrets
    );
  }

  for (const [key, spec] of previousByKey) {
    if (handled.has(key)) continue;
    const client = await this.autoScalingClientForRegion(spec.region, localRegion);
    await applyRegionalTarget(this, tableName, spec, spec.settings, undefined, client, maskSecrets);
  }
}

/**
 * DynamoDB itself registers replica targets, so run for every removed replica, only if its table
 * is DELETING or gone.
 */
export async function deregisterRemovedReplicaScalableTargets(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  options: {
    readonly budget?: ElapsedBudget | undefined;
    readonly maskSecrets?: SecretMasker | undefined;
    readonly progress?: DeleteProgress | undefined;
    /** A later update's retry: a live table there is no longer this table's replica. */
    readonly retry?: boolean;
  } = {}
): Promise<void> {
  const mask: SecretMasker = options.maskSecrets ?? ((text: string) => text);
  const tableResourceId = autoScalingResourceId(tableName);
  const indexPrefix = `${tableResourceId}/index/`;
  const leaveTargets = (reason: string, awsDetail?: string): void => {
    if (!options.retry || awsDetail !== undefined) leaveRemovedReplicaTargets(region);
    this.logger.warn(
      mask(
        `The ${region} replica of ${tableName} was removed, but its application-autoscaling ` +
          `targets there were left registered: ${reason}. Once that table is gone, run: ` +
          `${pasteableAwsCommand(mask)`aws application-autoscaling describe-scalable-targets --service-namespace dynamodb --region ${region}`.render()} ` +
          `and deregister each target whose ResourceId is ${tableResourceId} or starts with ` +
          `${indexPrefix}.`
      )
    );
    if (awsDetail !== undefined) {
      this.logger.debug(mask(`${region} replica of ${tableName}: ${awsDetail}`));
    }
  };
  const watch = startInterruptWatch(
    mask(`application-autoscaling target cleanup for ${tableName} in ${region}`)
  );
  const found: Array<{ dimension: DynamoDBScalableDimension; indexName?: string }> = [];
  const asClient = this.getRegionalAutoScalingClient(region);
  try {
    const retired = await this.readReplicaTableRetired(tableName, region, options.budget, watch);
    if (retired !== true) {
      leaveTargets(retired.reason, retired.awsDetail);
      return;
    }

    try {
      let nextToken: string | undefined;
      do {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        throwIfDeadlineExpired();
        const token = nextToken;
        const res: DescribeScalableTargetsCommandOutput | undefined = await withRetry(
          () =>
            asClient.send(
              new DescribeScalableTargetsCommand({
                ServiceNamespace: 'dynamodb',
                ...(token ? { NextToken: token } : {}),
              })
            ),
          `${tableResourceId} targets in ${region}`,
          {
            stopAtResourceDeadline: true,
            isRetryable: (_message, error) => isThrottlingError(error),
            maxRetries: autoScalingRetriesWithinDeleteBudget(
              options.budget,
              AUTO_SCALING_TEARDOWN_MAX_RETRIES
            ),
            isInterrupted: watch.isInterrupted,
            onInterrupted: watch.onInterrupted,
            ...(autoScalingRetryDelays.sleep ? { sleep: autoScalingRetryDelays.sleep } : {}),
          }
        );
        for (const target of res?.ScalableTargets ?? []) {
          const dimension = target.ScalableDimension;
          const resourceId = target.ResourceId;
          if (!resourceId || !isDynamoDBScalableDimension(dimension)) continue;
          if (resourceId === tableResourceId && dimension.startsWith('dynamodb:table:')) {
            found.push({ dimension });
          } else if (
            resourceId.startsWith(indexPrefix) &&
            resourceId.length > indexPrefix.length &&
            dimension.startsWith('dynamodb:index:')
          ) {
            found.push({ dimension, indexName: resourceId.slice(indexPrefix.length) });
          }
        }
        nextToken = res?.NextToken;
      } while (nextToken);
      // The calls below take a Ctrl-C from before them for one of an earlier wait.
      if (watch.isInterrupted()) throw watch.onInterrupted();
    } catch (err) {
      if (isInterruptedWaitError(err)) throw err;
      rethrowIfDeadlineStopped(err);
      const failure = describeAwsFailure(err);
      leaveTargets(`listing them failed (${failure.summary})`, failure.detail);
      return;
    }
  } finally {
    watch.dispose();
  }

  for (const target of found) {
    const outcome = await this.applyAutoScalingDiff(
      tableName,
      target.dimension,
      {},
      undefined,
      asClient,
      target.indexName,
      options.budget,
      mask,
      options.progress
    );
    if (outcome === 'refused') leaveRemovedReplicaTargets(region);
  }
  if (found.length > 0) {
    this.logger.debug(
      mask(
        `Deregistered ${found.length} auto-scaling target(s) left by the removed ${region} ` +
          `replica of ${tableName}`
      )
    );
  }
}
