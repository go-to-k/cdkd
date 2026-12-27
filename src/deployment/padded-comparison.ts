/**
 * Every cdkd before #9422 bound a parameter's text untrimmed, and every one before #9493 wrote a
 * Number parameter's number into Fn::Join / Fn::Sub, so its records hold what that gave. A property
 * whose record differs from today's value only because of that is no change: an upgrade never
 * replaces or updates a resource whose template did not change.
 */
import type { ResourceChange } from '../types/state.js';
import { mentionsMask } from './secret-redaction/recorded-secrecy.js';

type Changes = ReadonlyMap<string, ResourceChange>;

/** A Number parameter's given text, with the number's text: `1.50` → `1.5`. */
export type NumberSpellings = ReadonlyMap<string, string>;

function renumbered(text: string, numbers: NumberSpellings | undefined): string {
  let out = text;
  // Longest first: `1.50` before `1.5`.
  for (const given of [...(numbers?.keys() ?? [])].sort((a, b) => b.length - a.length)) {
    out = out.split(given).join(numbers!.get(given)!);
  }
  return out;
}

/** The rows today's comparison lists that the untrimmed comparison of the same records does not. */
export function paddedRows(
  changes: Changes,
  untrimmed: Changes,
  padding?: string,
  numbers?: NumberSpellings
): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const before = untrimmed.get(logicalId);
    if (before === undefined) continue;
    if (before.changeType !== 'UPDATE' && before.changeType !== 'NO_CHANGE') continue;
    if (before.resourceType !== change.resourceType) continue;
    const listed = new Set((before.propertyChanges ?? []).map((row) => row.path));
    // Only a row whose two sides differ by whitespace, or that the record cannot show: a value the
    // untrimmed binding happens to give can also be a real change (`Fn::Select` over a split).
    const paths = new Set(
      (change.propertyChanges ?? [])
        .filter(
          (row) =>
            !listed.has(row.path) &&
            (sameAroundPadding(row.oldValue, row.newValue, padding, numbers) ||
              mentionsMask(JSON.stringify(row.oldValue) ?? ''))
        )
        .map((row) => row.path)
    );
    if (paths.size > 0) found.set(logicalId, paths);
  }
  return found;
}

/** `changes` without `rows`; a resource left with nothing to change is unchanged. */
export function withoutPaddedRows(
  changes: Map<string, ResourceChange>,
  rows: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, ResourceChange> {
  for (const [logicalId, paths] of rows) {
    const change = changes.get(logicalId);
    if (change === undefined || change.changeType !== 'UPDATE') continue;
    const left = (change.propertyChanges ?? []).filter((row) => !paths.has(row.path));
    const unchanged =
      left.length === 0 &&
      (change.attributeChanges?.length ?? 0) === 0 &&
      change.nestedChildHeal !== true &&
      change.nestedStackTagsChanged !== true &&
      change.providerReplacement === undefined;
    changes.set(logicalId, {
      ...change,
      propertyChanges: left,
      ...(unchanged && { changeType: 'NO_CHANGE' as const }),
    });
  }
  return changes;
}

/**
 * Today's changes, compared around the padding. `settle` leaves a dropped row's record as this
 * version records it, so the next deploy compares equal without an untrimmed comparison.
 */
export async function changesAroundPadding({
  now,
  untrimmed,
  settle,
  padding,
  numbers,
  unavailable,
}: {
  now: () => Promise<Map<string, ResourceChange>>;
  /** The comparison over the same records with the untrimmed bindings; undefined when it fails. */
  untrimmed: () => Promise<Changes | undefined>;
  settle?: (logicalId: string, key: string) => Promise<void>;
  /** The whitespace the binding trimmed (`paddingBetween`). */
  padding?: string;
  numbers?: NumberSpellings | undefined;
  /** Told when the untrimmed comparison failed where today's plans a replacement. */
  unavailable?: () => void;
}): Promise<Map<string, ResourceChange>> {
  let changes = await now();
  if (![...changes.values()].some((change) => change.changeType === 'UPDATE')) return changes;
  const before = await untrimmed();
  if (before === undefined) {
    const replaces = [...changes.values()].some((change) =>
      (change.propertyChanges ?? []).some((row) => row.requiresReplacement)
    );
    if (replaces) unavailable?.();
    return changes;
  }
  const rows = paddedRows(changes, before, padding, numbers);
  if (rows.size === 0) return changes;
  if (settle !== undefined) {
    for (const [logicalId, paths] of rows) {
      for (const path of paths) await settle(logicalId, path);
    }
    changes = await now();
  }
  return withoutPaddedRows(changes, rows);
}

/**
 * Whether two values differ only by whitespace, a base64 text compared by what it encodes: what an
 * untrimmed and a trimmed binding of the same parameter text give.
 */
export function sameAroundPadding(
  a: unknown,
  b: unknown,
  /** The whitespace a binding trimmed: only these characters are ignored. */
  padding = '\t\n\r ',
  /** Each text a Number parameter was given, with the number's text an earlier cdkd wrote for it. */
  numbers?: NumberSpellings
): boolean {
  const ignored = new RegExp(
    `[${[...new Set(padding)].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}]+`,
    'g'
  );
  const decoded = (run: string): string => {
    for (let at = 0; at < 4 && at < run.length; at++) {
      const part = run.slice(at);
      if (part.length % 4 !== 0) continue;
      const plain = Buffer.from(part, 'base64').toString('utf8');
      // Text only (an ANSI escape included): a word that happens to be valid base64 decodes to
      // control bytes.
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f\ufffd]/.test(plain)) continue;
      if (Buffer.from(plain, 'utf8').toString('base64') === part) return run.slice(0, at) + plain;
    }
    return run;
  };
  // An encoded text can be encoded again.
  const plainOf = (leaf: string): string => {
    let out = leaf;
    for (let depth = 0; depth < 4; depth++) {
      const next = out.replace(/[A-Za-z0-9+/]{2,}={0,2}/g, decoded);
      if (next === out) break;
      out = next;
    }
    return out;
  };
  const text = (value: unknown): string =>
    JSON.stringify(value, (_key, leaf: unknown) =>
      typeof leaf === 'string' ? renumbered(plainOf(leaf), numbers).replace(ignored, '') : leaf
    ) ?? '';
  return text(a) === text(b);
}

export const UNTRIMMED_COMPARISON_FAILED =
  'cdkd could not compare the records with the parameter values as an earlier cdkd bound them, with surrounding whitespace kept (go-to-k/cdkd#9422): a resource this deploy replaces or updates may differ only by that whitespace. Review the plan before deploying; a parameter value without the whitespace avoids it.';

/** The whitespace an untrimmed binding kept around the values a trimmed one gives. */
export function paddingBetween(
  untrimmed: Readonly<Record<string, unknown>> | undefined,
  trimmed: Readonly<Record<string, unknown>> | undefined
): string {
  const chars = new Set<string>();
  for (const [name, given] of Object.entries(untrimmed ?? {})) {
    const bound = trimmed?.[name];
    if (typeof given !== 'string' || given === String(bound ?? '')) continue;
    const text = String(bound ?? '');
    const at = given.indexOf(text);
    const around = at === -1 ? given : given.slice(0, at) + given.slice(at + text.length);
    for (const c of around) if (/[\t\n\r ]/.test(c)) chars.add(c);
  }
  return [...chars].join('');
}
