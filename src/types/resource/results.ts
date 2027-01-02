import type { KeptMember } from '../../deployment/kept-members.js';

/**
 * Record these instead of desired only for a deliberate, warned narrowing; never AWS
 * defaults/computed values, never a silently failed send.
 */
export interface EffectivePropertiesResult {
  /** Must be the complete bag, not a patch. */
  effectiveProperties?: Record<string, unknown> | undefined;
}

/**
 * Masks only what state persists: Fn::GetAtt must still resolve the real value, as CloudFormation
 * delivers plaintext to dependents.
 */
export interface NoEchoAttributesResult {
  noEchoAttributes?: boolean;
  noEchoAttributeNames?: readonly string[];
  /** Keys only, never a value; print-only masking. */
  secretNamedAttributeNames?: readonly string[];
}

export interface ResourceCreateResult
  extends EffectivePropertiesResult, NoEchoAttributesResult, SentTopLevelKeysResult {
  physicalId: string;
  attributes?: Record<string, unknown>;
}

/**
 * Keys actually written to AWS, after drops/renames; absent means unknown, so no read-back
 * omission is proven.
 */
interface SentTopLevelKeysResult {
  sentTopLevelKeys?: readonly string[];
}

interface ResourceUpdateResultBase
  extends EffectivePropertiesResult, NoEchoAttributesResult, SentTopLevelKeysResult {
  physicalId: string;
  wasReplaced: boolean;
  retainedFsxRouteTableIds?: string[];
  /** Scope the confirmation read to the associations and settings this write could change. */
  fsxRouteScope?: { ids?: ReadonlySet<string>; untouched?: ReadonlySet<string> };
  /** Earlier route lists reconciled by this update, for its own capture only. */
  fsxRouteAttempts?: readonly string[][];
  attributes?: Record<string, unknown>;
  /** Set only when provably nothing was sent; absent means "may have written". */
  sentNothing?: true;
  /** Names of declared properties this update left as AWS holds them. Absent says nothing. */
  leftOutProperties?: readonly string[];
  /**
   * Values this update left at the value AWS held, on purpose. The settle check
   * accepts them, so name one only where the update sent no other value.
   */
  keptMembers?: readonly KeptMember[];
  /**
   * Only for the custom-resource provider; a provider replacing inside update() retires the old
   * resource itself.
   */
  oldPhysicalIdLeftForCleanup?: true;
  /**
   * Set only if the old was deleted first AND shares an AWS-enforced identity with the new
   * (rollback then deletes new first).
   */
  oldDeletedBeforeCreate?: true;
  /**
   * A replacement under `retainOldOnReplace` whose old resource was gone or is another record's:
   * Retain keeps nothing.
   */
  nothingRetained?: true;
  /**
   * Under `retainOldOnReplace`: the copy was created first and the old resource kept, even where the
   * copy has its physical id.
   */
  oldRetained?: true;
  /**
   * Names only, never values; callers add them to the record's unsettledProperties so they are
   * sent again.
   */
  leftUnsettled?: readonly string[];
  /** Nested stacks only: the revert left the child's record with values to send again. */
  childHoldsUnsentWork?: true;
  /**
   * What the next update needs to finish a `leftUnsettled` key once the record no longer declares
   * it: names per path, as `UpdateContext.markAttempted` takes them. A path given here replaces the
   * recorded one, so an empty list says that nothing is left of it.
   */
  leftUnsettledItems?: Readonly<Record<string, readonly string[]>>;
  /**
   * Lists the provider saw AWS hold although AWS reads them back with entries nobody sent, and
   * objects it saw AWS hold with a declared member under another name.
   */
  confirmedLists?: readonly string[];
  /** Names whose reads held still for the whole confirmation window, so a later read is not stale. */
  heldNames?: readonly string[];
  /** Never include a value. */
  withheld?: ReadonlyArray<{ path: string; reason: string }>;
}

export type ResourceUpdateOutcome =
  | {
      readonly outcome?: 'updated';
      readonly reason?: never;
    }
  | {
      readonly outcome: 'partial';
      readonly reason: string;
      /**
       * 'kept' only when AWS refused the delete outright (no deletion running); absent means
       * 'unconfirmed'.
       */
      readonly oldResourceSurvivor?: 'kept' | 'unconfirmed';
    };

export type ResourceUpdateResult = ResourceUpdateResultBase & ResourceUpdateOutcome;

export interface IndeterminateGuard {
  /** Persisted in events (user contract): a guard id, not a resource-type or API name. */
  readonly guard: string;
  readonly reason: string;
}

/**
 * 'skipped' = this resource may still be alive (state kept), even if some AWS calls ran; returning
 * void means 'deleted'.
 */
export type ResourceDeleteResult =
  | {
      readonly outcome: 'deleted';
      /** Plain prose, never a physical id. */
      readonly leftInPlace?: string;
      /** Nothing was sent: another record declares the same object, so it still exists. */
      readonly handedOver?: true;
      /** With `handedOver`: that record names this very object, not a parent holding it. */
      readonly stillRecorded?: true;
      readonly indeterminateGuards?: readonly IndeterminateGuard[];
    }
  | {
      readonly indeterminateGuards?: readonly IndeterminateGuard[];
      readonly outcome: 'skipped';
      readonly reason: string;
      /**
       * Set when a retry re-invokes the handler: stack destroy then keeps everything this resource
       * depends on, in AWS and state.
       */
      readonly retryNeedsDependencies?: true;
    };

export interface ResourceImportInput {
  logicalId: string;

  resourceType: string;

  stackName: string;

  region: string;

  properties: Record<string, unknown>;

  /** When set, only verify it exists and fetch attributes; never search. */
  knownPhysicalId?: string;

  /**
   * A provider may translate a CloudFormation PhysicalResourceId to its own id form, but must
   * leave an operator-supplied id as is.
   */
  knownPhysicalIdFromCloudFormation?: boolean;

  cloudFormationDeployedProperties?: Record<string, unknown>;
}

/** A provider returns null when nothing matches: the resource is skipped, not failed. */
export interface ResourceImportResult {
  physicalId: string;
  attributes?: Record<string, unknown>;
  /** Set when no attribute is copied from the id the caller gave. */
  attributesFromAws?: true;
  /**
   * Keys whose live value a pending modification will change: the stale-attribute heal serves that
   * value but never records it in state.
   */
  pendingAttributeKeys?: readonly string[];
}
