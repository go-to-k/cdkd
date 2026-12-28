import type { RecordedProvenanceFields } from '../../deployment/secret-redaction/recorded-secrecy.js';
/**
 * Return only on AWS's own not-found answer; access denied, throttles and other failures throw or
 * stay undefined, never claim the resource is gone.
 */
export const RESOURCE_NOT_FOUND: unique symbol = Symbol('cdkd.resourceNotFound');

export type ResourceNotFound = typeof RESOURCE_NOT_FOUND;

/** The message must name no property value. */
export class DriftReadRefusedError extends Error {
  override readonly name = 'DriftReadRefusedError';
}

/** AWS answered without properties the type requires, so the answer describes nothing. */
export class IncompleteReadError extends Error {
  override readonly name = 'IncompleteReadError';
  readonly missingKeys: readonly string[];

  constructor(resourceType: string, missingKeys: readonly string[]) {
    super(
      `AWS returned this ${resourceType} without ${missingKeys.join(', ')}, which the type requires, so ` +
        `the read is incomplete. AWS answers this way while it modifies a resource: run the command ` +
        `again when the modification has ended.`
    );
    this.missingKeys = missingKeys;
  }
}

export type ResourceIdentityVerdict = 'same' | 'different' | 'unknown';

export type SurvivorIdentityRead =
  | { kind: 'gone' }
  | { kind: 'foreign'; seen: 'other-account' | 'other-region' }
  | { kind: 'owned'; identity: string | undefined }
  | { kind: 'unknown' };

export interface ReadCurrentStateContext {
  siblings?: Record<
    string,
    {
      resourceType: string;
      physicalId?: string;
      properties: Record<string, unknown>;
      attributes?: Record<string, unknown>;
    }
  >;
  afterOwnWrite?: boolean;
  ccApiRead?: boolean;
  attributes?: Readonly<Record<string, unknown>>;
  provenance?: RecordedProvenanceFields;
  driftBaseline?: Readonly<Record<string, unknown>>;
  /** The baseline an in-place update's own capture replaces. */
  previousBaseline?: Readonly<Record<string, unknown>>;
  /** What the write started from, on the read after an in-place update or its revert. */
  previousProperties?: Readonly<Record<string, unknown>>;
  /** The read adds each top-level key a failed call kept it from reading (`noteUnreadKeys`). */
  unreadKeys?: Set<string>;
  /** What the read left out because the record keeps a secret where it needs a name or a value. */
  secretKeys?: Set<string>;
  /** What the capture of `driftBaseline` could not read: the baseline says nothing about it. */
  unreadAtCapture?: readonly string[];
  /** Keys cdkd's own writes proved the Cloud Control read model omits. */
  readModelOmittedKeys?: readonly string[];
}
