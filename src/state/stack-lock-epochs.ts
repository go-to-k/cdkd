import { injectiveKey } from './record-keys.js';

/**
 * Per stack directory of a state bucket, how many times this process acquired its lock. A
 * remembered body verdict counts only within the epoch it was recorded in, so a read made before
 * the lock is never trusted after it.
 */
const epochs = new Map<string, number>();

const dirOf = (key: string): string => key.slice(0, key.lastIndexOf('/') + 1);

export function noteStackLockAcquired(bucket: string, lockKey: string): void {
  const k = injectiveKey(bucket, dirOf(lockKey));
  epochs.set(k, (epochs.get(k) ?? 0) + 1);
}

export function stackLockEpoch(bucket: string, fileKey: string): number {
  return epochs.get(injectiveKey(bucket, dirOf(fileKey))) ?? 0;
}
