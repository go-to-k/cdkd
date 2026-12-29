import { TAKEN_AWAY_MOVED_ATTRS } from '../../analyzer/diff-calculator/moved-attr-lifetime.js';
import {
  recordedSecrecyOf,
  type RecordedSecrecySource,
} from '../secret-redaction/recorded-secrecy.js';

const ROLLBACK_MOVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = TAKEN_AWAY_MOVED_ATTRS;

export const BARE_NUMBER = /^[0-9]+$/;

export function revisionValues(
  resourceType: string,
  record: RecordedSecrecySource | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  if (!Object.hasOwn(ROLLBACK_MOVED_ATTRS, resourceType)) return out;
  const attributes = record?.attributes;
  if (attributes === null || typeof attributes !== 'object') return out;
  for (const attr of ROLLBACK_MOVED_ATTRS[resourceType]!) {
    const value = Object.hasOwn(attributes, attr)
      ? (attributes as Record<string, unknown>)[attr]
      : undefined;
    // A masked or unresolved value is no token: it would rewrite every masked leaf of a reader.
    if (
      typeof value === 'string' &&
      value !== '' &&
      !BARE_NUMBER.test(value) &&
      recordedSecrecyOf(record, { field: 'attributes', key: attr }) === 'clear'
    ) {
      out.set(attr, value);
    }
  }
  return out;
}

/** Attributes AWS returns as one `|`-joined list, with the one naming each entry in its order. */
const JOINED_LIST_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'AWS::ServiceCatalog::CloudFormationProduct': {
    ProvisioningArtifactIds: 'ProvisioningArtifactNames',
  },
};

/** The list only gained entries: a reader holding the old text may have taken just those. */
export function onlyGainsEntries(
  resourceType: string,
  attr: string,
  from: string,
  to: string
): boolean {
  if (!Object.hasOwn(JOINED_LIST_NAMES, resourceType)) return false;
  if (!Object.hasOwn(JOINED_LIST_NAMES[resourceType]!, attr)) return false;
  const [before, after] = [from.split('|'), to.split('|')];
  return (
    after.length > before.length &&
    (before.length === 1 || before.every((id) => after.includes(id)))
  );
}

/** The moves of the single entries, for a reader that took one with `Fn::Select`. */
export function entryMoves(
  resourceType: string,
  attr: string,
  from: RecordedSecrecySource | undefined,
  to: RecordedSecrecySource | undefined
): Array<readonly [string, string]> {
  if (!Object.hasOwn(JOINED_LIST_NAMES, resourceType)) return [];
  const names = JOINED_LIST_NAMES[resourceType]![attr];
  if (names === undefined) return [];
  const entries = (record: RecordedSecrecySource | undefined): Map<string, string> => {
    const bag = record?.attributes as Record<string, unknown> | undefined;
    const [ids, labels] = [bag?.[attr], bag?.[names]].map((v) =>
      typeof v === 'string' ? v.split('|') : []
    );
    const paired = new Map(labels!.map((label, i) => [label, ids![i]!] as const));
    return labels!.length === ids!.length && paired.size === ids!.length ? paired : new Map();
  };
  const [before, after] = [entries(from), entries(to)];
  const kept = new Set(after.values());
  const known = new Set(before.values());
  const gone = [...before].filter(([, id]) => !kept.has(id));
  const fresh = [...after].filter(([, id]) => !known.has(id));
  return gone.flatMap(([name, id]) => {
    const next = after.get(name) ?? (gone.length === 1 && fresh.length === 1 ? fresh[0]![1] : '');
    return next === '' ? [] : [[id, next] as const];
  });
}
