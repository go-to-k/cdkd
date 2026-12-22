import { confirmRecordedIdentity } from '../recorded-identity-read.js';
import { RecordedIdentityError } from '../recorded-identity.js';
import {
  LightsailClient,
  PutAlarmCommand,
  GetAlarmsCommand,
  DeleteAlarmCommand,
  type Alarm,
  type PutAlarmCommandInput,
  type MetricName,
  type ComparisonOperator,
  type TreatMissingData,
  type ContactProtocol,
  type AlarmState,
} from '@aws-sdk/client-lightsail';
import { getLogger } from '../../utils/logger.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { generatedNameFor } from '../resource-name.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { definedAttributes } from '../attribute-map.js';
import { coerceCfnBoolean } from '../config-shape.js';
import { injectiveKey } from '../../state/record-keys.js';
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
import {
  isThrottlingError,
  markNonRetryable,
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

const READBACK_KEYS: readonly string[] = [
  'AlarmName',
  'ComparisonOperator',
  'ContactProtocols',
  'DatapointsToAlarm',
  'EvaluationPeriods',
  'MetricName',
  'MonitoredResourceName',
  'NotificationEnabled',
  'NotificationTriggers',
  'Threshold',
  'TreatMissingData',
];

export type LightsailAlarmApi = 'PutAlarm' | 'GetAlarms' | 'DeleteAlarm';

const AWS_BUCKETS: Record<LightsailAlarmApi, { size: number; refillPerSecond: number }> = {
  PutAlarm: { size: 3, refillPerSecond: 1 },
  DeleteAlarm: { size: 3, refillPerSecond: 1 },
  GetAlarms: { size: 5, refillPerSecond: 1 },
};

/**
 * Starts one token short and refills slower than AWS's bucket, leaving room for calls made outside
 * cdkd.
 */
export class LightsailTokenBucket {
  private tokens: number;
  private last: number;
  private readonly size: number;
  private readonly refillPerSecond: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    size: number,
    refillPerSecond: number,
    now: () => number = () => Date.now(),
    sleep: (ms: number) => Promise<void> = (ms) => deadlineSleep(ms)
  ) {
    this.size = size;
    this.refillPerSecond = refillPerSecond;
    this.now = now;
    this.sleep = sleep;
    this.tokens = size;
    this.last = now();
  }

  async take(): Promise<void> {
    for (;;) {
      const now = this.now();
      this.tokens = Math.min(
        this.size,
        this.tokens + ((now - this.last) / 1000) * this.refillPerSecond
      );
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(Math.ceil(((1 - this.tokens) / this.refillPerSecond) * 1000));
    }
  }
}

const buckets = new Map<string, LightsailTokenBucket>();

export function bucketFor(region: string, api: LightsailAlarmApi): LightsailTokenBucket {
  const key = injectiveKey(region, api);
  let bucket = buckets.get(key);
  if (bucket === undefined) {
    const aws = AWS_BUCKETS[api];
    bucket = new LightsailTokenBucket(Math.max(1, aws.size - 1), aws.refillPerSecond * 0.9);
    buckets.set(key, bucket);
  }
  return bucket;
}

export function resetLightsailTokenBuckets(): void {
  buckets.clear();
}

/** PutAlarm overwrites a taken name, so the type must stay in NAME_ADOPTING_SDK_CREATE_TYPES. */
export class LightsailAlarmProvider implements ResourceProvider {
  private client?: LightsailClient;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('LightsailAlarmProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lightsail::Alarm',
      new Set([
        'AlarmName',
        'MonitoredResourceName',
        'MetricName',
        'ComparisonOperator',
        'EvaluationPeriods',
        'Threshold',
        'DatapointsToAlarm',
        'TreatMissingData',
        'ContactProtocols',
        'NotificationTriggers',
        'NotificationEnabled',
      ]),
    ],
  ]);

  throttleDelaysMs: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 20_000];

  throttleJitter: () => number = () => Math.random();

  throttleSleep: (ms: number) => Promise<void> = (ms) => deadlineSleep(ms);

  takeToken: (region: string, api: LightsailAlarmApi) => Promise<void> = (region, api) =>
    bucketFor(region, api).take();

  getClient(): LightsailClient {
    // maxAttempts 1: SDK retries would resend outside the token bucket; send() owns every retry.
    // Every call here is safe to resend.
    this.client ??= new LightsailClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
      maxAttempts: 1,
    });
    return this.client;
  }

  private async send<T>(
    api: LightsailAlarmApi,
    logicalId: string,
    call: (client: LightsailClient) => Promise<T>
  ): Promise<T> {
    const client = this.getClient();
    const region = await client.config.region();
    let lastRefusal: unknown;
    for (let retry = 0; ; retry++) {
      await this.takeToken(region, api);
      throwIfDeadlineExpired(lastRefusal);
      try {
        return await call(client);
      } catch (error) {
        const ceiling = this.throttleDelaysMs[retry];
        if (ceiling === undefined || !isThrottlingError(error)) throw error;
        lastRefusal = error;
        const delay = Math.round(ceiling / 2 + (this.throttleJitter() * ceiling) / 2);
        this.logger.debug(
          safeMsg`${api} for ${logicalId} was throttled; retrying in ${delay}ms (retry ${retry + 1}/${this.throttleDelaysMs.length})`
        );
        await deadlineRetrySleep(delay, error, (ms) => this.throttleSleep(ms));
      }
    }
  }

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

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { alarmName: string; input: PutAlarmCommandInput } {
    const alarmName =
      (properties['AlarmName'] as string | undefined) ||
      (this.generatedCreateName(resourceType, logicalId, properties) as string);
    const input = this.buildPutAlarmInput(logicalId, alarmName, properties);
    return { alarmName, input };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(safeMsg`Creating Lightsail alarm ${logicalId}`);
    const { alarmName, input } = this.createPreflight(logicalId, resourceType, properties, context);
    const mask = maskerOrIdentity(context?.maskSecrets);
    try {
      await this.send('PutAlarm', logicalId, (client) => client.send(new PutAlarmCommand(input)));
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Lightsail alarm ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
    return {
      physicalId: alarmName,
      attributes: await this.readAttributesAfterWrite(alarmName, logicalId, mask, 'create'),
    };
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(safeMsg`Updating Lightsail alarm ${logicalId}: ${physicalId}`);
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);

    const input = this.buildPutAlarmInput(logicalId, physicalId, properties);
    try {
      await this.send('PutAlarm', logicalId, (client) => client.send(new PutAlarmCommand(input)));
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Lightsail alarm ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
    // Omit `attributes` on an empty read: the map replaces the record, so `{}` erases the recorded
    // AlarmArn and State.
    const attributes = await this.readAttributesAfterWrite(physicalId, logicalId, mask, 'update');
    return {
      physicalId,
      wasReplaced: false,
      ...(Object.keys(attributes).length > 0 && { attributes }),
    };
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(safeMsg`Deleting Lightsail alarm ${logicalId}: ${physicalId}`);
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-delete'
    );
    let sawAlarm = false;
    try {
      await confirmRecordedIdentity({
        label: 'Lightsail alarm',
        permission: 'lightsail:GetAlarms',
        resourceType,
        logicalId,
        physicalId,
        context,
        read: () =>
          this.send('GetAlarms', logicalId, (client) =>
            client.send(new GetAlarmsCommand({ alarmName: physicalId }))
          ),
        // GetAlarms can lag a create, so an empty first list proves nothing: the delete decides.
        // After another alarm was read, it does not confirm ours.
        identityOf: ({ alarms }) => {
          const live = alarms?.find((alarm) => alarm.name === physicalId);
          if (live === undefined && !sawAlarm)
            return context?.recordedAttributes?.['AlarmArn'] as string;
          sawAlarm = true;
          return live?.arn;
        },
      });
      await this.send('DeleteAlarm', logicalId, (client) =>
        client.send(new DeleteAlarmCommand({ alarmName: physicalId }))
      );
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      if (this.isNotFound(error)) {
        assertRegionMatch(
          await this.getClient().config.region(),
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(safeMsg`Lightsail alarm ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Lightsail alarm ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found above means gone; the wrap must not read as already deleted to
      // the delete classifiers.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /**
   * A failed read must not fail the create or update, which would leave a live alarm with no state
   * record.
   */
  private async readAttributesAfterWrite(
    alarmName: string,
    logicalId: string,
    mask: MaskerFn,
    operation: 'create' | 'update'
  ): Promise<Record<string, unknown>> {
    try {
      const alarm = await this.getAlarm(alarmName, logicalId);
      if (alarm === undefined) {
        this.logger.debug(
          mask(
            safeMsg`GetAlarms listed no Lightsail alarm ${alarmName} right after the ${operation}; no attributes read`
          )
        );
      }
      return definedAttributes({ AlarmArn: alarm?.arn, State: alarm?.state });
    } catch (error) {
      this.logger.warn(
        mask(
          operation === 'create'
            ? safeMsg`Could not read Lightsail alarm ${alarmName} back after creating it (${describeAwsFailure(error).summary}); its AlarmArn and State are read again when needed`
            : safeMsg`Could not read Lightsail alarm ${alarmName} back after updating it (${describeAwsFailure(error).summary}); the recorded AlarmArn and State are kept, State as of the last read`
        )
      );
      return {};
    }
  }

  private async getAlarm(alarmName: string, logicalId: string): Promise<Alarm | undefined> {
    try {
      const resp = await this.send('GetAlarms', logicalId, (client) =>
        client.send(new GetAlarmsCommand({ alarmName }))
      );
      return resp.alarms?.find((alarm) => alarm.name === alarmName);
    } catch (error) {
      if (this.isNotFound(error)) return undefined;
      throw error;
    }
  }

  private buildPutAlarmInput(
    logicalId: string,
    alarmName: string,
    properties: Record<string, unknown>
  ): PutAlarmCommandInput {
    const input: PutAlarmCommandInput = {
      alarmName,
      metricName: properties['MetricName'] as MetricName,
      monitoredResourceName: properties['MonitoredResourceName'] as string,
      comparisonOperator: properties['ComparisonOperator'] as ComparisonOperator,
      threshold: Number(properties['Threshold']),
      evaluationPeriods: Number(properties['EvaluationPeriods']),
    };
    if (properties['DatapointsToAlarm'] != null) {
      input.datapointsToAlarm = Number(properties['DatapointsToAlarm']);
    }
    if (properties['TreatMissingData'] != null) {
      input.treatMissingData = properties['TreatMissingData'] as TreatMissingData;
    }
    if (properties['ContactProtocols'] != null) {
      input.contactProtocols = properties['ContactProtocols'] as ContactProtocol[];
    }
    if (properties['NotificationTriggers'] != null) {
      input.notificationTriggers = properties['NotificationTriggers'] as AlarmState[];
    }
    if (properties['NotificationEnabled'] != null) {
      const enabled = coerceCfnBoolean(properties['NotificationEnabled']);
      if (enabled === undefined) {
        throw markNonRetryable(
          new ProvisioningError(
            `Lightsail alarm ${logicalId}: NotificationEnabled must be true or false`,
            'AWS::Lightsail::Alarm',
            logicalId
          )
        );
      }
      input.notificationEnabled = enabled;
    }
    return input;
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const alarm = await this.getAlarm(physicalId, logicalId);
    if (!alarm) return RESOURCE_NOT_FOUND;
    const result: Record<string, unknown> = {};
    if (alarm.name !== undefined) result['AlarmName'] = alarm.name;
    if (alarm.monitoredResourceInfo?.name !== undefined) {
      result['MonitoredResourceName'] = alarm.monitoredResourceInfo.name;
    }
    if (alarm.metricName !== undefined) result['MetricName'] = alarm.metricName;
    if (alarm.comparisonOperator !== undefined) {
      result['ComparisonOperator'] = alarm.comparisonOperator;
    }
    if (alarm.evaluationPeriods !== undefined) {
      result['EvaluationPeriods'] = alarm.evaluationPeriods;
    }
    if (alarm.threshold !== undefined) result['Threshold'] = alarm.threshold;
    if (alarm.datapointsToAlarm !== undefined)
      result['DatapointsToAlarm'] = alarm.datapointsToAlarm;
    if (alarm.treatMissingData !== undefined) result['TreatMissingData'] = alarm.treatMissingData;
    if (alarm.contactProtocols !== undefined) {
      result['ContactProtocols'] = [...alarm.contactProtocols];
    }
    if (alarm.notificationTriggers !== undefined) {
      result['NotificationTriggers'] = [...alarm.notificationTriggers];
    }
    if (alarm.notificationEnabled !== undefined) {
      result['NotificationEnabled'] = alarm.notificationEnabled;
    }
    return result;
  }

  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['AlarmName']) return undefined;
    return generatedNameFor('AWS::Lightsail::Alarm', logicalId);
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'AlarmName');
    if (!explicit) return null;
    const alarm = await this.getAlarm(explicit, input.logicalId);
    return alarm
      ? {
          physicalId: explicit,
          attributes: definedAttributes({ AlarmArn: alarm.arn, State: alarm.state }),
        }
      : null;
  }

  private isNotFound(err: unknown): boolean {
    return err instanceof Error && err.name === 'NotFoundException';
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lightsail::Alarm') return undefined;
    if (!/^[\w-]+$/.test(physicalId)) return undefined;
    return readAbsenceInRegion(
      this.getClient(),
      context.expectedRegion,
      async () => {
        const { alarms } = await this.send('GetAlarms', physicalId, (client) =>
          client.send(new GetAlarmsCommand({ alarmName: physicalId }))
        );
        if (!Array.isArray(alarms)) return undefined;
        if (alarms.length === 0) return true;
        return alarms.some((alarm) => alarm.name === physicalId) ? false : undefined;
      },
      (error) => this.isNotFound(error)
    );
  }
}
