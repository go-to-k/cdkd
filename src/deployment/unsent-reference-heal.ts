/**
 * Before references held by a parameter or a mapping were resolved, a property reading one sent
 * the reference text itself, and a record of that is spelled like a correct one.
 */
import { isDeepStrictEqual } from 'node:util';
import type { DiffCalculator } from '../analyzer/diff-calculator.js';
import { isCustomResourceType } from '../provisioning/custom-resource-secure-references.js';
import { withUnsettledProperties } from '../state/unsettled-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type ReferenceProvenance, type ResourceState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { parameterKeepsReferenceText } from './intrinsic-resolver/held-references.js';
import { recordedProvenanceOf, referenceTokensIn } from './reference-provenance-record.js';

type Resolve = (value: unknown) => Promise<unknown>;

export interface UnsentReferenceHealInput {
  resources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
  conditions: Record<string, boolean> | undefined;
  /** The diff's own resolution: secret references stay text, public ones become values. */
  resolve: Resolve;
  compareProperties: DiffCalculator['compareProperties'];
  isInheritedSecret: (token: string) => boolean;
  inheritedProvenance: ReadonlyMap<string, ReferenceProvenance> | undefined;
  region: string;
  warn: (line: string) => void;
}

const ENCODED_OPENER = Buffer.from('{{resolve').toString('base64');

const holdsReference = (value: unknown): boolean => {
  const text = JSON.stringify(value);
  return text?.includes('{{resolve:') === true || text?.includes(ENCODED_OPENER) === true;
};

const isAwsText = (value: string): boolean => value.startsWith('AWS::');

interface DirectRead {
  node: object;
  /** What the record holds where the read stands. */
  stored: unknown;
}

/** Reads whose text was sent as is; `Fn::Join` and `Fn::Sub` always resolved what they built. */
function directReads(
  node: unknown,
  stored: unknown,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined,
  out: DirectRead[] = []
): DirectRead[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    // A member that resolves to `AWS::NoValue` shifts the rest.
    const aligned = Array.isArray(stored) && stored.length === node.length;
    node.forEach((item, i) =>
      directReads(item, aligned ? stored[i] : stored, template, conditions, out)
    );
    return out;
  }
  const record = node as Record<string, unknown>;
  const ref = record['Ref'];
  if (typeof ref === 'string') {
    const parameters: unknown = template.Parameters;
    if (
      !isAwsText(ref) &&
      isReadableBag(parameters) &&
      Object.hasOwn(parameters as object, ref) &&
      !parameterKeepsReferenceText(template, ref)
    ) {
      out.push({ node: record, stored });
    }
    return out;
  }
  if (Object.hasOwn(record, 'Fn::FindInMap')) {
    out.push({ node: record, stored });
    return out;
  }
  if (Object.hasOwn(record, 'Fn::Join') || Object.hasOwn(record, 'Fn::Sub')) return out;
  const branch = record['Fn::If'];
  if (Array.isArray(branch) && typeof branch[0] === 'string') {
    const verdict = conditions?.[branch[0]] === true;
    return directReads(verdict ? branch[1] : branch[2], stored, template, conditions, out);
  }
  const intrinsic = Object.keys(record).some((key) => key.startsWith('Fn::'));
  for (const [key, child] of Object.entries(record)) {
    const at =
      !intrinsic && stored !== null && typeof stored === 'object' && Object.hasOwn(stored, key)
        ? (stored as Record<string, unknown>)[key]
        : stored;
    directReads(child, at, template, conditions, out);
  }
  return out;
}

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
    if (directReads(node, undefined, parent.template, parent.conditions).length === 0) continue;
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

/**
 * Marks what AWS still holds as reference text, so that this deploy sends the value once. What
 * cannot be changed in place is reported instead. Mutates `resources`.
 */
export async function healUnsentReferences(input: UnsentReferenceHealInput): Promise<void> {
  for (const [logicalId, record] of Object.entries(input.resources)) {
    const declared = input.template.Resources?.[logicalId];
    if (declared === undefined || declared.Type !== record?.resourceType) continue;
    // A custom resource refuses a secret, so sending it again could only fail.
    if (isCustomResourceType(record.resourceType)) continue;
    if (!isReadableBag(record.properties) || !isReadableBag(declared.Properties)) continue;
    for (const [key, node] of Object.entries(declared.Properties ?? {})) {
      const healed = input.resources[logicalId]!;
      const stored = (healed.properties as Record<string, unknown>)[key];
      if (!holdsReference(stored)) continue;
      const reads = directReads(node, stored, input.template, input.conditions);
      if (reads.length === 0) continue;
      try {
        input.resources[logicalId] = await healProperty(input, logicalId, healed, key, node, reads);
      } catch {
        // Unresolvable here: the deploy reports it where it sends the property.
      }
    }
  }
}

async function healProperty(
  input: UnsentReferenceHealInput,
  logicalId: string,
  record: ResourceState,
  key: string,
  node: unknown,
  reads: readonly DirectRead[]
): Promise<ResourceState> {
  const properties = record.properties as Record<string, unknown>;
  const stored = properties[key];
  const storedTokens = referenceTokensIn(stored);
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

  const secret = new Set<string>();
  const storedWhereRead = new Set<string>();
  for (const read of reads) {
    const there = referenceTokensIn(read.stored);
    for (const token of referenceTokensIn(await input.resolve(structuredClone(read.node)))) {
      secret.add(token);
      if (there.has(token)) storedWhereRead.add(token);
    }
  }
  const unsent = [...storedWhereRead].filter((token) => {
    const recorded = recordedProvenanceOf(record, token);
    return input.isInheritedSecret(token)
      ? // An earlier parent handed such text down unresolved, so the child could record no Region.
        recorded?.region === undefined &&
          input.inheritedProvenance?.get(token)?.throughParameter === true
      : recorded?.throughParameter !== true;
  });
  // A record of an encoded secret holds the mask, so equal encoded text was sent as text.
  if (
    secret.size > 0 &&
    JSON.stringify(stored).includes(ENCODED_OPENER) &&
    isDeepStrictEqual(await input.resolve(structuredClone(node)), stored)
  ) {
    if (!(await replacing('changed'))) return withUnsettledProperties(record, [key]);
    report();
    return record;
  }
  if (unsent.length > 0 && awsHoldsText(unsent)) {
    const other = withTokensReplaced(stored, new Map(unsent.map((token) => [token, 'changed'])));
    if (!(await replacing(other))) return withUnsettledProperties(record, [key]);
    report();
    const provenance: Record<string, ReferenceProvenance> = { ...record.referenceProvenance };
    for (const token of unsent) {
      const region = recordedProvenanceOf(record, token)?.region ?? input.region;
      provenance[token] = { region, throughParameter: true };
    }
    return { ...record, referenceProvenance: provenance };
  }

  const publicTokens = [...storedTokens].filter(
    (token) => token.startsWith('{{resolve:ssm:') && !secret.has(token)
  );
  if (publicTokens.length === 0) return record;
  const values = new Map<string, string>();
  for (const token of publicTokens) {
    const value = await input.resolve(token);
    if (typeof value === 'string' && value !== token) values.set(token, value);
  }
  const desired = await input.resolve(structuredClone(node));
  const moved = withTokensReplaced(stored, values);
  if (values.size === 0 || !isDeepStrictEqual(moved, desired)) return record;
  const awsRight = !awsHoldsText(values.keys());
  if (!awsRight) {
    if (!(await replacing(desired))) return record;
    report();
  }
  return {
    ...record,
    properties: { ...properties, [key]: moved },
    // Moved as well, so that `cdkd drift` reports the text AWS holds.
    ...(observed !== undefined &&
      Object.hasOwn(observed, key) &&
      !awsRight && {
        observedProperties: { ...observed, [key]: withTokensReplaced(observed[key], values) },
      }),
  };
}
