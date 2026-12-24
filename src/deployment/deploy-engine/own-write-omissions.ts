/**
 * A key counts as sent only if the provider reports writing it; a key never resent is never proven
 * omitted.
 */
import type { ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';

export interface OwnWriteSent {
  readonly sent: readonly string[];
  readonly previousOmitted?: readonly string[] | undefined;
  readonly inPlace?: true;
  readonly resetUndeclared?: readonly (readonly string[])[] | undefined;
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
  result: Pick<ResourceUpdateResult, 'sentTopLevelKeys' | 'resetUndeclared'> & {
    readonly wasReplaced?: boolean;
  },
  record?: Pick<ResourceState, 'ccReadModelOmittedKeys'>
): OwnWriteSent | undefined {
  const fresh = record === undefined || result.wasReplaced === true;
  if (fresh) {
    return result.sentTopLevelKeys === undefined ? undefined : { sent: result.sentTopLevelKeys };
  }
  return {
    sent: result.sentTopLevelKeys ?? [],
    previousOmitted: record.ccReadModelOmittedKeys,
    inPlace: true,
    ...(result.resetUndeclared && { resetUndeclared: result.resetUndeclared }),
  };
}
