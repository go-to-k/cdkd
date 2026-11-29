/**
 * Which removed resources a `cdkd refactor` would keep (go-to-k/cdkd#5203):
 * the hint `cdkd diff` and `cdkd deploy`'s approval prompt append to a
 * DELETE row, as the AWS CDK CLI appends `(moved to ..., run 'cdk refactor')`.
 *
 * Only the cheap structural pass, on rows a diff already holds: a DELETE
 * pairs with a CREATE of the same type, in any stack of the same environment,
 * whose properties are {@link looselyEqual}, when each is the other's ONLY
 * such candidate. No AWS call. A hint is a suggestion: `cdkd refactor`
 * re-checks every pair with its own diff before writing anything.
 */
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

/**
 * A CREATE row, with the resources it references that stay in the stack
 * (go-to-k/cdkd#6797): `looselyEqual` cannot compare a `Ref` to one of them.
 */
export type HintCreateSide = RefactorCreateSide & {
  stayingReferences?: readonly string[];
  /** The CREATE rows of the same stack it references: renames, or new resources. */
  createdReferences?: readonly string[];
};

/** A DELETE row, with the logical ids its record's template referenced. */
export type HintDeleteSide = RefactorDeleteSide & { recordedDependencies?: readonly string[] };

/** One stack's unpaired rows, and the environment it deploys to. */
export interface RefactorHintStack {
  /** Keys the result: unique per entry, since one name can deploy to two regions. */
  id: string;
  stackName: string;
  /** Rows pair only within one environment (account and region). */
  env: string;
  creates: readonly HintCreateSide[];
  deletes: readonly HintDeleteSide[];
}

/**
 * Could the record be the CREATE renamed? A CREATE referencing a resource that
 * stays in the stack is the record only when the record referenced it too: a
 * subscription or queue policy now aimed at ANOTHER existing queue is a new
 * resource (go-to-k/cdkd#6797), as the AWS CDK CLI's digest, which covers what
 * a resource references, says. A record with no `dependencies` field, or a
 * reference to a resource the diff creates (itself maybe a rename), stays loose.
 */
function referencesAgree(
  create: HintCreateSide,
  record: HintDeleteSide,
  sameStack: boolean,
  isNew: (logicalId: string) => boolean
): boolean {
  // A reference to a CREATE no record pairs with is a new resource: the pair
  // is not a rename either (a subscription to a queue created in its place).
  if ((create.createdReferences ?? []).some(isNew)) return false;
  const staying = create.stayingReferences ?? [];
  if (staying.length === 0) return true;
  // Logical ids name resources per stack: across stacks they cannot be compared.
  if (!sameStack) return false;
  if (record.recordedDependencies === undefined) return true;
  return staying.every((id) => record.recordedDependencies!.includes(id));
}

/** Where a removed resource reappears. */
export interface MovedTo {
  stackName: string;
  logicalId: string;
}

/** stack entry id -> removed logical id -> where it reappears. */
export type RefactorHints = Map<string, Map<string, MovedTo>>;

/** The unambiguous pairs across `stacks`, keyed by the DELETE row's stack entry and id. */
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
    // One pass pairs every CREATE whose references agree, given which CREATEs
    // are new.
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
    // A CREATE left unpaired is new, and stays new: each pass may unpair a
    // CREATE referencing one (A -> B -> C, C new), so repeat until the new set
    // stops growing, at most once per CREATE.
    const isNew = new Set<Create>();
    // A CREATE no record can pair with (not a candidate: an unpairable type,
    // or one referencing a change) is new from the start.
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

/** One stack's rows as pairing sides. */
export interface RefactorSides {
  creates: HintCreateSide[];
  deletes: HintDeleteSide[];
}

/**
 * The logical ids a record's rollback-orphan entries name: the next deploy
 * settles them, so `cdkd refactor` pairs neither side of one (as
 * `planStackRefactor`). Takes the field's value as read, of any shape: an
 * entry that is not an object with a string `logicalId` names nothing.
 */
export function rollbackOrphanIds(orphans: unknown): Set<string> {
  return new Set(
    (Array.isArray(orphans) ? (orphans as unknown[]) : [])
      .map((o) =>
        o !== null && typeof o === 'object' ? (o as { logicalId?: unknown }).logicalId : undefined
      )
      .filter((id): id is string => typeof id === 'string')
  );
}

/**
 * A stack's CREATE and DELETE rows as pairing sides (a DELETE carries the
 * record's properties), leaving out the ids in `exclude`, and every CREATE
 * of `template` that references, directly or not, a resource this diff
 * UPDATEs, or CREATEs with no DELETE row of its type to be a rename of
 * (go-to-k/cdkd#6097): as a `fn.currentVersion` after a code change, or an
 * API Gateway deployment after an added method, that is a new resource, which
 * `cdkd refactor` refuses to pair. The rows here are the diff BEFORE any
 * rename, so the verdict is a hint either way: a referenced CREATE that may be
 * a rename itself is not counted, and an UPDATE a rename would settle is.
 * `cdkd refactor`'s confirming diff decides.
 */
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
  // A resource that stays: an UPDATE or NO_CHANGE row, or a record the diff
  // does not delete (the approval prompt's rows leave NO_CHANGE out).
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

/** The hint a DELETE row carries, as the AWS CDK CLI words it. */
export function movedToHint(movedTo: MovedTo): string {
  return (
    ` (moved to ${displayIdent(movedTo.stackName)}.${displayIdent(movedTo.logicalId)}, ` +
    `run ${proseQuoted(cdkdRemedy('cdkd refactor'))} to keep it)`
  );
}

/** `changes` with each removal's hint attached; the rest unchanged. */
export function withMovedTo(
  changes: readonly DestructiveChange[],
  hints: ReadonlyMap<string, MovedTo> | undefined
): DestructiveChange[] {
  return changes.map((change) => {
    // go-to-k/cdkd#7235: an old copy shares its id with the live new copy,
    // which is no removal a refactor keeps.
    const movedTo =
      change.impact === 'WILL_DESTROY' && change.oldCopy !== true
        ? hints?.get(change.logicalId)
        : undefined;
    return movedTo === undefined ? change : { ...change, movedTo };
  });
}
