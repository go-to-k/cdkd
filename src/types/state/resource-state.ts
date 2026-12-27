import type { ReferenceProvenance } from './stack-state.js';

export interface SameContentVersion {
  current: string;
  /** Empty when the version is not the content that the record declares. */
  earlier: string[];
}

export interface SecretResend {
  /** `moved`: the secret is proven another one than the resource was sent. */
  move: 'moved' | 'unknown';
  /** The producers whose rollback clears the mark; absent, only a send does. */
  producers?: string[];
}

/**
 * How a masked text is rebuilt: public text, a secret reference at the version it was read at, a
 * piece of either, its Base64, or these in a row. Never holds a secret or a digest of one.
 * `withheld` stands for public text that may hold a part of a secret. Text that spells `***` is the
 * user's own.
 */
export type MaskedSource =
  | string
  | { ref: string; version: string; region?: string }
  | { cut: [delimiter: string, index: number]; of: MaskedSource }
  | { base64: MaskedSource }
  | { withheld: true }
  | MaskedSource[];

export interface MaskedLeafSource {
  /** The position in the record: `attributes` or `properties` first. */
  path: (string | number)[];
  source: MaskedSource;
}

export interface ResourceState {
  physicalId: string;

  /** Generated-name generation; absent = 0. Never written on a legacy stack (no `stackInstanceId`). */
  nameGeneration?: number;

  /**
   * Highest generation ever created, when above `nameGeneration` (after a rollback); the next
   * replacement must go past it.
   */
  nameGenerationHigh?: number;

  /**
   * Top-level property names (never values) a failed or unconfirmed update may have changed in
   * AWS; the next deploy treats them as changed.
   */
  unsettledProperties?: string[];

  /**
   * Per unsettled collection path, identity names an accepted add call sent. Names only, redacted
   * like `properties`.
   */
  unsettledItems?: Record<string, string[]>;

  /**
   * Unsettled names whose `properties` value is the one a successful update replaced, while AWS
   * may still apply the value it sent. Names only; read through `unsettledReplacedKeysOf`.
   */
  unsettledReplacedKeys?: string[];

  /**
   * Top-level keys `cdkd import` recorded from AWS's read; Cloud Control must not remove nested
   * members on their strength. On a record with no baseline, even an empty list says that no
   * earlier baseline may be used for it.
   */
  awsReadRecordedKeys?: string[];

  resourceType: string;

  properties: Record<string, unknown>;

  observedProperties?: Record<string, unknown>;

  /**
   * Sent keys the Cloud Control read lacked (proof the read model omits them). Key names only;
   * never minted by rollback.
   */
  ccReadModelOmittedKeys?: string[];

  /**
   * Keys unset and undeclared at capture, so `cdkd drift` can compare them once AWS holds a value.
   * Key names only.
   */
  ccUnsetKeysAtCapture?: string[];

  undeclaredWrittenKeys?: string[];

  /**
   * Keys an in-place Cloud Control update removed but the read right after still showed; a deploy
   * re-adding one must confirm it. Key names only.
   */
  ccRemovalShownKeys?: string[];

  /**
   * Keys an in-place SDK update removed but the read right after still showed; `drift --revert`
   * refuses one AWS no longer holds. Key names only.
   */
  sdkRemovalShownKeys?: string[];

  /**
   * Changed or added keys whose read right after the write did not show the sent value; read via
   * `sentUnshownKeysOf`. `drift --revert` refuses one and marks it unsettled. Key names only.
   */
  sentUnshownKeys?: string[];

  /**
   * Late-added read paths found unset at capture. A path missing from both this list and the
   * baseline was never read, so drift compares it with the live value.
   */
  lateReadPathsUnsetAtCapture?: string[];

  /**
   * Keys the baseline lacks because the call reading them failed. Key names only.
   */
  unreadKeysAtCapture?: string[];

  observedCaptureMissed?: true;

  attributes?: Record<string, unknown>;

  /**
   * sha256 of the stale-attribute check's inputs; while it matches, the record is not re-read
   * again.
   */
  attributesReadAfterApply?: string;

  /**
   * By version attribute, the earlier versions a revert proved to have the content of `current`.
   * Ignored unless `current` is the recorded attribute.
   */
  sameContentVersions?: Record<string, SameContentVersion>;

  dependencies?: string[];

  metadata?: Record<string, unknown>;

  constructPath?: string;

  /**
   * Undefined means "not recorded", not `Delete`. Explicit `| undefined` lets a spread clear it
   * under `exactOptionalPropertyTypes`.
   */
  deletionPolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;

  updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;

  /** Absent means `sdk` (pre-v7). `cc-api` is sticky by default. */
  provisionedBy?: 'sdk' | 'cc-api' | undefined;

  /**
   * `cdkd import` refused a baseline: no writer may synthesize one from `properties` (can persist
   * a secret). Only a trustworthy capture clears it.
   */
  observedBaselineRefused?: true | undefined;

  /**
   * `unverifiable-parameter` survives in-place updates (only create/replace or explicit acceptance
   * clears it). Absent reason: fail closed.
   */
  observedBaselineRefusalReason?: 'unverifiable-parameter' | 'incomplete-resolution' | undefined;

  /**
   * Segment-array positions in `properties` stored as `***` (NoEcho); never values. `[]` =
   * positioned, none; absent = unknown.
   */
  noEchoLeaves?: (string | number)[][] | undefined;

  /**
   * Segment-array positions in `observedProperties` (AWS readback indexes) masked as `***`; never
   * values.
   */
  observedMaskedLeaves?: (string | number)[][] | undefined;

  /**
   * Hash of the masked definition or documents in `observedProperties`, written by a save that saw
   * every secret there at its place. Void once they differ.
   */
  provenDefinitionHash?: string;

  derivedSecretLeaves?: (string | number)[][] | undefined;

  /**
   * NoEcho create-only positions the provider echoes exactly, so a differing readback forces
   * replacement. Never derived from the value.
   */
  noEchoExactEchoLeaves?: string[][] | undefined;

  /**
   * Nested-stack attribute keys (never values) holding a secret-derived child name; used only to
   * mask logs.
   */
  secretNamedAttributes?: string[] | undefined;

  /**
   * Attributes the provider declared NoEcho; source from the declaration, not from which hold
   * `***` (short and Number values evade that).
   */
  noEchoAttributeNames?: string[] | undefined;

  /**
   * Per `{{resolve:...}}` token, its region and version ids. Absent = unknown; `{}` = known,
   * nothing attributed.
   */
  referenceProvenance?: Record<string, ReferenceProvenance> | undefined;

  /**
   * Create-only property names the SDK route dropped, never sent to AWS. Absent = presume they are
   * in AWS.
   */
  acceptedCreateOnlyDrops?: string[] | undefined;

  /**
   * Hash of template text only, for properties holding a mask or a dynamic reference; refused when
   * the text holds a secret literal, so it is no oracle for the secret.
   */
  maskedPropertyFingerprints?: Record<string, string> | undefined;

  /** Hash of non-secret resolved inputs plus the bound text hash. Never hash secret-derived values. */
  maskedPropertyInputFingerprints?: Record<string, string> | undefined;

  /**
   * Hash of public `ssm` reference values, bound to the input hash. Never hash a SecureString
   * value.
   */
  maskedPropertyReferenceFingerprints?: Record<string, string> | undefined;

  /**
   * One hash per kept input, of the reference TEXT it stood for, bound to the input hash. Never hash a
   * resolved, `NoEcho` or parent-passed value.
   */
  maskedPropertySpelledFingerprints?: Record<string, string> | undefined;

  /** A nested stack's `outputGenerations` when this row last took its outputs. Absent = unknown. */
  nestedOutputGenerations?: Record<string, string> | undefined;

  /**
   * Of a nested stack: the attributes that hold a physical name of the child in the clear, as the
   * child's own state does. A name is public, also one built from a secret.
   */
  nestedNameAttributes?: string[] | undefined;

  /**
   * Masked keys whose secret AWS may not hold: a send that failed, or a producer that moved without
   * this reader. The next send clears them. Holds no value and no digest of one.
   */
  secretResends?: Record<string, SecretResend> | undefined;

  /** What rebuilds each value stored as `***`. Absent for one no reference gives. */
  maskedSources?: MaskedLeafSource[] | undefined;

  /**
   * KMS HMACs of last-sent NoEcho values. A failed update must drop its keys' entries; a send
   * without a new MAC must not keep a stale one.
   */
  noEchoValueMacs?:
    | Record<
        string,
        Record<string, string | { fingerprint: string; macs?: Record<string, string> }>
      >
    | undefined;

  /**
   * Positions custom resource payloads keep verbatim; other numbers and booleans are sent as
   * strings. `[]` = none typed; absent = unknown, legacy rule.
   */
  typedPayloadLeaves?: (string | number)[][] | undefined;

  /**
   * The StackId sent on custom resource Create; carry it verbatim, never recompute. Absent =
   * legacy `stack/cdkd-<logicalId>/cdkd`.
   */
  customResourceStackId?: string | undefined;
}

export function hasUnverifiableParameterRefusal(
  record:
    | Pick<ResourceState, 'observedBaselineRefused' | 'observedBaselineRefusalReason'>
    | undefined
): boolean {
  return (
    record?.observedBaselineRefused === true &&
    record.observedBaselineRefusalReason === 'unverifiable-parameter'
  );
}

export function hasReasonlessBaselineRefusal(
  record:
    | Pick<ResourceState, 'observedBaselineRefused' | 'observedBaselineRefusalReason'>
    | undefined
): boolean {
  // Any other reason value is an unknown cause: fail closed.
  const reason: unknown = record?.observedBaselineRefusalReason;
  return (
    record?.observedBaselineRefused === true &&
    reason !== 'unverifiable-parameter' &&
    reason !== 'incomplete-resolution'
  );
}
