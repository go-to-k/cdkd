import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { normalizeRecordName } from './record-name.js';

/** The record set a record names in its zone; `undefined` when a member is not a readable name. */
export function recordSetKey(record: Record<string, unknown>): string | undefined {
  const comparable = (value: unknown): value is string =>
    typeof value === 'string' &&
    value !== '' &&
    !value.includes('{{resolve:') &&
    !isRedactedRecordedValue(value);
  const name = record['Name'];
  const type = record['Type'];
  const setIdentifier = record['SetIdentifier'];
  if (!comparable(name) || !comparable(type)) return undefined;
  if (setIdentifier !== undefined && !comparable(setIdentifier)) return undefined;
  return JSON.stringify([normalizeRecordName(name), type, setIdentifier ?? '']);
}
