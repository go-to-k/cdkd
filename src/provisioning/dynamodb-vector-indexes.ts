/** UpdateTable allows one vector index Create or Delete per call, with no in-place modify. */

import type {
  CreateVectorIndexAction,
  VectorIndex,
  VectorIndexDescription,
  VectorIndexUpdate,
} from '@aws-sdk/client-dynamodb';
import { coerceCfnInteger } from './config-shape.js';

type Entry = Record<string, unknown>;

export function vectorIndexesByName(value: unknown): Map<string, Entry> {
  const out = new Map<string, Entry>();
  if (!Array.isArray(value)) return out;
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const name = (entry as Entry)['IndexName'];
    if (typeof name === 'string') out.set(name, entry as Entry);
  }
  return out;
}

export function vectorIndexesShapeDetail(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    return `VectorIndexes must be a list, got ${value === null ? 'null' : typeof value}`;
  }
  const named = (value as unknown[]).every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as Entry)['IndexName'] === 'string'
  );
  return named ? undefined : `every VectorIndexes entry must carry a string IndexName`;
}

export function vectorIndexForSend(entry: Entry): VectorIndex & CreateVectorIndexAction {
  const out: Entry = {};
  for (const key of ['IndexName', 'VectorAttribute', 'Projection', 'DistanceFunction']) {
    if (entry[key] !== undefined) out[key] = entry[key];
  }
  if (entry['Dimensions'] !== undefined) {
    out['Dimensions'] = coerceCfnInteger(entry['Dimensions']) ?? entry['Dimensions'];
  }
  if (entry['SearchSchema'] !== undefined) out['SearchSchema'] = entry['SearchSchema'];
  return out as unknown as VectorIndex & CreateVectorIndexAction;
}

export function vectorIndexesForCreate(value: unknown): VectorIndex[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return value as VectorIndex[];
  return (value as unknown[]).map((entry) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? vectorIndexForSend(entry as Entry)
      : (entry as VectorIndex)
  );
}

function sortedByJson(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return [...(list as unknown[])].sort((a, b) => {
    const x = JSON.stringify(a) ?? '';
    const y = JSON.stringify(b) ?? '';
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

export function vectorIndexKey(entry: Entry | VectorIndexDescription): string {
  const e = entry as Entry;
  const projection = e['Projection'];
  const normalizedProjection =
    typeof projection === 'object' && projection !== null && !Array.isArray(projection)
      ? {
          ProjectionType: (projection as Entry)['ProjectionType'],
          NonKeyAttributes: sortedByJson(nonEmpty((projection as Entry)['NonKeyAttributes'])),
        }
      : projection;
  const attribute = e['VectorAttribute'];
  return JSON.stringify([
    e['IndexName'],
    typeof attribute === 'object' && attribute !== null
      ? (attribute as Entry)['AttributeName']
      : attribute,
    coerceCfnInteger(e['Dimensions']) ?? e['Dimensions'],
    e['DistanceFunction'],
    normalizedProjection,
    sortedByJson(
      Array.isArray(e['SearchSchema']) && (e['SearchSchema'] as unknown[]).length > 0
        ? (e['SearchSchema'] as unknown[]).map((s) =>
            typeof s === 'object' && s !== null
              ? {
                  AttributeName: (s as Entry)['AttributeName'],
                  SearchSchemaElementType: (s as Entry)['SearchSchemaElementType'],
                }
              : s
          )
        : nonEmpty(e['SearchSchema'])
    ),
  ]);
}

/** An empty list reads as absent: AWS may report [] where the template omits the member. */
function nonEmpty(value: unknown): unknown {
  return Array.isArray(value) && value.length === 0 ? undefined : value;
}

export interface VectorIndexPlan {
  ops: VectorIndexUpdate[];
  changed: string[];
  adopted: string[];
  alreadyGone: string[];
}

export function planVectorIndexUpdates(
  previous: unknown,
  desired: unknown,
  live: readonly VectorIndexDescription[] | undefined
): VectorIndexPlan {
  const prevByName = vectorIndexesByName(previous);
  const desiredByName = vectorIndexesByName(desired);
  const liveByName =
    live === undefined
      ? undefined
      : new Map(
          live
            .filter((d) => typeof d.IndexName === 'string')
            .map((d) => [d.IndexName as string, d] as const)
        );
  const plan: VectorIndexPlan = { ops: [], changed: [], adopted: [], alreadyGone: [] };
  const liveHolds = (name: string, entry: Entry): boolean => {
    const l = liveByName?.get(name);
    return (
      l !== undefined && l.IndexStatus !== 'DELETING' && vectorIndexKey(l) === vectorIndexKey(entry)
    );
  };

  for (const name of prevByName.keys()) {
    if (desiredByName.has(name)) continue;
    const l = liveByName?.get(name);
    // A DELETING index counts as gone: a second Delete is refused once it is gone.
    if (liveByName !== undefined && (l === undefined || l.IndexStatus === 'DELETING')) {
      plan.alreadyGone.push(name);
      continue;
    }
    plan.ops.push({ Delete: { IndexName: name } });
  }
  for (const [name, entry] of desiredByName) {
    const before = prevByName.get(name);
    if (before === undefined) {
      const l = liveByName?.get(name);
      if (l === undefined || l.IndexStatus === 'DELETING') {
        plan.ops.push({ Create: vectorIndexForSend(entry) });
      } else if (liveHolds(name, entry)) {
        plan.adopted.push(name);
      } else {
        plan.changed.push(name);
      }
      continue;
    }
    if (vectorIndexKey(before) === vectorIndexKey(entry)) continue;
    if (!liveHolds(name, entry)) plan.changed.push(name);
  }
  return plan;
}

export function readbackVectorIndexes(
  live: readonly VectorIndexDescription[] | undefined
): Entry[] | undefined {
  if (live === undefined || live.length === 0) return undefined;
  return live.map((d) => {
    const out: Entry = {};
    if (d.IndexName !== undefined) out['IndexName'] = d.IndexName;
    if (d.VectorAttribute !== undefined) out['VectorAttribute'] = d.VectorAttribute;
    if (d.Dimensions !== undefined) out['Dimensions'] = d.Dimensions;
    if (d.DistanceFunction !== undefined) out['DistanceFunction'] = d.DistanceFunction;
    if (d.Projection !== undefined) out['Projection'] = d.Projection;
    if (d.SearchSchema !== undefined && d.SearchSchema.length > 0) {
      out['SearchSchema'] = d.SearchSchema;
    }
    return out;
  });
}

export function vectorIndexesSettled(live: readonly VectorIndexDescription[] | undefined): boolean {
  return (live ?? []).every((d) => d.IndexStatus === undefined || d.IndexStatus === 'ACTIVE');
}
