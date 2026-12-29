import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import { coerceCfnBoolean, configBooleanRefusal } from '../../config-shape.js';
import { replicaSettingRefusals } from '../../dynamodb-replica-settings.js';
import { asRecord } from './capacity.js';
import { deepEqual } from './gsi-diff.js';
import { capacityRemovalRefusal } from './capacity-removal.js';

export function refuseMalformedReplicaTags(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): Map<Record<string, unknown>, CfnTagEntry[]> {
  const tagsByReplica = new Map<Record<string, unknown>, CfnTagEntry[]>();
  const replicas = properties['Replicas'];
  if (!Array.isArray(replicas)) return tagsByReplica;
  replicas.forEach((entry: unknown, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return;
    const replica = entry as Record<string, unknown>;
    tagsByReplica.set(
      replica,
      refuseMalformedDesiredTags(
        replica['Tags'],
        resourceType,
        logicalId,
        physicalId,
        `Replicas[${index}].Tags`
      )
    );
  });
  return tagsByReplica;
}

export const DISASSOCIATION_PROTECTION_KEY = 'DisassociationProtectionEnabled';

/**
 * With one replica, DynamoDB answers DisassociationProtectionEnabled=false with HTTP 500. An
 * unchanged false is not refused.
 */
export function disassociationProtectionRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  logicalId: string
): string | undefined {
  const replicas = properties['Replicas'];
  if (!Array.isArray(replicas)) return undefined;
  const malformed: string[] = [];
  const singleRegion: string[] = [];
  const multiRegion = isMultiRegionReplicaSet(properties);
  replicas.forEach((entry: unknown, index) => {
    const replica = asRecord(entry);
    if (replica === undefined) return;
    const refusal = configBooleanRefusal(
      replica,
      DISASSOCIATION_PROTECTION_KEY,
      `Replicas[${index}]`
    );
    if (refusal !== undefined) {
      malformed.push(refusal);
      return;
    }
    const declared = readReplicaDisassociationProtection(replica);
    if (declared === undefined || multiRegion) return;
    const region = replica['Region'];
    const previous =
      previousProperties === undefined || typeof region !== 'string'
        ? undefined
        : readReplicaDisassociationProtection(localReplicaEntry(previousProperties, region));
    if (declared === false && declared !== previous)
      singleRegion.push(`Replicas[${index}].${DISASSOCIATION_PROTECTION_KEY}`);
  });
  const parts: string[] = [];
  if (malformed.length > 0) {
    parts.push(
      `${malformed.join('; ')}. That replica's disassociation protection is left as it is.`
    );
  }
  if (singleRegion.length > 0) {
    parts.push(
      `${singleRegion.join(', ')} is applied by DynamoDB only to a replica of a multi-Region ` +
        "(MREC) global table, and this table's Replicas name a single Region, so cdkd does not send it. " +
        `Remove ${DISASSOCIATION_PROTECTION_KEY}, or add a replica in another Region.`
    );
  }
  if (parts.length === 0) return undefined;
  return `AWS::DynamoDB::GlobalTable ${logicalId}: ${parts.join(' ')}`;
}

export function isMultiRegionReplicaSet(properties: Record<string, unknown>): boolean {
  const replicas = properties['Replicas'];
  if (!Array.isArray(replicas)) return false;
  const regions = new Set<string>();
  for (const entry of replicas) {
    const region = asRecord(entry)?.['Region'];
    if (typeof region === 'string' && region !== '') regions.add(region);
  }
  return regions.size > 1;
}

export function readReplicaDisassociationProtection(
  replica: Record<string, unknown> | undefined
): boolean | undefined {
  return coerceCfnBoolean(replica?.[DISASSOCIATION_PROTECTION_KEY]);
}

export const REPLICA_DRIFT_DEFAULTS: ReadonlyArray<readonly [string, (value: unknown) => boolean]> =
  [
    ['TableClass', (v) => v === 'STANDARD'],
    ['DeletionProtectionEnabled', (v) => v === false],
    ['ContributorInsightsSpecification', (v) => isExactly(v, { Enabled: false })],
    [
      'PointInTimeRecoverySpecification',
      (v) => isExactly(v, { PointInTimeRecoveryEnabled: false }),
    ],
    ['Tags', (v) => Array.isArray(v) && v.length === 0],
  ];

export function isReplicaDriftDefault(member: string, value: unknown): boolean {
  return REPLICA_DRIFT_DEFAULTS.some(([key, isDefault]) => key === member && isDefault(value));
}

function isExactly(value: unknown, expected: Record<string, unknown>): boolean {
  const record = asRecord(value);
  if (record === undefined) return false;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined);
  return (
    keys.length === Object.keys(expected).length &&
    Object.entries(expected).every(([k, v]) => record[k] === v)
  );
}

/** Complete only with AWS default values; a non-default live value must still show as drift. */
export function completeReplicaDefaults(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const key = 'Replicas';
  const baselineReplicas = baseline[key];
  const awsReplicas = aws[key];
  if (!Array.isArray(baselineReplicas) || !Array.isArray(awsReplicas)) return baseline;
  let changed = false;
  const next = baselineReplicas.map((entry) => {
    const record = asRecord(entry);
    const region = record?.['Region'];
    if (record === undefined || typeof region !== 'string') return entry;
    const live = awsReplicas.map(asRecord).find((r) => r?.['Region'] === region);
    if (live === undefined) return entry;
    let out: Record<string, unknown> | undefined;
    for (const [member, isDefault] of REPLICA_DRIFT_DEFAULTS) {
      if (record[member] !== undefined || !isDefault(live[member])) continue;
      out = { ...(out ?? record), [member]: structuredClone(live[member]) };
    }
    if (out === undefined) return entry;
    changed = true;
    return out;
  });
  return changed ? { ...baseline, [key]: next } : baseline;
}

export async function completeAwsManagedReplicaKeys(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  keyManager: (arn: string) => Promise<string | undefined>
): Promise<Record<string, unknown>> {
  const sse = asRecord(baseline['SSESpecification']);
  if (
    sse === undefined ||
    sse['SSEEnabled'] !== true ||
    (sse['SSEType'] !== undefined && sse['SSEType'] !== 'KMS') ||
    sse['KMSMasterKeyId'] !== undefined
  ) {
    return baseline;
  }
  const baselineReplicas = baseline['Replicas'];
  const awsReplicas = aws['Replicas'];
  if (!Array.isArray(baselineReplicas) || !Array.isArray(awsReplicas)) return baseline;
  // Complete only if EVERY live replica key is AWS managed, so a replica moved to a customer key
  // still shows as drift.
  const wantsKey = baselineReplicas.some((entry) => {
    const record = asRecord(entry);
    return record !== undefined && record['SSESpecification'] === undefined;
  });
  if (!wantsKey) return baseline;
  const liveKeys = new Map<string, string>();
  for (const live of awsReplicas.map(asRecord)) {
    const region = live?.['Region'];
    const liveSse = asRecord(live?.['SSESpecification']);
    const arn = liveSse?.['KMSMasterKeyId'];
    if (
      typeof region !== 'string' ||
      liveSse === undefined ||
      typeof arn !== 'string' ||
      Object.keys(liveSse).length !== 1
    ) {
      return baseline;
    }
    liveKeys.set(region, arn);
  }
  const managers = await Promise.all([...liveKeys.values()].map((arn) => keyManager(arn)));
  if (managers.some((m) => m !== 'AWS')) return baseline;
  let changed = false;
  const next = baselineReplicas.map((entry) => {
    const record = asRecord(entry);
    const region = record?.['Region'];
    if (record === undefined || typeof region !== 'string') return entry;
    if (record['SSESpecification'] !== undefined) return entry;
    const arn = liveKeys.get(region);
    if (arn === undefined) return entry;
    changed = true;
    return { ...record, SSESpecification: { KMSMasterKeyId: arn } };
  });
  return changed ? { ...baseline, Replicas: next } : baseline;
}

export function completeLegacyLocalReplica(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  localRegion: string
): Record<string, unknown> {
  const key = 'Replicas';
  const baselineReplicas = baseline[key];
  const awsReplicas = aws[key];
  if (!Array.isArray(baselineReplicas) || !Array.isArray(awsReplicas)) return baseline;
  if (!localRegion) return baseline;
  const isLocal = (element: unknown): boolean => asRecord(element)?.['Region'] === localRegion;
  if (baselineReplicas.some(isLocal)) return baseline;
  const liveLocal = awsReplicas.find(isLocal);
  if (liveLocal === undefined) return baseline;
  return { ...baseline, [key]: [...baselineReplicas, structuredClone(liveLocal)] };
}

export function localReplicaEntry(
  props: Record<string, unknown>,
  region: string
): Record<string, unknown> | undefined {
  const raw = props['Replicas'];
  if (!Array.isArray(raw)) return undefined;
  return (raw as Array<Record<string, unknown> | null | undefined>).find(
    (r) => r?.['Region'] === region
  ) as Record<string, unknown> | undefined;
}

const REPLICA_SETTING_MEMBERS = [
  'PointInTimeRecoverySpecification',
  'ContributorInsightsSpecification',
  'KinesisStreamSpecification',
  'ResourcePolicy',
  'ReplicaStreamSpecification',
  'GlobalSecondaryIndexes',
] as const;

export const REPLICATION_MODE_KEY = 'GlobalTableSettingsReplicationMode';

export const TABLE_READ_ON_DEMAND_KEY = 'ReadOnDemandThroughputSettings';

export const TABLE_READ_PROVISIONED_KEY = 'ReadProvisionedThroughputSettings';

export const TABLE_WRITE_PROVISIONED_KEY = 'WriteProvisionedThroughputSettings';

export type ReplicationModeRead =
  | { kind: 'absent' }
  | { kind: 'usable'; mode: string }
  | { kind: 'unusable'; reason: string };

/** cfn-verdict: ddb-gt-replication-mode-replicas (dated in scripts/cfn-verdicts.ts, #8006) */
export function readReplicationMode(properties: Record<string, unknown>): ReplicationModeRead {
  const replicas = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  const declared = replicas
    .map((entry) => asRecord(entry)?.[REPLICATION_MODE_KEY])
    .filter((value) => value !== undefined && value !== null);
  if (declared.length === 0) return { kind: 'absent' };
  const [first] = declared;
  if (typeof first !== 'string' || first === '' || declared.some((v) => v !== first)) {
    return {
      kind: 'unusable',
      reason: `Replicas[].${REPLICATION_MODE_KEY} must be one non-empty string`,
    };
  }
  if (replicas.length !== 1) {
    // cfn-verdict: ddb-gt-replication-mode-replicas (dated in scripts/cfn-verdicts.ts, #8006)
    return {
      kind: 'unusable',
      reason:
        `Replicas[].${REPLICATION_MODE_KEY} can be declared only on a table with exactly one ` +
        `replica, as CloudFormation refuses it ("GlobalTableSettingsReplicationMode can be ` +
        `specified when exactly one replica is present"); remove it, or keep one replica`,
    };
  }
  return { kind: 'usable', mode: first };
}

function replicationModeShape(properties: Record<string, unknown>): unknown {
  const replicas = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  return replicas.map((entry) => asRecord(entry)?.[REPLICATION_MODE_KEY] ?? null);
}

/** A removed mode is sent as DISABLED, as CloudFormation does. */
export function replicationModeUpdate(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): string | undefined {
  const want = readReplicationMode(properties);
  if (want.kind === 'unusable') return undefined;
  const had = readReplicationMode(previousProperties);
  const desired = want.kind === 'usable' ? want.mode : undefined;
  const recorded = had.kind === 'usable' ? had.mode : undefined;
  if (desired === recorded) return undefined;
  return desired ?? 'DISABLED';
}

/** A DISABLED table reports no mode, so an absent live mode reads as DISABLED. */
export function replicationModeCorrection(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  liveMode: string | undefined
): string | undefined {
  const want = readReplicationMode(properties);
  if (want.kind !== 'usable') return undefined;
  if (replicationModeUpdate(properties, previousProperties) !== undefined) return undefined;
  return (liveMode ?? 'DISABLED') === want.mode ? undefined : want.mode;
}

/**
 * These are CloudFormation handler refusals; DynamoDB's CreateTable accepts the values.
 * cfn-verdict: ddb-gt-table-level-settings (dated in scripts/cfn-verdicts.ts, #8006)
 */
function tableLevelSettingsRefusal(properties: Record<string, unknown>): string | undefined {
  const replicas = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  if (properties['TableType'] === 'Regional' && replicas.length > 1) {
    return (
      `TableType Regional cannot be declared with more than one replica, as CloudFormation ` +
      `refuses it; declare TableType GlobalTableReplica or omit TableType`
    );
  }
  const mode = readReplicationMode(properties);
  for (const key of [TABLE_READ_ON_DEMAND_KEY, TABLE_READ_PROVISIONED_KEY]) {
    if (properties[key] === undefined || properties[key] === null) continue;
    if (mode.kind !== 'usable' || mode.mode !== 'ENABLED') {
      // cfn-verdict: ddb-gt-table-level-read-needs-enabled (dated in scripts/cfn-verdicts.ts, #8006)
      return (
        `${key} at the table level needs Replicas[].${REPLICATION_MODE_KEY} ENABLED, as ` +
        `CloudFormation refuses it otherwise; enable it on the replica, or move the block to ` +
        `the replica`
      );
    }
    if (replicas.some((entry) => asRecord(entry)?.[key] !== undefined)) {
      return (
        `${key} cannot be declared at both the table level and a replica, as CloudFormation ` +
        `refuses it; keep one`
      );
    }
  }
  if (
    properties[TABLE_READ_ON_DEMAND_KEY] !== undefined &&
    properties[TABLE_READ_ON_DEMAND_KEY] !== null &&
    properties['BillingMode'] === 'PROVISIONED'
  ) {
    return (
      `${TABLE_READ_ON_DEMAND_KEY} cannot be declared on a PROVISIONED table, as CloudFormation ` +
      `refuses it; remove it, or set BillingMode to PAY_PER_REQUEST`
    );
  }
  return undefined;
}

function replicaReadBlockShape(properties: Record<string, unknown>): unknown {
  const replicas = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  return replicas.map((entry) => [
    asRecord(entry)?.[TABLE_READ_ON_DEMAND_KEY],
    asRecord(entry)?.[TABLE_READ_PROVISIONED_KEY],
  ]);
}

const TABLE_LEVEL_SETTING_INPUTS = [
  'TableType',
  'BillingMode',
  TABLE_READ_ON_DEMAND_KEY,
  TABLE_READ_PROVISIONED_KEY,
] as const;

// cfn-verdict: ddb-gt-replica-resource-policy (dated in scripts/cfn-verdicts.ts, #8006)
export function replicaSettingsRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  currentRegion?: string
): string | undefined {
  return (
    replicaSettingsShapeRefusal(properties, previousProperties) ??
    replicaPolicyOnCreateRefusal(properties, previousProperties, currentRegion)
  );
}

export function replicaSettingsShapeRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined
): string | undefined {
  const mode = readReplicationMode(properties);
  const modeShapeChanged =
    previousProperties === undefined ||
    !deepEqual(replicationModeShape(properties), replicationModeShape(previousProperties));
  if (mode.kind === 'unusable' && modeShapeChanged) return mode.reason;
  if (
    modeShapeChanged ||
    previousProperties === undefined ||
    !deepEqual(replicaReadBlockShape(properties), replicaReadBlockShape(previousProperties)) ||
    TABLE_LEVEL_SETTING_INPUTS.some((key) => !deepEqual(properties[key], previousProperties?.[key]))
  ) {
    const tableLevelRefusal = tableLevelSettingsRefusal(properties);
    if (tableLevelRefusal !== undefined) return tableLevelRefusal;
  }
  const capacityRemoval = capacityRemovalRefusal(properties, previousProperties);
  if (capacityRemoval !== undefined) return capacityRemoval;
  for (const { region, replica } of changedReplicas(properties, previousProperties)) {
    const [refusal] = replicaSettingRefusals(replica);
    if (refusal !== undefined) return `The ${region} replica: ${refusal}`;
  }
  return undefined;
}

export function replicaPolicyOnCreateRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  currentRegion?: string
): string | undefined {
  const desired = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  const crossRegionCreate =
    previousProperties === undefined &&
    desired.some((entry) => {
      const region = asRecord(entry)?.['Region'];
      return typeof region === 'string' && region !== currentRegion;
    });
  for (const { region, replica, previous } of changedReplicas(properties, previousProperties)) {
    const created = previousProperties === undefined ? crossRegionCreate : previous === undefined;
    if (
      created &&
      replica?.['ResourcePolicy'] !== undefined &&
      replica['ResourcePolicy'] !== null
    ) {
      // cfn-verdict: ddb-gt-replica-resource-policy (dated in scripts/cfn-verdicts.ts, #8006)
      return (
        `The ${region} replica: Replicas[].ResourcePolicy cannot be set in the deploy that ` +
        `creates the replica — CloudFormation refuses it ("A replica cannot be created in the ` +
        `same stack update as putting a resource-based policy on that new replica"). ` +
        (previousProperties === undefined
          ? `Deploy the table and its replicas without it`
          : `Deploy the replica without it`) +
        `, then add the policy in a later deploy`
      );
    }
  }
  return undefined;
}

function changedReplicas(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined
): Array<{
  region: string;
  replica: Record<string, unknown> | undefined;
  previous: Record<string, unknown> | undefined;
}> {
  const desired = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  const out: Array<{
    region: string;
    replica: Record<string, unknown> | undefined;
    previous: Record<string, unknown> | undefined;
  }> = [];
  for (const entry of desired) {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (typeof region !== 'string') continue;
    const previous =
      previousProperties === undefined ? undefined : localReplicaEntry(previousProperties, region);
    const changed =
      previous === undefined ||
      REPLICA_SETTING_MEMBERS.some((member) => !deepEqual(replica?.[member], previous[member]));
    if (changed) out.push({ region, replica, previous });
  }
  return out;
}

export function extractLocalDeletionProtection(
  props: Record<string, unknown>,
  region: string
): boolean | undefined {
  const local = localReplicaEntry(props, region);
  const perReplica = coerceCfnBoolean(local?.['DeletionProtectionEnabled']);
  if (perReplica !== undefined) return perReplica;
  const topLevel = props['DeletionProtectionEnabled'];
  return typeof topLevel === 'boolean' ? topLevel : undefined;
}

export function extractAnyDeletionProtection(
  props: Record<string, unknown>,
  region: string
): boolean | undefined {
  const replicas = Array.isArray(props['Replicas']) ? (props['Replicas'] as unknown[]) : [];
  if (replicas.some((r) => coerceCfnBoolean(asRecord(r)?.['DeletionProtectionEnabled']) === true)) {
    return true;
  }
  return extractLocalDeletionProtection(props, region);
}

export function readReplicaKmsMasterKeyId(replica: unknown): string | undefined {
  const sse = asRecord(asRecord(replica)?.['SSESpecification']);
  const key = sse?.['KMSMasterKeyId'];
  return typeof key === 'string' && key !== '' ? key : undefined;
}

export function readReplicaTableClass(replica: unknown): ReplicaTableClass | undefined {
  const tableClass = asRecord(replica)?.['TableClass'];
  return typeof tableClass === 'string' && tableClass !== ''
    ? (tableClass as ReplicaTableClass)
    : undefined;
}

type ReplicaTableClass = 'STANDARD' | 'STANDARD_INFREQUENT_ACCESS';

export const UNUSABLE = Symbol('unusable');

/** Never read an unusable value as false: that would turn a protected replica's guard off. */
export function readReplicaDeletionProtection(
  replica: Record<string, unknown> | undefined,
  region: string,
  warn?: (message: string) => void
): boolean | undefined | typeof UNUSABLE {
  const refusal = configBooleanRefusal(
    replica,
    'DeletionProtectionEnabled',
    `AWS::DynamoDB::GlobalTable Replicas[${region}]`
  );
  if (refusal !== undefined) {
    warn?.(`${refusal}. The ${region} replica's deletion protection is left as it is.`);
    return UNUSABLE;
  }
  return coerceCfnBoolean(replica?.['DeletionProtectionEnabled']);
}

export function replicaKeyBlocks(props: Record<string, unknown>): unknown[] {
  return (Array.isArray(props['Replicas']) ? (props['Replicas'] as unknown[]) : []).map((r) => [
    asRecord(r)?.['Region'],
    asRecord(r)?.['SSESpecification'],
  ]);
}

export function isKmsKeyArn(key: string | undefined): key is string {
  return key !== undefined && /^arn:aws[a-z-]*:kms:[^:]+:\d+:key\//.test(key);
}

/** CloudFormation resets a removed Replicas[].TableClass to STANDARD. */
export function tableClassToSend(
  previous: ReplicaTableClass | undefined,
  desired: ReplicaTableClass | undefined
): ReplicaTableClass | undefined {
  if (desired !== undefined) return desired !== previous ? desired : undefined;
  return previous !== undefined && previous !== 'STANDARD' ? 'STANDARD' : undefined;
}

export function toSdkTableSseSpecification(
  block: unknown,
  kmsMasterKeyId: string | undefined
): { Enabled: boolean; SSEType?: 'KMS'; KMSMasterKeyId?: string } {
  const sse = asRecord(block) ?? {};
  return {
    Enabled: coerceCfnBoolean(sse['SSEEnabled']) ?? true,
    ...(sse['SSEType'] !== undefined &&
      sse['SSEType'] !== '' && {
        SSEType: sse['SSEType'] as 'KMS',
      }),
    ...(kmsMasterKeyId !== undefined && { KMSMasterKeyId: kmsMasterKeyId }),
  };
}

export function extractLocalTableClass(
  props: Record<string, unknown>,
  region: string
): ReplicaTableClass | undefined {
  const perReplica = readReplicaTableClass(localReplicaEntry(props, region));
  if (perReplica !== undefined) return perReplica;
  const topLevel = props['TableClass'];
  return typeof topLevel === 'string' && topLevel !== ''
    ? (topLevel as ReplicaTableClass)
    : undefined;
}

// cfn-verdict: ddb-gt-sse-type-create (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * DynamoDB refuses a key update without SSEType, so default it to KMS. Not on create:
 * CloudFormation fails a create without it.
 */
export function toSdkTableSseUpdate(
  block: unknown,
  kmsMasterKeyId: string | undefined
): { Enabled: boolean; SSEType?: 'KMS'; KMSMasterKeyId?: string } {
  const sdk = toSdkTableSseSpecification(block, kmsMasterKeyId);
  return sdk.Enabled && sdk.KMSMasterKeyId !== undefined && sdk.SSEType === undefined
    ? { ...sdk, SSEType: 'KMS' }
    : sdk;
}
