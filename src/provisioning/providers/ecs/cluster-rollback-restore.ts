import type {
  ClusterConfiguration,
  ClusterServiceConnectDefaultsRequest,
  ClusterSetting,
} from '@aws-sdk/client-ecs';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pascalToCamelCaseKeys } from '../agentcore-case-convert.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7505 / #7507: what a rollback revert sends for a cluster
 * member the RESTORED record does not declare.
 *
 * A template that removes `ClusterSettings`, `Configuration` or
 * `ServiceConnectDefaults` sends nothing (CloudFormation keeps the live value),
 * so a record without the member says nothing about whether the cluster held
 * one before the failed deploy. The revert therefore reads the restored
 * record's `observedProperties` (`UpdateContext.restoredObservedProperties`,
 * what AWS held after that record's deploy):
 *
 * - the snapshot holds a usable value: send it back;
 * - the snapshot is there without the member: the cluster had none, so reset
 *   it (settings `[]`, namespace `''`, empty configuration members, which ECS
 *   reads back as the unconfigured cluster's behavior: measured, exec logging
 *   `DEFAULT` and no managed-storage key);
 * - no snapshot, or an unusable value: keep what the failed deploy applied and
 *   say so. A value holding cdkd's own redaction (`***`, a `{{resolve:...}}`
 *   expression) is unusable: sent, it would rewrite the live value to text
 *   that names nothing. `replayingState` alone never licenses removing a live value.
 *
 * `undefined` from each reader means "send nothing for this member".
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

/** The settings to send for a `ClusterSettings` the restored record lacks. */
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

/** The namespace to send for a `ServiceConnectDefaults` the restored record lacks. */
export function restoredServiceConnectDefaults(
  replay: ClusterRollbackRestore
): ClusterServiceConnectDefaultsRequest | undefined {
  const snapshot = replay.restoredObservedProperties;
  if (snapshot === undefined) {
    keepWarning(replay, 'ServiceConnectDefaults');
    return undefined;
  }
  const observed = snapshot['ServiceConnectDefaults'];
  // AWS's documented "clear the default namespace" sentinel.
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

/**
 * The configuration to send on a rollback revert, member by member: a member
 * the restored record declares is sent as declared; one it lacks while the
 * failed deploy's record held it is restored from the snapshot (reset when the
 * snapshot shows none, kept when there is no usable reading). An omitted
 * member keeps its live value, so a member neither side declares is left out.
 */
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
