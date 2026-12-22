/**
 * A KMS keyed MAC of a rotated create-only credential, journaled on its op so a rollback can tell
 * whether a failed reader holds the new copy's value. Only the MAC leaves this module.
 */
import { timingSafeEqual } from 'node:crypto';
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import type { ResourceState } from '../types/state.js';
import { plaintextCreateOnlyCredentialsIn } from './secret-redaction/create-only-credential-copies.js';
import {
  formatNoEchoMac,
  NoEchoValueMacs,
  parseNoEchoMac,
  type NoEchoMacClient,
} from './noecho-value-macs.js';

const CREDENTIAL_MAC_DOMAIN = 'cdkd-credential-mac/v1';
const HMAC_SHA_256_BYTES = 32;

export interface CredentialMacScope {
  stackName: string;
  region: string;
  logger: { debug(message: string): void; info(message: string): void };
  client?: () => NoEchoMacClient;
}

/** The stack and region a MAC was taken under, journaled so the rollback re-binds exactly. */
export interface CredentialMacBinding {
  stackName: string;
  region: string;
}

type MacOp = {
  logicalId: string;
  newCredentialMacs?: Record<string, string> | undefined;
  newCredentialMacBinding?: CredentialMacBinding | undefined;
};

function credentialMacs(
  binding: CredentialMacBinding,
  scope: Pick<CredentialMacScope, 'logger' | 'client'>,
  logicalId: string,
  physicalId: string,
  values: Record<string, unknown>
): NoEchoValueMacs {
  return new NoEchoValueMacs({
    region: binding.region,
    binding: () => JSON.stringify([binding.stackName, binding.region, logicalId, physicalId]),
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
 * a failed MAC records nothing, which the rollback reads as unconfirmed.
 */
export function startRotatedCredentialMacs(
  op: MacOp,
  record: ResourceState | undefined,
  scope: CredentialMacScope
): void {
  const attributes = record?.attributes;
  if (record === undefined || attributes === undefined || typeof record.physicalId !== 'string') {
    return;
  }
  const clear = plaintextCreateOnlyCredentialsIn(record);
  const values: Record<string, unknown> = {};
  for (const name of createOnlyCredentialAttributesOf(record.resourceType)) {
    const value = Object.hasOwn(attributes, name) ? attributes[name] : undefined;
    if (typeof value === 'string' && clear.has(value)) values[name] = value;
  }
  if (Object.keys(values).length === 0) return;
  const binding: CredentialMacBinding = { stackName: scope.stackName, region: scope.region };
  const done = credentialMacs(binding, scope, op.logicalId, record.physicalId, values)
    .macs({ createKey: true })
    .then((macs) => {
      if (macs === undefined) return;
      const recorded: Record<string, string> = {};
      for (const [name, mac] of macs) recorded[name] = formatNoEchoMac(mac);
      if (Object.keys(recorded).length === 0) return;
      op.newCredentialMacs = recorded;
      op.newCredentialMacBinding = binding;
    })
    .catch(() => undefined);
  pending.set(op, done);
}

/** Waits for every MAC {@link startRotatedCredentialMacs} started on `ops`. */
export async function settleRotatedCredentialMacs(ops: readonly object[]): Promise<void> {
  await Promise.all(ops.flatMap((op) => pending.get(op) ?? []));
}

export type CredentialMacMatch = 'equal' | 'differs' | 'unknown';

function journaledBinding(value: unknown): CredentialMacBinding | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const { stackName, region } = value as Record<string, unknown>;
  return typeof stackName === 'string' && typeof region === 'string'
    ? { stackName, region }
    : undefined;
}

/**
 * Whether `value` is the credential the op's journaled MAC was taken of. `unknown` for a missing
 * or malformed MAC or binding, one under another KMS key, or any KMS failure.
 */
export async function matchCredentialMac(
  op: {
    logicalId: string;
    physicalId: string;
    newCredentialMacs?: unknown;
    newCredentialMacBinding?: unknown;
  },
  attribute: string,
  value: string,
  scope: Pick<CredentialMacScope, 'logger' | 'client'>
): Promise<CredentialMacMatch> {
  const macs = op.newCredentialMacs;
  const recorded =
    macs !== null && typeof macs === 'object' && Object.hasOwn(macs, attribute)
      ? (macs as Record<string, unknown>)[attribute]
      : undefined;
  const before = parseNoEchoMac(recorded);
  const binding = journaledBinding(op.newCredentialMacBinding);
  if (before === undefined || binding === undefined || before.mac.length !== HMAC_SHA_256_BYTES) {
    return 'unknown';
  }
  const now = (
    await credentialMacs(binding, scope, op.logicalId, op.physicalId, { [attribute]: value }).macs()
  )?.get(attribute);
  if (now === undefined || now.keyArn !== before.keyArn || now.mac.length !== HMAC_SHA_256_BYTES) {
    return 'unknown';
  }
  return timingSafeEqual(before.mac, now.mac) ? 'equal' : 'differs';
}
