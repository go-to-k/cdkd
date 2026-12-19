/**
 * What a DEFAULT Cognito user pool `AcrConfiguration` level is, shared by the
 * SDK provider (`customAcrLevels`, `providers/cognito/shared.ts`) and the
 * Cloud Control update path (`cc-read-back-default-paths.ts`), so both routes
 * draw the line between an AWS default and a user's level name in one place.
 *
 * AWS reports every level, the defaults (`urn:cognito:loa:<n>` for
 * `Level<n>`) merged in, on every pool, a `LITE` one included, while a
 * `LITE` pool refuses any write naming a level, the default names included
 * ("Step-Up Authentication"; measured PR #8109, go-to-k/cdkd#8645).
 */

/** The level keys a pool reports, each with its default value. */
export const COGNITO_ACR_LEVEL_KEYS = ['Level1', 'Level2', 'Level3', 'Level4'] as const;

/** Whether `cfg` is the AWS default of the level named `level`. */
export function isDefaultAcrLevel(level: string, cfg: unknown): boolean {
  const n = /^Level([1-4])$/.exec(level)?.[1];
  if (n === undefined || cfg === null || typeof cfg !== 'object') return false;
  return (cfg as { AcrValue?: unknown }).AcrValue === `urn:cognito:loa:${n}`;
}

/**
 * The `AcrConfiguration` every pool reads back when no level was named: each
 * level at its default (measured on the Cloud Control read model of a `LITE`
 * and an `ESSENTIALS` pool, go-to-k/cdkd#8645).
 */
export const COGNITO_DEFAULT_ACR_CONFIGURATION: Readonly<
  Record<(typeof COGNITO_ACR_LEVEL_KEYS)[number], { readonly AcrValue: string }>
> = Object.fromEntries(
  COGNITO_ACR_LEVEL_KEYS.map((level) => [level, { AcrValue: `urn:cognito:loa:${level.slice(5)}` }])
) as Record<(typeof COGNITO_ACR_LEVEL_KEYS)[number], { readonly AcrValue: string }>;
