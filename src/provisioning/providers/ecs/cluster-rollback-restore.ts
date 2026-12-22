import type {
  ClusterConfiguration,
  ClusterServiceConnectDefaultsRequest,
  ClusterSetting,
} from '@aws-sdk/client-ecs';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pascalToCamelCaseKeys } from '../agentcore-case-convert.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * A value holding cdkd redaction (`***`, `{{resolve:...}}`) is unusable: sending it would
 * overwrite the live value.
 */
export interface ClusterRollbackRestore {
  readonly restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  readonly log: MaskedLogSinks;
  readonly logicalId: string;
}

const CONFIGURATION_MEMBERS = [
  'ExecuteCommandConfiguration',
  'ManagedStorageConfiguration',
] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const keepWarning = (replay: ClusterRollbackRestore, member: string): void => {
  replay.log.warn(
    `ECS cluster ${replay.logicalId}: the restored template declares no ${member} and cdkd recorded no usable pre-deploy reading of it, so the ${member} the failed deploy applied stays. Declare ${member} to set it.`
  );
};

export function restoredClusterSettings(
  replay: ClusterRollbackRestore
): ClusterSetting[] | undefined {
  const snapshot = replay.restoredObservedProperties;
  if (snapshot === undefined) {
    keepWarning(replay, 'ClusterSettings');
    return undefined;
  }
  const observed = snapshot['ClusterSettings'];
  if (observed === undefined) return [];
  if (
    !Array.isArray(observed) ||
    isRedactedRecordedValue(observed) ||
    !observed.every(
      (s) => isPlainObject(s) && typeof s['Name'] === 'string' && typeof s['Value'] === 'string'
    )
  ) {
    keepWarning(replay, 'ClusterSettings');
    return undefined;
  }
  return (observed as Array<Record<string, string>>).map((s) => ({
    name: s['Name'] as ClusterSetting['name'],
    value: s['Value'],
  }));
}

export function restoredServiceConnectDefaults(
  replay: ClusterRollbackRestore
): ClusterServiceConnectDefaultsRequest | undefined {
  const snapshot = replay.restoredObservedProperties;
  if (snapshot === undefined) {
    keepWarning(replay, 'ServiceConnectDefaults');
    return undefined;
  }
  const observed = snapshot['ServiceConnectDefaults'];
  // `namespace: ''` is AWS's sentinel to clear the default namespace.
  if (observed === undefined) return { namespace: '' };
  if (
    !isPlainObject(observed) ||
    typeof observed['Namespace'] !== 'string' ||
    isRedactedRecordedValue(observed)
  ) {
    keepWarning(replay, 'ServiceConnectDefaults');
    return undefined;
  }
  return { namespace: observed['Namespace'] };
}

export function restoredClusterConfiguration(
  desired: unknown,
  previous: unknown,
  replay: ClusterRollbackRestore
): ClusterConfiguration | undefined {
  const desiredBag = isPlainObject(desired) ? desired : {};
  const previousBag = isPlainObject(previous) ? previous : {};
  const snapshot = replay.restoredObservedProperties;
  const observedConfiguration = snapshot?.['Configuration'];
  const out: Record<string, unknown> = {};
  for (const member of CONFIGURATION_MEMBERS) {
    if (desiredBag[member] != null) {
      out[member] = desiredBag[member];
      continue;
    }
    if (previousBag[member] == null) continue;
    if (snapshot === undefined) {
      keepWarning(replay, `Configuration.${member}`);
      continue;
    }
    if (observedConfiguration === undefined) {
      out[member] = {};
      continue;
    }
    if (!isPlainObject(observedConfiguration)) {
      keepWarning(replay, `Configuration.${member}`);
      continue;
    }
    const observed = observedConfiguration[member];
    if (observed === undefined) out[member] = {};
    else if (isPlainObject(observed) && !isRedactedRecordedValue(observed)) out[member] = observed;
    else keepWarning(replay, `Configuration.${member}`);
  }
  if (Object.keys(out).length === 0) return undefined;
  return pascalToCamelCaseKeys(out) as ClusterConfiguration;
}
