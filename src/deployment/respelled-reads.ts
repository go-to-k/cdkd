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
  maskedSourcesOf,
  rebuildableLeaves,
  sourceOf,
  withMaskedSources,
} from './secret-redaction/masked-sources.js';
import {
  attributeParts,
  builtParts,
  holdsSecretPart,
  propertyParts,
  secretsRead,
} from './secret-redaction/moved-source-reads.js';
import { dispatchedIntrinsicKeyOf } from './secret-redaction/dispatched-intrinsic.js';
import { resolvedPlaintextOf } from './secret-redaction/pairs.js';
import { tokenVersionKept } from './deploy-engine/update/legacy-spelling.js';
import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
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
      if (mentionsMask(stored)) {
        await takeReferenceSpelling(input, logicalId, key, node);
        continue;
      }
      if (!readsAcrossStacks(node) && !readsHiddenAttribute(node, input.resources)) continue;
      // Public text cut from a value with a secret: the records show it, and no secret is read.
      const built = builtParts(node, { records: input.resources });
      if (built !== undefined && !holdsSecretPart(built)) continue;
      const before = input.resources[logicalId]!.attributes;
      const verdict = await compare(input, logicalId, key, node, stored);
      hidAttributes ||= input.resources[logicalId]!.attributes !== before;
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
  // A plan cannot cut a secret: it leaves the expression.
  const shown = isUnread(given) ? SECRET_MASK : given;
  if (hides(stored) && !(mentionsMask(shown) && referenceTokensIn(shown).size === 0)) {
    return 'other';
  }
  const now = await input.read?.(structuredClone(node)).catch(() => undefined);
  // Without what it was built from, the value itself is the only evidence: it stays.
  if (
    now !== undefined &&
    secretsIn(now).size > 0 &&
    isDeepStrictEqual(now.value, sentText(input, logicalId, stored, now))
  ) {
    await respell(input, logicalId, key, node, shown, now);
    await nameProducerSources(input, node);
    return 'same';
  }
  const wanted = await producerSecrets(input, node);
  // Nothing says what the producer holds, as where an older cdkd masked it too.
  if (wanted.size === 0) return 'other';
  if (now !== undefined) {
    const read = secretsIn(now);
    if ([...wanted].every((secret) => read.has(secret))) return 'moved';
  }
  // Text around the secret that differs is a change of its own, and a producer of this stack may
  // be updated by this very run.
  const alike = JSON.stringify(node).includes('"Fn::Split"') || mayStandFor(shown, stored);
  if (!alike || !readsAcrossStacks(node)) return 'other';
  input.warn(
    safeMsg`${logicalId}: ${key} reads a value that holds a secret. An older cdkd recorded the value itself, and ${
      input.read === undefined
        ? 'a diff reads no secret to compare it with: it is shown as unchanged, and `cdkd deploy` compares it'
        : 'the version of the secret it was built from cannot be read any more, so it is treated as unchanged and not sent. To send the value of today, edit the property in the template'
    }.`
  );
  const record = input.resources[logicalId]!;
  const next = {
    ...record,
    properties: { ...record.properties, [key]: shown },
  } as ResourceState;
  // The mark keeps the doubt for the next deploy: the record no longer shows the value sent.
  input.resources[logicalId] =
    input.read === undefined
      ? next
      : withSecretResends(next, new Map([[key, { move: 'unknown' }]]));
  return 'same';
}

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
      const source = sourceOf(leaf, secrets);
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
  shown: unknown,
  { value, secrets }: { value: unknown; secrets: RecordedSecretValues }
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
  // The next plan compares with what the producer shows. No needle finds a short cut.
  if (typeof shown === 'string' && mentionsMask(shown)) redacted[key] = shown;
  else if (typeof value === 'string' && !hides(redacted[key]) && sourceOf(value, secrets)) {
    redacted[key] = SECRET_MASK;
  }
  const raw = { ...record, properties: { ...record.properties, [key]: value } } as ResourceState;
  const holdsSecret = (text: unknown): boolean =>
    typeof text === 'string' && !hides(text) && secretsIn({ value: text, secrets }).size > 0;
  // As a run that updates the resource spells it.
  const hidden = (text: unknown): unknown => {
    const spelled = redactForState(text, { provenance: 'value-scan', secrets });
    return hides(spelled) ? spelled : SECRET_MASK;
  };
  const copies = Object.entries((record.attributes ?? {}) as Record<string, unknown>).filter(
    ([name, text]) => holdsSecret(text) || (name === key && isDeepStrictEqual(text, value))
  );
  let next = withMaskedSources(
    raw,
    {
      ...raw,
      properties: { ...record.properties, ...redacted },
      ...(copies.length > 0 && {
        attributes: {
          ...record.attributes,
          ...Object.fromEntries(
            copies.map(([name, text]) => [name, name === key ? redacted[key] : hidden(text)])
          ),
        },
      }),
    } as ResourceState,
    secrets,
    record
  );
  const tokens = [...referenceTokensIn(redacted)];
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
  input.resources[logicalId] = mentionsMask(redacted)
    ? ((await input.recorded?.(next, logicalId, key)) ?? next)
    : next;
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
