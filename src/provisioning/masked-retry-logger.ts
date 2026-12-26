/** Keep this a leaf module: providers get the masking capability, never the secrets bag. */

import type { RetryLogger } from '../deployment/retry.js';

export type MaskerFn = (text: string) => string;

export function maskerOrIdentity(maskSecrets: MaskerFn | undefined): MaskerFn {
  return maskSecrets ?? ((text: string) => text);
}

export function createMaskedRetryLogger(
  logger: { debug(message: string): void; warn(message: string): void },
  maskSecrets: MaskerFn | undefined
): RetryLogger {
  const mask = maskerOrIdentity(maskSecrets);
  return {
    debug: (message: string) => logger.debug(mask(message)),
    warn: (message: string) => logger.warn(mask(message)),
  };
}

/** Build per call, never cache on the provider: it serves concurrent resources. */
export interface MaskedLogSinks {
  readonly mask: MaskerFn;
  /** Mask the raw value before interpolating: only whole-value matching catches very short secrets. */
  readonly value: (value: unknown) => string;
  readonly debug: (message: string) => void;
  readonly warn: (message: string) => void;
}

export function createMaskedLogSinks(
  logger: { debug(message: string): void; warn(message: string): void },
  maskSecrets: MaskerFn | undefined
): MaskedLogSinks {
  const mask = maskerOrIdentity(maskSecrets);
  return {
    mask,
    value: (value: unknown) => mask(String(value)),
    debug: (message: string) => logger.debug(mask(message)),
    warn: (message: string) => logger.warn(mask(message)),
  };
}

export function isSecretDerivedValue(raw: unknown, mask: MaskerFn): raw is string {
  return (
    typeof raw === 'string' &&
    raw !== '' &&
    (mask(raw) !== raw || raw.includes('{{resolve:') || raw === MASK_WALK_DEPTH_CAP_MARKER)
  );
}

/** Installed by the deployment layer, not imported, so this module stays a leaf. */
let boundSecretContainment: ((raw: string) => boolean) | undefined;

/** `check` answers whether a value embeds a secret the running operation resolved, at any length. */
export function installBoundSecretContainment(check: (raw: string) => boolean): void {
  if (boundSecretContainment !== undefined) {
    throw new Error('bound secret containment is already installed');
  }
  boundSecretContainment = check;
}

/**
 * For choosing derived-name needles only. A resolved desired name hides a secret under
 * BASE_MASKER_SUBSTRING_FLOOR from the base masker: the bound bags answer whether it embeds one.
 */
export function isSecretDerivedName(raw: unknown, base: MaskerFn): raw is string {
  return (
    isSecretDerivedValue(raw, base) ||
    (typeof raw === 'string' && raw !== '' && boundSecretContainment?.(raw) === true)
  );
}

/** Base masker runs before the needles: else a needle can split a longer secret and print the rest. */
export function withDerivedNameMasks(
  logger: { debug(message: string): void; warn(message: string): void },
  sinks: MaskedLogSinks,
  pairs: ReadonlyArray<readonly [raw: unknown, derived: string | undefined]>
): MaskedLogSinks {
  const base = sinks.mask;
  const derivedNames = pairs
    .filter(
      (pair): pair is readonly [string, string] =>
        typeof pair[0] === 'string' &&
        pair[0] !== '' &&
        typeof pair[1] === 'string' &&
        pair[1] !== '' &&
        isSecretDerivedName(pair[0], base)
    )
    .map(([, derived]) => derived);
  if (derivedNames.length === 0) return sinks;
  const mask: MaskerFn = (text: string) => {
    const masked = base(text);
    const needles: string[] = [];
    for (const derived of new Set(derivedNames)) {
      if (derived.length < BASE_MASKER_SUBSTRING_FLOOR) {
        needles.push(derived);
        continue;
      }
      const rendered = base(derived);
      if (rendered === MASK_WALK_DEPTH_CAP_MARKER) continue;
      for (let i = text.indexOf(derived); i !== -1;) {
        const j = i + derived.length;
        if (masked !== base(text.slice(0, i)) + rendered + base(text.slice(j))) {
          return MASK_WALK_DEPTH_CAP_MARKER;
        }
        // `i + 1`, not `j`, so overlapping occurrences are checked too.
        i = text.indexOf(derived, i + 1);
      }
      needles.push(rendered);
    }
    let out = masked;
    for (const needle of needles.sort((a, b) => b.length - a.length)) {
      out = out.split(needle).join(MASK_WALK_DEPTH_CAP_MARKER);
    }
    return out;
  };
  return {
    mask,
    value: (value: unknown) => mask(String(value)),
    debug: (message: string) => logger.debug(mask(message)),
    warn: (message: string) => logger.warn(mask(message)),
  };
}

export const MASK_WALK_MAX_DEPTH = 8;

export const MASK_WALK_DEPTH_CAP_MARKER = '***';

export const BASE_MASKER_SUBSTRING_FLOOR = 4;

/** Mask before JSON.stringify: escaping hides secrets, and short ones only match as whole values. */
export function maskDeep(value: unknown, mask: MaskerFn, depth = 0): unknown {
  if (typeof value === 'string') return mask(value);
  // Substitute at the cap: returning the subtree raw would disclose it.
  if (depth >= MASK_WALK_MAX_DEPTH) return MASK_WALK_DEPTH_CAP_MARKER;
  if (Array.isArray(value)) return value.map((entry) => maskDeep(entry, mask, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        mask(k),
        maskDeep(v, mask, depth + 1),
      ])
    );
  }
  return value;
}
