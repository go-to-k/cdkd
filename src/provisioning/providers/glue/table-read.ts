import type { RecordedProvenanceFields } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  GetTableCommand,
  EntityNotFoundException,
  type TableInput,
  type StorageDescriptor,
  type Column,
  type Order,
  type SerDeInfo,
  type SkewedInfo,
  type SchemaReference,
  type TableIdentifier,
  type ViewDefinitionInput,
} from '@aws-sdk/client-glue';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { logicalIdShown } from '../../composite-id.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import {
  isPlainImportValue,
  isQuotableImportValue,
  quotedRemedyLogicalId,
  VALUE_NOT_SHOWN,
} from '../../import-helpers.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import type { GlueProvider } from '../glue-provider.js';
import { preUpdateReadFailureMessage, asRecord, coerceNumber } from './shared.js';
import { stringifyParameterValues } from './job.js';
import {
  decodeTableId,
  importableString,
  catalogIdForApi,
  type TableReading,
} from './ids-catalog.js';
import { resolveTableIdentity } from './names.js';
import { glueDatabaseTableReadbackKeys } from './readback-keys.js';
import { withoutEmptyNestedName } from '../../resource-name.js';
import { declaredName } from './declared-name.js';
import {
  canonicalizeViewDefinitionForDrift,
  viewDefinitionAsCfn,
  withUnreadViewText,
} from './view-definition.js';

/**
 * UpdateTable replaces TableInput: read errors other than not-found are fatal, and VersionId is
 * always sent so a concurrent commit fails.
 */
export async function readLiveTableState(
  this: GlueProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  databaseName: string,
  tableName: string,
  catalogId: string | undefined,
  mask: MaskerFn
): Promise<{
  parameters: Record<string, string> | undefined;
  storageDescriptor: StorageDescriptor | undefined;
  versionId: string | undefined;
}> {
  try {
    const resp = await this.getClient().send(
      new GetTableCommand({
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        DatabaseName: databaseName,
        Name: tableName,
      })
    );
    return {
      parameters: resp.Table?.Parameters,
      storageDescriptor: resp.Table?.StorageDescriptor,
      versionId: resp.Table?.VersionId,
    };
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      return { parameters: undefined, storageDescriptor: undefined, versionId: undefined };
    }
    throw this.wrapMaskedError(
      mask,
      error,
      (detail) =>
        new ProvisioningError(
          preUpdateReadFailureMessage('Table', 'glue:GetTable', logicalId, detail),
          resourceType,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }
}

export function buildTableInput(
  this: GlueProvider,
  tableInput: Record<string, unknown>,
  fallbackName: string
): TableInput {
  const result: TableInput = {
    Name: declaredName(tableInput['Name']) ?? fallbackName,
  };

  if (tableInput['Description'] !== undefined) {
    result.Description = tableInput['Description'] as string;
  }

  if (tableInput['TableType'] !== undefined) {
    result.TableType = tableInput['TableType'] as string;
  }

  if (tableInput['Parameters'] !== undefined) {
    result.Parameters = stringifyParameterValues(tableInput['Parameters']);
  }

  if (tableInput['Owner'] !== undefined) {
    result.Owner = tableInput['Owner'] as string;
  }

  if (tableInput['Retention'] !== undefined) {
    result.Retention = tableInput['Retention'] as number;
  }

  if (tableInput['ViewOriginalText'] !== undefined) {
    result.ViewOriginalText = tableInput['ViewOriginalText'] as string;
  }

  if (tableInput['ViewExpandedText'] !== undefined) {
    result.ViewExpandedText = tableInput['ViewExpandedText'] as string;
  }

  if (tableInput['StorageDescriptor'] !== undefined) {
    const sd = tableInput['StorageDescriptor'] as Record<string, unknown>;
    result.StorageDescriptor = this.buildStorageDescriptor(sd);
  }

  if (tableInput['PartitionKeys'] !== undefined) {
    result.PartitionKeys = tableInput['PartitionKeys'] as Column[];
  }

  if (tableInput['TargetTable'] !== undefined) {
    result.TargetTable = tableInput['TargetTable'] as TableIdentifier;
  }

  if (tableInput['ViewDefinition'] !== undefined) {
    result.ViewDefinition = tableInput['ViewDefinition'] as ViewDefinitionInput;
  }

  return result;
}

export function buildStorageDescriptor(
  this: GlueProvider,
  sd: Record<string, unknown>
): StorageDescriptor {
  const result: StorageDescriptor = {};

  if (sd['Columns'] !== undefined) {
    result.Columns = sd['Columns'] as Column[];
  }

  if (sd['Location'] !== undefined) {
    result.Location = sd['Location'] as string;
  }

  if (sd['InputFormat'] !== undefined) {
    result.InputFormat = sd['InputFormat'] as string;
  }

  if (sd['OutputFormat'] !== undefined) {
    result.OutputFormat = sd['OutputFormat'] as string;
  }

  if (sd['Compressed'] !== undefined) {
    result.Compressed = sd['Compressed'] as boolean;
  }

  if (sd['NumberOfBuckets'] !== undefined) {
    result.NumberOfBuckets = sd['NumberOfBuckets'] as number;
  }

  if (sd['SerdeInfo'] !== undefined) {
    const serde = sd['SerdeInfo'] as Record<string, unknown>;
    if (serde['Parameters']) {
      // Copy, never mutate: the caller's template object is re-read by the merge's key-set walk.
      result.SerdeInfo = {
        ...serde,
        Parameters: stringifyParameterValues(serde['Parameters']),
      } as SerDeInfo;
    } else {
      result.SerdeInfo = serde as SerDeInfo;
    }
  }

  if (sd['BucketColumns'] !== undefined) {
    result.BucketColumns = sd['BucketColumns'] as string[];
  }

  if (sd['SortColumns'] !== undefined) {
    result.SortColumns = sd['SortColumns'] as Order[];
  }

  if (sd['Parameters'] !== undefined) {
    result.Parameters = sd['Parameters'] as Record<string, string>;
  }

  if (sd['StoredAsSubDirectories'] !== undefined) {
    result.StoredAsSubDirectories = sd['StoredAsSubDirectories'] as boolean;
  }

  // A declared member suppresses the live carry-forward, so every CFn StorageDescriptor member
  // must be sent here or it is erased.
  if (sd['SkewedInfo'] !== undefined) {
    const skewed = asRecord(sd['SkewedInfo']) ?? {};
    result.SkewedInfo =
      skewed['SkewedColumnValueLocationMaps'] !== undefined
        ? ({
            ...skewed,
            SkewedColumnValueLocationMaps: stringifyParameterValues(
              skewed['SkewedColumnValueLocationMaps']
            ),
          } as SkewedInfo)
        : (skewed as SkewedInfo);
  }

  if (sd['SchemaReference'] !== undefined) {
    const schemaRef = asRecord(sd['SchemaReference']) ?? {};
    result.SchemaReference = (
      schemaRef['SchemaVersionNumber'] !== undefined
        ? { ...schemaRef, SchemaVersionNumber: coerceNumber(schemaRef['SchemaVersionNumber']) }
        : schemaRef
    ) as SchemaReference;
  }

  return result;
}

export async function readTable(
  this: GlueProvider,
  physicalId: string,
  catalogId?: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const decoded = decodeTableId(physicalId, properties);
  if (!decoded) return undefined;
  const { databaseName, tableName } = decoded;

  let table;
  try {
    const resp = await this.getClient().send(
      new GetTableCommand({
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        DatabaseName: databaseName,
        Name: tableName,
      })
    );
    table = resp.Table;
  } catch (err) {
    if (err instanceof EntityNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!table) return undefined;

  const tableInput: Record<string, unknown> = {};
  if (table.Name !== undefined) tableInput['Name'] = table.Name;
  tableInput['Description'] = table.Description ?? '';
  if (table.Owner !== undefined) tableInput['Owner'] = table.Owner;
  if (table.Retention !== undefined) tableInput['Retention'] = table.Retention;
  if (table.TableType !== undefined) tableInput['TableType'] = table.TableType;
  tableInput['PartitionKeys'] = (table.PartitionKeys ?? []).map(
    (k) => k as unknown as Record<string, unknown>
  );
  tableInput['Parameters'] = table.Parameters ?? {};
  if (table.StorageDescriptor) {
    tableInput['StorageDescriptor'] = table.StorageDescriptor as unknown as Record<string, unknown>;
  }
  if (table.ViewOriginalText !== undefined) {
    tableInput['ViewOriginalText'] = table.ViewOriginalText;
  }
  if (table.ViewExpandedText !== undefined) {
    tableInput['ViewExpandedText'] = table.ViewExpandedText;
  }
  if (table.TargetTable) {
    tableInput['TargetTable'] = table.TargetTable as unknown as Record<string, unknown>;
  }
  const view = viewDefinitionAsCfn(table.ViewDefinition);
  if (view !== undefined) tableInput['ViewDefinition'] = view;

  const result: Record<string, unknown> = {
    DatabaseName: databaseName,
    TableInput: tableInput,
  };
  if (table.Name !== undefined) result['Name'] = table.Name;
  return result;
}

export async function importTable(
  this: GlueProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const databaseName = importableString(input.properties['DatabaseName']);
  const tableInput = input.properties['TableInput'] as Record<string, unknown> | undefined;
  const templateTableName = importableString(tableInput?.['Name']);
  const catalogId = catalogIdForApi(input.properties['CatalogId']);

  const identity = resolveTableIdentity({
    knownPhysicalId: input.knownPhysicalId,
    templateDatabaseName: databaseName,
    templateTableName,
  });
  if (!identity.ok) {
    switch (identity.reason) {
      case 'pipe-in-name':
        this.logger.warn(
          `AWS::Glue::Table ${input.logicalId}: cannot be imported because the '|' in a name ` +
            `cannot be placed. cdkd records this type's physical id as ` +
            `<databaseName>|<tableName>, with '|' as the separator: a name containing '|' is ` +
            `adopted only with the template's own DatabaseName (which is how cdkd later tells ` +
            `the two apart). Set the template's DatabaseName to the table's database, or ` +
            `manage this resource outside cdkd.`
        );
        break;
      case 'unpairable': {
        // A `--resource` remedy gets pasted: show ids only when plain, since a `'` can break out
        // of the quoting.
        const supplied = input.knownPhysicalId ?? '';
        this.logger.warn(
          `AWS::Glue::Table ${logicalIdShown(input.logicalId)}: cannot resolve a database for physical id ` +
            `${isQuotableImportValue(supplied) ? `'${supplied}'` : VALUE_NOT_SHOWN}. ` +
            (input.knownPhysicalId === ''
              ? `The supplied physical id is empty. `
              : `The template's DatabaseName is absent or is an unresolved intrinsic, so ` +
                `the bare table name cannot be paired. `) +
            `Pass the composite form instead: ` +
            `--resource '${quotedRemedyLogicalId(input.logicalId)}=<databaseName>|<tableName>' ` +
            `(quote it — '|' is a shell pipe).`
        );
        break;
      }
      case 'unidentified':
        break;
    }
    return null;
  }

  // Adopt only an unambiguous reading, or destroy may delete the wrong table. A non-not-found
  // error is unknown, not absent.
  const found: TableReading[] = [];
  for (const candidate of identity.candidates) {
    try {
      await this.getClient().send(
        new GetTableCommand({
          DatabaseName: candidate.databaseName,
          Name: candidate.tableName,
          ...(catalogId && { CatalogId: catalogId }),
        })
      );
      found.push(candidate);
    } catch (err) {
      if (err instanceof EntityNotFoundException) continue;
      // Fail closed when any reading is unknown. Name the error by class: AWS text can quote the
      // account and role.
      if (identity.candidates.length === 1 || !(err instanceof Error)) throw err;
      throw new ProvisioningError(
        safeMsg`AWS::Glue::Table ${input.logicalId}: could not check whether table ${candidate.tableName} exists in database ${candidate.databaseName} (the ${candidate.reading} reading of physical id ${input.knownPhysicalId ?? ''}): ${err.name}. cdkd does not adopt a table while another reading of the id is unanswered. Grant glue:GetTable on that table and database, then re-run.`,
        'AWS::Glue::Table',
        input.logicalId,
        undefined,
        err
      );
    }
  }
  const chosen =
    found.length > 1 && templateTableName !== undefined
      ? found.filter((pair) => pair.tableName === templateTableName)
      : found;
  if (chosen.length > 1 || (found.length > 1 && chosen.length === 0)) {
    // Show values only when inert: Glue names accept ' ; $( and the user may paste the
    // `--resource` remedy.
    const existing = found
      .map(
        (pair) =>
          `${isQuotableImportValue(pair.tableName) ? `'${pair.tableName}'` : VALUE_NOT_SHOWN} in ` +
          (isPlainImportValue(pair.databaseName) && !pair.databaseName.includes(',')
            ? pair.databaseName
            : VALUE_NOT_SHOWN)
      )
      .join(', ');
    this.logger.warn(
      safeMsg`AWS::Glue::Table ${logicalIdShown(input.logicalId)}: cannot be imported because its physical id names more than one existing table (${existing}). Set the template's TableInput.Name to the table this resource is, which settles it. For a table whose own name starts with '<databaseName>|', you can instead pass --resource '${quotedRemedyLogicalId(input.logicalId)}=<databaseName>|<databaseName>|<rest of the name>'.`
    );
    return null;
  }
  const adopted = chosen[0];
  if (adopted === undefined) return null;
  const physicalId = `${adopted.databaseName}|${adopted.tableName}`;
  // cdkd import can record DatabaseName unresolved; this attribute lets the Ref resolver anchor a
  // multi-'|' id.
  const needsAnchor = physicalId.indexOf('|') !== physicalId.lastIndexOf('|');
  return {
    physicalId,
    attributes: needsAnchor ? { DatabaseName: adopted.databaseName } : {},
  };
}

const TABLE_LATE_READ_PATHS: readonly string[] = ['TableInput.ViewDefinition'];

export const tableReadMethods = {
  getDriftReadbackKeys: glueDatabaseTableReadbackKeys,
  canonicalizeDesiredProperties: withoutEmptyNestedName,
  canonicalizeDriftProperties: (resourceType: string, properties: Record<string, unknown>) => {
    const named = withoutEmptyNestedName(resourceType, properties);
    return resourceType === 'AWS::Glue::Table' ? canonicalizeViewDefinitionForDrift(named) : named;
  },
  canonicalizeDriftPair: (
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>,
    provenance?: RecordedProvenanceFields
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> =>
    Promise.resolve(
      resourceType === 'AWS::Glue::Table'
        ? withUnreadViewText(baseline, aws, properties, provenance)
        : { baseline, aws }
    ),
  getDriftLateReadPaths: (resourceType: string): readonly string[] =>
    resourceType === 'AWS::Glue::Table' ? TABLE_LATE_READ_PATHS : [],
  readLiveTableState,
  buildTableInput,
  buildStorageDescriptor,
  readTable,
  importTable,
};
