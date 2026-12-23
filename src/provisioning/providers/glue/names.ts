import { GlueClient } from '@aws-sdk/client-glue';
import { STSClient } from '@aws-sdk/client-sts';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { segmentAfterAnchor } from '../../composite-id.js';
import {
  createMaskedLogSinks,
  isSecretDerivedValue,
  MASK_WALK_DEPTH_CAP_MARKER,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import {
  type TableReading,
  importableString,
  catalogIdForApi,
  isAccountIdPseudoParameter,
  describeCatalog,
} from './ids-catalog.js';
import { resolveAccountId } from './shared.js';

const GLUE_NAME_MAX_LENGTH = 255;

type TableIdentityResult =
  | { ok: true; candidates: readonly TableReading[] }
  | { ok: false; reason: 'pipe-in-name' }
  | { ok: false; reason: 'unpairable' }
  | { ok: false; reason: 'unidentified' };

export function resolveTableIdentity(input: {
  knownPhysicalId: string | undefined;
  templateDatabaseName: string | undefined;
  templateTableName: string | undefined;
}): TableIdentityResult {
  const { knownPhysicalId, templateDatabaseName, templateTableName } = input;

  const candidates: TableReading[] = [];
  let sawPipeInName = false;
  // A '|' in either name must be paired with the template's DatabaseName, which later reads anchor
  // on; any new branch must keep this.
  const consider = (
    databaseName: string | undefined,
    tableName: string | undefined,
    reading: TableReading['reading']
  ): void => {
    if (databaseName === undefined || tableName === undefined) return;
    candidates.push({ databaseName, tableName, reading });
  };

  if (knownPhysicalId === undefined) {
    consider(templateDatabaseName, templateTableName, 'template');
  } else if (knownPhysicalId.includes('|') && knownPhysicalId === templateTableName) {
    // An id equal to the template's table name is CloudFormation's bare id: splitting it could
    // adopt an unrelated table.
    if (templateDatabaseName === undefined) sawPipeInName = true;
    else consider(templateDatabaseName, knownPhysicalId, 'bare');
  } else if (knownPhysicalId.includes('|')) {
    const parts = knownPhysicalId.split('|');
    const anchored = segmentAfterAnchor(knownPhysicalId, templateDatabaseName);
    if (anchored !== undefined) {
      consider(templateDatabaseName, anchored, 'anchored');
    } else if (parts.length === 2) {
      consider(parts[0] || undefined, parts[1] || undefined, 'composite');
    } else {
      // Never take the first two of three segments: `mydb|a|b` is not table `a`.
      sawPipeInName = true;
    }
    // Also probe the bare reading: the anchored one alone can adopt an unrelated table that
    // destroy then deletes. Skip empty segments.
    if (
      templateDatabaseName !== undefined &&
      parts.every((part) => part !== '') &&
      knownPhysicalId.length <= GLUE_NAME_MAX_LENGTH
    ) {
      consider(templateDatabaseName, knownPhysicalId, 'bare');
    }
  } else {
    // The override wins over TableInput.Name. An empty string must not reach GetTable:
    // InvalidInputException aborts the import.
    consider(templateDatabaseName, importableString(knownPhysicalId), 'template');
  }

  if (candidates.length > 0) return { ok: true, candidates };
  if (sawPipeInName) return { ok: false, reason: 'pipe-in-name' };
  return { ok: false, reason: knownPhysicalId === undefined ? 'unidentified' : 'unpairable' };
}

/**
 * Describe by shape only: leaves can be secrets, and JSON escaping or truncation defeats the
 * masker.
 */
export function describeUnresolvedName(value: unknown, mask: MaskerFn = (text) => text): string {
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value)
      .slice(0, 5)
      .map((key) => mask(key));
    return keys.length === 0 ? 'an empty object' : `an object with keys [${keys.join(', ')}]`;
  }
  if (typeof value === 'number') return 'a number that is not a safe integer';
  return `a ${typeof value}`;
}

/**
 * UpdateTable addresses by TableInput.Name, so a rename would overwrite another table. Glue
 * lowercases table and database names.
 */
export function refuseNestedRename(args: {
  resourceType: string;
  logicalId: string;
  field: string;
  noun: string;
  recordedName: string;
  desiredName: unknown;
  foldCase: boolean;
  consequence: (shownDesiredName: string) => string;
  stateful: boolean;
  mask: MaskerFn;
}): void {
  const { desiredName: raw, recordedName, mask } = args;
  if (raw == null || raw === '') return;
  const comparable =
    typeof raw === 'string' || (typeof raw === 'number' && Number.isSafeInteger(raw));
  if (!comparable) {
    // Not ResourceUpdateNotSupportedError: --replace would DELETE the recorded entity, then CREATE
    // with the same unaddressable value.
    throw markNonRetryable(
      new ProvisioningError(
        `${args.field} is not a resolved name (${describeUnresolvedName(raw, mask)}), so cdkd ` +
          `cannot tell which Glue ${args.noun} the update of ${args.logicalId} would address ` +
          `and will not send it. Declare ${args.field} as a string ('${mask(recordedName)}' ` +
          `keeps the recorded ${args.noun})`,
        args.resourceType,
        args.logicalId
      )
    );
  }
  const desiredName = String(raw);
  const fold = (name: string): string =>
    args.foldCase ? name.replace(/[A-Z]/g, (c) => c.toLowerCase()) : name;
  if (fold(desiredName) === fold(recordedName)) return;
  const remedyFlags = args.stateful ? '--replace --force-stateful-recreation' : '--replace';
  const shownRecorded = mask(recordedName);
  const shownDesired = mask(desiredName);
  throw new ResourceUpdateNotSupportedError(
    args.resourceType,
    args.logicalId,
    `${args.field} changed from '${shownRecorded}' to '${shownDesired}', and cdkd cannot rename ` +
      `a Glue ${args.noun} in place — ${args.consequence(shownDesired)}. To rename it, re-deploy ` +
      `with ${remedyFlags}, which DELETEs the ${args.noun} '${shownRecorded}' and then CREATEs ` +
      `'${shownDesired}' (under UpdateReplacePolicy: Retain the old one is kept instead); the ` +
      `CREATE fails if a ${args.noun} named '${shownDesired}' already exists, after the DELETE. ` +
      `If the template did not change this name, the state record was left by an earlier ` +
      `deploy that wrote to '${shownDesired}': check that ${args.noun} before ` +
      `re-deploying. Otherwise keep the name '${shownRecorded}'`
  );
}

type NamePair = readonly [unknown, string | undefined];

export function secretNamePairs(values: readonly unknown[]): NamePair[] {
  return values.map((value) => [value, typeof value === 'string' ? value : undefined] as const);
}

/** A shorter needle would mask letters of cdkd's own wording and so hint at the secret. */
const SELF_NEEDLE_MIN_LENGTH = 3;

/** A name recorded from a since-rotated secret is in no bag of this deploy, so mask it explicitly. */
export function previousNamePairs(
  recordedName: string | undefined,
  previousValues: readonly unknown[]
): NamePair[] {
  return [
    ...secretNamePairs([recordedName]),
    ...previousValues.map((raw) => [raw, recordedName] as const),
  ];
}

/** Build per call, never cache on the provider: it serves concurrent resources. */
export function glueOperationSinks(
  logger: { debug(message: string): void; warn(message: string): void },
  maskSecrets: MaskerFn | undefined,
  pairs: readonly NamePair[]
): MaskedLogSinks {
  const base = createMaskedLogSinks(logger, maskSecrets);
  const secretNames = new Set<string>();
  for (const [raw, name] of pairs) {
    if (typeof name === 'string' && name !== '' && isSecretDerivedValue(raw, base.mask)) {
      secretNames.add(name);
    }
  }
  // Pass the original pairs, not [name, name]: a rotated recorded name qualifies only through its
  // previous raw value.
  const needled = withDerivedNameMasks(
    logger,
    base,
    pairs.filter(
      (pair): pair is readonly [unknown, string] =>
        typeof pair[1] === 'string' && pair[1].length >= SELF_NEEDLE_MIN_LENGTH
    )
  );
  if (secretNames.size === 0) return needled;
  const mask: MaskerFn = (text: string) =>
    secretNames.has(text) ? MASK_WALK_DEPTH_CAP_MARKER : needled.mask(text);
  return {
    mask,
    value: (value: unknown) => mask(String(value)),
    debug: (message: string) => logger.debug(mask(message)),
    warn: (message: string) => logger.warn(mask(message)),
  };
}

/**
 * Get* calls do not echo CatalogId; without it a drift --revert update targets the default
 * catalog.
 */
export function withRecordedCatalogId(
  snapshot: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const raw = properties?.['CatalogId'];
  return catalogIdForApi(raw) === undefined ? snapshot : { ...snapshot, CatalogId: raw };
}

/**
 * An unresolved intrinsic passes through so AWS rejects it, rather than defaulting to this
 * account's catalog.
 */
export function updateCatalogId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : (value as string | undefined);
}

type CatalogSide = { kind: 'default' } | { kind: 'literal'; id: string } | { kind: 'unusable' };

function classifyCatalog(value: unknown): CatalogSide {
  if (value == null || isAccountIdPseudoParameter(value)) return { kind: 'default' };
  const id = catalogIdForApi(value);
  return id === undefined ? { kind: 'unusable' } : { kind: 'literal', id };
}

/**
 * An unusable recorded CatalogId only warns: refusing would wedge every later deploy on a record
 * the user cannot edit.
 */
export async function refuseCatalogMove(args: {
  resourceType: string;
  logicalId: string;
  noun: string;
  entityName: string;
  recorded: unknown;
  desired: unknown;
  stateful: boolean;
  callerAccountId: () => Promise<string>;
  warn: (message: string) => void;
  debug: (message: string) => void;
  mask: MaskerFn;
}): Promise<void> {
  const { mask } = args;
  const recorded = classifyCatalog(args.recorded);
  const desired = classifyCatalog(args.desired);
  const describe = (side: CatalogSide): string =>
    describeCatalog(side.kind === 'literal' ? side.id : undefined, mask);
  if (desired.kind === 'unusable') return;
  if (recorded.kind === 'unusable') {
    args.warn(
      `Glue ${args.noun} ${args.logicalId}: the recorded CatalogId is not a usable value ` +
        `(likely an unresolved intrinsic an import recorded), so cdkd cannot confirm the update ` +
        `addresses the Data Catalog the ${args.noun} was deployed to; it proceeds against ` +
        `${describe(desired)}.`
    );
    return;
  }
  if (recorded.kind === 'default' && desired.kind === 'default') return;
  if (recorded.kind === 'literal' && desired.kind === 'literal') {
    if (recorded.id === desired.id) return;
  } else {
    const literal = recorded.kind === 'literal' ? recorded.id : (desired as { id: string }).id;
    let callerAccount: string;
    try {
      callerAccount = await args.callerAccountId();
    } catch (error) {
      throw wrapGlueError(
        mask,
        args.debug,
        error,
        (text) =>
          new ProvisioningError(
            `Could not resolve the caller's account id (sts:GetCallerIdentity) to tell whether ` +
              `CatalogId ${mask(literal)} is this account's default Data Catalog, so cdkd did not ` +
              `update Glue ${args.noun} ${args.logicalId}: ${text}`,
            args.resourceType,
            args.logicalId,
            undefined,
            error instanceof Error ? error : undefined
          )
      );
    }
    if (literal === callerAccount) return;
  }
  const remedyFlags = args.stateful ? '--replace --force-stateful-recreation' : '--replace';
  throw new ResourceUpdateNotSupportedError(
    args.resourceType,
    args.logicalId,
    `CatalogId moves the ${args.noun} '${mask(args.entityName)}' from ${describe(recorded)} to ` +
      `${describe(desired)}, and an in-place update would address the same-named ${args.noun} ` +
      `in the NEW catalog while the state record kept the old one. To move it, re-deploy with ` +
      `${remedyFlags}, which DELETEs the ${args.noun} from ${describe(recorded)} and then ` +
      `CREATEs it in ${describe(desired)} (under UpdateReplacePolicy: Retain the old one is ` +
      `kept instead); or keep the recorded CatalogId`
  );
}

export function makeCallerAccountResolver(region: string | undefined): () => Promise<string> {
  let stsClient: STSClient | undefined;
  let cached: string | undefined;
  return async () => {
    if (cached) return cached;
    stsClient ??= new STSClient({ ...ambientClientDefaults(), ...(region ? { region } : {}) });
    cached = await resolveAccountId(stsClient);
    return cached;
  };
}

/**
 * createClient (main create only) does not retry 5xx: these creates have no idempotency token, so
 * a replay fails as AlreadyExists.
 */
export function newGlueClients(region: string | undefined): {
  client: GlueClient;
  createClient: GlueClient;
} {
  return {
    client: new GlueClient({ ...ambientClientDefaults(), ...(region ? { region } : {}) }),
    createClient: withoutServerErrorRetries(
      new GlueClient({ ...ambientClientDefaults(), ...(region ? { region } : {}) })
    ),
  };
}

/**
 * Thrown messages are persisted and AWS text names the caller's identity: throw only the class.
 * `build` must pass `error` as cause.
 */
export function wrapGlueError(
  mask: MaskerFn,
  debug: (message: string) => void,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  // `build` runs twice here, so it must stay side-effect free.
  debug(mask(build(failure.detail).message));
  const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}
