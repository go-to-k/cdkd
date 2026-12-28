import { cfnRefValueFromPhysicalId } from '../../../deployment/intrinsic-resolver/ref-values.js';
import type { TemplateResource } from '../../../types/resource.js';
import type { ImportRow } from './types.js';

/** `{"Fn::GetAtt": ["X", "Attr"]}` or `{"Fn::GetAtt": "X.Attr"}`. */
export function getAttTarget(node: object): { logicalId: string; attribute: string } | undefined {
  const entries = Object.entries(node);
  if (entries.length !== 1 || entries[0]![0] !== 'Fn::GetAtt') return undefined;
  const getAtt: unknown = entries[0]![1];
  const [logicalId, attribute, ...rest]: unknown[] =
    typeof getAtt === 'string'
      ? (/^([^.]+)\.(.+)$/.exec(getAtt)?.slice(1) ?? [])
      : Array.isArray(getAtt)
        ? getAtt
        : [];
  return typeof logicalId === 'string' && typeof attribute === 'string' && rest.length === 0
    ? { logicalId, attribute }
    : undefined;
}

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
  const getAtt = getAttTarget(obj);
  if (getAtt !== undefined) {
    out.add(getAtt.logicalId);
    return;
  }
  for (const v of Object.values(obj)) refTargets(v, out);
}

/** The properties CloudFormation deployed: an import can read a reference only they have. */
export type DeployedPropertiesLookup = (logicalId: string) => Record<string, unknown> | undefined;

export function inRefOrder<T extends { logicalId: string; resource: TemplateResource }>(
  resources: readonly T[],
  deployedOf: DeployedPropertiesLookup = () => undefined
): T[] {
  const byId = new Map(resources.map((r) => [r.logicalId, r]));
  const ordered: T[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (entry: T): void => {
    if (state.has(entry.logicalId)) return;
    state.set(entry.logicalId, 'visiting');
    const targets = new Set<string>();
    refTargets(entry.resource.Properties, targets);
    refTargets(deployedOf(entry.logicalId), targets);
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
  importRow: (
    entry: T,
    refValues: Map<string, string>,
    imported: ReadonlyMap<string, ImportRow>
  ) => Promise<ImportRow>,
  deployedOf?: DeployedPropertiesLookup
): Promise<ImportRow[]> {
  const refValues = new Map(overrides);
  const imported = new Map<string, ImportRow>();
  const rows: ImportRow[] = [];
  for (const entry of inRefOrder(resources, deployedOf)) {
    const row = await importRow(entry, refValues, imported);
    rows.push(row);
    if (row.outcome === 'imported') imported.set(entry.logicalId, row);
    const refValue = overrides.has(entry.logicalId) ? undefined : adoptedRefValue(row);
    if (refValue !== undefined) refValues.set(entry.logicalId, refValue);
  }
  const templateIndex = new Map(resources.map(({ logicalId }, i) => [logicalId, i]));
  return rows.sort(
    (a, b) => (templateIndex.get(a.logicalId) ?? 0) - (templateIndex.get(b.logicalId) ?? 0)
  );
}
