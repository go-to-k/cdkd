import { spelledReferencesVerdict } from '../../deployment/masked-property-fingerprints/spelled-references.js';
import {
  isMaskLeaf,
  holdsMaskLeaf,
  mayOpenPublicReference,
  mentionsMask,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import {
  SECRET_MASK,
  dynamicReferenceTokens,
  isStaleNoEchoLeaf,
  noEchoLeavesOf,
} from '../../deployment/secret-redaction.js';
import {
  REFUSED_FINGERPRINT,
  maskedPropertyFingerprint,
  splitInputFingerprint,
} from '../../deployment/masked-property-fingerprints/core.js';
import {
  isUnverifiedPassedSecret,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  passedSecretVerdictOf,
  type BindingFingerprinter,
  type InputFingerprinter,
  type UnverifiedPassedSecret,
} from '../../deployment/masked-property-fingerprints/records.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  publicReferencesMoved,
  type PublicReferenceOf,
} from '../../deployment/masked-property-fingerprints/public-references.js';
import type { ResourceState } from '../../types/state.js';

/**
 * Masks desired where the record holds `***`, else a perpetual diff or replacement; a change the
 * fingerprints prove must stay visible.
 */
export async function maskUnmovedRedactionMasks(
  record: ResourceState,
  rawDesired: Record<string, unknown>,
  current: Record<string, unknown>,
  desired: Record<string, unknown>,
  fingerprinter:
    | (InputFingerprinter & {
        concrete?: (key: string) => Promise<boolean>;
        form?: (key: string) => Promise<unknown>;
      })
    | undefined,
  publicReferences?: PublicReferenceOf,
  onUnprovable?: (key: string) => void
): Promise<Record<string, unknown>> {
  if (fingerprinter === undefined) return desired;
  const fingerprints = maskedPropertyFingerprintsOf(record);
  if (fingerprints.size === 0) return desired;
  const inputs = maskedPropertyInputFingerprintsOf(record);
  let out: Record<string, unknown> | undefined;
  for (const key of Object.keys(current)) {
    if (!Object.hasOwn(desired, key) || !Object.hasOwn(rawDesired, key)) continue;
    if (!holdsMaskLeaf(current[key])) continue;
    if (holdsMaskLeaf(desired[key]) && !isMaskLeaf(current[key])) continue;
    // A comparison fetches no secret, so a piece taken out of one leaves the whole property as
    // written.
    const unresolved = readsAnyInput(rawDesired[key]) && equalJson(desired[key], rawDesired[key]);
    const masksNothing = equalJson(maskedWhere(current[key], desired[key]), desired[key]);
    if (masksNothing && !unresolved) continue;
    if (
      dynamicReferenceTokens(JSON.stringify(rawDesired[key]) ?? '').length === 0 &&
      !readsAnyInput(rawDesired[key])
    ) {
      continue;
    }
    const fingerprint = fingerprints.get(key);
    if (fingerprint === undefined || fingerprint === REFUSED_FINGERPRINT) continue;
    if (maskedPropertyFingerprint(rawDesired[key]) !== fingerprint) continue;
    const bound = inputs.get(key);
    let now: string | undefined;
    try {
      now = await fingerprinter(key);
    } catch {
      now = undefined;
    }
    const comparable = bound !== undefined && now !== undefined;
    if (comparable && splitInputFingerprint(now!).input !== splitInputFingerprint(bound!).input) {
      continue;
    }
    if (
      unresolved &&
      comparable &&
      fingerprinter.form !== undefined &&
      holdsOnlyValuesAndSecrets(await fingerprinter.form(key))
    ) {
      (out ??= { ...desired })[key] = current[key];
      continue;
    }
    if (masksNothing) continue;
    // As-written (secret, `NoEcho`) or unknown inputs make equal fingerprints prove nothing;
    // comparing the mask then would differ forever.
    let concrete = false;
    try {
      concrete = (await fingerprinter.concrete?.(key)) === true;
    } catch {
      concrete = false;
    }
    let unprovable = false;
    if (concrete) {
      unprovable = !comparable;
    } else {
      const verdict = await passedSecretVerdictOf(fingerprinter, key, record);
      if (verdict === 'changed') continue;
      if (verdict === 'confirmed') {
        if (!comparable) continue;
      } else if (isUnverifiedPassedSecret(verdict)) {
        if (now === undefined) continue;
      } else if (verdict === 'n/a') {
        unprovable = true;
      }
    }
    if (
      unprovable &&
      !mentionsMask(desired[key]) &&
      (dynamicReferenceTokens(JSON.stringify(rawDesired[key]) ?? '').length === 0 ||
        holdsNoEchoLeafAt(record, key))
    ) {
      continue;
    }
    if (
      await publicReferencesMoved(record, key, rawDesired[key], publicReferences, fingerprinter)
    ) {
      continue;
    }
    // A moved one is planned as a masked edit, so the row never prints the text around a reference.
    if (unprovable && (await spelledReferencesVerdict(record, key, fingerprinter)) === 'same') {
      onUnprovable?.(key);
    }
    (out ??= { ...desired })[key] = maskedWhere(current[key], desired[key]);
  }
  return out ?? desired;
}

/** Functions of nothing but their operands. */
const PURE_FUNCTIONS = new Set(['Fn::Join', 'Fn::Select', 'Fn::Split', 'Fn::Sub', 'Fn::Base64']);

/**
 * Whether a fingerprinted form holds every input as its value or as a reference to a secret. A
 * lookup kept as written, or a public `ssm` reference, can change while the form stays equal.
 */
function holdsOnlyValuesAndSecrets(form: unknown, split = false): boolean {
  if (form === undefined) return false;
  if (typeof form === 'string') return !mayOpenPublicReference(form, split);
  if (Array.isArray(form)) return form.every((item) => holdsOnlyValuesAndSecrets(item, split));
  if (form === null || typeof form !== 'object') return true;
  return Object.entries(form).every(([key, member]) => {
    if (key === 'Ref') return member === 'AWS::NoValue';
    if (key.startsWith('Fn::') && !PURE_FUNCTIONS.has(key)) return false;
    return holdsOnlyValuesAndSecrets(member, split || key === 'Fn::Split');
  });
}

function readsAnyInput(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsAnyInput);
  if (value === null || typeof value !== 'object') return false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'Ref' || k.startsWith('Fn::') || readsAnyInput(v)) return true;
  }
  return false;
}

function equalJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function maskedWhere(recorded: unknown, desired: unknown): unknown {
  if (isMaskLeaf(recorded)) return SECRET_MASK;
  if (Array.isArray(recorded)) {
    if (!Array.isArray(desired) || desired.length !== recorded.length) return desired;
    return desired.map((item, i) => maskedWhere(recorded[i], item));
  }
  if (recorded !== null && typeof recorded === 'object') {
    if (desired === null || typeof desired !== 'object' || Array.isArray(desired)) return desired;
    const out: Record<string, unknown> = { ...(desired as Record<string, unknown>) };
    for (const [k, v] of Object.entries(recorded as Record<string, unknown>)) {
      if (Object.hasOwn(out, k)) out[k] = maskedWhere(v, out[k]);
    }
    return out;
  }
  return desired;
}

export type PassedSecretBackfill = { fingerprint: string; macs: Record<string, string> };

export async function reportUnverifiedPassedSecrets(args: {
  logicalId: string;
  record: ResourceState;
  unverified: ReadonlyArray<readonly [string, UnverifiedPassedSecret | 'none']>;
  fingerprinter: Partial<BindingFingerprinter> | undefined;
  backfills: Map<string, Record<string, PassedSecretBackfill>> | undefined;
  rebaselined?: ReadonlyMap<string, string>;
  warn: (message: string) => void;
}): Promise<void> {
  const { logicalId, record, unverified, fingerprinter, backfills, rebaselined, warn } = args;
  if (unverified.length === 0) return;
  const inputs = maskedPropertyInputFingerprintsOf(record);
  const stamped: Array<[string, PassedSecretBackfill]> = [];
  for (const [key, verdict] of unverified) {
    let member: PassedSecretBackfill | undefined;
    if (verdict === 'absent' && backfills !== undefined) {
      member = await fingerprinter?.passedSecretMember?.(key).catch(() => undefined);
    }
    const expected = inputs.get(key) ?? rebaselined?.get(key);
    if (verdict === 'absent' && backfills === undefined) {
      warn(
        safeMsg`${logicalId}: ${key} reads a parameter the parent stack passed as a secret, and its record holds no value fingerprint for it (written before cdkd recorded one), so its value is not compared and it is treated as unchanged. A deploy that can make one (kms:GenerateMac on alias/cdkd-noecho-mac) records it.`
      );
    } else if (member !== undefined && member.fingerprint === expected) {
      stamped.push([key, member]);
      warn(
        safeMsg`${logicalId}: ${key} reads a parameter the parent stack passed as a secret, and its record holds no value fingerprint for it (written before cdkd recorded one), so its value was not compared on this deploy and it is treated as unchanged. This deploy records one, and the key is compared from the next deploy on.`
      );
    } else if (member !== undefined) {
      warn(
        safeMsg`${logicalId}: ${key} reads a parameter the parent stack passed as a secret, and its record holds no value fingerprint for it nor an input fingerprint one could be bound to, so its value cannot be compared and it is treated as unchanged until the property is sent again. No replacement is planned over it.`
      );
    } else if (verdict === 'none') {
      warn(
        safeMsg`${logicalId}: ${key} reads a parameter the parent stack passed as a secret beside an input cdkd keeps as written or cannot resolve here, so its value cannot be proven unchanged and it is treated as unchanged on every deploy. No replacement is planned over it.`
      );
    } else if (verdict === 'unusable') {
      warn(
        safeMsg`${logicalId}: ${key} reads a parameter the parent stack passed as a secret, and the value fingerprint its record holds is unusable (malformed, or made under another MAC key), so its value cannot be compared and it is treated as unchanged on every deploy until the property is sent again. No replacement is planned over it.`
      );
    } else {
      warn(
        safeMsg`${logicalId}: ${key} reads a parameter the parent stack passed as a secret, and its value cannot be compared without the NoEcho value MAC key (kms:GenerateMac on alias/cdkd-noecho-mac), so it is treated as unchanged on every deploy until a value fingerprint can be recorded. No replacement is planned over it.`
      );
    }
  }
  if (stamped.length > 0) backfills!.set(logicalId, Object.fromEntries(stamped));
}

function holdsNoEchoLeafAt(record: ResourceState, key: string): boolean {
  return (noEchoLeavesOf(record) ?? []).some((coordinate) => coordinate[0] === key);
}

/**
 * Never re-baseline a key whose masked leaf lost its `NoEcho` source: stamping an unproven value
 * makes a changed one read unmoved on every later deploy.
 */
export function holdsStaleNoEchoLeafAt(
  record: ResourceState,
  key: string,
  desired: Record<string, unknown>
): boolean {
  return (noEchoLeavesOf(record) ?? []).some(
    (coordinate) =>
      coordinate[0] === key && isStaleNoEchoLeaf(record.properties, desired, coordinate)
  );
}
