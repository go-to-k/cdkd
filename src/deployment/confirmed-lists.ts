import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource/contexts.js';
import { containsMask } from './secret-redaction/noecho-leaves.js';
import { mentionsMaskedIdSegment } from './secret-redaction/recorded-secrecy.js';

type Bag = Readonly<Record<string, unknown>>;

/** The unsettled names left to check once an update confirmed some of its lists itself. */
export function namesToConfirm(
  names: ReadonlySet<string> | undefined,
  result: { readonly confirmedLists?: readonly string[] } | undefined
): ReadonlySet<string> {
  const confirmed = result?.confirmedLists ?? [];
  return new Set([...(names ?? [])].filter((name) => !confirmed.includes(name)));
}

/**
 * For a replay: the unsettled names whose value both sides share. Pass the resolved bags: the current
 * record can still hold in memory what the restored one spells as a reference. Two masks can hide two
 * values.
 */
export function unmovedInReplay(
  names: ReadonlySet<string> | undefined,
  from: Bag | undefined,
  to: Bag | undefined
): Pick<UpdateContext, 'unmovedUnsettledProperties'> {
  const unmoved = [...(names ?? [])].filter((name) => {
    const value = to?.[name];
    return (
      value !== undefined &&
      isDeepStrictEqual(from?.[name], value) &&
      !containsMask(value) &&
      !mentionsMaskedIdSegment(value)
    );
  });
  return unmoved.length === 0 ? {} : { unmovedUnsettledProperties: new Set(unmoved) };
}
