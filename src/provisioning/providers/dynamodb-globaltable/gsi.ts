import type {
  GlobalSecondaryIndex,
  OnDemandThroughput,
  ProvisionedThroughput,
} from '@aws-sdk/client-dynamodb';
import { coerceCfnInteger } from '../../config-shape.js';
import { coerceWarmThroughput } from '../../dynamodb-warm-throughput.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { TABLE_READ_PROVISIONED_KEY } from './replica-shape.js';
import { DEFAULT_CAPACITY_UNITS, asRecord } from './capacity.js';
import {
  warmThroughputDiagnostic,
  mergeExplicitThroughputBlock,
  reportUnresolvedRawMember,
  reportUnresolvedProvisionedCapacity,
  deriveWriteCapacityUnits,
  deriveReadCapacityUnits,
  globalSecondaryIndexesShapeDetail,
  type ThroughputDiagnostic,
  type CapacitySource,
} from './throughput.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

export function unusableGlobalSecondaryIndexes(
  properties: Record<string, unknown>,
  onUnusableIndexes: ((message: string) => void) | undefined,
  maskSecrets: MaskerFn = (text) => text
): boolean {
  // A present non-array must not read as empty: create would make no GSIs, and on update an empty
  // list would delete every live index.
  const shapeDetail = globalSecondaryIndexesShapeDetail(
    properties['GlobalSecondaryIndexes'],
    maskSecrets
  );
  if (shapeDetail !== undefined) {
    if (onUnusableIndexes) {
      onUnusableIndexes(shapeDetail);
      return true;
    }
    throw new Error(
      `${shapeDetail} An unresolved intrinsic here would otherwise deploy a table with no indexes.`
    );
  }
  return false;
}

/**
 * READ capacity lives on the local Replicas[] GSI entry, not the top-level GSI. The SDK serializer
 * silently drops unknown CFn members.
 */
export function toSdkGlobalSecondaryIndexes(
  properties: Record<string, unknown>,
  region: string,
  billingMode: string,
  source: CapacitySource = 'min',
  diagnostics?: ThroughputDiagnostic[],
  onUnusableIndexes?: (message: string) => void,
  maskSecrets: MaskerFn = (text) => text
): GlobalSecondaryIndex[] {
  if (unusableGlobalSecondaryIndexes(properties, onUnusableIndexes, maskSecrets)) return [];
  const rawIndexes = withoutRefusedEmptyLists('AWS::DynamoDB::GlobalTable', properties, 'update')[
    'GlobalSecondaryIndexes'
  ];
  const cfnIndexes = (rawIndexes ?? []) as unknown[];
  if (cfnIndexes.length === 0) return [];

  const replicas = (properties['Replicas'] ?? []) as Array<Record<string, unknown>>;
  const localReplica = Array.isArray(replicas)
    ? replicas.find((r) => asRecord(r)?.['Region'] === region)
    : undefined;
  const localReplicaIndexes = (localReplica?.['GlobalSecondaryIndexes'] ?? []) as unknown[];
  const localByName = new Map<string, Record<string, unknown>>();
  if (Array.isArray(localReplicaIndexes)) {
    for (const entry of localReplicaIndexes) {
      const record = asRecord(entry);
      const name = record?.['IndexName'];
      if (record && typeof name === 'string') localByName.set(name, record);
    }
  }

  const result: GlobalSecondaryIndex[] = [];
  for (const entry of cfnIndexes) {
    const gsi = asRecord(entry);
    if (!gsi) {
      result.push(entry as GlobalSecondaryIndex);
      continue;
    }
    const indexName = gsi['IndexName'] as string | undefined;
    const localEntry = typeof indexName === 'string' ? localByName.get(indexName) : undefined;

    const sdk: GlobalSecondaryIndex = {
      IndexName: indexName,
      KeySchema: gsi['KeySchema'] as GlobalSecondaryIndex['KeySchema'],
      Projection: gsi['Projection'] as GlobalSecondaryIndex['Projection'],
    };
    // Coerce here, the one translation all send sites read, so a state `12000` and a template
    // `'12000'` compare equal.
    const warmCoercion = coerceWarmThroughput(gsi['WarmThroughput']);
    if (warmCoercion.spec) {
      sdk.WarmThroughput = warmCoercion.spec;
    }
    const warmDiagnostic = warmThroughputDiagnostic(
      gsi['WarmThroughput'],
      warmCoercion,
      typeof indexName === 'string' ? indexName : undefined
    );
    if (warmDiagnostic) diagnostics?.push(warmDiagnostic);

    const explicitProvisioned = asRecord(gsi['ProvisionedThroughput']);
    const explicitOnDemand = asRecord(gsi['OnDemandThroughput']);
    if (explicitProvisioned && billingMode !== 'PROVISIONED') {
      diagnostics?.push({
        kind: 'billing-mode-mismatch',
        ...(typeof indexName === 'string' && { indexName }),
        member: 'ProvisionedThroughput',
        message:
          `an explicit ProvisionedThroughput block was dropped because the table's ` +
          `BillingMode is ${billingMode}; AWS rejects provisioned capacity on an ` +
          `on-demand table. Remove the block, or set BillingMode: PROVISIONED.`,
      });
    }
    if (explicitOnDemand && billingMode === 'PROVISIONED') {
      diagnostics?.push({
        kind: 'billing-mode-mismatch',
        ...(typeof indexName === 'string' && { indexName }),
        member: 'OnDemandThroughput',
        message:
          `an explicit OnDemandThroughput block was dropped because the table's ` +
          `BillingMode is PROVISIONED; AWS rejects on-demand ceilings on a ` +
          `provisioned table. Remove the block, or set BillingMode: PAY_PER_REQUEST.`,
      });
    }

    if (billingMode === 'PROVISIONED') {
      const rawLocalRead = localEntry?.['ReadProvisionedThroughputSettings'];
      const rawGsiRead = gsi['ReadProvisionedThroughputSettings'];
      const rawWrite = gsi['WriteProvisionedThroughputSettings'];
      const derivedRead =
        deriveReadCapacityUnits(asRecord(rawLocalRead), source) ??
        deriveReadCapacityUnits(asRecord(rawGsiRead), source);
      const derivedWrite = deriveWriteCapacityUnits(asRecord(rawWrite), source);
      // Must use the merge's own reader (coerceCfnInteger), or a value the merge drops counts as
      // covered and goes unreported.
      const explicitCovers = (member: string): boolean =>
        explicitProvisioned !== undefined &&
        coerceCfnInteger(explicitProvisioned[member]) !== undefined;
      if (derivedRead === undefined && !explicitCovers('ReadCapacityUnits')) {
        const fromReplica = rawLocalRead !== undefined;
        reportUnresolvedProvisionedCapacity(
          fromReplica ? rawLocalRead : rawGsiRead,
          'Read',
          source,
          { appliedUnits: DEFAULT_CAPACITY_UNITS },
          diagnostics,
          {
            ...(typeof indexName === 'string' && { indexName }),
            blockName: fromReplica
              ? 'Replicas[local].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings'
              : 'ReadProvisionedThroughputSettings',
          },
          maskSecrets
        );
      }
      if (derivedWrite === undefined && !explicitCovers('WriteCapacityUnits')) {
        reportUnresolvedProvisionedCapacity(
          rawWrite,
          'Write',
          source,
          { appliedUnits: DEFAULT_CAPACITY_UNITS },
          diagnostics,
          {
            ...(typeof indexName === 'string' && { indexName }),
            blockName: 'WriteProvisionedThroughputSettings',
          },
          maskSecrets
        );
      }
      sdk.ProvisionedThroughput = mergeExplicitThroughputBlock<ProvisionedThroughput>(
        explicitProvisioned,
        {
          ReadCapacityUnits: derivedRead ?? DEFAULT_CAPACITY_UNITS,
          WriteCapacityUnits: derivedWrite ?? DEFAULT_CAPACITY_UNITS,
        },
        ['ReadCapacityUnits', 'WriteCapacityUnits'],
        diagnostics,
        {
          ...(typeof indexName === 'string' && { indexName }),
          blockName: 'ProvisionedThroughput',
        },
        maskSecrets
      );
    } else {
      const rawWrite = asRecord(gsi['WriteOnDemandThroughputSettings'])?.['MaxWriteRequestUnits'];
      const rawReadLocal = asRecord(localEntry?.['ReadOnDemandThroughputSettings'])?.[
        'MaxReadRequestUnits'
      ];
      const rawReadGsi = asRecord(gsi['ReadOnDemandThroughputSettings'])?.['MaxReadRequestUnits'];
      reportUnresolvedRawMember(
        rawWrite,
        diagnostics,
        {
          ...(typeof indexName === 'string' && { indexName }),
          blockName: 'WriteOnDemandThroughputSettings',
          member: 'MaxWriteRequestUnits',
        },
        maskSecrets
      );
      const rawRead = rawReadLocal !== undefined ? rawReadLocal : rawReadGsi;
      reportUnresolvedRawMember(
        rawRead,
        diagnostics,
        {
          ...(typeof indexName === 'string' && { indexName }),
          blockName:
            rawReadLocal !== undefined
              ? 'Replicas[local].GlobalSecondaryIndexes[].ReadOnDemandThroughputSettings'
              : 'ReadOnDemandThroughputSettings',
          member: 'MaxReadRequestUnits',
        },
        maskSecrets
      );

      const maxWrite = coerceCfnInteger(rawWrite);
      const maxRead = coerceCfnInteger(rawReadLocal) ?? coerceCfnInteger(rawReadGsi);
      const merged = mergeExplicitThroughputBlock<OnDemandThroughput>(
        explicitOnDemand,
        {
          ...(maxRead !== undefined && { MaxReadRequestUnits: maxRead }),
          ...(maxWrite !== undefined && { MaxWriteRequestUnits: maxWrite }),
        },
        ['MaxReadRequestUnits', 'MaxWriteRequestUnits'],
        diagnostics,
        { ...(typeof indexName === 'string' && { indexName }), blockName: 'OnDemandThroughput' },
        maskSecrets
      );
      if (merged) sdk.OnDemandThroughput = merged;
    }

    result.push(sdk);
  }
  return result;
}

/**
 * Keep *OnDemand* members: they ARE sent under PAY_PER_REQUEST. Never mutate: the input can be the
 * caller's previous state record.
 */
export function stripProvisionedCapacityKeys(
  properties: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...properties };
  delete result['WriteProvisionedThroughputSettings'];
  delete result[TABLE_READ_PROVISIONED_KEY];

  const indexes = result['GlobalSecondaryIndexes'];
  if (Array.isArray(indexes)) {
    result['GlobalSecondaryIndexes'] = indexes.map((entry) => {
      const gsi = asRecord(entry);
      if (!gsi) return entry;
      const copy = { ...gsi };
      delete copy['WriteProvisionedThroughputSettings'];
      delete copy['ReadProvisionedThroughputSettings'];
      delete copy['ProvisionedThroughput'];
      return copy;
    });
  }

  const replicas = result['Replicas'];
  if (Array.isArray(replicas)) {
    result['Replicas'] = replicas.map((entry) => {
      const replica = asRecord(entry);
      if (!replica) return entry;
      const copy = { ...replica };
      delete copy['ReadProvisionedThroughputSettings'];
      delete copy['ProvisionedThroughputOverride'];
      const replicaIndexes = copy['GlobalSecondaryIndexes'];
      if (Array.isArray(replicaIndexes)) {
        const stripped = replicaIndexes.map((indexEntry) => {
          const gsi = asRecord(indexEntry);
          if (!gsi) return indexEntry;
          const indexCopy = { ...gsi };
          delete indexCopy['ReadProvisionedThroughputSettings'];
          delete indexCopy['ProvisionedThroughputOverride'];
          return indexCopy;
        });
        // Drop IndexName-only husks: readCurrentState never reports them, so they show as
        // permanent drift.
        const kept = stripped.filter((entry) => {
          const gsi = asRecord(entry);
          if (!gsi) return true;
          return Object.keys(gsi).some((k) => k !== 'IndexName');
        });
        if (kept.length > 0) {
          copy['GlobalSecondaryIndexes'] = kept;
        } else {
          delete copy['GlobalSecondaryIndexes'];
        }
      }
      return copy;
    });
  }

  return result;
}

const PROVISIONED_ONLY_CAPACITY_KEYS = {
  table: ['WriteProvisionedThroughputSettings', 'ReadProvisionedThroughputSettings'],
  index: [
    'WriteProvisionedThroughputSettings',
    'ReadProvisionedThroughputSettings',
    'ProvisionedThroughput',
  ],
  replica: ['ReadProvisionedThroughputSettings', 'ProvisionedThroughputOverride'],
  replicaIndex: ['ReadProvisionedThroughputSettings', 'ProvisionedThroughputOverride'],
} as const;

const ON_DEMAND_ONLY_CAPACITY_KEYS = {
  table: ['WriteOnDemandThroughputSettings', 'ReadOnDemandThroughputSettings'],
  index: [
    'WriteOnDemandThroughputSettings',
    'ReadOnDemandThroughputSettings',
    'OnDemandThroughput',
  ],
  replica: ['ReadOnDemandThroughputSettings', 'OnDemandThroughputOverride'],
  replicaIndex: ['ReadOnDemandThroughputSettings', 'OnDemandThroughputOverride'],
} as const;

/**
 * Retain, don't drop: AWS still holds the old block, and a later removal must see it. Add no
 * canonicalize twin: that would derive a removal.
 */
export function retainUnsendableCapacityMembers(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  keptBillingMode: string
): Record<string, unknown> {
  const unsendable =
    keptBillingMode === 'PROVISIONED'
      ? ON_DEMAND_ONLY_CAPACITY_KEYS
      : PROVISIONED_ONLY_CAPACITY_KEYS;

  const result = retainCapacityKeys({ ...desired }, previous, unsendable.table);

  const indexes = result['GlobalSecondaryIndexes'];
  if (Array.isArray(indexes)) {
    const previousIndexes = indexCapacityContainers(
      previous['GlobalSecondaryIndexes'],
      'IndexName'
    );
    result['GlobalSecondaryIndexes'] = indexes.map((entry) => {
      const gsi = asRecord(entry);
      if (!gsi) return entry;
      const previousGsi = previousIndexes.get(gsi['IndexName']);
      return retainCapacityKeys({ ...gsi }, previousGsi, unsendable.index);
    });
  }

  const replicas = result['Replicas'];
  if (Array.isArray(replicas)) {
    const previousReplicas = indexCapacityContainers(previous['Replicas'], 'Region');
    result['Replicas'] = replicas.map((entry) => {
      const replica = asRecord(entry);
      if (!replica) return entry;
      const previousReplica = previousReplicas.get(replica['Region']);
      const copy = retainCapacityKeys({ ...replica }, previousReplica, unsendable.replica);
      const replicaIndexes = copy['GlobalSecondaryIndexes'];
      if (Array.isArray(replicaIndexes)) {
        const previousReplicaIndexes = indexCapacityContainers(
          previousReplica?.['GlobalSecondaryIndexes'],
          'IndexName'
        );
        const retained = replicaIndexes.map((indexEntry) => {
          const gsi = asRecord(indexEntry);
          if (!gsi) return indexEntry;
          const previousGsi = previousReplicaIndexes.get(gsi['IndexName']);
          return retainCapacityKeys({ ...gsi }, previousGsi, unsendable.replicaIndex);
        });
        const kept = retained.filter((entry) => {
          const gsi = asRecord(entry);
          if (!gsi) return true;
          return Object.keys(gsi).some((k) => k !== 'IndexName');
        });
        if (kept.length > 0) {
          copy['GlobalSecondaryIndexes'] = kept;
        } else {
          delete copy['GlobalSecondaryIndexes'];
        }
      }
      return copy;
    });
  }

  return result;
}

function retainCapacityKeys(
  target: Record<string, unknown>,
  previousContainer: Record<string, unknown> | undefined,
  keys: readonly string[]
): Record<string, unknown> {
  for (const key of keys) {
    const previousValue = asRecord(previousContainer?.[key]);
    if (previousValue) {
      target[key] = { ...previousValue };
    } else {
      delete target[key];
    }
  }
  return target;
}

function indexCapacityContainers(
  value: unknown,
  identityKey: 'IndexName' | 'Region'
): Map<unknown, Record<string, unknown>> {
  const byIdentity = new Map<unknown, Record<string, unknown>>();
  if (!Array.isArray(value)) return byIdentity;
  for (const entry of value) {
    const record = asRecord(entry);
    const identity = record?.[identityKey];
    if (record && typeof identity === 'string') byIdentity.set(identity, record);
  }
  return byIdentity;
}

/**
 * An intrinsic-valued block is still declared; the member test alone would fire the destructive -1
 * reset.
 */
export function isUnresolvedIntrinsicBlock(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  const keys = Object.keys(record);
  return keys.length > 0 && keys.every((k) => k === 'Ref' || k.startsWith('Fn::'));
}

export interface RawOnDemandDeclaration {
  readonly readDeclared: boolean;
  readonly writeDeclared: boolean;
}

/**
 * Test raw presence, not the coerced value: "not declared" fires the -1 reset. Member locations
 * must match toSdkGlobalSecondaryIndexes.
 */
export function collectRawOnDemandDeclarations(
  properties: Record<string, unknown>,
  region: string
): Map<string, RawOnDemandDeclaration> {
  const out = new Map<string, RawOnDemandDeclaration>();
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
    const explicitOnDemand = asRecord(gsi['OnDemandThroughput']);
    const explicitIsIntrinsic = isUnresolvedIntrinsicBlock(gsi['OnDemandThroughput']);
    const readBlocks = [
      localEntry?.['ReadOnDemandThroughputSettings'],
      gsi['ReadOnDemandThroughputSettings'],
    ];
    const writeBlock = gsi['WriteOnDemandThroughputSettings'];
    out.set(name, {
      readDeclared:
        explicitOnDemand?.['MaxReadRequestUnits'] !== undefined ||
        explicitIsIntrinsic ||
        readBlocks.some(
          (block) =>
            asRecord(block)?.['MaxReadRequestUnits'] !== undefined ||
            isUnresolvedIntrinsicBlock(block)
        ),
      writeDeclared:
        explicitOnDemand?.['MaxWriteRequestUnits'] !== undefined ||
        explicitIsIntrinsic ||
        asRecord(writeBlock)?.['MaxWriteRequestUnits'] !== undefined ||
        isUnresolvedIntrinsicBlock(writeBlock),
    });
  }
  return out;
}
