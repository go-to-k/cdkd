import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ReferenceProvenance, ResourceState, StackState } from '../../../types/state.js';
import type { MaskedLeafSource } from '../../../types/state/resource-state.js';
import { publishedParts, type PublishedState } from '../../masked-exports.js';
import {
  holdsWhatIsRead,
  attributeParts,
  holdsSecretPart,
  secretsRead,
  splitsText,
  templateMove,
} from '../../moved-source-reads.js';
import { eachAttributeRead, recordedAttribute } from '../../nested-output-reads.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import {
  outputReferenceProvenanceOf,
  referenceTokensIn,
} from '../../reference-provenance-record.js';
import { WITHHELD } from '../../secret-redaction/masked-sources.js';
import {
  isHiddenUnsourced,
  rebuildableLeaves,
} from '../../secret-redaction/masked-sources/records.js';
import {
  holdsMaskLeaf,
  isMaskLeaf,
  mentionsMask,
} from '../../secret-redaction/recorded-secrecy.js';

type Conditions = Readonly<Record<string, boolean>>;

interface AttributeRead {
  output: string;
  target: string;
  record: ResourceState;
  attribute: string;
}

function* attributeReads(
  values: Readonly<Record<string, unknown>>,
  conditions: Conditions,
  resources: Readonly<Record<string, ResourceState>>
): Generator<AttributeRead> {
  for (const [output, value] of Object.entries(values)) {
    const reads: AttributeRead[] = [];
    eachAttributeRead(takenFnIfArms(value, conditions), (target, attribute) => {
      const record = Object.hasOwn(resources, target) ? resources[target] : undefined;
      if (record !== undefined && attribute !== undefined) {
        reads.push({ output, target, record, attribute });
      }
    });
    yield* reads;
  }
}

const declaredValues = (template: CloudFormationTemplate): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(template.Outputs ?? {}).map(([name, declared]) => [
      name,
      (declared as { Value?: unknown } | null)?.Value,
    ])
  );

/** The masked outputs that the records prove unmoved, for which an unchanged deploy reads no secret. */
export function outputsProvenUnmoved(
  state: PublishedState & Pick<StackState, 'resources'>,
  template: CloudFormationTemplate,
  conditions: Conditions
): ReadonlySet<string> {
  const unmoved = Object.entries(declaredValues(template)).filter(([output, value]) => {
    if (!isMaskLeaf(state.outputs?.[output])) return false;
    const was = publishedParts(state, output);
    if (was === undefined || !holdsSecretPart(was)) return false;
    const node = takenFnIfArms(value, conditions);
    const built = templateMove(node, was, { records: state.resources }, splitsText(value));
    return built?.move === 'same';
  });
  return new Set(unmoved.map(([output]) => output));
}

/**
 * Whether an output names another version of a secret than the resource it reads was sent, as after
 * a run that ended between the two saves. The text of the reference is the same.
 */
export function outputsBehindResources(
  state: PublishedState & Pick<StackState, 'resources'>,
  template: CloudFormationTemplate,
  conditions: Conditions
): boolean {
  const values = declaredValues(template);
  for (const [output, value] of Object.entries(values)) {
    // Two masks look alike: what they are built from does not.
    if (!isMaskLeaf(state.outputs?.[output])) continue;
    const was = publishedParts(state, output);
    if (was === undefined) continue;
    const node = takenFnIfArms(value, conditions);
    const inputs = { records: state.resources };
    const built = templateMove(node, was, inputs, splitsText(value));
    const stands = built ? built.move === 'same' : holdsWhatIsRead(was, node, inputs);
    if (!stands) return true;
  }
  for (const { output, record, attribute } of attributeReads(values, conditions, state.resources)) {
    const recorded = outputReferenceProvenanceOf(state, output);
    for (const token of referenceTokensIn(recordedAttribute(record, attribute))) {
      const now = record.referenceProvenance?.[token]?.versions ?? [];
      const was = recorded?.[token]?.versions ?? [];
      if (was.length > 0 && now.some((version) => !was.includes(version))) return true;
    }
  }
  return false;
}

/**
 * The outputs read from a mask that nothing recorded rebuilds. The value this run found is the one
 * of today, and the resource may hold an earlier one: no version may be recorded for them.
 */
export function outputsOfUnknownVersion(
  resources: Readonly<Record<string, ResourceState>>,
  /** The template value of each output, by name. */
  values: Readonly<Record<string, unknown>>
): ReadonlySet<string> {
  const found = new Set<string>();
  for (const { output, record, attribute } of attributeReads(values, {}, resources)) {
    const value = recordedAttribute(record, attribute);
    if (holdsMaskLeaf(value) && rebuildableLeaves(record, attribute) === undefined) {
      found.add(output);
    }
  }
  return found;
}

/**
 * The outputs an earlier cdkd recorded in the clear that this run hides without knowing what they
 * are built from: their readers hold the text itself. Those of a `NoEcho` value are refused, as
 * they were.
 */
export function outputsHiddenUnsourced(
  names: ReadonlySet<string>,
  resources: Readonly<Record<string, ResourceState>>,
  values: Readonly<Record<string, unknown>>,
  before: PublishedState | undefined
): MaskedLeafSource[] {
  const found = new Set<string>();
  const noEcho = new Set<string>();
  for (const { output, record, attribute } of attributeReads(values, {}, resources)) {
    const recorded = recordedAttribute(record, attribute);
    if (holdsMaskLeaf(recorded) || referenceTokensIn(recorded).size > 0) found.add(output);
    if ((record.noEchoLeaves?.length ?? 0) > 0 || (record.noEchoAttributeNames?.length ?? 0) > 0) {
      noEcho.add(output);
    }
  }
  return [...found]
    .filter((name) => {
      if (!names.has(name) || noEcho.has(name)) return false;
      const earlier: unknown = before?.outputs?.[name];
      if (typeof earlier !== 'string') return false;
      return !mentionsMask(earlier) || isHiddenUnsourced(before, name);
    })
    .map((name) => ({ path: [name], source: WITHHELD }));
}

/**
 * `provenance` with the versions that the resources were sent. A version that cannot be read any
 * more is served as the one of today, which no resource was sent.
 */
export function withHeldVersions(
  provenance: Record<string, Record<string, ReferenceProvenance>> | undefined,
  resources: Readonly<Record<string, ResourceState>>,
  values: Readonly<Record<string, unknown>>
): Record<string, Record<string, ReferenceProvenance>> | undefined {
  if (provenance === undefined) return undefined;
  const held = new Map<string, Set<string>>();
  for (const { output, record, attribute } of attributeReads(values, {}, resources)) {
    for (const token of referenceTokensIn(recordedAttribute(record, attribute))) {
      const versions = record.referenceProvenance?.[token]?.versions ?? [];
      const key = JSON.stringify([output, token]);
      if (versions.length > 0) held.set(key, new Set([...(held.get(key) ?? []), ...versions]));
    }
  }
  if (held.size === 0) return provenance;
  return Object.fromEntries(
    Object.entries(provenance).map(([output, entries]) => [
      output,
      Object.fromEntries(
        Object.entries(entries).map(([token, entry]) => {
          const versions = held.get(JSON.stringify([output, token]));
          const known = entry.versions?.some((version) => versions?.has(version)) ?? false;
          if (versions === undefined || known || entry.versions === undefined)
            return [token, entry];
          return [token, { ...entry, versions: [...versions], readVersions: [...versions] }];
        })
      ),
    ])
  );
}

/** Whether an output was built from a version that no resource it reads was sent. */
export function outputsOfOtherVersion(
  sources: readonly MaskedLeafSource[],
  resources: Readonly<Record<string, ResourceState>>,
  values: Readonly<Record<string, unknown>>
): ReadonlySet<string> {
  const held = new Map<string, Set<string>>();
  for (const { output, attribute, target } of attributeReads(values, {}, resources)) {
    const parts = attributeParts(resources, target, attribute);
    const read = held.get(output) ?? new Set<string>();
    held.set(output, parts === undefined ? read : secretsRead(parts, read));
  }
  return new Set(
    sources.flatMap(({ path: [name], source }) => {
      const read = held.get(String(name));
      if (read === undefined || read.size === 0) return [];
      const refs = new Set([...read].map((secret) => (JSON.parse(secret) as string[])[0]));
      const other = [...secretsRead(source)].some(
        (secret) => refs.has((JSON.parse(secret) as string[])[0]) && !read.has(secret)
      );
      return other ? [String(name)] : [];
    })
  );
}
