/**
 * An earlier cdkd kept a mapping entry, or a parameter its parent passed, as written where it held a
 * public reference. Reading its value now changes the input fingerprint of an unchanged property.
 */
import { getCreateOnlyPropertyPaths } from '../provisioning/create-only-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { inputFingerprinter, maskedPropertyFingerprint } from './masked-property-fingerprints.js';
import {
  boundSpelledFingerprints,
  splitInputFingerprint,
} from './masked-property-fingerprints/core.js';
import type { MaskedInputSources } from './masked-property-fingerprints/input-walk.js';
import {
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
} from './masked-property-fingerprints/records.js';
import {
  macsOfSentTexts,
  passedSecretMacsOf,
  withReboundPassedSecrets,
  type NoEchoMac,
} from './noecho-value-macs.js';
import { noEchoLeavesOf, noEchoParametersReadBy } from './secret-redaction.js';
import { derivedSecretLeavesOf } from './secret-redaction/derived-secret-leaves.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';

export interface EarlierInputs {
  resources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
  sources: MaskedInputSources | undefined;
  /** MACs of the texts an earlier parent passed, each under `cdkd:text:<parameter>`. */
  textMacs?: (names: readonly string[]) => Promise<ReadonlyMap<string, NoEchoMac> | undefined>;
  warn: (line: string) => void;
}

/** Mutates `resources`: a property not proven to have moved takes the fingerprint it has now. */
export async function settleEarlierInputs(input: EarlierInputs): Promise<void> {
  const { resources, template, sources } = input;
  if (sources === undefined) return;
  const passed = sources.passedPublic ?? new Set<string>();
  if (passed.size === 0 && !JSON.stringify(template.Mappings ?? {}).includes('{{resolve:')) return;
  for (const [logicalId, record] of Object.entries(resources)) {
    const declared = template.Resources?.[logicalId];
    if (declared === undefined || declared.Type !== record?.resourceType) continue;
    if (!isReadableBag(record.properties) || !isReadableBag(declared.Properties)) continue;
    const properties = record.properties as Record<string, unknown>;
    const props = declared.Properties ?? {};
    const bound = maskedPropertyInputFingerprintsOf(record);
    const spelled = boundSpelledFingerprints(
      bound,
      (record as { maskedPropertySpelledFingerprints?: Record<string, unknown> })
        .maskedPropertySpelledFingerprints
    );
    const settled: Record<string, string> = {};
    for (const [key, text] of maskedPropertyFingerprintsOf(record)) {
      const before = bound.get(key);
      if (before === undefined || Object.hasOwn(spelled ?? {}, key)) continue;
      if (!Object.hasOwn(props, key) || maskedPropertyFingerprint(props[key]) !== text) continue;
      if (!holdsMaskLeaf(properties[key])) continue;
      const now = await inputFingerprinter(props, sources)(key).catch(() => undefined);
      if (now === undefined || sameInput(now, before)) continue;
      const earlier = await inputFingerprinter(props, { ...sources, asEarlier: true })(key).catch(
        () => undefined
      );
      if (earlier === undefined || !sameInput(earlier, before)) continue;
      const verdict = await verdictOf(input, record, key, props[key], passed);
      if (verdict === 'moved') continue;
      settled[key] = now;
      if (verdict === 'same') continue;
      input.warn(
        safeMsg`${logicalId}: ${key} is recorded masked by a cdkd version that did not record which reference its inputs held, so it cannot be proven unchanged and is treated as unchanged. If a parameter or a mapping entry it reads was pointed at another reference since the last deploy, that change is not sent: edit the property's expression in the template to send it. Where it cannot be changed in place, that replaces the resource.`
      );
    }
    if (Object.keys(settled).length === 0) continue;
    resources[logicalId] = withReboundPassedSecrets(
      {
        ...record,
        maskedPropertyInputFingerprints: { ...Object.fromEntries(bound), ...settled },
      },
      bound,
      settled,
      passed
    );
  }
}

export const sameInput = (a: string, b: string): boolean =>
  splitInputFingerprint(a).input === splitInputFingerprint(b).input;

async function verdictOf(
  { sources, textMacs }: EarlierInputs,
  record: ResourceState,
  key: string,
  node: unknown,
  passed: ReadonlySet<string>
): Promise<'same' | 'moved' | 'unknown'> {
  const names = noEchoParametersReadBy(node, {
    parameters: passed,
    ...(sources?.conditions && { conditions: sources.conditions }),
  });
  if (names.length > 0) {
    const recorded = passedSecretMacsOf(record).get(key)?.macs;
    const texts = recorded && (await textMacs?.(names));
    if (texts === undefined) return 'unknown';
    const same = macsOfSentTexts(recorded, names, texts);
    return names.every((name) => same?.has(name) === true) ? 'same' : 'moved';
  }
  const at = (coordinates: readonly (readonly unknown[])[] | undefined): Set<string> =>
    new Set((coordinates ?? []).filter((c) => c[0] === key).map((c) => JSON.stringify(c)));
  const noEcho = at(noEchoLeavesOf(record));
  if (noEcho.size === 0) return 'moved';
  // A leaf that also held a secret's value reads a public one now.
  const secret = [...at(derivedSecretLeavesOf(record))].some((leaf) => noEcho.has(leaf));
  if (!secret) return 'unknown';
  const createOnly = await getCreateOnlyPropertyPaths(record.resourceType).catch(() => []);
  return createOnly.some((path) => path[0] === key) ? 'unknown' : 'moved';
}
