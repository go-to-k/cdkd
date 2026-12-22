import {
  IDENT_MAX_CODE_POINTS,
  STACK_REF_MAX_CODE_POINTS,
  UNRENDERABLE,
  displayIdent,
  displaySafe,
  truncateCodePoints,
} from '../../utils/display-safe.js';
import { isReadableBag } from '../../types/state.js';
import type { StackState } from '../../types/state.js';

/**
 * Display name only: a real entry can carry this text, so never use it to detect an unreadable
 * map.
 */
export const UNREADABLE_RESOURCES_MAP_ROW = '(resources map)';

export const STATE_RESOURCES_MALFORMED = 'STATE_RESOURCES_MALFORMED';

export function hasReadableResources(state: StackState): boolean {
  return isReadableBag(state.resources);
}

/**
 * Absent `outputs` is legitimate (`cdkd scrub` round-trips it; saves drop undefined), unlike
 * `resources`; `null` is not.
 */
export function hasReadableOutputs(state: Pick<StackState, 'outputs'>): boolean {
  return state.outputs === undefined || isReadableBag(state.outputs);
}

export const SHORT_NAME_MAX_CODE_POINTS = 128;

/**
 * For prose only: the result can still hold quotes, `;` and `$`, so a pasteable command must pass
 * the raw value through the shared gate instead.
 */
export function safeIdentifier(value: string, maxCodePoints: number): string {
  const safe = displaySafe(value, { asciiOnly: true });
  if (!safe) return UNRENDERABLE;
  const { text, truncated } = truncateCodePoints(safe, maxCodePoints);
  return truncated ? `${text}...` : text;
}

/** Stack names need the wider cap: nested `Parent~Child~...` names exceed the region's 128. */

/** Enough for read-only commands; one that writes must also require the result to equal the input. */
export function safeStackName(value: string): string {
  return safeIdentifier(value, STACK_REF_MAX_CODE_POINTS);
}

export function safeRegion(value: string): string {
  return safeIdentifier(value, SHORT_NAME_MAX_CODE_POINTS);
}

/**
 * Not safeIdentifier: it trims, so a torn id `Bucket ` would render the same as a healthy sibling
 * `Bucket`.
 */
export function displayLogicalId(value: string): string {
  return displayIdent(value, { maxCodePoints: IDENT_MAX_CODE_POINTS });
}

/**
 * '' is not an identity: normalise at the boundary, or the command carries a placeholder that
 * selects no record.
 */
export function absentIfEmpty(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}
