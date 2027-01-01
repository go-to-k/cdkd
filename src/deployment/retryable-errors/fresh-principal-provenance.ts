import { isAwsAuthoredFailure } from '../../utils/aws-failure-text.js';
import { mayTrust, type UnassumedRole } from './late-role-refusal.js';
import { MAX_CAUSE_CHAIN_DEPTH } from './marks.js';

const UNNAMED_REPLAY_COLLIDES_MARKER = Symbol.for('cdkd.unnamedReplayCollides');

/**
 * Set only when a second create of the same properties cannot make a second resource, so a CREATE
 * that failed without naming its remnant may still be replayed.
 */
export function markUnnamedReplayCollides<E extends Error>(error: E): E {
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, UNNAMED_REPLAY_COLLIDES_MARKER, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return error;
}

function replayCollides(link: object): boolean {
  return (link as Record<symbol, unknown>)[UNNAMED_REPLAY_COLLIDES_MARKER] === true;
}

/**
 * A policy-shaped write also refreshes the roles it attaches to, via PRINCIPAL_ATTACHMENT_KEYS
 * only: policy documents also name non-principals.
 */
export const FRESH_PRINCIPAL_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Role',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::Policy',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::RolePolicy',
]);

const PRINCIPAL_ATTACHMENT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::InstanceProfile': ['Roles'],
  'AWS::IAM::Policy': ['Roles'],
  'AWS::IAM::ManagedPolicy': ['Roles'],
  'AWS::IAM::RolePolicy': ['RoleName'],
};

/**
 * Never replay these: a custom resource re-invokes the user's handler, and a nested stack's child
 * engine retries itself.
 */
function isExcludedConsumerType(type: string): boolean {
  return (
    type.startsWith('Custom::') ||
    type === 'AWS::CloudFormation::CustomResource' ||
    type === 'AWS::CloudFormation::Stack'
  );
}

export const FRESH_PRINCIPAL_OPAQUE_WINDOW_MS = 120_000;

export const FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES = 6;

export const FRESH_PRINCIPAL_OPAQUE_INITIAL_DELAY_MS = 5_000;
export const FRESH_PRINCIPAL_OPAQUE_MAX_DELAY_MS = 20_000;

export interface ProvenanceChange {
  readonly changeType: string;
  readonly resourceType: string;
  readonly desiredProperties?: Record<string, unknown> | undefined;
  readonly currentProperties?: Record<string, unknown> | undefined;
}

function mayEnableVersioning(change: ProvenanceChange, kind: 'create' | 'update'): boolean {
  if (change.resourceType !== 'AWS::S3::Bucket') return false;
  const wanted = change.desiredProperties?.['VersioningConfiguration'];
  if (wanted === undefined) return false;
  return (
    kind === 'create' ||
    JSON.stringify(wanted) !== JSON.stringify(change.currentProperties?.['VersioningConfiguration'])
  );
}

export interface RoleRecord {
  readonly resourceType: string;
  readonly properties?: Record<string, unknown> | undefined;
  readonly attributes?: Record<string, unknown> | undefined;
}

export class FreshPrincipalWrites {
  private readonly writes = new Map<string, number>();
  /** Creation time only; never moved by a later write or attachment. */
  private readonly created = new Map<string, number>();
  private changes: ReadonlyMap<string, ProvenanceChange> | undefined;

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

  noteWrite(
    changes: ReadonlyMap<string, ProvenanceChange>,
    logicalId: string,
    kind: 'create' | 'update' = 'update'
  ): void {
    this.bind(changes);
    const change = changes.get(logicalId);
    if (change !== undefined && mayEnableVersioning(change, kind))
      noteVersionedBucketWrite(this.now());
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
   * `indirect` also follows references through other resources: a gateway target is refused over
   * the role only its gateway names.
   */
  writtenAtReferencedBy(
    changes: ReadonlyMap<string, ProvenanceChange>,
    logicalId: string,
    { createdOnly = false, indirect = false }: { createdOnly?: boolean; indirect?: boolean } = {}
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
    const seen = new Set([logicalId]);
    const pending: Record<string, unknown>[] = [change.desiredProperties];
    for (let props = pending.pop(); props !== undefined; props = pending.pop()) {
      for (const ref of this.references(props)) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        const at = times.get(ref);
        if (at !== undefined && (newest === undefined || at > newest)) newest = at;
        const via = indirect ? changes.get(ref) : undefined;
        // Never through a role or policy: its document names resources that act as other roles.
        if (
          via?.desiredProperties !== undefined &&
          (via.resourceType === 'AWS::IAM::InstanceProfile' ||
            !FRESH_PRINCIPAL_TYPES.has(via.resourceType)) &&
          !isExcludedConsumerType(via.resourceType)
        ) {
          pending.push(via.desiredProperties);
        }
      }
    }
    return newest;
  }

  /**
   * The newest write in this run of the role AWS named, its policies included. By ARN, so another
   * new role never vouches for it. Undefined when its trust policy excludes the caller.
   */
  roleWrittenAt(
    changes: ReadonlyMap<string, ProvenanceChange>,
    { roleArn, principal }: UnassumedRole,
    records: Readonly<Record<string, RoleRecord | undefined>>
  ): number | undefined {
    this.bind(changes);
    for (const [logicalId, at] of this.writes) {
      const record = records[logicalId];
      if (record?.resourceType !== 'AWS::IAM::Role') continue;
      if (record.attributes?.['Arn'] !== roleArn) continue;
      return mayTrust(record.properties?.['AssumeRolePolicyDocument'], principal) ? at : undefined;
    }
    return undefined;
  }
}

const OPAQUE_HANDLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'GeneralServiceException',
  'InternalFailure',
  'HandlerInternalFailure',
  'ServiceInternalError',
  'InvalidRequest',
  'NotStabilized',
]);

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
 * The handler framework's fixed sentences (its `ExceptionMessages`) that give no reason. A handler
 * can put its reason into the quoted operation, so that part stays for the word check.
 */
const REASONLESS_SENTENCES: readonly RegExp[] = [
  /\bResource of type '[^'\s]*' with identifier '[^'\s]*' did not stabilize\b/gi,
  /\bInternal error reported from downstream service(?= during operation ')/gi,
  /\bInternal error occurred in the handler\b/gi,
];

function namesRemnant(link: Record<string, unknown>): boolean {
  return typeof link['physicalId'] === 'string' && link['physicalId'] !== '';
}

function opaqueCandidateText(link: Record<string, unknown>): string | undefined {
  const op = link['ccOperation'];
  if (op !== 'CREATE' && op !== 'UPDATE') return undefined;
  // Only a FAILED operation: after an abandoned wait AWS may still apply it, and a replay could
  // make a second resource.
  if (link['name'] !== 'CloudControlOperationFailedError') return undefined;
  const code = link['ccErrorCode'];
  if (code !== undefined && !(typeof code === 'string' && OPAQUE_HANDLER_ERROR_CODES.has(code))) {
    return undefined;
  }
  // Except for InvalidRequest, require the remnant's physicalId or a replay that collides: without
  // either, each replay could orphan a resource.
  if (code !== 'InvalidRequest' && !namesRemnant(link) && !replayCollides(link)) {
    return undefined;
  }
  const message = link['message'];
  if (typeof message !== 'string') return undefined;
  const at = message.indexOf(': ');
  return at < 0 ? '' : message.slice(at + 2);
}

export function isOpaqueHandlerText(text: string): boolean {
  const stripped = REASONLESS_SENTENCES.reduce(
    (rest, sentence) => rest.replace(sentence, ' '),
    text
  )
    // Strip only space-free brackets: a bracketed sentence is a reason.
    .replace(/\bAWS::[A-Za-z0-9]+::[A-Za-z0-9]+(?:::[A-Za-z0-9]+)?/g, ' ')
    .replace(/\[[^\]\s]*\]/g, ' ')
    .replace(/\barn:[^\s'"\])]+/g, ' ')
    .replace(/\bCloud Control\b/gi, ' ');
  const words = stripped.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.every((word) => OPAQUE_WORDS.has(word));
}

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

/** An unnamed remnant may exist, so a later "already exists" may be this create's own. */
export function mayHaveMadeUnnamed(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    if (replayCollides(current) && !namesRemnant(current as Record<string, unknown>)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * An indirect reference is weaker evidence than a direct one, so the refusal must also speak of
 * permission: otherwise a plain validation error would wait out the whole propagation budget. Read
 * from AWS's own text only: cdkd's wrapper names the type ("Failed to create Lambda permission").
 */
export function speaksOfPermission(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const link = current as Record<string, unknown>;
    const message = typeof link['message'] === 'string' ? link['message'] : '';
    // cdkd opens a Cloud Control failure with "CREATE failed for <id>: " and may close it with a hint.
    const text =
      link['ccOperation'] !== undefined
        ? message.slice(message.indexOf(': ') + 1).split(' [hint: ')[0]!
        : current instanceof Error && isAwsAuthoredFailure(current)
          ? message
          : '';
    if (PERMISSION_WORDS.test(text)) return true;
    current = link['cause'];
  }
  return false;
}

const PERMISSION_WORDS =
  /\b(?:roles?|permissions?|(?:un)?authori[sz](?:ed|ation)|assum(?:e|ed|ing)|access ?denied|credentials?)\b/i;

// "Member must" is the request model's own wording. A service can answer "failed to satisfy
// constraint: 'Principal not found'" for a role that has not propagated.
const REQUEST_SHAPE_HEADER = /\b\d+ validation errors? detected: /;
const REQUEST_SHAPE_CONSTRAINT =
  /\bfailed to satisfy constraint: (?:Map (?:keys|value) must satisfy constraint: )?\[?Member must\b/;
// Cloud Control's check of the sent model against the resource schema, before any handler runs.
const MODEL_SCHEMA_REFUSAL = /\bModel validation failed \(#/;

// Codes about the sent document alone. `MalformedPolicyDocument` is not one: IAM and KMS also answer
// it for a principal that has not propagated.
const MALFORMED_INPUT_CODES: ReadonlySet<string> = new Set([
  'SerializationException',
  'InvalidDefinition',
  'InvalidEventPatternException',
  'InvalidDocumentContent',
]);

// AWS: for 15 minutes after versioning is first enabled, a new object can answer `NoSuchKey`
// although it is there. Held for the whole process, as another stack may read it.
const VERSIONING_SETTLE_MS = 15 * 60_000;
let versionedBucketWrittenAtMs: number | undefined;

export function noteVersionedBucketWrite(atMs: number | undefined): void {
  versionedBucketWrittenAtMs = atMs;
}

// S3's answers about the object itself. `NoSuchBucket` and `AccessDenied` are left out: a new
// bucket or policy can still settle.
const S3_OBJECT_CODES: ReadonlySet<string> = new Set(['NoSuchKey', 'NoSuchVersion']);
// A service that read the object itself (Lambda, for code) relays S3's answer in its message.
const RELAYED_S3_OBJECT_REFUSAL =
  /\bError occurred while \w+\. S3 Error Code: (NoSuchKey|NoSuchVersion|InvalidArgument|PermanentRedirect)\. S3 Error Message: /;
// S3 gives `InvalidArgument` for other reasons too, so its text has to match as well.
const MALFORMED_S3_VERSION = /^Invalid version id specified\b/;

function s3ObjectRefusal(name: unknown, message: unknown): string | undefined {
  if (typeof name === 'string' && S3_OBJECT_CODES.has(name)) return name;
  if (typeof message !== 'string') return undefined;
  if (name === 'InvalidArgument' && MALFORMED_S3_VERSION.test(message)) return name;
  return RELAYED_S3_OBJECT_REFUSAL.exec(message)?.[1];
}

function isFinalS3ObjectRefusal(name: unknown, message: unknown, nowMs: number): boolean {
  const code = s3ObjectRefusal(name, message);
  if (code !== 'NoSuchKey') return code !== undefined;
  return (
    versionedBucketWrittenAtMs === undefined ||
    nowMs - versionedBucketWrittenAtMs >= VERSIONING_SETTLE_MS
  );
}

/** AWS refused what the request itself says or names, which no propagation changes. */
export function isRequestShapeRefusal(error: unknown, nowMs: number = Date.now()): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const { name, message } = current as { name?: unknown; message?: unknown };
    if (typeof name === 'string' && MALFORMED_INPUT_CODES.has(name)) return true;
    if (isFinalS3ObjectRefusal(name, message, nowMs)) return true;
    if (
      typeof message === 'string' &&
      (MODEL_SCHEMA_REFUSAL.test(message) ||
        (REQUEST_SHAPE_HEADER.test(message) && REQUEST_SHAPE_CONSTRAINT.test(message)))
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const REFUSED_BEFORE_CREATE_CODES: ReadonlySet<string> = new Set([
  'InvalidRequest',
  'AccessDenied',
  'InvalidCredentials',
  'NotFound',
]);

/**
 * A named remnant never qualifies a CREATE that failed with `AlreadyExists` or `ResourceConflict`:
 * that remnant is kept, as it may not be ours.
 */
export function isFreshPrincipalRefusal(error: unknown): boolean {
  let sdkClientFault = false;
  let current: unknown = error;
  // Must match the depth of retry.ts's mark walks, or a created-before-failure mark is missed.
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
      return namesRemnant(link);
    }
    const status = (link['$metadata'] as { httpStatusCode?: unknown } | undefined)?.httpStatusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) sdkClientFault = true;
    const next = (current as { cause?: unknown }).cause;
    if (next === current) break;
    current = next;
  }
  return sdkClientFault;
}
