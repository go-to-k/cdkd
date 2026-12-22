/**
 * A LITE pool reports default ACR levels but rejects any write naming a level, default names
 * included.
 */

export const COGNITO_ACR_LEVEL_KEYS = ['Level1', 'Level2', 'Level3', 'Level4'] as const;

export function isDefaultAcrLevel(level: string, cfg: unknown): boolean {
  const n = /^Level([1-4])$/.exec(level)?.[1];
  if (n === undefined || cfg === null || typeof cfg !== 'object') return false;
  return (cfg as { AcrValue?: unknown }).AcrValue === `urn:cognito:loa:${n}`;
}

export const COGNITO_DEFAULT_ACR_CONFIGURATION: Readonly<
  Record<(typeof COGNITO_ACR_LEVEL_KEYS)[number], { readonly AcrValue: string }>
> = Object.fromEntries(
  COGNITO_ACR_LEVEL_KEYS.map((level) => [level, { AcrValue: `urn:cognito:loa:${level.slice(5)}` }])
) as Record<(typeof COGNITO_ACR_LEVEL_KEYS)[number], { readonly AcrValue: string }>;
