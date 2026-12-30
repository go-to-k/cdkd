import {
  secretSafeKeyDisplay,
  type SecretSafeKeyDisplay,
} from '../../deployment/outputs-export-alias.js';
import type { RecordedSecretValues } from '../../deployment/secret-redaction.js';
import { isReadableBag } from '../../state/malformed-resources-bag.js';
import { isSecretBearingReferenceString as isSecretDynamicReference } from '../../deployment/no-change-outputs-merge.js';
import { keepsSecretReferenceToken } from '../../deployment/intrinsic-resolver/context.js';
import type { OutputChange } from './types.js';
import {
  addStringLeaves,
  containsSecretReferenceText,
  holdsPlainSsmToken,
  isWholeSecretReferenceToken,
  secretSpanInStoredKey,
  storedSecretTokenIsExpression,
  valuesEqual,
} from './values.js';

/**
 * Records from older binaries may hold secret plaintext, and diff output lands in CI logs:
 * withhold such values.
 */
export function computeOutputsDiff(
  current: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
  exportNames: ReadonlySet<string>,
  secretSourceKeys: ReadonlySet<string> = new Set(),
  unaccountableScan: {
    declaredKeys?: ReadonlySet<string>;
    templateHasSecretReference?: boolean;
    forceLegacyRecord?: boolean;
    secretBearingExportNames?: readonly string[];
    refusedNoEchoExportNames?: readonly string[];
    exportNameReadsNoEcho?: boolean;
    storedExportNames?: readonly string[] | undefined;
    /** Keys whose value the plan moves, so a value equal to the stored one is no proof. */
    movedKeys?: ReadonlySet<string>;
    /**
     * Keys whose stored value is never shown: with no desired value to compare it with, no mask can
     * tell whether it holds a secret.
     */
    unprovenKeys?: ReadonlySet<string>;
  } = {}
): OutputChange[] {
  const changes: OutputChange[] = [];
  const movedKeys = unaccountableScan.movedKeys ?? new Set<string>();
  const currentBag: Record<string, unknown> =
    current !== undefined && isReadableBag(current) ? current : {};

  const provesLegacy = ([name, oldValue]: [string, unknown]): boolean => {
    // The veto must be harder to earn than suspicion: match the secret token per leaf, never a
    // substring beside possible plaintext.
    if (typeof oldValue === 'string' && storedSecretTokenIsExpression(oldValue, desired[name])) {
      return false;
    }
    return containsSecretReferenceText(desired[name]) || secretSourceKeys.has(name);
  };
  const legacyRecord =
    unaccountableScan.forceLegacyRecord === true || Object.entries(currentBag).some(provesLegacy);

  // Only a plain `ssm` token exonerates: a `secretsmanager` one can sit beside an older
  // SecureString plaintext.
  const recordProvesPost1901 = Object.entries(currentBag).some(
    ([name, value]) =>
      typeof value === 'string' &&
      holdsPlainSsmToken(value) &&
      storedSecretTokenIsExpression(value, desired[name])
  );
  const declaredKeys = unaccountableScan.declaredKeys ?? new Set<string>();
  // Per key and ungated: a secret token beside other text may surround plaintext even in an
  // exonerated record.
  const leafCarriesSecret = (leaf: string): boolean =>
    (isSecretDynamicReference(leaf) || keepsSecretReferenceToken(leaf)) &&
    !isWholeSecretReferenceToken(leaf);
  const anyLeafCarriesSecret = (value: unknown): boolean => {
    if (typeof value === 'string') return leafCarriesSecret(value);
    if (Array.isArray(value)) return value.some(anyLeafCarriesSecret);
    if (value !== null && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some(anyLeafCarriesSecret);
    }
    return false;
  };
  const ownValueHidesSecret = (name: string): boolean => {
    const value = currentBag[name];
    if (typeof value !== 'string') return anyLeafCarriesSecret(value);
    return (
      leafCarriesSecret(value) &&
      !storedSecretTokenIsExpression(
        value,
        Object.prototype.hasOwnProperty.call(desired, name) ? desired[name] : undefined
      )
    );
  };
  const unaccountable = (name: string): boolean =>
    !declaredKeys.has(name) &&
    !Object.prototype.hasOwnProperty.call(desired, name) &&
    ((unaccountableScan.templateHasSecretReference === true && !recordProvesPost1901) ||
      ownValueHidesSecret(name));

  // Stored key names can hold secrets too; mask them without fetching any secret.
  const recordCorpus: RecordedSecretValues = new Map();
  const unaccountedCorpus: RecordedSecretValues = new Map();
  for (const entry of Object.entries(currentBag)) {
    if (unaccountableScan.forceLegacyRecord === true || provesLegacy(entry)) {
      addStringLeaves(entry[1], recordCorpus);
    }
    if (unaccountable(entry[0])) addStringLeaves(entry[1], unaccountedCorpus);
  }
  const unaccountedNameCorpus: RecordedSecretValues = new Map([
    ...recordCorpus,
    ...unaccountedCorpus,
  ]);
  const accountable = (name: string): boolean =>
    declaredKeys.has(name) || Object.prototype.hasOwnProperty.call(desired, name);

  const storedExportNames =
    unaccountableScan.storedExportNames === undefined
      ? undefined
      : new Set(unaccountableScan.storedExportNames);
  const withholdsAliasName = (name: string): boolean =>
    unaccountableScan.templateHasSecretReference === true &&
    !accountable(name) &&
    /[^A-Za-z0-9]/.test(name) &&
    (storedExportNames === undefined || storedExportNames.has(name));

  // A 1-3 character NoEcho value is below the containment floor, so refused names are withheld by
  // exact match.
  const refusedNoEchoNames = new Set(unaccountableScan.refusedNoEchoExportNames ?? []);
  // Stack-wide on purpose: state records no alias owner, and an alias holding an old NoEcho value
  // cannot be matched.
  const withholdsRotatedNoEchoAlias = (name: string): boolean =>
    unaccountableScan.exportNameReadsNoEcho === true &&
    !accountable(name) &&
    (storedExportNames === undefined || storedExportNames.has(name));
  const nameDisplay = (name: string): { nameDisplay?: SecretSafeKeyDisplay } => {
    if (
      withholdsAliasName(name) ||
      refusedNoEchoNames.has(name) ||
      withholdsRotatedNoEchoAlias(name)
    ) {
      return { nameDisplay: { kind: 'withheld' } };
    }
    let corpus = recordCorpus;
    let forceMask: RecordedSecretValues | undefined;
    if (!accountable(name)) {
      corpus = unaccountedNameCorpus;
      forceMask = new Map();
      for (const exportName of unaccountableScan.secretBearingExportNames ?? []) {
        const span = secretSpanInStoredKey(name, exportName);
        if (span !== undefined) forceMask.set(span, exportName);
      }
    }
    const display = secretSafeKeyDisplay(
      name,
      corpus,
      forceMask !== undefined && forceMask.size > 0 ? forceMask : undefined
    );
    return display.kind === 'safe' ? {} : { nameDisplay: display };
  };

  // A renamed export's old key holds the same value as the output that published it.
  const holdsUnprovenValue = (value: unknown): boolean =>
    [...(unaccountableScan.unprovenKeys ?? [])].some(
      (key) =>
        Object.prototype.hasOwnProperty.call(currentBag, key) && valuesEqual(currentBag[key], value)
    );

  const push = (change: OutputChange): void => {
    const shown: OutputChange = { ...change, ...nameDisplay(change.name) };
    const unproven =
      change.changeType === 'REMOVE'
        ? holdsUnprovenValue(change.oldValue)
        : unaccountableScan.unprovenKeys?.has(change.name) === true;
    if (unproven) {
      const { oldValue: _old, newValue: _new, ...rest } = shown;
      changes.push({ ...rest, oldValueRedacted: true, oldValueUnproven: true });
      return;
    }
    if (
      change.changeType !== 'ADD' &&
      (legacyRecord || unaccountable(change.name) || ownValueHidesSecret(change.name))
    ) {
      const { oldValue: _dropped, ...rest } = shown;
      changes.push({ ...rest, oldValueRedacted: true });
      return;
    }
    changes.push(shown);
  };

  for (const [name, newValue] of Object.entries(desired)) {
    const isExport = exportNames.has(name);
    const moved = movedKeys.has(name) ? { newValueKnownAfterDeploy: true as const } : {};
    if (!Object.prototype.hasOwnProperty.call(currentBag, name)) {
      changes.push({
        name,
        changeType: 'ADD',
        newValue,
        ...moved,
        isExport,
        ...nameDisplay(name),
      });
      continue;
    }
    const oldValue = currentBag[name];
    if (movedKeys.has(name) || !valuesEqual(oldValue, newValue)) {
      push({ name, changeType: 'MODIFY', oldValue, newValue, ...moved, isExport });
    }
  }

  for (const [name, oldValue] of Object.entries(currentBag)) {
    if (Object.prototype.hasOwnProperty.call(desired, name)) continue;
    push({ name, changeType: 'REMOVE', oldValue, isExport: false });
  }

  return changes;
}
