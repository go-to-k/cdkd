/**
 * go-to-k/cdkd#8106: an OPAQUE Cloud Control handler failure on a write that
 * references an IAM principal THIS deploy wrote seconds earlier.
 *
 * Measured (us-east-1, 2026-12-11/12, the #8059 audit): four Cloud Control
 * creates fail when the role they reference was created seconds earlier in
 * the same deploy, and succeed with a role about a minute old or on an
 * immediate re-deploy. Their text names nothing:
 *
 *  - `AWS::MediaPackage::PackagingGroup`, `AWS::MediaPackage::PackagingConfiguration`:
 *    `Error occurred during operation 'AWS::MediaPackage::PackagingGroup'.`
 *  - `AWS::SageMaker::Image`: `Error occurred during operation
 *    'AWS::SageMaker::Image [<arn>] failed to create.'`
 *  - `AWS::SageMaker::ProcessingJob`: `Invalid request provided: CREATE`
 *
 * No wording separates these from a create that is genuinely broken, so a
 * retry keyed on the text would retry every failure sharing the handler's
 * generic sentence. The decision is made on PROVENANCE instead: the failing
 * write's template properties reference (`Ref` / `Fn::GetAtt` / `Fn::Sub`,
 * through the template parser's own walk) an IAM principal this deploy
 * created or updated within {@link FRESH_PRINCIPAL_OPAQUE_WINDOW_MS}. Both
 * halves are required: a fresh role with an informative refusal
 * (`Property validation failure: ...`) fails at once, and an opaque failure
 * against an older role fails at once.
 *
 * go-to-k/cdkd#8803 (recurrence of #8059 and #8534) widens this, by the
 * maintainer's decision, to ANY refusal of a create / update that references
 * an IAM principal this deploy CREATED (not merely updated): the wording
 * table had missed one service sentence per audit (Ground Station's
 * "Unable to validate provided Kinesis Data Stream." the third), and each miss
 * failed a first deploy that CloudFormation's latency hides. It reverses the
 * #8106 rule "an informative refusal against a fresh role fails at once" for
 * that case. Trade-off: a create that is genuinely broken AND references a
 * role created in the same deploy now surfaces its error after the
 * IAM-propagation budget (47.75 s of backoff) instead of at once. Still
 * terminal at once: an explicit deny or `ExternalId` refusal, a name
 * collision, and a failure after which a replay could leave a second resource
 * ({@link isFreshPrincipalRefusal}; the auxiliary and created-before-failure marks
 * are read in `retry.ts`). The wording table stays: the rollback replay and
 * `cdkd destroy` carry no provenance, a role created by an EARLIER stack of the
 * same run is not this deploy's, and the table picks the dense grid for a
 * caller that is not the deploy engine.
 *
 * A LEAF like the rest of `retryable-errors/`: the template walk is injected.
 */

import { MAX_CAUSE_CHAIN_DEPTH } from './marks.js';

/**
 * The principal-bearing IAM types whose write makes a principal fresh. A
 * policy-shaped write (an inline or managed policy, an instance profile) also
 * refreshes each role it ATTACHES to, through {@link PRINCIPAL_ATTACHMENT_KEYS}
 * only: a policy document names buckets and functions by `Fn::GetAtt`, and
 * those are not principals.
 */
export const FRESH_PRINCIPAL_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Role',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::Policy',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::RolePolicy',
]);

/** The keys through which a policy-shaped write attaches to a role. */
const PRINCIPAL_ATTACHMENT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::InstanceProfile': ['Roles'],
  'AWS::IAM::Policy': ['Roles'],
  'AWS::IAM::ManagedPolicy': ['Roles'],
  'AWS::IAM::RolePolicy': ['RoleName'],
};

/**
 * Types whose failure is never replayed by this retry: a custom resource
 * re-invokes the customer's handler (its provider already sets
 * `disableOuterRetry`, #8108 keeps the same exclusion), and a nested stack's
 * failure is its child's, retried by the child's own engine.
 */
function isExcludedConsumerType(type: string): boolean {
  return (
    type.startsWith('Custom::') ||
    type === 'AWS::CloudFormation::CustomResource' ||
    type === 'AWS::CloudFormation::Stack'
  );
}

/**
 * How old the newest referenced principal write may be for an opaque failure
 * to be retried. The #8059 measurement saw a role "about a minute old"
 * succeed where a seconds-old one failed every time; two minutes covers that
 * with margin. No backoff starts once the principal is older, so a genuinely
 * broken create against a fresh role starts its last attempt at most this
 * window plus one backoff step (20 s) after the write; the added cost is the
 * backoff (95 s at most) plus each retried attempt's own duration.
 */
export const FRESH_PRINCIPAL_OPAQUE_WINDOW_MS = 120_000;

/** Retry cap inside the window, independent of how fast each attempt fails. */
export const FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES = 6;

/** Backoff: 5 s doubling to 20 s (5, 10, 20, 20, 20, 20 = 95 s at most). */
export const FRESH_PRINCIPAL_OPAQUE_INITIAL_DELAY_MS = 5_000;
export const FRESH_PRINCIPAL_OPAQUE_MAX_DELAY_MS = 20_000;

/** The slice of a deploy's change map this reads (a `ResourceChange`). */
export interface ProvenanceChange {
  readonly changeType: string;
  readonly resourceType: string;
  readonly desiredProperties?: Record<string, unknown> | undefined;
}

/**
 * The deploy's principal writes, keyed by logical id. Reset whenever the
 * engine hands it a different change map: an engine is reused across deploys
 * and `deployChanges` is replaced at each one's start.
 */
export class FreshPrincipalWrites {
  private readonly writes = new Map<string, number>();
  /**
   * #8803: when this deploy's provider CREATED a principal (a create, or a
   * replacement's new copy). Never moved by a later write or attachment.
   */
  private readonly created = new Map<string, number>();
  private changes: ReadonlyMap<string, ProvenanceChange> | undefined;

  /** The template's reference walk (`TemplateParser.extractReferences`). */
  private readonly references: (value: unknown) => ReadonlySet<string>;
  private readonly now: () => number;

  constructor(references: (value: unknown) => ReadonlySet<string>, now: () => number = Date.now) {
    this.references = references;
    this.now = now;
  }

  private bind(changes: ReadonlyMap<string, ProvenanceChange>): void {
    if (changes !== this.changes) {
      this.changes = changes;
      this.writes.clear();
      this.created.clear();
    }
  }

  /**
   * Record that the provider write of `logicalId` completed in this deploy;
   * `kind` says whether the provider created it (#8803) or updated it.
   */
  noteWrite(
    changes: ReadonlyMap<string, ProvenanceChange>,
    logicalId: string,
    kind: 'create' | 'update' = 'update'
  ): void {
    this.bind(changes);
    const change = changes.get(logicalId);
    if (change === undefined || !FRESH_PRINCIPAL_TYPES.has(change.resourceType)) return;
    const at = this.now();
    this.writes.set(logicalId, at);
    if (kind === 'create' && !this.created.has(logicalId)) this.created.set(logicalId, at);
    const props = change.desiredProperties;
    for (const key of PRINCIPAL_ATTACHMENT_KEYS[change.resourceType] ?? []) {
      if (props === undefined || !Object.prototype.hasOwnProperty.call(props, key)) continue;
      for (const ref of this.references(props[key])) {
        if (changes.get(ref)?.resourceType === 'AWS::IAM::Role') this.writes.set(ref, at);
      }
    }
  }

  /**
   * When the newest principal write that `logicalId`'s create / update
   * references happened, or `undefined` when it references none this deploy
   * wrote (or it is no create / update, or an excluded type). With
   * `createdOnly` (#8803): the newest time this deploy's provider CREATED a
   * principal it references (a replacement's new copy included).
   */
  writtenAtReferencedBy(
    changes: ReadonlyMap<string, ProvenanceChange>,
    logicalId: string,
    createdOnly = false
  ): number | undefined {
    this.bind(changes);
    const times = createdOnly ? this.created : this.writes;
    if (times.size === 0) return undefined;
    const change = changes.get(logicalId);
    if (
      change === undefined ||
      (change.changeType !== 'CREATE' && change.changeType !== 'UPDATE') ||
      change.desiredProperties === undefined ||
      isExcludedConsumerType(change.resourceType)
    ) {
      return undefined;
    }
    let newest: number | undefined;
    for (const ref of this.references(change.desiredProperties)) {
      if (ref === logicalId) continue;
      const at = times.get(ref);
      if (at !== undefined && (newest === undefined || at > newest)) newest = at;
    }
    return newest;
  }
}

/** Handler codes that leave the failure unexplained. */
const OPAQUE_HANDLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'GeneralServiceException',
  'InternalFailure',
  'HandlerInternalFailure',
  'ServiceInternalError',
  'InvalidRequest',
  'NotStabilized',
]);

/**
 * The words an opaque handler sentence is made of. Anything else in the text
 * (a property name, a reason, a quoted value) makes the failure informative.
 */
const OPAQUE_WORDS: ReadonlySet<string> = new Set([
  'error',
  'occurred',
  'during',
  'operation',
  'invalid',
  'request',
  'provided',
  'create',
  'update',
  'failed',
  'to',
  'internal',
  'failure',
  'and',
  'code',
  // The codes themselves, as `progressEventFailureText` spells an empty message.
  'internalfailure',
  'generalserviceexception',
  'handlerinternalfailure',
  'serviceinternalerror',
  'invalidrequest',
  'notstabilized',
  'service',
  'exception',
  'an',
  'the',
  'resource',
  'handler',
  'returned',
  'no',
  'message',
  'errorcode',
  'unknown',
  'null',
]);

/**
 * The handler's own sentence on a Cloud Control failure link (`<OP> failed
 * for <logicalId>: <text>`), or `undefined` for any other error shape.
 */
function opaqueCandidateText(link: Record<string, unknown>): string | undefined {
  const op = link['ccOperation'];
  if (op !== 'CREATE' && op !== 'UPDATE') return undefined;
  // #8803: an operation that reached FAILED. An abandoned wait carries the
  // same fields, but AWS may still apply it: a replay could make a second one.
  if (link['name'] !== 'CloudControlOperationFailedError') return undefined;
  const code = link['ccErrorCode'];
  if (code !== undefined && !(typeof code === 'string' && OPAQUE_HANDLER_ERROR_CODES.has(code))) {
    return undefined;
  }
  // Every code but `InvalidRequest` (refused before anything was made) leaves
  // open that the handler made the resource. The provider deletes such a
  // remnant before the retry only when the FAILED event named it, so a
  // replay without that identifier could leave one orphan per attempt.
  if (
    code !== 'InvalidRequest' &&
    !(typeof link['physicalId'] === 'string' && link['physicalId'] !== '')
  ) {
    return undefined;
  }
  const message = link['message'];
  if (typeof message !== 'string') return undefined;
  const at = message.indexOf(': ');
  return at < 0 ? '' : message.slice(at + 2);
}

/** Whether `text` holds only {@link OPAQUE_WORDS} once names and ids are removed. */
export function isOpaqueHandlerText(text: string): boolean {
  const stripped = text
    // A type name, with or without a bracketed identifier after it.
    .replace(/\bAWS::[A-Za-z0-9]+::[A-Za-z0-9]+(?:::[A-Za-z0-9]+)?/g, ' ')
    // A bracketed identifier only (no spaces): a bracketed SENTENCE is a reason.
    .replace(/\[[^\]\s]*\]/g, ' ')
    .replace(/\barn:[^\s'"\])]+/g, ' ')
    // `ErrorCode:InternalFailure (the Cloud Control handler returned no message).`
    .replace(/\bCloud Control\b/gi, ' ');
  const words = stripped.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.every((word) => OPAQUE_WORDS.has(word));
}

/**
 * Whether `error` is a Cloud Control CREATE / UPDATE handler failure whose
 * text explains nothing: a code in {@link OPAQUE_HANDLER_ERROR_CODES} (or
 * none) and a sentence made only of {@link OPAQUE_WORDS}. Walks a bounded
 * `cause` chain, since the provider wraps the handler's error.
 */
export function isOpaqueHandlerFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    const text = opaqueCandidateText(current as Record<string, unknown>);
    if (text !== undefined) return isOpaqueHandlerText(text);
    const next = (current as { cause?: unknown }).cause;
    if (next === current) break;
    current = next;
  }
  return false;
}

/**
 * Cloud Control handler codes that refuse a request before the handler made
 * anything, so a create replayed after one cannot leave a second resource.
 */
const REFUSED_BEFORE_CREATE_CODES: ReadonlySet<string> = new Set([
  'InvalidRequest',
  'AccessDenied',
  'InvalidCredentials',
  'NotFound',
]);

/**
 * go-to-k/cdkd#8803: whether `error` is an AWS service's REFUSAL of a create /
 * update, one a replay cannot turn into a second resource. Walks a bounded
 * `cause` chain:
 *
 *  - a Cloud Control operation that reached FAILED
 *    (`CloudControlOperationFailedError`): an UPDATE; or a CREATE refused with
 *    a code in {@link REFUSED_BEFORE_CREATE_CODES}, or one whose FAILED event
 *    named the remnant the provider deletes before the retry (never under
 *    `AlreadyExists` / `ResourceConflict`: that remnant is kept, it may not be
 *    ours). Any other CREATE, every DELETE, and any other Cloud Control link
 *    (an abandoned wait: AWS may still apply it) is not;
 *  - otherwise an AWS SDK client fault (`$metadata.httpStatusCode` 4xx): an SDK
 *    provider's own call, refused. `retry.ts` reads the created-before-failure
 *    and auxiliary marks a provider sets when its call made something first.
 *
 * Anything else -- cdkd's own refusal (a pre-flight, a validation), a server
 * fault, a network error -- is not: it is no AWS answer about the role.
 */
export function isFreshPrincipalRefusal(error: unknown): boolean {
  let sdkClientFault = false;
  let current: unknown = error;
  // The marker walks `retry.ts` reads stop at the same depth: a link past
  // them could carry a created-before-failure mark nobody saw.
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const link = current as Record<string, unknown>;
    const op = link['ccOperation'];
    if (op !== undefined) {
      if (link['name'] !== 'CloudControlOperationFailedError') return false;
      if (op === 'UPDATE') return true;
      if (op !== 'CREATE') return false;
      const code = link['ccErrorCode'];
      if (typeof code === 'string' && REFUSED_BEFORE_CREATE_CODES.has(code)) return true;
      if (code === 'AlreadyExists' || code === 'ResourceConflict') return false;
      return typeof link['physicalId'] === 'string' && link['physicalId'] !== '';
    }
    const status = (link['$metadata'] as { httpStatusCode?: unknown } | undefined)?.httpStatusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) sdkClientFault = true;
    const next = (current as { cause?: unknown }).cause;
    if (next === current) break;
    current = next;
  }
  return sdkClientFault;
}
