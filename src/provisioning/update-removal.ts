import type { ResourceProvider, ResourceUpdateResult, UpdateContext } from '../types/resource.js';
import { safeMsg } from '../utils/display-safe.js';

/**
 * CloudFormation usually resets a removed property, but most AWS update APIs treat an absent field
 * as "no change".
 */

export function clearOnUpdateRemoval<T>(
  newValue: T | undefined,
  previousValue: T | undefined,
  clearValue: T
): T | undefined {
  if (newValue !== undefined) return newValue;
  if (previousValue !== undefined) return clearValue;
  return undefined;
}

const NONE: readonly string[] = Object.freeze([]);
const NONE_REMOVED: ReadonlySet<string> = new Set();

export function removedTemplateKeys(
  baseline: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>
): readonly string[] {
  if (typeof baseline !== 'object' || baseline === null || Array.isArray(baseline)) return NONE;
  let removed: string[] | undefined;
  for (const key of Object.keys(baseline)) {
    if (baseline[key] !== undefined && desired[key] === undefined) (removed ??= []).push(key);
  }
  return removed ?? NONE;
}

function copyDeclared(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyDeclared);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) out[key] = copyDeclared(member);
  return out;
}

function injectDeclared(
  declared: ReadonlyMap<string, unknown> | undefined,
  removed: readonly string[],
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (declared === undefined) return properties;
  let out: Record<string, unknown> | undefined;
  for (const key of removed) {
    if (!declared.has(key)) continue;
    out ??= { ...properties };
    out[key] = copyDeclared(declared.get(key));
  }
  return out ?? properties;
}

/**
 * Strip injected keys from `effectiveProperties`, or state records them and every later deploy
 * sees them removed again.
 */
export function withoutInjectedRemovals<R extends ResourceUpdateResult>(
  result: R,
  injected: readonly string[]
): R {
  const effective = result.effectiveProperties;
  if (effective === undefined || !injected.some((key) => Object.hasOwn(effective, key))) {
    return result;
  }
  const recorded = { ...effective };
  for (const key of injected) delete recorded[key];
  return { ...result, effectiveProperties: recorded } as R;
}

export interface RemovalPreparation {
  properties: Record<string, unknown>;
  injected: readonly string[];
  context: Pick<UpdateContext, 'removedProperties'>;
  unhandled: readonly string[];
}

/**
 * Compute once per update, before any retry loop; `baseline` is the previous template, never a
 * whole AWS readback, whose undeclared keys would all read as removed.
 */
export function prepareRemovalForUpdate(
  provider: ResourceProvider,
  resourceType: string,
  desired: Record<string, unknown>,
  baseline: Readonly<Record<string, unknown>>
): RemovalPreparation {
  const removed = removedTemplateKeys(baseline, desired);
  const context = { removedProperties: removed.length === 0 ? NONE_REMOVED : new Set(removed) };
  if (removed.length === 0) {
    return { properties: desired, injected: NONE, context, unhandled: NONE };
  }
  const declared = provider.removalDefaults?.get(resourceType);
  const handled = provider.removalHandledInUpdate?.get(resourceType);
  const properties = injectDeclared(declared, removed, desired);
  const injected = declared === undefined ? NONE : removed.filter((key) => declared.has(key));
  if (handled === undefined) return { properties, injected, context, unhandled: NONE };
  const unhandled = removed.filter((key) => !declared?.has(key) && !handled.has(key));
  return { properties, injected, context, unhandled };
}

export function withRemovalDefaults(
  declarations: ResourceProvider['removalDefaults'],
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Record<string, unknown> {
  if (context?.removedProperties !== undefined) return properties;
  const declared = declarations?.get(resourceType);
  if (declared === undefined) return properties;
  return injectDeclared(declared, removedTemplateKeys(previousProperties, properties), properties);
}

export function removalWarning(
  logicalId: string,
  resourceType: string,
  unhandled: readonly string[],
  caller: 'deploy' | 'rollback' = 'deploy'
): string {
  const one = unhandled.length === 1;
  const names = `${one ? 'property' : 'properties'} ${unhandled.join(', ')}`;
  return caller === 'rollback'
    ? safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'is' : 'are'} absent from the state being restored; the rollback leaves the value the failed deploy applied in place (CloudFormation would reset it to its default).`
    : safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'was' : 'were'} removed from the template; cdkd leaves the current AWS value in place (CloudFormation would reset it to its default).`;
}
