import {
  spelledReferencesVerdict,
  valueTextVerdict,
} from '../../deployment/masked-property-fingerprints/spelled-references.js';
import { eachAttributeRead } from '../../deployment/nested-output-reads.js';
import { secretResendOf } from '../../deployment/secret-resends.js';
import {
  isMaskLeaf,
  holdsMaskLeaf,
  mayOpenPublicReference,
  mentionsMask,
  opensDynamicReferenceTo,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import {
  SECRET_MASK,
  dynamicReferenceTokens,
  isStaleNoEchoLeaf,
  noEchoLeavesOf,
} from '../../deployment/secret-redaction.js';
import {
  REFUSED_FINGERPRINT,
  canonicalJson,
  maskedPropertyFingerprint,
  splitInputFingerprint,
  unprovenInputFingerprint,
} from '../../deployment/masked-property-fingerprints/core.js';
import {
  isUnverifiedPassedSecret,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  passedSecretVerdictOf,
  type BindingFingerprinter,
  type InputFingerprinter,
  type UnverifiedValue,
} from '../../deployment/masked-property-fingerprints/records.js';
import {
  intrinsicKey,
  isPlainObject,
  subPlaceholders,
} from '../../deployment/masked-property-fingerprints/input-walk.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  publicReferencesMoved,
  type PublicReferenceOf,
} from '../../deployment/masked-property-fingerprints/public-references.js';
import type {
  MaskedInputSources,
  RepeatedProperty,
} from '../../deployment/masked-property-fingerprints/input-walk.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import type { MemberResolution } from './compare.js';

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
        concrete?: (key: string, textsCompared: boolean) => Promise<boolean>;
        form?: (key: string) => Promise<unknown>;
        legacy?: (key: string) => Promise<string | undefined>;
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
    if (
      secretResendOf(record, key) === undefined &&
      (await valueTextVerdict(record, key, fingerprinter)) === 'same'
    ) {
      (out ??= { ...desired })[key] = current[key];
      continue;
    }
    if (maskedPropertyFingerprint(rawDesired[key]) !== fingerprint) continue;
    const bound = inputs.get(key);
    let now: string | undefined;
    try {
      now = await fingerprinter(key);
    } catch {
      now = undefined;
    }
    const comparable = bound !== undefined && now !== undefined;
    if (
      comparable &&
      !sameInputs(now, bound) &&
      // An older cdkd stamped the form without the producer's expression.
      !sameInputs(await fingerprinter.legacy?.(key).catch(() => undefined), bound)
    ) {
      continue;
    }
    if (
      unresolved &&
      comparable &&
      fingerprinter.form !== undefined &&
      holdsOnlyValuesAndSecrets(await fingerprinter.form(key), 'form')
    ) {
      (out ??= { ...desired })[key] = current[key];
      continue;
    }
    if (masksNothing) continue;
    // As-written (secret, `NoEcho`) or unknown inputs make equal fingerprints prove nothing;
    // comparing the mask then would differ forever.
    const spelled = await spelledReferencesVerdict(record, key, fingerprinter);
    let concrete = false;
    try {
      concrete = (await fingerprinter.concrete?.(key, spelled !== 'unrecorded')) === true;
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
      !(comparable && cutsAttribute(rawDesired[key])) &&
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
    if (unprovable && spelled === 'same') {
      onUnprovable?.(key);
    }
    (out ??= { ...desired })[key] = maskedWhere(current[key], desired[key]);
  }
  return out ?? desired;
}

/** Text beside a masked attribute: which piece of the value itself it stands for is not known. */
function cutsAttribute(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  let reads = false;
  if (Object.hasOwn(value, 'Fn::Split')) eachAttributeRead(value, () => (reads = true));
  return reads || Object.values(value).some(cutsAttribute);
}

function sameInputs(now: string | undefined, bound: string | undefined): boolean {
  if (now === undefined || bound === undefined) return false;
  return splitInputFingerprint(now).input === splitInputFingerprint(bound).input;
}

export interface UnseenMove {
  logicalId: string;
  key: string;
  fingerprint: string;
  unseen: readonly RepeatedProperty[];
}

/**
 * A stamp from an older cdkd does not show that a producer moved. Where this run changes one, mark
 * the stamp unproven instead of renewing it: a run that stops before the reader leaves it to the
 * next one.
 */
export function refuseUnseenRebaselines(
  changes: ReadonlyMap<string, ResourceChange>,
  moves: readonly UnseenMove[],
  rebaselined: Map<string, Record<string, string>> | undefined
): void {
  for (const { logicalId, key, fingerprint, unseen } of moves) {
    const moved = unseen.some(({ logicalId: producer, property }) => {
      const change = changes.get(producer);
      if (change === undefined || change.changeType === 'NO_CHANGE') return false;
      const changed = change.propertyChanges;
      return (
        change.changeType !== 'UPDATE' ||
        changed === undefined ||
        changed.some(({ path }) => path === property || path === 'Type')
      );
    });
    const stamps = rebaselined?.get(logicalId);
    if (moved && stamps !== undefined) stamps[key] = unprovenInputFingerprint(fingerprint);
  }
}

export interface MaskedDiffInputs {
  sources?: MaskedInputSources | undefined;
  rebaselined?: Map<string, Record<string, string>>;
  /** Masked keys already reported to hold the text of a reference, as `injectiveKey(logicalId, key)`. */
  reportedKeys?: ReadonlySet<string>;
  /**
   * Takes the notes on keys of an updated resource, by whether the plan shows the key: only the
   * update knows whether it sends them.
   */
  pendingNotes?: Map<string, ReadonlyMap<string, boolean>>;
  spelledBackfills?: Map<string, Record<string, string>>;
  passedSecretBackfills?: Map<string, Record<string, PassedSecretBackfill>>;
  publicReferences?: PublicReferenceOf;
  members?: MemberResolution;
  /** Whether a value reads an output another stack of this `cdkd diff` changes. */
  readsMovedOutput?: (value: unknown) => Promise<boolean>;
  /** For a stack without `sources`: whether a masked key is proven to read other inputs now. */
  readsOtherInputs?: (
    record: ResourceState,
    key: string,
    properties: Record<string, unknown>
  ) => Promise<boolean>;
}

type SecretPieceFingerprinter = InputFingerprinter & {
  form?: (key: string) => Promise<unknown>;
};

/**
 * Takes the recorded value for each masked leaf whose own source proves it unmoved, whatever its
 * neighbours hold. `keys` are those of `unmovedMaskedTextKeys` whose items stand where the template
 * has them.
 */
export async function settleSecretPieces(
  record: ResourceState,
  rawDesired: Record<string, unknown>,
  current: Record<string, unknown>,
  desired: Record<string, unknown>,
  fingerprinter: SecretPieceFingerprinter | undefined,
  publicReferences: PublicReferenceOf | undefined,
  keys: Iterable<string>
): Promise<Record<string, unknown>> {
  const out = { ...desired };
  const inputs = maskedPropertyInputFingerprintsOf(record);
  for (const key of keys) {
    if (!Object.hasOwn(current, key) || !Object.hasOwn(desired, key)) continue;
    if (!holdsMaskLeaf(current[key])) continue;
    const settle = (source: unknown, reads: SourceReads): boolean => {
      out[key] = settledSecretPieces(source, reads, current[key], out[key]);
      return equalJson(current[key], out[key]);
    };
    if (settle(rawDesired[key], 'text')) continue;
    const bound = inputs.get(key);
    if (bound === undefined || fingerprinter?.form === undefined) continue;
    const now = await fingerprinter(key).catch(() => undefined);
    if (now === undefined) continue;
    if (!sameInputs(now, bound)) continue;
    const form = await fingerprinter.form(key);
    if (settle(form, 'form')) continue;
    if (
      !(await publicReferencesMoved(record, key, rawDesired[key], publicReferences, fingerprinter))
    ) {
      settle(form, 'form-and-unmoved-references');
    }
  }
  return out;
}

/**
 * The comparison is unchanged where every leaf is proven, or where the whole-property rule masks
 * it as it would without the leaf proofs; otherwise it shows the proven leaves as recorded.
 */
export function withSettledPieces(
  current: Record<string, unknown>,
  whole: { before: Record<string, unknown>; after: Record<string, unknown> },
  settled: Record<string, unknown>,
  keys: Iterable<string>
): Record<string, unknown> {
  const out = { ...whole.after };
  for (const key of keys) {
    if (!Object.hasOwn(out, key) || !Object.hasOwn(current, key)) continue;
    if (equalJson(out[key], current[key])) continue;
    if (equalJson(settled[key], current[key])) {
      out[key] = current[key];
      continue;
    }
    const masked =
      whole.after[key] === whole.before[key]
        ? settled[key]
        : maskedWhere(current[key], settled[key]);
    // A leaf this rule masks without proof must not hide the row the rule itself leaves.
    if (!equalJson(masked, current[key])) out[key] = masked;
  }
  return out;
}

/** The masked keys whose record holds the fingerprint of today's template text. */
export function unmovedMaskedTextKeys(
  record: ResourceState,
  rawDesired: Record<string, unknown>
): ReadonlySet<string> {
  const unmoved = new Set<string>();
  for (const [key, fingerprint] of maskedPropertyFingerprintsOf(record)) {
    if (
      fingerprint !== REFUSED_FINGERPRINT &&
      Object.hasOwn(rawDesired, key) &&
      holdsMaskLeaf(record.properties?.[key]) &&
      maskedPropertyFingerprint(rawDesired[key]) === fingerprint
    ) {
      unmoved.add(key);
    }
  }
  return unmoved;
}

/** What a source is: template text, or an input form, whose public references may be proven too. */
type SourceReads = 'text' | 'form' | 'form-and-unmoved-references';

/**
 * Takes the recorded value for each leaf its own source proves unmoved, whatever its neighbours
 * hold. `source` is template text or an input form, already proven equal to the last deploy's.
 */
function settledSecretPieces(
  source: unknown,
  reads: SourceReads,
  recorded: unknown,
  desired: unknown
): unknown {
  const written = isPlainObject(desired) && intrinsicKey(desired) !== undefined;
  const computed =
    (isMaskLeaf(recorded) || (!isContainer(source) && holdsMaskLeaf(recorded))) &&
    valueMentionsDynamicReference(source);
  const asWritten = written && reads !== 'form-and-unmoved-references';
  const proven = (): boolean =>
    holdsOnlyValuesAndSecrets(source, reads) ||
    (reads !== 'form-and-unmoved-references' &&
      holdsOnlyValuesAndSecrets(composedTexts(source), reads));
  if ((asWritten || computed) && proven()) return recorded;
  if (!isContainer(source)) return desired;
  if (Array.isArray(source)) {
    if (!Array.isArray(recorded) || !Array.isArray(desired)) return desired;
    const items = source.filter((item) => !isNoValue(item));
    const kept = desired.filter((item) => !isNoValue(item));
    // Unequal lengths: an item was left out, so positions no longer pair.
    if (items.length !== recorded.length || items.length !== kept.length) return desired;
    const out = kept.map((item, i) => settledSecretPieces(items[i], reads, recorded[i], item));
    return out.length !== desired.length || out.some((item, i) => item !== desired[i])
      ? out
      : desired;
  }
  if (!isPlainObject(recorded) || !isPlainObject(desired)) return desired;
  const kept = Object.entries(desired).filter(([, value]) => !isNoValue(value));
  let changed = kept.length !== Object.keys(desired).length;
  const entries = kept.map(([key, value]): [string, unknown] => {
    if (!Object.hasOwn(source, key) || !Object.hasOwn(recorded, key)) return [key, value];
    const next = settledSecretPieces(source[key], reads, recorded[key], value);
    changed ||= next !== value;
    return [key, next];
  });
  return changed ? Object.fromEntries(entries) : desired;
}

function isContainer(source: unknown): source is unknown[] | Record<string, unknown> {
  return Array.isArray(source) || (isPlainObject(source) && intrinsicKey(source) === undefined);
}

function isNoValue(source: unknown): boolean {
  return (
    isPlainObject(source) && intrinsicKey(source) === 'Ref' && source['Ref'] === AWS_NO_VALUE_REF
  );
}

const AWS_NO_VALUE_REF = 'AWS::NoValue';

/** Functions of nothing but their operands. */
const PURE_FUNCTIONS = new Set(['Fn::Join', 'Fn::Select', 'Fn::Split', 'Fn::Sub', 'Fn::Base64']);

/**
 * Whether a source holds every input as its value or as a reference to a secret. A lookup kept as
 * written, or a public `ssm` reference, can change while the source stays equal.
 */
function holdsOnlyValuesAndSecrets(source: unknown, reads: SourceReads, split = false): boolean {
  if (source === undefined) return false;
  if (typeof source === 'string') {
    return !mayOpenPublicReference(
      reads === 'form-and-unmoved-references' ? withoutSsmReferences(source) : source,
      split
    );
  }
  if (Array.isArray(source)) {
    return source.every((item) => holdsOnlyValuesAndSecrets(item, reads, split));
  }
  if (source === null || typeof source !== 'object') return true;
  return Object.entries(source).every(([key, member]) => {
    if (key === 'Ref') return member === AWS_NO_VALUE_REF;
    if (key.startsWith('Fn::') && !PURE_FUNCTIONS.has(key)) return false;
    // Template text, unlike a form, does not list what `${...}` reads.
    if (key === 'Fn::Sub' && reads === 'text' && subReadsOutside(member)) return false;
    return holdsOnlyValuesAndSecrets(member, reads, split || key === 'Fn::Split');
  });
}

/** The source with each text put together from literals alone spelled whole. */
function composedTexts(source: unknown): unknown {
  if (Array.isArray(source)) return source.map(composedTexts);
  if (!isPlainObject(source)) return source;
  const out = Object.fromEntries(
    Object.entries(source).map(([key, member]) => [key, composedTexts(member)])
  );
  const key = intrinsicKey(out);
  const operand = key === undefined ? undefined : out[key];
  if (key === 'Fn::Join' && Array.isArray(operand)) {
    const [delimiter, parts] = operand as unknown[];
    if (typeof delimiter === 'string' && Array.isArray(parts) && parts.every(isText)) {
      return parts.join(delimiter);
    }
  }
  if (key === 'Fn::Sub') {
    const [text, own, placeholders] = Array.isArray(operand) ? (operand as unknown[]) : [operand];
    if (typeof text !== 'string' || text.includes('${!')) return out;
    const values = {
      ...(isPlainObject(placeholders) && placeholders),
      ...(isPlainObject(own) && own),
    };
    const names = subPlaceholders(text);
    if (names.every((name) => Object.hasOwn(values, name) && isText(values[name]))) {
      return text.replace(/\$\{([^}]*)\}/g, (whole, name: string) =>
        Object.hasOwn(values, name) ? String(values[name]) : whole
      );
    }
  }
  return out;
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

/** Only a reference spelled whole is one `publicReferencesMoved` has compared. */
function withoutSsmReferences(text: string): string {
  return dynamicReferenceTokens(text)
    .filter((token) => opensDynamicReferenceTo(token, 'ssm') && !token.includes('${'))
    .reduce((rest, token) => rest.replaceAll(token, ''), text);
}

function subReadsOutside(operand: unknown): boolean {
  const [text, variables] = Array.isArray(operand) ? (operand as unknown[]) : [operand];
  if (typeof text !== 'string') return true;
  const own = isPlainObject(variables) ? variables : {};
  return subPlaceholders(text).some((name) => !Object.hasOwn(own, name));
}

export function readsAnyInput(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsAnyInput);
  if (value === null || typeof value !== 'object') return false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'Ref' || k.startsWith('Fn::') || readsAnyInput(v)) return true;
  }
  return false;
}

function equalJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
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

export type PassedSecretBackfill = {
  fingerprint: string;
  macs: Record<string, string>;
  ofText?: true;
};

const replacementFor = (logicalId: string): string =>
  safeMsg`deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}`;

export function unprovenProducerWarning(logicalId: string, key: string): string {
  return safeMsg`${logicalId}: ${key} is create-only and reads a secret through another resource, and its record does not show whether that secret changed. It is not replaced: to apply a changed one, ${replacementFor(logicalId)}. If that deploy cannot read the value, it names the resource to change with it.`;
}

export async function reportUnverifiedPassedSecrets(args: {
  logicalId: string;
  record: ResourceState;
  unverified: ReadonlyArray<readonly [string, UnverifiedValue]>;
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
    if ((verdict === 'absent' || verdict === 'text') && backfills !== undefined) {
      member = await fingerprinter?.passedSecretMember?.(key).catch(() => undefined);
    }
    const expected = inputs.get(key) ?? rebaselined?.get(key);
    if (verdict === 'unproven') {
      warn(unprovenProducerWarning(logicalId, key));
    } else if (verdict === 'rewritten') {
      warn(
        safeMsg`${logicalId}: ${key} is create-only, and the parent stack now passes the secret it reads in another way that gives the same value unless the secret was rotated. It is not replaced: to apply a rotated secret, ${replacementFor(logicalId)}.`
      );
    } else if (verdict === 'text') {
      if (member !== undefined && member.fingerprint === expected) {
        stamped.push([key, { ...member, ofText: true }]);
      }
    } else if (verdict === 'absent' && backfills === undefined) {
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
