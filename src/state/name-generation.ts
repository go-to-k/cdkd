/**
 * Generated names must be a pure function of the state record, so a re-run after a crash derives
 * the same name.
 */
import type { ResourceState, StackOrphanRecord, StackState } from '../types/state.js';
import { displayIdent } from '../utils/display-safe.js';
import {
  isNameGeneration,
  stackInstanceNameSuffix,
  type StackScope,
} from '../provisioning/resource-name.js';

export class MalformedNameGenerationError extends Error {
  constructor(where: string, reason: 'malformed' | 'exhausted' = 'malformed') {
    super(
      `The state record holds a name generation for ${displayIdent(where)} that is ` +
        (reason === 'exhausted'
          ? 'too large to derive the next one from (the next is not a safe integer). '
          : 'not a non-negative integer. ') +
        'cdkd does not guess which name the resource was given, since the next ' +
        "replacement's name derives from it; restore the field from an earlier version of " +
        'state.json.'
    );
    this.name = 'MalformedNameGenerationError';
  }
}

function generationAfter(generation: number, logicalId: string): number {
  const next = generation + 1;
  if (!isNameGeneration(next)) throw new MalformedNameGenerationError(logicalId, 'exhausted');
  return next;
}

/**
 * Absent = 0, but an invalid present value must throw: read as 0, a replacement reuses the first
 * generation's name.
 */
export function nameGenerationOf(
  record: Pick<ResourceState, 'nameGeneration'>,
  logicalId: string
): number {
  const value = record.nameGeneration;
  if (value === undefined) return 0;
  if (!isNameGeneration(value)) throw new MalformedNameGenerationError(logicalId);
  return value;
}

export function nameGenerationHighWaterOf(
  record: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'>,
  logicalId: string
): number {
  const generation = nameGenerationOf(record, logicalId);
  const high = record.nameGenerationHigh;
  if (high === undefined) return generation;
  if (!isNameGeneration(high)) throw new MalformedNameGenerationError(logicalId);
  return Math.max(generation, high);
}

export function retiredNameGenerationsOf(
  state: Pick<StackState, 'retiredNameGenerations'>
): ReadonlyMap<string, number> {
  const raw = state.retiredNameGenerations;
  const out = new Map<string, number>();
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedNameGenerationError('retiredNameGenerations');
  }
  for (const [logicalId, value] of Object.entries(raw)) {
    if (!isNameGeneration(value)) throw new MalformedNameGenerationError(logicalId);
    out.set(logicalId, value);
  }
  return out;
}

export function nameGenerationsOf(
  state: Pick<StackState, 'resources' | 'retiredNameGenerations'>
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const [logicalId, retired] of retiredNameGenerationsOf(state)) {
    out.set(logicalId, generationAfter(retired, logicalId));
  }
  for (const [logicalId, record] of Object.entries(state.resources ?? {})) {
    if (record === null || typeof record !== 'object') continue;
    out.set(logicalId, nameGenerationOf(record, logicalId));
  }
  return out;
}

export function nextNameGeneration(
  record: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh' | 'physicalId'>,
  logicalId: string,
  stackInstanceId: string
): number {
  let next = generationAfter(nameGenerationHighWaterOf(record, logicalId), logicalId);
  const physicalId = typeof record.physicalId === 'string' ? record.physicalId.toLowerCase() : '';
  while (physicalId.includes(stackInstanceNameSuffix(stackInstanceId, logicalId, next))) {
    next = generationAfter(next, logicalId);
  }
  return next;
}

export function replacementNameGeneration(
  record: ResourceState,
  logicalId: string,
  stackInstanceId: string | undefined,
  keepsName: boolean
): {
  generation: number | undefined;
  fields: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'>;
} {
  if (stackInstanceId === undefined || keepsName) {
    return { generation: undefined, fields: nameGenerationCarriedFrom(record) };
  }
  const generation = nextNameGeneration(record, logicalId, stackInstanceId);
  return { generation, fields: nameGenerationField(generation) };
}

export function nameGenerationField(generation: number): Pick<ResourceState, 'nameGeneration'> {
  return generation === 0 ? {} : { nameGeneration: generation };
}

/**
 * Every writer that rebuilds a `ResourceState` field by field for the SAME resource must spread
 * this; a replacement must not, as it takes a new generation.
 */
export function nameGenerationCarriedFrom(
  previous: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'> | null | undefined
): Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'> {
  return {
    ...(previous?.nameGeneration !== undefined && { nameGeneration: previous.nameGeneration }),
    ...(previous?.nameGenerationHigh !== undefined && {
      nameGenerationHigh: previous.nameGenerationHigh,
    }),
  };
}

export function withNameGenerationReached<T extends ResourceState>(
  record: T,
  logicalId: string,
  reached: number | undefined
): T {
  if (reached === undefined || !isNameGeneration(reached)) return record;
  if (reached <= nameGenerationHighWaterOf(record, logicalId)) return record;
  return { ...record, nameGenerationHigh: reached };
}

export function retiredNameGenerationsAfter(
  state: Pick<StackState, 'stackInstanceId' | 'retiredNameGenerations'>,
  leaving: Iterable<{
    logicalId: string;
    record: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'>;
  }>
): Pick<StackState, 'retiredNameGenerations'> {
  if (state.stackInstanceId === undefined) return {};
  const retired = new Map(retiredNameGenerationsOf(state));
  let changed = false;
  for (const { logicalId, record } of leaving) {
    const reached = nameGenerationHighWaterOf(record, logicalId);
    const before = retired.get(logicalId);
    if (before !== undefined && before >= reached) continue;
    retired.set(logicalId, reached);
    changed = true;
  }
  if (!changed) {
    return state.retiredNameGenerations === undefined
      ? {}
      : { retiredNameGenerations: state.retiredNameGenerations };
  }
  return { retiredNameGenerations: Object.fromEntries(retired) };
}

export function nameScopeOf(
  stackName: string,
  stackInstanceId: string | undefined,
  state: Pick<StackState, 'resources' | 'retiredNameGenerations'> | null | undefined
): StackScope {
  return {
    stackName,
    stackInstanceId,
    nameGenerations:
      stackInstanceId === undefined ? undefined : nameGenerationsOf(state ?? { resources: {} }),
  };
}

export interface RolledBackCreate {
  logicalId: string;
  resourceType?: string;
  record: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'> | undefined;
  nameGeneration?: unknown;
}

/**
 * Skip malformed values, never throw: a rollback that already took the resource back must still
 * save.
 */
function rolledBackCreateReached(create: RolledBackCreate): number {
  let reached = 0;
  for (const value of [
    create.record?.nameGeneration,
    create.record?.nameGenerationHigh,
    create.nameGeneration,
  ]) {
    if (isNameGeneration(value)) reached = Math.max(reached, value);
  }
  return reached;
}

/**
 * Spread after `stackInstanceIdCarriedFrom`. Re-creates take a new name: SQS and Secrets Manager
 * refuse a just-deleted one for a while.
 */
export function retiredAfterRollback(
  state: Pick<StackState, 'stackInstanceId' | 'retiredNameGenerations'>,
  orphaned: readonly StackOrphanRecord[],
  rolledBackCreates: readonly RolledBackCreate[] = []
): Pick<StackState, 'retiredNameGenerations'> {
  return retiredNameGenerationsAfter(state, [
    ...orphaned.map((o) => ({ logicalId: o.logicalId, record: o.state })),
    ...rolledBackCreates.map((c) => ({
      logicalId: c.logicalId,
      record: { nameGenerationHigh: rolledBackCreateReached(c) },
    })),
  ]);
}

export function nameGenerationReachedField(
  previous: Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'>,
  logicalId: string
): Pick<ResourceState, 'nameGenerationHigh'> {
  const reached = nameGenerationHighWaterOf(previous, logicalId);
  return reached === 0 ? {} : { nameGenerationHigh: reached };
}

/** A malformed generation must never stop a destroy. */
export function retiredNameGenerationsLeaving(
  state: Pick<StackState, 'stackInstanceId' | 'retiredNameGenerations' | 'resources'>,
  remaining: Readonly<Record<string, unknown>>
): Pick<StackState, 'retiredNameGenerations'> {
  try {
    return retiredNameGenerationsAfter(
      state,
      Object.entries(state.resources ?? {})
        .filter(
          ([logicalId, record]) =>
            !Object.hasOwn(remaining, logicalId) && record !== null && typeof record === 'object'
        )
        .map(([logicalId, record]) => ({ logicalId, record }))
    );
  } catch {
    return state.retiredNameGenerations === undefined
      ? {}
      : { retiredNameGenerations: state.retiredNameGenerations };
  }
}
