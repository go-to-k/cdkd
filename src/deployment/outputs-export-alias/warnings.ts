import { displayIdent, displayStackName } from '../../utils/display-safe.js';
import { printingCorpusOf, type RecordedSecretValues } from '../secret-redaction.js';
import {
  secretScanHaystacks,
  canonicalNeedle,
  MIN_SECRET_NEEDLE,
  stateKeySecretExposure,
  secretsPresentIn,
  canonicalNeedles,
  maskEveryOccurrence,
  canonicalForSecretScan,
} from './secret-scan.js';

export function secretBearingExportNameWarning(
  outputKey: string,
  exportName: string,
  exposure: RecordedSecretValues,
  secrets?: RecordedSecretValues,
  noEchoOnly = false
): string {
  // `exposure` (what resolution put in the export name) force-masks that name at any length;
  // `secrets` is the containment corpus. Both are needed.
  const corpus = printingCorpusOf(secrets ?? exposure);
  const name = secretSafeKeyDisplay(exportName, corpus, exposure);
  const shown = name.kind === 'masked' ? `${maskedLabel(name.text)} ` : '';
  // Bound the output key's force-mask by the whole-vs-embedded floor: masking a tiny secret
  // threshold-free shreds the identifier.
  const ownerForceMask: RecordedSecretValues = new Map();
  const ownerHaystacks = secretScanHaystacks(outputKey);
  for (const [plaintext, expression] of exposure) {
    const needle = canonicalNeedle(plaintext);
    if (
      ownerHaystacks.some((haystack) => haystack === needle) ||
      plaintext.length >= MIN_SECRET_NEEDLE
    ) {
      ownerForceMask.set(plaintext, expression);
    }
  }
  const owner = displayTextOrWithheld(secretSafeKeyDisplay(outputKey, corpus, ownerForceMask));
  if (noEchoOnly) {
    return (
      `Output ${owner} has an Export.Name that resolves to a value containing a secret ` +
      `${shown}— skipping the export alias. ` +
      `The name contains the value of a NoEcho template parameter, or a value derived from ` +
      `one: the whole name at any length, or embedded at 4 or more characters, even where the ` +
      `match is a coincidence. An export name becomes a key in state.json and in the exports ` +
      `index, where the value would be stored in plaintext. An existing Fn::ImportValue of ` +
      `this name stops resolving. Rename the export, or choose a NoEcho value the name does ` +
      `not contain.`
    );
  }
  return (
    `Output ${owner} has an Export.Name that resolves to a value containing a secret ` +
    `${shown}— skipping the export alias. ` +
    `An export name becomes a key in state.json and in the exports index, and redaction rewrites ` +
    `VALUES only, so publishing it would persist the secret in plaintext. ` +
    `Use a non-secret Export.Name.`
  );
}

/** Never print the resolved name: it holds the NoEcho value, which may be too short to mask. */
export function noEchoParameterExportNameWarning(
  outputKey: string,
  parameterNames: readonly string[],
  secrets: RecordedSecretValues
): string {
  const owner = displayTextOrWithheld(secretSafeKeyDisplay(outputKey, printingCorpusOf(secrets)));
  const names = parameterNames.map((name) => displayIdent(name, { listMember: true })).join(', ');
  const noun = parameterNames.length === 1 ? 'parameter' : 'parameters';
  return (
    `Output ${owner} has an Export.Name that reads the NoEcho template ${noun} ${names} ` +
    `— skipping the export alias. An export name becomes a key in state.json and in the ` +
    `exports index, where the value would be stored in plaintext, so a name built from a ` +
    `NoEcho parameter is refused whatever the value's length. An existing Fn::ImportValue ` +
    `of this name stops resolving. Build the Export.Name without the NoEcho parameter.`
  );
}

/**
 * Masking can leave a detected secret's text unchanged; that case is `withheld`, never printed as
 * masked or safe.
 */
export type SecretSafeKeyDisplay =
  | { kind: 'safe'; text: string }
  | { kind: 'masked'; text: string }
  | { kind: 'withheld' };

function mergedExposure(
  a: RecordedSecretValues | undefined,
  b: RecordedSecretValues | undefined
): RecordedSecretValues | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return new Map([...a, ...b]);
}

export function secretSafeKeyDisplay(
  key: string,
  secrets: RecordedSecretValues,
  forceMask?: RecordedSecretValues
): SecretSafeKeyDisplay {
  // Run verdict, mask and print over one string space; mask the untrimmed string so a needle with
  // edge whitespace is not missed.
  const [shown, untrimmed] = secretScanHaystacks(key);

  // Pass the raw map: the length floor applies to the recorded length. A force-mask hit must join
  // the exposure, or a split value prints as safe.
  const exposure = mergedExposure(
    stateKeySecretExposure(key, secrets),
    forceMask === undefined ? undefined : secretsPresentIn(key, forceMask)
  );

  // forceMask is masked even below the floor, so containment alone cannot build the mask set; its
  // absent needles are not a verdict.
  const mask: RecordedSecretValues = canonicalNeedles(forceMask);
  for (const [plaintext, expression] of exposure ?? []) {
    const needle = canonicalNeedle(plaintext);
    if (needle.length > 0) mask.set(needle, expression);
  }
  if (mask.size === 0) return { kind: 'safe', text: shown };

  const masked = maskEveryOccurrence(untrimmed, mask);
  if (masked === untrimmed) {
    // With no exposure, unchanged text is safe: absent force-mask needles are normal and must not
    // withhold an innocent name.
    return exposure ? { kind: 'withheld' } : { kind: 'safe', text: shown };
  }
  if (
    stateKeySecretExposure(masked, secrets) ||
    (forceMask !== undefined && secretsPresentIn(masked, forceMask))
  ) {
    return { kind: 'withheld' };
  }
  return { kind: 'masked', text: canonicalForSecretScan(masked) };
}

export function secretBearing(
  display: SecretSafeKeyDisplay
): display is Exclude<SecretSafeKeyDisplay, { kind: 'safe' }> {
  return display.kind !== 'safe';
}

export const WITHHELD_NAME_DISPLAY = '<name withheld: contains a secret>';

export function displayTextOrWithheld(display: SecretSafeKeyDisplay): string {
  return display.kind === 'withheld' ? WITHHELD_NAME_DISPLAY : display.text;
}

/**
 * Withhold non-ASCII: displayIdent blanks it after the secret test, which can turn the printed
 * text into the secret.
 */
function maskedLabel(maskedText: string): string {
  return /[^ -~]/.test(maskedText)
    ? '(masked, name withheld: it carries characters this line cannot show as tested)'
    : `(masked: ${displayIdent(maskedText)})`;
}

export function secretBearingStateKeyWarning(
  stackName: string,
  display: Exclude<SecretSafeKeyDisplay, { kind: 'safe' }>
): string {
  const clause =
    display.kind === 'masked'
      ? `${maskedLabel(display.text)} `
      : `(the name is withheld: masking it would leave the secret readable) `;
  return (
    `State for ${displayStackName(canonicalForSecretScan(stackName))} holds an output KEY that renders a secret ` +
    `${clause}— cdkd scrub cannot rewrite a key, ` +
    `only a value, because the key IS the export name consumers resolve by. ` +
    `Give that output a non-secret Export.Name and redeploy: the next deploy replaces ` +
    `state.outputs and the exports index entirely. ROTATE the exposed secret.`
  );
}

export function exportAliasCollisionWarning(
  outputKey: string,
  exportName: string,
  secrets: RecordedSecretValues
): string {
  const corpus = printingCorpusOf(secrets);
  const shown = displayTextOrWithheld(secretSafeKeyDisplay(exportName, corpus));
  const from = displayTextOrWithheld(secretSafeKeyDisplay(outputKey, corpus));
  return (
    `Output ${from} exports as "${shown}", which is also the name of another output in this stack — ` +
    `skipping the export alias, so output ${shown} keeps its own value and the export is not published. ` +
    `A consumer's Fn::ImportValue on "${shown}" therefore resolves to output ${shown}, NOT to ${from} ` +
    `(CloudFormation would publish both). Rename the export, or the colliding output.`
  );
}

export function exportAliasCollisionScrubWarning(
  outputKey: string,
  exportName: string,
  secrets: RecordedSecretValues
): string {
  const corpus = printingCorpusOf(secrets);
  const nameDisplay = (name: string): SecretSafeKeyDisplay => secretSafeKeyDisplay(name, corpus);
  const exportDisplay = nameDisplay(exportName);
  const shown = displayTextOrWithheld(exportDisplay);
  const storedUnder =
    exportDisplay.kind === 'withheld'
      ? 'the stored value under that name'
      : `the stored value under "${shown}"`;
  const ownerDisplay = nameDisplay(outputKey);
  const owner =
    ownerDisplay.kind === 'withheld' && exportDisplay.kind === 'withheld'
      ? '<the owning output, name withheld: contains a secret>'
      : displayTextOrWithheld(ownerDisplay);
  return (
    `Output ${owner} exports as ${
      exportDisplay.kind === 'withheld' ? shown : `"${shown}"`
    }, which is also the name of another output in this stack — ` +
    `state cannot say which of the two ${storedUnder} came from, so that key is ` +
    `redacted by value match instead of by template position, and two references resolving to the same ` +
    `value could still collapse there. Rename the export, or the colliding output, and redeploy.`
  );
}
