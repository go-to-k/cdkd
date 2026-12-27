import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import { outputReferenceProvenanceOf } from './reference-provenance-record.js';
import {
  holdsUnsourcedProperty,
  rebuildableOutput,
} from './secret-redaction/masked-sources/records.js';
import { eachAttributeRead } from './nested-output-reads.js';
import type { ReferenceProvenance } from '../types/state.js';
import {
  attributeParts,
  holdsParts,
  holdsSecretPart,
  holdsWhatIsRead,
  type PartsMove,
  type ReadInputs,
  partsMove,
  partsOf,
  propertyParts,
  readsSecret,
  referenceParts,
  secretsRead,
  templateMove,
  withPartsReplaced,
  writtenParts,
  versionChoices,
} from './moved-source-reads.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';

export type PublishedState = Pick<StackState, 'outputs'> &
  Partial<Pick<StackState, 'outputReferenceProvenance' | 'outputMaskedSources'>>;

type Parts = readonly MaskedSource[];
/**
 * `versions`: only a rotation, which the plan does not read, can move the value. `upstream`: only
 * another answer of a resource that the one it reads is built from.
 */
type Verdict = 'changed' | 'deferred' | 'upstream' | 'versions' | 'unchanged';
/** `shifted`: the text edited stands beside a cut that a delimiter inside a secret could shift. */
type Move = 'moved' | 'shifted' | 'unknown' | 'upstream' | 'same';

export interface ExportPlan {
  changes: ReadonlyMap<string, ResourceChange>;
  records: Readonly<Record<string, ResourceState>>;
  /** The template properties of a resource, with each `Fn::If` replaced by its taken arm. */
  propertiesOf: (logicalId: string) => Readonly<Record<string, unknown>> | undefined;
  /** Whether only the update tells what the resource returns, as for a custom resource or a nested stack. */
  answersFreely: (logicalId: string) => boolean;
}

/** What a published value that holds a secret is built from, or `undefined` where state is silent. */
export function publishedParts(state: PublishedState, name: string): Parts | undefined {
  const value: unknown = Object.hasOwn(state.outputs, name) ? state.outputs[name] : undefined;
  if (typeof value !== 'string') return undefined;
  const source = value.includes(SECRET_MASK)
    ? rebuildableOutput(state, name)?.[0]?.source
    : undefined;
  const parts =
    source === undefined
      ? value.includes(SECRET_MASK)
        ? undefined
        : referenceParts(value, outputReferenceProvenanceOf(state, name))
      : partsOf(source);
  return parts !== undefined && holdsSecretPart(parts) ? parts : undefined;
}

/** Whether the records show a secret in what the template value gives, or all that it gives. */
export const readsSecretsOf = (value: unknown, records: ExportPlan['records']): boolean =>
  writtenParts(value, { records }) !== undefined || readsSecret(value, { records });

/**
 * Whether the output's template value, with each `Fn::If` replaced by its taken arm, still gives
 * what is `published`. For `unknown`, `now` is what it gives.
 */
export function templateExportMove(
  published: Parts,
  value: unknown,
  records: ExportPlan['records'],
  texts: ReadInputs['texts'] = new Map()
): { move: PartsMove; now?: Parts } {
  return (
    templateMove(value, published, { records, texts }) ?? {
      move: holdsWhatIsRead(published, value, { records }) ? 'same' : 'moved',
    }
  );
}

/**
 * Whether the plan moves a published value that holds a secret, where its template still gives it.
 * Two masks look alike, and so do two versions of one reference: what they are built from decides,
 * and for a version that only the update reads, the comparison waits until then.
 */
export function maskedExportVerdict(
  published: Parts,
  owners: ReadonlyMap<string, ReadonlySet<string>>,
  plan: ExportPlan
): Verdict {
  const { changes, records } = plan;
  let verdict: Verdict = 'unchanged';
  for (const [id, attributes] of owners) {
    const change = changes.get(id);
    const record = Object.hasOwn(records, id) ? records[id] : undefined;
    if (change?.changeType !== 'UPDATE' || record === undefined) continue;
    // A cut kept in the clear under another attribute name reads as unmoved: only the producer knows
    // that the attribute follows the property.
    const free = plan.answersFreely(id);
    const follows =
      free ||
      holdsUnsourcedProperty(record) ||
      [...attributes].some(
        (name) =>
          Object.hasOwn(record.properties ?? {}, name) ||
          Object.keys(record.properties ?? {}).some((key) =>
            propertyParts(record, key).some((parts) => !parts.every(isCutOrText))
          )
      );
    if (!follows) {
      // The template itself shows another text or piece.
      const keys = Object.keys(record.properties ?? {});
      if (keys.some((key) => moveOf(published, id, key, plan) === 'moved')) return 'changed';
      continue;
    }
    const move = free
      ? 'unknown'
      : worst(Object.keys(record.properties ?? {}).map((key) => moveOf(published, id, key, plan)));
    if (move === 'moved' || move === 'shifted') return 'changed';
    if (move === 'unknown') verdict = 'deferred';
    else if (move === 'upstream' && verdict !== 'deferred') verdict = 'upstream';
    else if (verdict === 'unchanged') verdict = 'versions';
  }
  return verdict;
}

/**
 * Whether the template gives the property `key` another value than the one in `published`, a
 * rotation of its secrets aside. A resource may be planned only because the one it reads is.
 */
function moveOf(published: Parts, id: string, key: string, plan: ExportPlan): Move {
  const { changes, records, propertiesOf, answersFreely } = plan;
  const change = changes.get(id);
  const record = Object.hasOwn(records, id) ? records[id] : undefined;
  if (change?.changeType !== 'UPDATE') return 'same';
  if (record === undefined || answersFreely(id)) return 'unknown';
  if (!change.propertyChanges?.some(({ path }) => path.split('.')[0] === key)) return 'same';
  const held = propertyParts(record, key).filter((parts) => holdsParts(published, parts));
  if (held.length === 0) {
    // A mask that nothing sources may be the one that is published.
    return holdsUnsourcedProperty({ ...record, properties: { [key]: record.properties?.[key] } })
      ? 'unknown'
      : 'same';
  }
  const properties = propertiesOf(id);
  if (!properties || !Object.hasOwn(properties, key)) return 'unknown';
  const node = properties[key];
  const reads = held.flatMap((parts) =>
    [...secretsRead(parts)].map((read) => JSON.parse(read) as [string, string | null, string?])
  );
  const tried =
    held.length === 1 && reads.every(([, version]) => typeof version === 'string')
      ? versionChoices(reads).map((choice) => {
          const versionOf = (token: string): ReferenceProvenance => {
            const [, version, region] = choice(token) ?? [token, 'not read'];
            return { versions: [version!], ...(typeof region === 'string' && { region }) };
          };
          return templateMove(node, held[0]!, { records, versionOf });
        })
      : [];
  const built = tried.find((one) => one?.move === 'same') ?? tried[0];
  const own = built?.move ?? 'unknown';
  if (own === 'moved') {
    // The published value may be a cut that leaves the edited text out.
    const now = withPartsReplaced(published, held[0]!, built!.now);
    const move = partsMove(now, published);
    return move === 'unknown' ? 'shifted' : move;
  }
  const moves: Move[] = [own];
  eachAttributeRead(node, (target, attribute) => {
    const parts = attribute === undefined ? undefined : attributeParts(records, target, attribute);
    if (parts === undefined || !held.some((own) => holdsParts(own, parts))) return;
    if (changes.get(target)?.changeType === 'UPDATE' && answersFreely(target)) {
      moves.push('upstream');
      return;
    }
    for (const name of Object.keys(records[target]!.properties ?? {})) {
      if (propertyParts(records[target]!, name).some((own) => holdsParts(parts, own))) {
        moves.push(moveOf(published, target, name, plan));
      }
    }
  });
  return worst(moves);
}

const worst = (moves: readonly Move[]): Move =>
  (['moved', 'shifted', 'unknown', 'upstream'] as const).find((move) => moves.includes(move)) ??
  'same';

const isCutOrText = (part: MaskedSource): boolean =>
  typeof part === 'string' || (!Array.isArray(part) && 'cut' in part);
