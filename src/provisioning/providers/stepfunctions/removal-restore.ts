import type {
  EncryptionConfiguration,
  LoggingConfiguration,
  TracingConfiguration,
} from '@aws-sdk/client-sfn';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import {
  mapDeclaredLoggingConfiguration,
  mapEncryptionConfiguration,
  mapLoggingConfiguration,
  mapTracingConfiguration,
} from './shared.js';

/**
 * UpdateStateMachine keeps omitted configs, as CFn does on removal; only a rollback revert
 * restores observed values.
 */

export type ConfigKey = 'EncryptionConfiguration' | 'LoggingConfiguration' | 'TracingConfiguration';

type SdkConfig<K extends ConfigKey> = K extends 'EncryptionConfiguration'
  ? EncryptionConfiguration
  : K extends 'LoggingConfiguration'
    ? LoggingConfiguration
    : TracingConfiguration;

const ENCRYPTION_TYPES: ReadonlySet<string> = new Set([
  'AWS_OWNED_KEY',
  'CUSTOMER_MANAGED_KMS_KEY',
]);
const LOG_LEVELS: ReadonlySet<string> = new Set(['ALL', 'ERROR', 'FATAL', 'OFF']);

type Mappers = { [K in ConfigKey]: (value: unknown) => SdkConfig<K> | undefined };

const MAPPERS: Mappers = {
  EncryptionConfiguration: mapEncryptionConfiguration,
  LoggingConfiguration: mapDeclaredLoggingConfiguration,
  TracingConfiguration: mapTracingConfiguration,
};

/**
 * In a `drift --revert` readback a level-less LoggingConfiguration is a placeholder and must send
 * nothing.
 */
const READBACK_MAPPERS: Mappers = {
  ...MAPPERS,
  LoggingConfiguration: mapLoggingConfiguration,
};

const RESTORERS: { [K in ConfigKey]: (observed: unknown) => SdkConfig<K> | undefined } = {
  EncryptionConfiguration: restorableEncryption,
  LoggingConfiguration: restorableLogging,
  TracingConfiguration: restorableTracing,
};

export function configToSend<K extends ConfigKey>(
  key: K,
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  replay:
    | {
        restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
        warn: (message: string) => void;
        stateMachineArn: string;
      }
    | undefined,
  desiredFromAwsReadback = false
): SdkConfig<K> | undefined {
  const map = MAPPERS[key] as (value: unknown) => SdkConfig<K> | undefined;
  const mapDesired = (desiredFromAwsReadback ? READBACK_MAPPERS : MAPPERS)[key] as (
    value: unknown
  ) => SdkConfig<K> | undefined;
  const declared = mapDesired(properties[key]);
  if (declared !== undefined) {
    const observedLevelLess =
      replay !== undefined && key === 'LoggingConfiguration'
        ? restoredLevelLessLogging(properties[key], replay.restoredObservedProperties)
        : undefined;
    return (observedLevelLess as SdkConfig<K> | undefined) ?? declared;
  }
  if (replay === undefined || map(previousProperties[key]) === undefined) return undefined;
  const observed = replay.restoredObservedProperties?.[key];
  const restore = RESTORERS[key] as (observed: unknown) => SdkConfig<K> | undefined;
  const restored =
    observed === undefined || isRedactedRecordedValue(observed) ? undefined : restore(observed);
  if (restored !== undefined) return restored;
  replay.warn(
    `Step Functions state machine ${replay.stateMachineArn}: the restored template declares no ` +
      `${key} and cdkd recorded no usable pre-deploy reading of it, so the live ${key} the ` +
      `failed deploy applied stays. Declare ${key} to set it.`
  );
  return undefined;
}

/**
 * Older binaries kept the live level for a level-less block, so prefer the observed snapshot over
 * OFF.
 */
function restoredLevelLessLogging(
  declared: unknown,
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined
): LoggingConfiguration | undefined {
  if (mapLoggingConfiguration(declared) !== undefined) return undefined;
  if (mapDeclaredLoggingConfiguration(declared) === undefined) return undefined;
  const observed = restoredObservedProperties?.['LoggingConfiguration'];
  if (observed === undefined || isRedactedRecordedValue(observed)) return undefined;
  return restorableLogging(observed);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function restorableEncryption(observed: unknown): EncryptionConfiguration | undefined {
  const cfg = asRecord(observed);
  const type = cfg?.['Type'];
  if (typeof type !== 'string' || !ENCRYPTION_TYPES.has(type)) return undefined;
  if (type === 'AWS_OWNED_KEY') return { type };
  const kmsKeyId = cfg?.['KmsKeyId'];
  if (typeof kmsKeyId !== 'string' || kmsKeyId === '') return undefined;
  const reuse = cfg?.['KmsDataKeyReusePeriodSeconds'];
  return {
    type: 'CUSTOMER_MANAGED_KMS_KEY',
    kmsKeyId,
    ...(typeof reuse === 'number' && { kmsDataKeyReusePeriodSeconds: reuse }),
  };
}

/**
 * AWS refuses a level other than OFF without a log group; OFF with `destinations: []` removes the
 * current one.
 */
function restorableLogging(observed: unknown): LoggingConfiguration | undefined {
  const cfg = asRecord(observed);
  const level = cfg?.['Level'];
  if (typeof level !== 'string' || !LOG_LEVELS.has(level)) return undefined;
  const include = cfg?.['IncludeExecutionData'];
  if (include !== undefined && typeof include !== 'boolean') return undefined;
  const rawDestinations = cfg?.['Destinations'];
  if (rawDestinations !== undefined && !Array.isArray(rawDestinations)) return undefined;
  const destinations: NonNullable<LoggingConfiguration['destinations']> = [];
  for (const entry of rawDestinations ?? []) {
    const arn = asRecord(asRecord(entry)?.['CloudWatchLogsLogGroup'])?.['LogGroupArn'];
    if (typeof arn !== 'string' || arn === '') return undefined;
    destinations.push({ cloudWatchLogsLogGroup: { logGroupArn: arn } });
  }
  if (level !== 'OFF' && destinations.length === 0) return undefined;
  return {
    level: level as LoggingConfiguration['level'],
    includeExecutionData: include ?? false,
    destinations,
  };
}

function restorableTracing(observed: unknown): TracingConfiguration | undefined {
  const enabled = asRecord(observed)?.['Enabled'];
  return typeof enabled === 'boolean' ? { enabled } : undefined;
}

/** No `ValidationException` here: definition and role refusals share it. */
const RESTORE_REFUSALS: ReadonlySet<string> = new Set([
  'InvalidLoggingConfiguration',
  'InvalidEncryptionConfiguration',
  'KmsAccessDeniedException',
  'KmsInvalidStateException',
]);

const SDK_KEYS: Record<
  ConfigKey,
  'encryptionConfiguration' | 'loggingConfiguration' | 'tracingConfiguration'
> = {
  EncryptionConfiguration: 'encryptionConfiguration',
  LoggingConfiguration: 'loggingConfiguration',
  TracingConfiguration: 'tracingConfiguration',
};

export function withoutRestored<T extends Partial<Record<(typeof SDK_KEYS)[ConfigKey], unknown>>>(
  sent: T,
  properties: Readonly<Record<string, unknown>>,
  error: unknown,
  replay:
    | {
        warn: (message: string) => void;
        stateMachineArn: string;
        restoredObservedProperties?: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined
): T | undefined {
  if (replay === undefined) return undefined;
  const name = error instanceof Error ? error.name : undefined;
  if (name === undefined || !RESTORE_REFUSALS.has(name)) return undefined;
  const restored = (Object.keys(SDK_KEYS) as ConfigKey[]).filter(
    (key) => sent[SDK_KEYS[key]] !== undefined && MAPPERS[key](properties[key]) === undefined
  );
  const levelLessRestored =
    sent.loggingConfiguration !== undefined &&
    restoredLevelLessLogging(
      properties['LoggingConfiguration'],
      replay.restoredObservedProperties
    ) !== undefined;
  if (restored.length === 0 && !levelLessRestored) return undefined;
  const kept = { ...sent };
  if (levelLessRestored) {
    (kept as Record<string, unknown>)['loggingConfiguration'] = mapDeclaredLoggingConfiguration(
      properties['LoggingConfiguration']
    );
    replay.warn(
      `Step Functions state machine ${replay.stateMachineArn}: AWS refused the pre-deploy ` +
        `LoggingConfiguration cdkd recorded (${name}), so the restored template's ` +
        `LoggingConfiguration is sent as declared, at level OFF.`
    );
  }
  for (const key of restored) {
    delete kept[SDK_KEYS[key]];
    replay.warn(
      `Step Functions state machine ${replay.stateMachineArn}: AWS refused the pre-deploy ${key} ` +
        `cdkd recorded (${name}), so the live ${key} the failed deploy applied stays. ` +
        `Declare ${key} to set it.`
    );
  }
  return kept;
}
