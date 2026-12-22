import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads } from '../credential-reads.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { shownLogicalId } from './messages.js';
import { mentionsMask, recordedSecrecyOf } from '../secret-redaction/recorded-secrecy.js';
import type {
  HeldCredentialHolder,
  HeldCredentialReaders,
  ResourceState,
} from '../../types/state.js';
import type { CompletedOperation, FailedOperation } from './types.js';

/** The logical ids of `holders`, sorted; a malformed holder is named as unknown. */
export function heldCopyReaderNames(holders: readonly unknown[]): string {
  const names = new Set<string>();
  let unnamed = false;
  for (const holder of holders) {
    const { logicalId } = (holder ?? {}) as { logicalId?: unknown };
    if (typeof logicalId === 'string' && logicalId !== '') names.add(logicalId);
    else unnamed = true;
  }
  const shown = [...names].sort().map(shownLogicalId);
  if (unnamed || shown.length === 0) shown.push('a reader cdkd could not name');
  return shown.join(', ');
}

/** The IAM command deleting the kept key; a value unsafe to paste becomes a hole. */
export function deleteKeptKeyCommand(key: { physicalId: unknown; properties?: unknown }): string {
  const bag = key.properties;
  const userName =
    bag !== null && typeof bag === 'object'
      ? (bag as Record<string, unknown>)['UserName']
      : undefined;
  const opts = { plainIdent: true };
  return pasteableCommand('aws iam delete-access-key', [
    typeof userName === 'string'
      ? { flag: '--user-name', value: userName, hole: 'user-name', opts }
      : { flag: '--user-name', hole: 'user-name' },
    typeof key.physicalId === 'string'
      ? { flag: '--access-key-id', value: key.physicalId, hole: 'access-key-id', opts }
      : { flag: '--access-key-id', hole: 'access-key-id' },
  ]).command;
}

/** The remedy for a kept credential copy; no trailing period. */
export function heldCopyRemedy(key: { physicalId: unknown; properties?: unknown }): string {
  const deploy = proseQuoted(cdkdRemedy('cdkd deploy'), '`');
  return (
    'cdkd keeps it in state and deletes it only once AWS reports every reader named, or the key ' +
    'itself, gone. To retire it: (1) point each reader named at the current key, or remove it; ' +
    `(2) delete the kept key: ${deleteKeptKeyCommand(key)}; (3) the next ${deploy} drops the ` +
    'record. Rotate the key again only after that: IAM allows two access keys per user, so a ' +
    'rotation fails while this one is kept'
  );
}

/**
 * The top-level properties any of `records` (or the `attempted` journal bag) does not record in the
 * clear: a recorded credential copy is always masked. `undefined` when none is readable.
 */
function maskedProperties(
  records: ReadonlyArray<ResourceState | undefined>,
  attempted: unknown
): string[] | undefined {
  const keys = new Set<string>();
  let readable = false;
  for (const record of records) {
    const bag = record?.properties;
    if (bag === null || typeof bag !== 'object') continue;
    readable = true;
    for (const key of Object.keys(bag)) {
      if (recordedSecrecyOf(record, { field: 'properties', key }) !== 'clear') keys.add(key);
    }
  }
  if (attempted !== null && typeof attempted === 'object') {
    readable = true;
    for (const [key, value] of Object.entries(attempted)) if (mentionsMask(value)) keys.add(key);
  }
  return readable ? [...keys].sort() : undefined;
}

interface ResourceIdentity {
  resourceType: string | undefined;
  physicalId: string | undefined;
  provisionedBy: 'sdk' | 'cc-api' | undefined;
}

function completedIdentity(op: CompletedOperation): ResourceIdentity {
  const physicalId = op.physicalId ?? op.previousState?.physicalId;
  return {
    resourceType: op.resourceType,
    physicalId: typeof physicalId === 'string' && physicalId !== '' ? physicalId : undefined,
    provisionedBy: op.provisionedBy ?? op.previousState?.provisionedBy,
  };
}

// An absent route is legacy SDK; an absent id matches nothing.
const sameIdentity = (a: ResourceIdentity, b: ResourceIdentity): boolean =>
  a.physicalId !== undefined &&
  a.physicalId === b.physicalId &&
  a.resourceType === b.resourceType &&
  (a.provisionedBy ?? 'sdk') === (b.provisionedBy ?? 'sdk');

/**
 * What a kept credential copy's superseded entry carries: the readers that may hold it, each by
 * the resource identity a later deploy reads for gone. A reader that reads nothing of the copy
 * holds nothing.
 */
export function credentialHoldFor(
  target: CompletedOperation,
  holderIds: readonly string[],
  failedOperations: readonly FailedOperation[] | undefined,
  stateResources: Record<string, ResourceState>,
  readers: {
    /** Readers whose journal could not confirm what they read. */
    unconfirmed?: ReadonlySet<string>;
    /** Whether a reader's failed update may still land after the rollback. */
    mayStillApply?: (failed: FailedOperation | undefined) => boolean;
    /** The segment's completed ops: a completed reader's journaled positions. */
    completed?: readonly CompletedOperation[];
  } = {}
): HeldCredentialReaders | undefined {
  const attributes = createOnlyCredentialAttributesOf(target.resourceType);
  if (attributes.length === 0) return undefined;
  const completedById = new Map<string, CompletedOperation>();
  for (const op of readers.completed ?? []) {
    if (!completedById.has(op.logicalId)) completedById.set(op.logicalId, op);
  }
  const failedById = new Map<string, FailedOperation>();
  for (const op of failedOperations ?? []) {
    if (!failedById.has(op.logicalId)) failedById.set(op.logicalId, op);
  }
  const holders = holderIds.flatMap((id): HeldCredentialHolder[] => {
    const failed = failedById.get(id);
    const record = Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
    const resourceType = failed?.resourceType ?? record?.resourceType;
    const physicalId =
      failed?.physicalId ?? failed?.previousState?.physicalId ?? record?.physicalId;
    const provisionedBy =
      failed?.provisionedBy ?? failed?.previousState?.provisionedBy ?? record?.provisionedBy;
    const base = {
      logicalId: id,
      ...(typeof resourceType === 'string' && { resourceType }),
      ...(typeof physicalId === 'string' && physicalId !== '' && { physicalId }),
      ...(provisionedBy !== undefined && { provisionedBy }),
      ...(readers.mayStillApply?.(failed) === true && { mayStillApply: true as const }),
    };
    // Positions come only from the journaled template reads, never from a masked recorded leaf.
    const completed = failed === undefined ? completedById.get(id) : undefined;
    const journaled = failed ?? completed;
    const reads =
      journaled === undefined
        ? undefined
        : journaledCredentialReads(journaled)?.filter((read) => read.producer === target.logicalId);
    // A journaled read list that names no read of this copy proves the op does not read it.
    if (reads !== undefined && reads.length === 0) return [];
    // A completed op names the resource it wrote: another resource now under its logical id (a
    // later attempt's replacement) is held by both identities, without a position.
    const opIdentity = completed === undefined ? undefined : completedIdentity(completed);
    if (
      opIdentity?.physicalId !== undefined &&
      !sameIdentity(opIdentity, { resourceType, physicalId, provisionedBy })
    ) {
      const opBase = {
        logicalId: id,
        ...(opIdentity.resourceType !== undefined && { resourceType: opIdentity.resourceType }),
        ...(opIdentity.physicalId !== undefined && { physicalId: opIdentity.physicalId }),
        ...(opIdentity.provisionedBy !== undefined && { provisionedBy: opIdentity.provisionedBy }),
      };
      const masked = maskedProperties([record], undefined);
      return attributes.flatMap((attribute) => [
        { ...opBase, attribute },
        {
          ...base,
          attribute,
          ...(masked !== undefined && masked.length > 0 && { properties: masked }),
        },
      ]);
    }
    if (reads !== undefined) {
      return reads.map((read) => {
        const property = read.property ?? read.path?.[0];
        return {
          ...base,
          attribute: read.attribute,
          ...(read.path !== undefined && { path: [...read.path] }),
          ...(property !== undefined && { properties: [property] }),
        };
      });
    }
    if (record === undefined && failed === undefined) {
      // Not this stack's resource (a nested Output's reader): only the copy's absence releases it.
      return attributes.map((attribute) => ({ ...base, attribute }));
    }
    const masked = maskedProperties([record, failed?.previousState], failed?.attemptedProperties);
    // An unconfirmed journal may hold the credential in the clear: nothing masked proves nothing.
    if (masked !== undefined && masked.length === 0 && readers.unconfirmed?.has(id) !== true) {
      return [];
    }
    return attributes.map((attribute) => ({
      ...base,
      attribute,
      ...(masked !== undefined && masked.length > 0 && { properties: masked }),
    }));
  });
  if (holders.length === 0) return undefined;
  return {
    macs: { ...(target.newCredentialMacs ?? {}) },
    ...(target.newCredentialMacBinding !== undefined && {
      binding: { ...target.newCredentialMacBinding },
    }),
    holders,
  };
}

/** `later`, keeping every holder `earlier` named: a holder is never dropped once recorded. */
export function mergeHolds(
  earlier: HeldCredentialReaders | undefined,
  later: HeldCredentialReaders
): HeldCredentialReaders {
  if (earlier === undefined) return later;
  const key = (h: HeldCredentialHolder): string =>
    JSON.stringify([h.logicalId, h.attribute, h.path ?? null]);
  const landing = new Set(earlier.holders.filter((h) => h.mayStillApply === true).map(key));
  const seen = new Set(later.holders.map(key));
  return {
    ...later,
    holders: [
      ...later.holders.map((h) =>
        landing.has(key(h)) ? { ...h, mayStillApply: true as const } : h
      ),
      ...earlier.holders.filter((h) => !seen.has(key(h))),
    ],
  };
}
