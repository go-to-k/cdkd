import { dynamicReferenceBody } from '../secret-redaction/recorded-secrecy.js';
import type { ResourceState } from '../../types/state.js';
import { type CompletedOperation } from './types.js';
import { deepEqual, isReplacementOp } from './plan/classify.js';
import { dynamicReferenceTokens } from '../secret-redaction.js';

const SECRET_TYPE = 'AWS::SecretsManager::Secret';

export function revertRegeneratesSecret(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): boolean {
  if (op.changeType !== 'UPDATE' || op.resourceType !== SECRET_TYPE) return false;
  if (isReplacementOp(op)) return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const previousGenerate = op.previousState?.properties?.['GenerateSecretString'];
  if (previousGenerate === undefined || previousGenerate === null) return false;
  // Prefer the journaled forward bag: on a resumed rollback the record is already back to the old
  // value.
  const forward = op.properties ?? current?.properties;
  return !deepEqual(previousGenerate, forward?.['GenerateSecretString']);
}

export function regeneratedSecretAddresses(op: CompletedOperation): Set<string> {
  const out = new Set<string>();
  const id = op.previousState?.physicalId;
  if (typeof id === 'string' && id !== '') out.add(id);
  const name = op.previousState?.properties?.['Name'];
  if (typeof name === 'string' && name !== '') out.add(name);
  return out;
}

/**
 * The secret id may be an ARN containing colons; it ends at the :SecretString / :SecretBinary
 * segment.
 */
export function secretsManagerTokenSecretId(token: string): string | undefined {
  const body = dynamicReferenceBody(token, 'secretsmanager');
  if (body === undefined) return undefined;
  const cut = [':SecretString', ':SecretBinary']
    .map((segment) => {
      const mid = body.indexOf(`${segment}:`);
      if (mid >= 0) return mid;
      return body.endsWith(segment) ? body.length - segment.length : -1;
    })
    .filter((at) => at >= 0);
  const id = cut.length === 0 ? body : body.slice(0, Math.min(...cut));
  return id === '' ? undefined : id;
}

export function leafReadsSecret(leaf: string, addresses: ReadonlySet<string>): boolean {
  return dynamicReferenceTokens(leaf).some((token) => {
    const id = secretsManagerTokenSecretId(token);
    return id !== undefined && addresses.has(id);
  });
}

export function readsRegeneratingSecret(
  logicalId: string,
  stateResources: Record<string, ResourceState>,
  completedOps: readonly CompletedOperation[]
): boolean {
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  if (record === undefined) return false;
  const text = JSON.stringify(record.properties ?? {});
  return completedOps.some(
    (op) =>
      revertRegeneratesSecret(op, stateResources) &&
      leafReadsSecret(text, regeneratedSecretAddresses(op))
  );
}

/** A failed op whose bag uses a completed CREATE's resource must run before that CREATE is deleted. */
export function attemptUsesCompletedCreate(
  attemptedProperties: Record<string, unknown> | undefined,
  completedOps: readonly CompletedOperation[]
): boolean {
  const text = JSON.stringify(attemptedProperties ?? {});
  return completedOps.some(
    (op) =>
      op.changeType === 'CREATE' &&
      typeof op.physicalId === 'string' &&
      op.physicalId !== '' &&
      text.includes(op.physicalId)
  );
}
