/** The stack instance id is never logged or put in errors: derived names must stay unpredictable. */

export const STACK_INSTANCE_SIBLING_VERSION = 1;

/** A separate version so binaries that would ignore the flag refuse the body. */
export const STACK_INSTANCE_SIBLING_VERSION_STACK_ID = 2;

export { STACK_INSTANCE_SIBLING_FILE } from './state-key-layout.js';

export interface StackInstanceSiblingDoc {
  stackInstanceVersion: number;
  stackInstanceId: string;
  stackIdFromInstance?: true;
}

export interface StackInstanceIdentity {
  stackInstanceId: string;
  stackIdFromInstance: boolean;
}

const STACK_INSTANCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isStackInstanceId(value: unknown): value is string {
  return typeof value === 'string' && STACK_INSTANCE_ID_PATTERN.test(value);
}

export function stackInstanceSiblingBody(id: string, stackIdFromInstance = false): string {
  const doc: StackInstanceSiblingDoc = stackIdFromInstance
    ? {
        stackInstanceVersion: STACK_INSTANCE_SIBLING_VERSION_STACK_ID,
        stackInstanceId: id,
        stackIdFromInstance: true,
      }
    : { stackInstanceVersion: STACK_INSTANCE_SIBLING_VERSION, stackInstanceId: id };
  return JSON.stringify(doc, null, 2);
}

/** Unknown or malformed returns null so the caller refuses rather than overwrites. */
export function parseStackInstanceSibling(body: string): string | null {
  return parseStackInstanceSiblingIdentity(body)?.stackInstanceId ?? null;
}

export function parseStackInstanceSiblingIdentity(body: string): StackInstanceIdentity | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const doc = raw as Record<string, unknown>;
  const version = doc['stackInstanceVersion'];
  let stackIdFromInstance: boolean;
  if (version === STACK_INSTANCE_SIBLING_VERSION) stackIdFromInstance = false;
  else if (
    version === STACK_INSTANCE_SIBLING_VERSION_STACK_ID &&
    doc['stackIdFromInstance'] === true
  )
    stackIdFromInstance = true;
  else return null;
  const id = doc['stackInstanceId'];
  return isStackInstanceId(id) ? { stackInstanceId: id, stackIdFromInstance } : null;
}

export class MalformedStackInstanceIdError extends Error {
  constructor(stackLabel: string) {
    super(
      `The state record of ${stackLabel} holds a stackInstanceId that is not a well-formed id. ` +
        'cdkd does not guess which lifetime of the stack it names, since names derive from it; ' +
        'restore the field from an earlier version of state.json.'
    );
    this.name = 'MalformedStackInstanceIdError';
  }
}

/** A malformed id must throw: reading it as absent would silently turn the stack legacy. */
export function stackInstanceIdOf(
  state: { stackInstanceId?: unknown } | null | undefined,
  stackLabel: string
): string | undefined {
  const value = state?.stackInstanceId;
  if (value === undefined) return undefined;
  if (!isStackInstanceId(value)) throw new MalformedStackInstanceIdError(stackLabel);
  return value;
}

export const STACK_INSTANCE_ID_WITHHELD = '<withheld>';

export function withStackInstanceIdWithheld<T extends { stackInstanceId?: unknown }>(state: T): T {
  if (state === null || typeof state !== 'object' || state.stackInstanceId === undefined) {
    return state;
  }
  return { ...state, stackInstanceId: STACK_INSTANCE_ID_WITHHELD };
}
