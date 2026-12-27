/**
 * An older cdkd published a value that holds a secret in the clear, and the records of today hide
 * it. The value itself is then the evidence: whether it is what the records still give.
 */
import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import type { MaskedSource } from '../../types/state/resource-state.js';
import type { ResolverContext } from '../intrinsic-resolver/context.js';
import { readVersionsToCompare } from '../intrinsic-resolver/getatt/rebuild-masked.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { referenceTokensIn } from '../reference-provenance-record.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
} from '../masked-property-fingerprints.js';
import { SECRET_MASK, type RecordedSecretValues } from '../secret-redaction.js';
import { dispatchedIntrinsicKeyOf } from '../secret-redaction/dispatched-intrinsic.js';
import {
  comparableSourcesOf,
  plaintextSent,
  rebuildText,
  sameText,
  unreadReferences,
} from '../secret-redaction/masked-sources/records.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { withLogMuted } from '../../utils/log-mute.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';

/**
 * Whether two recipes give one text, each at the secret versions it names: `undefined` where one
 * cannot be read.
 */
export async function givesSameText(
  resolver: DeployEngine['resolver'],
  one: readonly MaskedSource[],
  other: readonly MaskedSource[],
  context: ResolverContext
): Promise<boolean | undefined> {
  const unread = unreadReferences([...one], [...other]);
  const reading = { ...context, bestEffort: false, skipDynamicReferences: false };
  await readVersionsToCompare(resolver, unread, reading);
  return sameText([...one], [...other]);
}

export interface SentOutputInput {
  engine: Pick<DeployEngine, 'resolver' | 'templateParser'>;
  template: CloudFormationTemplate;
  conditions: Readonly<Record<string, boolean>>;
  changes: ReadonlyMap<string, ResourceChange>;
  resources: Readonly<Record<string, ResourceState>>;
  context: ResolverContext;
}

/**
 * What the output `value` can read as once this deploy sent what it plans: with the secrets of
 * today where a resource is updated, and with those it was sent where it is not. `undefined` where
 * no secret is in it.
 */
export function sentOutputTexts(
  input: SentOutputInput,
  value: unknown,
  owners: Iterable<string>
): Promise<ReadonlySet<unknown> | undefined> {
  // The values tried here are in no record yet, so no log line can mask them.
  return withLogMuted(() => textsOf(input, value, owners));
}

async function textsOf(
  input: SentOutputInput,
  value: unknown,
  owners: Iterable<string>
): Promise<ReadonlySet<unknown> | undefined> {
  const secrets: RecordedSecretValues = new Map();
  const context: ResolverContext = {
    ...input.context,
    bestEffort: false,
    skipDynamicReferences: false,
    recordedSecretValues: secrets,
  };
  const reads = producersOf(input, owners);
  // The records show what was sent before, not the secret that this deploy sends instead.
  if ([...reads].some((id) => sendsOtherSecret(input, id))) return new Set();
  const texts = new Map<string, string>();
  for (const id of reads) {
    for (const token of referenceTokensIn(propertiesOf(input, id))) {
      const text = await textOf(input, id, token, context);
      if (text === undefined || (texts.get(token) ?? text) !== text) return new Set();
      texts.set(token, text);
    }
  }
  if (texts.size === 0) return undefined;
  // So that a log line and the pieces cut below are masked.
  for (const [token, plaintext] of texts) secrets.set(plaintext, token);
  const spelled = (text: string): string =>
    [...texts].reduce((rest, [token, plaintext]) => rest.split(token).join(plaintext), text);
  const pieces = new Set<string>();
  for (const id of reads) {
    for (const node of secretNodes(propertiesOf(input, id))) {
      const piece = await input.engine.resolver
        .resolve(eachText(node, spelled), context)
        .catch(() => undefined);
      if (typeof piece === 'string') pieces.add(piece);
    }
  }
  const found = new Set<unknown>();
  const named = await Promise.all(
    [...reads].flatMap((id) =>
      Object.hasOwn(input.resources, id)
        ? [rebuiltRecord(input.resources[id]!, texts).then((record) => [id, record] as const)]
        : []
    )
  );
  // Each piece may be what a record without a recipe hides.
  for (const piece of pieces) {
    const shown = named.map(([id, record]) => [
      id,
      shownRecord(record, (text) =>
        // Only an output of a nested stack may hide a part of its text.
        text === SECRET_MASK || record.resourceType === NESTED_STACK_RESOURCE_TYPE
          ? spelled(text).split(SECRET_MASK).join(piece)
          : spelled(text)
      ),
    ]);
    const text = await input.engine.resolver
      .resolve(structuredClone(value), {
        ...context,
        resources: { ...input.resources, ...Object.fromEntries(shown) },
      })
      .catch(() => undefined);
    if (text !== undefined && !mentionsMask(text)) found.add(text);
  }
  return found;
}

/** Whether this deploy changes a property of `id` that holds a secret, or takes one now. */
function sendsOtherSecret(input: SentOutputInput, id: string): boolean {
  const change = input.changes.get(id);
  if (change?.changeType !== 'UPDATE') return false;
  const record = Object.hasOwn(input.resources, id) ? input.resources[id] : undefined;
  const desired = (propertiesOf(input, id) ?? {}) as Record<string, unknown>;
  return (change.propertyChanges ?? []).some(({ path, oldValue, inPlacePropagated }) => {
    const key = path.split('.')[0]!;
    // It gives the references it gave before, and is planned only for the resource it reads.
    if (inPlacePropagated === true && !mentionsMask(oldValue)) return false;
    if (record !== undefined && onlyReadsAttributes(record, key, desired)) return false;
    // allow-template-keyed-bag-read: guarded by hasOwn
    const sides = [desired, record?.properties ?? {}].map((bag) =>
      Object.hasOwn(bag, key) ? bag[key] : undefined
    );
    return sides.some((side) => mentionsMask(side) || referenceTokensIn(side).size > 0);
  });
}

/**
 * Whether the template still builds the property from the same attributes and nothing else. It is
 * planned for what it reads, and that resource is asked by itself.
 */
function onlyReadsAttributes(
  record: ResourceState,
  key: string,
  desired: Readonly<Record<string, unknown>>
): boolean {
  if (!Object.hasOwn(desired, key)) return false;
  const text = JSON.stringify(desired[key]) ?? '';
  return (
    maskedPropertyFingerprintsOf(record).get(key) === maskedPropertyFingerprint(desired[key]) &&
    text.includes('"Fn::GetAtt"') &&
    !/"(Ref|Fn::(FindInMap|Sub|ImportValue|GetStackOutput|If))"/.test(text) &&
    referenceTokensIn(desired[key]).size === 0
  );
}

const propertiesOf = ({ template, conditions }: SentOutputInput, id: string): unknown =>
  Object.hasOwn(template.Resources, id)
    ? takenFnIfArms(template.Resources[id]!.Properties, { ...conditions })
    : undefined;

/** `owners` and what they are built from. */
function producersOf(input: SentOutputInput, owners: Iterable<string>): Set<string> {
  const found = new Set<string>();
  const visit = (id: string): void => {
    if (found.has(id) || !Object.hasOwn(input.template.Resources, id)) return;
    found.add(id);
    const read = input.engine.templateParser.extractReferences(propertiesOf(input, id));
    for (const next of read) visit(next);
  };
  for (const id of owners) visit(id);
  return found;
}

/** What `token` stands for in the resource `id` after this deploy. */
async function textOf(
  { engine, changes, resources }: SentOutputInput,
  id: string,
  token: string,
  context: ResolverContext
): Promise<string | undefined> {
  const record = Object.hasOwn(resources, id) ? resources[id] : undefined;
  const { versions, region } = record?.referenceProvenance?.[token] ?? {};
  if (record !== undefined && versions?.length === 1 && changes.get(id)?.changeType !== 'UPDATE') {
    const sent = { ref: token, version: versions[0]!, ...(region !== undefined && { region }) };
    await readVersionsToCompare(engine.resolver, [sent], context);
    const text = plaintextSent(record, token);
    if (text !== undefined) return text;
  }
  const text = await engine.resolver.resolve(token, context).catch(() => undefined);
  return typeof text === 'string' && text !== token ? text : undefined;
}

/** Each part of a template value that spells out a reference, from the text itself outwards. */
function secretNodes(value: unknown): unknown[] {
  if (typeof value === 'string') return referenceTokensIn(value).size > 0 ? [value] : [];
  if (value === null || typeof value !== 'object') return [];
  const inside = Object.values(value).flatMap(secretNodes);
  return inside.length > 0 && dispatchedIntrinsicKeyOf(value) !== undefined
    ? [...inside, value]
    : inside;
}

/** The record with each masked attribute that names its recipe shown, from the secrets in `texts`. */
async function rebuiltRecord(
  record: ResourceState,
  texts: ReadonlyMap<string, string>
): Promise<ResourceState> {
  const attributes = { ...record.attributes };
  for (const { path, source } of comparableSourcesOf(record)) {
    const [bag, name] = path;
    if (bag !== 'attributes' || path.length !== 2) continue;
    const text = await rebuildText(source, async ({ ref }) => {
      const known = texts.get(ref);
      if (known === undefined) throw new Error('not a secret of this output');
      return known;
    }).catch(() => undefined);
    if (text !== undefined) attributes[String(name)] = text;
  }
  return { ...record, attributes };
}

/** The record as if it showed its attributes, with nothing that says what they hide. */
function shownRecord(record: ResourceState, show: (text: string) => string): ResourceState {
  const { physicalId, resourceType, properties, attributes, dependencies } = record;
  return {
    physicalId,
    resourceType,
    properties,
    ...(attributes && { attributes: eachText(attributes, show) as Record<string, unknown> }),
    ...(dependencies && { dependencies }),
  };
}

function eachText(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((item) => eachText(item, change));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, eachText(item, change)])
  );
}
