/**
 * Propagated tags belong in the desired and recorded properties: drift's expected side includes
 * them.
 */

import { isIntrinsicShaped } from './create-only-properties.js';
import { hasNoRegistrySchema } from './describe-type.js';
import { defineOwnKey, hasOwnKey, ownValue } from '../utils/own-keys.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import type { CloudFormationTemplate } from '../types/resource.js';

export const NESTED_STACK_ROW_TYPE = 'AWS::CloudFormation::Stack';

const PROPAGATE_AT_LAUNCH_TYPES: ReadonlySet<string> = new Set([
  'AWS::AutoScaling::AutoScalingGroup',
]);

export type StackTagTarget =
  | { readonly kind: 'apply'; readonly property: string; readonly shape: 'array' | 'object' }
  | { readonly kind: 'replicas' }
  | { readonly kind: 'skip'; readonly fromRecord?: RecordedTagProperty }
  | {
      readonly kind: 'unknown';
      readonly reason: string;
      readonly fromRecord?: RecordedTagProperty;
    };

/**
 * After a failed lookup, the property whose recorded stack tags prove that the type takes them:
 * only a `Tags` the bundled schema does not list, or any `*Tags` of a type it does not know.
 */
export type RecordedTagProperty = 'Tags' | '*Tags';

export interface ApplyStackTagsResult {
  readonly template: CloudFormationTemplate;
  readonly warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function nonEmptyStackTags(
  tags: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> | undefined {
  return tags !== undefined && Object.keys(tags).length > 0 ? tags : undefined;
}

export function stackTagCandidateTypes(template: CloudFormationTemplate): string[] {
  const types = new Set<string>();
  const resources = isRecord(template.Resources) ? template.Resources : {};
  for (const resource of Object.values(resources)) {
    if (!isRecord(resource)) continue;
    const type = resource['Type'];
    if (typeof type !== 'string') continue;
    if (type === NESTED_STACK_ROW_TYPE || hasNoRegistrySchema(type)) continue;
    types.add(type);
  }
  return [...types];
}

function declaredListKeys(
  entries: readonly unknown[]
): { definite: Set<string>; conditional: Set<string> } | undefined {
  const definite = new Set<string>();
  const conditional = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) return undefined;
    if (isIntrinsicShaped(entry)) {
      const branches = entry['Fn::If'];
      if (!Array.isArray(branches) || branches.length !== 3) return undefined;
      for (const branch of branches.slice(1)) {
        if (isRecord(branch) && branch['Ref'] === 'AWS::NoValue') continue;
        if (!isRecord(branch) || isIntrinsicShaped(branch)) return undefined;
        const key = branch['Key'];
        if (typeof key !== 'string') return undefined;
        conditional.add(key);
      }
      continue;
    }
    const key = entry['Key'];
    if (typeof key !== 'string') return undefined;
    definite.add(key);
  }
  return { definite, conditional };
}

function mergeList(
  current: readonly unknown[],
  stackTags: Readonly<Record<string, string>>,
  resourceType: string
): unknown[] | undefined {
  const declared = declaredListKeys(current);
  if (declared === undefined) return undefined;
  const added: unknown[] = [];
  for (const [key, value] of Object.entries(stackTags)) {
    if (declared.definite.has(key)) continue;
    if (declared.conditional.has(key)) return undefined;
    added.push(
      PROPAGATE_AT_LAUNCH_TYPES.has(resourceType)
        ? { Key: key, Value: value, PropagateAtLaunch: true }
        : { Key: key, Value: value }
    );
  }
  return added.length === 0 ? [...current] : [...current, ...added];
}

function mergeMap(
  current: Record<string, unknown>,
  stackTags: Readonly<Record<string, string>>
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) defineOwnKey(merged, key, value);
  for (const [key, value] of Object.entries(stackTags)) {
    if (!hasOwnKey(merged, key)) defineOwnKey(merged, key, value);
  }
  return merged;
}

function mergeReplicas(
  replicas: unknown,
  stackTags: Readonly<Record<string, string>>,
  resourceType: string
): unknown[] | undefined {
  if (!Array.isArray(replicas)) return undefined;
  const merged: unknown[] = [];
  for (const replica of replicas) {
    if (!isRecord(replica) || isIntrinsicShaped(replica)) return undefined;
    const declared = hasOwnKey(replica, 'Tags') ? replica['Tags'] : undefined;
    const current = isRecord(declared) && declared['Ref'] === 'AWS::NoValue' ? undefined : declared;
    if (current !== undefined && !Array.isArray(current)) return undefined;
    const tags = mergeList(current ?? [], stackTags, resourceType);
    if (tags === undefined) return undefined;
    const next: Record<string, unknown> = { ...replica };
    defineOwnKey(next, 'Tags', tags);
    merged.push(next);
  }
  return merged;
}

function notApplied(logicalId: string, resourceType: string, why: string): string {
  return safeMsg`Stack tags were not applied to ${displayIdent(logicalId)} (${resourceType}): ${why}. CloudFormation would tag it; cdkd leaves its tags as the template declares them.`;
}

/** Never mutate the input template or any cached copy of it. */
export function applyStackTags(
  template: CloudFormationTemplate,
  stackTags: Readonly<Record<string, string>> | undefined,
  targetOf: (resourceType: string, logicalId: string) => StackTagTarget
): ApplyStackTagsResult {
  const tags = nonEmptyStackTags(stackTags);
  const warnings: string[] = [];
  if (tags === undefined || !isRecord(template.Resources)) return { template, warnings };
  let resources: Record<string, unknown> | undefined;
  const warnedTypes = new Set<string>();
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    if (!isRecord(resource)) continue;
    const type = resource['Type'];
    if (typeof type !== 'string') continue;
    if (type === NESTED_STACK_ROW_TYPE || hasNoRegistrySchema(type)) continue;
    const target = targetOf(type, logicalId);
    if (target.kind === 'skip') continue;
    if (target.kind === 'unknown') {
      if (!warnedTypes.has(type)) {
        warnedTypes.add(type);
        warnings.push(
          safeMsg`Stack tags were not applied to resources of type ${type}: ${target.reason}.`
        );
      }
      continue;
    }
    const properties = resource['Properties'];
    if (properties !== undefined && (!isRecord(properties) || isIntrinsicShaped(properties))) {
      warnings.push(notApplied(logicalId, type, 'its Properties are not a literal map'));
      continue;
    }
    let property: string;
    let merged: unknown;
    let why: string;
    if (target.kind === 'replicas') {
      property = 'Replicas';
      merged = mergeReplicas(isRecord(properties) ? properties[property] : undefined, tags, type);
      why =
        'its Replicas is not a literal list, or a replica or its Tags is an intrinsic or holds a tag whose key cdkd cannot read';
    } else {
      property = target.property;
      const current = isRecord(properties) ? properties[property] : undefined;
      if (current === undefined) {
        merged =
          target.shape === 'array'
            ? mergeList([], tags, type)
            : mergeMap({} as Record<string, unknown>, tags);
      } else if (target.shape === 'array' && Array.isArray(current)) {
        merged = mergeList(current, tags, type);
      } else if (target.shape === 'object' && isRecord(current) && !isIntrinsicShaped(current)) {
        merged = mergeMap(current, tags);
      }
      why = `its ${property} is an intrinsic or holds a tag whose key cdkd cannot read`;
    }
    if (merged === undefined) {
      warnings.push(notApplied(logicalId, type, why));
      continue;
    }
    resources ??= { ...template.Resources };
    const nextProperties: Record<string, unknown> = { ...(properties ?? {}) };
    defineOwnKey(nextProperties, property, merged);
    defineOwnKey(resources, logicalId, { ...resource, Properties: nextProperties });
  }
  return {
    template:
      resources === undefined
        ? template
        : { ...template, Resources: resources as CloudFormationTemplate['Resources'] },
    warnings,
  };
}

function recordedTagKeys(
  value: unknown
): { shape: 'array' | 'object'; keys: string[] } | undefined {
  if (Array.isArray(value)) {
    const keys: string[] = [];
    for (const entry of value) {
      if (!isRecord(entry) || typeof entry['Key'] !== 'string') return undefined;
      if (Object.keys(entry).some((member) => member !== 'Key' && member !== 'Value')) {
        return undefined;
      }
      keys.push(entry['Key']);
    }
    return { shape: 'array', keys };
  }
  if (!isRecord(value) || Object.values(value).some((v) => typeof v === 'object')) return undefined;
  return { shape: 'object', keys: Object.keys(value) };
}

/**
 * Where a record of an earlier deploy holds a stack tag the template does not declare, for a type
 * whose schema cannot be read: leaving the stack tags off there would remove them from AWS.
 */
export function recordedStackTagTarget(
  declared: unknown,
  recorded: unknown,
  stackTags: Readonly<Record<string, string>>,
  from: RecordedTagProperty
): StackTagTarget | undefined {
  if (!isRecord(recorded)) return undefined;
  const found: { property: string; shape: 'array' | 'object' }[] = [];
  for (const [property, value] of Object.entries(recorded)) {
    if (from === 'Tags' ? property !== 'Tags' : !property.endsWith('Tags')) continue;
    const tags = recordedTagKeys(value);
    if (tags === undefined) continue;
    const own = isRecord(declared) ? ownValue(declared, property) : undefined;
    const ownKeys = Array.isArray(own)
      ? own.map((entry: unknown) => (isRecord(entry) ? entry['Key'] : undefined))
      : isRecord(own)
        ? Object.keys(own)
        : [];
    if (tags.keys.some((key) => hasOwnKey(stackTags, key) && !ownKeys.includes(key))) {
      found.push({ property, shape: tags.shape });
    }
  }
  const target = found.find(({ property }) => property === 'Tags') ?? found[0];
  return target === undefined ? undefined : { kind: 'apply', ...target };
}

export function literalRowTags(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return {};
  if (!Array.isArray(value)) return undefined;
  const tags: Record<string, string> = {};
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const key = entry['Key'];
    const tagValue = entry['Value'];
    if (typeof key !== 'string' || typeof tagValue !== 'string') return undefined;
    defineOwnKey(tags, key, tagValue);
  }
  return tags;
}

export function childStackTags(
  parentTags: Readonly<Record<string, string>> | undefined,
  rowTags: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentTags ?? {})) defineOwnKey(merged, key, value);
  for (const [key, value] of Object.entries(rowTags ?? {})) defineOwnKey(merged, key, value);
  return merged;
}

export function sameTags(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined
): boolean {
  const left = Object.entries(a ?? {});
  const right = b ?? {};
  if (left.length !== Object.keys(right).length) return false;
  return left.every(([key, value]) => hasOwnKey(right, key) && right[key] === value);
}
