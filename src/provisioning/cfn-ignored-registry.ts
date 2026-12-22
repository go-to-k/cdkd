/**
 * Keyed by region, as registries lag each other. Import only the stack-scope reader, or
 * property-coverage.ts cycles.
 */
import { ambientRegion } from '../utils/stack-aws-scope.js';

const confirmed = new Map<string, Set<string>>();

function scopedKey(resourceType: string): string {
  return `${ambientRegion() ?? ''}|${resourceType}`;
}

export function isCfnIgnoredProperty(resourceType: string, property: string): boolean {
  return confirmed.get(scopedKey(resourceType))?.has(property) === true;
}

export function recordCfnIgnoredProperties(
  resourceType: string,
  properties: Iterable<string>
): void {
  const key = scopedKey(resourceType);
  let keys = confirmed.get(key);
  if (keys === undefined) {
    keys = new Set();
    confirmed.set(key, keys);
  }
  for (const property of properties) keys.add(property);
}

const present = new Map<string, Set<string>>();

export function isLiveSchemaProperty(resourceType: string, property: string): boolean {
  return present.get(scopedKey(resourceType))?.has(property) === true;
}

export function recordLiveSchemaProperties(
  resourceType: string,
  properties: Iterable<string>
): void {
  const key = scopedKey(resourceType);
  let keys = present.get(key);
  if (keys === undefined) {
    keys = new Set();
    present.set(key, keys);
  }
  for (const property of properties) keys.add(property);
}

export function resetCfnIgnoredPropertiesForTest(): void {
  confirmed.clear();
  present.clear();
}
