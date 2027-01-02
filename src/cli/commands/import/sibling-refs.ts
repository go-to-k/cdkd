import { cfnRefValueFromPhysicalId } from '../../../deployment/intrinsic-resolver/ref-values.js';
import type { TemplateResource } from '../../../types/resource.js';
import { storedName } from '../../../provisioning/stored-name.js';
import type { DeployedLookup } from './deployed-side.js';
import type { IdSpelling } from './recorded-spelling.js';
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

/**
 * A reference only the deployed template has counts too, as an import can read it, unless it closes
 * a cycle.
 */
export function inRefOrder<T extends { logicalId: string; resource: TemplateResource }>(
  resources: readonly T[],
  deployedOf: DeployedLookup = () => undefined
): T[] {
  const byId = new Map(resources.map((r) => [r.logicalId, r]));
  const targetsOf = (logicalId: string, properties: unknown): Set<string> => {
    const found = new Set<string>();
    refTargets(properties, found);
    return new Set([...found].filter((id) => id !== logicalId && byId.has(id)));
  };
  const parents = new Map(
    resources.map((r) => [r.logicalId, targetsOf(r.logicalId, r.resource.Properties)])
  );
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set([from]);
    for (const id of seen) {
      if (id === to) return true;
      for (const next of parents.get(id)!) seen.add(next);
    }
    return false;
  };
  for (const { logicalId } of resources) {
    const own = parents.get(logicalId)!;
    const deployed = deployedOf(logicalId);
    for (const id of targetsOf(logicalId, deployed?.declared)) {
      if (!deployed!.siblings.has(id)) continue;
      if (!own.has(id) && !reaches(id, logicalId)) own.add(id);
    }
  }
  const ordered: T[] = [];
  const visited = new Set<string>();
  const visit = (entry: T): void => {
    if (visited.has(entry.logicalId)) return;
    visited.add(entry.logicalId);
    for (const id of parents.get(entry.logicalId)!) visit(byId.get(id)!);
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

function spelledRow(row: ImportRow, spelling: IdSpelling): ImportRow {
  if (row.outcome !== 'imported' || row.physicalId === undefined) return row;
  const physicalId = spelling(row.resourceType, row.physicalId);
  return physicalId === row.physicalId ? row : { ...row, physicalId };
}

/** `refValues` holds an override as the import records it; `spelling` decides that. */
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
  deployedOf?: DeployedLookup,
  spelling: IdSpelling = storedName
): Promise<ImportRow[]> {
  const refValues = new Map(overrides);
  for (const { logicalId, resource } of resources) {
    const override = overrides.get(logicalId);
    if (override !== undefined) refValues.set(logicalId, spelling(resource.Type, override));
  }
  const imported = new Map<string, ImportRow>();
  const rows: ImportRow[] = [];
  for (const entry of inRefOrder(resources, deployedOf)) {
    const row = spelledRow(await importRow(entry, refValues, imported), spelling);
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
