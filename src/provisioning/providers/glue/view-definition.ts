/**
 * go-to-k/cdkd#8457: a multi-dialect (Glue Data Catalog) view's
 * `TableInput.ViewDefinition`, which `GetTable` returns and the read used to
 * leave out: a template baseline reported it removed on every run, a change to
 * the view was never drift, and `drift --revert` of any other drift sent the
 * read's `StorageDescriptor` without it, which AWS refuses on a view.
 *
 * What the read returns, per dialect (us-east-1, 2026-12-17, throwaway views):
 * - a SPARK representation reads back as declared: `Dialect`,
 *   `DialectVersion`, `ViewOriginalText`, and `ViewExpandedText` only when
 *   declared. `UpdateTable` takes it back.
 * - an ATHENA representation (validated through a `VIEW_VALIDATION_ATHENA`
 *   connection) reads back with `ViewOriginalText` rewritten to an encoded
 *   `/* Presto View: ... *\/` form, an added `ViewExpandedText` and no
 *   `ValidationConnection`. `UpdateTable` refuses that form ("View Expanded
 *   Text is not supported."); it takes the template's SQL and connection.
 * - no representation's `ValidationConnection` is returned.
 * - representations come back ordered by dialect, whatever order was
 *   declared; `SubObjects` (the referenced tables) are filled by AWS.
 *
 * So the read keeps a SPARK representation's text and only `Dialect` /
 * `DialectVersion` of any other (REDSHIFT is unmeasured), drift compares
 * through {@link canonicalizeViewDefinitionForDrift} on both sides, and a
 * revert leaves an unchanged view alone and refuses to rewrite one it cannot
 * read back ({@link viewRevertPlan}).
 */
import { asRecord } from './shared.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

type Bag = Record<string, unknown>;

/** The one dialect whose SQL `GetTable` returns as declared (measured). */
const ROUND_TRIP_DIALECT = 'SPARK';
const TEXT_MEMBERS = ['ViewOriginalText', 'ViewExpandedText'] as const;

const present = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * `GetTable`'s `ViewDefinition` as CloudFormation's `ViewDefinitionInput`,
 * member by member: `Definer`, `IsProtected`, `SubObjects` and each
 * representation's `Dialect` / `DialectVersion`, plus its SQL text only for a
 * SPARK one. Never `ValidationConnection` (no read returns it), nor members
 * CloudFormation does not declare (`IsStale`, `ViewVersionId`, ...).
 * `undefined` when the table holds no view definition.
 */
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

/** A representation as drift compares it: no connection, and no SQL but a SPARK one's. */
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
/** Dialect order, then dialect version. */
const byDialect = (a: Bag, b: Bag): number =>
  text(a['Dialect']).localeCompare(text(b['Dialect'])) ||
  text(a['DialectVersion']).localeCompare(text(b['DialectVersion']));

/**
 * The provider's `canonicalizeDriftProperties` for `AWS::Glue::Table`,
 * applied to both comparison sides: a view's representations without the
 * members no read returns as sent ({@link comparableRepresentation}),
 * ordered by dialect, and its `SubObjects` sorted. A list holding anything
 * but objects (or, for `SubObjects`, strings) is left as it is. Returns the
 * input by identity when nothing applies; never mutates it.
 */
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
 * Whether `view` (a built `ViewDefinition`) is a validated view without a
 * SPARK representation, for which `UpdateTable` refuses a `StorageDescriptor`
 * ("Storage descriptor may not be defined when creating a validated Glue
 * view") and `SubObjects` ("SubObjects may not be defined for validated Glue
 * views"), both of which the read reports (measured on an ATHENA-only view).
 * A view with a SPARK representation needs both instead ("Storage Descriptor
 * and columns must be provided with View Definition!").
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

/** What a `drift --revert` sends for a table's view ({@link viewRevertPlan}). */
export type ViewRevertPlan =
  | { kind: 'send' }
  | { kind: 'keep-live-view' }
  | { kind: 'refuse'; why: string };

/** `value` with its object keys in sorted order, for an equality test. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  const record = asRecord(value);
  if (record === undefined) return value;
  const out: Bag = {};
  for (const key of Object.keys(record).sort()) out[key] = sortedKeys(record[key]);
  return out;
}
const stableJson = (value: unknown): string => JSON.stringify(sortedKeys(value)) ?? 'undefined';
/** `value` as drift compares it. */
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
 * How a `drift --revert` (desired `TableInput` built from the read and the
 * baseline, `previous` the read) treats the live view. `UpdateTable` keeps a
 * view's definition and storage descriptor when the update carries neither
 * (measured), and the read cannot return an ATHENA representation's SQL in a
 * form AWS takes back, so:
 * - no live view: `send`, as for any table;
 * - the view the baseline records, unchanged: `keep-live-view`, the update
 *   sends neither the view nor its storage descriptor, so a revert of other
 *   drift never rewrites the view (nor its SQL, which may have changed since
 *   detection);
 * - a changed view of SPARK representations only, whose SQL the read returns:
 *   `send` (the read's form, measured to be taken);
 * - otherwise `refuse`, before any write: a view with another dialect cannot
 *   be put back from a read, a baseline without a view cannot remove the live
 *   one, and a storage descriptor changes only with the view.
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
  if (comparableView(want) === comparableView(live)) {
    if (
      sameJson(asRecord(desired)?.['StorageDescriptor'], asRecord(previous)?.['StorageDescriptor'])
    ) {
      return { kind: 'keep-live-view' };
    }
    // The storage descriptor goes only with the view: a SPARK-only one is
    // sent in the read's form, which AWS takes (measured).
    if (sparkOnly) return { kind: 'send' };
    return {
      kind: 'refuse',
      why:
        `a view's StorageDescriptor changes only with its ViewDefinition, which did not drift. ` +
        `Record the live value with ${accept}, or apply the template with ${deploy}`,
    };
  }
  if (sparkOnly) return { kind: 'send' };
  return {
    kind: 'refuse',
    why:
      `the view holds a representation other than SPARK, whose SQL GetTable returns in a ` +
      `form UpdateTable refuses, so cdkd cannot put its definition back. Record the live view ` +
      `with ${accept}, or apply the template with ${deploy}`,
  };
}
