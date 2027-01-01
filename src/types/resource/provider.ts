import type { RecordedProvenanceFields } from '../../deployment/secret-redaction/recorded-secrecy.js';
import type {
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceUpdateResult,
} from './results.js';
import type { CreateContext, RefuseCreateAfterReadsContext, UpdateContext } from './contexts.js';
import type {
  ReadCurrentStateContext,
  ResourceIdentityVerdict,
  ResourceNotFound,
  SurvivorIdentityRead,
} from './read-state.js';

export type { DeleteContext } from '../../provisioning/region-check.js';
import type { DeleteContext } from '../../provisioning/region-check.js';

export interface MirroredMember {
  /**
   * From the property's name on; a list entry by the member that names it. `leftOutEmpty`: the read
   * leaves out an entry that would hold only its name, so the member may add or remove the entry.
   */
  readonly path: readonly (
    | string
    | { readonly by: string; readonly is: string; readonly leftOutEmpty?: true }
  )[];
  /** Whether what AWS holds there (`undefined` when absent) is what the template makes it. */
  readonly holdsDeclared: (live: unknown) => boolean;
  /** The deploy removed the value, so the record keeps no earlier copy whatever AWS holds. */
  readonly removed?: boolean;
}

export interface ResourceProvider {
  /**
   * Unlisted properties route create/update to Cloud Control if it supports the type; no entry
   * means all handled. Delete always uses SDK.
   */
  handledProperties?: ReadonlyMap<string, ReadonlySet<string>>;

  unhandledByDesign?: ReadonlyMap<string, ReadonlyMap<string, string>>;

  /**
   * Only constants that update() forwards verbatim; injected into the update() bag only, never
   * into state.
   */
  removalDefaults?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;

  /**
   * An entry must list every removal update() handles; other removed properties not in
   * removalDefaults are warned as left unchanged.
   */
  removalHandledInUpdate?: ReadonlyMap<string, ReadonlySet<string>>;

  disableCcApiFallback?: boolean;

  /**
   * Set when an outer retry would invalidate per-call state (Custom Resource: a new URL and
   * RequestId strand the first response).
   */
  disableOuterRetry?: boolean;

  /**
   * List only types whose create() is safe to replay after an ambiguous socket error or after its
   * create returned; when in doubt, leave it out.
   */
  idempotentCreateTypes?: ReadonlySet<string>;

  /**
   * Types whose create() replay, after a failure marked created-before-failure, resumes the
   * resource the earlier attempt made instead of sending a create AWS refuses or doubles.
   */
  resumingCreateTypes?: ReadonlySet<string>;

  waitForNameReleased?(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: { isInterrupted: () => boolean; maskSecrets?: (text: string) => string }
  ): Promise<void>;

  getMinResourceTimeoutMs?(): number;
  preparePropertiesForFallback?(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown>;

  /** Must make no AWS call. */
  refuseCreate?(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void;

  /**
   * Read-only and repeatable; share predicates with create() and treat the replaced copy as this
   * stack's own.
   */
  refuseCreateAfterReads?(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: RefuseCreateAfterReadsContext
  ): Promise<void>;

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult>;

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult>;

  /**
   * A warn-and-continue arm that skips the resource must return { outcome: 'skipped', reason },
   * not void, or destroy counts it deleted.
   */
  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult>;

  getAttribute?(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown>;

  /**
   * Return RESOURCE_NOT_FOUND, never undefined, when AWS says it is gone; undefined means not
   * implemented.
   */
  readCurrentState?(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined>;

  /**
   * `update()` calls `markUnsettled` before every write of a property, so an unmarked key was never
   * sent. Without it, a failed update's unmarked keys are undone too.
   */
  marksEveryWrite?: true;

  /**
   * Whether `readUnsettled` leaves out the nested member at `path` (dotted, without entry names)
   * unless the given record declares it, so a caller adds what a failed update sent there.
   */
  unsettledReadHides?(path: string): boolean;

  /** Must throw, not omit the key, when a read fails. */
  readUnsettled?(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>,
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined>;

  /**
   * Keep separate from canonicalizeDriftProperties, which may strip members and so prove a value
   * settled unread; gets a single-key bag. Without this hook the capture after an update tries the
   * drift fold itself, under guards (`deployment/shown-spelling.ts`); with it, only this one.
   */
  canonicalizeUnsettledProperties?(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown>;

  /** Never return true for a sent value AWS does not hold. */
  unsettledValueSettled?(
    resourceType: string,
    name: string,
    desired: Record<string, unknown>,
    live: unknown,
    liveProperties?: Record<string, unknown>,
    /** Only the unsettled convergence right after this provider's own update passes it. */
    physicalId?: string
  ): boolean | undefined;

  /**
   * Return only names the record, template or earlier attempts name: the next convergence deletes
   * them.
   */
  unsettledHeldItems?(
    resourceType: string,
    name: string,
    live: unknown
  ): readonly string[] | undefined;

  unsettledInTransition?(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>
  ): Promise<ReadonlySet<string>>;

  /**
   * `unsettledInTransition` for the read right after the engine's own update only, where a moving
   * key must not make the next update of the resource refuse.
   */
  ownUpdateInTransition?(
    physicalId: string,
    resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>>;

  /**
   * The status keeping a just created resource from being ready, `undefined` once it is: what
   * `create()` waits for, asked of a copy whose create was cut off.
   */
  createPendingStatus?(physicalId: string, resourceType: string): Promise<string | undefined>;

  /**
   * 'different' deletes the journaled resource: answer it only on AWS evidence (not differing id
   * strings); any doubt is 'unknown'.
   */
  isSameResource?(
    journaledPhysicalId: string,
    record: { physicalId: string; provisionedBy?: 'sdk' | 'cc-api' | undefined },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict>;

  /**
   * The token must not repeat when a name is reused (immutable id, or ARN plus creation time); it
   * gates orphan deletion.
   */
  resourceIdentity?(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined>;

  /**
   * true only on the service's own not-found for that exact id via a client in expectedRegion; any
   * doubt is undefined.
   */
  readResourceAbsence?(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined>;

  replacedSurvivorIdentity?(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<SurvivorIdentityRead>;

  parentSlotMoved?(physicalId: string, logicalId: string, resourceType: string): Promise<boolean>;

  /**
   * The members AWS reads back for a value `properties` declares under another property, and those
   * whose value the write removed: one of `sentFrom`, what each write started from, still had it.
   */
  getMirroredMembers?(
    resourceType: string,
    properties: Record<string, unknown>,
    sentFrom: readonly Record<string, unknown>[],
    read: Record<string, unknown>
  ): Promise<MirroredMember[]>;

  /** properties may be absent or {}: fall back to the type-level answer. */
  getDriftUnknownPaths?(
    resourceType: string,
    properties?: Record<string, unknown>,
    provenance?: RecordedProvenanceFields
  ): string[];

  getDriftSendOnlyPaths?(resourceType: string): readonly string[];

  getDriftLateReadPaths?(resourceType: string): readonly string[];

  /**
   * Must be pure, idempotent and match the send-path narrowing key-for-key, else deploy sees a
   * diff and may replace the resource.
   */
  canonicalizeDesiredProperties?(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown>;

  /**
   * A path covers its subtree, through array elements; append [] for leaf-only so nested
   * order-significant arrays are not sorted.
   */
  getDriftUnorderedPaths?(resourceType: string): string[];

  /**
   * Pure, non-mutating, same for both sides; return input by identity if unchanged. --accept
   * persists the output into state.
   */
  canonicalizeDriftProperties?(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown>;

  /**
   * drift --revert sends the returned baseline: complete it from the readback, as a member missing
   * there is a removal to update().
   */
  canonicalizeDriftPair?(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>,
    provenance?: RecordedProvenanceFields
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }>;

  /**
   * Add to an older cdkd's baseline the members `canonicalizeDriftPair` completes by a key it lacks:
   * the caller is about to add that key. Same object if nothing applies.
   */
  completeOlderBaseline?(
    resourceType: string,
    baseline: Record<string, unknown>,
    properties: Record<string, unknown>
  ): Record<string, unknown>;

  /**
   * Respell in `aws` only members unset on both sides; one the baseline sets must stay compared.
   * Pure; same object if nothing applies.
   */
  spellUnsetAsBaseline?(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Record<string, unknown>;

  /**
   * Top-level keys `readCurrentState` spells as a placeholder when AWS holds nothing, by that
   * spelling, given that read. Declare only what removing the property leaves: a read equal to it
   * is read as unset, so a failed read must never spell it.
   */
  readUnsetSpellings?(
    resourceType: string,
    read?: Readonly<Record<string, unknown>>
  ): Readonly<Record<string, unknown>>;

  /** List only keys the read reports whenever set: a wrong entry reports phantom drift. */
  getDriftReadbackKeys?(
    resourceType: string,
    observed?: Readonly<Record<string, unknown>>
  ): readonly string[];

  /**
   * Return a key only if update()'s removal path resets it to default and the recorded properties
   * agree it is at default.
   */
  getDriftAbsentMeansDefaultKeys?(
    resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[];

  getDriftSecretPathAliases?(
    resourceType: string,
    properties: Record<string, unknown>,
    secretPaths: ReadonlySet<string>
  ): string[];

  import?(input: ResourceImportInput): Promise<ResourceImportResult | null>;

  generatedCreateName?(
    resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined;

  /**
   * Must be an exact read by name, never an eventually consistent list; a resource being deleted
   * reads as absent; throw when unsure.
   */
  lookupNames?(
    resourceType: string,
    names: readonly string[],
    context: {
      region: string;
      stackName: string;
      propertiesByName: ReadonlyMap<string, Record<string, unknown>>;
    }
  ): Promise<Map<string, string>>;

  lookupNeedsResolvedProperties?(
    resourceType: string,
    properties: Record<string, unknown>
  ): boolean;

  holderCreatedAt?(resourceType: string, physicalId: string): Promise<number | undefined>;
}

export interface ProviderRegistry {
  getProvider(resourceType: string): ResourceProvider;

  isSupported(resourceType: string): boolean;
}
