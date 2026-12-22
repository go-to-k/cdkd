import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import type { DestructiveChange } from './destructive-changes.js';
import { displayIdent } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import {
  changedDependencyOf,
  isPairableType,
  looselyEqual,
  referencedLogicalIds,
  type RefactorCreateSide,
  type RefactorDeleteSide,
} from './refactor-pairing.js';

export type HintCreateSide = RefactorCreateSide & {
  stayingReferences?: readonly string[];
  createdReferences?: readonly string[];
};

export type HintDeleteSide = RefactorDeleteSide & { recordedDependencies?: readonly string[] };

export interface RefactorHintStack {
  id: string;
  stackName: string;
  env: string;
  creates: readonly HintCreateSide[];
  deletes: readonly HintDeleteSide[];
}

function referencesAgree(
  create: HintCreateSide,
  record: HintDeleteSide,
  sameStack: boolean,
  isNew: (logicalId: string) => boolean
): boolean {
  if ((create.createdReferences ?? []).some(isNew)) return false;
  const staying = create.stayingReferences ?? [];
  if (staying.length === 0) return true;
  if (!sameStack) return false;
  if (record.recordedDependencies === undefined) return true;
  return staying.every((id) => record.recordedDependencies!.includes(id));
}

export interface MovedTo {
  stackName: string;
  logicalId: string;
}

export type RefactorHints = Map<string, Map<string, MovedTo>>;

export function findRefactorHints(stacks: readonly RefactorHintStack[]): RefactorHints {
  const hints: RefactorHints = new Map();
  for (const env of new Set(stacks.map((s) => s.env))) {
    const envStacks = stacks.filter((s) => s.env === env);
    const deletes = envStacks.flatMap((s) =>
      s.deletes.filter((d) => isPairableType(d.resourceType)).map((row) => ({ stack: s, row }))
    );
    const creates = envStacks.flatMap((s) =>
      s.creates.filter((c) => isPairableType(c.resourceType)).map((row) => ({ stack: s, row }))
    );
    if (deletes.length === 0 || creates.length === 0) continue;

    type Create = (typeof creates)[number];
    type Delete = (typeof deletes)[number];
    const pairUp = (isNewIn: (c: Create, logicalId: string) => boolean): Map<Create, Delete> => {
      const matchesOf = new Map<Create, Delete[]>();
      const claims = new Map<Delete, number>();
      for (const c of creates) {
        const matches = deletes.filter(
          (d) =>
            d.row.resourceType === c.row.resourceType &&
            looselyEqual(c.row.properties, d.row.properties) &&
            referencesAgree(c.row, d.row, c.stack === d.stack, (id) => isNewIn(c, id))
        );
        matchesOf.set(c, matches);
        for (const d of matches) claims.set(d, (claims.get(d) ?? 0) + 1);
      }
      const pairs = new Map<Create, Delete>();
      for (const c of creates) {
        const matches = matchesOf.get(c) ?? [];
        if (matches.length === 1 && claims.get(matches[0]!) === 1) pairs.set(c, matches[0]!);
      }
      return pairs;
    };
    const isNew = new Set<Create>();
    const referencesNew = (c: Create, logicalId: string): boolean => {
      const referenced = creates.find(
        (other) => other.stack === c.stack && other.row.logicalId === logicalId
      );
      return referenced === undefined || isNew.has(referenced);
    };
    let pairs = pairUp(referencesNew);
    for (;;) {
      const grown = creates.filter((c) => !pairs.has(c) && !isNew.has(c));
      if (grown.length === 0) break;
      for (const c of grown) isNew.add(c);
      pairs = pairUp(referencesNew);
    }
    for (const [c, d] of pairs) {
      let byId = hints.get(d.stack.id);
      if (byId === undefined) {
        byId = new Map();
        hints.set(d.stack.id, byId);
      }
      byId.set(d.row.logicalId, { stackName: c.stack.stackName, logicalId: c.row.logicalId });
    }
  }
  return hints;
}

export interface RefactorSides {
  creates: HintCreateSide[];
  deletes: HintDeleteSide[];
}

export function rollbackOrphanIds(orphans: unknown): Set<string> {
  return new Set(
    (Array.isArray(orphans) ? (orphans as unknown[]) : [])
      .map((o) =>
        o !== null && typeof o === 'object' ? (o as { logicalId?: unknown }).logicalId : undefined
      )
      .filter((id): id is string => typeof id === 'string')
  );
}

export function hintSidesOf(
  changes: Iterable<ResourceChange>,
  template: CloudFormationTemplate,
  exclude: ReadonlySet<string> = new Set(),
  records?: Readonly<Record<string, ResourceState>>
): RefactorSides {
  const rows = [...changes];
  const deletedTypes = new Set(
    rows.filter((c) => c.changeType === 'DELETE').map((c) => c.resourceType)
  );
  const updated = new Set(
    rows
      .filter(
        (c) =>
          c.changeType === 'UPDATE' ||
          (c.changeType === 'CREATE' && !deletedTypes.has(c.resourceType))
      )
      .map((c) => c.logicalId)
  );
  const deleted = new Set(rows.filter((c) => c.changeType === 'DELETE').map((c) => c.logicalId));
  const staying = new Set([
    ...rows
      .filter((c) => c.changeType === 'UPDATE' || c.changeType === 'NO_CHANGE')
      .map((c) => c.logicalId),
    ...Object.keys(records ?? {}).filter((id) => !deleted.has(id)),
  ]);
  const created = new Set(rows.filter((c) => c.changeType === 'CREATE').map((c) => c.logicalId));
  const creates: HintCreateSide[] = [];
  const deletes: HintDeleteSide[] = [];
  for (const change of rows) {
    if (exclude.has(change.logicalId)) continue;
    if (change.changeType === 'CREATE') {
      if (changedDependencyOf(template, change.logicalId, (id) => updated.has(id)) !== undefined) {
        continue;
      }
      const references = [...referencedLogicalIds(template, change.logicalId)];
      const stayingReferences = references.filter((id) => staying.has(id));
      const createdReferences = references.filter((id) => created.has(id));
      creates.push({
        logicalId: change.logicalId,
        resourceType: change.resourceType,
        properties: change.desiredProperties ?? {},
        ...(stayingReferences.length > 0 && { stayingReferences }),
        ...(createdReferences.length > 0 && { createdReferences }),
      });
    } else if (change.changeType === 'DELETE') {
      const record =
        records && Object.hasOwn(records, change.logicalId) ? records[change.logicalId] : undefined;
      const dependencies = record?.dependencies as unknown;
      deletes.push({
        logicalId: change.logicalId,
        resourceType: change.resourceType,
        properties: change.currentProperties ?? {},
        ...(Array.isArray(dependencies) && {
          recordedDependencies: dependencies.filter((id): id is string => typeof id === 'string'),
        }),
      });
    }
  }
  return { creates, deletes };
}

export function movedToHint(movedTo: MovedTo): string {
  return (
    ` (moved to ${displayIdent(movedTo.stackName)}.${displayIdent(movedTo.logicalId)}, ` +
    `run ${proseQuoted(cdkdRemedy('cdkd refactor'))} to keep it)`
  );
}

export function withMovedTo(
  changes: readonly DestructiveChange[],
  hints: ReadonlyMap<string, MovedTo> | undefined
): DestructiveChange[] {
  return changes.map((change) => {
    // An old copy shares its id with the live new copy and is not a removal a refactor keeps.
    const movedTo =
      change.impact === 'WILL_DESTROY' && change.oldCopy !== true
        ? hints?.get(change.logicalId)
        : undefined;
    return movedTo === undefined ? change : { ...change, movedTo };
  });
}
