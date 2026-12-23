/**
 * GetTable returns ATHENA view SQL rewritten in a form UpdateTable refuses, and never returns
 * ValidationConnection. REDSHIFT is unmeasured.
 */
import { asRecord } from './shared.js';
import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import { noEchoLeavesOf } from '../../../deployment/secret-redaction/noecho-leaves.js';
import {
  mentionsDynamicReference,
  type RecordedProvenanceFields,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

type Bag = Record<string, unknown>;

const ROUND_TRIP_DIALECT = 'SPARK';
const TEXT_MEMBERS = ['ViewOriginalText', 'ViewExpandedText'] as const;

const present = (value: unknown): boolean => value !== undefined && value !== null;

export function viewDefinitionAsCfn(value: unknown): Bag | undefined {
  const view = asRecord(value);
  if (view === undefined) return undefined;
  const out: Bag = {};
  if (present(view['Definer'])) out['Definer'] = view['Definer'];
  if (present(view['IsProtected'])) out['IsProtected'] = view['IsProtected'];
  if (Array.isArray(view['SubObjects'])) out['SubObjects'] = [...view['SubObjects']];
  if (Array.isArray(view['Representations'])) {
    out['Representations'] = view['Representations'].map((item) => {
      const rep = asRecord(item) ?? {};
      const mapped: Bag = {};
      if (present(rep['Dialect'])) mapped['Dialect'] = rep['Dialect'];
      if (present(rep['DialectVersion'])) mapped['DialectVersion'] = rep['DialectVersion'];
      if (rep['Dialect'] === ROUND_TRIP_DIALECT) {
        for (const key of TEXT_MEMBERS) if (present(rep[key])) mapped[key] = rep[key];
      }
      return mapped;
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function comparableRepresentation(rep: Bag): Bag {
  const drop = [
    'ValidationConnection',
    ...(rep['Dialect'] === ROUND_TRIP_DIALECT ? [] : TEXT_MEMBERS),
  ].filter((key) => key in rep);
  if (drop.length === 0) return rep;
  const out: Bag = {};
  for (const key of Object.keys(rep)) if (!drop.includes(key)) out[key] = rep[key];
  return out;
}

const text = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
const byDialect = (a: Bag, b: Bag): number =>
  text(a['Dialect']).localeCompare(text(b['Dialect'])) ||
  text(a['DialectVersion']).localeCompare(text(b['DialectVersion']));

export function canonicalizeViewDefinitionForDrift(properties: Bag): Bag {
  const input = asRecord(properties['TableInput']);
  const view = asRecord(input?.['ViewDefinition']);
  if (input === undefined || view === undefined) return properties;
  const next: Bag = { ...view };
  let changed = false;
  const reps = view['Representations'];
  if (Array.isArray(reps) && reps.every((rep) => asRecord(rep) !== undefined)) {
    const comparable = (reps as Bag[]).map(comparableRepresentation);
    const sorted = [...comparable].sort(byDialect);
    if (sorted.some((rep, index) => rep !== reps[index])) {
      next['Representations'] = sorted;
      changed = true;
    }
  }
  const subObjects = view['SubObjects'];
  if (Array.isArray(subObjects) && subObjects.every((item) => typeof item === 'string')) {
    const sorted = [...(subObjects as string[])].sort();
    if (sorted.some((item, index) => item !== subObjects[index])) {
      next['SubObjects'] = sorted;
      changed = true;
    }
  }
  return changed ? { ...properties, TableInput: { ...input, ViewDefinition: next } } : properties;
}

/**
 * GetTable leaves the SQL out for a caller Lake Formation does not make an administrator, so a text
 * only one side holds says nothing about the view. The other side takes it: --revert sends the SQL.
 * A snapshot captured without it first takes the text last deployed (`properties`), unless that text
 * holds a dynamic reference or a mask: neither is the SQL that was sent.
 */
export function withUnreadViewText(
  baseline: Bag,
  aws: Bag,
  properties: Bag = {},
  provenance: RecordedProvenanceFields = {}
): { baseline: Bag; aws: Bag } {
  const [sent, read] = [representationsOf(baseline), representationsOf(aws)];
  if (sent === undefined || read === undefined) return { baseline, aws };
  const holdsText = (rep: Bag): boolean => TEXT_MEMBERS.some((key) => present(rep[key]));
  const complete = (own: Bag[], others: Bag[]): Bag[] =>
    own.map((rep) => {
      if (rep['Dialect'] !== ROUND_TRIP_DIALECT || holdsText(rep)) return rep;
      const same = others.filter((item) => byDialect(item, rep) === 0);
      if (same.length !== 1 || !holdsText(same[0]!)) return rep;
      const out = { ...rep };
      for (const key of TEXT_MEMBERS) if (present(same[0]![key])) out[key] = same[0]![key];
      return out;
    });
  const masked = noEchoLeavesOf(provenance);
  const deployed = (representationsOf(properties) ?? []).filter(
    (rep, index) => !TEXT_MEMBERS.some((key) => isRedactedText(rep[key], index, key, masked))
  );
  const known = complete(sent, deployed);
  return {
    baseline: withRepresentations(baseline, sent, complete(known, read)),
    aws: withRepresentations(aws, read, complete(read, known)),
  };
}

/** A record that does not say where it holds a mask is judged by its text. */
function isRedactedText(
  text: unknown,
  index: number,
  key: string,
  masked: ReadonlyArray<ReadonlyArray<string | number>> | undefined
): boolean {
  if (typeof text !== 'string') return false;
  if (text === SECRET_MASK || mentionsDynamicReference(text)) return true;
  if (masked === undefined) return text.includes(SECRET_MASK);
  const path = ['TableInput', 'ViewDefinition', 'Representations', index, key];
  return masked.some(
    (leaf) => leaf.length <= path.length && leaf.every((part, at) => part === path[at])
  );
}

const viewOf = (properties: Bag): unknown => asRecord(properties['TableInput'])?.['ViewDefinition'];

function holdsUnreadText(view: unknown): boolean {
  const reps = asRecord(view)?.['Representations'];
  return (
    Array.isArray(reps) &&
    reps.some((item) => {
      const rep = asRecord(item);
      return (
        rep?.['Dialect'] === ROUND_TRIP_DIALECT && !TEXT_MEMBERS.some((key) => present(rep[key]))
      );
    })
  );
}

function representationsOf(properties: Bag): Bag[] | undefined {
  const view = asRecord(asRecord(properties['TableInput'])?.['ViewDefinition']);
  const reps = view?.['Representations'];
  if (!Array.isArray(reps) || reps.some((rep) => asRecord(rep) === undefined)) return undefined;
  return reps as Bag[];
}

function withRepresentations(properties: Bag, before: Bag[], after: Bag[]): Bag {
  if (after.every((rep, index) => rep === before[index])) return properties;
  const input = asRecord(properties['TableInput'])!;
  const view = asRecord(input['ViewDefinition'])!;
  return {
    ...properties,
    TableInput: { ...input, ViewDefinition: { ...view, Representations: after } },
  };
}

/**
 * UpdateTable refuses StorageDescriptor and SubObjects on a validated view without SPARK; a view
 * with a SPARK representation needs both.
 */
export function isValidatedViewWithoutSpark(view: unknown): boolean {
  const reps = asRecord(view)?.['Representations'];
  if (!Array.isArray(reps) || reps.length === 0) return false;
  const items = reps.map((rep) => asRecord(rep) ?? {});
  return (
    items.every((rep) => rep['Dialect'] !== ROUND_TRIP_DIALECT) &&
    items.some(
      (rep) => typeof rep['ValidationConnection'] === 'string' && rep['ValidationConnection'] !== ''
    )
  );
}

export type ViewRevertPlan =
  | { kind: 'send' }
  | { kind: 'keep-live-view' }
  | { kind: 'refuse'; why: string };

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  const record = asRecord(value);
  if (record === undefined) return value;
  const out: Bag = {};
  for (const key of Object.keys(record).sort()) out[key] = sortedKeys(record[key]);
  return out;
}
const stableJson = (value: unknown): string => JSON.stringify(sortedKeys(value)) ?? 'undefined';
const comparableView = (value: unknown): string =>
  stableJson(
    (
      canonicalizeViewDefinitionForDrift({ TableInput: { ViewDefinition: value } })[
        'TableInput'
      ] as Bag
    )['ViewDefinition']
  );
const sameJson = (a: unknown, b: unknown): boolean => stableJson(a) === stableJson(b);

/**
 * UpdateTable keeps the view and storage descriptor if neither is sent; only SPARK SQL reads back
 * re-sendable.
 */
export function viewRevertPlan(desired: unknown, previous: unknown): ViewRevertPlan {
  const live = asRecord(previous)?.['ViewDefinition'];
  if (live === undefined) return { kind: 'send' };
  const want = asRecord(desired)?.['ViewDefinition'];
  const accept = proseQuoted(cdkdRemedy('cdkd drift', '--accept'));
  const deploy = proseQuoted(cdkdRemedy('cdkd deploy'));
  if (want === undefined) {
    return {
      kind: 'refuse',
      why:
        `the live table is a view the drift baseline records no ViewDefinition for, and ` +
        `UpdateTable cannot turn a view back into a table. Record the live view with ${accept}`,
    };
  }
  const reps = asRecord(want)?.['Representations'];
  const sparkOnly =
    Array.isArray(reps) &&
    reps.length > 0 &&
    reps.every((rep) => asRecord(rep)?.['Dialect'] === ROUND_TRIP_DIALECT);
  const sendSpark: ViewRevertPlan = holdsUnreadText(live)
    ? {
        kind: 'refuse',
        why:
          `GetTable returns the view's SQL only to a Lake Formation administrator, so an SQL ` +
          `changed outside cdkd would be overwritten unseen. Apply the template with ${deploy}`,
      }
    : { kind: 'send' };
  const read = withUnreadViewText(
    { TableInput: { ViewDefinition: want } },
    { TableInput: { ViewDefinition: live } }
  );
  if (comparableView(viewOf(read.baseline)) === comparableView(viewOf(read.aws))) {
    if (
      sameJson(asRecord(desired)?.['StorageDescriptor'], asRecord(previous)?.['StorageDescriptor'])
    ) {
      return { kind: 'keep-live-view' };
    }
    if (sparkOnly) return sendSpark;
    return {
      kind: 'refuse',
      why:
        `a view's StorageDescriptor changes only with its ViewDefinition, which did not drift. ` +
        `Record the live value with ${accept}, or apply the template with ${deploy}`,
    };
  }
  if (sparkOnly) return sendSpark;
  return {
    kind: 'refuse',
    why:
      `the view holds a representation other than SPARK, whose SQL GetTable returns in a ` +
      `form UpdateTable refuses, so cdkd cannot put its definition back. Record the live view ` +
      `with ${accept}, or apply the template with ${deploy}`,
  };
}
