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
 * go-to-k/cdkd#7538: what an `AWS::StepFunctions::StateMachine` update sends
 * for an `EncryptionConfiguration`, `LoggingConfiguration` or
 * `TracingConfiguration` the desired bag does not declare.
 *
 * A TEMPLATE that removes one sends nothing: `UpdateStateMachine` is
 * patch-style, and CloudFormation keeps all three live values on removal
 * (real CloudFormation A/B: a customer-managed key, logging level ALL with its
 * log group, and tracing enabled all stayed). So a record without one says
 * nothing about what AWS held before a failed deploy, and only a rollback
 * revert (`replayingState`) sends anything for an absent side — what AWS held
 * after the RESTORED record's deploy, read from its `observedProperties`
 * (`UpdateContext.restoredObservedProperties`, where `readCurrentState` always
 * emits all three):
 *
 * - the failed deploy declared nothing for it: it sent nothing, so there is
 *   nothing to put back;
 * - the snapshot holds a usable value: send it back;
 * - no snapshot (a record older than the capture), or an unusable / redacted
 *   value: send nothing and say so — `replayingState` alone never licenses
 *   changing the live setting.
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

/**
 * What a declared value sends: a template's, and a state record's on a
 * rollback revert (its record is a template recorded earlier). A level-less
 * `LoggingConfiguration` block sends level OFF (go-to-k/cdkd#7712).
 */
const MAPPERS: Mappers = {
  EncryptionConfiguration: mapEncryptionConfiguration,
  LoggingConfiguration: mapDeclaredLoggingConfiguration,
  TracingConfiguration: mapTracingConfiguration,
};

/**
 * What a `cdkd drift --revert` bag sends: an AWS readback, whose level-less
 * `LoggingConfiguration` is the `readCurrentState` placeholder and sends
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

/**
 * The SDK payload `update()` sends for `key`.
 *
 * @returns the declared value when the desired bag declares one; otherwise,
 *   on a rollback revert of a failed deploy that declared one, the observed
 *   pre-deploy value; otherwise `undefined` (send nothing, AWS keeps it).
 * @param desiredFromAwsReadback - `UpdateContext.desiredFromAwsReadback`: the
 *   bag is a `drift --revert` readback, read through {@link READBACK_MAPPERS}.
 */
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
  // A template removal, a `readCurrentState` placeholder round-trip, or a
  // failed record that declared nothing: AWS keeps the live value. The failed
  // record is a template's, so a level-less logging block there DID send
  // (level OFF, #7712) and counts as declared.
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
 * A rollback revert to a record whose logging block declares no `Level`: what
 * AWS held after that record's deploy, from its observed snapshot, when usable.
 * A binary before go-to-k/cdkd#7712 sent nothing for such a block and kept the
 * old level, so OFF (what the template means now) would not put back what that
 * deploy left; the snapshot says which. Without a usable one the declared OFF
 * stands. A block that declares `Level` replays as declared.
 */
function restoredLevelLessLogging(
  declared: unknown,
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined
): LoggingConfiguration | undefined {
  // Only a declared level-less block: one declaring Level replays as declared,
  // and an absent or `{}` block declares nothing (the restore arm owns it).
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

/** `{ Type }`, plus the key a customer-managed key needs. */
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
 * `{ Level, IncludeExecutionData?, Destinations? }`. A level other than OFF
 * needs a log group (AWS refuses one without), so it takes a non-empty list of
 * `CloudWatchLogsLogGroup.LogGroupArn`s; OFF with none sends `destinations: []`
 * so the failed deploy's log group goes too.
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

/**
 * The refusals a restored value can draw when it names something gone or
 * unusable. Not `ValidationException`: a definition or role refusal shares it,
 * and dropping the restored configs would only repeat it under a wrong warning.
 * A transient log-destination refusal (#2783) is not expected here: the
 * rollback reverts the state machine before its role's policy.
 */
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

/**
 * After AWS refused a revert's `UpdateStateMachine`: the same configs minus
 * those restored from the snapshot (not declared by the desired bag), to send
 * once more, or `undefined` to rethrow — not a revert, nothing restored, or a
 * refusal a restored value cannot cause. A snapshot can name a log group or a
 * key that the restored record's own deploy removed (the removal kept the
 * config live, as CloudFormation does), so the revert keeps the live value
 * for those, with the same warning as having no snapshot.
 *
 * A declared level-less logging block whose snapshot was sent instead
 * (`restoredLevelLessLogging`) is sent once more as DECLARED (level OFF): the
 * snapshot may name a log group a later deploy removed, and the declared value
 * is what the restored template means (go-to-k/cdkd#7712).
 */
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
