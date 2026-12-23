import type { DeleteContext } from '../../region-check.js';
import {
  compositeIdFormatMessage,
  segmentAfterAnchor,
  type CompositeIdFormat,
} from '../../composite-id.js';
import { carriesSecretMask } from '../../../deployment/secret-redaction.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { type ResourceNotFound, RESOURCE_NOT_FOUND } from '../../../types/resource.js';

const GLUE_TABLE_ID_FORMAT: CompositeIdFormat = {
  label: 'Glue Table',
  segments: ['databaseName', 'tableName'],
};

/**
 * An id with several '|' and no string DatabaseName is usually valid: the fix is the property, not
 * the id.
 */
export function tableIdDecodeFailure(
  logicalId: string,
  physicalId: string,
  bags: readonly (Record<string, unknown> | undefined)[],
  options: { readonly mask?: MaskerFn } & (
    | { readonly skipping?: undefined }
    | { readonly skipping: true; readonly context: DeleteContext | undefined }
  )
): string {
  // Mask the id RAW, before it joins the sentence.
  const shownId = options.mask ? options.mask(physicalId) : physicalId;
  const head = compositeIdFormatMessage(
    GLUE_TABLE_ID_FORMAT,
    logicalId,
    shownId,
    options.skipping ? options : undefined
  );
  const longId = physicalId.indexOf('|') !== physicalId.lastIndexOf('|');
  const anchorless = bags.every((bag) => {
    const databaseName = bag?.['DatabaseName'];
    return typeof databaseName !== 'string' || carriesSecretMask(databaseName);
  });
  if (!longId || !anchorless) return head;
  return (
    `${head}${head.endsWith('.') ? '' : '.'} NOTE: this id carries more than one '|', which ` +
    `cdkd places by the recorded DatabaseName, and this record's DatabaseName is not a usable ` +
    `string (an unresolved intrinsic, as cdkd import can record it, or a redaction mask). The ` +
    `id itself may be correct: set the record's properties.DatabaseName in state.json to the ` +
    `table's database, EXACTLY — cdkd takes the table name as everything after it, so a shorter ` +
    `prefix of the real name would address a different table.`
  );
}

// '|' is unescaped and legal in both names: anchor on the recorded DatabaseName, else decode only
// a two-segment id. These ids drive deletes.
export function decodeTableId(
  physicalId: string,
  ...bags: (Record<string, unknown> | undefined)[]
): { databaseName: string; tableName: string } | undefined {
  for (const bag of bags) {
    const databaseName = bag?.['DatabaseName'];
    if (typeof databaseName !== 'string') continue;
    const tableName = segmentAfterAnchor(physicalId, databaseName);
    if (tableName !== undefined) return { databaseName, tableName };
  }
  const parts = physicalId.split('|');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return { databaseName: parts[0], tableName: parts[1] };
}

/**
 * At import, intrinsics can survive as objects (e.g. CatalogId when the account is unknown): never
 * cast them to string.
 */
export function importableString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const ACCOUNT_ID_PSEUDO_PARAMETER = 'AWS::AccountId';

const ACCOUNT_ID_SUB_TEMPLATE = '${AWS::AccountId}';

/**
 * Only the account-id spellings are safe to omit (it is the API default); any other intrinsic
 * could name any catalog.
 */
export function isAccountIdPseudoParameter(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length !== 1) return false;
  const bag = value as Record<string, unknown>;
  if (keys[0] === 'Ref') return bag['Ref'] === ACCOUNT_ID_PSEUDO_PARAMETER;
  if (keys[0] === 'Fn::Sub') {
    const arg = bag['Fn::Sub'];
    if (typeof arg === 'string') return arg === ACCOUNT_ID_SUB_TEMPLATE;
    // CFn forbids shadowing a pseudo parameter in the variable map, so the template alone decides.
    return Array.isArray(arg) && arg[0] === ACCOUNT_ID_SUB_TEMPLATE;
  }
  return false;
}

/**
 * Numbers are real input (synth literals, processed macro templates, state); dropping one
 * retargets a DELETE at the default catalog.
 */
export function catalogIdForApi(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return importableString(value);
}

/**
 * Omitting CatalogId means the default catalog and physical ids encode none: a dropped one makes
 * delete see NotFound and leak the resource.
 */
interface CatalogTarget {
  catalogId: string | undefined;
  declaredButUnusable: boolean;
}

export function deleteCatalogId(properties: Record<string, unknown> | undefined): CatalogTarget {
  const raw = properties?.['CatalogId'];
  const catalogId = catalogIdForApi(raw);
  return {
    catalogId,
    declaredButUnusable: catalogId === undefined && raw != null && !isAccountIdPseudoParameter(raw),
  };
}

/** NotFound after falling back to the default catalog proves nothing about the declared one. */
export function notFoundInCatalog(
  properties: Record<string, unknown> | undefined
): ResourceNotFound | undefined {
  return deleteCatalogId(properties).declaredButUnusable ? undefined : RESOURCE_NOT_FOUND;
}

export function describeCatalog(
  catalogId: string | undefined,
  mask: MaskerFn = (text) => text
): string {
  return catalogId === undefined
    ? "this account's default Data Catalog"
    : `Data Catalog ${mask(String(catalogId))}`;
}

export function logCatalogScopedDeleteSkip(
  logger: { debug: (message: string) => void; warn: (message: string) => void },
  target: CatalogTarget,
  kind: 'Database' | 'Table' | 'Connection',
  logicalId: string,
  physicalId: string
): void {
  const where = describeCatalog(target.catalogId);
  if (!target.declaredButUnusable) {
    logger.debug(`Glue ${kind} ${physicalId} does not exist in ${where}, skipping deletion`);
    return;
  }
  logger.warn(
    `Glue ${kind} ${logicalId} (${physicalId}) was not found, so cdkd skipped its deletion — ` +
      `but the recorded CatalogId is not a usable value (likely an unresolved intrinsic), so ` +
      `the delete targeted ${where}. If the resource lives in a different Data Catalog it ` +
      `still exists. cdkd cannot retry this delete: the state record is dropped once the ` +
      `destroy completes, so check the intended catalog (aws glue get-${kind.toLowerCase()} ` +
      `--catalog-id '<id>' ...) and delete the resource there by hand.`
  );
}

export interface TableReading {
  readonly databaseName: string;
  readonly tableName: string;
  readonly reading: 'template' | 'anchored' | 'composite' | 'bare';
}
