/**
 * A KMS keyed MAC of a rotated create-only credential (an access key's
 * `SecretAccessKey`), taken when the replacement's new copy is created and
 * journaled on its op. A rollback MACs a failed reader's live value to tell
 * whether that reader already holds the new copy's credential. Only the MAC
 * leaves this module: no value, hash or MAC reaches a log line or an error.
 */
import { timingSafeEqual } from 'node:crypto';
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import type { ResourceState } from '../types/state.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import {
  formatNoEchoMac,
  NoEchoValueMacs,
  parseNoEchoMac,
  type NoEchoMacClient,
} from './noecho-value-macs.js';

const CREDENTIAL_MAC_DOMAIN = 'cdkd-credential-mac/v1';

export interface CredentialMacScope {
  stackName: string;
  region: string;
  logger: { debug(message: string): void; info(message: string): void };
  client?: () => NoEchoMacClient;
}

/** Binds a MAC to the one credential it was taken of: stack, logical id and the new copy's id. */
function credentialMacBinding(
  scope: CredentialMacScope,
  logicalId: string,
  physicalId: string
): string {
  return `${scope.stackName}\0${scope.region}\0${logicalId}\0${physicalId}`;
}

function credentialMacs(
  scope: CredentialMacScope,
  logicalId: string,
  physicalId: string,
  values: Record<string, unknown>
): NoEchoValueMacs {
  return new NoEchoValueMacs({
    region: scope.region,
    binding: () => credentialMacBinding(scope, logicalId, physicalId),
    values,
    parameters: new Set(Object.keys(values)),
    logger: scope.logger,
    purpose: 'credential',
    domain: CREDENTIAL_MAC_DOMAIN,
    ...(scope.client !== undefined && { client: scope.client }),
  });
}

const pending = new WeakMap<object, Promise<void>>();

/**
 * Starts the MAC of `record`'s create-only credentials onto `op.newCredentialMacs`. Never rejects;
 * a failed MAC records nothing, which the rollback reads as unconfirmed (it keeps the new copy).
 */
export function startRotatedCredentialMacs(
  op: { logicalId: string; newCredentialMacs?: Record<string, string> | undefined },
  record: ResourceState | undefined,
  scope: CredentialMacScope
): void {
  const attributes = record?.attributes;
  if (record === undefined || attributes === undefined || typeof record.physicalId !== 'string') {
    return;
  }
  const values: Record<string, unknown> = {};
  for (const name of createOnlyCredentialAttributesOf(record.resourceType)) {
    const value = Object.hasOwn(attributes, name) ? attributes[name] : undefined;
    if (typeof value === 'string' && value !== '' && !holdsMaskLeaf(value)) values[name] = value;
  }
  if (Object.keys(values).length === 0) return;
  const physicalId = record.physicalId;
  const done = credentialMacs(scope, op.logicalId, physicalId, values)
    .macs({ createKey: true })
    .then((macs) => {
      if (macs === undefined) return;
      const recorded: Record<string, string> = {};
      for (const [name, mac] of macs) recorded[name] = formatNoEchoMac(mac);
      if (Object.keys(recorded).length > 0) op.newCredentialMacs = recorded;
    })
    .catch(() => undefined);
  pending.set(op, done);
}

/** Waits for every MAC {@link startRotatedCredentialMacs} started on `ops`. */
export async function settleRotatedCredentialMacs(ops: readonly object[]): Promise<void> {
  await Promise.all(ops.flatMap((op) => pending.get(op) ?? []));
}

export type CredentialMacMatch = 'equal' | 'differs' | 'unknown';

/**
 * Whether `value` is the credential `recorded` was taken of. `unknown` for a missing or malformed
 * MAC, one under another KMS key, or any KMS failure.
 */
export async function matchCredentialMac(
  recorded: unknown,
  value: string,
  target: { logicalId: string; physicalId: string; attribute: string },
  scope: CredentialMacScope
): Promise<CredentialMacMatch> {
  const before = parseNoEchoMac(recorded);
  if (before === undefined) return 'unknown';
  const now = (
    await credentialMacs(scope, target.logicalId, target.physicalId, {
      [target.attribute]: value,
    }).macs()
  )?.get(target.attribute);
  if (now === undefined || now.keyArn !== before.keyArn) return 'unknown';
  return before.mac.length === now.mac.length && timingSafeEqual(before.mac, now.mac)
    ? 'equal'
    : 'differs';
}
