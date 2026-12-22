import { getPrimaryIdentifierFields } from './cc-import-identifier.js';
import { COMPOSITE_ID_SEPARATOR } from './composite-id.js';
import { getPropertyCoverage } from './property-coverage.js';
import { UPDATABLE_IDENTIFIER_FIELDS } from './cloud-control/moved-identifier.js';
import { TOP_LEVEL_REQUIRED } from './top-level-required.generated.js';
import { SECRET_MASK } from '../deployment/secret-redaction.js';

export interface SdkRecordForCc {
  resourceType: string;
  physicalId: string;
  properties?: Record<string, unknown> | undefined;
  attributes?: Record<string, unknown> | undefined;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

export async function ccIdentifierFromSdkRecord(record: SdkRecordForCc): Promise<string> {
  const fields = await getPrimaryIdentifierFields(record.resourceType);
  if (fields === undefined || fields.length < 2) return record.physicalId;

  const values = fields.map(
    (field) => scalar(record.properties?.[field]) ?? scalar(record.attributes?.[field])
  );
  // An unset updatable identifier field is an empty segment in Cloud Control; omitting it is a
  // ValidationException.
  const unsetAt = values.flatMap((v, i) => (v === undefined ? [i] : []));
  if (
    unsetAt.length === 1 &&
    UPDATABLE_IDENTIFIER_FIELDS.get(record.resourceType)?.has(fields[unsetAt[0]!]!) === true &&
    TOP_LEVEL_REQUIRED.get(record.resourceType)?.includes(fields[unsetAt[0]!]!) !== true &&
    record.properties?.[fields[unsetAt[0]!]!] === undefined
  ) {
    values[unsetAt[0]!] = '';
  }
  if (
    values.some(
      (v) =>
        v !== undefined &&
        (v.includes(SECRET_MASK) || v.includes('{{resolve:') || v.includes(COMPOSITE_ID_SEPARATOR))
    )
  ) {
    return record.physicalId;
  }
  const missing = values.flatMap((v, i) => (v === undefined ? [i] : []));
  if (missing.length > 1) return record.physicalId;

  if (missing.length === 1) {
    const at = missing[0]!;
    let own = record.physicalId;
    for (const v of values.slice(0, at)) {
      const prefix = `${v}${COMPOSITE_ID_SEPARATOR}`;
      if (own.startsWith(prefix)) own = own.slice(prefix.length);
    }
    if (own === '' || (at !== fields.length - 1 && own.includes(COMPOSITE_ID_SEPARATOR))) {
      return record.physicalId;
    }
    // A settable field is usually unset, not held by the SDK id: take it from the id only if that
    // id is visibly a composite including it.
    if (getPropertyCoverage(record.resourceType)?.handled.has(fields[at]!) !== false) {
      const rest = own.split(COMPOSITE_ID_SEPARATOR);
      if (own === record.physicalId || values.some((v) => v !== undefined && rest.includes(v))) {
        return record.physicalId;
      }
    }
    if (values.includes(own)) return record.physicalId;
    values[at] = own;
  }
  return values.join(COMPOSITE_ID_SEPARATOR);
}
