/**
 * A key counts as sent only if the provider reports writing it; a key never resent is never proven
 * omitted.
 */
import type { ResourceState } from '../../types/state.js';
import type { TagSend } from '../../provisioning/tag-sends.js';
import type { FailedPosition, KeptMember } from '../kept-members.js';
import { type FsxRouteAttempts, routeIds } from '../../provisioning/fsx-route-tables.js';
import type { ResentUpdate } from '../resent-updates.js';

export interface OwnWriteSent {
  readonly sent: readonly string[];
  readonly previousOmitted?: readonly string[] | undefined;
  readonly inPlace?: true;
  readonly tagSends?: readonly TagSend[] | undefined;
  readonly leftOut?: readonly string[] | undefined;
  readonly keptMembers?: readonly KeptMember[] | undefined;
  readonly failed?: readonly FailedPosition[] | undefined;
  readonly fsxRouteAttempts?: FsxRouteAttempts | undefined;
}

export function fsxRouteAttempts(
  desired: Record<string, unknown>,
  resent: ResentUpdate | undefined
): OwnWriteSent['fsxRouteAttempts'] {
  for (const key of ['OntapConfiguration', 'OpenZFSConfiguration']) {
    if (!desired[key]) continue;
    if (!resent?.keys.has(key)) return { key, lists: [] };
    const lists = resent.attempts
      .map((attempt) => routeIds(attempt[key]))
      .filter((ids) => ids !== undefined);
    return { key, lists };
  }
  return undefined;
}

export function readModelOmittedKeys(
  own: OwnWriteSent,
  observed: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): string[] {
  const keys = new Set([...own.sent, ...(own.previousOmitted ?? [])]);
  return [...keys]
    .filter((key) => !Object.hasOwn(observed, key) && Object.hasOwn(properties ?? {}, key))
    .sort();
}

export function ownWriteSentOf(
  result: {
    readonly sentTopLevelKeys?: readonly string[];
    readonly leftOutProperties?: readonly string[];
    readonly keptMembers?: readonly KeptMember[] | undefined;
    readonly failed?: readonly FailedPosition[] | undefined;
    readonly wasReplaced?: boolean;
  },
  record?: Pick<ResourceState, 'ccReadModelOmittedKeys'>,
  tagSends?: readonly TagSend[],
  routesSent?: FsxRouteAttempts
): OwnWriteSent | undefined {
  const fresh = record === undefined || result.wasReplaced === true;
  if (fresh) {
    return result.sentTopLevelKeys === undefined ? undefined : { sent: result.sentTopLevelKeys };
  }
  return {
    sent: result.sentTopLevelKeys ?? [],
    previousOmitted: record.ccReadModelOmittedKeys,
    inPlace: true,
    ...(routesSent && { fsxRouteAttempts: routesSent }),
    ...(tagSends !== undefined && { tagSends }),
    leftOut: result.leftOutProperties,
    ...(result.keptMembers !== undefined && { keptMembers: result.keptMembers }),
    failed: result.failed,
  };
}
