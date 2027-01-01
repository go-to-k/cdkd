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
  isSupersededHeldBySameType,
  supersededResourcesOf,
} from '../deployment/superseded-resources.js';
import {
  deletesFirstOnCollision,
  replacesDeleteFirst,
  type ReplacementBags,
} from '../deployment/delete-first-replacement-types.js';
import { keptKeyOwnerTest } from '../deployment/rollback-executor/credential-hold.js';
import {
  plannedEarlyDeleteNote,
  type PlannedEarlyDelete,
} from '../deployment/rollback-executor/early-deleted-old.js';

export type DestructiveImpact =
  | 'WILL_REPLACE'
  | 'MAY_REPLACE'
  | 'WILL_DESTROY'
  | 'MAY_DESTROY'
  | 'WILL_ORPHAN'
  | 'MAY_ORPHAN';

export interface DestructiveChange {
  stackName: string;
  logicalId: string;
  resourceType: string;
  constructPath?: string;
  impact: DestructiveImpact;
  movedTo?: MovedTo;
  earlyDelete?: PlannedEarlyDelete;
  /** `logicalId` is the replaced resource's: the live record under it is the new copy. */
  oldCopy?: true;
}

const IGNORED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['AWS::CDK::Metadata']);

const PATH_METADATA_KEY = 'aws:cdk:path';

/**
 * `records` must include adopted rollback orphans, so a removal reads the `DeletionPolicy` the
 * deploy will.
 */
export function findDestructiveChanges(
  stackName: string,
  changes: Iterable<ResourceChange>,
  records: Readonly<Record<string, ResourceState>>,
  template?: CloudFormationTemplate,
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
    // state.json is hand-editable: ignore a non-string recorded path.
    const recorded = typeof record?.constructPath === 'string' ? record.constructPath : undefined;
    const constructPath = constructPathOf(template, change.logicalId) ?? recorded;
    const earlyDelete =
      impact === 'WILL_REPLACE' ||
      (impact === 'MAY_REPLACE' &&
        (replacesDeleteFirst(resourceType, change.resourceType, bagsOf(change)) ||
          deletesFirstOnCollision(resourceType, change.resourceType, bagsOf(change))))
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

export type OldCopiesKeptForConsumers = ReadonlyMap<SupersededResourceRecord, readonly string[]>;

export interface KeptOldCopy {
  stackName: string;
  logicalId: string;
  resourceType: string;
  constructPath?: string;
  heldBy: readonly string[];
}

type OldCopiesState =
  | {
      readonly supersededResources?: StackState['supersededResources'] | undefined;
      readonly resources?: Readonly<Record<string, ResourceState>> | undefined;
    }
  | null
  | undefined;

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

function oldCopiesOf(state: OldCopiesState): SupersededResourceRecord[] {
  const rows = state?.supersededResources;
  if (rows === undefined) return [];
  const resources = state?.resources ?? {};
  const entries = supersededResourcesOf({ supersededResources: rows });
  const ownsKeptKey = keptKeyOwnerTest(entries);
  // A kept rotated key, and an IAM user that may own one, are never deleted by a deploy.
  return entries.filter(
    (entry) =>
      !IGNORED_RESOURCE_TYPES.has(entry.state.resourceType) &&
      // A record of another type may move off the id during the deploy, which then deletes it.
      !isSupersededHeldBySameType(entry, resources) &&
      entry.heldForCredentialReaders === undefined &&
      !(entry.state.resourceType === 'AWS::IAM::User' && ownsKeptKey(entry.state.physicalId))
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
    // state.json is hand-editable: ignore a non-string recorded path.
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
      if (change.providerReplacement !== undefined) {
        return change.updateUnsupported === 'may' ? 'MAY_REPLACE' : 'WILL_REPLACE';
      }
      const changes = change.propertyChanges ?? [];
      if (changes.some(isCertainReplacement)) return 'WILL_REPLACE';
      return changes.some((pc) => pc.requiresReplacement && pc.noEchoPromoted !== true)
        ? 'MAY_REPLACE'
        : undefined;
    }
    default:
      return undefined;
  }
}

const bagsOf = (change: ResourceChange): ReplacementBags => ({
  recorded: change.currentProperties,
  desired: change.desiredProperties,
  planned: true,
});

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
  if (replacesDeleteFirst(oldType, change.resourceType, bagsOf(change))) {
    return keepsOld ? undefined : 'before-create';
  }
  if (
    change.updateUnsupported === undefined &&
    deletesFirstOnCollision(oldType, change.resourceType, bagsOf(change))
  ) {
    return keepsOld ? undefined : 'on-collision';
  }
  if (change.providerReplacement === undefined || oldType !== change.resourceType) return undefined;
  if (change.updateUnsupported !== undefined) {
    if (keepsOld) return undefined;
    return hasReplacementCeiling(change) ? 'may-before-create' : 'recreate';
  }
  const kind = providerReplacementOldDeleted(change.resourceType);
  if (kind === undefined || !hasReplacementCeiling(change)) return kind;
  return kind === 'before-create' ? 'may-before-create' : 'may-during-deploy';
}

export function constructPathOf(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): string | undefined {
  const resources = template?.Resources;
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return undefined;
  const path = resources[logicalId]?.Metadata?.[PATH_METADATA_KEY];
  return typeof path === 'string' && path !== '' ? path : undefined;
}

export function orphanedLogicalIds(changes: readonly DestructiveChange[]): Set<string> {
  return new Set(changes.filter((c) => c.impact === 'WILL_ORPHAN').map((c) => c.logicalId));
}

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

export function describeDestructiveImpact(impact: DestructiveImpact): string {
  switch (impact) {
    case 'WILL_REPLACE':
      return 'will be replaced';
    case 'MAY_REPLACE':
      return 'may be replaced';
    case 'WILL_DESTROY':
      return 'will be destroyed';
    case 'MAY_DESTROY':
      return 'may be destroyed';
    case 'WILL_ORPHAN':
      return 'will be orphaned';
    case 'MAY_ORPHAN':
      return 'may be orphaned';
  }
}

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

/** Must match the stack-qualified path form `--allow-change` accepts. */
export function shortConstructPath(path: string): string {
  const parts = path.replace(/^\//, '').split('/');
  const last = parts.at(-1);
  if (parts.length > 2 && (last === 'Resource' || last === 'Default')) parts.pop();
  return parts.join('/');
}

export function withConstructPath<R extends ResourceState>(record: R, path: string | undefined): R {
  if (path === undefined || record.constructPath === path) return record;
  return { ...record, constructPath: path };
}
