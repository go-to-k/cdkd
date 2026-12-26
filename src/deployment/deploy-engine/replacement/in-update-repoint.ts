/**
 * A provider replacing inside its own `update()` creates the copy first, then deletes the resource
 * the record names. Before that delete, one save points the record at the copy and lists the old
 * resource superseded, so a kill at any later point leaves every live copy named by a record.
 */
import type { ReplacementCopy } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { DELETE_IDENTITY_ATTRIBUTES } from '../../recorded-identity-attributes.js';
import { recordedIdentityId } from '../../../provisioning/recorded-identity.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../retryable-errors.js';

/**
 * Whether the old resource may be listed for a later delete in place of the marker: never one kept
 * on replacement, one a later by-name delete could not tell from a namesake, nor a copy whose
 * attributes this save would persist unmasked.
 */
export function listable(
  old: Pick<ResourceState, 'resourceType' | 'attributes' | 'updateReplacePolicy'>,
  copy: ReplacementCopy
): boolean {
  if (old.updateReplacePolicy === 'Retain') return false;
  if (
    Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, old.resourceType) &&
    recordedIdentityId(old.resourceType, { recordedAttributes: old.attributes }) === undefined
  ) {
    return false;
  }
  return copy.noEchoAttributes !== true && (copy.noEchoAttributeNames ?? []).length === 0;
}

export interface InUpdateRepointSide {
  /** `UpdateReplacePolicy: Retain` keeps the old resource: its delete is refused. */
  retains?: boolean;
  /** Points the record at `copy` and lists the old resource; `false` when it cannot be listed. */
  repoint(copy: ReplacementCopy): Promise<boolean>;
  /** The record names the old resource again, and its entry leaves. */
  putBack(): void;
  /** The old resource's entry leaves; the record stays as it is. */
  drop(): void;
  save(): Promise<void>;
  /** The `destroyUnsettled` marker save naming the record: the guard when nothing is listed. */
  mark(): Promise<void>;
  unsaved(error: unknown): Error;
  logicalId: string;
}

export interface InUpdateRepoint {
  readonly beforeOldDelete: (copy: ReplacementCopy) => Promise<void>;
  /** `update()` returned: the step builds its own record over the re-pointed one. */
  settle(): void;
  /**
   * `settle` once `sent` resolves. A rejection keeps the re-point: the copy exists, and the old
   * resource stays listed for the next deploy, whether or not its delete was sent.
   */
  settling<T>(sent: Promise<T>): Promise<T>;
  /** `send`, each call `settling`. */
  around<A extends unknown[], T>(send: (...args: A) => Promise<T>): (...args: A) => Promise<T>;
}

export function inUpdateRepoint(side: InUpdateRepointSide): InUpdateRepoint {
  let repointed: ReplacementCopy | undefined;
  const self: InUpdateRepoint = {
    beforeOldDelete: async (copy) => {
      if (side.retains === true) throw retainedOldDeleteRefusal(side.logicalId);
      if (repointed !== undefined) {
        side.putBack();
        repointed = undefined;
      }
      if (!(await side.repoint(copy))) {
        await side.mark();
        return;
      }
      try {
        await side.save();
      } catch (error) {
        side.putBack();
        throw side.unsaved(error);
      }
      repointed = copy;
    },
    settle: () => {
      if (repointed !== undefined) side.drop();
      repointed = undefined;
    },
    settling: async (sent) => {
      // A rejection leaves `repointed` set: a retried update() puts it back before its own.
      const value = await sent;
      self.settle();
      return value;
    },
    around:
      (send) =>
      (...args) =>
        self.settling(send(...args)),
  };
  return self;
}

/**
 * A provider that ignored `UpdateContext.retainOldOnReplace` asks to delete first: refused before
 * it sends anything.
 */
export function retainedDeleteFirstRefusal(logicalId: string): Error {
  return markNonRetryable(
    new CdkdError(
      safeMsg`${logicalId} has UpdateReplacePolicy: Retain, but its update replaces it by deleting ` +
        `it first, so cdkd sent nothing. Remove UpdateReplacePolicy: Retain to let the update ` +
        `delete and re-create it, or make the change in two deploys that each update in place.`,
      'RETAINED_DELETE_FIRST_REFUSED'
    )
  );
}

/** A provider that ignored `UpdateContext.retainOldOnReplace` reaches this, and sends no delete. */
export function retainedOldDeleteRefusal(logicalId: string): Error {
  return markNonRetryable(
    new CdkdError(
      safeMsg`${logicalId} has UpdateReplacePolicy: Retain, so cdkd sent no delete of the resource its update replaced`,
      'RETAINED_OLD_DELETE_REFUSED'
    )
  );
}
