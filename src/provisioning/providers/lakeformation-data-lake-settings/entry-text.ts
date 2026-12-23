import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { errorNamed } from '../../resource-absence.js';

const PERMISSIONS = ': ';

/** Masks each value apart: a short secret only matches as a whole value. */
export function shownId(id: string, mask: MaskerFn): string {
  const at = id.lastIndexOf(PERMISSIONS);
  if (at < 0) return mask(id);
  const permissions = id.slice(at + PERMISSIONS.length).split(',');
  return mask(`${mask(id.slice(0, at))}${PERMISSIONS}${permissions.map(mask).join(',')}`);
}

export function describeIds(
  entries: ReadonlyArray<readonly [string, readonly string[]]>,
  mask: MaskerFn
): string {
  return entries
    .map(([key, ids]) => `${key}: ${ids.map((id) => shownId(id, mask)).join(', ')}`)
    .join('; ');
}

/** An entry id is the principal alone, or the principal and its permissions. */
export function namesPrincipal(id: string, arn: string): boolean {
  return id === arn || id.startsWith(`${arn}${PERMISSIONS}`);
}

/** The principal in Lake Formation's refusal of settings that name an identity IAM lacks. */
export function refusedPrincipal(error: unknown): string | undefined {
  if (!errorNamed(error, 'InvalidInputException')) return undefined;
  return /Invalid principal, arn: (\S+)/.exec(describeAwsFailure(error).detail)?.[1];
}
