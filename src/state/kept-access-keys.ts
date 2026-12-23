import { parseRollbackJournal } from '../types/rollback-journal.js';
import { isReadableBag } from '../types/state.js';
import {
  decidedHeldRotationKey,
  heldRotationKey,
} from '../deployment/credential-rotation-marks.js';

export const ACCESS_KEY = 'AWS::IAM::AccessKey';

/** An access key record in one file; `raw` is the entry as stored. */
export interface FileKeyRecord {
  keyId: string;
  kind: 'current' | 'replaced' | 'kept' | 'retained';
  logicalId: string;
  record: { physicalId: unknown; properties?: unknown };
  raw?: unknown;
}

export type KeyFile = 'state' | 'retained' | 'journal';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** No type, and no access key id, holds whitespace: one that does was edited and names nothing. */
const wellFormed = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !/\s/.test(value);

/** The key id a record names, `null` for another type; `undefined` when it cannot be told. */
function keyIdIn(record: unknown): string | null | undefined {
  if (!isObject(record)) return undefined;
  const type = record['resourceType'];
  if (!wellFormed(type)) return undefined;
  if (type !== ACCESS_KEY) return null;
  return wellFormed(record['physicalId']) ? record['physicalId'] : undefined;
}

const logicalIdOf = (entry: Record<string, unknown>): string =>
  typeof entry['logicalId'] === 'string' ? entry['logicalId'] : '(unnamed)';

/**
 * Every access key record a parsed file holds; `undefined` when any of it is unreadable. The
 * user-delete scan, `cdkd import` and every writer removing a file read records through here.
 */
export function keyRecordsInFile(file: unknown, kind: KeyFile): FileKeyRecord[] | undefined {
  if (!isObject(file)) return undefined;
  if (kind === 'journal') return journalRecords(file);
  return kind === 'retained' ? retainedRecords(file) : stateRecords(file);
}

/** The records a removal must carry over: kept and retained rows, every retained.json record. */
export function keptKeysInFile(file: unknown, kind: KeyFile): FileKeyRecord[] | undefined {
  const records = keyRecordsInFile(file, kind);
  if (kind === 'retained' || records === undefined) return records;
  return records.filter((r) => r.kind === 'kept' || r.kind === 'retained');
}

/** Whether a body could record an access key: a body that never names the type cannot. */
export type BodyVerdict = 'absent' | 'keyless' | 'keyed';
export function bodyVerdict(body: string | null): BodyVerdict {
  return body === null ? 'absent' : body.includes(ACCESS_KEY) ? 'keyed' : 'keyless';
}

/** A body as stored; `null` is an absent file. */
export function keptKeysInBody(body: string | null, kind: KeyFile): FileKeyRecord[] | undefined {
  if (body === null) return [];
  let file: unknown;
  try {
    file = JSON.parse(body);
  } catch {
    return undefined;
  }
  return keptKeysInFile(file, kind);
}

/**
 * The access keys a journal records, leniently, for its writers and the operation's memory: each
 * `Retain` failed create, and each started rotation a rollback marked `rotationHoldDecided`
 * (`held`); an unmarked started rotation is not one. Malformed ops are skipped.
 */
export function journalKeyRows(
  journal: unknown
): Array<{ keyId: string; logicalId: string; held: boolean }> {
  const rows: Array<{ keyId: string; logicalId: string; held: boolean }> = [];
  const segments = (journal as { segments?: unknown } | null | undefined)?.segments;
  if (!Array.isArray(segments)) return rows;
  for (const segment of segments as Array<Record<string, unknown> | null>) {
    const operations = segment?.['operations'];
    for (const op of Array.isArray(operations) ? operations : []) {
      const id = decidedHeldRotationKey(op);
      if (id !== undefined && wellFormed(id)) {
        rows.push({ keyId: id, logicalId: logicalIdOf(op as Record<string, unknown>), held: true });
      }
    }
    const failed = segment?.['failedOperations'];
    for (const op of Array.isArray(failed) ? (failed as unknown[]) : []) {
      if (!isObject(op)) continue;
      const id = keyIdIn(op);
      if (typeof id === 'string' && op['deletionPolicy'] === 'Retain') {
        rows.push({ keyId: id, logicalId: logicalIdOf(op), held: false });
      }
    }
  }
  return rows;
}

function journalRecords(file: Record<string, unknown>): FileKeyRecord[] | undefined {
  try {
    // What the replay cannot parse is unreadable here too.
    parseRollbackJournal(JSON.stringify(file), 'rollback journal');
  } catch {
    return undefined;
  }
  const found: FileKeyRecord[] = [];
  for (const segment of file['segments'] as Array<Record<string, unknown>>) {
    // A rotation whose reader started is kept once a rollback decided to keep it; before that its
    // new key is still a record (the user-delete scan counts it), but no removal carries it over.
    for (const op of segment['operations'] as unknown[]) {
      const id = heldRotationKey(op);
      if (id === undefined) continue;
      if (!wellFormed(id)) return undefined;
      const o = op as Record<string, unknown>;
      found.push({
        keyId: id,
        kind: decidedHeldRotationKey(op) !== undefined ? 'kept' : 'current',
        logicalId: logicalIdOf(o),
        record: { physicalId: id },
        raw: op,
      });
    }
    const ops = segment['failedOperations'];
    if (ops === undefined) continue;
    for (const op of ops as unknown[]) {
      // A failed create AWS gave no id to made no key.
      if (isObject(op) && op['physicalId'] === undefined) continue;
      const id = keyIdIn(op);
      if (id === undefined) return undefined;
      const o = op as Record<string, unknown>;
      if (id === null || o['deletionPolicy'] !== 'Retain') continue;
      found.push({
        keyId: id,
        kind: 'retained',
        logicalId: logicalIdOf(o),
        record: { physicalId: id },
        raw: op,
      });
    }
  }
  return found;
}

function retainedRecords(file: Record<string, unknown>): FileKeyRecord[] | undefined {
  if (file['retainedVersion'] !== 1 || !Array.isArray(file['resources'])) return undefined;
  const found: FileKeyRecord[] = [];
  for (const entry of file['resources'] as unknown[]) {
    const id = keyIdIn(entry);
    if (id === undefined) return undefined;
    if (id === null) continue;
    const e = entry as Record<string, unknown>;
    found.push({
      keyId: id,
      kind: e['heldForCredentialReaders'] === true ? 'kept' : 'retained',
      logicalId: logicalIdOf(e),
      record: { physicalId: id },
      raw: entry,
    });
  }
  return found;
}

function stateRecords(state: Record<string, unknown>): FileKeyRecord[] | undefined {
  const { resources, supersededResources, orphans } = state;
  if (!isReadableBag(resources)) return undefined;
  const found: FileKeyRecord[] = [];
  for (const [logicalId, record] of Object.entries(resources as Record<string, unknown>)) {
    const id = keyIdIn(record);
    if (id === undefined) return undefined;
    if (id === null) continue;
    found.push({
      keyId: id,
      kind: 'current',
      logicalId,
      record: record as FileKeyRecord['record'],
      raw: record,
    });
  }
  for (const [list, kindOf] of [
    [
      supersededResources,
      (e: Record<string, unknown>) =>
        e['heldForCredentialReaders'] !== undefined ? 'kept' : 'replaced',
    ],
    [orphans, () => 'retained'],
  ] as const) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return undefined;
    for (const entry of list as unknown[]) {
      if (!isObject(entry)) return undefined;
      const id = keyIdIn(entry['state']);
      if (id === undefined) return undefined;
      if (id === null) continue;
      found.push({
        keyId: id,
        kind: kindOf(entry) as FileKeyRecord['kind'],
        logicalId: logicalIdOf(entry),
        record: entry['state'] as FileKeyRecord['record'],
        raw: entry,
      });
    }
  }
  return found;
}
