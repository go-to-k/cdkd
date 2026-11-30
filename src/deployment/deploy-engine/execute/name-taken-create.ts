import type { FailedOperation } from '../../rollback-executor.js';
import type { ResourceState } from '../../../types/state.js';
import { isNameCollisionErrorFrom } from '../../retryable-errors.js';
import { nameKeyFor } from '../../replacement-name-holder/holder-probe.js';
import { usableRecordedName } from '../../secret-redaction/recorded-secrecy.js';
import { samePhysicalId } from '../../replacement-name-holder/name-keys.js';

const CREATE_NAME_TAKEN = Symbol.for('cdkd.createNameTaken');

/**
 * go-to-k/cdkd#7367: stamp the engine's own wrap of a failed CREATE (`Failed
 * to create resource <id>`) when the provider's error under it is AWS saying
 * the name is taken. The verdict is read off the PROVIDER's error, as
 * `orphanedNameCollisionAdvice` reads it: the wrap does not relay the
 * collision in its own message, so `isNameCollisionErrorFrom` would refuse it,
 * and a provider that reworded its collision keeps that opt-out. Returns
 * `wrap`; a non-extensible one is returned unmarked.
 */
export function markCreateNameTaken<E extends Error>(
  wrap: E,
  providerError: unknown,
  logicalId: string,
  changeType: string
): E {
  if (changeType !== 'CREATE' || !Object.isExtensible(wrap)) return wrap;
  // A nested-stack row's child may share its logical id, and the child stack
  // itself was created: its row never reads as "nothing was created".
  if ((wrap as { resourceType?: unknown }).resourceType === 'AWS::CloudFormation::Stack') {
    return wrap;
  }
  if (!isNameCollisionErrorFrom(providerError, logicalId)) return wrap;
  Object.defineProperty(wrap, CREATE_NAME_TAKEN, {
    value: logicalId,
    enumerable: false,
    configurable: true,
  });
  return wrap;
}

/** Whether `error` carries {@link markCreateNameTaken}'s stamp for `logicalId`. */
function createNameTaken(error: unknown, logicalId: string): boolean {
  return (
    (typeof error === 'object' || typeof error === 'function') &&
    error !== null &&
    (error as Record<symbol, unknown>)[CREATE_NAME_TAKEN] === logicalId
  );
}

/**
 * go-to-k/cdkd#7367: the fields a failed CREATE's journal entry carries when
 * AWS refused it for a taken name ({@link FailedOperation.nameTakenAtCreate}),
 * decided here because the error itself is not journaled. Only on a CREATE
 * that recorded no resource (no state id, no proven or pending create) and
 * whose error carries {@link markCreateNameTaken}'s stamp:
 * `isNameCollisionErrorFrom` is anchored on the logical id and refuses a
 * replayed attempt's collision, where the holder may be this create's own.
 *
 * `nameHeldBy` is another record of THIS stack, of the same type, recording
 * the name the create sent in the same scope (a construct renamed with an
 * explicit name). It makes the advice say nothing was created, so an
 * undecided match is no holder; it never licenses a delete.
 */
export function nameTakenCreateFields(input: {
  error: unknown;
  logicalId: string;
  resourceType: string;
  /** False when the op recorded a physical id or a pending create. */
  recordsNoResource: boolean;
  /** The resolved properties the create sent, if resolution got that far. */
  attemptedProperties: Record<string, unknown> | undefined;
  /** The stack's records while the deploy runs. */
  resources: Record<string, ResourceState>;
}): Pick<FailedOperation, 'nameTakenAtCreate' | 'nameHeldBy'> {
  if (!input.recordsNoResource || !createNameTaken(input.error, input.logicalId)) {
    return {};
  }
  const holder = stackRecordHoldingSentName(input);
  return holder === undefined
    ? { nameTakenAtCreate: true }
    : { nameTakenAtCreate: true, nameHeldBy: holder };
}

/** The usable string at `path` of `bag`, or `undefined`. */
function valueAt(
  bag: Record<string, unknown> | undefined,
  path: readonly string[]
): string | undefined {
  let current: unknown = bag;
  for (const segment of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return usableRecordedName(current);
}

/**
 * The logical id of the stack's OTHER record of the same type that holds the
 * name the create sent, read through the type's name key
 * (`nameKeyFor`: the name paths, and the SCOPE that places the name with its
 * defaults). A name in another scope (an `AWS::Events::Rule` on another bus,
 * an ECS service in another cluster) is another resource, and a scope either
 * side leaves unreadable is no proof, so either is no holder: the advice then
 * asks to confirm the holder instead of saying nothing was created. The
 * physical id stands in for the name only for an unscoped type.
 */
function stackRecordHoldingSentName(input: {
  logicalId: string;
  resourceType: string;
  attemptedProperties: Record<string, unknown> | undefined;
  resources: Record<string, ResourceState>;
}): string | undefined {
  const key = nameKeyFor(input.resourceType);
  if (key === undefined) return undefined;
  const firstName = (bag: Record<string, unknown> | undefined): string | undefined => {
    for (const path of key.name) {
      const value = valueAt(bag, path);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const sent = firstName(input.attemptedProperties);
  if (sent === undefined) return undefined;
  const scoped = (key.scope ?? []).length > 0;
  const holder = Object.entries(input.resources).find(([otherId, record]) => {
    if (otherId === input.logicalId || record.resourceType !== input.resourceType) return false;
    const held = firstName(record.properties) ?? (scoped ? undefined : record.physicalId);
    if (typeof held !== 'string' || !samePhysicalId(input.resourceType, held, sent)) return false;
    return (key.scope ?? []).every((path, i) => {
      const fallback = key.scopeDefaults?.[i];
      const want = valueAt(input.attemptedProperties, path) ?? fallback;
      const got = valueAt(record.properties, path) ?? fallback;
      return want !== undefined && want === got;
    });
  });
  return holder?.[0];
}
