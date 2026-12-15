/**
 * Map the physical id `cdkd import` hands `CloudControlProvider.import()` onto
 * the identifier Cloud Control's `GetResource` accepts (issue
 * [#3672](https://github.com/go-to-k/cdkd/issues/3672)).
 *
 * ## The mismatch
 *
 * Cloud Control identifies a resource whose schema `primaryIdentifier` has more
 * than one field by the field VALUES joined with `|`, in schema order. That
 * joined string is also what cdkd records as the physical id of every resource
 * it creates through Cloud Control. CloudFormation's `PhysicalResourceId` for
 * the same resource is often ONE of those values only — `AWS::EC2::VPCCidrBlock`
 * reports the bare `vpc-cidr-assoc-…` association id, while Cloud Control wants
 * `<Id>|<VpcId>`. `cdkd import --migrate-from-cloudformation` passes
 * CloudFormation's value through as `knownPhysicalId`, so `GetResource` failed,
 * the resource was not adopted, and retiring the stack orphaned it.
 *
 * ## The rule — schema-driven, not a per-type table
 *
 * The registry schema's `primaryIdentifier` is read at run time
 * (`cloudformation:DescribeType`, one call per type, cached), or from the
 * committed every-type snapshot when that cannot answer (go-to-k/cdkd#8359),
 * and a bare id is completed from the template:
 *
 * - every identifier field the template declares as a literal string — after
 *   `cdkd import`'s `Ref` pre-substitution, so `VpcId: {Ref: Vpc}` arrives as
 *   `vpc-…` under `--migrate-from-cloudformation` — takes that value;
 * - EXACTLY ONE field left over takes the supplied id;
 * - NO field left over means the template alone names the resource, and that
 *   composite is used.
 *
 * Everything else is REFUSED with the composite shape to pass instead, rather
 * than guessed: two or more fields the template cannot supply, or a supplied id
 * equal to a value the template already gave another field (it cannot then be
 * told which field it is). A refused import is reported `failed` with that
 * remedy. It does NOT stop `--migrate-from-cloudformation` from retiring the
 * stack: `import.ts` counts it among the not-imported resources, warns that
 * they stay in AWS unmanaged, and retires anyway — the same outcome an
 * unresolvable id had before this module, now with the value to re-import by.
 *
 * Template values are read as literal strings, numbers or booleans (a
 * `RuleNumber: 100` renders `100`, as Cloud Control joins it); anything else —
 * an unresolved intrinsic, an object, a blank string — counts as unknown.
 *
 * An id that already carries the full arity, a single-field type, and a type
 * neither the schema nor the snapshot identifies are passed through UNCHANGED — the behaviour
 * before this module existed.
 */

import { describeTypeWithThrottleRetry, hasNoRegistrySchema } from './describe-type.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import {
  displayIdent,
  displaySafe,
  isPasteableIdent,
  SECRET_REF_MAX_CODE_POINTS,
} from '../utils/display-safe.js';
import { COMPOSITE_ID_SEPARATOR, compositeIdSeparatorRefusal } from './composite-id.js';
import {
  isQuotableImportValue,
  quotedRemedyLogicalId,
  refusalTypeShown,
} from './import-helpers.js';

/**
 * Per-type cache of SUCCESSFUL lookups only (same discipline as
 * `read-only-properties.ts`): the stored promise is the recovered one, and a
 * failure deletes its own entry so a later call retries.
 */
const primaryIdentifierCache = new Map<string, Promise<readonly string[] | undefined>>();

/** Clear the per-type cache. Test-only helper. */
export function clearPrimaryIdentifierCache(): void {
  primaryIdentifierCache.clear();
}

/**
 * The type's schema `primaryIdentifier` as top-level property names, in schema
 * order — the order Cloud Control joins them in.
 *
 * The live `DescribeType` schema wins; when it fails or declares no identifier,
 * cdkd's committed snapshot of every registry type answers, in the same order
 * (go-to-k/cdkd#8359). `undefined` when neither names one, or it is a NESTED
 * pointer (`/properties/A/B`), which no template property maps onto. Never
 * throws.
 */
export function getPrimaryIdentifierFields(
  resourceType: string
): Promise<readonly string[] | undefined> {
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve(undefined);
  }
  const cached = primaryIdentifierCache.get(resourceType);
  if (cached) {
    return cached;
  }
  const entry = fetchPrimaryIdentifierFields(resourceType).catch((error) => {
    primaryIdentifierCache.delete(resourceType);
    getLogger()
      .child('CcImportIdentifier')
      .debug(
        `Failed to resolve the primary identifier for ${displaySafe(resourceType, { asciiOnly: true })} ` +
          `via cloudformation:DescribeType (${describeAwsFailure(error).detail}); the import id is ` +
          `passed to Cloud Control unchanged.`
      );
    return undefined;
  });
  primaryIdentifierCache.set(resourceType, entry);
  return entry;
}

async function fetchPrimaryIdentifierFields(
  resourceType: string
): Promise<readonly string[] | undefined> {
  let response: Awaited<ReturnType<typeof describeTypeWithThrottleRetry>>;
  try {
    response = await describeTypeWithThrottleRetry(resourceType);
  } catch (error) {
    // A failed lookup answers from the committed snapshot (go-to-k/cdkd#8359),
    // which keeps the schema's ORDER; a type it lacks keeps the old
    // "unknown" (the caller's debug note, then the id unchanged).
    // Not cached, as a failure is not: a later call asks the live registry again.
    const snapshot = await snapshotPrimaryIdentifierFields(resourceType);
    if (snapshot === undefined) throw error;
    primaryIdentifierCache.delete(resourceType);
    getLogger()
      .child('CcImportIdentifier')
      .debug(
        `cloudformation:DescribeType failed for ${displaySafe(resourceType, { asciiOnly: true })} ` +
          `(${describeAwsFailure(error).detail}); using cdkd's committed primary identifier.`
      );
    return snapshot;
  }
  if (!response.Schema) return snapshotPrimaryIdentifierFields(resourceType);
  const parsed = JSON.parse(response.Schema) as { primaryIdentifier?: unknown };
  // A schema naming no identifier (AWS Emulator's registry for Lambda Version /
  // Alias, go-to-k/cdkd#8359) is no answer: the snapshot's is.
  if (!Array.isArray(parsed.primaryIdentifier) || parsed.primaryIdentifier.length === 0) {
    return snapshotPrimaryIdentifierFields(resourceType);
  }
  return primaryIdentifierFields(parsed.primaryIdentifier);
}

/**
 * The committed snapshot's identifier for the type, through the live parse.
 * Loaded lazily: an ordinary deploy, whose lookups succeed, never pays for it.
 */
async function snapshotPrimaryIdentifierFields(
  resourceType: string
): Promise<readonly string[] | undefined> {
  const { PRIMARY_IDENTIFIER_SNAPSHOT } =
    await import('./primary-identifier-snapshot.generated.js');
  return primaryIdentifierFields(PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType));
}

/**
 * `primaryIdentifier` pointers as top-level property names, in order;
 * `undefined` for none, a non-string, or a NESTED pointer. One parse for the
 * live schema and the snapshot.
 */
function primaryIdentifierFields(primary: unknown): readonly string[] | undefined {
  if (!Array.isArray(primary) || primary.length === 0) return undefined;
  const fields: string[] = [];
  for (const pointer of primary) {
    if (typeof pointer !== 'string') return undefined;
    const match = /^\/properties\/([^/]+)$/.exec(pointer);
    if (!match?.[1]) return undefined;
    fields.push(match[1].replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  return fields;
}

/** What {@link toCloudControlIdentifier} needs about the resource being imported. */
export interface CcImportIdentifierInput {
  resourceType: string;
  logicalId: string;
  /** The id `cdkd import` supplied (`--resource`, or CloudFormation's physical id). */
  physicalId: string;
  /** The template's properties, after `cdkd import`'s `Ref` pre-substitution. */
  properties: Record<string, unknown>;
  /** The type's `primaryIdentifier` fields in schema order, or `undefined` if unknown. */
  fields: readonly string[] | undefined;
}

/**
 * The identifier to send to Cloud Control `GetResource` — and to record as the
 * physical id, since it is the value every later Cloud Control call on the
 * resource needs. Pure; see the module header for the rule.
 *
 * @throws Error when the id cannot be completed unambiguously. The message names
 *   the composite shape `--resource` accepts.
 */
export function toCloudControlIdentifier(input: CcImportIdentifierInput): string {
  const { resourceType, logicalId, physicalId, properties, fields } = input;
  if (fields === undefined || fields.length < 2) return physicalId;
  // Already the full composite, or Cloud Control's JSON identifier form.
  if (physicalId.split(COMPOSITE_ID_SEPARATOR).length === fields.length) return physicalId;
  if (physicalId.trimStart().startsWith('{')) return physicalId;

  // The debug notes below name every value in PROSE through `displayIdent`'s
  // boundary, with no hand-written quotes around it (go-to-k/cdkd#3950): a
  // plain value prints bare, any other JSON-quoted, where cdkd's own `'...'`
  // was closed by a `'` in the value and left the rest of a pasted sentence as
  // bare shell. The three refusals carry the `--resource` remedy, so they
  // describe a value that is not plain instead (`refusalHead` / `refusalId`).
  // A physical id or identifier is bounded at AWS's ARN ceiling rather than the
  // 255 default, so a legitimate long ARN is not cut in the sentence naming it.
  const safeType = displayIdent(resourceType);
  const safeLogicalId = displayIdent(logicalId);
  const showId = (value: string): string =>
    displayIdent(value, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS });
  const safeId = showId(physicalId);
  const shape = fields.map((field) => `<${field}>`).join(COMPOSITE_ID_SEPARATOR);
  // The `--resource` fragment is a span the operator PASTES, so the logical id
  // takes the pasteable rule the SSM provider's twin of this remedy applies:
  // named only when `isPasteableIdent` admits it, and a `<logicalId>`
  // placeholder otherwise, which the fragment's own quotes keep literal.
  const remedyId = quotedRemedyLogicalId(logicalId);
  const remedy = `Pass the Cloud Control identifier instead: --resource '${remedyId}=${shape}'.`;
  // The three refusals below end in that remedy, and a block that displays
  // an untrusted value carries no pasteable command (go-to-k/cdkd#3950's S1
  // rule; a JSON-bounded `$( )` at the head of a clause runs when pasted). So
  // each value there is shown only when plain and described otherwise: the
  // logical id by the remedy's own predicate, so it is named in both or in
  // neither; the resource type by `composite-id.ts`'s `resourceTypeShown` rule
  // (the CloudFormation type shape, which also refuses `./x` or `A=b` at the
  // head of a line); the physical id when every `|`-separated segment is plain in
  // that set (at the ARN ceiling; `import-helpers.ts`'s `isQuotableImportValue`),
  // so a legitimate composite such as `a|b` is still shown JSON-quoted, where it
  // is inert. The debug notes further down carry no command and keep the plain
  // renders above.
  const refusalHead =
    `${refusalTypeShown(resourceType)} ` +
    (isPasteableIdent(logicalId)
      ? logicalId
      : '(logical id not shown: it is not a plain identifier)');
  const refusalId = isQuotableImportValue(physicalId)
    ? safeId
    : 'the supplied id (not shown: it is not a plain identifier)';

  if (physicalId.includes(COMPOSITE_ID_SEPARATOR)) {
    throw new Error(
      `${refusalHead}: ${refusalId} has ${physicalId.split(COMPOSITE_ID_SEPARATOR).length} ` +
        `'${COMPOSITE_ID_SEPARATOR}'-separated segments, but Cloud Control identifies this type by ` +
        `${fields.length} (${shape}). ${remedy}`
    );
  }

  const values = fields.map((field) => {
    const value = Object.hasOwn(properties, field) ? properties[field] : undefined;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
  });
  const missing = fields.filter((_, index) => values[index] === undefined);

  if (missing.length > 1) {
    throw new Error(
      `${refusalHead}: Cloud Control identifies this type by ${shape}, and the ` +
        `template supplies no literal value for ${missing.join(' or ')}, so ${refusalId} cannot be ` +
        `placed. ${remedy}`
    );
  }
  if (missing.length === 1 && values.includes(physicalId)) {
    throw new Error(
      `${refusalHead}: ${refusalId} equals a value the template already gives another ` +
        `field of the identifier ${shape}, so it cannot be told which field it is. ${remedy}`
    );
  }

  const completed = values.map((value) => value ?? physicalId);
  const refusal = compositeIdSeparatorRefusal(
    resourceType,
    logicalId,
    fields.map((name, index) => ({ name, value: completed[index]! }))
  );
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  const identifier = completed.join(COMPOSITE_ID_SEPARATOR);
  if (missing.length === 0 && !values.includes(physicalId)) {
    // The template alone names the resource, and the supplied id matches none
    // of its values. DEBUG, not warn: under `--migrate-from-cloudformation` this
    // is the EXPECTED shape for every such type (CloudFormation's id is often a
    // generated name, e.g. `AWS::EC2::TransitGatewayRoute`), so a default-
    // verbosity line would fire on every ordinary migration. The lookup still
    // verifies the resource exists.
    getLogger()
      .child('CcImportIdentifier')
      .debug(
        `${safeType} ${safeLogicalId}: the template supplies every field of the Cloud Control ` +
          `identifier ${shape}, so ${showId(identifier)} is looked up ` +
          `and the supplied id ${safeId} is not used.`
      );
  }
  getLogger()
    .child('CcImportIdentifier')
    .debug(
      `${safeType} ${safeLogicalId}: completed ${safeId} to the Cloud Control identifier ` +
        `${showId(identifier)} (${shape}) from the template.`
    );
  return identifier;
}
