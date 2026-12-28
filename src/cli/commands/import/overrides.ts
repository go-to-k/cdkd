import { readFileSync, writeFileSync } from 'node:fs';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../../utils/json-parse-failure.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import type { SiblingLookup } from './address-in-id.js';
import type { CfnOverrideMergeStats, ImportRow } from './types.js';

export function stackShown(stackName: string): string {
  return isPasteableIdent(stackName)
    ? `stack '${stackName}'`
    : 'a stack whose name is not a plain identifier';
}

export function mergeCfnDerivedOverrides(params: {
  cfnMapping: ReadonlyMap<string, string>;
  template: CloudFormationTemplate;
  templateLogicalIds: ReadonlySet<string>;
  overrides: Map<string, string>;
}): CfnOverrideMergeStats {
  const { cfnMapping, template, templateLogicalIds, overrides } = params;
  const stats: CfnOverrideMergeStats = {
    derived: 0,
    skippedNonImportable: 0,
    skippedNotInTemplate: 0,
    skippedNestedStackRow: 0,
    overriddenByUser: 0,
  };
  for (const [logicalId, physicalId] of cfnMapping) {
    if (!templateLogicalIds.has(logicalId)) {
      if (Object.prototype.hasOwnProperty.call(template.Resources, logicalId)) {
        stats.skippedNonImportable++;
      } else {
        stats.skippedNotInTemplate++;
      }
      continue;
    }
    if (template.Resources[logicalId]?.Type === NESTED_STACK_RESOURCE_TYPE) {
      stats.skippedNestedStackRow++;
      continue;
    }
    if (overrides.has(logicalId)) {
      stats.overriddenByUser++;
      continue;
    }
    overrides.set(logicalId, physicalId);
    stats.derived++;
  }
  return stats;
}

export function formatCfnOverrideMergeDetail(stats: CfnOverrideMergeStats): string {
  const detail: string[] = [];
  if (stats.overriddenByUser > 0)
    detail.push(`${stats.overriddenByUser} already overridden by --resource`);
  if (stats.skippedNonImportable > 0)
    detail.push(`${stats.skippedNonImportable} non-importable (e.g. CDKMetadata)`);
  if (stats.skippedNotInTemplate > 0)
    detail.push(`${stats.skippedNotInTemplate} not in the synthesized template`);
  if (stats.skippedNestedStackRow > 0)
    detail.push(`${stats.skippedNestedStackRow} nested-stack row(s) handled separately`);
  return detail.length > 0 ? ` (${detail.join(', ')})` : '';
}

export function substituteOverrideRefs(value: unknown, overrides: Map<string, string>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v) => substituteOverrideRefs(v, overrides));
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'Ref' && typeof obj['Ref'] === 'string') {
    const refTarget = obj['Ref'] as string;
    const resolved = overrides.get(refTarget);
    if (resolved !== undefined) {
      return resolved;
    }
    return value;
  }
  // Use defineOwnKey: a `__proto__` template key assigned directly would become the bag's
  // prototype.
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    defineOwnKey(result, k, substituteOverrideRefs(v, overrides));
  }
  return result;
}

/**
 * Attributes whose value is the physical id, for a parent that a child's import() looks up. Only
 * `Ref` is substituted for the types left out.
 */
const PHYSICAL_ID_ATTRIBUTE: Readonly<Record<string, string>> = { 'AWS::EMR::Cluster': 'Id' };

export function substituteParentIdGetAtts(value: unknown, siblings: SiblingLookup): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => substituteParentIdGetAtts(v, siblings));
  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0]![0] === 'Fn::GetAtt') {
    const getAtt: unknown = entries[0]![1];
    const [target, attribute] =
      typeof getAtt === 'string' ? getAtt.split('.') : Array.isArray(getAtt) ? getAtt : [];
    const parent = typeof target === 'string' ? siblings(target) : undefined;
    return parent !== undefined &&
      Object.hasOwn(PHYSICAL_ID_ATTRIBUTE, parent.resourceType) &&
      PHYSICAL_ID_ATTRIBUTE[parent.resourceType] === attribute
      ? parent.physicalId
      : value;
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of entries) defineOwnKey(result, k, substituteParentIdGetAtts(v, siblings));
  return result;
}

/**
 * --resource-mapping and --resource-mapping-inline are mutually exclusive; --resource wins over
 * either.
 */
export function parseResourceOverrides(
  flags: string[] | undefined,
  mappingFile: string | undefined,
  mappingInline: string | undefined
): Map<string, string> {
  const map = new Map<string, string>();

  if (mappingFile && mappingInline) {
    throw new Error(
      '--resource-mapping and --resource-mapping-inline are mutually exclusive; pass only one.'
    );
  }

  if (mappingFile) {
    let raw: string;
    try {
      raw = readFileSync(mappingFile, 'utf-8');
    } catch (err) {
      throw new Error(
        `Failed to read --resource-mapping file '${mappingFile}': ` + describeAwsFailure(err).detail
      );
    }
    const parsed = parseMappingJson(raw, `--resource-mapping file '${mappingFile}'`);
    for (const [key, value] of Object.entries(parsed)) {
      map.set(key, value);
    }
  }

  if (mappingInline) {
    const parsed = parseMappingJson(mappingInline, '--resource-mapping-inline');
    for (const [key, value] of Object.entries(parsed)) {
      map.set(key, value);
    }
  }

  for (const entry of flags ?? []) {
    const eq = entry.indexOf('=');
    if (eq <= 0 || eq === entry.length - 1) {
      throw new Error(`--resource expects 'logicalId=physicalId', got '${entry}'`);
    }
    map.set(entry.slice(0, eq), entry.slice(eq + 1));
  }

  return map;
}

function parseMappingJson(raw: string, source: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // V8's SyntaxError quotes the input: keep its text out of the thrown message, debug log only.
    getLogger().debug(safeMsg`${source} failed to parse: ${parseFailureDebugDetail(err)}`);
    throw new Error(
      `Failed to parse ${source} as JSON: ` + describeJsonParseFailure(err, utf8ByteLength(raw))
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${source} must be a JSON object {logicalId: physicalId}`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      throw new Error(`${source}: value for '${key}' must be a string, got ${typeof value}`);
    }
    out[key] = value;
  }
  return out;
}

export function writeRecordedMapping(filePath: string, rows: ImportRow[]): void {
  const logger = getLogger();
  const map: Record<string, string> = {};
  for (const row of rows) {
    // Exclude deployed-only rows: --resource-mapping refuses ids the synthesized template does not
    // declare.
    if (row.outcome === 'imported' && row.physicalId && row.deployedOnly !== true) {
      map[row.logicalId] = row.physicalId;
    }
  }
  const body = JSON.stringify(map, null, 2) + '\n';
  try {
    writeFileSync(filePath, body, 'utf-8');
    logger.info(`Wrote resolved mapping to ${filePath} (${Object.keys(map).length} entry(ies))`);
  } catch (err) {
    const msg = describeAwsFailure(err).detail;
    logger.error(
      `Failed to write --record-resource-mapping file '${filePath}': ${msg}. ` +
        `Continuing — the import already resolved every physical id in memory.`
    );
  }
}

export function collectImportableResources(
  template: CloudFormationTemplate
): { logicalId: string; resource: TemplateResource }[] {
  const out: { logicalId: string; resource: TemplateResource }[] = [];
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    out.push({ logicalId, resource });
  }
  return out;
}
