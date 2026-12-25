import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import { isDeepStrictEqual } from 'node:util';
import type {
  GlobalSecondaryIndexDescription,
  LocalSecondaryIndexDescription,
} from '@aws-sdk/client-dynamodb';
import { configBooleanRefusal } from '../../config-shape.js';
import { isPlainCapacityBlock } from './table-helpers.js';
import { withoutOnDemandResetSentinels } from './capacity.js';
import {
  readbackWarmThroughput,
  sentWarmThroughputMembers,
  wasSentWarmThroughput,
} from './warm-throughput.js';

/**
 * Allow-list on purpose: DescribeTable adds non-CFn members and AWS-computed values that would
 * show as drift.
 */
export function reverseMapSecondaryIndex(
  live: GlobalSecondaryIndexDescription | LocalSecondaryIndexDescription,
  desired: Record<string, unknown> | undefined,
  bagInformative: boolean
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (live.IndexName !== undefined) out['IndexName'] = live.IndexName;
  if (live.KeySchema !== undefined) {
    out['KeySchema'] = live.KeySchema.map((element) => ({ ...element }));
  }
  if (live.Projection !== undefined) {
    const projection: Record<string, unknown> = {};
    if (live.Projection.ProjectionType !== undefined) {
      projection['ProjectionType'] = live.Projection.ProjectionType;
    }
    if (live.Projection.NonKeyAttributes !== undefined) {
      projection['NonKeyAttributes'] = [...live.Projection.NonKeyAttributes];
    }
    if (Object.keys(projection).length > 0) out['Projection'] = projection;
  }

  // Narrow per block: a GSI can report OnDemandThroughput or WarmThroughput without
  // ProvisionedThroughput.
  if (
    'ProvisionedThroughput' in live &&
    indexDeclares(desired, 'ProvisionedThroughput', bagInformative) &&
    live.ProvisionedThroughput
  ) {
    const provisioned = live.ProvisionedThroughput;
    const pt: Record<string, unknown> = {};
    if (provisioned.ReadCapacityUnits !== undefined) {
      pt['ReadCapacityUnits'] = provisioned.ReadCapacityUnits;
    }
    if (provisioned.WriteCapacityUnits !== undefined) {
      pt['WriteCapacityUnits'] = provisioned.WriteCapacityUnits;
    }
    if (Object.keys(pt).length > 0) out['ProvisionedThroughput'] = pt;
  }
  if (
    'OnDemandThroughput' in live &&
    indexDeclares(desired, 'OnDemandThroughput', bagInformative) &&
    live.OnDemandThroughput
  ) {
    const onDemand = live.OnDemandThroughput;
    const odt: Record<string, unknown> = {};
    if (onDemand.MaxReadRequestUnits !== undefined) {
      odt['MaxReadRequestUnits'] = onDemand.MaxReadRequestUnits;
    }
    if (onDemand.MaxWriteRequestUnits !== undefined) {
      odt['MaxWriteRequestUnits'] = onDemand.MaxWriteRequestUnits;
    }
    const ceilings = withoutOnDemandResetSentinels(odt);
    if (ceilings !== undefined && Object.keys(ceilings).length > 0) {
      out['OnDemandThroughput'] = ceilings;
    }
  }
  if (
    'WarmThroughput' in live &&
    indexDeclares(desired, 'WarmThroughput', bagInformative) &&
    live.WarmThroughput
  ) {
    const wt = readbackWarmThroughput(
      live.WarmThroughput,
      bagInformative ? sentWarmThroughputMembers(desired?.['WarmThroughput']) : undefined,
      bagInformative ? desired?.['WarmThroughput'] : undefined
    );
    if (wt !== undefined) out['WarmThroughput'] = wt;
  }
  return out;
}

export const SDK_ONLY_INDEX_MEMBERS = [
  'IndexStatus',
  'Backfilling',
  'IndexSizeBytes',
  'ItemCount',
  'IndexArn',
] as const;

export const SDK_ONLY_THROUGHPUT_MEMBERS = [
  'NumberOfDecreasesToday',
  'LastIncreaseDateTime',
  'LastDecreaseDateTime',
] as const;

export function canonicalizeStaleIndexDescription(element: unknown): unknown {
  if (typeof element !== 'object' || element === null || Array.isArray(element)) return element;
  const entry = element as Record<string, unknown>;
  const copy = { ...entry };
  let changed = false;
  for (const member of SDK_ONLY_INDEX_MEMBERS) {
    if (member in copy) {
      delete copy[member];
      changed = true;
    }
  }
  const pt = copy['ProvisionedThroughput'];
  if (isPlainCapacityBlock(pt) && SDK_ONLY_THROUGHPUT_MEMBERS.some((member) => member in pt)) {
    changed = true;
    const trimmed = { ...pt };
    for (const member of SDK_ONLY_THROUGHPUT_MEMBERS) delete trimmed[member];
    const placeholder =
      (trimmed['ReadCapacityUnits'] ?? 0) === 0 && (trimmed['WriteCapacityUnits'] ?? 0) === 0;
    if (placeholder) delete copy['ProvisionedThroughput'];
    else copy['ProvisionedThroughput'] = trimmed;
  }
  const warm = copy['WarmThroughput'];
  if (isPlainCapacityBlock(warm) && 'Status' in warm) {
    delete copy['WarmThroughput'];
    changed = true;
  }
  return changed ? copy : element;
}

/** Returns `list` itself when no element holds an SDK-only member. */
export function canonicalizeStaleIndexList(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  const canonical = list.map(canonicalizeStaleIndexDescription);
  return canonical.every((element, i) => element === list[i]) ? list : canonical;
}

/**
 * Ignores key order, unlike JSON.stringify: template and readback order Projection keys
 * differently.
 */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  const toJson = (v: unknown): unknown =>
    v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as unknown);
  return isDeepStrictEqual(toJson(a), toJson(b));
}

/**
 * Must stay in step with applyGsiUpdates' walk and messages; refuses before update() makes any
 * mutating call.
 */
export function gsiUnsendableChangeRefusal(
  previousGsis: unknown,
  desiredGsis: unknown,
  logicalId: string
): string | undefined {
  const asEntries = (value: unknown): Array<Record<string, unknown>> | undefined =>
    value === undefined || value === null
      ? []
      : Array.isArray(value)
        ? value.filter(
            (entry): entry is Record<string, unknown> =>
              typeof entry === 'object' && entry !== null && Boolean(entry['IndexName'])
          )
        : undefined;
  const prev = asEntries(previousGsis);
  const desired = asEntries(desiredGsis);
  if (prev === undefined || desired === undefined) return undefined;
  const prevByName = new Map(prev.map((g) => [String(g['IndexName']), g]));
  for (const gsi of desired) {
    const name = String(gsi['IndexName']);
    const before = prevByName.get(name);
    if (before === undefined) {
      if (!gsi['KeySchema']) {
        return `GlobalSecondaryIndex ${name} on DynamoDB table ${logicalId} is missing KeySchema`;
      }
    } else if (
      !sameJsonValue(before['KeySchema'], gsi['KeySchema']) ||
      !sameJsonValue(before['Projection'], gsi['Projection'])
    ) {
      return (
        `GlobalSecondaryIndex ${name} on DynamoDB table ${logicalId} changed its ` +
        `KeySchema or Projection, which DynamoDB cannot modify in place. Rename the ` +
        `index (so it is dropped and re-created) or replace the table.`
      );
    }
  }
  return undefined;
}

/** Must answer "would cdkd send this block", matching each block's write-side rule. */
export function indexDeclares(
  desired: Record<string, unknown> | undefined,
  key: string,
  bagInformative: boolean
): boolean {
  if (!bagInformative) return true;
  const value = desired?.[key];
  return key === 'WarmThroughput' ? wasSentWarmThroughput(value) : Boolean(value);
}

export function declaresIndexList(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

export function deletionProtectionRefusal(value: unknown, logicalId: string): string | undefined {
  return configBooleanRefusal(
    { DeletionProtectionEnabled: value },
    'DeletionProtectionEnabled',
    `AWS::DynamoDB::Table ${logicalId}`
  );
}

export function localSecondaryIndexesKey(value: unknown): string {
  if (value === undefined || value === null) return '[]';
  if (!Array.isArray(value)) return JSON.stringify(value);
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const entries = value.map((entry) => {
    if (!isRecord(entry)) return JSON.stringify(entry);
    const keySchema = Array.isArray(entry['KeySchema'])
      ? entry['KeySchema'].map((element) =>
          isRecord(element)
            ? { AttributeName: element['AttributeName'], KeyType: element['KeyType'] }
            : element
        )
      : entry['KeySchema'];
    const projection = entry['Projection'];
    const projectionKey = isRecord(projection)
      ? {
          ProjectionType: projection['ProjectionType'],
          NonKeyAttributes: Array.isArray(projection['NonKeyAttributes'])
            ? projection['NonKeyAttributes'].length > 0
              ? [...(projection['NonKeyAttributes'] as unknown[])].map(String).sort()
              : undefined
            : projection['NonKeyAttributes'],
        }
      : projection;
    return JSON.stringify({
      IndexName: entry['IndexName'],
      KeySchema: keySchema,
      Projection: projectionKey,
    });
  });
  return JSON.stringify(entries.sort());
}

export function desiredIndexEntriesByName(value: unknown): Map<string, Record<string, unknown>> {
  const byName = new Map<string, Record<string, unknown>>();
  if (!declaresIndexList(value)) return byName;
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const name = (entry as Record<string, unknown>)['IndexName'];
    if (typeof name === 'string') byName.set(name, entry as Record<string, unknown>);
  }
  return byName;
}

export function projectIndexesOnto(
  live: unknown,
  recorded: unknown,
  desired: unknown,
  attempted: ReadonlySet<string> = new Set()
): unknown[] | undefined {
  if (!Array.isArray(live)) return undefined;
  const named = new Set<string>([...attempted].filter(isUsableAttemptedName));
  for (const list of [recorded, desired]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list as unknown[]) {
      const name =
        typeof entry === 'object' && entry !== null
          ? (entry as Record<string, unknown>)['IndexName']
          : undefined;
      if (typeof name === 'string') named.add(name);
    }
  }
  const kept = (live as unknown[]).filter((entry) => {
    const name =
      typeof entry === 'object' && entry !== null
        ? (entry as Record<string, unknown>)['IndexName']
        : undefined;
    return typeof name === 'string' && named.has(name);
  });
  return kept.length > 0 ? kept : undefined;
}
