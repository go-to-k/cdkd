/**
 * Before references held by a parameter or a mapping were resolved, a property reading one sent
 * the reference text itself, and a record of that is spelled like a correct one.
 */
import { isDeepStrictEqual } from 'node:util';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { withUnsettledProperties } from '../state/unsettled-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import {
  isReadableBag,
  type ReferenceProvenance,
  type ResourceChange,
  type ResourceState,
} from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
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
  warn: (line: string) => void;
}

/** The first schema whose records say where each reference was resolved. */
const PROVENANCE_SCHEMA_VERSION = 12;

/** An in-place update of these can stop the resource, so doubt alone does not send one. */
const INTERRUPTED_BY_UPDATES: ReadonlySet<string> = new Set([
  'AWS::EC2::Instance',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
]);

const ENCODED_OPENER = Buffer.from('{{resolve').toString('base64');

const holdsReference = (value: unknown): boolean => {
  const text = JSON.stringify(value);
  return text?.includes('{{resolve:') === true || text?.includes(ENCODED_OPENER) === true;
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
}

/**
 * Marks what AWS still holds as reference text, so that this deploy sends the value once. What
 * cannot be changed in place is reported instead. Mutates `resources`.
 */
export async function healUnsentReferences(input: UnsentReferenceHealInput): Promise<void> {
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
  const report = (): void =>
    input.warn(
      safeMsg`${logicalId}.${key}: AWS holds the text of a {{resolve:...}} reference instead of its value, because an earlier cdkd sent the text, and this property cannot be changed in place. cdkd leaves the resource as it is. To give it the value, replace the resource: rename its construct in the CDK app and deploy, which creates a new resource and deletes this one with its data.`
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

  const encoded = await encodedAsText(stored, texts, input.resolve);
  const encodedDesired = encoded.size > 0 ? await input.resolve(structuredClone(node)) : undefined;
  // Equal where the template itself spells the encoded text: that is no reference sent as text.
  if (encoded.size > 0 && !isDeepStrictEqual(encodedDesired, stored)) {
    const moved = withEncodedMoved(stored, encodedDesired, encoded);
    if (!isDeepStrictEqual(moved, encodedDesired)) return unchanged;
    if (!(await replacing(encodedDesired))) return unchanged;
    const seen =
      observed !== undefined && Object.hasOwn(observed, key)
        ? withEncodedMoved(observed[key], observed[key], encoded)
        : undefined;
    report();
    return {
      ...unchanged,
      record: {
        ...record,
        properties: { ...properties, [key]: moved },
        // The reference itself, whose value differs from the encoded text AWS holds, so that
        // `cdkd drift` still reports it.
        ...(seen !== undefined && { observedProperties: { ...observed, [key]: seen } }),
        ...(await fingerprintsOfMoved(record, key, node, secret)),
      },
    };
  }

  const unsent = [...certain, ...doubted];
  if (unsent.length > 0 && awsHoldsText(unsent)) {
    const tokens = new Set(unsent);
    const other = withTokensReplaced(stored, new Map(unsent.map((token) => [token, 'changed'])));
    const fixed = await replacing(other);
    if (certain.size > 0) {
      if (!fixed) return resent(record, key);
      report();
      return { ...unchanged, reported: tokens };
    }
    if (!fixed && !onlySpelled && !INTERRUPTED_BY_UPDATES.has(record.resourceType)) {
      return resent(record, key);
    }
    input.warn(
      safeMsg`${logicalId}.${key}: AWS may hold the text of a {{resolve:...}} reference instead of its value, if an earlier cdkd deployed it from a parameter or a mapping. cdkd leaves the property as it is. Run ${proseQuoted(cdkdRemedy('cdkd drift'))} to see what AWS holds; if it reports this property, ${fixed ? 'replace the resource by renaming its construct in the CDK app' : `${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} sends the value`}.`
    );
    return { ...unchanged, reported: tokens };
  }

  const publicTokens = [...referenceTokensIn(stored)].filter(
    (token) => token.startsWith('{{resolve:ssm:') && !secret.has(token)
  );
  if (publicTokens.length === 0) return unchanged;
  const values = new Map<string, string>();
  for (const token of publicTokens) {
    const value = await input.resolve(token);
    if (typeof value === 'string' && value !== token) values.set(token, value);
  }
  const desired = await input.resolve(structuredClone(node));
  const moved = withTokensReplaced(stored, values);
  if (values.size === 0 || !isDeepStrictEqual(moved, desired)) return unchanged;
  const awsRight = !awsHoldsText(values.keys());
  if (!awsRight) {
    if (!(await replacing(desired))) return resent(record, key);
    report();
  }
  return {
    ...unchanged,
    record: {
      ...record,
      properties: { ...properties, [key]: moved },
      // Moved as well, so that `cdkd drift` reports the text AWS holds.
      ...(observed !== undefined &&
        Object.hasOwn(observed, key) &&
        !awsRight && {
          observedProperties: { ...observed, [key]: withTokensReplaced(observed[key], values) },
        }),
    },
  };
}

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

/** The strings of `stored` that are the base64 of a reference's text, by that text. */
async function encodedAsText(
  stored: unknown,
  texts: readonly unknown[],
  resolve: Resolve
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const leaves: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.includes(ENCODED_OPENER)) leaves.push(value);
    } else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(stored);
  for (const leaf of leaves) {
    const text = Buffer.from(leaf, 'base64').toString('utf8');
    if (Buffer.from(text).toString('base64') !== leaf) continue;
    if (texts.includes(await resolve(text))) out.set(leaf, text);
  }
  return out;
}

/** `stored` with each encoded text replaced by what `desired` holds there, or by its text. */
function withEncodedMoved(
  stored: unknown,
  desired: unknown,
  encoded: ReadonlyMap<string, string>
): unknown {
  if (typeof stored === 'string') {
    const text = encoded.get(stored);
    if (text === undefined) return stored;
    return desired === stored ? text : typeof desired === 'string' ? desired : stored;
  }
  if (Array.isArray(stored)) {
    return stored.map((item, i) =>
      withEncodedMoved(item, Array.isArray(desired) ? desired[i] : undefined, encoded)
    );
  }
  if (stored !== null && typeof stored === 'object') {
    const other = isReadableBag(desired) ? (desired as Record<string, unknown>) : {};
    return Object.fromEntries(
      Object.entries(stored).map(([key, child]) => [
        key,
        withEncodedMoved(child, Object.hasOwn(other, key) ? other[key] : undefined, encoded),
      ])
    );
  }
  return stored;
}
