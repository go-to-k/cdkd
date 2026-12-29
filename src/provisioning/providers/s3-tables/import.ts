import type { S3TablesProvider } from '../s3-tables-provider.js';
import { definedAttributes } from '../../attribute-map.js';
import {
  GetNamespaceCommand,
  GetTableBucketCommand,
  GetTableCommand,
  ListTableBucketsCommand,
  NotFoundException,
} from '@aws-sdk/client-s3tables';
import { compositeIdSeparatorRefusal } from '../../composite-id.js';
import { findSdkUnwiredProperties } from '../../property-coverage.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import {
  parseNamespaceCompositeId,
  parseTableCompositeId,
  readStringProperty,
  tableIdentityFromGetTable,
} from './shared.js';

export async function importImpl(
  this: S3TablesProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::S3Tables::TableBucket':
      return this.importTableBucket(input);
    case 'AWS::S3Tables::Namespace':
      return this.importNamespace(input);
    case 'AWS::S3Tables::Table':
      return this.importTable(input);
    default:
      return null;
  }
}

export async function importTableBucket(
  this: S3TablesProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      await this.getClient().send(
        new GetTableBucketCommand({ tableBucketARN: input.knownPhysicalId })
      );
      return {
        physicalId: input.knownPhysicalId,
        attributes: { TableBucketARN: input.knownPhysicalId },
      };
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  // No tag walk: AWS rejects `aws:`-prefixed tag writes, so `aws:cdk:path` never exists on a
  // resource.
  const desiredName =
    typeof input.properties?.['TableBucketName'] === 'string'
      ? input.properties['TableBucketName']
      : undefined;
  if (!desiredName) return null;

  let token: string | undefined;
  do {
    const list = await this.getClient().send(
      new ListTableBucketsCommand({ ...(token && { continuationToken: token }) })
    );
    for (const bucket of list.tableBuckets ?? []) {
      if (!bucket.arn) continue;
      if (bucket.name === desiredName) {
        return { physicalId: bucket.arn, attributes: { TableBucketARN: bucket.arn } };
      }
    }
    token = list.continuationToken;
  } while (token);
  return null;
}

export async function importNamespace(
  this: S3TablesProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (!input.knownPhysicalId) return null;

  const identity = parseNamespaceCompositeId(input.knownPhysicalId);
  if (!identity) {
    this.logger.warn(
      `S3 Tables Namespace ${input.logicalId}: physical id '${input.knownPhysicalId}' is not ` +
        `'<tableBucketARN>|<namespace>'. CloudFormation uses the same two-field composite for ` +
        `this type, so this id names no namespace cdkd can verify; skipping import.`
    );
    return null;
  }

  try {
    await this.getClient().send(
      new GetNamespaceCommand({
        tableBucketARN: identity.tableBucketARN,
        namespace: identity.namespace,
      })
    );
  } catch (err) {
    if (err instanceof NotFoundException) return null;
    throw err;
  }

  const namespaceRefusal = compositeIdSeparatorRefusal(
    'AWS::S3Tables::Namespace',
    input.logicalId,
    [
      { name: 'tableBucketARN', value: identity.tableBucketARN },
      { name: 'namespace', value: identity.namespace },
    ]
  );
  if (namespaceRefusal !== undefined) {
    this.logger.warn(`${namespaceRefusal} Skipping import.`);
    return null;
  }

  return {
    physicalId: `${identity.tableBucketARN}|${identity.namespace}`,
    attributes: {},
  };
}

export async function importTable(
  this: S3TablesProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const known = input.knownPhysicalId;
  if (!known) {
    return null;
  }

  const composite = parseTableCompositeId(known);
  const request = composite
    ? {
        tableBucketARN: composite.tableBucketARN,
        namespace: composite.namespace,
        name: composite.name,
      }
    : // The `|` test is required: cdkd's composite id also starts with `arn:`.
      !known.includes('|') && known.startsWith('arn:')
      ? { tableArn: known }
      : undefined;

  if (!request) {
    this.logger.warn(
      `S3 Tables Table ${input.logicalId}: physical id '${known}' is neither cdkd's ` +
        `'<tableBucketARN>|<namespace>|<name>' composite nor a table ARN (CloudFormation's ` +
        `physicalId for this type), so it names no table cdkd can verify; skipping import.`
    );
    return null;
  }

  let response;
  try {
    response = await this.getClient().send(new GetTableCommand(request));
  } catch (err) {
    if (err instanceof NotFoundException) return null;
    throw err;
  }

  const tableARN = response.tableARN;
  if (!tableARN) {
    this.logger.warn(
      `S3 Tables Table ${input.logicalId}: GetTable returned no tableARN for '${known}', ` +
        `so the table's identity cannot be confirmed; skipping import.`
    );
    return null;
  }

  const identity =
    composite ?? tableIdentityFromGetTable(tableARN, response.namespace, response.name);
  if (!identity) {
    this.logger.warn(
      `S3 Tables Table ${input.logicalId}: GetTable('${known}') did not return a usable ` +
        `namespace / name / bucket-ARN prefix; skipping import.`
    );
    return null;
  }

  // Cross-check only a literal that looks like the same kind of value: an unresolved intrinsic or
  // a name substituted into a `{Ref}` would cause a false refusal.
  const mismatch = (
    [
      [
        'TableBucketARN',
        readStringProperty(input.properties, 'TableBucketARN'),
        identity.tableBucketARN,
      ],
      ['Namespace', readStringProperty(input.properties, 'Namespace'), identity.namespace],
      [
        'TableName',
        readStringProperty(input.properties, 'TableName') ??
          readStringProperty(input.properties, 'Name'),
        identity.name,
      ],
    ] as const
  ).find(([key, declared, resolved]) => {
    if (!declared) return false;
    if (key === 'TableBucketARN' && !declared.startsWith('arn:')) return false;
    const declaredField = declared.includes('|')
      ? (declared.split('|').pop() ?? declared)
      : declared;
    return declaredField !== resolved;
  });
  if (mismatch) {
    const [key, declared, resolved] = mismatch;
    this.logger.warn(
      `S3 Tables Table ${input.logicalId}: the supplied physical id '${known}' resolves to ` +
        `${key} '${resolved}', but the template declares '${declared}'; refusing to adopt a ` +
        `different table than the one the template describes.`
    );
    return null;
  }

  // A Cloud-Control-routed table records the bare TableARN (CC's identifier), since only
  // `provisionedBy: 'cc-api'` is sticky.
  const ccRouted = findSdkUnwiredProperties('AWS::S3Tables::Table', input.properties).length > 0;
  if (ccRouted) {
    this.logger.debug(
      `S3 Tables Table ${input.logicalId}: template carries a Cloud-Control-routing property, ` +
        `recording the bare TableARN (CC's identifier) rather than cdkd's composite.`
    );
    return { physicalId: tableARN, attributes: tableAttributes(tableARN, response) };
  }

  const tableRefusal = compositeIdSeparatorRefusal('AWS::S3Tables::Table', input.logicalId, [
    { name: 'tableBucketARN', value: identity.tableBucketARN },
    { name: 'namespace', value: identity.namespace },
    { name: 'name', value: identity.name },
  ]);
  if (tableRefusal !== undefined) {
    this.logger.warn(`${tableRefusal} Skipping import.`);
    return null;
  }

  return {
    physicalId: `${identity.tableBucketARN}|${identity.namespace}|${identity.name}`,
    attributes: tableAttributes(tableARN, response),
  };
}

function tableAttributes(
  tableARN: string,
  response: { warehouseLocation?: string | undefined; versionToken?: string | undefined }
): Record<string, unknown> {
  return definedAttributes({
    TableARN: tableARN,
    WarehouseLocation: response.warehouseLocation,
    VersionToken: response.versionToken,
  });
}
