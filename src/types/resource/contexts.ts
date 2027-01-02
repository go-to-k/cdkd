import type { SecretMasker } from '../../deployment/secret-redaction.js';
import type { NoEchoAttributesResult, ResourceDeleteResult } from './results.js';
export type { SecretMasker } from '../../deployment/secret-redaction.js';

/**
 * A delete's property bag can carry resolved plaintext, and a physical id can be a secret-derived
 * name: pass a masker on every delete path.
 */
export interface SecretMaskingContext {
  /**
   * Mask each raw value (secrets under 4 chars escape substring masking) and the final message;
   * per call, never cache on this (providers are singletons).
   */
  maskSecrets?: SecretMasker;
}

/**
 * desiredFromAwsReadback means an AWS readback, not any state-borne bag: don't set it on rollback
 * reverts, or update() may delete live config.
 */
/** Member names only: `true` stands for every recorded value, which can be a secret or its mask. */
export type DeclaredMembers = { readonly [name: string]: DeclaredNode };
export type DeclaredNode = true | readonly DeclaredNode[] | DeclaredMembers;

export interface ReplaceChange {
  readonly cfnUpdatesInPlace?: true;
}

/** A re-create CloudFormation would apply as an in-place update: Retain keeps nothing. */
export const CFN_UPDATES_IN_PLACE: ReplaceChange = Object.freeze({ cfnUpdatesInPlace: true });

/**
 * A delete-first re-create's delete of its old resource: before it is sent, then how it ended.
 * `removedNothing`: it found the resource already gone, or held by another record.
 * `mayHaveRemoved`: an answer proved nothing (a miss answering a resend); it outranks the rest.
 */
export type OldDeleteEvent =
  | { readonly step: 'sending' }
  | ({ readonly step: 'returned'; readonly result: void | ResourceDeleteResult } & OldDeleteProof)
  | ({ readonly step: 'threw'; readonly error: unknown } & OldDeleteProof);

export interface OldDeleteProof {
  readonly removedNothing?: true;
  readonly mayHaveRemoved?: true;
}

/** What a replacing `update()` created, as its result will name it. */
export interface ReplacementCopy extends NoEchoAttributesResult {
  physicalId: string;
  attributes?: Record<string, unknown> | undefined;
}

export interface UpdateContext extends SecretMaskingContext {
  fsxRoutes?:
    | {
        managed: readonly string[] | undefined;
        attempts: readonly string[][];
        unverified?: boolean;
        failedDeclaration?: 'accepted' | 'unconfirmed';
        acceptedAbsent?: readonly string[];
        undoAdoption?: 'pending' | 'settled';
      }
    | undefined;
  /** The declaration matched every live route and sent no route change. */
  noteFsxRouteAdoption?: () => void;
  maskStackSecretNames?: ((text: string) => string) | undefined;
  desiredFromAwsReadback?: boolean;

  /**
   * An `update()` that replaces the resource itself must await this before it creates or deletes
   * anything. It throws when another stack still imports an export that reads the resource.
   * 'create-first' promises that the old resource stays as it was until `beforeOldDelete`.
   * `cfnUpdatesInPlace`: CloudFormation updates this change in place, so `UpdateReplacePolicy`
   * does not govern the re-create.
   */
  beforeReplace?:
    | ((order: 'create-first' | 'delete-first', change?: ReplaceChange) => Promise<void>)
    | undefined;

  /**
   * Awaited before the old resource's delete is sent, with the copy `update()` created; a throw
   * means send none.
   */
  beforeOldDelete?: ((copy: ReplacementCopy) => Promise<void>) | undefined;

  /**
   * After `beforeReplace('delete-first')`, told of each delete of the old resource sent apart from
   * the create (`deleteOldFirst`), so a failed create's journal says the old resource is gone.
   */
  onOldDelete?: ((event: OldDeleteEvent) => void) | undefined;

  /**
   * `UpdateReplacePolicy: Retain`: a create-first replacement keeps the old resource. Return once
   * the copy exists, with no `beforeOldDelete` and no delete.
   */
  retainOldOnReplace?: boolean | undefined;

  declaredEmptyProperties?: ReadonlySet<string> | undefined;

  declaredTrueProperties?: ReadonlySet<string> | undefined;

  declaredSetProperties?: ReadonlySet<string> | undefined;

  siblingSgRuleIds?: ReadonlySet<string> | undefined;

  revertTemplateProperties?: Readonly<Record<string, unknown>> | undefined;

  /** On a drift revert, whose desired bag is a read-back: what the record's template declares. */
  declaredMembers?: DeclaredMembers | undefined;

  /** The values behind `declaredMembers`. They can be masks or unresolved references: check both. */
  declaredBag?: Readonly<Record<string, unknown>> | undefined;

  revertRecordedImageId?: string | undefined;

  /**
   * replayingState: the bag is a recorded template, so downgrade template refusals; it never
   * licenses removing live config or relaxing data-safety checks.
   */
  replayingState?: boolean;

  restoredObservedProperties?: Readonly<Record<string, unknown>> | undefined;

  replayKeptProperties?: ReadonlySet<string> | undefined;

  restoredReadModelKeys?: ReadonlySet<string> | undefined;

  /**
   * Unsettled names whose `restoredObservedProperties` value AWS showed for the restored value, so
   * a read that equals it shows that value, however AWS spells it.
   */
  restoredShownNames?: ReadonlySet<string> | undefined;

  updatePolicy?: Readonly<Record<string, unknown>> | undefined;

  rollingSignals?: RollingSignalWatch | undefined;

  /** Absent or empty means skip the region check. */
  expectedRegion?: string | undefined;

  /**
   * Recorded identity evidence: if missing, never adopt an unverifiable resource under a name the
   * record lacks; secret-derived values are redacted.
   */
  recordedAttributes?: Readonly<Record<string, unknown>> | undefined;

  recordedCreateOnlyDrops?: readonly string[] | undefined;

  inlinePolicyClaimed?: InlinePolicyClaimed | undefined;

  removedProperties?: ReadonlySet<string> | undefined;

  removedInThisDeploy?:
    | ((resourceType: string, physicalId: string) => Readonly<Record<string, unknown>> | undefined)
    | undefined;

  recordObservedProperties?: Readonly<Record<string, unknown>> | undefined;

  changedProperties?: ReadonlySet<string> | undefined;

  noEchoOnlyChangedProperties?: ReadonlySet<string> | undefined;

  /**
   * Keys the template changed: another literal, another reference, or a NoEcho value whose digest
   * differs. A new value behind the same reference is no change, as under CloudFormation.
   */
  changedAsWritten?: ReadonlySet<string> | undefined;

  /**
   * Properties the record holds as a mask or a reference: either side of the update can show their
   * value of today instead.
   */
  recordSecretProperties?: ReadonlySet<string> | undefined;

  keptNoEchoOnlyProperty?: ((propertyName: string) => void) | undefined;

  /**
   * Call immediately before an irreversible change, never for a refusal or failed read; names
   * only.
   */
  markUnsettled?: ((propertyName: string) => void) | undefined;

  /**
   * A request of this update was sent to Cloud Control, and whether it was accepted; its marks
   * follow only if the wait fails.
   */
  noteRequest?: ((accepted: Promise<boolean>) => void) | undefined;

  /** Shared by every attempt of one update, so its retries do not start the count again. */
  runningOperationWaits?: { count: number } | undefined;

  /**
   * Call only after the add succeeds, naming items AWS lacked before: convergence may remove them.
   * Name removed items only if `readUnsettled` expects them. A `*.heldBefore` path instead names
   * what AWS held BEFORE the update that no record owned (Classic ELB): convergence keeps them.
   */
  markAttempted?: ((path: string, items: readonly string[]) => void) | undefined;

  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>> | undefined;

  /**
   * The previous side is what a failed update meant to send, not what AWS took. `marks-lost`: that
   * update may have changed AWS, and a force quit saved no record of what.
   */
  previousIsAttempted?: true | 'marks-lost' | undefined;

  unsettledProperties?: ReadonlySet<string> | undefined;

  unsettledRecordedValues?: Readonly<Record<string, unknown>> | undefined;

  /** Only compare with this; never send, log or record it (it may hold secret plaintext). */
  unsettledForwardValues?: Readonly<Record<string, unknown>> | undefined;

  /** What each earlier failed update sent, newest first, secrets redacted. Only compare with it. */
  sentByFailedUpdates?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;

  /**
   * Unsettled names whose recorded and forward values are every value sent since AWS last held the
   * record's. Only a deploy's own rollback can know this.
   */
  attemptsKnown?: ReadonlySet<string> | undefined;

  /** Classic ELB: listener ports, by policy, a failed update attached a policy it did not create to. */
  classicElbAttachedPorts?: ReadonlyMap<string, ReadonlySet<string>> | undefined;

  currentRecordObservedProperties?: Readonly<Record<string, unknown>> | undefined;

  /** Persisted declaration, excluding imports and values attempted by failed updates. */
  recordedFsxAudit?: { levels: readonly [unknown, unknown]; resend: boolean } | null | undefined;

  observedBeforeUpdate?: Readonly<Record<string, unknown>> | undefined;

  readModelOmittedKeys?: readonly string[] | undefined;

  unchangedWriteOnlySecretProperties?: ReadonlySet<string> | undefined;

  typedPayloadLeaves?: readonly (readonly (string | number)[])[] | undefined;

  previousTypedPayloadLeaves?: readonly (readonly (string | number)[])[] | undefined;
  recordedCustomResourceStackId?: string | undefined;
}

export type InlinePolicyPrincipalKind = 'role' | 'group' | 'user';

export type InlinePolicyClaimed = (
  kind: InlinePolicyPrincipalKind,
  principal: string,
  policyName: string
) => boolean;

export interface CreateContext extends SecretMaskingContext {
  awaitInService?: boolean;

  /**
   * Properties come from a state record: warn instead of a pre-flight refusal, but keep AWS-call
   * validation. A re-create inside update() does not receive this.
   */
  replayingState?: boolean;

  /** The record's last reading of the resource this replay re-creates. */
  restoredObservedProperties?: Readonly<Record<string, unknown>> | undefined;

  typedPayloadLeaves?: readonly (readonly (string | number)[])[] | undefined;

  customResourceStackId?: string | undefined;

  /**
   * A nested stack calls it once its create is allowed to start: the row is recorded as unfinished.
   * The child must change nothing before the promise resolves; it rejects when no save landed.
   */
  onNestedCreateStarted?: ((physicalId: string) => Promise<void>) | undefined;
  /**
   * The child's deploy returned, so nothing writes its record any more. `heldNothing`: the child had
   * no resource when that deploy started.
   */
  onNestedCreateEnded?: ((heldNothing: boolean) => void) | undefined;
}

export interface RefuseCreateAfterReadsContext extends CreateContext {
  replacedPhysicalId?: string | undefined;
  replacedResourceType?: string | undefined;
  replacedProperties?: Record<string, unknown> | undefined;
}

export interface RollingSignalWatch {
  arm(count: number): Promise<boolean>;
  failure(): Promise<string | undefined>;
  awaitAll(withinMs: number): Promise<void>;
}
