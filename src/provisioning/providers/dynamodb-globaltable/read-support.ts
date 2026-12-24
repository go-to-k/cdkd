import { localReplicaEntry } from './replica-shape.js';
import { noteUnreadKeys, unreadCause } from '../../unread-keys.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import {
  DynamoDBClient,
  DescribeContinuousBackupsCommand,
  DescribeContributorInsightsCommand,
  DescribeKinesisStreamingDestinationCommand,
  DescribeTableCommand,
  GetResourcePolicyCommand,
  PolicyNotFoundException,
  ResourceNotFoundException,
  TableNotFoundException,
} from '@aws-sdk/client-dynamodb';
import {
  ApplicationAutoScalingClient,
  DescribeScalableTargetsCommand,
  DescribeScalingPoliciesCommand,
} from '@aws-sdk/client-application-auto-scaling';
import { definedAttributes } from '../../attribute-map.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
} from '../../../deployment/retryable-errors.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import {
  readStreamPolicy,
  readTablePolicy,
  reverseMapReplicaContributorInsights,
  reverseMapReplicaPitr,
} from '../../dynamodb-replica-settings.js';
import {
  declaredStreamPolicyMember as declaredPolicyMember,
  reverseMapStreamPolicy as reverseMapPolicyMember,
  streamPolicyMatchesDeclared as policyMatchesDeclared,
} from '../../dynamodb-stream-members.js';
import { strictFor } from './projection.js';
import { asRecord, autoScalingResourceId, type DynamoDBScalableDimension } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import {
  type ReadTag,
  settleWrittenTags,
  takeTagWrite,
  type TagWrite,
} from '../../tags-own-write-baseline.js';
import { warnUnsettledMember } from '../../settle-after-own-write.js';
import { deadlineSleep, rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';

export async function readReplicaSubSpecs(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableName: string,
  regionLabel: string,
  declaredReplica: Record<string, unknown> | undefined,
  served: boolean,
  notRead?: () => void
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};

  try {
    const ci = await client.send(new DescribeContributorInsightsCommand({ TableName: tableName }));
    const block = reverseMapReplicaContributorInsights(
      ci.ContributorInsightsStatus,
      ci.ContributorInsightsMode,
      declaredReplica?.['ContributorInsightsSpecification']
    );
    if (block !== undefined) out['ContributorInsightsSpecification'] = block;
  } catch (err) {
    if ((served || strictFor('Replicas')) && !(err instanceof ResourceNotFoundException)) throw err;
    if (!(err instanceof ResourceNotFoundException)) notRead?.();
    this.logger.debug(
      `Could not read ContributorInsights for ${tableName} in ${regionLabel}: ${describeAwsFailure(err).detail}`
    );
  }

  try {
    const pitr = await client.send(new DescribeContinuousBackupsCommand({ TableName: tableName }));
    const description = pitr.ContinuousBackupsDescription?.PointInTimeRecoveryDescription;
    const block = reverseMapReplicaPitr(
      description?.PointInTimeRecoveryStatus,
      description?.RecoveryPeriodInDays,
      declaredReplica?.['PointInTimeRecoverySpecification']
    );
    if (block !== undefined) out['PointInTimeRecoverySpecification'] = block;
  } catch (err) {
    if (
      (served || strictFor('Replicas')) &&
      !(err instanceof ResourceNotFoundException) &&
      !(err instanceof TableNotFoundException)
    ) {
      throw err;
    }
    if (!(err instanceof ResourceNotFoundException || err instanceof TableNotFoundException)) {
      notRead?.();
    }
    this.logger.debug(
      `Could not read PointInTimeRecovery for ${tableName} in ${regionLabel}: ${describeAwsFailure(err).detail}`
    );
  }

  try {
    const ks = await client.send(
      new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
    );
    const destinations = ks.KinesisDataStreamDestinations ?? [];
    const active = destinations.find(
      (d) => d.DestinationStatus === 'ACTIVE' || d.DestinationStatus === 'ENABLING'
    );
    if (active?.StreamArn) {
      const ksOut: Record<string, unknown> = { StreamArn: active.StreamArn };
      if (active.ApproximateCreationDateTimePrecision !== undefined) {
        ksOut['ApproximateCreationDateTimePrecision'] = active.ApproximateCreationDateTimePrecision;
      }
      out['KinesisStreamSpecification'] = ksOut;
    }
  } catch (err) {
    if ((served || strictFor('Replicas')) && !(err instanceof ResourceNotFoundException)) throw err;
    if (!(err instanceof ResourceNotFoundException)) notRead?.();
    this.logger.debug(
      `Could not read KinesisStreamingDestination for ${tableName} in ${regionLabel}: ${describeAwsFailure(err).detail}`
    );
  }

  return out;
}

export async function readReplicaPolicies(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableName: string,
  regionLabel: string,
  tableArn: string | undefined,
  streamArn: string | undefined,
  declaredReplica: Record<string, unknown> | undefined,
  afterOwnWrite: boolean,
  entry: Record<string, unknown>,
  served: boolean,
  context?: ReadCurrentStateContext,
  notRead?: () => void
): Promise<void> {
  // Not after an own write, which never adds an undeclared policy: that keeps a deploy's calls.
  // One the write removed is skipped too: a stale answer would record it.
  const recorded = localReplicaEntry(context?.previousBaseline ?? {}, regionLabel);
  const sent = localReplicaEntry(context?.previousProperties ?? {}, regionLabel);
  const readsUndeclared = (member: string): boolean =>
    context !== undefined &&
    (!afterOwnWrite || (recorded?.[member] !== undefined && sent?.[member] === undefined));
  const readOne = async (
    what: string,
    arn: string | undefined,
    container: unknown,
    declared: boolean
  ): Promise<Record<string, unknown> | undefined> => {
    if (arn === undefined || arn === '') return undefined;
    const unreadName = `Replicas (${what}, ${regionLabel})`;
    const before = localReplicaEntry(
      context?.previousBaseline ?? context?.driftBaseline ?? {},
      regionLabel
    );
    const holder = what === 'ResourcePolicy' ? before : before?.['ReplicaStreamSpecification'];
    const kept = asRecord(asRecord(holder)?.['ResourcePolicy']);
    if (
      !declared &&
      kept === undefined &&
      context?.unreadAtCapture?.includes(unreadName) === true
    ) {
      noteUnreadKeys(context, [unreadName]);
      return undefined;
    }
    const declaredMember = (): Record<string, unknown> | undefined =>
      declaredPolicyMember(container);
    let last: string | undefined;
    const read = async (): Promise<string | undefined> => {
      try {
        const response = await client.send(new GetResourcePolicyCommand({ ResourceArn: arn }));
        last = response.Policy;
      } catch (err) {
        if (!(err instanceof PolicyNotFoundException)) throw err;
        last = undefined;
      }
      return last;
    };
    try {
      let live = await read();
      // GetResourcePolicy is eventually consistent: only the capture right after our own write
      // re-reads; a drift read takes the first answer.
      for (const delayMs of afterOwnWrite && declared ? this.policyRereadDelaysMs : []) {
        if (policyMatchesDeclared(live, container)) break;
        await deadlineSleep(delayMs);
        live = await read();
      }
      // After our own write, a still-differing policy is the replaced one: don't record it, or
      // `--revert` would re-grant it.
      if (afterOwnWrite && declared && !policyMatchesDeclared(live, container)) {
        this.logger.debug(
          safeMsg`Kept the declared ${what} of the ${regionLabel} replica of ${tableName} in the baseline captured after its write: the read never settled on it`
        );
        return declaredMember();
      }
      return reverseMapPolicyMember(live, container);
    } catch (err) {
      rethrowIfDeadlineStopped(err);
      if (strictFor('Replicas') && !(err instanceof ResourceNotFoundException)) throw err;
      this.logger.debug(
        safeMsg`Could not read the ${what} of the ${regionLabel} replica of ${tableName}: ${describeAwsFailure(err).detail}`
      );
      if (
        afterOwnWrite &&
        declared &&
        ((last !== undefined && last !== '') ||
          isThrottlingError(err) ||
          isTransientServerError(err) ||
          isAmbiguousOutcomeError(err) ||
          err instanceof ResourceNotFoundException)
      ) {
        return declaredMember();
      }
      // A replica the write is still changing can answer not-found: keep what the record holds.
      const mayReturn = afterOwnWrite && !declared && kept !== undefined;
      if (err instanceof ResourceNotFoundException && !mayReturn) return undefined;
      if (!declared) {
        this.logger.warn(
          safeMsg`The ${what} of the ${regionLabel} replica of ${tableName} was not read (${unreadCause(err, 'dynamodb:GetResourcePolicy')}), so it is not compared.`
        );
        noteUnreadKeys(context, [unreadName]);
        return kept;
      }
      if (served) throw err;
      notRead?.();
      return undefined;
    }
  };
  const table = readTablePolicy(declaredReplica ?? {}).kind;
  if (table === 'usable' || (table === 'absent' && readsUndeclared('ResourcePolicy'))) {
    const member = await readOne('ResourcePolicy', tableArn, declaredReplica, table === 'usable');
    if (member !== undefined) entry['ResourcePolicy'] = member;
  }
  const stream = readStreamPolicy(declaredReplica ?? {}).kind;
  if (
    stream === 'usable' ||
    (stream === 'absent' && readsUndeclared('ReplicaStreamSpecification'))
  ) {
    const member = await readOne(
      'stream ResourcePolicy',
      streamArn,
      declaredReplica?.['ReplicaStreamSpecification'],
      stream === 'usable'
    );
    if (member !== undefined) entry['ReplicaStreamSpecification'] = { ResourcePolicy: member };
  }
}

export async function readAutoScalingSettings(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  scalableDimension: DynamoDBScalableDimension,
  client?: ApplicationAutoScalingClient,
  indexName?: string,
  served = true,
  notRead?: () => void
): Promise<Record<string, unknown> | null> {
  const resourceId = autoScalingResourceId(tableName, indexName);
  try {
    const asClient =
      client ??
      new ApplicationAutoScalingClient({
        ...ambientClientDefaults(),
        region: (await this.dynamoDBClient.config.region()) ?? '',
      });

    const targetsResp = await asClient.send(
      new DescribeScalableTargetsCommand({
        ServiceNamespace: 'dynamodb',
        ResourceIds: [resourceId],
        ScalableDimension: scalableDimension,
      })
    );
    const targets = targetsResp.ScalableTargets ?? [];
    if (targets.length === 0) return null;
    const target = targets[0]!;
    if (target.MinCapacity === undefined || target.MaxCapacity === undefined) {
      return null;
    }

    const policiesResp = await asClient.send(
      new DescribeScalingPoliciesCommand({
        ServiceNamespace: 'dynamodb',
        ResourceId: resourceId,
        ScalableDimension: scalableDimension,
      })
    );
    const policies = policiesResp.ScalingPolicies ?? [];
    const targetTracking = policies.find((p) => p.PolicyType === 'TargetTrackingScaling');
    if (!targetTracking) return null;
    const cfg = targetTracking.TargetTrackingScalingPolicyConfiguration;
    if (!cfg || cfg.TargetValue === undefined) return null;

    const tttConfig: Record<string, unknown> = { TargetValue: cfg.TargetValue };
    if (cfg.DisableScaleIn !== undefined) {
      tttConfig['DisableScaleIn'] = cfg.DisableScaleIn;
    }
    if (cfg.ScaleInCooldown !== undefined) {
      tttConfig['ScaleInCooldown'] = cfg.ScaleInCooldown;
    }
    if (cfg.ScaleOutCooldown !== undefined) {
      tttConfig['ScaleOutCooldown'] = cfg.ScaleOutCooldown;
    }

    return {
      MinCapacity: target.MinCapacity,
      MaxCapacity: target.MaxCapacity,
      TargetTrackingScalingPolicyConfiguration: tttConfig,
    };
  } catch (err) {
    if (
      served ||
      strictFor(
        indexName !== undefined
          ? 'GlobalSecondaryIndexes'
          : scalableDimension.includes('Write')
            ? 'WriteProvisionedThroughputSettings'
            : 'Replicas'
      )
    )
      throw err;
    notRead?.();
    this.logger.debug(
      `Could not read application-autoscaling settings for ${resourceId} (${scalableDimension}): ${describeAwsFailure(err).detail}`
    );
    return null;
  }
}

export async function importResource(
  this: DynamoDBGlobalTableProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'TableName');
  if (explicit) {
    try {
      const resp = await this.dynamoDBClient.send(
        new DescribeTableCommand({ TableName: explicit })
      );
      // Return the same attributes `create()` records: the resolver refuses a `StreamArn`
      // reference when it is missing.
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          Arn: resp.Table?.TableArn,
          TableId: resp.Table?.TableId,
          StreamArn: resp.Table?.LatestStreamArn,
          TableName: resp.Table?.TableName ?? explicit,
        }),
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  return null;
}

export function writtenReplicaTags(
  afterOwnWrite: boolean,
  replicaArn: string,
  declaredReplica: Record<string, unknown> | undefined
): TagWrite | undefined {
  if (!afterOwnWrite) return undefined;
  const written = takeTagWrite('AWS::DynamoDB::GlobalTable', replicaArn);
  return declaredReplica === undefined ? undefined : written;
}

export async function readDeclaredReplicaIndexInsights(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  replicas: unknown[],
  declaredSides: readonly unknown[]
): Promise<unknown[]> {
  const declared = new Map<string, Map<string, unknown>>();
  for (const side of declaredSides) {
    if (!Array.isArray(side)) continue;
    for (const replica of side) {
      const region = asRecord(replica)?.['Region'];
      const indexes = asRecord(replica)?.['GlobalSecondaryIndexes'];
      if (typeof region !== 'string' || !Array.isArray(indexes)) continue;
      const byIndex = declared.get(region) ?? new Map<string, unknown>();
      for (const index of indexes) {
        const name = asRecord(index)?.['IndexName'];
        const spec = asRecord(index)?.['ContributorInsightsSpecification'];
        if (typeof name === 'string' && spec !== undefined && !byIndex.has(name)) {
          byIndex.set(name, spec);
        }
      }
      if (byIndex.size > 0) declared.set(region, byIndex);
    }
  }
  if (declared.size === 0) return replicas;
  const currentRegion = (await this.dynamoDBClient.config.region()) ?? '';
  return Promise.all(
    replicas.map(async (replica) => {
      const entry = asRecord(replica);
      const region = entry?.['Region'];
      const byIndex = typeof region === 'string' ? declared.get(region) : undefined;
      if (entry === undefined || typeof region !== 'string' || byIndex === undefined) {
        return replica;
      }
      const client =
        region === currentRegion ? this.dynamoDBClient : this.getRegionalClient(region);
      const read = new Map<string, Record<string, unknown>>();
      for (const [indexName, spec] of byIndex) {
        try {
          const ci = await client.send(
            new DescribeContributorInsightsCommand({ TableName: tableName, IndexName: indexName })
          );
          const block = reverseMapReplicaContributorInsights(
            ci.ContributorInsightsStatus,
            ci.ContributorInsightsMode,
            spec
          );
          if (block !== undefined) read.set(indexName, block);
        } catch (err) {
          if (!(err instanceof ResourceNotFoundException)) throw err;
        }
      }
      if (read.size === 0) return replica;
      const listed = Array.isArray(entry['GlobalSecondaryIndexes'])
        ? (entry['GlobalSecondaryIndexes'] as unknown[])
        : [];
      const indexes = listed.map((index) => {
        const name = asRecord(index)?.['IndexName'];
        const block = typeof name === 'string' ? read.get(name) : undefined;
        if (block === undefined) return index;
        read.delete(name as string);
        return { ...asRecord(index), ContributorInsightsSpecification: block };
      });
      for (const [indexName, block] of read) {
        indexes.push({ IndexName: indexName, ContributorInsightsSpecification: block });
      }
      return { ...entry, GlobalSecondaryIndexes: indexes };
    })
  );
}

export function settleReplicaTags(
  this: DynamoDBGlobalTableProvider,
  listTags: () => Promise<ReadTag[]>,
  written: TagWrite,
  logicalId: string
): Promise<ReadTag[]> {
  return settleWrittenTags(listTags, listTags, written, this.tagsBaselineRereadDelaysMs, () =>
    warnUnsettledMember(this.logger, logicalId, 'AWS::DynamoDB::GlobalTable', 'Tags')
  );
}
