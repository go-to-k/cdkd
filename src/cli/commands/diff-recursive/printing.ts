import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import type { PropertyChange, ResourceChange } from '../../../types/state.js';
import type { OutputChange } from '../../../analyzer/outputs-diff.js';
import { secretSafeKeyDisplay } from '../../../deployment/outputs-export-alias.js';
import {
  PREVIOUS_NOECHO_VALUE,
  SECRET_MASK,
  createUnionSecretMasker,
  dynamicReferenceTokens,
  hasMaskableValues,
  isSingleDynamicReferenceToken,
  logOnlyValueCount,
  printingCorpusOf,
  recordLogOnlyValue,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { isSecretBearingReferenceString } from '../../../deployment/no-change-outputs-merge.js';
import { isMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { mayHoldMask } from '../../../deployment/secret-redaction/user-asterisks.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import { credentialAttributeLeavesOfState } from '../../../provisioning/secret-physical-id.js';
import type { SecretTokensByParameter } from './types.js';

export function credentialAttributeNeedles(state: unknown): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  for (const leaf of credentialAttributeLeavesOfState(state)) recordLogOnlyValue(bag, leaf);
  return bag;
}

/**
 * Merged by spelling, not by parameter, as deploy does: a named token stays whole in any
 * `Fn::Split`.
 */
export function standInTokensOf(
  byParameter: SecretTokensByParameter | undefined
): ReadonlySet<string> | undefined {
  if (byParameter === undefined) return undefined;
  const all = new Set<string>();
  for (const tokens of byParameter.values()) for (const token of tokens) all.add(token);
  return all.size > 0 ? all : undefined;
}

/**
 * Keep the map empty (log-only needles): resolver decisions read it. Whole `{{resolve:}}` tokens
 * stay printable.
 */
export function diffPrintingSecrets(
  bags: ReadonlyArray<RecordedSecretValues | undefined>
): RecordedSecretValues {
  const all: RecordedSecretValues = new Map();
  for (const bag of bags) {
    if (bag === undefined) continue;
    for (const needle of printingCorpusOf(bag).keys()) {
      if (!isSingleDynamicReferenceToken(needle)) recordLogOnlyValue(all, needle);
    }
  }
  return all;
}

/**
 * The needles hold the encoded form of what the new template encodes, never of a recorded value
 * whose template has since changed.
 */
function maskEncoded(text: string, mask: MaskerFn): string {
  return text.replace(/[A-Za-z0-9+/]{8,}={0,2}/g, (run) => {
    const decoded = Buffer.from(run, 'base64').toString('utf8');
    return mask(decoded) === decoded ? run : SECRET_MASK;
  });
}

/**
 * The cached corpus is rebuilt only when a bag grows; this relies on bags never changing
 * otherwise.
 */
export function createDiffPrintingMasker(
  bags: ReadonlyArray<RecordedSecretValues | undefined>,
  maskOnly: ReadonlyArray<RecordedSecretValues>
): {
  mask: MaskerFn;
  corpus: () => RecordedSecretValues;
  maskCorpus: () => RecordedSecretValues;
} {
  const present = bags.filter((bag): bag is RecordedSecretValues => bag !== undefined);
  let stamp: string | undefined;
  let corpus: RecordedSecretValues = new Map();
  let maskCorpus: RecordedSecretValues = new Map();
  let masker: MaskerFn = (text) => text;
  const refresh = (): void => {
    const now = [...present, ...maskOnly]
      .map((bag) => `${bag.size}:${logOnlyValueCount(bag)}`)
      .join(',');
    if (now === stamp) return;
    corpus = diffPrintingSecrets(present);
    maskCorpus = diffPrintingSecrets([...present, ...maskOnly]);
    const plain = createUnionSecretMasker([maskCorpus]);
    masker = hasMaskableValues(maskCorpus) ? (text) => maskEncoded(plain(text), plain) : plain;
    stamp = now;
  };
  return {
    mask: (text) => {
      refresh();
      return masker(text);
    },
    corpus: () => {
      refresh();
      return corpus;
    },
    maskCorpus: () => {
      refresh();
      return maskCorpus;
    },
  };
}

const DIFF_VALUE_MASK_MAX_DEPTH = 32;

function subtreeCarriesNeedle(value: unknown, mask: MaskerFn): boolean {
  const pending: unknown[] = [value];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (next !== null && typeof next === 'object') {
      if (visited.has(next)) continue;
      visited.add(next);
    }
    if (typeof next === 'string') {
      if (mask(next) !== next) return true;
    } else if (typeof next === 'number' || typeof next === 'boolean') {
      if (mask(String(next)) !== String(next)) return true;
    } else if (Array.isArray(next)) {
      pending.push(...next);
    } else if (next !== null && typeof next === 'object') {
      for (const [key, leaf] of Object.entries(next as Record<string, unknown>)) {
        pending.push(key, leaf);
      }
    }
  }
  return false;
}

/**
 * Never mutate `value`: the old side is the state record's own object. Unchanged input is returned
 * as is.
 */
export function maskDiffValue(value: unknown, mask: MaskerFn, depth = 0): unknown {
  if (typeof value === 'string') return mask(value);
  if (typeof value === 'number' || typeof value === 'boolean') {
    const text = String(value);
    return mask(text) === text ? value : SECRET_MASK;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= DIFF_VALUE_MASK_MAX_DEPTH) {
    return subtreeCarriesNeedle(value, mask) ? SECRET_MASK : value;
  }
  if (Array.isArray(value)) {
    const masked = value.map((element: unknown) => maskDiffValue(element, mask, depth + 1));
    return masked.every((element, index) => element === value[index]) ? value : masked;
  }
  let changed = false;
  const masked = nullPrototypeRecord<unknown>();
  for (const [key, leaf] of Object.entries(value as Record<string, unknown>)) {
    const shownKey = mask(key);
    const shownLeaf = maskDiffValue(leaf, mask, depth + 1);
    if (shownKey !== key || shownLeaf !== leaf) changed = true;
    // Two keys masking to one spelling would drop a row, so withhold the whole object.
    if (Object.prototype.hasOwnProperty.call(masked, shownKey)) return SECRET_MASK;
    masked[shownKey] = shownLeaf;
  }
  return changed ? masked : value;
}

/**
 * State keeps NoEcho plaintext and only the current value is a needle, so a rotated old value is
 * withheld whole.
 */
function maskedOldSide(oldValue: unknown, newCarriesNeedle: boolean, mask: MaskerFn): unknown {
  if (newCarriesNeedle && oldValue !== undefined) return SECRET_MASK;
  return maskDiffValue(oldValue, mask);
}

const NO_TOKENS: ReadonlySet<string> = new Set();

/** `secretTokens`: the plain `ssm` tokens this diff found to name a `SecureString`. */
export function holdsSecret(
  value: unknown,
  secretTokens: ReadonlySet<string> = NO_TOKENS
): boolean {
  if (typeof value === 'string') {
    return (
      isMaskLeaf(value) ||
      mayHoldMask(value) ||
      isSecretBearingReferenceString(value) ||
      dynamicReferenceTokens(value).some((token) => secretTokens.has(token))
    );
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value).some((item) => holdsSecret(item, secretTokens))
  );
}

function isPlainMap(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'))
  );
}

/**
 * A record an older cdkd wrote can hold the secret itself where the template names it, and a value
 * since rotated is no needle. A side that holds the reference or a mask is already safe to show.
 */
function withoutOldSecretText(
  oldValue: unknown,
  newValue: unknown,
  secretTokens: ReadonlySet<string>
): unknown {
  if (
    oldValue === undefined ||
    oldValue === PREVIOUS_NOECHO_VALUE ||
    !holdsSecret(newValue, secretTokens)
  ) {
    return oldValue;
  }
  if (isPlainMap(oldValue) && isPlainMap(newValue)) {
    return Object.fromEntries(
      Object.entries(oldValue).map(([key, item]) => [
        key,
        withoutOldSecretText(
          item,
          Object.hasOwn(newValue, key) ? newValue[key] : undefined,
          secretTokens
        ),
      ])
    );
  }
  if (
    Array.isArray(oldValue) &&
    Array.isArray(newValue) &&
    oldValue.length === (newValue as unknown[]).length
  ) {
    return oldValue.map((item, index) => withoutOldSecretText(item, newValue[index], secretTokens));
  }
  return holdsSecret(oldValue, secretTokens) ? oldValue : SECRET_MASK;
}

export function maskResourceChangeForDisplay(
  change: ResourceChange,
  mask: MaskerFn,
  secretTokens: ReadonlySet<string> = NO_TOKENS,
  readsSecret?: (unresolved: unknown) => boolean
): ResourceChange {
  if (!change.propertyChanges || change.propertyChanges.length === 0) return change;
  let changed = false;
  const propertyChanges = change.propertyChanges.map((propertyChange): PropertyChange => {
    const newValue = maskDiffValue(propertyChange.newValue, mask);
    const hasTemplate = Object.prototype.hasOwnProperty.call(propertyChange, 'newValueTemplate');
    const newValueTemplate = hasTemplate
      ? maskDiffValue(propertyChange.newValueTemplate, mask)
      : undefined;
    const oldValue = maskedOldSide(
      // The template may name the reference only through a parameter or a mapping.
      [propertyChange.newValueTemplate, propertyChange.newValue].reduce(
        (old, side) => withoutOldSecretText(old, side, secretTokens),
        propertyChange.oldValue
      ),
      newValue !== propertyChange.newValue ||
        readsSecret?.(propertyChange.newValue) === true ||
        readsSecret?.(propertyChange.newValueTemplate) === true ||
        (hasTemplate && newValueTemplate !== propertyChange.newValueTemplate),
      mask
    );
    if (
      newValue === propertyChange.newValue &&
      oldValue === propertyChange.oldValue &&
      newValueTemplate === propertyChange.newValueTemplate
    ) {
      return propertyChange;
    }
    changed = true;
    return {
      ...propertyChange,
      oldValue,
      newValue,
      ...(hasTemplate && { newValueTemplate }),
    };
  });
  return changed ? { ...change, propertyChanges } : change;
}

export function maskOutputChangeForDisplay(
  change: OutputChange,
  mask: MaskerFn,
  nameCorpus: RecordedSecretValues,
  secretTokens: ReadonlySet<string> = NO_TOKENS
): OutputChange {
  const shown: OutputChange = { ...change };
  let changed = false;
  let newCarriesNeedle = false;
  if (Object.prototype.hasOwnProperty.call(change, 'newValue')) {
    shown.newValue = maskDiffValue(change.newValue, mask);
    newCarriesNeedle = shown.newValue !== change.newValue;
    changed ||= newCarriesNeedle;
  }
  if (Object.prototype.hasOwnProperty.call(change, 'oldValue')) {
    shown.oldValue = maskedOldSide(
      withoutOldSecretText(change.oldValue, change.newValue, secretTokens),
      newCarriesNeedle,
      mask
    );
    changed ||= shown.oldValue !== change.oldValue;
  }
  if (change.nameDisplay === undefined) {
    const display = secretSafeKeyDisplay(change.name, nameCorpus);
    if (display.kind !== 'safe') {
      shown.nameDisplay = display;
      changed = true;
    }
  } else if (
    change.nameDisplay.kind === 'masked' &&
    secretSafeKeyDisplay(change.name, nameCorpus).kind !== 'safe'
  ) {
    // Decide on the raw key: the masked text is normalised, so re-masking it tests a different
    // string.
    shown.nameDisplay = { kind: 'withheld' };
    changed = true;
  }
  return changed ? shown : change;
}
