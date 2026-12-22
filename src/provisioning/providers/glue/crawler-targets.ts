import { coerceCfnBoolean } from '../../config-shape.js';
import type {
  CrawlerTargets,
  SchemaChangePolicy,
  RecrawlPolicy,
  LineageConfiguration,
  LakeFormationConfiguration,
} from '@aws-sdk/client-glue';
import { coerceNumber } from './shared.js';

export function buildCrawlerCommonFields(p: Record<string, unknown>): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  if (p['DatabaseName'] !== undefined) r['DatabaseName'] = p['DatabaseName'] as string;
  if (p['Description'] !== undefined) r['Description'] = p['Description'] as string;
  if (p['Classifiers'] !== undefined) r['Classifiers'] = p['Classifiers'] as string[];
  if (p['TablePrefix'] !== undefined) r['TablePrefix'] = p['TablePrefix'] as string;
  if (p['Schedule'] !== undefined) {
    const sched = p['Schedule'];
    if (typeof sched === 'string') {
      r['Schedule'] = sched;
    } else if (typeof sched === 'object' && sched !== null) {
      const wrap = sched as Record<string, unknown>;
      if (wrap['ScheduleExpression'] !== undefined) {
        r['Schedule'] = wrap['ScheduleExpression'] as string;
      }
    }
  }
  if (p['SchemaChangePolicy'] !== undefined) {
    r['SchemaChangePolicy'] = p['SchemaChangePolicy'] as SchemaChangePolicy;
  }
  if (p['RecrawlPolicy'] !== undefined) {
    r['RecrawlPolicy'] = p['RecrawlPolicy'] as RecrawlPolicy;
  }
  if (p['LineageConfiguration'] !== undefined) {
    r['LineageConfiguration'] = p['LineageConfiguration'] as LineageConfiguration;
  }
  if (p['LakeFormationConfiguration'] !== undefined) {
    r['LakeFormationConfiguration'] = p['LakeFormationConfiguration'] as LakeFormationConfiguration;
  }
  if (p['Configuration'] !== undefined) r['Configuration'] = p['Configuration'] as string;
  if (p['CrawlerSecurityConfiguration'] !== undefined) {
    r['CrawlerSecurityConfiguration'] = p['CrawlerSecurityConfiguration'] as string;
  }
  return r;
}

/** SDK spells these `scanAll` / `scanRate`, and its serializer silently drops the CFn spelling. */
const CFN_TO_SDK_DYNAMODB_TARGET_KEYS: Record<string, string> = {
  ScanAll: 'scanAll',
  ScanRate: 'scanRate',
};

/** The SDK serializer forwards strings verbatim, so stringly typed CFn values must be coerced here. */
const SDK_DYNAMODB_TARGET_NUMERIC_KEYS: readonly string[] = ['scanRate'];

const SDK_DYNAMODB_TARGET_BOOLEAN_KEYS: readonly string[] = ['scanAll'];

function coerceBoolean(value: unknown): unknown {
  if (typeof value === 'string') return coerceCfnBoolean(value) ?? value;
  return value;
}

const SDK_TO_CFN_DYNAMODB_TARGET_KEYS: Record<string, string> = {
  scanAll: 'ScanAll',
  scanRate: 'ScanRate',
};

function renameRecordKeys(
  entry: unknown,
  renames: Record<string, string>,
  numericKeys: readonly string[] = [],
  booleanKeys: readonly string[] = []
): unknown {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
    const key = renames[k] ?? k;
    if (numericKeys.includes(key)) out[key] = coerceNumber(v);
    else if (booleanKeys.includes(key)) out[key] = coerceBoolean(v);
    else out[key] = v;
  }
  return out;
}

function renameCrawlerTargetList(
  targets: Record<string, unknown>,
  key: string,
  renames: Record<string, string>,
  numericKeys: readonly string[] = [],
  booleanKeys: readonly string[] = []
): Record<string, unknown> {
  const list = targets[key];
  if (!Array.isArray(list)) return targets;
  return {
    ...targets,
    [key]: list.map((entry) => renameRecordKeys(entry, renames, numericKeys, booleanKeys)),
  };
}

export function toSdkCrawlerTargets(targets: Record<string, unknown>): CrawlerTargets {
  return renameCrawlerTargetList(
    targets,
    'DynamoDBTargets',
    CFN_TO_SDK_DYNAMODB_TARGET_KEYS,
    SDK_DYNAMODB_TARGET_NUMERIC_KEYS,
    SDK_DYNAMODB_TARGET_BOOLEAN_KEYS
  ) as CrawlerTargets;
}

export function toCfnCrawlerTargets(targets: Record<string, unknown>): Record<string, unknown> {
  return renameCrawlerTargetList(targets, 'DynamoDBTargets', SDK_TO_CFN_DYNAMODB_TARGET_KEYS);
}
