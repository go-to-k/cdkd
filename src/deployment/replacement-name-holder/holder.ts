import {
  alternateNamePropertiesFor,
  fallbackNamePathFor,
} from '../../provisioning/resource-name.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import { generateResourceNameWithFallback } from '../../provisioning/resource-name.js';
import { displayIdent, STACK_REF_MAX_CODE_POINTS } from '../../utils/display-safe.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import {
  type Renderer,
  type Voice,
  type ReverseReplacementHolderVerdict,
  valueAt,
  heldAt,
  unproven,
  dnsFold,
  elsewhere,
  zoneIdFold,
  HOLDS,
  holderIdNames,
  nestedNameIdNames,
  ROLLBACK_VOICE,
  renderer,
  SHARED_NAME_SPACES,
  RECORD_SET,
  nameKeyFor,
  reverseReplacementNameKeyKind,
  sentIdentifierIs,
  unreadableAt,
  DERIVED_GENERATED_NAMES,
  isArn,
  DEPLOY_VOICE,
} from './holder-probe.js';
import {
  ASCII_CASE_INSENSITIVE_NAME_TYPES,
  CASE_INSENSITIVE_NAME_TYPES,
  NO_PHYSICAL_ID_NAME_PROOF,
  ownEntry,
  SENT_NAME_REWRITTEN,
} from './name-keys.js';
import { reverseReplacementTrustsGeneratedName } from './rewritten.js';
import type { ReplacementNameChange } from './deploy-name.js';

function recordSetHolds(
  requested: Record<string, unknown>,
  recorded: Record<string, unknown> | undefined,
  observed: Record<string, unknown> | undefined,
  newPhysicalId: string,
  r: Renderer,
  v: Voice
): ReverseReplacementHolderVerdict {
  const newRecord = `${v.holderRecord} (${r.shown(displayPhysicalId(RECORD_SET, newPhysicalId))})`;
  const wantName = valueAt(requested, ['Name']);
  const wantType = valueAt(requested, ['Type']);
  const haveName = heldAt(recorded, observed, ['Name']).value;
  const haveType = heldAt(recorded, observed, ['Type']).value;
  if (wantName === undefined || wantType === undefined) {
    return unproven(`cdkd cannot read the Name and Type ${v.createdRecord} asked for`);
  }
  const wanted = `${v.create} asked for Name ${r.quoted(wantName)}`;
  if (haveName === undefined || haveType === undefined) {
    return unproven(`${wanted}, and cdkd cannot read the name ${newRecord} holds`);
  }
  if (dnsFold(wantName) !== dnsFold(haveName)) {
    // Route 53 \ddd escapes spell one name two ways, so differing escaped names are undecided.
    return /\\[0-9]{3}/.test(wantName + haveName)
      ? unproven(`${wanted}, and cdkd cannot compare it with the escaped name ${newRecord} holds`)
      : elsewhere(`${wanted}, while ${newRecord} holds Name ${r.quoted(haveName)}`);
  }
  const wantZoneId = valueAt(requested, ['HostedZoneId']);
  const haveZoneId = heldAt(recorded, observed, ['HostedZoneId']).value;
  const wantZoneName = valueAt(requested, ['HostedZoneName']);
  const haveZoneName = heldAt(recorded, observed, ['HostedZoneName']).value;
  const sameZone =
    wantZoneId !== undefined && haveZoneId !== undefined
      ? zoneIdFold(wantZoneId) === zoneIdFold(haveZoneId)
      : wantZoneName !== undefined && haveZoneName !== undefined
        ? dnsFold(wantZoneName) === dnsFold(haveZoneName)
        : undefined;
  if (sameZone === false)
    return elsewhere(`${wanted}, while ${newRecord} is in another hosted zone`);
  if (sameZone === undefined) {
    return unproven(
      `${wanted}, and cdkd cannot tell whether ${newRecord} is in the same hosted zone`
    );
  }
  const wantSet = valueAt(requested, ['SetIdentifier']);
  const haveSet = heldAt(recorded, observed, ['SetIdentifier']).value;
  const wantCname = wantType.toUpperCase() === 'CNAME';
  const haveCname = haveType.toUpperCase() === 'CNAME';
  // A CNAME conflicts with any non-CNAME of its name; two CNAMEs coexist under different
  // SetIdentifiers.
  if (wantCname !== haveCname) return HOLDS;
  if (wantType.toUpperCase() !== haveType.toUpperCase()) {
    return elsewhere(
      `${wanted} of Type ${r.quoted(wantType)}, while ${newRecord} is a ${r.quoted(haveType)} ` +
        `record of that name`
    );
  }
  if ((wantSet === undefined) !== (haveSet === undefined)) {
    return unproven(
      `${wanted}, and only one of the two records carries a SetIdentifier, so cdkd cannot ` +
        `tell whether ${newRecord} holds it`
    );
  }
  return wantSet === haveSet
    ? HOLDS
    : elsewhere(`${wanted}, while ${newRecord} is a different record set of that name`);
}

function pathValue(bag: Record<string, unknown> | undefined, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const segment of path) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

function rewrittenNameHolds(
  input: {
    requested: Record<string, unknown>;
    physicalId: string;
    logicalId?: unknown;
    oldResourceType: string;
    mask?: ((value: string) => string) | undefined;
  },
  rewrite: { readonly property: string; readonly maxLength: number },
  viaCloudControl: boolean,
  labels: string,
  newResource: string,
  r: Renderer,
  v: Voice
): ReverseReplacementHolderVerdict {
  const declared = valueAt(input.requested, [rewrite.property]);
  const logicalId =
    typeof input.logicalId === 'string' && input.logicalId !== '' ? input.logicalId : undefined;
  if (declared === undefined && (viaCloudControl || logicalId === undefined)) {
    return unproven(
      `${v.create} named no ${labels}, and cdkd cannot derive the name its provider generates, ` +
        `so it cannot show that ${newResource} holds it`
    );
  }
  const sent = viaCloudControl
    ? (declared as string)
    : generateResourceNameWithFallback(declared, logicalId ?? '', {
        maxLength: rewrite.maxLength,
      });
  if (sent === '') {
    return unproven(
      `the name ${v.create} sends for ${labels} is empty, so cdkd cannot show that ` +
        `${newResource} holds it`
    );
  }
  // A masker may miss a rewritten secret: never show the derived spelling of a masked value.
  const secretDerived =
    declared !== undefined && (input.mask ?? ((value) => value))(declared) !== declared;
  const prop = r.shown(rewrite.property);
  const wanted =
    declared === undefined
      ? `${v.create} named no ${labels}, and its provider generates ${prop} ${r.quoted(sent)} here`
      : viaCloudControl
        ? `${v.create} asked for ${prop} ${r.quoted(declared)}`
        : secretDerived
          ? `${v.create} asked for ${prop} ${r.quoted(declared)}, which its provider rewrites before ` +
            `sending it`
          : `${v.create} asked for ${prop} ${r.quoted(declared)}, which its provider sends as ` +
            `${r.quoted(sent)} here`;
  const fold = CASE_INSENSITIVE_NAME_TYPES.has(input.oldResourceType)
    ? (value: string): string => value.toLowerCase()
    : (value: string): string => value;
  if (input.physicalId !== '' && holderIdNames(fold(input.physicalId), fold(sent))) return HOLDS;
  return unproven(
    // No apostrophes in a diagnosis: beside JSON-quoted names, an odd quote breaks pasting.
    `${wanted}, and cdkd cannot show that ${newResource} holds that name (the provider of this ` +
      `type rewrites the names it sends, so a recorded name is no proof)`
  );
}

/**
 * holds:true permits an unasked delete: it must be proven, never fold values that could name two
 * resources.
 */
export function reverseReplacementNewHoldsName(
  input: ReverseReplacementHolderInput
): ReverseReplacementHolderVerdict {
  return holderVerdict(input, ROLLBACK_VOICE);
}

export interface ReverseReplacementHolderInput {
  oldResourceType: string;
  newResourceType: string;
  requested: Record<string, unknown>;
  generated?: Record<string, unknown> | undefined;
  recorded: Record<string, unknown> | undefined;
  observed: Record<string, unknown> | undefined;
  physicalId: string;
  logicalId?: unknown;
  createdVia?: ProvisionedBy | undefined;
  holderVia?: ProvisionedBy | undefined;
  mask?: ((value: string) => string) | undefined;
}

function holderVerdict(
  input: ReverseReplacementHolderInput,
  v: Voice
): ReverseReplacementHolderVerdict {
  const { oldResourceType, newResourceType, requested, recorded, observed, physicalId } = input;
  const r = renderer(input.mask ?? ((value) => value));
  const newResource = `${v.holder} (${r.shown(displayPhysicalId(newResourceType, physicalId))})`;
  if (
    oldResourceType !== newResourceType &&
    !SHARED_NAME_SPACES.some((s) => s.has(oldResourceType) && s.has(newResourceType))
  ) {
    return unproven(
      `${newResource} is of type ${r.shown(newResourceType)}, which cdkd does not know to share ` +
        `a name space with ${r.shown(oldResourceType)}`
    );
  }
  if (oldResourceType === RECORD_SET) {
    return recordSetHolds(requested, recorded, observed, physicalId, r, v);
  }
  const oldKey = nameKeyFor(oldResourceType);
  const newKey = nameKeyFor(newResourceType);
  if (oldKey === undefined || newKey === undefined) {
    if (
      v.identityFallback &&
      input.createdVia === 'cc-api' &&
      input.holderVia === 'cc-api' &&
      reverseReplacementNameKeyKind(oldResourceType) === 'unknown' &&
      sentIdentifierIs(requested, recorded, observed, physicalId)
    ) {
      return HOLDS;
    }
    const legacyRecord =
      v.identityFallback &&
      input.createdVia === 'cc-api' &&
      input.holderVia === undefined &&
      reverseReplacementNameKeyKind(oldResourceType) === 'unknown' &&
      sentIdentifierIs(requested, recorded, observed, physicalId);
    return unproven(
      `cdkd has no name property to compare for a ${r.shown(oldResourceType)}, so it cannot ` +
        `show that ${newResource} holds the colliding name` +
        (legacyRecord
          ? ` (its state record, written by an older cdkd, does not say it was created through ` +
            `Cloud Control, which is what would let its identifier prove it)`
          : '')
    );
  }
  const labels = oldKey.name.map((p) => r.shown(p.join('.'))).join(' / ');
  // The create generates a name in place of an empty one.
  const nestedName = (fallbackNamePathFor(oldResourceType)?.length ?? 0) > 1;
  const unreadable = oldKey.name.find(
    (path) => unreadableAt(requested, path) && !(nestedName && pathValue(requested, path) === '')
  );
  if (unreadable !== undefined) {
    return unproven(
      `the name ${v.create} asked for is ` +
        (pathValue(requested, unreadable) === ''
          ? `empty`
          : `redacted, unresolved or not a string`) +
        `, so cdkd cannot compare it with ${newResource}`
    );
  }
  const rewrite = ownEntry(SENT_NAME_REWRITTEN, oldResourceType);
  if (rewrite !== undefined) {
    return rewrittenNameHolds(
      input,
      rewrite,
      input.createdVia === 'cc-api',
      labels,
      newResource,
      r,
      v
    );
  }
  let generatedName = false;
  let namePath = oldKey.name.find((path) => valueAt(requested, path) !== undefined);
  let wantName = namePath === undefined ? undefined : valueAt(requested, namePath);
  if (
    namePath === undefined &&
    input.generated !== undefined &&
    reverseReplacementTrustsGeneratedName(oldResourceType)
  ) {
    namePath = oldKey.name.find((path) => valueAt(input.generated, path) !== undefined);
    wantName = namePath === undefined ? undefined : valueAt(input.generated, namePath);
    generatedName = wantName !== undefined;
  }
  const derived = ownEntry(DERIVED_GENERATED_NAMES, oldResourceType);
  const derivedName =
    namePath === undefined &&
    v.derivedNames &&
    derived !== undefined &&
    !alternateNamePropertiesFor(oldResourceType).some((p) => input.requested[p] !== undefined) &&
    input.createdVia !== 'cc-api' &&
    typeof input.logicalId === 'string' &&
    input.logicalId !== ''
      ? derived.derive(input.logicalId)
      : '';
  if (derivedName !== '') {
    namePath = oldKey.name[0];
    wantName = derivedName;
    generatedName = true;
  }
  if (namePath === undefined || wantName === undefined) {
    return unproven(
      `${v.create} named no ${labels} (its provider picks one), so cdkd cannot show that ` +
        `${newResource} holds it`
    );
  }
  const wanted = generatedName
    ? `${v.create} named no ${labels}, and the cdkd naming rule generates ` +
      `${r.shown(namePath.join('.'))} ${r.quoted(wantName)} for it`
    : `${v.create} asked for ${r.shown(namePath.join('.'))} ${r.quoted(wantName)}`;
  const asciiFold = ASCII_CASE_INSENSITIVE_NAME_TYPES.has(oldResourceType);
  const inCase = CASE_INSENSITIVE_NAME_TYPES.has(oldResourceType)
    ? (value: string): string => value.toLowerCase()
    : asciiFold
      ? (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase())
      : (value: string): string => value;
  const same = (a: string, b: string): boolean => inCase(a) === inCase(b);
  // The first answering path is the name; if unreadable, a later path must not stand in for it.
  const namePathHeld = newKey.name.find((path) => {
    const h = heldAt(recorded, observed, path);
    return h.value !== undefined || h.unreadable;
  });
  const recordedName = namePathHeld && valueAt(recorded, namePathHeld);
  const observedName = namePathHeld && valueAt(observed, namePathHeld);
  if (
    namePathHeld !== undefined &&
    recordedName !== undefined &&
    observedName !== undefined &&
    !same(recordedName, observedName)
  ) {
    return unproven(
      `${wanted}, and the records of ${newResource} disagree on its ` +
        `${r.shown(namePathHeld.join('.'))} (recorded ${r.quoted(recordedName)}, ` +
        `read back ${r.quoted(observedName)}), so cdkd cannot show which name it holds`
    );
  }
  const haveName =
    namePathHeld === undefined ? undefined : heldAt(recorded, observed, namePathHeld).value;
  const idAnswer = nestedNameIdNames(
    newResourceType,
    physicalId,
    wantName,
    recorded,
    input.holderVia,
    inCase
  );
  const nameHeld =
    (haveName !== undefined && same(haveName, wantName)) ||
    (physicalId !== '' &&
      !NO_PHYSICAL_ID_NAME_PROOF.has(newResourceType) &&
      // In a block, a readable name decides over the id.
      !(nestedName && haveName !== undefined) &&
      (idAnswer === undefined
        ? holderIdNames(inCase(physicalId), inCase(wantName))
        : idAnswer === true));
  if (!nameHeld) {
    return haveName !== undefined && !generatedName
      ? elsewhere(`${wanted}, while ${newResource} holds ${r.quoted(haveName)}`)
      : unproven(`${wanted}, and cdkd cannot show that ${newResource} holds that name`);
  }
  for (const [i, path] of (oldKey.scope ?? []).entries()) {
    const label = r.shown(path.join('.'));
    const wantRaw = valueAt(requested, path);
    const have = heldAt(recorded, observed, path);
    if ((wantRaw === undefined && unreadableAt(requested, path)) || have.unreadable) {
      return unproven(`${wanted}, and cdkd cannot read the ${label} that places it`);
    }
    const fallback = oldKey.scopeDefaults?.[i];
    const want = wantRaw ?? fallback;
    const got = have.value ?? fallback;
    if (want === undefined && got === undefined) continue;
    if (want === undefined || got === undefined) {
      return unproven(`${wanted}, and cdkd cannot show that ${newResource} shares its ${label}`);
    }
    if (want === got) continue;
    if (isArn(want) !== isArn(got)) {
      return unproven(
        `${wanted}, and cdkd cannot tell whether ${label} ${r.quoted(got)} is ${r.quoted(want)}`
      );
    }
    return elsewhere(
      `${wanted}, while ${newResource} is under ${label} ${r.quoted(got)}, not ${r.quoted(want)}`
    );
  }
  return HOLDS;
}

/**
 * Delete-first only on holds:true. Call in the create's own async scope (derived names depend on
 * it).
 */
export function replacementOldHoldsSentName(input: {
  createType: string;
  holderType: string;
  requested: Record<string, unknown>;
  generated?: Record<string, unknown> | undefined;
  recorded: Record<string, unknown> | undefined;
  observed: Record<string, unknown> | undefined;
  physicalId: string;
  logicalId?: unknown;
  createdVia?: ProvisionedBy | undefined;
  holderVia?: ProvisionedBy | undefined;
  mask?: ((value: string) => string) | undefined;
}): ReverseReplacementHolderVerdict {
  return holderVerdict(
    {
      oldResourceType: input.createType,
      newResourceType: input.holderType,
      requested: input.requested,
      generated: input.generated,
      recorded: input.recorded,
      observed: input.observed,
      physicalId: input.physicalId,
      logicalId: input.logicalId,
      createdVia: input.createdVia,
      holderVia: input.holderVia,
      mask: input.mask,
    },
    DEPLOY_VOICE
  );
}

/**
 * Never put a non-plain value inside quotes: the message is pasteable and $( ) or backticks would
 * run.
 */
export function renderNameHeldElsewhere(
  change: ReplacementNameChange,
  oldResourceType: string
): string {
  const property = change.property;
  const desiredPlain = isPlainName(change.desiredName);
  const asksFor = desiredPlain
    ? `asks for ${property} "${change.desiredName}"`
    : `asks for a name (${property}) that is not a plain identifier`;
  const heldProperty = change.heldProperty ?? property;
  const held =
    change.heldName === undefined
      ? `does not hold that name`
      : isPlainName(change.heldName)
        ? `holds ${heldProperty} "${change.heldName}"`
        : `holds a name (${heldProperty}) that is not a plain identifier`;
  const replaced =
    change.physicalId === ''
      ? 'the resource being replaced, which has no recorded id,'
      : isPlainName(change.physicalId)
        ? `the resource being replaced (${displayPhysicalId(oldResourceType, change.physicalId)})`
        : 'the resource being replaced, whose recorded id is not a plain identifier,';
  return (
    `The replacement ${asksFor}, but ${replaced} ${held} — so ` +
    `${desiredPlain ? `"${change.desiredName}"` : 'the requested name'} is held by ANOTHER existing ` +
    `resource, not by the one being replaced, and deleting the old resource first cannot free it`
  );
}

/** Test whitespace first so displayIdent's own truncated output never passes as plain. */
export function isPlainName(value: string): boolean {
  return (
    !/\s/.test(value) && displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }) === value
  );
}
