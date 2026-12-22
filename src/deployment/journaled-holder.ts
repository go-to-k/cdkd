import {
  DEFERRAL_IDENTITY_TIMEOUT_MS,
  SURVIVOR_LIVE_READ_TYPES,
} from './rollback-executor/replaced-survivor.js';
import type { ResourceProvider, SurvivorIdentityRead } from '../types/resource.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { deadlineSleep } from './resource-deadline.js';

export const journaledHolderRead = { attempts: 3, delayMs: 2_000 };

export type HolderJudgement =
  | 'ours'
  | 'gone'
  | UnreadHolder
  | { notOurs: 'owning account' | 'region' | 'creation time' }
  | { incomparable: string };

export type UnreadHolder = 'unreadable' | 'interrupted';

export function isUnreadHolder(judged: HolderJudgement): judged is UnreadHolder {
  return judged === 'unreadable' || judged === 'interrupted';
}

export async function judgeJournaledHolder(input: {
  provider: () => Pick<ResourceProvider, 'replacedSurvivorIdentity'>;
  resourceType: string;
  physicalId: string;
  region: string;
  journaled: string;
  interrupted: () => boolean;
}): Promise<HolderJudgement> {
  if (input.journaled.split('|')[0] !== canonicalizeRegion(input.region)) {
    return { incomparable: "the recorded generation names another region than the stack's" };
  }
  try {
    if (typeof input.provider().replacedSurvivorIdentity !== 'function') {
      return { incomparable: 'cdkd reads no holder for this resource type' };
    }
  } catch {
    return { incomparable: 'cdkd reads no holder for this resource type' };
  }
  let judged: HolderJudgement = 'unreadable';
  for (let attempt = 0; attempt < journaledHolderRead.attempts; attempt++) {
    if (attempt > 0) {
      if (input.interrupted()) return 'interrupted';
      await deadlineSleep(journaledHolderRead.delayMs);
    }
    judged = judge(await readHolder(input), input.journaled, input.resourceType);
    if (judged !== 'unreadable') break;
  }
  return judged;
}

export function unreadHolderCause(judged: UnreadHolder): string {
  return judged === 'interrupted'
    ? 'the run was interrupted before cdkd could read what holds that name now to confirm it is the resource the deploy replaced'
    : 'cdkd could not read what holds that name now to confirm it is the resource the deploy replaced';
}

export function incomparableHolderNote(reason: string): string {
  return (
    `cdkd cannot compare what holds that name now with the generation it recorded (${reason}), ` +
    `so the delete is sent by name, as for an entry recorded without one`
  );
}

export function notOursHolderCause(resourceType: string, attribute: string): string {
  return (
    `the ${resourceType} now under that name is not the one the deploy replaced (its ` +
    `${attribute} differs from what cdkd read when it deferred the delete), so no delete was ` +
    `sent and that resource was left alone`
  );
}

async function readHolder(input: {
  provider: () => Pick<ResourceProvider, 'replacedSurvivorIdentity'>;
  resourceType: string;
  physicalId: string;
  region: string;
}): Promise<SurvivorIdentityRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const provider = input.provider();
    if (typeof provider.replacedSurvivorIdentity !== 'function') return { kind: 'unknown' };
    return await Promise.race([
      provider.replacedSurvivorIdentity(input.physicalId, input.resourceType, {
        expectedRegion: input.region,
      }),
      new Promise<SurvivorIdentityRead>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'unknown' }), DEFERRAL_IDENTITY_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return { kind: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}

function judge(
  read: SurvivorIdentityRead,
  journaled: string,
  resourceType: string
): HolderJudgement {
  switch (read.kind) {
    case 'gone':
      return 'gone';
    case 'foreign':
      return { notOurs: read.seen === 'other-account' ? 'owning account' : 'region' };
    case 'unknown':
      return 'unreadable';
    case 'owned': {
      if (read.identity === undefined) return 'unreadable';
      if (read.identity === journaled) return 'ours';
      // A generation difference proves another resource only in the region where nothing but a
      // re-create moves the generation.
      const stable = journaled.split('|')[0] === SURVIVOR_LIVE_READ_TYPES[resourceType];
      return stable ? { notOurs: 'creation time' } : 'ours';
    }
  }
}
