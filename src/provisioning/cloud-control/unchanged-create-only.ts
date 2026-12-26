import { namesSameCreateTimeValue } from '../../analyzer/replacement-rules/declared-defaults.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { unchangedBehindSecretReference } from '../secret-reference-immutable.js';

/**
 * Copies the desired side onto `previous` for each create-only key naming the value AWS already
 * holds: Cloud Control refuses a whole patch that touches one.
 */
export async function adoptUnchangedCreateOnly(
  resourceType: string,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  maskSecrets: MaskerFn | undefined
): Promise<void> {
  for (const key of Object.keys({ ...previous, ...desired })) {
    if (previous[key] === desired[key]) continue;
    if (namesSameCreateTimeValue(resourceType, key, previous[key], desired[key])) {
      if (desired[key] === undefined) delete previous[key];
      else previous[key] = desired[key];
      continue;
    }
    if (!Object.hasOwn(previous, key) || !Object.hasOwn(desired, key)) continue;
    // State keeps `{{resolve:}}` refs, `desired` the values.
    const evidence = { resourceType, key, desired: desired[key], previous: previous[key] };
    if (await unchangedBehindSecretReference({ ...evidence, maskSecrets })) {
      previous[key] = desired[key];
    }
  }
}
