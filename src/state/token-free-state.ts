/**
 * An unmarked state counts as "may carry tokens": a missed mark costs work, never a skipped
 * record.
 */
import { mentionsDynamicReference } from '../deployment/secret-redaction/recorded-secrecy.js';

const tokenFreeStates = new WeakSet<object>();

export function bodyMayCarryReferences(body: string): boolean {
  return (
    mentionsDynamicReference(body) ||
    body.includes('"referenceProvenance"') ||
    body.includes('"outputReferenceProvenance"')
  );
}

export function markTokenFreeState(state: object): void {
  tokenFreeStates.add(state);
}

export function isKnownTokenFreeState(state: object | undefined): boolean {
  return state !== undefined && tokenFreeStates.has(state);
}
