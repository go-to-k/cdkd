import { throwIfDeadlineExpired } from '../deployment/resource-deadline.js';
import type { Logger } from '../types/config.js';
import { safeMsg } from '../utils/display-safe.js';
import type { ProtectionFlipRecord } from './providers/deletion-protection-compensation.js';
import { deniedIdentityReadRefusal } from './identity-read-denied.js';
import { isSameIdentityValue } from '../deployment/recorded-identity-attributes.js';
import { assertRecordedIdentity, recordedIdentityId } from './recorded-identity.js';
import type { DeleteContext } from './region-check.js';

/**
 * Compare the recorded id with the live resource's before a delete's first write. `read` throws
 * the service's own not-found for a resource that is gone; the caller's handling of it stands.
 */
export async function confirmRecordedIdentity<T>(target: {
  label: string;
  permission: string;
  resourceType: string;
  logicalId: string;
  physicalId: string;
  context: DeleteContext | undefined;
  replacedBy?: string | undefined;
  read: () => Promise<T>;
  identityOf: (live: T) => string | undefined;
}): Promise<T | undefined> {
  if (recordedIdentityId(target.resourceType, target.context) === undefined) return undefined;
  const read = async (): Promise<T> => {
    try {
      return await target.read();
    } catch (error) {
      throw deniedIdentityReadRefusal(error, target) ?? error;
    }
  };
  let latest = await read();
  await assertRecordedIdentity({
    ...target,
    liveId: target.identityOf(latest),
    reread: async () => {
      latest = await read();
      return target.identityOf(latest);
    },
  });
  throwIfDeadlineExpired();
  return latest;
}

/** For a read after the comparison above: the name may have passed to another resource since. */
export function isRecordedIdentity(
  resourceType: string,
  context: DeleteContext | undefined,
  liveId: string | undefined
): boolean {
  const recorded = recordedIdentityId(resourceType, context);
  return (
    recorded === undefined || (liveId !== undefined && isSameIdentityValue(recorded.value, liveId))
  );
}

/** Protection is turned back on by name, and the resource under it is not proven ours. */
export function keepFlippedProtectionOff(
  flip: ProtectionFlipRecord,
  logger: Pick<Logger, 'warn'>,
  label: string,
  logicalId: string
): void {
  if (!flip.flippedOffByThisRun || flip.deleteAccepted) return;
  flip.flippedOffByThisRun = false;
  logger.warn(
    safeMsg`${label} ${logicalId}: this delete turned its deletion protection off, ` +
      safeMsg`and cdkd did not turn it back on because it cannot confirm the ${label} now under the ` +
      `name is the one it recorded; check the deletion protection of the one you keep.`
  );
}

/** The detach is irreversible, so a refusal after it must say that it happened. */
export function detachedBeforeRefusal(label: string, logicalId: string): string {
  return safeMsg`${label} ${logicalId}: this delete already detached it from its global cluster before cdkd refused to go on; the cluster it recorded stays a standalone cluster.`;
}

/** The wait before a re-send leaves time for another resource to take the name. */
export function confirmBeforeResend(
  confirm: () => Promise<unknown>,
  send: () => Promise<unknown>
): () => Promise<unknown> {
  let sent = false;
  return async () => {
    if (sent) await confirm();
    throwIfDeadlineExpired();
    sent = true;
    return send();
  };
}

export interface GlobalClusterDetachOptions {
  beforeDelete: boolean;
  removeProtection: boolean;
  /** Runs before every detach request; a throw stops it. */
  confirm?: (() => Promise<unknown>) | undefined;
}
