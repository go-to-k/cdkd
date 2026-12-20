/**
 * The Cloud Control identifier of a resource its SDK provider recorded, for
 * the deploy that moves it onto Cloud Control (go-to-k/cdkd#6976).
 *
 * A resource the SDK provider created is auto-routed to Cloud Control when its
 * template gains a property the SDK provider does not handle (#614, #3713).
 * Cloud Control addresses a type whose schema `primaryIdentifier` has more
 * than one field by the field values joined with `|`, in schema order, and the
 * SDK provider's physical id is often ONE of them (an API Gateway deployment's
 * bare deployment id, where Cloud Control wants `<DeploymentId>|<RestApiId>`),
 * so sending it verbatim fails the update.
 *
 * The identifier is built from the RECORD: each field the record's properties
 * (then attributes) hold as a plain scalar takes that value; exactly one
 * field left over takes the SDK id, minus any leading `<value>|` of the fields
 * before it (a Glue table's `<db>|<table>` gives `<table>` under
 * `<CatalogId>|<DatabaseName>|<Name>`). Anything else -- no composite
 * identifier, two fields missing, a masked or `|`-bearing value -- returns the
 * SDK id unchanged (an unset updatable identifier field is an empty segment,
 * not a missing one), which is what the move sent before, so its failure (and
 * #4904's remedy) is no worse than it was.
 *
 * The field ORDER comes from the live schema (`getPrimaryIdentifierFields`,
 * one cached `DescribeType` per type, else the committed snapshot in the same
 * order), read only on the deploy that moves a
 * resource: the generated coverage table sorts the names, and Cloud Control
 * joins them in schema order.
 */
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
  // go-to-k/cdkd#8704: when every other field resolved, the one left is an
  // updatable identifier field the record leaves unset (a record set's
  // `SetIdentifier`, which its SDK id never holds), Cloud Control's empty
  // segment (measured, #8695: the 3-segment id is a ValidationException).
  const unsetAt = values.flatMap((v, i) => (v === undefined ? [i] : []));
  if (
    unsetAt.length === 1 &&
    UPDATABLE_IDENTIFIER_FIELDS.get(record.resourceType)?.has(fields[unsetAt[0]!]!) === true &&
    // A required field (a record set's `Name` / `Type`) is never unset: the SDK id holds it.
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
    // Only the LAST field may carry the separator (a Glue table name); a
    // `|` anywhere else would put the joined id's boundaries in the wrong place.
    if (own === '' || (at !== fields.length - 1 && own.includes(COMPOSITE_ID_SEPARATOR))) {
      return record.physicalId;
    }
    // A field the template can set (a record set's `SetIdentifier`, an ECS
    // service's `Cluster`, a WAF ACL's generated `Name`) is usually UNSET when
    // missing, not held by the SDK id. It is taken from the SDK id only when
    // that id visibly is a composite of the known fields plus it: a known
    // prefix was stripped and no other known value is left in the rest (a
    // Glue table's `<db>|<table>` qualifies; `Z|name|A` does not). A field
    // the type mints (a deployment id) is never template-set, so the SDK id
    // holds it.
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
