import { isDeepStrictEqual } from 'node:util';
import type {
  GlobalSecondaryIndex,
  GlobalSecondaryIndexDescription,
  ReplicaGlobalSecondaryIndex,
  UpdateReplicationGroupMemberAction,
} from '@aws-sdk/client-dynamodb';
import { coerceCfnInteger } from '../../config-shape.js';
import { toFiniteNumber } from '../../dynamodb-warm-throughput.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { TABLE_READ_ON_DEMAND_KEY } from './replica-shape.js';
import { asRecord } from './capacity.js';
import {
  mergeExplicitThroughputBlock,
  reportUnresolvedRawMember,
  reportUnresolvedProvisionedCapacity,
  deriveWriteCapacityUnits,
  deriveReadCapacityUnits,
  type ThroughputDiagnostic,
} from './throughput.js';
import { isUnresolvedIntrinsicBlock } from './gsi.js';

/**
 * Auto-scaled or defaulted capacity must not be compared with live. Keep sources in step with
 * toSdkGlobalSecondaryIndexes and collectRawOnDemandDeclarations.
 */
export function collectUncomparableCapacityGsiNames(
  properties: Record<string, unknown>,
  region: string
): Set<string> {
  const out = new Set<string>();
  const rawIndexes = properties['GlobalSecondaryIndexes'];
  if (!Array.isArray(rawIndexes)) return out;

  const replicas = properties['Replicas'];
  const localReplica = Array.isArray(replicas)
    ? replicas.find((r) => asRecord(r)?.['Region'] === region)
    : undefined;
  const localReplicaIndexes = asRecord(localReplica)?.['GlobalSecondaryIndexes'];
  const localByName = new Map<string, Record<string, unknown>>();
  if (Array.isArray(localReplicaIndexes)) {
    for (const entry of localReplicaIndexes) {
      const record = asRecord(entry);
      const name = record?.['IndexName'];
      if (record && typeof name === 'string') localByName.set(name, record);
    }
  }

  for (const entry of rawIndexes) {
    const gsi = asRecord(entry);
    const name = gsi?.['IndexName'];
    if (!gsi || typeof name !== 'string') continue;
    const localEntry = localByName.get(name);
    const readBlocks = [
      localEntry?.['ReadProvisionedThroughputSettings'],
      gsi['ReadProvisionedThroughputSettings'],
    ];
    const writeBlock = gsi['WriteProvisionedThroughputSettings'];
    const autoScaled =
      readBlocks.some(
        (block) =>
          asRecord(block)?.['ReadCapacityAutoScalingSettings'] !== undefined ||
          isUnresolvedIntrinsicBlock(block)
      ) ||
      asRecord(writeBlock)?.['WriteCapacityAutoScalingSettings'] !== undefined ||
      isUnresolvedIntrinsicBlock(writeBlock);
    if (autoScaled) {
      out.add(name);
      continue;
    }
    const explicitProvisioned = asRecord(gsi['ProvisionedThroughput']);
    const derivedRead =
      coerceCfnInteger(explicitProvisioned?.['ReadCapacityUnits']) ??
      deriveReadCapacityUnits(asRecord(readBlocks[0])) ??
      deriveReadCapacityUnits(asRecord(readBlocks[1]));
    const derivedWrite =
      coerceCfnInteger(explicitProvisioned?.['WriteCapacityUnits']) ??
      deriveWriteCapacityUnits(asRecord(writeBlock));
    if (derivedRead === undefined || derivedWrite === undefined) out.add(name);
  }
  return out;
}

export interface LiveRecoveryBaselineOptions {
  /**
   * false keeps the baseline identity-only: across billing modes every index differs by
   * construction.
   */
  readonly carryLiveValues: boolean;
  /** Live BillingModeSummary; absent = PROVISIONED. */
  readonly liveBillingMode: string;
  readonly uncomparableCapacityIndexNames: ReadonlySet<string>;
}

/**
 * Never derive deletes: a live-only index may have been added out of band. KeySchema, Projection
 * and WarmThroughput stay desired-side.
 */
export function buildLiveRecoveryGsiBaseline(
  desiredSdkIndexes: readonly GlobalSecondaryIndex[],
  liveIndexes: readonly GlobalSecondaryIndexDescription[] | undefined,
  options: LiveRecoveryBaselineOptions
): GlobalSecondaryIndex[] {
  const liveByName = new Map<string, GlobalSecondaryIndexDescription>();
  for (const live of liveIndexes ?? []) {
    if (typeof live.IndexName === 'string') liveByName.set(live.IndexName, live);
  }

  const baseline: GlobalSecondaryIndex[] = [];
  for (const desired of desiredSdkIndexes) {
    if (typeof desired.IndexName !== 'string') continue;
    const live = liveByName.get(desired.IndexName);
    if (!live) continue;
    const entry: GlobalSecondaryIndex = { ...desired };
    if (!options.carryLiveValues) {
      baseline.push(entry);
      continue;
    }
    if (options.liveBillingMode === 'PROVISIONED') {
      // Skip capacity only here; skipping the whole entry would suppress the on-demand -1 ceiling
      // reset.
      if (options.uncomparableCapacityIndexNames.has(desired.IndexName)) {
        baseline.push(entry);
        continue;
      }
      const liveRead = toFiniteNumber(live.ProvisionedThroughput?.ReadCapacityUnits);
      const liveWrite = toFiniteNumber(live.ProvisionedThroughput?.WriteCapacityUnits);
      if (desired.ProvisionedThroughput && liveRead !== undefined && liveWrite !== undefined) {
        entry.ProvisionedThroughput = {
          ReadCapacityUnits: liveRead,
          WriteCapacityUnits: liveWrite,
        };
      }
    } else {
      // An absent live ceiling must delete the key, so a desired ceiling is applied as a
      // first-time set.
      const liveRead = toFiniteNumber(live.OnDemandThroughput?.MaxReadRequestUnits);
      const liveWrite = toFiniteNumber(live.OnDemandThroughput?.MaxWriteRequestUnits);
      if (liveRead === undefined && liveWrite === undefined) {
        delete entry.OnDemandThroughput;
      } else {
        entry.OnDemandThroughput = {
          ...(liveRead !== undefined && { MaxReadRequestUnits: liveRead }),
          ...(liveWrite !== undefined && { MaxWriteRequestUnits: liveWrite }),
        };
      }
    }
    baseline.push(entry);
  }
  return baseline;
}

export function toSdkReplicaGlobalSecondaryIndexes(
  replicaIndexes: unknown,
  billingMode: string,
  diagnostics?: ThroughputDiagnostic[],
  maskSecrets: MaskerFn = (text) => text
): ReplicaGlobalSecondaryIndex[] | undefined {
  if (!Array.isArray(replicaIndexes) || replicaIndexes.length === 0) return undefined;
  const translated = replicaIndexes.map((entry) => {
    const cfn = asRecord(entry);
    if (!cfn) return entry as ReplicaGlobalSecondaryIndex;
    const indexName = cfn['IndexName'] as string | undefined;
    const sdk: ReplicaGlobalSecondaryIndex = { IndexName: indexName };
    const overrides = toSdkReplicaThroughputOverrides(
      cfn,
      billingMode,
      diagnostics,
      { ...(typeof indexName === 'string' && { indexName }) },
      maskSecrets
    );
    if (overrides.ProvisionedThroughputOverride) {
      sdk.ProvisionedThroughputOverride = overrides.ProvisionedThroughputOverride;
    }
    if (overrides.OnDemandThroughputOverride) {
      sdk.OnDemandThroughputOverride = overrides.OnDemandThroughputOverride;
    }
    return sdk;
  });
  // AWS refuses a replica Update holding only index entries with no override.
  const sendable = translated.filter(
    (sdk) =>
      asRecord(sdk) === undefined ||
      sdk.ProvisionedThroughputOverride !== undefined ||
      sdk.OnDemandThroughputOverride !== undefined
  );
  return sendable.length > 0 ? sendable : undefined;
}

export function toSdkReplicaThroughputOverrides(
  cfn: Record<string, unknown>,
  billingMode: string,
  diagnostics: ThroughputDiagnostic[] | undefined,
  context: { indexName?: string },
  maskSecrets: MaskerFn = (text) => text
): {
  ProvisionedThroughputOverride?: { ReadCapacityUnits: number };
  OnDemandThroughputOverride?: { MaxReadRequestUnits: number };
} {
  const explicitProvisioned = asRecord(cfn['ProvisionedThroughputOverride']);
  const explicitOnDemand = asRecord(cfn['OnDemandThroughputOverride']);
  if (explicitProvisioned && billingMode !== 'PROVISIONED') {
    diagnostics?.push({
      kind: 'billing-mode-mismatch',
      ...context,
      member: 'ProvisionedThroughputOverride',
      message:
        `an explicit ProvisionedThroughputOverride was dropped because the table's ` +
        `BillingMode is ${billingMode}; AWS rejects provisioned capacity on an ` +
        `on-demand table.`,
    });
  }
  if (explicitOnDemand && billingMode === 'PROVISIONED') {
    diagnostics?.push({
      kind: 'billing-mode-mismatch',
      ...context,
      member: 'OnDemandThroughputOverride',
      message:
        `an explicit OnDemandThroughputOverride was dropped because the table's ` +
        `BillingMode is PROVISIONED; AWS rejects on-demand ceilings on a ` +
        `provisioned table.`,
    });
  }

  if (billingMode === 'PROVISIONED') {
    const rawRead = cfn['ReadProvisionedThroughputSettings'];
    const readCapacity = deriveReadCapacityUnits(asRecord(rawRead));
    // An absent ProvisionedThroughputOverride inherits the source table's capacity; do not default
    // it to 5.
    if (
      readCapacity === undefined &&
      coerceCfnInteger(explicitProvisioned?.['ReadCapacityUnits']) === undefined
    ) {
      reportUnresolvedProvisionedCapacity(
        rawRead,
        'Read',
        'min',
        {
          suppressed:
            `so no ProvisionedThroughputOverride was sent and the replica keeps the ` +
            `source table's read capacity`,
        },
        diagnostics,
        { ...context, blockName: 'ReadProvisionedThroughputSettings' },
        maskSecrets
      );
    }
    const merged = mergeExplicitThroughputBlock<{ ReadCapacityUnits: number }>(
      explicitProvisioned,
      readCapacity !== undefined ? { ReadCapacityUnits: readCapacity } : undefined,
      ['ReadCapacityUnits'],
      diagnostics,
      { ...context, blockName: 'ProvisionedThroughputOverride' },
      maskSecrets
    );
    return merged ? { ProvisionedThroughputOverride: merged } : {};
  }

  const rawMaxRead = asRecord(cfn['ReadOnDemandThroughputSettings'])?.['MaxReadRequestUnits'];
  reportUnresolvedRawMember(
    rawMaxRead,
    diagnostics,
    {
      ...context,
      blockName: 'ReadOnDemandThroughputSettings',
      member: 'MaxReadRequestUnits',
    },
    maskSecrets
  );
  const maxReadRequestUnits = coerceCfnInteger(rawMaxRead);
  const merged = mergeExplicitThroughputBlock<{ MaxReadRequestUnits: number }>(
    explicitOnDemand,
    maxReadRequestUnits !== undefined ? { MaxReadRequestUnits: maxReadRequestUnits } : undefined,
    ['MaxReadRequestUnits'],
    diagnostics,
    { ...context, blockName: 'OnDemandThroughputOverride' },
    maskSecrets
  );
  return merged ? { OnDemandThroughputOverride: merged } : {};
}

/**
 * Only fixed overrides belong in the regional wait: reads derived from MinCapacity can move under
 * auto scaling.
 */
export function fixedReplicaReads(
  replica: Record<string, unknown>,
  update: UpdateReplicationGroupMemberAction
): UpdateReplicationGroupMemberAction | undefined {
  const managed = (entry: Record<string, unknown> | undefined): boolean =>
    asRecord(entry?.['ReadProvisionedThroughputSettings'])?.['ReadCapacityAutoScalingSettings'] !==
    undefined;
  const table = managed(replica) ? undefined : update.ProvisionedThroughputOverride;
  const declared = replica['GlobalSecondaryIndexes'];
  const indexes = update.GlobalSecondaryIndexes?.filter((index) => {
    if (!index.ProvisionedThroughputOverride) return false;
    const source = Array.isArray(declared)
      ? declared.find((item) => asRecord(item)?.['IndexName'] === index.IndexName)
      : undefined;
    return !managed(asRecord(source));
  });
  if (!table && !indexes?.length) return undefined;
  return {
    RegionName: update.RegionName,
    ...(table && { ProvisionedThroughputOverride: table }),
    ...(indexes?.length && { GlobalSecondaryIndexes: indexes }),
  };
}

export interface RawCeiling {
  /**
   * True if the key is present or its block unresolved: a removal resets the live ceiling, an
   * unreadable value must not.
   */
  readonly declared: boolean;
  readonly value: number | undefined;
}

export function collectTableOnDemandCeilings(
  properties: Record<string, unknown>,
  region: string,
  diagnostics?: ThroughputDiagnostic[],
  maskSecrets: MaskerFn = (text) => text
): { read: RawCeiling; write: RawCeiling } {
  const writeBlock = properties['WriteOnDemandThroughputSettings'];
  const replicas = properties['Replicas'];
  const localReplica = Array.isArray(replicas)
    ? replicas.find((r) => asRecord(r)?.['Region'] === region)
    : undefined;
  const replicaReadBlock = asRecord(localReplica)?.['ReadOnDemandThroughputSettings'];
  const readBlock = replicaReadBlock ?? properties[TABLE_READ_ON_DEMAND_KEY];
  const rawRead = asRecord(readBlock)?.['MaxReadRequestUnits'];
  const rawWrite = asRecord(writeBlock)?.['MaxWriteRequestUnits'];
  reportUnresolvedRawMember(
    rawRead,
    diagnostics,
    {
      blockName:
        replicaReadBlock !== undefined
          ? 'Replicas[local].ReadOnDemandThroughputSettings'
          : TABLE_READ_ON_DEMAND_KEY,
      member: 'MaxReadRequestUnits',
    },
    maskSecrets
  );
  reportUnresolvedRawMember(
    rawWrite,
    diagnostics,
    { blockName: 'WriteOnDemandThroughputSettings', member: 'MaxWriteRequestUnits' },
    maskSecrets
  );
  return {
    read: {
      declared: rawRead !== undefined || isUnresolvedIntrinsicBlock(readBlock),
      value: coerceCfnInteger(rawRead),
    },
    write: {
      declared: rawWrite !== undefined || isUnresolvedIntrinsicBlock(writeBlock),
      value: coerceCfnInteger(rawWrite),
    },
  };
}

export function diffReplicas(
  oldReplicas: Array<Record<string, unknown>>,
  newReplicas: Array<Record<string, unknown>>
): {
  added: Array<Record<string, unknown>>;
  removed: Array<Record<string, unknown>>;
  modified: Array<Record<string, unknown>>;
} {
  const oldByRegion = new Map<string, Record<string, unknown>>();
  const newByRegion = new Map<string, Record<string, unknown>>();
  for (const r of oldReplicas) {
    const region = r['Region'] as string | undefined;
    if (region) oldByRegion.set(region, r);
  }
  for (const r of newReplicas) {
    const region = r['Region'] as string | undefined;
    if (region) newByRegion.set(region, r);
  }

  const added: Array<Record<string, unknown>> = [];
  const removed: Array<Record<string, unknown>> = [];
  const modified: Array<Record<string, unknown>> = [];

  for (const [region, replica] of newByRegion) {
    if (!oldByRegion.has(region)) {
      added.push(replica);
    } else if (!deepEqual(oldByRegion.get(region), replica)) {
      modified.push(replica);
    }
  }
  for (const [region, replica] of oldByRegion) {
    if (!newByRegion.has(region)) {
      removed.push(replica);
    }
  }
  return { added, removed, modified };
}

export function diffGlobalSecondaryIndexes(
  oldGsi: GlobalSecondaryIndex[],
  newGsi: GlobalSecondaryIndex[]
): {
  added: GlobalSecondaryIndex[];
  removed: GlobalSecondaryIndex[];
  modified: GlobalSecondaryIndex[];
} {
  const oldByName = new Map<string, GlobalSecondaryIndex>();
  const newByName = new Map<string, GlobalSecondaryIndex>();
  for (const g of oldGsi) {
    if (g.IndexName) oldByName.set(g.IndexName, g);
  }
  for (const g of newGsi) {
    if (g.IndexName) newByName.set(g.IndexName, g);
  }
  const added: GlobalSecondaryIndex[] = [];
  const removed: GlobalSecondaryIndex[] = [];
  const modified: GlobalSecondaryIndex[] = [];
  for (const [name, gsi] of newByName) {
    if (!oldByName.has(name)) added.push(gsi);
    else if (!deepEqual(oldByName.get(name), gsi)) modified.push(gsi);
  }
  for (const [name, gsi] of oldByName) {
    if (!newByName.has(name)) removed.push(gsi);
  }
  return { added, removed, modified };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const asJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
  try {
    return isDeepStrictEqual(asJson(a), asJson(b));
  } catch {
    return false;
  }
}

export function lsiListOrEmpty(value: unknown): unknown {
  if (value === undefined || value === null) return [];
  return value;
}

function comparableProjection(projection: unknown): unknown {
  const record = asRecord(projection);
  const nonKey = record?.['NonKeyAttributes'];
  if (record === undefined || !Array.isArray(nonKey)) return projection;
  const rest: Record<string, unknown> = { ...record };
  delete rest['NonKeyAttributes'];
  if (nonKey.length > 0) rest['NonKeyAttributes'] = nonKey.map((v) => JSON.stringify(v)).sort();
  return rest;
}

export function gsiImmutableMembersChanged(previous: unknown, desired: unknown): boolean {
  const prev = asRecord(previous);
  const next = asRecord(desired);
  if (prev === undefined || next === undefined) return false;
  return (
    !deepEqual(prev['KeySchema'], next['KeySchema']) ||
    !deepEqual(comparableProjection(prev['Projection']), comparableProjection(next['Projection']))
  );
}

export function gsiImmutableChangeNames(previous: unknown, desired: unknown): string[] {
  if (!Array.isArray(previous) || !Array.isArray(desired)) return [];
  const previousByName = new Map<string, unknown>();
  for (const entry of previous) {
    const name = asRecord(entry)?.['IndexName'];
    if (typeof name === 'string') previousByName.set(name, entry);
  }
  const names: string[] = [];
  for (const entry of desired) {
    const name = asRecord(entry)?.['IndexName'];
    if (typeof name !== 'string' || !previousByName.has(name)) continue;
    if (gsiImmutableMembersChanged(previousByName.get(name), entry)) names.push(name);
  }
  return names;
}
