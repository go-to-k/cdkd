import type { ResourceState } from '../types/state.js';

export interface FsxRouteAttempts {
  key: string;
  lists: readonly string[][];
}

export function routeIds(config: unknown): string[] | undefined {
  const ids = (config as Record<string, unknown> | undefined)?.['RouteTableIds'];
  return Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string' && /^rtb-[0-9a-f]+$/.test(id))
    ? ids
    : undefined;
}

/** An empty association list can be absent in a read, but an absent configuration is unknown. */
export function readRouteIds(config: unknown): string[] | undefined {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  return (config as Record<string, unknown>)['RouteTableIds'] === undefined ? [] : routeIds(config);
}

type Bag = Record<string, unknown>;

interface RouteEvent {
  at: number;
  kind: 'declaration' | 'attempt' | 'snapshot';
  ids: string[] | undefined;
}

export interface RouteEvidence {
  retained?: string[] | undefined;
  pending: string[][];
}

function declaration(bag: Bag | undefined): string[] | undefined {
  return routeIds(bag?.['OntapConfiguration']) ?? routeIds(bag?.['OpenZFSConfiguration']);
}

/** Reuse only the same resource's journal and versions already visited by capture.
 * An unchanged state save after a failed attempt is not a new declaration. */
export class FsxRouteHistory {
  private readonly events: RouteEvent[] = [];
  private earliest: string[] | undefined;

  private readonly physicalId: string;

  constructor(physicalId: string) {
    this.physicalId = physicalId;
  }

  note(bag: Bag | undefined, at: number, kind: RouteEvent['kind']): void {
    this.events.push({ at, kind, ids: declaration(bag) });
  }

  before(record: ResourceState): void {
    this.earliest = declaration(record.properties);
  }

  previous(current: ResourceState, baseline?: ResourceState): RouteEvidence | undefined {
    if (current.physicalId !== this.physicalId || current.observedProperties) return undefined;
    const held = baseline?.observedProperties;
    const evidence: RouteEvidence = {
      retained:
        declaration(baseline?.properties) ??
        readRouteIds(held?.['OntapConfiguration'] ?? held?.['OpenZFSConfiguration']) ??
        this.earliest,
      pending: [],
    };
    let declared = baseline ? declaration(baseline.properties) : this.earliest;
    // At the same timestamp, the journal was visited newest first, failures before successes.
    const events = this.events
      .slice()
      .reverse()
      .sort((a, b) => a.at - b.at);
    events.push({ at: Infinity, kind: 'snapshot', ids: declaration(current.properties) });
    for (const { kind, ids } of events) {
      if (kind === 'attempt') {
        if (ids) evidence.pending.push(ids);
        continue;
      }
      const repeated =
        ids &&
        declared &&
        ids.length === declared.length &&
        ids.every((id) => declared!.includes(id));
      declared = ids;
      if (!ids || (kind === 'snapshot' && repeated)) continue;
      evidence.retained = ids;
      evidence.pending = [];
    }
    return evidence;
  }
}

/** An omitted list keeps its previous associations. Only an interrupted
 * write's possible route changes can advance that baseline. */
export function withSettledRoutes(
  prior: ResourceState | undefined,
  target: ResourceState,
  read: Record<string, unknown>,
  attempts?: FsxRouteAttempts,
  history?: RouteEvidence
): ((bag: Bag) => Bag) | undefined {
  if (
    (prior && (prior.provisionedBy !== 'sdk' || prior.physicalId !== target.physicalId)) ||
    target.provisionedBy !== 'sdk' ||
    target.resourceType !== 'AWS::FSx::FileSystem'
  )
    return undefined;
  const key =
    attempts?.key ??
    ['OntapConfiguration', 'OpenZFSConfiguration'].find((k) => target.properties?.[k]);
  if (!key) return undefined;
  const live = routeIds(read[key]);
  if (!live) return undefined;
  const declared = routeIds(target.properties?.[key]);
  const ids = new Set(declared);
  if (!declared) {
    if (Object.hasOwn(target.properties?.[key] ?? {}, 'RouteTableIds')) return undefined;
    const before =
      history?.retained ??
      routeIds(prior?.properties?.[key]) ??
      readRouteIds(prior?.observedProperties?.[key]);
    const pending = [...(attempts?.lists ?? []), ...(history?.pending ?? [])];
    if (!before && !pending.length) return undefined;
    for (const id of before ?? []) ids.add(id);
    for (const list of pending) {
      for (const id of before ?? []) if (!list.includes(id) && !live.includes(id)) ids.delete(id);
      for (const id of list) if (live.includes(id)) ids.add(id);
    }
  }
  return (bag) => {
    const config = bag[key] as Bag | undefined;
    if (!config || !readRouteIds(config)) return bag;
    return { ...bag, [key]: { ...config, RouteTableIds: [...ids] } };
  };
}
