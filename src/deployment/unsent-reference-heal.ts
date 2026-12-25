/**
 * Before references held by a parameter or a mapping were resolved, a property reading one sent
 * the reference text itself, and a record of that is spelled like a correct one.
 */
import { isDeepStrictEqual } from 'node:util';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { injectiveKey } from '../state/record-keys.js';
import { withUnsettledProperties } from '../state/unsettled-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import {
  isReadableBag,
  type ReferenceProvenance,
  type ResourceChange,
  type ResourceState,
} from '../types/state.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { changesMoreThanNoEcho, secureHeldKeys } from './held-noecho-references.js';
import {
  declaresParameter,
  parameterKeepsReferenceText,
} from './intrinsic-resolver/held-references.js';
import {
  maskedPropertyFingerprint,
  publicReferenceFingerprint,
} from './masked-property-fingerprints.js';
import {
  droppedReferenceLeaves,
  encodedReferenceLeaves,
  encodedReferencesIn,
  UNKNOWN_TEXT,
  holdsEncodedReference,
  type ReferenceTextSources,
} from './encoded-reference-text.js';
import { SECRET_MASK, valueAtCoordinate } from './secret-redaction.js';
import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { markNonRetryable } from './retryable-errors.js';
import { recordedProvenanceOf, referenceTokensIn } from './reference-provenance-record.js';

type Resolve = (value: unknown) => Promise<unknown>;

export interface UnsentReferenceHealInput {
  resources: Record<string, ResourceState>;
  /** Schema version the records were read at. */
  stateVersion: number | undefined;
  template: CloudFormationTemplate;
  parameters: Readonly<Record<string, unknown>> | undefined;
  conditions: Record<string, boolean> | undefined;
  /** The diff's own resolution: secret references stay text, public ones become values. */
  resolve: Resolve;
  compareProperties: DiffCalculator['compareProperties'];
  isInheritedSecret: (token: string) => boolean;
  inheritedProvenance: ReadonlyMap<string, ReferenceProvenance> | undefined;
  region: string;
  /** What `referenceTextsPassed` gives for the parameters a parent stack passed. */
  passedTexts?: ReadonlyMap<string, unknown> | undefined;
  warn: (line: string) => void;
}

export interface UnsentReferences {
  /** Resources that hold such text, whether this deploy sends the value or only reports it. */
  found: ReadonlySet<string>;
  /** Properties reported, as `logicalId.key`. */
  reported: ReadonlySet<string>;
}

/** The first schema whose records say where each reference was resolved. */
const PROVENANCE_SCHEMA_VERSION = 12;

/** An in-place update of these can stop the resource, so doubt alone does not send one. */
const INTERRUPTED_BY_UPDATES: ReadonlySet<string> = new Set([
  'AWS::EC2::Instance',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
]);

const holdsReference = (value: unknown): boolean => {
  const text = JSON.stringify(value);
  return text?.includes('{{resolve:') === true || holdsEncodedReference(text ?? '');
};

const isAwsText = (value: string): boolean => value.startsWith('AWS::');

/** `direct` was sent as text by an earlier cdkd; it always resolved the other two. */
type ReadKind = 'direct' | 'built' | 'inline';

interface ReferenceRead {
  kind: ReadKind;
  node: unknown;
  /** What the record holds where the read stands. */
  stored: unknown;
}

function referenceReads(
  node: unknown,
  stored: unknown,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined,
  out: ReferenceRead[] = []
): ReferenceRead[] {
  if (typeof node === 'string') {
    if (node.includes('{{resolve:')) out.push({ kind: 'inline', node, stored });
    return out;
  }
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    // A member that resolves to `AWS::NoValue` shifts the rest.
    const aligned = Array.isArray(stored) && stored.length === node.length;
    node.forEach((item, i) =>
      referenceReads(item, aligned ? stored[i] : stored, template, conditions, out)
    );
    return out;
  }
  const record = node as Record<string, unknown>;
  const ref = record['Ref'];
  if (typeof ref === 'string') {
    if (
      !isAwsText(ref) &&
      declaresParameter(template, ref) &&
      !parameterKeepsReferenceText(template, ref)
    ) {
      out.push({ kind: 'direct', node: record, stored });
    }
    return out;
  }
  if (Object.hasOwn(record, 'Fn::FindInMap')) {
    out.push({ kind: 'direct', node: record, stored });
    return out;
  }
  if (Object.hasOwn(record, 'Fn::Join') || Object.hasOwn(record, 'Fn::Sub')) {
    out.push({ kind: 'built', node: record, stored });
    return out;
  }
  const branch = record['Fn::If'];
  if (Array.isArray(branch) && typeof branch[0] === 'string') {
    const verdict = conditions?.[branch[0]];
    if (verdict === undefined) return out;
    return referenceReads(verdict ? branch[1] : branch[2], stored, template, conditions, out);
  }
  const intrinsic = Object.keys(record).some((key) => key.startsWith('Fn::'));
  for (const [key, child] of Object.entries(record)) {
    const at =
      !intrinsic && stored !== null && typeof stored === 'object' && Object.hasOwn(stored, key)
        ? (stored as Record<string, unknown>)[key]
        : stored;
    referenceReads(child, at, template, conditions, out);
  }
  return out;
}

/**
 * Refuses, before anything changes, a custom resource this deploy would call with a secret that a
 * parameter or a mapping refers to. The check of the template's own text cannot see those.
 */
export async function refuseSecretsHeldForCustomResources(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  conditions: Record<string, boolean> | undefined;
  /** NoEcho parameters that hold a reference to a secret. */
  heldNoEcho: ReadonlySet<string>;
  resolve: Resolve;
}): Promise<void> {
  const lines: string[] = [];
  for (const [logicalId, change] of input.changes) {
    const { changeType, resourceType } = change;
    if (changeType !== 'CREATE' && changeType !== 'UPDATE') continue;
    if (!isCustomResourceType(resourceType) || !changesMoreThanNoEcho(change)) continue;
    const properties = input.template.Resources?.[logicalId]?.Properties ?? {};
    const paths = secureHeldKeys(properties, input.heldNoEcho, input.conditions);
    for (const [key, node] of Object.entries(properties)) {
      if (paths.includes(key)) continue;
      for (const read of referenceReads(node, undefined, input.template, input.conditions)) {
        let text: unknown;
        try {
          text = await input.resolve(structuredClone(read.node));
        } catch {
          // The deploy reports it where it resolves the property.
          continue;
        }
        if ([...referenceTokensIn(text)].some(isSecureReference)) {
          paths.push(key);
          break;
        }
      }
    }
    if (paths.length > 0) lines.push(safeMsg`  - ${logicalId}: ${paths.join(', ')}`);
  }
  if (lines.length === 0) return;
  throw markNonRetryable(
    new Error(
      `The following custom resources read a parameter or a mapping that holds a secure dynamic ` +
        `reference ({{resolve:secretsmanager:...}}, {{resolve:ssm-secure:...}}, or {{resolve:ssm:...}} of a SecureString):\n` +
        `${lines.join('\n')}\n\nCloudFormation does not support secure dynamic references in ` +
        `custom resources, so cdkd stops before it changes anything. Pass the secret's name or ` +
        `ARN instead and have the handler read it.`
    )
  );
}

const isSecureReference = (token: string): boolean =>
  token.startsWith('{{resolve:secretsmanager:') || token.startsWith('{{resolve:ssm-secure:');

function withTokensReplaced(value: unknown, by: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const [token, text] of by) out = out.split(token).join(text);
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => withTokensReplaced(item, by));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, withTokensReplaced(child, by)])
    );
  }
  return value;
}

/**
 * For `cdkd diff`, which resolves no secret: marks the tokens a nested stack's row takes out of a
 * parameter or a mapping, as the deploy's own pass does.
 */
export function withTokensThroughParameter(
  provenance: ReadonlyMap<string, ReferenceProvenance> | undefined,
  parameters: unknown,
  passed: ReadonlyMap<string, ReadonlySet<string>>,
  parent: {
    template: CloudFormationTemplate;
    conditions: Record<string, boolean> | undefined;
    isInheritedSecret: (token: string) => boolean;
    inheritedProvenance: ReadonlyMap<string, ReferenceProvenance> | undefined;
  }
): ReadonlyMap<string, ReferenceProvenance> | undefined {
  if (!isReadableBag(parameters)) return provenance;
  const out = new Map(provenance);
  for (const [name, tokens] of passed) {
    const node = (parameters as Record<string, unknown> | undefined)?.[name];
    const reads = referenceReads(node, undefined, parent.template, parent.conditions);
    if (!reads.some((read) => read.kind === 'direct')) continue;
    for (const token of tokens) {
      if (
        parent.isInheritedSecret(token) &&
        parent.inheritedProvenance?.get(token)?.throughParameter !== true
      ) {
        continue;
      }
      out.set(token, { ...out.get(token), throughParameter: true });
    }
  }
  return out.size === 0 ? undefined : out;
}

type Verdict = 'value' | 'text' | 'unknown';

interface HealPass {
  input: UnsentReferenceHealInput;
  /** The references a parameter or a mapping of this template holds. */
  held: ReadonlySet<string>;
  /** Every string of them, which is what an earlier cdkd could have sent. */
  heldTexts: ReadonlySet<string>;
}

interface PropertyOutcome {
  record: ResourceState;
  /** Tokens this property leaves as they are: said once, then recorded as settled. */
  reported: ReadonlySet<string>;
  /** AWS holds text that the ordinary comparison replaces. */
  sent?: true;
  warned?: true;
}

/**
 * Marks what AWS still holds as reference text, so that this deploy sends the value once. What
 * cannot be changed in place is reported instead. Mutates `resources`.
 */
export async function healUnsentReferences(
  input: UnsentReferenceHealInput
): Promise<UnsentReferences> {
  const found = new Set<string>();
  const reportedKeys = new Set<string>();
  let pass: HealPass | undefined;
  for (const [logicalId, before] of Object.entries(input.resources)) {
    const declared = input.template.Resources?.[logicalId];
    if (declared === undefined || declared.Type !== before?.resourceType) continue;
    if (!isReadableBag(before.properties) || !isReadableBag(declared.Properties)) continue;
    const reported = new Set<string>();
    let resolvedBefore: Promise<ReadonlySet<string>> | undefined;
    for (const [key, node] of Object.entries(declared.Properties ?? {})) {
      const stored = (before.properties as Record<string, unknown>)[key];
      if (!holdsReference(stored)) continue;
      const reads = referenceReads(node, stored, input.template, input.conditions);
      if (reads.length === 0) continue;
      pass ??= healPassOf(input);
      const at = input.resources[logicalId];
      try {
        const outcome = await healProperty(pass, {
          logicalId,
          before,
          record: input.resources[logicalId]!,
          key,
          node,
          reads,
          resolvedBefore: () =>
            (resolvedBefore ??= tokensResolvedBefore(input, declared.Properties)),
        });
        input.resources[logicalId] = outcome.record;
        if (outcome.record !== at || outcome.reported.size > 0 || outcome.sent === true) {
          found.add(logicalId);
        }
        if (outcome.warned === true) reportedKeys.add(injectiveKey(logicalId, key));
        for (const token of outcome.reported) reported.add(token);
      } catch {
        // Unresolvable here: the deploy reports it where it sends the property.
      }
    }
    if (reported.size === 0) continue;
    const record = input.resources[logicalId]!;
    const provenance: Record<string, ReferenceProvenance> = { ...record.referenceProvenance };
    for (const token of reported) {
      const region = recordedProvenanceOf(record, token)?.region ?? input.region;
      provenance[token] = { region, throughParameter: true };
    }
    input.resources[logicalId] = { ...record, referenceProvenance: provenance };
  }
  return { found, reported: reportedKeys };
}

function healPassOf(input: UnsentReferenceHealInput): HealPass {
  const sources = [input.parameters ?? {}, input.template.Mappings ?? {}];
  return { input, held: referenceTokensIn(sources), heldTexts: new Set(stringsIn(sources)) };
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value !== null && typeof value === 'object'
    ? Object.values(value).flatMap((child) => stringsIn(child))
    : [];
}

/** What AWS was sent for `token` at a read, as far as the record tells. */
function verdictFor(
  { input, held, heldTexts }: HealPass,
  record: ResourceState,
  token: string,
  read: { direct: boolean; spelled: boolean; resolvedElsewhere: boolean; stored: unknown }
): Verdict {
  const recorded = recordedProvenanceOf(record, token);
  if (recorded?.throughParameter === true) return 'value';
  const wasRead = recorded?.region !== undefined || recorded?.versions !== undefined;
  if (input.isInheritedSecret(token)) {
    if (wasRead) return 'value';
    // An earlier parent handed such text down unresolved, so the child could record no Region.
    if (input.inheritedProvenance?.get(token)?.throughParameter !== true) return 'value';
    return read.direct || recorded !== undefined ? 'text' : 'unknown';
  }
  // One entry stands for every read of the token: where the resource also reads it in a way that
  // was resolved, the entry proves nothing about a direct read.
  if (wasRead) {
    return read.direct && read.resolvedElsewhere ? 'text' : 'value';
  }
  if (read.direct) return 'text';
  // Also what is left where the Region could not be read back, so it proves little about a
  // reference that nothing but the property itself holds.
  if (recorded !== undefined) return read.spelled && !held.has(token) ? 'unknown' : 'text';
  const couldBeSent = stringsIn(read.stored).some(
    (text) => text.includes(token) && heldTexts.has(text)
  );
  return couldBeSent && (input.stateVersion ?? 0) >= PROVENANCE_SCHEMA_VERSION
    ? 'unknown'
    : 'value';
}

async function healProperty(
  pass: HealPass,
  property: {
    logicalId: string;
    before: ResourceState;
    record: ResourceState;
    key: string;
    node: unknown;
    reads: readonly ReferenceRead[];
    resolvedBefore: () => Promise<ReadonlySet<string>>;
  }
): Promise<PropertyOutcome> {
  const { input, held } = pass;
  const { logicalId, before, record, key, node, reads } = property;
  const properties = record.properties as Record<string, unknown>;
  const stored = properties[key];
  const none: ReadonlySet<string> = new Set();
  const unchanged: PropertyOutcome = { record, reported: none };
  const observed = isReadableBag(record.observedProperties)
    ? (record.observedProperties as Record<string, unknown> | undefined)
    : undefined;
  // AWS's own answer: a record imported from CloudFormation holds text AWS never held.
  const awsHoldsText = (tokens: Iterable<string>): boolean => {
    if (observed === undefined || !Object.hasOwn(observed, key)) return true;
    const seen = referenceTokensIn(observed[key]);
    return [...tokens].some((token) => seen.has(token));
  };
  const replacing = async (to: unknown): Promise<boolean> =>
    (
      await input.compareProperties(record.resourceType, properties, { ...properties, [key]: to })
    ).some((change) => change.requiresReplacement);
  // Another leaf that changed replaces the resource, which sends every value.
  const replacedAnyway = async (from: unknown): Promise<boolean> =>
    (
      await input.compareProperties(
        record.resourceType,
        { ...properties, [key]: from },
        { ...properties, [key]: withMasksOf(from, await input.resolve(structuredClone(node))) }
      )
    ).some((change) => change.requiresReplacement);
  // A record keeps the reference of a secret, and the value of a public one.
  const laterEdit = async (): Promise<string> => {
    let holdsSecret = secret.size > 0;
    for (const token of encodedReferencesIn(stored)) {
      holdsSecret ||= !token.startsWith('{{resolve:ssm:') || (await input.resolve(token)) === token;
    }
    if (holdsSecret) {
      return `A later deploy replaces the resource if a parameter that holds a secret is changed to the value itself or to another reference, even one with the same value.`;
    }
    return mentionsMask(stored)
      ? `A later deploy can replace the resource if the parameter is changed to the value itself or to another reference with the same value.`
      : `A later deploy does not replace it for a parameter changed to the value itself, or to another reference with the same value.`;
  };
  const report = async (): Promise<void> =>
    input.warn(
      safeMsg`${logicalId}.${key}: AWS holds the text of a {{resolve:...}} reference instead of its value, because an earlier cdkd sent the text, and this property cannot be changed in place. cdkd leaves the resource as it is. To give it the value, replace the resource, which deletes this one with its data: ${replaceAdvice(logicalId, record)}. ${await laterEdit()}`
    );

  const texts: unknown[] = [];
  const readTokens = new Map<ReferenceRead, ReadonlySet<string>>();
  for (const read of reads) {
    let text: unknown;
    try {
      text = await input.resolve(structuredClone(read.node));
    } catch {
      continue;
    }
    texts.push(text, read.node);
    const literal = referenceTokensIn(read.node);
    const tokens = [...referenceTokensIn(text)].filter(
      (token) => read.kind === 'direct' || literal.has(token) || held.has(token)
    );
    readTokens.set(read, new Set(tokens));
  }
  const secret = new Set([...readTokens.values()].flatMap((tokens) => [...tokens]));

  const certain = new Set<string>();
  const doubted = new Set<string>();
  let onlySpelled = true;
  const resolvedBefore = await property.resolvedBefore();
  for (const [read, tokens] of readTokens) {
    const there = referenceTokensIn(read.stored);
    for (const token of tokens) {
      if (!there.has(token)) continue;
      const spelled = referenceTokensIn(read.node).has(token);
      const verdict = verdictFor(pass, before, token, {
        direct: read.kind === 'direct',
        spelled,
        resolvedElsewhere: resolvedBefore.has(token),
        stored: read.stored,
      });
      if (verdict === 'text') certain.add(token);
      if (verdict === 'unknown') {
        doubted.add(token);
        if (!spelled) onlySpelled = false;
      }
    }
  }

  if (isCustomResourceType(record.resourceType)) {
    const given = new Set([...certain, ...doubted]);
    if (given.size === 0) return unchanged;
    input.warn(
      safeMsg`${logicalId}.${key}: an earlier cdkd gave this custom resource the text of a {{resolve:...}} reference to a secret. cdkd does not send a secret's value to a custom resource, as CloudFormation does not, so it leaves the resource as it is. Pass the secret's name or ARN instead and have the handler read it.`
    );
    return { ...unchanged, reported: given };
  }

  const sources: ReferenceTextSources = {
    template: input.template,
    conditions: input.conditions,
    parameter: (name) => {
      const passed = input.passedTexts?.get(name);
      return passed === undefined || passed === UNKNOWN_TEXT ? input.parameters?.[name] : passed;
    },
    resolve: input.resolve,
  };
  // The ordinary comparison decides those: what AWS holds is no longer what the template asks for.
  const dropped = await droppedReferenceLeaves(node, stored, {
    ...sources,
    resources: input.resources,
    parameter: (name) => input.passedTexts?.get(name) ?? input.parameters?.[name],
  });
  const encodedAt = (await encodedReferenceLeaves(node, stored, sources)).filter(
    (path) => !dropped.some((other) => isDeepStrictEqual(other, path))
  );
  const unsent = [...certain, ...doubted];
  const { value: shown, values } = await withPublicValues(input, stored, secret);
  if (encodedAt.length > 0 || values.size > 0) {
    const desired = await input.resolve(structuredClone(node));
    let whole = shown;
    for (const path of encodedAt) whole = withLeaf(whole, path, valueAtCoordinate(desired, path));
    for (const path of dropped) whole = withLeaf(whole, path, valueAtCoordinate(stored, path));
    const moved = settledLeaves(stored, whole, desired);
    if (!isDeepStrictEqual(moved, stored) && (await replacing(moved))) {
      const settled: PropertyOutcome = { ...unchanged };
      const awsHolds = encodedAt.length > 0 || awsHoldsText(values.keys());
      const holdsText = awsHolds || (certain.size > 0 && awsHoldsText(unsent));
      if (holdsText && !(await replacedAnyway(moved))) {
        await report();
        settled.warned = true;
      }
      // Masked whole, as a deploy records it: a part of a text is not compared by its inputs.
      let recorded = moved;
      for (const path of encodedAt) {
        const leaf = valueAtCoordinate(recorded, path);
        if (typeof leaf === 'string' && mentionsMask(leaf)) {
          recorded = withLeaf(recorded, path, SECRET_MASK);
        }
      }
      settled.record = { ...settled.record, properties: { ...properties, [key]: recorded } };
      // Moved to what AWS does not hold, so that `cdkd drift` still reports the text there.
      if (awsHolds && observed !== undefined && Object.hasOwn(observed, key)) {
        let seen = withTokensReplaced(observed[key], values);
        const [reference] = referenceTokensIn(texts);
        for (const path of encodedAt) seen = withLeaf(seen, path, reference);
        settled.record = { ...settled.record, observedProperties: { ...observed, [key]: seen } };
      }
      if (encodedAt.length > 0 && record.maskedPropertyFingerprints?.[key] === undefined) {
        settled.record = {
          ...settled.record,
          ...(await fingerprintsOfMoved(record, key, node, secret)),
        };
      }
      return { ...settled, reported: holdsText ? new Set(unsent) : none };
    }
    if (encodedAt.length > 0) return { ...unchanged, sent: true };
  }

  if (unsent.length > 0 && awsHoldsText(unsent)) {
    const tokens = new Set(unsent);
    const other = withTokensReplaced(stored, new Map(unsent.map((token) => [token, 'changed'])));
    const fixed = await replacing(other);
    // No other stack's state is read for a doubt over a reference the property itself spells.
    const inline = certain.size === 0 && onlySpelled;
    if (fixed && !inline && (await replacedAnyway(stored))) return unchanged;
    if (certain.size > 0) {
      if (!fixed) return resent(record, key);
      await report();
      return { ...unchanged, reported: tokens };
    }
    if (!fixed && !onlySpelled && !INTERRUPTED_BY_UPDATES.has(record.resourceType)) {
      return resent(record, key);
    }
    input.warn(
      safeMsg`${logicalId}.${key}: AWS may hold the text of a {{resolve:...}} reference instead of its value, if an earlier cdkd deployed it from a parameter or a mapping. cdkd leaves the property as it is. Run ${proseQuoted(cdkdRemedy('cdkd drift'))} to see what AWS holds; if it reports this property, ${fixed ? safeMsg`replace the resource: ${replaceAdvice(logicalId, record)}` : `${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} sends the value`}.`
    );
    return { ...unchanged, reported: tokens };
  }

  if (values.size === 0 || dropped.length > 0) return unchanged;
  const desired = await input.resolve(structuredClone(node));
  if (!isDeepStrictEqual(shown, desired)) return unchanged;
  if (awsHoldsText(values.keys())) return resent(record, key);
  return { ...unchanged, record: { ...record, properties: { ...properties, [key]: shown } } };
}

/** `stored` with each leaf of `moved` that is what the template gives today. */
function settledLeaves(stored: unknown, moved: unknown, desired: unknown): unknown {
  if (isDeepStrictEqual(moved, desired)) return moved;
  if (Array.isArray(stored) && Array.isArray(moved) && Array.isArray(desired)) {
    if (stored.length !== desired.length) return stored;
    return stored.map((item, i) => settledLeaves(item, moved[i], desired[i]));
  }
  if (isPlainBag(stored) && isPlainBag(moved) && isPlainBag(desired)) {
    return Object.fromEntries(
      Object.entries(stored).map(([key, child]) => [
        key,
        Object.hasOwn(desired, key) ? settledLeaves(child, moved[key], desired[key]) : child,
      ])
    );
  }
  return stored;
}

/** `desired` with the masks of `recorded`, whose values a record cannot be compared by. */
function withMasksOf(recorded: unknown, desired: unknown): unknown {
  if (typeof recorded === 'string' && mentionsMask(recorded)) return recorded;
  if (Array.isArray(recorded) && Array.isArray(desired) && recorded.length === desired.length) {
    return desired.map((item, i) => withMasksOf(recorded[i], item));
  }
  if (isPlainBag(recorded) && isPlainBag(desired)) {
    return Object.fromEntries(
      Object.entries(desired).map(([key, child]) => [key, withMasksOf(recorded[key], child)])
    );
  }
  return desired;
}

const isPlainBag = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Without them the next diff reads the mask as an edited expression, and replaces. */
async function fingerprintsOfMoved(
  record: ResourceState,
  key: string,
  node: unknown,
  secret: ReadonlySet<string>
): Promise<Partial<ResourceState>> {
  const reference = await publicReferenceFingerprint(key, node, (token) =>
    secret.has(token) ? 'secret' : undefined
  );
  return {
    maskedPropertyFingerprints: {
      ...record.maskedPropertyFingerprints,
      [key]: maskedPropertyFingerprint(node),
    },
    ...(reference !== null && {
      maskedPropertyReferenceFingerprints: {
        ...record.maskedPropertyReferenceFingerprints,
        [key]: reference,
      },
    }),
  };
}

/** `--replace-resource` is refused for a resource with no other change. */
const replaceAdvice = (logicalId: string, record: ResourceState): string =>
  `rename its construct in the CDK app and deploy, or, in a top-level stack, deploy with ` +
  `--recreate-via-${record.provisionedBy === 'cc-api' ? 'sdk-provider' : 'cc-api'} ${displayIdent(logicalId)}`;

const resent = (record: ResourceState, key: string): PropertyOutcome => ({
  record: withUnsettledProperties(record, [key]),
  reported: new Set(),
});

/** The tokens a resource also reads in a way every cdkd resolved. */
async function tokensResolvedBefore(
  input: UnsentReferenceHealInput,
  properties: unknown
): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  for (const read of referenceReads(properties, undefined, input.template, input.conditions)) {
    if (read.kind === 'direct') continue;
    try {
      referenceTokensIn(await input.resolve(structuredClone(read.node)), out);
    } catch {
      // Says nothing about the others.
    }
  }
  return out;
}

/** `stored` with each public reference it holds as text replaced by the value. */
async function withPublicValues(
  input: UnsentReferenceHealInput,
  stored: unknown,
  secret: ReadonlySet<string>
): Promise<{ value: unknown; values: ReadonlyMap<string, string> }> {
  const values = new Map<string, string>();
  for (const token of referenceTokensIn(stored)) {
    if (!token.startsWith('{{resolve:ssm:') || secret.has(token)) continue;
    const value = await input.resolve(token);
    if (typeof value === 'string' && value !== token) values.set(token, value);
  }
  return { value: values.size === 0 ? stored : withTokensReplaced(stored, values), values };
}

/** `bag` with `value` at `path`, where `bag` has that position. */
function withLeaf(bag: unknown, path: readonly (string | number)[], value: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  if (Array.isArray(bag)) {
    return bag.map((item: unknown, i) => (i === head ? withLeaf(item, rest, value) : item));
  }
  if (bag === null || typeof bag !== 'object' || !Object.hasOwn(bag, head)) return bag;
  return { ...bag, [head]: withLeaf((bag as Record<string, unknown>)[head], rest, value) };
}
