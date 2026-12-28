/**
 * A key counts as sent only if the provider reports writing it; a key never resent is never proven
 * omitted.
 */
import type { ResourceState } from '../../types/state.js';
import type { TagSend } from '../../provisioning/tag-sends.js';

export interface OwnWriteSent {
  readonly sent: readonly string[];
  readonly previousOmitted?: readonly string[] | undefined;
  readonly inPlace?: true;
  readonly tagSends?: readonly TagSend[] | undefined;
  readonly leftOut?: readonly string[] | undefined;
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
    readonly wasReplaced?: boolean;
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
    ...(tagSends !== undefined && { tagSends }),
    leftOut: result.leftOutProperties,
  };
}
