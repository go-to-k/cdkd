import { cfnRefValueFromPhysicalId } from '../../../deployment/intrinsic-resolver/ref-values.js';
import type { TemplateResource } from '../../../types/resource.js';
import type { ImportRow } from './types.js';

function refTargets(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const v of value) refTargets(v, out);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'Ref' && typeof obj['Ref'] === 'string') {
    out.add(obj['Ref']);
    return;
  }
  for (const v of Object.values(obj)) refTargets(v, out);
}

export function inRefOrder<T extends { logicalId: string; resource: TemplateResource }>(
  resources: readonly T[]
): T[] {
  const byId = new Map(resources.map((r) => [r.logicalId, r]));
  const ordered: T[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (entry: T): void => {
    if (state.has(entry.logicalId)) return;
    state.set(entry.logicalId, 'visiting');
    const targets = new Set<string>();
    refTargets(entry.resource.Properties, targets);
    for (const id of targets) {
      const target = byId.get(id);
      if (target && id !== entry.logicalId) visit(target);
    }
    state.set(entry.logicalId, 'done');
    ordered.push(entry);
  };
  for (const entry of resources) visit(entry);
  return ordered;
}

export function adoptedRefValue(row: ImportRow): string | undefined {
  if (row.outcome !== 'imported' || typeof row.physicalId !== 'string' || !row.physicalId) {
    return undefined;
  }
  const attributes = row.attributes ?? {};
  const fromAttributes = (keys: readonly string[]): string | undefined => {
    for (const key of keys) {
      const value = attributes[key];
      if (typeof value === 'string' && value !== '') return value;
    }
    return undefined;
  };
  try {
    const value = cfnRefValueFromPhysicalId(row.resourceType, row.physicalId, fromAttributes);
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

export async function dispatchInRefOrder<
  T extends { logicalId: string; resource: TemplateResource },
>(
  resources: readonly T[],
  overrides: ReadonlyMap<string, string>,
  importRow: (entry: T, refValues: Map<string, string>) => Promise<ImportRow>
): Promise<ImportRow[]> {
  const refValues = new Map(overrides);
  const rows: ImportRow[] = [];
  for (const entry of inRefOrder(resources)) {
    const row = await importRow(entry, refValues);
    rows.push(row);
    const refValue = overrides.has(entry.logicalId) ? undefined : adoptedRefValue(row);
    if (refValue !== undefined) refValues.set(entry.logicalId, refValue);
  }
  const templateIndex = new Map(resources.map(({ logicalId }, i) => [logicalId, i]));
  return rows.sort(
    (a, b) => (templateIndex.get(a.logicalId) ?? 0) - (templateIndex.get(b.logicalId) ?? 0)
  );
}
