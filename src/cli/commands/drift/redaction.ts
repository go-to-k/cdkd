import { unreadAtCaptureOf } from '../../../provisioning/unread-keys.js';
import {
  valueMentionsDynamicReference,
  holdsMaskLeaf,
  isMaskLeaf,
  mentionsMask,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  type RecordedLiterals,
  recordedLiteralsAt,
  restoreRecordedLiterals,
} from '../../../deployment/secret-redaction/recorded-literals.js';
import {
  type PropertyDrift,
  equalModuloMarkedMask,
  equalModuloMask,
} from '../../../analyzer/drift-calculator.js';
import { METHOD_RESPONSE_PATHS } from '../../../deployment/secret-redaction/identity-keys.js';
import { canonicalJson } from '../../../deployment/secret-redaction/noecho-leaves.js';
import { hasPlainPrototype } from '../../../utils/own-keys.js';
import { displaySafe } from '../../../utils/display-safe.js';
import {
  readbackIdentityKeyFor,
  isWhollyMask,
  maskWholeValue,
  replaceAtCoordinates,
  noEchoLeavesOf,
  observedMaskedLeavesOf,
  maskOffTemplateEchoes,
  isMarkedCoordinate,
  pathCrossesDottedKey,
  SECRET_MASK,
  isUncertifiedBaselineMaskPosition,
  type RecordedSecretValues,
  redactForState,
  isSingleDynamicReferenceToken as isWholeDynamicReference,
  hasMaskableValues,
  maskSecretsInText,
  maskedLeafCoordinatesOf,
  maskObservedAtCoordinates,
  maskReadbackAtCoordinates,
  valueAtCoordinate,
  maskAtCoordinates,
} from '../../../deployment/secret-redaction.js';
import type { ResourceState } from '../../../types/state.js';
import {
  derivedSecretLeavesOf,
  unlistedMaskedLeavesOf,
} from '../../../deployment/secret-redaction/derived-secret-leaves.js';
import { maskedPropertyFingerprint } from '../../../deployment/masked-property-fingerprints.js';
import { RENDERED_DEFINITION_KEYS } from '../../../deployment/secret-redaction/redact-path/definition.js';
import {
  withDocumentsMasked,
  secretReferenceTest,
} from '../../../deployment/secret-redaction/off-template-echo.js';
import { maskRenderedDefinition } from '../../../deployment/secret-redaction/rendered-definition.js';
import type { SecretPathSet } from './secret-resolution.js';

export { recordedLiteralsAt, restoreRecordedLiterals };

export function noEchoPathsClause(record: ResourceState | undefined): string {
  return pathsClause(record && unreadPositionsOf(record, noEchoLeavesOf(record) ?? []));
}

export function maskedEchoPathsClause(record: ResourceState | undefined): string {
  return pathsClause(record === undefined ? undefined : observedMaskedLeavesOf(record));
}

/** AWS returns a state machine's definition text parsed, under another name. */
function withReadBackSpelling(
  record: Pick<ResourceState, 'resourceType' | 'properties'>,
  marked: readonly (readonly (string | number)[])[]
): (readonly (string | number)[])[] {
  const sent = ['DefinitionString', 'DefinitionSubstitutions'];
  const respelled =
    record.resourceType === 'AWS::StepFunctions::StateMachine' &&
    marked.some(([key]) => sent.includes(String(key))) &&
    // A mask may then stand for a reference cdkd failed to position, which is another cause.
    ![...sent, 'Definition'].some((key) => valueMentionsDynamicReference(record.properties?.[key]));
  return respelled ? [...marked, ['Definition']] : [...marked];
}

/** `marked` as the snapshot masks them: in a list cdkd could not pair, that can be more. */
function unreadPositionsOf(
  record: ResourceState,
  marked: readonly (readonly (string | number)[])[]
): (string | number)[][] {
  const observed = record.observedProperties && driftBaselineOf(record);
  const out = new Map<string, (string | number)[]>();
  const add = (path: readonly (string | number)[]): void => {
    out.set(JSON.stringify(path), [...path]);
  };
  const addMasked = (value: unknown, path: (string | number)[]): void => {
    if (isWhollyMask(value)) add(path);
    else if (Array.isArray(value)) value.forEach((item, i) => addMasked(item, [...path, i]));
    else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) addMasked(child, [...path, key]);
    }
  };
  for (const leaf of withReadBackSpelling(record, marked)) {
    const index = leaf.findIndex((segment) => typeof segment === 'number');
    const list = index < 0 ? leaf : leaf.slice(0, index);
    const value = observed && valueAtCoordinate(observed, list);
    const isRespelling = !marked.includes(leaf);
    if ((index >= 0 || isRespelling) && holdsMaskLeaf(value)) addMasked(value, [...list]);
    else if (!isRespelling) add(leaf);
  }
  return [...out.values()];
}

function pathsClause(marked: readonly (readonly (string | number)[])[] | undefined): string {
  if (marked === undefined || marked.length === 0) return '';
  const paths = marked.map((coordinate) =>
    coordinate
      .map((segment, i) =>
        typeof segment === 'number' ? `[${segment}]` : i === 0 ? segment : `.${segment}`
      )
      .join('')
  );
  return ` at ${paths.map((path) => displaySafe(path)).join(', ')}`;
}

export function revertPathSegments(path: string): (string | number)[] {
  const segments: (string | number)[] = [];
  for (const part of path.split('.')) {
    const match = /^([^[]*)((?:\[\d+\])*)$/.exec(part);
    if (match === null) {
      segments.push(part);
      continue;
    }
    if (match[1] !== '') segments.push(match[1]!);
    for (const index of match[2]!.matchAll(/\[(\d+)\]/g)) segments.push(Number(index[1]));
  }
  return segments;
}

/** Runs on comparison values, before redactDriftChanges. */
export function partitionNoEchoParameterChanges(
  changes: PropertyDrift[],
  record: ResourceState,
  baseline: Record<string, unknown>
): { kept: PropertyDrift[]; noEchoParameterPaths: string[] } {
  const { kept, paths } = partitionMarkedMaskChanges(
    changes,
    withReadBackSpelling(record, noEchoLeavesOf(record) ?? []),
    record.properties ?? {},
    baseline
  );
  return { kept, noEchoParameterPaths: paths };
}

export function partitionDerivedSecretChanges(
  changes: PropertyDrift[],
  record: ResourceState,
  baseline: Record<string, unknown>
): { kept: PropertyDrift[]; derivedSecretPaths: string[] } {
  const properties = record.properties ?? {};
  const listed = withReadBackSpelling(record, derivedSecretLeavesOf(record) ?? []);
  const first = partitionMarkedMaskChanges(changes, listed, properties, baseline);
  const unlisted = unlistedMasksOf(record);
  if (unlisted.length === 0) return { kept: first.kept, derivedSecretPaths: first.paths };
  const uncertified = first.kept.filter((c) => masksAReference(properties, baseline, c.path));
  const second = partitionMarkedMaskChanges(
    first.kept.filter((change) => !uncertified.includes(change)),
    [...listed, ...unlisted],
    properties,
    baseline
  );
  return {
    kept: first.kept.filter((c) => uncertified.includes(c) || second.kept.includes(c)),
    derivedSecretPaths: [...first.paths, ...second.paths],
  };
}

/** Whether the baseline is masked where `properties` hold a readable reference at or below `path`. */
function masksAReference(
  properties: Record<string, unknown>,
  baseline: Record<string, unknown>,
  path: string
): boolean {
  if (pathCrossesDottedKey(properties, path) || pathCrossesDottedKey(baseline, path)) return false;
  const coordinate = path.split('.');
  const recorded = valueAtCoordinate(properties, coordinate);
  return (
    recorded !== undefined &&
    maskedLeafCoordinatesOf(valueAtCoordinate(baseline, coordinate)).some((leaf) => {
      const at = leaf.length === 0 ? recorded : valueAtCoordinate(recorded, leaf);
      return typeof at === 'string' && valueMentionsDynamicReference(at);
    })
  );
}

/**
 * Positions an older cdkd masked without listing them. A fingerprint of the recorded value itself
 * means the template spells that `***`, so it is compared, as is a mask with no fingerprint.
 */
function unlistedMasksOf(record: ResourceState): (string | number)[][] {
  const fingerprints: unknown = record.maskedPropertyFingerprints;
  if (fingerprints === null || typeof fingerprints !== 'object') return [];
  const byProperty = fingerprints as Record<string, unknown>;
  return unlistedMaskedLeavesOf(record).filter(([key]) => {
    const name = String(key);
    return (
      Object.hasOwn(byProperty, name) &&
      byProperty[name] !== maskedPropertyFingerprint(record.properties[name])
    );
  });
}

function derivedSecretCoordinatesOf(record: ResourceState): (string | number)[][] {
  return [
    ...(derivedSecretLeavesOf(record) ?? []).map((coordinate) => [...coordinate]),
    ...unlistedMasksOf(record),
  ];
}

export function derivedSecretPathsClause(record: ResourceState | undefined): string {
  return pathsClause(record && unreadPositionsOf(record, derivedSecretCoordinatesOf(record)));
}

/** `*` for a masked or live scalar; lists as sets, since masked items have no order to compare. */
function shapeOf(value: unknown, isLive: boolean): string {
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => shapeOf(item, isLive))
      .sort()
      .join()}]`;
  }
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'object' && hasPlainPrototype(value)) {
    const members = Object.entries(value).filter(([, member]) => member !== undefined);
    return `{${members
      .map(([key, member]) => `${JSON.stringify(key)}:${shapeOf(member, isLive)}`)
      .sort()
      .join()}}`;
  }
  return isLive || isMaskLeaf(value) ? '*' : JSON.stringify(value);
}

/**
 * Compares the read itself with the record: the steps before a comparison drop defaults and respell
 * values on the live side only, as the recorded one is masked.
 */
function isReadAsRecorded(
  change: PropertyDrift,
  marked: readonly (readonly (string | number)[])[],
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): boolean {
  if (change.stateValue !== undefined && !holdsMaskLeaf(change.stateValue)) return false;
  const at = segmentsOf(change, marked);
  if (!at || !marked.some((leaf) => leaf.every((segment, i) => segment === at[i]))) return false;
  const recorded = valueAtCoordinate(baseline, at);
  return (
    holdsMaskLeaf(recorded) &&
    shapeOf(recorded, false) === shapeOf(valueAtCoordinate(aws, at), true)
  );
}

export function partitionMaskedEchoChanges(
  changes: PropertyDrift[],
  record: ResourceState,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): { kept: PropertyDrift[]; maskedEchoPaths: string[] } {
  const marked = observedMaskedLeavesOf(record) ?? [];
  const asRecorded = changes.filter((change) => isReadAsRecorded(change, marked, baseline, aws));
  const { kept, paths } = partitionMarkedMaskChanges(
    changes.filter((change) => !asRecorded.includes(change)),
    marked,
    record.properties ?? {},
    baseline,
    true
  );
  return { kept, maskedEchoPaths: [...asRecorded.map(({ path }) => path), ...paths] };
}

/** The position of a change at or above a marked one, or below one, which covers all it holds. */
function segmentsOf(
  { path, keys = path.split('.') }: PropertyDrift,
  marked: readonly (readonly (string | number)[])[]
): (string | number)[] | undefined {
  for (const leaf of marked) {
    let spelled = '';
    for (let k = 0; k < leaf.length; k++) {
      const segment = leaf[k]!;
      if (typeof segment === 'number') break;
      spelled = k === 0 ? segment : `${spelled}.${segment}`;
      if (spelled === path) return leaf.slice(0, k + 1) as (string | number)[];
    }
    if (leaf.length < keys.length && leaf.every((segment, i) => segment === keys[i])) {
      return [...keys];
    }
  }
  return undefined;
}

function partitionMarkedMaskChanges(
  changes: PropertyDrift[],
  marked: readonly (readonly (string | number)[])[] | undefined,
  properties: Record<string, unknown>,
  baseline: Record<string, unknown>,
  bySegments = false
): { kept: PropertyDrift[]; paths: string[] } {
  if (marked === undefined || marked.length === 0) {
    return { kept: changes, paths: [] };
  }
  // An ancestor counts as marked: an unpairable list is masked whole.
  const isMarked = (coordinate: readonly (string | number)[]): boolean =>
    isMarkedCoordinate(coordinate, marked) ||
    marked.some(
      (leaf) =>
        leaf.length > coordinate.length &&
        coordinate.every((segment, i) => String(segment) === String(leaf[i]))
    );
  const isWithinMarked = (coordinate: readonly (string | number)[]): boolean =>
    marked.some(
      (leaf) =>
        leaf.length <= coordinate.length &&
        leaf.every((segment, i) => String(segment) === String(coordinate[i]))
    );
  const kept: PropertyDrift[] = [];
  const paths: string[] = [];
  for (const change of changes) {
    const segmented = bySegments ? segmentsOf(change, marked) : undefined;
    const coordinate: (string | number)[] = segmented ?? change.path.split('.');
    const touchesMarked =
      segmented !== undefined ||
      (!bySegments &&
        marked.some((leaf) => {
          const n = Math.min(leaf.length, coordinate.length);
          for (let i = 0; i < n; i++) if (leaf[i] !== coordinate[i]) return false;
          return true;
        }));
    // Masks hide each text, not how many there are: an item or a key added below an entry is drift.
    const hasShape =
      segmented !== undefined &&
      // A whole value masked as one text at the entry itself has no shape to compare.
      isWithinMarked(isMaskLeaf(change.stateValue) ? segmented.slice(0, -1) : segmented);
    if (
      touchesMarked &&
      holdsMaskLeaf(change.stateValue) &&
      (bySegments ||
        (!pathCrossesDottedKey(properties, change.path) &&
          !pathCrossesDottedKey(baseline, change.path))) &&
      equalModuloMarkedMask(
        change.stateValue,
        change.awsValue,
        SECRET_MASK,
        coordinate,
        hasShape ? () => false : isMarked,
        isWithinMarked
      )
    ) {
      paths.push(change.path);
      continue;
    }
    kept.push(change);
  }
  return { kept, paths };
}

/**
 * Before the permanent causes: `driftBaselineOf` hid a snapshot that nothing proves free of a
 * secret, which a deploy of the resource replaces.
 */
export function partitionHiddenDefinitionChanges(
  changes: PropertyDrift[],
  record: ResourceState
): { kept: PropertyDrift[]; hiddenPaths: string[] } {
  const observed = record.observedProperties ?? {};
  const isHidden = ({ path, stateValue, awsValue }: PropertyDrift): boolean =>
    RENDERED_DEFINITION_KEYS.has(path) &&
    isMaskLeaf(stateValue) &&
    observed[path] !== undefined &&
    observed[path] !== stateValue &&
    awsValue !== undefined &&
    awsValue !== null;
  return {
    kept: changes.filter((change) => !isHidden(change)),
    hiddenPaths: changes.filter(isHidden).map(({ path }) => path),
  };
}

/**
 * After the causes that a list of the record explains: what is left is a mask that
 * `replaceUnheldBaselineSecrets` placed where it was not certain.
 */
export function partitionPlacedMaskChanges(
  changes: PropertyDrift[],
  record: ResourceState,
  baseline: Record<string, unknown>
): { kept: PropertyDrift[]; paths: string[] } {
  const properties = record.properties ?? {};
  const placed = maskedLeafCoordinatesOf(record.observedProperties).filter((leaf) =>
    valueMentionsDynamicReference(properties[String(leaf[0])])
  );
  // With a mask of the template at or below it, what the one of the baseline stands for is unclear.
  const isUnclear = ({ path, keys }: PropertyDrift): boolean =>
    holdsMaskLeaf(valueAtCoordinate(properties, keys ?? path.split('.')));
  const { kept, paths } = partitionMarkedMaskChanges(
    changes.filter((change) => !isUnclear(change)),
    placed,
    properties,
    baseline,
    true
  );
  return { kept: changes.filter((change) => isUnclear(change) || kept.includes(change)), paths };
}

/** Must run before redactDriftChanges, which would make the masked-equality test meaningless. */
export function partitionUncertifiedBaselineChanges(
  changes: PropertyDrift[],
  properties: Record<string, unknown>,
  baseline: Record<string, unknown>,
  record?: ResourceState
): { kept: PropertyDrift[]; uncertifiedPaths: string[] } {
  const kept: PropertyDrift[] = [];
  const uncertifiedPaths: string[] = [];
  const maskedKeys = new Set(
    record === undefined ? [] : unlistedMasksOf(record).map(([key]) => String(key))
  );
  for (const change of changes) {
    if (
      holdsMaskLeaf(change.stateValue) &&
      (isUncertifiedBaselineMaskPosition(properties, change.path) ||
        (maskedKeys.has(change.path.split('.', 1)[0]!) &&
          masksAReference(properties, baseline, change.path))) &&
      // A readback-only key containing a dot is invisible to `properties`, so check the baseline
      // for dotted keys too.
      !pathCrossesDottedKey(baseline, change.path) &&
      equalModuloMask(change.stateValue, change.awsValue, SECRET_MASK)
    ) {
      uncertifiedPaths.push(change.path);
      continue;
    }
    kept.push(change);
  }
  return { kept, uncertifiedPaths };
}

function isSecretBearingPath(path: string, secretPaths: SecretPathSet): boolean {
  if (secretPaths.size === 0) return false;
  for (const secretPath of secretPaths) {
    if (
      secretPath === path ||
      secretPath.startsWith(`${path}.`) ||
      path.startsWith(`${secretPath}.`)
    ) {
      return true;
    }
  }
  return false;
}

function isAtOrUnderWriteOnlyPath(
  change: PropertyDrift,
  writeOnlyPaths: ReadonlyArray<readonly string[]>
): boolean {
  const keys = change.keys ?? change.path.split('.');
  return writeOnlyPaths.some(
    (path) =>
      path.length > 0 &&
      path.length <= keys.length &&
      path.every((segment, index) => segment === keys[index])
  );
}

/**
 * At a secret path show only the expression or the mask: a rotated or out-of-band secret matches
 * no recorded value. null/undefined disclose nothing.
 */
function redactDriftValue(
  value: unknown,
  secrets: RecordedSecretValues,
  secretBearing: boolean,
  recordedLiterals: RecordedLiterals = { literals: new Set(), spellings: new Set() }
): unknown {
  const redacted = redactForState(value, { provenance: 'value-scan', secrets: secrets });
  if (!secretBearing) return restoreRecordedLiterals(value, redacted, recordedLiterals);
  if (redacted === undefined || redacted === null) return redacted;
  if (typeof redacted === 'string' && isWholeDynamicReference(redacted)) return redacted;
  return SECRET_MASK;
}

/**
 * Shared by the --accept write and its plan so they cannot disagree. A masked path is refused too:
 * writing it would create or insert a `***` key.
 */
export function acceptRefusalReason(
  change: PropertyDrift,
  maskedPaths: SecretPathSet
): string | undefined {
  if (!maskedPaths.has(change.path)) return undefined;
  if (mentionsMask(change.path)) {
    return (
      'its property NAME may carry a secret value, so cdkd cannot name the key to write — and no ' +
      'redaction pass can clear it either, since they all walk values and never keys. If that ' +
      'name holds a secret, ROTATE the secret; that is the only remedy'
    );
  }
  if (change.awsValue === undefined) {
    return (
      'AWS no longer reports it, and accepting an absence DELETES the key — which at or above ' +
      'a secret dynamic reference would erase the reference out of cdkd state. Use --revert to ' +
      'push it back, or re-deploy'
    );
  }
  if (isMaskLeaf(change.stateValue)) {
    return (
      'the value that belongs at this position is unknown to cdkd — the baseline holds only the ' +
      'redaction mask, so accepting would write AWS-held plaintext over a deliberate redaction. ' +
      'Where cdkd wrote that mask because it could not pair the readback with a secret reference, ' +
      'a deploy that CHANGES this resource re-captures the baseline, and a deploy that changes ' +
      'nothing replaces the mask only when the resource still reads back as its baseline ' +
      "records, the resource's own secret reference resolves to the value AWS holds there, and " +
      "nothing in the resource's recorded properties is masked. " +
      'Where the mask stands for a NoEcho custom-resource value or for the Fn::Base64 ' +
      'encoding of a secret value, cdkd never records the value, so no deploy replaces the mask'
    );
  }
  if (!valueMentionsDynamicReference(change.stateValue)) {
    return (
      'cdkd cannot tell whether it shows the value of a secret dynamic reference, or a secret of ' +
      'this property that moved'
    );
  }
  return (
    'it carries a secret dynamic reference and the value AWS currently holds is not the one ' +
    'the reference resolves to'
  );
}

/** redactSecretsForState never walks object keys, so secrets in the path are masked separately. */
export function redactDriftChanges(
  changes: PropertyDrift[],
  secrets: RecordedSecretValues,
  secretPaths: SecretPathSet,
  maskPaths: SecretPathSet,
  // The record's `properties`, never `observedProperties`.
  recordedProperties: Record<string, unknown> = {},
  writeOnlyPaths: ReadonlyArray<readonly string[]> = [],
  /** What of AWS may show a secret where the record is public: a value, or a key of the path. */
  mayShow: {
    readonly value: (change: PropertyDrift) => boolean;
    /** The same of the recorded side. */
    readonly state?: (change: PropertyDrift) => boolean;
    readonly key: (change: PropertyDrift, key: string) => boolean;
  } = { value: () => false, key: () => false }
): { changes: PropertyDrift[]; maskedPaths: SecretPathSet } {
  // A NoEcho-only stack has no dynamic references, so masked state values must also defeat this
  // early return.
  if (
    // Not `size`: after a failed resolution the map is empty but its log-only needles still mask.
    !hasMaskableValues(secrets) &&
    secretPaths.size === 0 &&
    maskPaths.size === 0 &&
    !changes.some(
      (change) =>
        holdsMaskLeaf(change.stateValue) || mayShow.state?.(change) || mayShow.value(change)
    )
  ) {
    return { changes, maskedPaths: new Set<string>() };
  }
  // Returned rather than re-derived from `***`, which can be a real property value.
  const maskedPaths = new Set<string>();
  const redacted: PropertyDrift[] = [];
  for (const change of changes) {
    const keys = change.keys ?? change.path.split('.');
    const strayAt = keys.findIndex((key, i) => i > 0 && mayShow.key(change, key));
    const maskedPath = maskSecretsInText(
      strayAt < 0 ? change.path : [...keys.slice(0, strayAt), SECRET_MASK].join('.'),
      secrets
    );
    const positionIsSecret =
      isSecretBearingPath(change.path, secretPaths) ||
      // Keep maskPaths out of secretPaths, whose exact-leaf match licenses dropping a change.
      isSecretBearingPath(change.path, maskPaths);
    const nameCarriesSecret = maskedPath !== change.path;
    // The mask can sit anywhere inside the value (arrays are not descended), so do not compare
    // with `===`.
    const stateValueIsMask = holdsMaskLeaf(change.stateValue);
    const secretBearing = positionIsSecret || nameCarriesSecret || stateValueIsMask;
    // AWS never returns a write-only secret, so its absence is not drift; a readable one that
    // came back absent was removed, and is reported.
    if (
      change.awsValue === undefined &&
      secretPaths.has(change.path) &&
      isAtOrUnderWriteOnlyPath(change, writeOnlyPaths)
    ) {
      continue;
    }
    const literals = recordedLiteralsAt(recordedProperties, change.path);
    const stateValue = redactDriftValue(
      change.stateValue,
      secrets,
      secretBearing || mayShow.state?.(change) === true,
      literals
    );
    const stray = mayShow.value(change);
    const awsValue = redactDriftValue(change.awsValue, secrets, secretBearing || stray, literals);
    if (
      maskedPath !== change.path ||
      ((secretBearing || stray) && isMaskLeaf(awsValue)) ||
      // A vanished subtree at or above a secret is drift, but --accept would delete its
      // `{{resolve:...}}` reference.
      (secretBearing && change.awsValue === undefined)
    ) {
      maskedPaths.add(maskedPath);
    }
    // A masked path's `keys` would carry the secret key name in the clear.
    redacted.push(
      change.keys !== undefined && maskedPath === change.path
        ? { path: maskedPath, keys: change.keys, stateValue, awsValue }
        : { path: maskedPath, stateValue, awsValue }
    );
  }
  return { changes: redacted, maskedPaths };
}

/** A declared key the capture could not read is compared with what the template sent. */
function withDeclaredForUnread(record: ResourceState): Record<string, unknown> {
  const observed = record.observedProperties ?? {};
  const properties = record.properties ?? {};
  const keys = unreadAtCaptureOf(record).filter((key) => Object.hasOwn(properties, key));
  return keys.length === 0
    ? observed
    : { ...observed, ...Object.fromEntries(keys.map((key) => [key, properties[key]])) };
}

/**
 * Older captures erased Method response status codes; fall back to the recorded template, never to
 * today's AWS read.
 */
export function driftBaselineOf(record: ResourceState): Record<string, unknown> {
  if (record.observedProperties === undefined) return record.properties ?? {};
  const properties = record.properties ?? {};
  const evidence = {
    isSecretReference: secretReferenceTest(),
    proof: record.provenDefinitionHash,
  };
  const { bag: observed } = maskRenderedDefinition(
    withDocumentsMasked(withDeclaredForUnread(record), properties, evidence),
    properties,
    evidence
  );
  if (record.resourceType !== 'AWS::ApiGateway::Method') return observed;
  const marked = noEchoLeavesOf(record);
  if (!marked?.length) return observed;
  let baseline = observed;
  for (const path of METHOD_RESPONSE_PATHS) {
    const original = valueAtCoordinate(observed, path);
    if (!Array.isArray(original) || !isWhollyMask(original)) continue;
    const under = (leaf: readonly (string | number)[]) => path.every((key, i) => key === leaf[i]);
    const leaves = marked.filter(under);
    if (!leaves.length || observedMaskedLeavesOf(record)?.some(under)) continue;
    const declared = valueAtCoordinate(record.properties, path);
    if (
      !Array.isArray(declared) ||
      readbackIdentityKeyFor(declared, declared, ['StatusCode']) !== 'StatusCode' ||
      !leaves.every((leaf) => isWhollyMask(valueAtCoordinate(record.properties, leaf))) ||
      canonicalJson(original.map(canonicalJson).sort()) !==
        canonicalJson(declared.map((item) => canonicalJson(maskWholeValue(item))).sort())
    )
      continue;
    baseline = replaceAtCoordinates(baseline, [{ coordinate: path, value: declared }]);
  }
  return baseline;
}

/** @internal Exported for its unit tests. */
export function maskMarkedNoEchoBaseline(
  baseline: Record<string, unknown>,
  record: ResourceState,
  observed: boolean,
  live?: Record<string, unknown>
): Record<string, unknown> {
  const marked = noEchoLeavesOf(record) ?? [];
  // A pre-v11 record names no coordinate for a value held only as `***`, so include every masked
  // leaf of `properties`.
  if (observed) {
    const coordinates = [...marked, ...maskedLeafCoordinatesOf(record.properties ?? {})];
    const positioned =
      coordinates.length === 0
        ? baseline
        : maskObservedAtCoordinates(
            baseline,
            record.properties ?? {},
            coordinates,
            record.resourceType
          );
    const named = observedMaskedLeavesOf(record) ?? [];
    // Use only the learned coordinates; the bag written stays `positioned`.
    const learnedLeaves =
      live === undefined || named.length === 0
        ? []
        : maskOffTemplateEchoes({
            bag: positioned,
            readback: live,
            properties: record.properties ?? {},
            noEchoLeaves: record.noEchoLeaves,
            physicalId: record.physicalId,
          }).leaves;
    const valueMasked = maskAtCoordinates(positioned, learnedLeaves);
    const byIndex = maskAtCoordinates(valueMasked, named);
    const echoes = named.map((coordinate) => {
      const list = coordinate.findIndex((segment) => typeof segment === 'number');
      if (list < 0) return coordinate;
      const path = coordinate.slice(0, list);
      const recorded = valueAtCoordinate(record.observedProperties, path);
      if (JSON.stringify(valueAtCoordinate(byIndex, path)) === JSON.stringify(recorded)) {
        return coordinate;
      }
      const maskedByValue = learnedLeaves.some(
        (leaf) => leaf.length > path.length && path.every((segment, i) => segment === leaf[i])
      );
      return maskedByValue ? undefined : path;
    });
    const remaining = echoes.filter((c): c is (string | number)[] => c !== undefined);
    return maskAtCoordinates(valueMasked, remaining);
  }
  if (marked.length === 0) return baseline;
  // A replaced list is in AWS's order, so pair it by identity field, not by index.
  const recorded = record.properties ?? {};
  const listPathOf = (
    coordinate: readonly (string | number)[]
  ): (string | number)[] | undefined => {
    const list = coordinate.findIndex((segment) => typeof segment === 'number');
    return list < 0 ? undefined : coordinate.slice(0, list);
  };
  const replaced = marked.filter((coordinate) => {
    const path = listPathOf(coordinate);
    if (path === undefined) return false;
    // Mask every marked coordinate under the list on both sides, or two marked elements read as a
    // replaced list.
    const underList = marked.filter(
      (other) => other.length > path.length && path.every((segment, i) => segment === other[i])
    );
    return (
      JSON.stringify(valueAtCoordinate(maskAtCoordinates(baseline, underList), path)) !==
      JSON.stringify(valueAtCoordinate(maskAtCoordinates(recorded, underList), path))
    );
  });
  const byIndex = maskAtCoordinates(
    baseline,
    marked.filter((coordinate) => !replaced.includes(coordinate))
  );
  if (replaced.length === 0) return byIndex;
  return maskReadbackAtCoordinates(byIndex, recorded, replaced, record.resourceType);
}
