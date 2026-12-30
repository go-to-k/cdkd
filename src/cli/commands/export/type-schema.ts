import { getLogger } from '../../../utils/logger.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { describeTypeWithThrottleRetry } from '../../../provisioning/describe-type.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import {
  COMPOSITE_PHYSICAL_ID_IDENTIFIERS,
  type IdentifierBackfillDeps,
  resolveIdentifierValue,
} from './composite-physical-id.js';
import {
  COMPOSITE_ID_SPLITTERS,
  type CompositeIdResult,
  splitCloudControlIdentifier,
} from './composite-id-splitters.js';
import { quotedOrNotShown, safeDetail } from './render.js';

/**
 * `unknown` import support must never block: a failed or partial DescribeType is not proof of no
 * support.
 */
export type PrimaryIdentifierCacheEntry = {
  fields: string[];
  importSupport: 'importable' | 'unsupported' | 'unknown';
};

export const UNBUILDABLE_IDENTIFIER_REMEDY =
  `To keep the resource, detach it from cdkd with ${cdkdRemedy('cdkd state orphan')} and --resource (the ` +
  'AWS resource stays) and remove it from the app before exporting, then adopt it into the ' +
  'CloudFormation stack with a CloudFormation resource import (cdk import); or destroy it ' +
  'first and let CloudFormation create it fresh. Please also open a cdkd issue naming the ' +
  'resource type (https://github.com/go-to-k/cdkd/issues).';

export async function resolveResourceIdentifier(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  attributes: Record<string, unknown>,
  entry: PrimaryIdentifierCacheEntry,
  backfillDeps: IdentifierBackfillDeps | undefined,
  noEchoAttributeNames?: unknown,
  provisionedBy?: unknown
): Promise<CompositeIdResult> {
  const registered = Object.hasOwn(COMPOSITE_PHYSICAL_ID_IDENTIFIERS, resourceType)
    ? COMPOSITE_PHYSICAL_ID_IDENTIFIERS[resourceType]
    : undefined;
  // Bypass only for non-ARN ids: records migrated from CloudFormation can hold an ARN, which is
  // not the ApiId.
  const compositeIdentifier =
    registered &&
    entry.fields.length === 1 &&
    registered.physicalIdIsIdentifierFor?.includes(entry.fields[0]!) &&
    !physicalId.trim().startsWith('arn:')
      ? undefined
      : registered;
  if (compositeIdentifier) {
    if (entry.fields.length !== 1 || entry.fields[0] !== compositeIdentifier.field) {
      throw new Error(
        `cdkd builds the import identifier of ${resourceType} as '${compositeIdentifier.field}', but ` +
          `CloudFormation now reports primaryIdentifier [${entry.fields.join(', ')}]: the ` +
          `registry schema changed under cdkd, and this cdkd release cannot build the new identifier. ` +
          UNBUILDABLE_IDENTIFIER_REMEDY
      );
    }
    const value = await resolveIdentifierValue(
      compositeIdentifier,
      { logicalId, physicalId, attributes, noEchoAttributeNames },
      backfillDeps
    );
    return {
      resourceIdentifier: { [compositeIdentifier.field]: value },
      // These identifier fields are read-only, and CFn rejects writing them into Properties:
      // overlay nothing.
      propertiesOverlay: {},
    };
  }

  if (entry.fields.length === 1) {
    const map = { [entry.fields[0]!]: physicalId };
    return { resourceIdentifier: map };
  }

  const splitter = Object.hasOwn(COMPOSITE_ID_SPLITTERS, resourceType)
    ? COMPOSITE_ID_SPLITTERS[resourceType]
    : undefined;
  if (!splitter && provisionedBy === 'cc-api') {
    return splitCloudControlIdentifier(resourceType, entry.fields, physicalId, properties);
  }
  if (!splitter) {
    // Test fixtures grep for the phrase `composite primary identifier`.
    throw new Error(
      `resource type uses a composite primary identifier ` +
        `(${entry.fields.length} fields: ${entry.fields.join(', ')}), and this cdkd release ` +
        `cannot build it from the physical id it recorded. ` +
        UNBUILDABLE_IDENTIFIER_REMEDY
    );
  }

  let result: CompositeIdResult;
  try {
    result = splitter(physicalId, properties);
  } catch (err) {
    throw new Error(
      `composite-id splitter for ${resourceType} failed: ` + describeAwsFailure(err).detail
    );
  }
  for (const f of entry.fields) {
    if (!(f in result.resourceIdentifier)) {
      throw new Error(
        `composite-id splitter for ${resourceType} did not produce field '${f}' ` +
          `(produced: ${Object.keys(result.resourceIdentifier).join(', ')})`
      );
    }
  }
  return result;
}

export async function cachedTypeSchemaInfo(
  resourceType: string,
  cfnClient: AwsClients['cloudFormation'],
  cache: Map<string, PrimaryIdentifierCacheEntry>
): Promise<PrimaryIdentifierCacheEntry> {
  const cached = cache.get(resourceType);
  if (cached !== undefined) return cached;
  const entry = await fetchPrimaryIdentifier(resourceType, cfnClient);
  cache.set(resourceType, entry);
  return entry;
}

/**
 * Refuse only on no `read` handler AND NON_PROVISIONABLE, so a partial DescribeType response never
 * blocks.
 */
export function typeIsImportUnsupported(entry: PrimaryIdentifierCacheEntry): boolean {
  return entry.importSupport === 'unsupported';
}

const PHYSICAL_ID_NOT_IMPORT_IDENTIFIER: ReadonlyMap<string, string> = new Map([
  [
    'AWS::CloudWatch::AnomalyDetector',
    "its physicalId is a metric descriptor cdkd derives, not the registry's primaryIdentifier, " +
      'and a record written before cdkd recorded the AWS detector id holds none',
  ],
  [
    'AWS::FraudDetector::Detector',
    "the registry's read handler for it fails with `'NoneType' object is not iterable`",
  ],
]);

export function physicalIdIsNotImportIdentifier(resourceType: string): string | undefined {
  return PHYSICAL_ID_NOT_IMPORT_IDENTIFIER.get(resourceType);
}

/** Never answer these from the schema snapshot (it has no `handlers`): CFn refuses to IMPORT them. */
export const MEASURED_WITHOUT_READ_HANDLER: ReadonlySet<string> = new Set([
  'AWS::AppSync::GraphQLSchema',
  'AWS::EC2::NetworkAclEntry',
  'AWS::Glue::Table',
  'AWS::Route53::RecordSet',
  'AWS::Route53::RecordSetGroup',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::QueuePolicy',
]);

function primaryIdentifierFields(primary: unknown): string[] | undefined {
  if (!Array.isArray(primary) || primary.length === 0) return undefined;
  if (!primary.every((p): p is string => typeof p === 'string')) return undefined;
  return primary.map((p) => p.replace(/^\/properties\//, ''));
}

export async function fetchPrimaryIdentifier(
  resourceType: string,
  cfnClient: AwsClients['cloudFormation']
): Promise<PrimaryIdentifierCacheEntry> {
  try {
    const resp = await describeTypeWithThrottleRetry(resourceType, cfnClient);
    if (resp.Schema) {
      const parsed = JSON.parse(resp.Schema) as {
        primaryIdentifier?: unknown;
        handlers?: unknown;
      };
      const fields = primaryIdentifierFields(parsed.primaryIdentifier);
      if (fields !== undefined) {
        const handlers = parsed.handlers;
        const hasRead =
          typeof handlers === 'object' &&
          handlers !== null &&
          Object.prototype.hasOwnProperty.call(handlers, 'read');
        const importSupport = hasRead
          ? 'importable'
          : resp.ProvisioningType === 'NON_PROVISIONABLE'
            ? 'unsupported'
            : 'unknown';
        return { fields, importSupport };
      }
    }
  } catch (err) {
    const msg = describeAwsFailure(err).detail;
    getLogger().debug(
      `DescribeType failed for ${quotedOrNotShown(resourceType)}: ${safeDetail(msg)} — using fallback`
    );
  }

  const { PRIMARY_IDENTIFIER_SNAPSHOT } =
    await import('../../../provisioning/primary-identifier-snapshot.generated.js');
  const snapshot = primaryIdentifierFields(PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType));
  if (snapshot !== undefined && !MEASURED_WITHOUT_READ_HANDLER.has(resourceType)) {
    return { fields: snapshot, importSupport: 'unknown' };
  }
  throw new Error(
    `primary identifier unknown: DescribeType returned no usable schema for ` +
      `${quotedOrNotShown(resourceType)}, and cdkd has no offline copy it can use. Re-run ` +
      `where cloudformation:DescribeType can read the type, or destroy the resource first and ` +
      `let CloudFormation create it fresh.`
  );
}
