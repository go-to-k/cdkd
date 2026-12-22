import {
  CloudWatchClient,
  PutAnomalyDetectorCommand,
  DeleteAnomalyDetectorCommand,
  DescribeAnomalyDetectorsCommand,
  ResourceNotFoundException,
  type AnomalyDetector,
  type DescribeAnomalyDetectorsCommandInput,
  type PutAnomalyDetectorCommandInput,
  type DeleteAnomalyDetectorCommandInput,
  type SingleMetricAnomalyDetector,
  type MetricMathAnomalyDetector,
  type AnomalyDetectorConfiguration,
  type MetricCharacteristics,
  type Dimension,
} from '@aws-sdk/client-cloudwatch';
import { isDeepStrictEqual } from 'node:util';
import { comparableBag } from '../comparable-scalars.js';
import { derivePhysicalId, liveSingle } from './cloudwatch-anomaly-detector/descriptor-id.js';
import {
  awsIdByPhysicalId,
  callerAccount,
  idAttributes,
} from './cloudwatch-anomaly-detector/live-id.js';
import { containsIntrinsic } from '../property-coverage.js';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ReadCurrentStateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { holdsSecretDerivedEntry } from '../iam-policy-targets.js';
import {
  OWN_WRITE_REREAD_DELAYS_MS,
  reReadUntilSettled,
  warnUnsettledMember,
} from '../settle-after-own-write.js';
import { maskDeep, maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { settleSharedSlot } from '../surviving-holders.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../redacted-delete-address.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { parseCfnTimestamp } from '../../utils/cfn-timestamp.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';

/**
 * AWS has renamed the primaryIdentifier in both directions between `Id` and `AnomalyDetectorId`,
 * so keep both.
 */
const ID_ATTRIBUTES = ['AnomalyDetectorId', 'Id'] as const;

const ANOMALY_DETECTOR_READBACK_KEYS: readonly string[] = [
  'Configuration',
  'MetricCharacteristics',
];

/**
 * Put upserts and Delete addresses by metric descriptor, never by AWS id, so the physical id is
 * derived from the descriptor.
 */
export class CloudWatchAnomalyDetectorProvider implements ResourceProvider {
  private cloudWatchClient: CloudWatchClient;
  private logger = getLogger().child('CloudWatchAnomalyDetectorProvider');

  /**
   * Thrown messages are persisted and AWS text can name the caller's ARN. `build` runs twice (keep
   * it side-effect-free) and must pass `error` as `cause`.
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

  /**
   * CC handlers address `AnomalyDetectorId`, not cdkd's descriptor physical id, so never
   * auto-route to CC.
   */
  readonly disableCcApiFallback = true;

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CloudWatch::AnomalyDetector',
      new Set([
        'Namespace',
        'MetricName',
        'Stat',
        'Dimensions',
        'Configuration',
        'MetricCharacteristics',
        'SingleMetricAnomalyDetector',
        'MetricMathAnomalyDetector',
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
  ): PutAnomalyDetectorCommandInput {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): PutAnomalyDetectorCommandInput {
    const params = buildPutParams(properties, maskerOrIdentity(context?.maskSecrets));
    if (!hasDescriptor(params)) {
      throw new ProvisioningError(
        `AnomalyDetector ${logicalId} needs a metric descriptor: either SingleMetricAnomalyDetector, ` +
          `MetricMathAnomalyDetector, or the top-level Namespace/MetricName/Stat fields`,
        resourceType,
        logicalId
      );
    }
    return params;
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating CloudWatch anomaly detector ${logicalId}`);
    const params = this.createPreflight(logicalId, resourceType, properties, context);

    try {
      const response = await this.cloudWatchClient.send(new PutAnomalyDetectorCommand(params));

      const physicalId = derivePhysicalId(properties);
      this.logger.debug(
        `Successfully created CloudWatch anomaly detector ${logicalId}: ${physicalId}`
      );

      return { physicalId, attributes: idAttributes(response?.AnomalyDetectorId) };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create CloudWatch anomaly detector ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
  }

  /**
   * `PutAnomalyDetector` replaces the stored Configuration, so removed members reset without extra
   * clearing.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating CloudWatch anomaly detector ${logicalId}: ${physicalId}`);

    try {
      const response = await this.cloudWatchClient.send(
        new PutAnomalyDetectorCommand(
          buildPutParams(properties, maskerOrIdentity(context?.maskSecrets))
        )
      );

      this.logger.debug(`Successfully updated CloudWatch anomaly detector ${logicalId}`);

      return {
        physicalId,
        wasReplaced: false,
        attributes: idAttributes(response?.AnomalyDetectorId),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update CloudWatch anomaly detector ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    this.logger.debug(`Deleting CloudWatch anomaly detector ${logicalId}: ${physicalId}`);

    if (!properties) {
      throw new ProvisioningError(
        `Cannot delete AnomalyDetector ${logicalId}: the state record carries no properties, ` +
          `and DeleteAnomalyDetector addresses the model by its metric descriptor. ` +
          `Delete the detector manually and drop the record with ` +
          `${stateOrphanRecordRemedy(context, logicalId)}.`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    // A redacted descriptor reads as not found and drops the record. physicalId is no fallback:
    // its separators are unescaped.
    const skip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'CloudWatch anomaly detector',
      redactedDeleteAddressFields({
        Namespace: properties['Namespace'],
        MetricName: properties['MetricName'],
        Stat: properties['Stat'],
        Dimensions: properties['Dimensions'],
        SingleMetricAnomalyDetector: properties['SingleMetricAnomalyDetector'],
        MetricMathAnomalyDetector: properties['MetricMathAnomalyDetector'],
      }),
      context
    );
    if (skip) return skip;

    // A renamed construct leaves two records of one model; deleting it would remove what the
    // surviving record describes.
    const descriptor = comparableBag(buildDeleteParams(properties));
    const settled = await settleSharedSlot({
      label: 'CloudWatch anomaly detector',
      logicalId,
      physicalId,
      resourceType,
      deletedProperties: properties,
      sameSlot: (record) =>
        record.properties !== undefined &&
        isDeepStrictEqual(comparableBag(buildDeleteParams(record.properties)), descriptor),
      putBack: async (held) => {
        const mask = maskerOrIdentity(context?.maskSecrets);
        assertRegionMatch(
          await this.cloudWatchClient.config.region(),
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        try {
          await this.cloudWatchClient.send(
            new PutAnomalyDetectorCommand(buildPutParams(held, mask))
          );
        } catch (error) {
          const cause = error instanceof Error ? error : undefined;
          const thrown = this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to delete CloudWatch anomaly detector ${logicalId}: putting back the surviving record's settings: ${text}`,
                resourceType,
                logicalId,
                physicalId,
                cause
              )
          );
          throw error instanceof Error && error.name.includes('NotFound')
            ? markNotGone(thrown)
            : thrown;
        }
      },
      logger: this.logger,
    });
    if (settled !== 'delete') return;

    try {
      await this.cloudWatchClient.send(
        new DeleteAnomalyDetectorCommand(buildDeleteParams(properties))
      );

      this.logger.debug(`Successfully deleted CloudWatch anomaly detector ${logicalId}`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.cloudWatchClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Anomaly detector ${physicalId} does not exist, skipping deletion`);
        return;
      }

      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete CloudWatch anomaly detector ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found means gone: delete classifiers read a `NotFoundException` class
      // name in the wrap as already deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    if ((ID_ATTRIBUTES as readonly string[]).includes(attributeName)) {
      return awsIdByPhysicalId(this.cloudWatchClient, physicalId, callerAccount);
    }
    throw new ProvisioningError(
      `Unknown attribute ${attributeName} for ${resourceType} (only 'AnomalyDetectorId' and 'Id' are defined)`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return ANOMALY_DETECTOR_READBACK_KEYS;
  }

  /** `DescribeAnomalyDetectors` never returns a metric-math query's `Label`. */
  getDriftUnknownPaths(_resourceType: string): string[] {
    return ['MetricMathAnomalyDetector.MetricDataQueries.*.Label'];
  }

  /** Always return `Configuration` (`{}` when unset), so an out-of-band exclusion shows as drift. */
  async readCurrentState(
    _physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::CloudWatch::AnomalyDetector' || !properties) return undefined;
    if (!descriptorAddressable(properties)) return undefined;

    const readOnce = async (): Promise<Record<string, unknown> | ResourceNotFound> => {
      const detector = await this.findDetector(properties);
      return detector === undefined ? RESOURCE_NOT_FOUND : readbackOf(detector, properties);
    };
    if (context?.afterOwnWrite !== true) return readOnce();
    const declared = declaredConfiguration(properties);
    const { answer, settled } = await reReadUntilSettled(
      readOnce,
      (a) => a !== RESOURCE_NOT_FOUND && sameConfiguration(a['Configuration'], declared),
      this.ownWriteRereadDelaysMs
    );
    if (!settled && answer !== RESOURCE_NOT_FOUND) {
      warnUnsettledMember(this.logger, logicalId, resourceType, 'Configuration');
    }
    return answer;
  }

  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  private async findDetector(
    properties: Record<string, unknown>
  ): Promise<AnomalyDetector | undefined> {
    const recordedSingle = properties['SingleMetricAnomalyDetector'] as
      | Record<string, unknown>
      | undefined;
    const math = properties['MetricMathAnomalyDetector'] as Record<string, unknown> | undefined;
    const isMath = math !== undefined && recordedSingle === undefined;
    const ns = recordedSingle?.['Namespace'] ?? properties['Namespace'];
    const metric = recordedSingle?.['MetricName'] ?? properties['MetricName'];
    const input: DescribeAnomalyDetectorsCommandInput = isMath
      ? { AnomalyDetectorTypes: ['METRIC_MATH'] }
      : {
          AnomalyDetectorTypes: ['SINGLE_METRIC'],
          ...(typeof ns === 'string' && { Namespace: ns }),
          ...(typeof metric === 'string' && { MetricName: metric }),
        };
    const all: AnomalyDetector[] = [];
    let nextToken: string | undefined;
    do {
      const resp = await this.cloudWatchClient.send(
        new DescribeAnomalyDetectorsCommand({
          ...input,
          ...(nextToken && { NextToken: nextToken }),
        })
      );
      all.push(...(resp.AnomalyDetectors ?? []));
      nextToken = resp.NextToken;
    } while (nextToken);

    if (isMath) {
      const queries = math['MetricDataQueries'];
      return all.find((d) => leavesMatch(queries, d.MetricMathAnomalyDetector?.MetricDataQueries));
    }
    const stat = recordedSingle?.['Stat'] ?? properties['Stat'];
    const dims = recordedSingle?.['Dimensions'] ?? properties['Dimensions'];
    const account = recordedSingle?.['AccountId'];
    const matches = all.filter((d) => {
      const live = liveSingle(d);
      return (
        scalarText(live.Namespace) === scalarText(ns) &&
        scalarText(live.MetricName) === scalarText(metric) &&
        scalarText(live.Stat) === scalarText(stat) &&
        leavesMatch(dims ?? [], live.Dimensions ?? [])
      );
    });
    const noAccount = matches.find((d) => liveSingle(d).AccountId === undefined);
    if (account === undefined) {
      // A cross-account detector on the same metric is a different one: never record or serve its
      // AWS id as this one's.
      if (noAccount !== undefined || matches.length === 0) return noAccount;
      const caller = await callerAccount();
      return matches.find((d) => scalarText(liveSingle(d).AccountId) === caller);
    }
    const exact = matches.find((d) => scalarText(liveSingle(d).AccountId) === scalarText(account));
    if (exact !== undefined || noAccount === undefined) return exact;
    // An own-account detector may list without AccountId; it matches a declared account only if
    // that is the caller's.
    const caller = await callerAccount();
    return caller !== undefined && caller === scalarText(account) ? noAccount : undefined;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    // CloudFormation's physical id is the AWS id itself.
    if (input.knownPhysicalIdFromCloudFormation === true) {
      return {
        physicalId: input.knownPhysicalId,
        attributes: idAttributes(input.knownPhysicalId),
      };
    }
    const properties = input.properties;
    if (
      properties === undefined ||
      !descriptorAddressable(properties) ||
      containsIntrinsic(properties)
    ) {
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }
    const detector = await this.findDetector(properties);
    if (detector === undefined) return null;
    return {
      physicalId: input.knownPhysicalId,
      attributes: idAttributes(detector.AnomalyDetectorId),
    };
  }
}

function buildPutParams(
  properties: Record<string, unknown>,
  mask: MaskerFn
): PutAnomalyDetectorCommandInput {
  const params: PutAnomalyDetectorCommandInput = {};

  const single = properties['SingleMetricAnomalyDetector'] as
    | SingleMetricAnomalyDetector
    | undefined;
  if (single !== undefined) params.SingleMetricAnomalyDetector = single;

  const math = properties['MetricMathAnomalyDetector'] as MetricMathAnomalyDetector | undefined;
  if (math !== undefined) params.MetricMathAnomalyDetector = math;

  if (properties['Namespace'] !== undefined) params.Namespace = properties['Namespace'] as string;
  if (properties['MetricName'] !== undefined) {
    params.MetricName = properties['MetricName'] as string;
  }
  if (properties['Stat'] !== undefined) params.Stat = properties['Stat'] as string;
  if (properties['Dimensions'] !== undefined) {
    params.Dimensions = properties['Dimensions'] as Dimension[];
  }

  const configuration = properties['Configuration'] as Record<string, unknown> | undefined;
  if (configuration !== undefined) {
    const mapped: AnomalyDetectorConfiguration = {};
    // CFn spells it `MetricTimeZone`, the SDK `MetricTimezone`; the SDK silently drops the
    // miscased key.
    if (configuration['MetricTimeZone'] !== undefined) {
      mapped.MetricTimezone = configuration['MetricTimeZone'] as string;
    }
    const ranges = configuration['ExcludedTimeRanges'] as
      | Array<Record<string, unknown>>
      | undefined;
    if (ranges !== undefined) {
      mapped.ExcludedTimeRanges = ranges.map((r) => ({
        StartTime: toDate(r['StartTime'], mask),
        EndTime: toDate(r['EndTime'], mask),
      }));
    }
    copyTuning(configuration, mapped as Record<string, unknown>);
    params.Configuration = mapped;
  }

  const characteristics = properties['MetricCharacteristics'] as MetricCharacteristics | undefined;
  if (characteristics !== undefined) params.MetricCharacteristics = characteristics;

  return params;
}

function buildDeleteParams(properties: Record<string, unknown>): DeleteAnomalyDetectorCommandInput {
  const params: DeleteAnomalyDetectorCommandInput = {};

  const single = properties['SingleMetricAnomalyDetector'] as
    | SingleMetricAnomalyDetector
    | undefined;
  if (single !== undefined) params.SingleMetricAnomalyDetector = single;

  const math = properties['MetricMathAnomalyDetector'] as MetricMathAnomalyDetector | undefined;
  if (math !== undefined) params.MetricMathAnomalyDetector = math;

  if (properties['Namespace'] !== undefined) params.Namespace = properties['Namespace'] as string;
  if (properties['MetricName'] !== undefined) {
    params.MetricName = properties['MetricName'] as string;
  }
  if (properties['Stat'] !== undefined) params.Stat = properties['Stat'] as string;
  if (properties['Dimensions'] !== undefined) {
    params.Dimensions = properties['Dimensions'] as Dimension[];
  }

  return params;
}

function isDimensionList(value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    value.every((e) => typeof e === 'object' && e !== null && 'Name' in e && 'Value' in e)
  );
}
const byName = (list: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  [...list].sort((a, b) => String(a['Name']).localeCompare(String(b['Name'])));

function leavesMatch(recorded: unknown, live: unknown): boolean {
  if (recorded === undefined || recorded === null) return true;
  if (Array.isArray(recorded)) {
    if (!Array.isArray(live) || live.length !== recorded.length) return false;
    const [r, l] =
      isDimensionList(recorded) && isDimensionList(live)
        ? [byName(recorded), byName(live)]
        : [recorded, live as unknown[]];
    return r.every((entry, i) => leavesMatch(entry, l[i]));
  }
  if (typeof recorded === 'object') {
    if (typeof live !== 'object' || live === null) return false;
    return Object.entries(recorded as Record<string, unknown>).every(([k, v]) => {
      const at = (live as Record<string, unknown>)[k];
      if (at === undefined && OPTIONAL_QUERY_MEMBERS.has(k)) return true;
      return leavesMatch(v, at);
    });
  }
  return live !== undefined && live !== null && scalarText(recorded) === scalarText(live);
}

/** AWS may omit these metric-math query members when they hold the default. */
const OPTIONAL_QUERY_MEMBERS: ReadonlySet<string> = new Set([
  'Label',
  'Period',
  'ReturnData',
  'Unit',
]);

function scalarText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function projectOnto(recorded: unknown, live: unknown): unknown {
  if (Array.isArray(recorded) && Array.isArray(live)) {
    if (isDimensionList(recorded) && isDimensionList(live)) {
      return recorded.map((r) => {
        const hit = live.find((l) => String(l['Name']) === String(r['Name']));
        return hit === undefined ? undefined : { Name: hit['Name'], Value: hit['Value'] };
      });
    }
    return recorded.map((entry, i) => projectOnto(entry, live[i]));
  }
  if (
    typeof recorded === 'object' &&
    recorded !== null &&
    typeof live === 'object' &&
    live !== null
  ) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(recorded)) {
      const value = (live as Record<string, unknown>)[key];
      if (value !== undefined)
        out[key] = projectOnto((recorded as Record<string, unknown>)[key], value);
    }
    return out;
  }
  return live;
}

function rangeTime(live: Date | undefined, recorded: unknown): string | undefined {
  if (!(live instanceof Date)) return undefined;
  if (typeof recorded === 'string' && parseCfnTimestamp(recorded).getTime() === live.getTime()) {
    return recorded;
  }
  return live.toISOString().slice(0, 19);
}

function configurationOf(
  live: AnomalyDetectorConfiguration | undefined,
  recorded: unknown
): Record<string, unknown> {
  const rec = (recorded ?? {}) as Record<string, unknown>;
  const recRanges = Array.isArray(rec['ExcludedTimeRanges'])
    ? (rec['ExcludedTimeRanges'] as Array<Record<string, unknown>>)
    : [];
  const out: Record<string, unknown> = {};
  if (live?.MetricTimezone !== undefined) out['MetricTimeZone'] = live.MetricTimezone;
  const ranges = live?.ExcludedTimeRanges ?? [];
  if (ranges.length > 0 || rec['ExcludedTimeRanges'] !== undefined) {
    out['ExcludedTimeRanges'] = ranges.map((r, i) => ({
      StartTime: rangeTime(r.StartTime, recRanges[i]?.['StartTime']),
      EndTime: rangeTime(r.EndTime, recRanges[i]?.['EndTime']),
    }));
  }
  copyTuning(live as Record<string, unknown> | undefined, out);
  return out;
}

const TUNING_KEYS = ['AdaptationSpeed', 'OutlierFilteringStrength'] as const;
const copyTuning = (from: Record<string, unknown> | undefined, to: Record<string, unknown>): void =>
  TUNING_KEYS.forEach((k) => from?.[k] !== undefined && (to[k] = from[k]));

function declaredConfiguration(properties: Record<string, unknown>): Record<string, unknown> {
  const rec = (properties['Configuration'] ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (rec['MetricTimeZone'] !== undefined) out['MetricTimeZone'] = rec['MetricTimeZone'];
  if (Array.isArray(rec['ExcludedTimeRanges'])) {
    out['ExcludedTimeRanges'] = rec['ExcludedTimeRanges'];
  }
  copyTuning(rec, out);
  return out;
}

function sameConfiguration(read: unknown, declared: Record<string, unknown>): boolean {
  const r = (read ?? {}) as Record<string, unknown>;
  if (r['MetricTimeZone'] !== declared['MetricTimeZone']) return false;
  if (TUNING_KEYS.some((k) => r[k] !== declared[k])) return false;
  const instants = (v: unknown): string =>
    JSON.stringify(
      (Array.isArray(v) ? (v as Array<Record<string, unknown>>) : []).map((range) =>
        ['StartTime', 'EndTime'].map((k) =>
          typeof range[k] === 'string' ? parseCfnTimestamp(range[k]).getTime() : range[k]
        )
      )
    );
  return instants(r['ExcludedTimeRanges']) === instants(declared['ExcludedTimeRanges']);
}

function readbackOf(
  d: AnomalyDetector,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const single = liveSingle(d);
  if (properties['SingleMetricAnomalyDetector'] !== undefined) {
    out['SingleMetricAnomalyDetector'] = projectOnto(
      properties['SingleMetricAnomalyDetector'],
      single
    );
  }
  if (properties['MetricMathAnomalyDetector'] !== undefined) {
    out['MetricMathAnomalyDetector'] = projectOnto(
      properties['MetricMathAnomalyDetector'],
      d.MetricMathAnomalyDetector
    );
  }
  if (properties['Namespace'] !== undefined) out['Namespace'] = single.Namespace;
  if (properties['MetricName'] !== undefined) out['MetricName'] = single.MetricName;
  if (properties['Stat'] !== undefined) out['Stat'] = single.Stat;
  if (properties['Dimensions'] !== undefined) {
    out['Dimensions'] = projectOnto(properties['Dimensions'], single.Dimensions ?? []);
  }
  out['Configuration'] = configurationOf(d.Configuration, properties['Configuration']);
  if (d.MetricCharacteristics !== undefined) {
    out['MetricCharacteristics'] =
      d.MetricCharacteristics.PeriodicSpikes === undefined
        ? {}
        : { PeriodicSpikes: d.MetricCharacteristics.PeriodicSpikes };
  }
  return out;
}

/** CFn reads an offset-less `yyyy-MM-dd'T'HH:mm:ss` as UTC, not local time. */
function toDate(value: unknown, mask: MaskerFn): Date | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Date) return value;
  const parsed =
    typeof value === 'string'
      ? parseCfnTimestamp(value)
      : typeof value === 'number'
        ? new Date(value)
        : new Date(NaN);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Configuration.ExcludedTimeRanges contains an unparsable time value: ` +
        `${JSON.stringify(maskDeep(value, mask))}`
    );
  }
  return parsed;
}

function descriptorAddressable(properties: Record<string, unknown>): boolean {
  const descriptor = {
    Namespace: properties['Namespace'],
    MetricName: properties['MetricName'],
    Stat: properties['Stat'],
    Dimensions: properties['Dimensions'],
    SingleMetricAnomalyDetector: properties['SingleMetricAnomalyDetector'],
    MetricMathAnomalyDetector: properties['MetricMathAnomalyDetector'],
  };
  return !holdsSecretDerivedEntry(descriptor) && hasDescriptor(buildDeleteParams(properties));
}

function hasDescriptor(params: PutAnomalyDetectorCommandInput): boolean {
  return (
    params.SingleMetricAnomalyDetector !== undefined ||
    params.MetricMathAnomalyDetector !== undefined ||
    params.Namespace !== undefined ||
    params.MetricName !== undefined
  );
}
