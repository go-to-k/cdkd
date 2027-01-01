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

const primaryIdentifierCache = new Map<string, Promise<readonly string[] | undefined>>();

export function clearPrimaryIdentifierCache(): void {
  primaryIdentifierCache.clear();
}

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
    // Not cached: a failed lookup asks the live registry again next call.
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
  // A live schema may name no identifier (Lambda Version / Alias on emulators); the snapshot
  // answers then.
  if (!Array.isArray(parsed.primaryIdentifier) || parsed.primaryIdentifier.length === 0) {
    return snapshotPrimaryIdentifierFields(resourceType);
  }
  return primaryIdentifierFields(parsed.primaryIdentifier);
}

async function snapshotPrimaryIdentifierFields(
  resourceType: string
): Promise<readonly string[] | undefined> {
  const { PRIMARY_IDENTIFIER_SNAPSHOT } =
    await import('./primary-identifier-snapshot.generated.js');
  return primaryIdentifierFields(PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType));
}

export function primaryIdentifierFields(primary: unknown): readonly string[] | undefined {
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

/**
 * Identifier fields a template can leave out, read from what CloudFormation hands over instead.
 * `properties` has its `Ref`s replaced with CloudFormation physical ids.
 */
const FIELDS_FROM_CLOUDFORMATION: ReadonlyMap<
  string,
  (physicalId: string, properties: Record<string, unknown>) => Record<string, string | undefined>
> = new Map<
  string,
  (physicalId: string, properties: Record<string, unknown>) => Record<string, string | undefined>
>([
  [
    'AWS::ApplicationAutoScaling::ScalingPolicy',
    (_physicalId, { ScalingTargetId: target }) => ({
      // `<resource id>|<scalable dimension>|<service namespace>`
      ScalableDimension:
        typeof target === 'string' ? /^[^|]+\|([^|]+)\|[^|]+$/.exec(target)?.[1] : undefined,
    }),
  ],
  [
    'AWS::AutoScalingPlans::ScalingPlan',
    (physicalId) => {
      const parts = /:scalingPlanName\/([^:/|]+):scalingPlanVersion\/(\d+)$/.exec(physicalId);
      return { ScalingPlanName: parts?.[1], ScalingPlanVersion: parts?.[2] };
    },
  ],
]);

export interface CcImportIdentifierInput {
  resourceType: string;
  logicalId: string;
  physicalId: string;
  properties: Record<string, unknown>;
  fields: readonly string[] | undefined;
  /** An id the user typed can name a resource of another Region or account. */
  fromCloudFormation?: boolean | undefined;
}

export function toCloudControlIdentifier(input: CcImportIdentifierInput): string {
  const { resourceType, logicalId, physicalId, properties, fields } = input;
  if (fields === undefined || fields.length < 2) return physicalId;
  if (physicalId.split(COMPOSITE_ID_SEPARATOR).length === fields.length) return physicalId;
  if (physicalId.trimStart().startsWith('{')) return physicalId;

  // Untrusted values go through displayIdent with no hand-written quotes: a `'` in a value would
  // break out into pasteable shell.
  const safeType = displayIdent(resourceType);
  const safeLogicalId = displayIdent(logicalId);
  const showId = (value: string): string =>
    displayIdent(value, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS });
  const safeId = showId(physicalId);
  const shape = fields.map((field) => `<${field}>`).join(COMPOSITE_ID_SEPARATOR);
  const remedyId = quotedRemedyLogicalId(logicalId);
  const remedy = `Pass the Cloud Control identifier instead: --resource '${remedyId}=${shape}'.`;
  // This message carries a pasteable command, so untrusted values are shown only when plain and
  // described otherwise.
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

  const handedOver = input.fromCloudFormation
    ? FIELDS_FROM_CLOUDFORMATION.get(resourceType)?.(physicalId, properties)
    : undefined;
  const values = fields.map((field) => {
    const value = Object.hasOwn(properties, field) ? properties[field] : handedOver?.[field];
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
