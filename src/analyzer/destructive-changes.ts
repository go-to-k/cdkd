import type { CloudFormationTemplate } from '../types/resource.js';
import {
  shouldRetainResource,
  type ResourceChange,
  type ResourceState,
  type StackState,
  type SupersededResourceRecord,
} from '../types/state.js';
import { displayIdent, displaySafe } from '../utils/display-safe.js';
import { movedToHint, type MovedTo } from './refactor-hints.js';
import { providerReplacementOldDeleted } from './diff-calculator/provider-replacement.js';
import { hasReplacementCeiling, isCertainReplacement } from './replacement-certainty.js';
import {
  isInlinePolicyType,
  isSupersededHeld,
  supersededResourcesOf,
} from '../deployment/superseded-resources.js';
import { replacesDeleteFirst } from '../deployment/delete-first-replacement-types.js';
import {
  plannedEarlyDeleteNote,
  type PlannedEarlyDelete,
} from '../deployment/rollback-executor/early-deleted-old.js';

/**
 * What a destructive change does to the existing physical resource. The same
 * four impacts the AWS CDK CLI treats as destructive for
 * `cdk diff --fail-on=destructive` and `cdk deploy --require-approval=destructive`
 * (aws/aws-cdk-cli#2011, #2021).
 */
export type DestructiveImpact = 'WILL_REPLACE' | 'MAY_REPLACE' | 'WILL_DESTROY' | 'WILL_ORPHAN';

/** A resource change that replaces, deletes or orphans an existing physical resource. */
export interface DestructiveChange {
  /** The stack the resource belongs to (a nested child's `<parent>~<logicalId>` state name). */
  stackName: string;
  logicalId: string;
  /** The recorded type for a removal or a replacement, so a `Type` change names the resource being replaced. */
  resourceType: string;
  /** The template's `aws:cdk:path` metadata, when the template still declares the resource. */
  constructPath?: string;
  impact: DestructiveImpact;
  /** A removal a `cdkd refactor` would keep: where the resource reappears (go-to-k/cdkd#5203). */
  movedTo?: MovedTo;
  /**
   * go-to-k/cdkd#6713: a `WILL_REPLACE` (or a delete-first type's
   * `MAY_REPLACE`, go-to-k/cdkd#6958) whose old copy the deploy deletes
   * before it succeeds, so a failed deploy's rollback re-creates it from its
   * recorded properties only ({@link plannedEarlyDelete}).
   */
  earlyDelete?: PlannedEarlyDelete;
  /**
   * go-to-k/cdkd#7235: not a template change but the old copy an earlier
   * deploy's replacement left in `supersededResources`, which the next deploy
   * deletes ({@link pendingOldCopyDeletes}). `logicalId` is the replaced
   * resource's, so the live record under it is the new copy.
   */
  oldCopy?: true;
}

/** Not a physical resource, so removing or replacing it destroys nothing. */
const IGNORED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['AWS::CDK::Metadata']);

const PATH_METADATA_KEY = 'aws:cdk:path';

/**
 * Collect the changes of one stack that replace, delete or orphan an existing
 * resource.
 *
 * - A `DELETE` destroys the resource, or orphans it when its recorded
 *   `DeletionPolicy` keeps it (`Retain` / `RetainExceptOnCreate`, which a
 *   deploy and a destroy both keep — {@link shouldRetainResource}).
 * - An `UPDATE` whose recorded type differs from the template's, or that
 *   changes a create-only property, replaces it. That is the same test the
 *   deploy engine's replacement decision applies. So does one the provider
 *   carries out by re-creating the resource (`providerReplacement`).
 * - A replacement CEILING (a `requiresReplacement` the diff set on a value it
 *   could not resolve yet, marked `inPlacePropagated` / `replacementPropagated`)
 *   is "may be replaced": only the deploy learns whether the value moves. It
 *   counts as destructive, as upstream counts `MAY_REPLACE`, since a false
 *   positive is the safe side for a gate.
 *
 * `records` is the state the diff was computed against, adopted rollback-orphan
 * records included, so a removal reads the `DeletionPolicy` the deploy will.
 */
export function findDestructiveChanges(
  stackName: string,
  changes: Iterable<ResourceChange>,
  records: Readonly<Record<string, ResourceState>>,
  template?: CloudFormationTemplate,
  /** `--recreate-via-*` targets: replaced by the deploy whatever their properties say. */
  recreateTargets: ReadonlySet<string> = new Set()
): DestructiveChange[] {
  const found: DestructiveChange[] = [];
  for (const change of changes) {
    const record = Object.hasOwn(records, change.logicalId) ? records[change.logicalId] : undefined;
    const resourceType = record?.resourceType ?? change.resourceType;
    if (
      IGNORED_RESOURCE_TYPES.has(resourceType) ||
      IGNORED_RESOURCE_TYPES.has(change.resourceType)
    ) {
      continue;
    }
    const impact =
      change.changeType === 'UPDATE' && recreateTargets.has(change.logicalId)
        ? 'WILL_REPLACE'
        : destructiveImpactOf(change, record);
    if (impact === undefined) continue;
    // A removed resource is no longer in the template: the path the deploy
    // that created it recorded is the one to show.
    // state.json is hand-editable: a non-string recorded path is ignored.
    const recorded = typeof record?.constructPath === 'string' ? record.constructPath : undefined;
    const constructPath = constructPathOf(template, change.logicalId) ?? recorded;
    // go-to-k/cdkd#6958: a delete-first type's order is its type's, so a
    // replacement the deploy may make (a VPC's attachment while the VPC
    // itself is replaced) carries the note too.
    const earlyDelete =
      impact === 'WILL_REPLACE' ||
      (impact === 'MAY_REPLACE' && replacesDeleteFirst(resourceType, change.resourceType))
        ? plannedEarlyDelete(change, resourceType, template, recreateTargets)
        : undefined;
    found.push({
      stackName,
      logicalId: change.logicalId,
      resourceType,
      ...(constructPath !== undefined && { constructPath }),
      impact,
      ...(earlyDelete !== undefined && { earlyDelete }),
    });
  }
  return found;
}

/**
 * go-to-k/cdkd#8666: the superseded entries a deploy keeps for a stack that
 * still uses them, each to the stacks holding it
 * (`oldCopiesKeptForConsumers`). Keyed by the entry object of the state read.
 */
export type OldCopiesKeptForConsumers = ReadonlyMap<SupersededResourceRecord, readonly string[]>;

/** go-to-k/cdkd#8666: an old copy the deploy keeps, for the stacks naming it. */
export interface KeptOldCopy {
  stackName: string;
  logicalId: string;
  resourceType: string;
  constructPath?: string;
  /** The display names of the stacks whose records still name it. */
  heldBy: readonly string[];
}

type OldCopiesState =
  | {
      readonly supersededResources?: StackState['supersededResources'] | undefined;
      readonly resources?: Readonly<Record<string, ResourceState>> | undefined;
    }
  | null
  | undefined;

/**
 * go-to-k/cdkd#7235: the old copies of replaced resources an earlier deploy
 * could not delete yet (it failed after the replacement, or the delete did),
 * kept in `supersededResources`. Every deploy, an unchanged one included,
 * deletes them, so a preview of that deploy and its destructive gates must
 * count them, though no template change does. One a record holds again is
 * dropped by the deploy, not deleted (`isSupersededHeld`), so it is left out.
 * One held for its consumers (go-to-k/cdkd#7017) is listed unless `kept`
 * names it (go-to-k/cdkd#8666): a stack outside the deploy still uses it, so
 * the deploy keeps it. Reads state only, no AWS call.
 *
 * `state` is the record the diff or deploy reads, rollback-orphan records it
 * adopted included in `resources`.
 */
export function pendingOldCopyDeletes(
  stackName: string,
  state: OldCopiesState,
  kept?: OldCopiesKeptForConsumers
): DestructiveChange[] {
  return oldCopiesOf(state)
    .filter((entry) => kept?.has(entry) !== true)
    .map((entry) => ({
      ...oldCopyIdentity(stackName, entry),
      impact: 'WILL_DESTROY' as const,
      oldCopy: true as const,
    }));
}

/** go-to-k/cdkd#8666: the old copies {@link pendingOldCopyDeletes} leaves out for `kept`. */
export function keptOldCopies(
  stackName: string,
  state: OldCopiesState,
  kept: OldCopiesKeptForConsumers | undefined
): KeptOldCopy[] {
  if (kept === undefined || kept.size === 0) return [];
  return oldCopiesOf(state).flatMap((entry) => {
    const heldBy = kept.get(entry);
    return heldBy === undefined ? [] : [{ ...oldCopyIdentity(stackName, entry), heldBy }];
  });
}

/** The entries a deploy would delete, before any is kept for a consumer. */
function oldCopiesOf(state: OldCopiesState): SupersededResourceRecord[] {
  const rows = state?.supersededResources;
  if (rows === undefined) return [];
  const resources = state?.resources ?? {};
  return supersededResourcesOf({ supersededResources: rows }).filter(
    (entry) =>
      !IGNORED_RESOURCE_TYPES.has(entry.state.resourceType) && !isSupersededHeld(entry, resources)
  );
}

function oldCopyIdentity(
  stackName: string,
  entry: SupersededResourceRecord
): { stackName: string; logicalId: string; resourceType: string; constructPath?: string } {
  const { resourceType, constructPath } = entry.state;
  return {
    stackName,
    logicalId: entry.logicalId,
    resourceType,
    // state.json is hand-editable: a non-string recorded path is ignored.
    ...(typeof constructPath === 'string' && { constructPath }),
  };
}

function destructiveImpactOf(
  change: ResourceChange,
  record: ResourceState | undefined
): DestructiveImpact | undefined {
  switch (change.changeType) {
    case 'DELETE':
      return shouldRetainResource(record?.deletionPolicy) ? 'WILL_ORPHAN' : 'WILL_DESTROY';
    case 'UPDATE': {
      if (record !== undefined && record.resourceType !== change.resourceType)
        return 'WILL_REPLACE';
      // go-to-k/cdkd#6509: the provider's `update()` re-creates it.
      if (change.providerReplacement !== undefined) return 'WILL_REPLACE';
      const changes = change.propertyChanges ?? [];
      if (changes.some(isCertainReplacement)) return 'WILL_REPLACE';
      // A ceiling the deploy settles. go-to-k/cdkd#4043: a reader promoted only
      // because a `NoEcho` parameter's value may have moved is never replaced on it.
      return changes.some((pc) => pc.requiresReplacement && pc.noEchoPromoted !== true)
        ? 'MAY_REPLACE'
        : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * go-to-k/cdkd#6713: whether this replacement deletes the old copy before the
 * deploy succeeds, as far as the plan can tell from the template, the state
 * and the flags; it reads nothing from AWS. It notes the replacements
 * `earlyDeletedOld`, the rollback's verdict, will report, and may name the
 * order more exactly: an SNS subscription's journal records no order, so the
 * rollback says `during-deploy` where the plan knows `before-create`.
 *
 *
 * - a `--recreate-via-*` target is destroyed, then created, unless the
 *   template keeps it (`UpdateReplacePolicy: Retain`);
 * - a provider replacement (`providerReplacement`: an SNS subscription, a
 *   renamed Route 53 record set) is re-created inside `update()`;
 * - an IAM inline policy never is noted: its record restores it whole;
 * - a gateway attachment, a subnet route table association or an Elastic
 *   IP association (`replacesDeleteFirst`, go-to-k/cdkd#6958) is deleted,
 *   then created,
 *   unless the template keeps it (`UpdateReplacePolicy: Retain`).
 *
 * A create-first replacement waits for the cleanup phase. What the plan
 * cannot see is left out: a new resource that takes the old one's physical
 * id and type (only its create returns the id), the fallback after an update
 * AWS rejects, and `--replace`'s delete-first after a name collision.
 */
function plannedEarlyDelete(
  change: ResourceChange,
  oldType: string,
  template: CloudFormationTemplate | undefined,
  recreateTargets: ReadonlySet<string>
): PlannedEarlyDelete | undefined {
  if (isInlinePolicyType(oldType)) return undefined;
  if (change.changeType !== 'UPDATE') return undefined;
  const resources = template?.Resources;
  const keepsOld =
    resources !== undefined &&
    Object.hasOwn(resources, change.logicalId) &&
    resources[change.logicalId]?.UpdateReplacePolicy === 'Retain';
  if (recreateTargets.has(change.logicalId)) {
    return keepsOld ? undefined : 'recreate';
  }
  if (replacesDeleteFirst(oldType, change.resourceType)) {
    return keepsOld ? undefined : 'before-create';
  }
  if (change.providerReplacement === undefined || oldType !== change.resourceType) return undefined;
  const kind = providerReplacementOldDeleted(change.resourceType);
  // go-to-k/cdkd#7851: beside a ceiling the deploy replaces create-first
  // instead when that value moves, so the early delete is only possible.
  if (kind === undefined || !hasReplacementCeiling(change)) return kind;
  return kind === 'before-create' ? 'may-before-create' : 'may-during-deploy';
}

/** The template resource's `aws:cdk:path` metadata, if it declares one. */
export function constructPathOf(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): string | undefined {
  const resources = template?.Resources;
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return undefined;
  const path = resources[logicalId]?.Metadata?.[PATH_METADATA_KEY];
  return typeof path === 'string' && path !== '' ? path : undefined;
}

/**
 * go-to-k/cdkd#7005: the removals a deploy keeps in AWS (`WILL_ORPHAN`), so a
 * change summary can show them as orphaned rather than deleted.
 */
export function orphanedLogicalIds(changes: readonly DestructiveChange[]): Set<string> {
  return new Set(changes.filter((c) => c.impact === 'WILL_ORPHAN').map((c) => c.logicalId));
}

/**
 * The `N to create, N to update, N to delete` summary. `delete` counts only
 * the removals the deploy destroys; the ones it keeps in AWS are a separate
 * `to orphan` term, printed only when there are any (go-to-k/cdkd#7005).
 */
export function formatChangeCounts(counts: {
  create: number;
  update: number;
  delete: number;
  orphan: number;
}): string {
  return (
    `${counts.create} to create, ${counts.update} to update, ${counts.delete} to delete` +
    (counts.orphan > 0 ? `, ${counts.orphan} to orphan` : '')
  );
}

/** The impact in a few words, as the AWS CDK CLI words it. */
export function describeDestructiveImpact(impact: DestructiveImpact): string {
  switch (impact) {
    case 'WILL_REPLACE':
      return 'will be replaced';
    case 'MAY_REPLACE':
      return 'may be replaced';
    case 'WILL_DESTROY':
      return 'will be destroyed';
    case 'WILL_ORPHAN':
      return 'will be orphaned';
  }
}

/**
 * One line per change: stack, resource type, construct path and logical id, as
 * the AWS CDK CLI lists them. Every value is template- or state-chosen, so each
 * is rendered through the display helpers.
 */
export function formatDestructiveChange(change: DestructiveChange): string {
  const path = change.constructPath
    ? `${displaySafe(shortConstructPath(change.constructPath))} `
    : '';
  return (
    `${displayIdent(change.stackName)}: ${displaySafe(change.resourceType)} ${path}` +
    `${displayIdent(change.logicalId)}` +
    (change.oldCopy === true ? ' (the old copy an earlier deploy replaced)' : '') +
    ` ${describeDestructiveImpact(change.impact)}` +
    (change.earlyDelete !== undefined ? ` — ${plannedEarlyDeleteNote(change.earlyDelete)}` : '') +
    (change.movedTo !== undefined ? movedToHint(change.movedTo) : '')
  );
}

/**
 * The stack-qualified path accepted by --allow-change. Leave out a default
 * child unless it is the only component below the stack.
 */
export function shortConstructPath(path: string): string {
  const parts = path.replace(/^\//, '').split('/');
  const last = parts.at(-1);
  if (parts.length > 2 && (last === 'Resource' || last === 'Default')) parts.pop();
  return parts.join('/');
}

/**
 * `record` with `constructPath` set to `path`. Returned BY IDENTITY when it
 * already matches, or when the template declares none (a removed resource
 * keeps the path its last deploy recorded), so a save allocates nothing for an
 * unchanged record.
 */
export function withConstructPath<R extends ResourceState>(record: R, path: string | undefined): R {
  if (path === undefined || record.constructPath === path) return record;
  return { ...record, constructPath: path };
}
