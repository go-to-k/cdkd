/**
 * A key counts as sent only if the provider reports writing it; a key never resent is never proven
 * omitted.
 */
import type { ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { TagSend } from '../../provisioning/tag-sends.js';
import type { FailedPosition, KeptMember } from '../kept-members.js';

export interface OwnWriteSent {
  readonly sent: readonly string[];
  readonly fsxRouteScope?: NonNullable<ResourceUpdateResult['fsxRouteScope']>;
  readonly fsxRouteAttempts?: readonly string[][];
  readonly previousOmitted?: readonly string[] | undefined;
  readonly inPlace?: true;
  readonly tagSends?: readonly TagSend[] | undefined;
  readonly leftOut?: readonly string[] | undefined;
  readonly keptMembers?: readonly KeptMember[] | undefined;
  readonly failed?: readonly FailedPosition[] | undefined;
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
    readonly fsxRouteScope?: NonNullable<ResourceUpdateResult['fsxRouteScope']>;
    readonly fsxRouteAttempts?: readonly string[][];
  },
  record?: Pick<ResourceState, 'ccReadModelOmittedKeys'>,
  tagSends?: readonly TagSend[]
): OwnWriteSent | undefined {
  const fresh = record === undefined || result.wasReplaced === true;
  if (fresh) {
    return result.sentTopLevelKeys === undefined ? undefined : { sent: result.sentTopLevelKeys };
  }
  return {
    sent: result.sentTopLevelKeys ?? [],
    previousOmitted: record.ccReadModelOmittedKeys,
    inPlace: true,
    ...(result.fsxRouteScope && { fsxRouteScope: result.fsxRouteScope }),
    ...(result.fsxRouteAttempts && { fsxRouteAttempts: result.fsxRouteAttempts }),
    ...(tagSends !== undefined && { tagSends }),
    leftOut: result.leftOutProperties,
    ...(result.keptMembers !== undefined && { keptMembers: result.keptMembers }),
    failed: result.failed,
  };
}
