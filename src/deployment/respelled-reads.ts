/**
 * An older cdkd recorded a value that holds a secret in the clear where it read it from another
 * resource or stack. The producer's record hides that value now: a change of spelling, not of value.
 */
import { isDeepStrictEqual } from 'node:util';
import { readsAcrossStacks } from '../analyzer/read-provenance-promotion.js';
import { NESTED_STACK_RESOURCE_TYPE } from './secret-redaction/nested-stack/parameter-tables.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type ReferenceProvenance, type ResourceState } from '../types/state.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import { safeMsg } from '../utils/display-safe.js';
import { eachAttributeRead } from './nested-output-reads.js';
import { takenFnIfArms } from './recreate-target-readers.js';
import { referenceTokensIn, withReferenceProvenance } from './reference-provenance-record.js';
import { redactForState, SECRET_MASK, type RecordedSecretValues } from './secret-redaction.js';
import { withSecretResends } from './secret-resends.js';
import {
  comparableSourceOf,
  hidesPartOf,
  isRecordable,
} from './secret-redaction/masked-sources.js';
import {
  maskedSourcesOf,
  rebuildableLeaves,
  withMaskedSources,
} from './secret-redaction/masked-sources/records.js';
import {
  attributeParts,
  builtParts,
  crossStackNodes,
  holdsSecretPart,
  propertyParts,
  secretsRead,
  writtenParts,
} from './moved-source-reads.js';
import { withAddedMasksListed } from './secret-redaction/derived-secret-leaves.js';
import { MIN_NEEDLE_LENGTH } from './secret-redaction/rules.js';
import { dispatchedIntrinsicKeyOf } from './secret-redaction/dispatched-intrinsic.js';
import { resolvedPlaintextOf } from './secret-redaction/pairs.js';
import { tokenVersionKept } from './deploy-engine/update/legacy-spelling.js';
import { holdsMaskLeaf, mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { passProvenanceFor } from './secret-redaction/reference-provenance.js';

export interface RespelledReadsInput {
  /** Mutated: a property that only changed its spelling takes the one of today. */
  resources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
  conditions: Record<string, boolean> | undefined;
  /** The plan's own resolution: a secret stays a reference or a mask. */
  resolve: (value: unknown) => Promise<unknown>;
  /** What the producers of the other stacks say their outputs are built from. */
  outputSources?: ((value: unknown) => Promise<readonly MaskedSource[]>) | undefined;
  /** Whether another stack hides a value it showed before, and cannot say what it is built from. */
  hidesUnsourced?: (value: unknown) => Promise<boolean>;
  /** Whether the outputs of other stacks that a value reads hold public text only. */
  readsPublicOutputs?: (value: unknown) => boolean;
  /** The value itself, and the secrets it was built from. Absent where no secret may be read. */
  read?: (value: unknown) => Promise<{ value: unknown; secrets: RecordedSecretValues }>;
  /** Completes the record of a property that is stored masked. */
  recorded?: (record: ResourceState, logicalId: string, key: string) => Promise<ResourceState>;
  warn: (line: string) => void;
}

const hides = (value: unknown): boolean => mentionsMask(value) || referenceTokensIn(value).size > 0;

/** The properties whose value did move, by resource: two spellings do not show it. */
export async function healRespelledReads(
  input: RespelledReadsInput
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const moved = new Map<string, Set<string>>();
  // A healed record hides attributes that other resources read.
  while (await healOnce(input, moved));
  return moved;
}

async function healOnce(
  input: RespelledReadsInput,
  moved: Map<string, Set<string>>
): Promise<boolean> {
  let hidAttributes = false;
  for (const [logicalId, record] of Object.entries(input.resources)) {
    const declared = input.template.Resources?.[logicalId];
    if (declared === undefined || declared.Type !== record?.resourceType) continue;
    if (declared.Type === NESTED_STACK_RESOURCE_TYPE) continue;
    if (!isReadableBag(record.properties) || !isReadableBag(declared.Properties)) continue;
    for (const [key, written] of Object.entries(declared.Properties ?? {})) {
      const stored = (input.resources[logicalId]!.properties as Record<string, unknown>)[key];
      if (stored === undefined) continue;
      const node = takenFnIfArms(written, input.conditions ?? {});
      if (holdsMaskLeaf(stored)) {
        await takeReferenceSpelling(input, logicalId, key, node);
        continue;
      }
      if (!readsAcrossStacks(node) && !readsHiddenAttribute(node, input.resources)) continue;
      // Public text cut from a value with a secret: the records show it, and no secret is read.
      const built = builtParts(node, { records: input.resources });
      if (built !== undefined && !holdsSecretPart(built)) continue;
      const before = input.resources[logicalId]!.attributes;
      const verdict = await compare(input, logicalId, key, node, stored);
      hidAttributes ||= !isDeepStrictEqual(input.resources[logicalId]!.attributes, before);
      if (verdict === 'moved') moved.set(logicalId, (moved.get(logicalId) ?? new Set()).add(key));
    }
  }
  return hidAttributes;
}

/**
 * The producer shows references now where the record holds a mask of the same text: only the
 * spelling moved, as long as the producer may still hold each version the mask was built from.
 */
async function takeReferenceSpelling(
  input: RespelledReadsInput,
  logicalId: string,
  key: string,
  node: unknown
): Promise<void> {
  const record = input.resources[logicalId]!;
  const parts = record.properties?.[key] === SECRET_MASK ? propertyParts(record, key) : [];
  if (parts.length !== 1 || parts[0]!.some((part) => typeof part !== 'string' && !('ref' in part)))
    return;
  const versions = new Map<string, Set<string>>();
  let spelled = '';
  for (const part of parts[0]! as ReadonlyArray<string | { ref: string; version?: string }>) {
    spelled += typeof part === 'string' ? part : part.ref;
    if (typeof part === 'string') continue;
    if (part.version === undefined) return;
    versions.set(part.ref, (versions.get(part.ref) ?? new Set()).add(part.version));
  }
  const held = new Map<string, ReferenceProvenance>();
  eachAttributeRead(node, (target) => {
    const producer = Object.hasOwn(input.resources, target) ? input.resources[target] : undefined;
    for (const [token, entry] of Object.entries(producer?.referenceProvenance ?? {})) {
      const sent = versions.get(token);
      if (sent && [...sent].every((version) => entry.versions?.includes(version))) {
        held.set(token, entry);
      }
    }
  });
  if (held.size === 0 || held.size < versions.size) return;
  if ((await input.resolve(structuredClone(node)).catch(() => undefined)) !== spelled) return;
  const others = (leaves: ResourceState['noEchoLeaves']): ResourceState['noEchoLeaves'] =>
    (leaves ?? []).filter((path) => path[0] !== key);
  input.resources[logicalId] = withReferenceProvenance(
    {
      ...record,
      properties: { ...record.properties, [key]: spelled },
      noEchoLeaves: others(record.noEchoLeaves),
      derivedSecretLeaves: others(record.derivedSecretLeaves),
      maskedSources: maskedSourcesOf(record).filter(
        ({ path }) => path[0] !== 'properties' || path[1] !== key
      ),
    } as ResourceState,
    {
      ...Object.fromEntries(
        [...held].map(([token, { region, versions: sent }]) => [
          token,
          { ...(region !== undefined && { region }), versions: sent!, readVersions: sent! },
        ])
      ),
      ...record.referenceProvenance,
    }
  );
}

function readsHiddenAttribute(
  node: unknown,
  resources: Readonly<Record<string, ResourceState>>
): boolean {
  let hidden = false;
  eachAttributeRead(node, (target, attribute) => {
    const record = Object.hasOwn(resources, target) ? resources[target] : undefined;
    hidden ||= attribute !== undefined && hides(record?.attributes?.[attribute]);
  });
  return hidden;
}

async function compare(
  input: RespelledReadsInput,
  logicalId: string,
  key: string,
  node: unknown,
  stored: unknown
): Promise<'moved' | 'same' | 'other'> {
  const given = await input.resolve(structuredClone(node)).catch(() => undefined);
  if (given === undefined || !(hides(given) || isUnread(given))) return 'other';
  // Asterisks of the user, on both sides.
  if (
    isDeepStrictEqual(given, stored) &&
    !readsHiddenAttribute(node, input.resources) &&
    input.readsPublicOutputs?.(node) === true
  ) {
    return 'other';
  }
  // A plan cannot cut a secret: it leaves the expression.
  const shown = isUnread(given) ? SECRET_MASK : given;
  if (hides(stored) && !(mentionsMask(shown) && referenceTokensIn(shown).size === 0)) {
    return 'other';
  }
  const inputs = { records: input.resources, outputs: await outputsRead(input, node) };
  const built = builtParts(node, inputs);
  if (built !== undefined && !holdsSecretPart(built)) {
    // Public text cut from a secret: the producer hides it, and so does the plan.
    const text = built.map((part) => (typeof part === 'string' ? part : '')).join('');
    if (text !== stored || !readsAcrossStacks(node)) return 'other';
    await respell(input, logicalId, key, node, { value: stored, secrets: new Map() }, shown);
    // Without what it is built from, the next move of the text is not seen.
    const record = input.resources[logicalId]!;
    const source = [...(writtenParts(node, inputs) ?? [])];
    if (mentionsMask(shown) && isRecordable(source, new Map())) {
      input.resources[logicalId] = withPropertySource(record, key, source);
    }
    return 'same';
  }
  const now = await input.read?.(structuredClone(node)).catch(() => undefined);
  const wanted = await producerSecrets(input, node);
  // Without what it was built from, the value itself is the only evidence: it stays.
  if (
    now !== undefined &&
    secretsIn(now).size > 0 &&
    isDeepStrictEqual(now.value, sentText(input, logicalId, stored, now))
  ) {
    await respell(input, logicalId, key, node, now, shown);
    await nameProducerSources(input, node);
    return 'same';
  }
  // Nothing says what the producer holds, as where an older cdkd masked it too.
  if (wanted.size === 0 && !(await input.hidesUnsourced?.(node))) return 'other';
  if (now !== undefined && !hidesPart(now)) {
    if (wanted.size === 0) return 'other';
    const read = secretsIn(now);
    if ([...wanted].every((secret) => read.has(secret))) return 'moved';
  }
  // A diff reads no secret to compare with: it lists the reader, and the deploy decides.
  if (input.read === undefined) return 'other';
  // Text around the secret that differs is a change of its own. So is, in this stack, another change
  // of the reader, which sends all its properties, and a producer that this very run updates.
  const alike = JSON.stringify(node).includes('"Fn::Split"') || mayStandFor(shown, stored);
  if (!alike) return 'other';
  // In this stack the value itself stays the evidence where nothing can stand in for it.
  if (!readsAcrossStacks(node)) {
    const producers = new Set<string>();
    eachAttributeRead(node, (target) => producers.add(target));
    if (!built || (await isEdited(input, logicalId, key))) return 'other';
    for (const target of producers) if (await isEdited(input, target)) return 'other';
  }
  const [unread, wayOut] =
    wanted.size > 0
      ? ['the version of the secret it was built from', 'edit the property in the template']
      : [
          'what it was built from',
          `change a property of the resource that its stack reads it from, and deploy ${
            JSON.stringify(node).includes('"Fn::ImportValue"')
              ? 'that stack and this one in one command'
              : 'that stack'
          }`,
        ];
  input.warn(
    safeMsg`${logicalId}: ${key} reads a value that holds a secret. An older cdkd recorded the value itself, and ${unread} cannot be read any more, so it is treated as unchanged and not sent. To send the value of today, ${wayOut}.`
  );
  const record = input.resources[logicalId]!;
  // A record hides a text as a whole; one that did not change is the user's own.
  const masked = eachText(shown, (text, path) => {
    const held = path.reduce<unknown>(
      (at, name) => (at as Record<string, unknown>)?.[name],
      stored
    );
    return mentionsMask(text) && text !== held ? SECRET_MASK : text;
  });
  const spelled = {
    ...record,
    ...withoutCopiesOf(record, stored),
    properties: { ...record.properties, [key]: masked },
  } as ResourceState;
  const next = mentionsMask(shown)
    ? ((await input.recorded?.(spelled, logicalId, key)) ?? spelled)
    : spelled;
  // With what the producer names, the next deploy compares versions. Without it a mark keeps the
  // doubt: the record no longer shows the value sent.
  input.resources[logicalId] =
    built !== undefined && masked === SECRET_MASK
      ? withPropertySource(next, key, [...built])
      : withSecretResends(next, new Map([[key, { move: 'unknown' }]]));
  return 'same';
}

const withPropertySource = (
  record: ResourceState,
  key: string,
  source: MaskedSource
): ResourceState => ({
  ...record,
  maskedSources: [
    ...maskedSourcesOf(record).filter(({ path }) => path[0] !== 'properties' || path[1] !== key),
    { path: ['properties', key], source },
  ],
});

/**
 * The value read now is the one the reader was sent, so each masked attribute it was built from is
 * the one its producer holds. Its record says so from here on: an edited reader is then sent.
 */
async function nameProducerSources(input: RespelledReadsInput, node: unknown): Promise<void> {
  const unnamed: Array<[string, string]> = [];
  eachAttributeRead(node, (target, name) => {
    const producer = Object.hasOwn(input.resources, target) ? input.resources[target] : undefined;
    if (
      name !== undefined &&
      producer?.attributes?.[name] === SECRET_MASK &&
      rebuildableLeaves(producer, name) === undefined
    ) {
      unnamed.push([target, name]);
    }
  });
  for (const [target, name] of unnamed) {
    const now = await input.read!({ 'Fn::GetAtt': [target, name] }).catch(() => undefined);
    const producer = input.resources[target]!;
    if (typeof now?.value !== 'string') continue;
    input.resources[target] = withMaskedSources(
      { ...producer, attributes: { ...producer.attributes, [name]: now.value } },
      producer,
      now.secrets,
      producer
    );
  }
}

/** The read-back of `record`, with each text that repeats one of `stored` masked: nothing reads it. */
function withoutCopiesOf(record: ResourceState, stored: unknown): Partial<ResourceState> {
  const texts = new Set<string>();
  eachText(stored, (text) => {
    if (!hides(text)) texts.add(text);
    return text;
  });
  const clean = <T>(bag: T): T =>
    eachText(bag, (text) =>
      texts.has(text) ||
      [...texts].some((copy) => copy.length >= MIN_NEEDLE_LENGTH && text.includes(copy))
        ? SECRET_MASK
        : text
    ) as T;
  return {
    ...(record.observedProperties && { observedProperties: clean(record.observedProperties) }),
  };
}

/** Whether the template gives the resource `id` another property than its record, `except` aside. */
async function isEdited(
  { resources, template, conditions, resolve }: RespelledReadsInput,
  id: string,
  except?: string
): Promise<boolean> {
  const recorded = Object.hasOwn(resources, id) ? resources[id]?.properties : undefined;
  const declared = template.Resources?.[id]?.Properties ?? {};
  if (!recorded || Object.keys(recorded).some((name) => !Object.hasOwn(declared, name))) {
    return true;
  }
  for (const [name, written] of Object.entries(declared)) {
    if (name === except) continue;
    const now = await resolve(structuredClone(takenFnIfArms(written, conditions ?? {}))).catch(
      () => undefined
    );
    const stored = recorded[name];
    if (isDeepStrictEqual(now, stored) || (hides(stored) && (isUnread(now) || hides(now)))) {
      continue;
    }
    return true;
  }
  return false;
}

/** What each other stack says that its output is built from, by the text of the read. */
async function outputsRead(
  { outputSources }: RespelledReadsInput,
  node: unknown
): Promise<ReadonlyMap<string, readonly MaskedSource[]>> {
  const out = new Map<string, readonly MaskedSource[]>();
  for (const read of crossStackNodes(node)) {
    out.set(JSON.stringify(read), (await outputSources?.(read)) ?? []);
  }
  return out;
}

/** The secrets, each with its version, that the producers' records name. */
async function producerSecrets(
  { resources, outputSources }: RespelledReadsInput,
  node: unknown
): Promise<ReadonlySet<string>> {
  const expected: MaskedSource[] = [...((await outputSources?.(node)) ?? [])];
  eachAttributeRead(node, (target, attribute) => {
    const parts = attribute && attributeParts(resources, target, attribute);
    if (parts) expected.push([...parts]);
  });
  return new Set(expected.flatMap((source) => [...secretsRead(source)]));
}

function secretsIn({
  value,
  secrets,
}: {
  value: unknown;
  secrets: RecordedSecretValues;
}): ReadonlySet<string> {
  const read = new Set<string>();
  const visit = (leaf: unknown): void => {
    if (typeof leaf === 'string') {
      const source = comparableSourceOf(leaf, secrets);
      if (source !== undefined) for (const secret of secretsRead(source)) read.add(secret);
    } else if (leaf !== null && typeof leaf === 'object') Object.values(leaf).forEach(visit);
  };
  visit(value);
  return read;
}

async function respell(
  input: RespelledReadsInput,
  logicalId: string,
  key: string,
  node: unknown,
  { value, secrets }: { value: unknown; secrets: RecordedSecretValues },
  shown: unknown
): Promise<void> {
  const record = input.resources[logicalId]!;
  const redacted = redactForState(
    { [key]: value },
    {
      provenance: 'template-derived',
      secrets,
      source: { [key]: node },
      generation: 'same-generation',
    }
  );
  // As a run that updates the resource spells it. No needle finds a short cut.
  const hidden = (text: string): string => {
    const spelled = redactForState(text, { provenance: 'value-scan', secrets });
    return referenceTokensIn(spelled).size > 0 && !mentionsMask(spelled) ? spelled : SECRET_MASK;
  };
  const given = eachText(redacted[key], (text, path) => {
    if (mentionsMask(text)) return SECRET_MASK;
    const sent = path.reduce<unknown>((at, name) => (at as Record<string, unknown>)[name], value);
    if (typeof sent !== 'string') return text;
    // A reference without its version would not say what was sent; the source does.
    const named = [...referenceTokensIn(text)].every(
      (token) => passProvenanceFor(secrets, token)?.versions !== undefined
    );
    return (!hides(text) || !named) && comparableSourceOf(sent, secrets) ? SECRET_MASK : text;
  });
  const spelled = secretsIn({ value, secrets }).size > 0 ? given : shown;
  const raw = { ...record, properties: { ...record.properties, [key]: value } } as ResourceState;
  const copies = (bag: Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
    bag &&
    Object.fromEntries(
      Object.entries(bag).map(([name, copy]) => [
        name,
        name === key && isDeepStrictEqual(copy, value)
          ? spelled
          : eachText(copy, (text) =>
              !hides(text) && secretsIn({ value: text, secrets }).size > 0 ? hidden(text) : text
            ),
      ])
    );
  let next = withAddedMasksListed(
    raw,
    withMaskedSources(
      raw,
      {
        ...raw,
        properties: { ...record.properties, [key]: spelled },
        ...(record.attributes && { attributes: copies(record.attributes) }),
        ...(record.observedProperties && {
          observedProperties: copies(record.observedProperties),
        }),
      } as ResourceState,
      secrets,
      record
    )
  );
  const tokens = [...referenceTokensIn(spelled)];
  if (tokens.length > 0) {
    const read = tokens.map((token): [string, ReferenceProvenance] => [
      token,
      passProvenanceFor(secrets, token) ?? {},
    ]);
    next = withReferenceProvenance(next, {
      ...next.referenceProvenance,
      ...Object.fromEntries(read),
    });
  }
  input.resources[logicalId] = mentionsMask(spelled)
    ? ((await input.recorded?.(next, logicalId, key)) ?? next)
    : next;
}

/** `value` with each text in it replaced; what has none keeps its identity. */
function eachText(
  value: unknown,
  replace: (text: string, path: readonly string[]) => string,
  path: readonly string[] = []
): unknown {
  if (typeof value === 'string') return replace(value, path);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item, at) => eachText(item, replace, [...path, String(at)]));
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, eachText(item, replace, [...path, name])])
  );
}

function hidesPart({ value, secrets }: { value: unknown; secrets: RecordedSecretValues }): boolean {
  if (typeof value === 'string') return hidesPartOf(value, secrets);
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value).some((item) => hidesPart({ value: item, secrets }));
}

/** What the record says was sent, or `undefined` where a reference in it had another version. */
function sentText(
  { resources }: RespelledReadsInput,
  logicalId: string,
  stored: unknown,
  { secrets }: { secrets: RecordedSecretValues }
): unknown {
  const tokens = [...referenceTokensIn(stored)];
  if (tokens.length === 0) return stored;
  if (typeof stored !== 'string') return undefined;
  let text = stored;
  for (const token of tokens) {
    const plaintext = resolvedPlaintextOf(secrets, token);
    if (plaintext === undefined) return undefined;
    if (!tokenVersionKept(resources[logicalId], token, secrets)) return undefined;
    text = text.split(token).join(plaintext);
  }
  return text;
}

const isUnread = (value: unknown): boolean =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  dispatchedIntrinsicKeyOf(value) !== undefined;

/** Whether `stored` can be what `shown` hides: the same text around each reference and mask. */
function mayStandFor(shown: unknown, stored: unknown): boolean {
  if (typeof shown === 'string') {
    if (typeof stored !== 'string') return false;
    let texts = [shown];
    for (const hidden of [SECRET_MASK, ...referenceTokensIn(shown)]) {
      texts = texts.flatMap((text) => text.split(hidden));
    }
    if (texts.length === 1) return shown === stored;
    const [first, last] = [texts[0]!, texts.at(-1)!];
    if (!stored.startsWith(first) || !stored.endsWith(last)) return false;
    let at = first.length;
    for (const text of texts.slice(1, -1)) {
      const found = stored.indexOf(text, at);
      if (found < 0) return false;
      at = found + text.length;
    }
    return at <= stored.length - last.length;
  }
  if (shown === null || typeof shown !== 'object') return isDeepStrictEqual(shown, stored);
  if (stored === null || typeof stored !== 'object') return false;
  const keys = Object.keys(shown);
  return (
    keys.length === Object.keys(stored).length &&
    keys.every(
      (key) =>
        Object.hasOwn(stored, key) &&
        mayStandFor(
          (shown as Record<string, unknown>)[key],
          (stored as Record<string, unknown>)[key]
        )
    )
  );
}
