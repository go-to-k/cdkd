/** Whether AWS reports a kept copy gone: two NotFound reads of its recorded route. */
import { withGuardReadRetry } from './guard-read-retry.js';
import { RESOURCE_NOT_FOUND } from '../types/resource/read-state.js';
import type { ProviderRegistry } from '../provisioning/provider-registry.js';

const READ_TIMEOUT_MS = 30_000;
let rereadDelayMs = 2_000;

/** Test hook: the wait before the second read that confirms a NotFound. */
export function setGoneRereadDelayMs(ms: number): void {
  rereadDelayMs = ms;
}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new AbortController();
  try {
    return await Promise.race([
      work(done.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('read timed out')), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    done.abort();
  }
}

/**
 * Whether AWS reports the resource gone on two reads of its recorded route: `false` for any doubt
 * (no route, no reader, an error, a timeout).
 */
export async function resourceGone(
  resource: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    properties?: Record<string, unknown> | undefined;
  },
  scope: { providerRegistry: ProviderRegistry },
  owner: HeldKeyOwner = {}
): Promise<boolean> {
  // Another route's reader can answer NotFound for an id it does not own.
  if (resource.provisionedBy !== 'sdk' && resource.provisionedBy !== 'cc-api') return false;
  try {
    const reader = heldReader(resource, scope, owner);
    if (reader === undefined) return false;
    const read = (): Promise<unknown> => withTimeout(reader);
    const first = await read();
    const seenOwner = (first as { ownerUserId?: unknown } | null | undefined)?.ownerUserId;
    if (typeof seenOwner === 'string' && seenOwner !== '') owner.onOwnerSeen?.(seenOwner);
    const seenName = (first as { UserName?: unknown } | null | undefined)?.UserName;
    if (typeof seenName === 'string' && seenName !== '') owner.onUserNameSeen?.(seenName);
    if (first !== RESOURCE_NOT_FOUND) return false;
    await new Promise((resolve) => setTimeout(resolve, rereadDelayMs));
    return (await read()) === RESOURCE_NOT_FOUND;
  } catch {
    return false;
  }
}

/**
 * An access key is read by its owner's identity, whatever route created it: its id is
 * account-unique.
 */
function heldReader(
  resource: Parameters<typeof resourceGone>[0],
  scope: { providerRegistry: ProviderRegistry },
  owner: HeldKeyOwner
): ((signal: AbortSignal) => Promise<unknown>) | undefined {
  const guarded = { silent: true } as const;
  if (resource.resourceType === 'AWS::IAM::AccessKey') {
    const { provider } = scope.providerRegistry.getProviderFor({
      resourceType: resource.resourceType,
      provisionedBy: 'sdk',
    });
    const readHeldKey = (provider as { readHeldKey?: HeldKeyRead }).readHeldKey?.bind(provider);
    if (readHeldKey === undefined) return undefined;
    const known = owner.ownerUserId !== undefined ? { ownerUserId: owner.ownerUserId } : {};
    return (signal) =>
      withGuardReadRetry(
        () => readHeldKey(resource.physicalId, resource.properties, known),
        resource.logicalId,
        { ...guarded, signal }
      );
  }
  const { provider } = scope.providerRegistry.getProviderFor({
    resourceType: resource.resourceType,
    provisionedBy: resource.provisionedBy,
  });
  const readCurrentState = provider.readCurrentState?.bind(provider);
  if (readCurrentState === undefined) return undefined;
  return (signal) =>
    withGuardReadRetry(
      () =>
        readCurrentState(
          resource.physicalId,
          resource.logicalId,
          resource.resourceType,
          resource.properties ?? {}
        ),
      resource.logicalId,
      { ...guarded, signal }
    );
}

type HeldKeyRead = (
  accessKeyId: string,
  properties: Record<string, unknown> | undefined,
  owner: { ownerUserId?: string }
) => Promise<unknown>;

/** A held key's owner evidence, and where a read that sees the key reports its user's UserId. */
export interface HeldKeyOwner {
  ownerUserId?: string | undefined;
  onOwnerSeen?: (userId: string) => void;
  /** The user a read found the key on, which a rename can make differ from the recorded name. */
  onUserNameSeen?: (userName: string) => void;
}
