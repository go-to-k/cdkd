import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import { outputReferenceProvenanceOf } from './reference-provenance-record.js';
import { rebuildableOutput } from './secret-redaction/masked-sources.js';
import {
  builtParts,
  holdsParts,
  holdsSecretPart,
  partsOf,
  propertyParts,
  referenceParts,
  secretsRead,
} from './secret-redaction/moved-source-reads.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';

export type PublishedState = Pick<StackState, 'outputs'> &
  Partial<Pick<StackState, 'outputReferenceProvenance' | 'outputMaskedSources'>>;

type Parts = readonly MaskedSource[];
type Verdict = 'changed' | 'deferred' | 'unchanged';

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

/**
 * Whether the plan moves a published value that holds a secret. Two masks look alike, and so do two
 * versions of one reference: what they are built from decides, and for a version that only the
 * update reads, the comparison waits until then.
 */
export function maskedExportVerdict(
  published: Parts,
  /** The output's template value, with each `Fn::If` replaced by its taken arm. */
  value: unknown,
  owners: ReadonlyMap<string, ReadonlySet<string>>,
  changes: ReadonlyMap<string, ResourceChange>,
  records: Readonly<Record<string, ResourceState>>
): Verdict {
  const built = builtParts(value, { records });
  if (built !== undefined && movedParts(built, published)) return 'changed';
  let verdict: Verdict = 'unchanged';
  for (const [id, attributes] of owners) {
    const change = changes.get(id);
    const record = Object.hasOwn(records, id) ? records[id] : undefined;
    if (change?.changeType !== 'UPDATE' || record === undefined) continue;
    // A cut kept in the clear under another attribute name reads as unmoved: only the producer knows
    // that the attribute follows the property.
    const follows = [...attributes].some(
      (name) =>
        Object.hasOwn(record.properties ?? {}, name) ||
        Object.keys(record.properties ?? {}).some((key) =>
          propertyParts(record, key).some((parts) => !parts.every(isCutOrText))
        )
    );
    if (!follows) continue;
    const moved = (change.propertyChanges ?? []).some(({ path }) =>
      propertyParts(record, path.split('.')[0]!).some((parts) => holdsParts(published, parts))
    );
    if (moved) return 'changed';
    verdict = 'deferred';
  }
  return verdict;
}

const isCutOrText = (part: MaskedSource): boolean =>
  typeof part === 'string' || (!Array.isArray(part) && 'cut' in part);

/**
 * Whether two recipes give different values. One value can be cut in more than one way: where the
 * cuts are written differently, only the secrets and their versions are compared.
 */
export function movedParts(a: Parts, b: Parts): boolean {
  if (JSON.stringify(a) === JSON.stringify(b)) return false;
  const [readA, readB] = [secretsRead(a), secretsRead(b)];
  if (readA.size !== readB.size || [...readA].some((read) => !readB.has(read))) return true;
  const secret = (parts: Parts): string =>
    JSON.stringify(parts.filter((part) => typeof part !== 'string'));
  return secret(a) === secret(b);
}
