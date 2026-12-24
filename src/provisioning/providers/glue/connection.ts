import type { ReadCurrentStateContext } from '../../../types/resource.js';
import {
  GlueClient,
  CreateConnectionCommand,
  UpdateConnectionCommand,
  DeleteConnectionCommand,
  GetConnectionCommand,
  EntityNotFoundException,
  type ConnectionInput,
} from '@aws-sdk/client-glue';
import { STSClient } from '@aws-sdk/client-sts';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { createMaskedLogSinks, type MaskerFn } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { waitUnlessInterrupted } from '../../cloud-control/handler-settle.js';
import { InterruptedWaitError } from '../../interrupt-watch.js';
import { markNotGone } from '../../not-gone.js';
import {
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import { generatedNameFor, withoutEmptyNestedName } from '../../resource-name.js';
import { declaredName } from './declared-name.js';
import type { GlueConnectionProvider } from '../glue-provider.js';
import {
  wrapGlueError,
  newGlueClients,
  glueOperationSinks,
  secretNamePairs,
  previousNamePairs,
  refuseNestedRename,
  refuseCatalogMove,
  updateCatalogId,
  withRecordedCatalogId,
} from './names.js';
import {
  buildGlueResourceArn,
  asRecord,
  desiredGlueTags,
  applyGlueTagDiff,
  pickDefined,
  fetchGlueTags,
} from './shared.js';
import {
  catalogIdForApi,
  deleteCatalogId,
  describeCatalog,
  logCatalogScopedDeleteSkip,
  notFoundInCatalog,
} from './ids-catalog.js';
import { CONNECTION_KEYS } from './readback-keys.js';
import {
  authenticationConfigurationAsCfn,
  connectionRevertRefusal,
  withoutConnectionCredentials,
  withoutEmptyPhysicalRequirements,
} from './readback-blocks.js';
import {
  CONNECTION_PASSWORD_PATHS,
  connectionPasswordRevertRefusal,
} from './connection-passwords.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';

export function connectionWrapMaskedError(
  this: GlueConnectionProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  return wrapGlueError(mask, (message) => this.logger.debug(message), error, build);
}

export function connectionGetStsClient(this: GlueConnectionProvider): STSClient {
  if (!this.stsClient) {
    this.stsClient = new STSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.stsClient;
}

export function connectionResourceArn(
  this: GlueConnectionProvider,
  name: string,
  catalogIdValue: unknown
): Promise<string> {
  return buildGlueResourceArn(
    this.getClient(),
    this.getStsClient(),
    'connection',
    name,
    catalogIdForApi(catalogIdValue)
  );
}

export function connectionGetClient(this: GlueConnectionProvider): GlueClient {
  if (!this.client) {
    ({ client: this.client, createClient: this.createClient } = newGlueClients(
      this.providerRegion
    ));
  }
  return this.client;
}

export function connectionGetCreateClient(this: GlueConnectionProvider): GlueClient {
  this.getClient();
  return this.createClient as GlueClient;
}

export function connectionCreatePreflight(
  this: GlueConnectionProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  const connectionInput = properties['ConnectionInput'] as Record<string, unknown> | undefined;
  if (!connectionInput) {
    throw new ProvisioningError(
      `ConnectionInput is required for Glue Connection ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const tags = desiredGlueTags(properties['Tags'], resourceType, logicalId);
  const name =
    declaredName(connectionInput['Name']) ?? generatedNameFor('AWS::Glue::Connection', logicalId);
  const catalogId = properties['CatalogId'] as string | undefined;
  return { connectionInput, tags, name, catalogId };
}

export async function connectionCreate(
  this: GlueConnectionProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    secretNamePairs([asRecord(properties['ConnectionInput'])?.['Name'], properties['CatalogId']])
  );
  const { value: v } = log;
  log.debug(`Creating Glue Connection ${logicalId}`);
  const { connectionInput, tags, name, catalogId } = connectionCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  try {
    await this.getCreateClient().send(
      new CreateConnectionCommand({
        ...(catalogId && { CatalogId: catalogId }),
        ConnectionInput: buildConnectionInput(connectionInput, name),
        ...(tags && { Tags: tags }),
      })
    );
    log.debug(`Successfully created Glue Connection ${logicalId}: ${v(name)}`);
    return { physicalId: name, attributes: {} };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Glue Connection ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function connectionUpdate(
  this: GlueConnectionProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    previousNamePairs(physicalId, [asRecord(previousProperties?.['ConnectionInput'])?.['Name']])
  );
  const { value: v } = log;
  log.debug(`Updating Glue Connection ${logicalId}: ${v(physicalId)}`);
  // A revert must not replay template credentials or send the empty physical-requirements
  // placeholder AWS refuses.
  const sentProperties =
    context?.desiredFromAwsReadback === true
      ? withoutEmptyPhysicalRequirements(withoutConnectionCredentials(properties))
      : properties;
  const connectionInput = sentProperties['ConnectionInput'] as Record<string, unknown> | undefined;
  if (!connectionInput) {
    throw new ProvisioningError(
      `ConnectionInput is required for Glue Connection update ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  refuseNestedRename({
    resourceType,
    logicalId,
    field: 'ConnectionInput.Name',
    noun: 'connection',
    recordedName: physicalId,
    desiredName: connectionInput['Name'],
    foldCase: false,
    consequence: () =>
      `UpdateConnection would address '${v(physicalId)}' with a different name inside its ` +
      `definition, and the state record would keep '${v(physicalId)}' whatever AWS did with it`,
    stateful: false,
    mask: log.mask,
  });
  await refuseCatalogMove({
    resourceType,
    logicalId,
    noun: 'connection',
    entityName: physicalId,
    recorded: previousProperties?.['CatalogId'],
    desired: properties['CatalogId'],
    stateful: false,
    callerAccountId: this.callerAccountId,
    warn: log.warn,
    debug: log.debug,
    mask: log.mask,
  });
  if (context?.desiredFromAwsReadback === true) {
    const refusal =
      connectionRevertRefusal(connectionInput, previousProperties?.['ConnectionInput']) ??
      connectionPasswordRevertRefusal(
        connectionInput,
        context.revertTemplateProperties?.['ConnectionInput']
      );
    if (refusal !== undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          `Glue Connection ${logicalId}: drift --revert not sent: ${refusal}`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
  }
  desiredGlueTags(properties['Tags'], resourceType, logicalId, physicalId);
  const catalogId = updateCatalogId(properties['CatalogId']);
  try {
    await this.getClient().send(
      new UpdateConnectionCommand({
        // `!== undefined`: a falsy unusable CatalogId must reach AWS and fail, not fall to the
        // default catalog.
        ...(catalogId !== undefined && { CatalogId: catalogId }),
        Name: physicalId,
        ConnectionInput: buildConnectionInput(connectionInput, physicalId),
      })
    );
    await applyGlueTagDiff(
      this.getClient(),
      () => this.resourceArn(physicalId, properties['CatalogId']),
      previousProperties?.['Tags'],
      properties['Tags'],
      resourceType,
      logicalId,
      log.warn
    );
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Glue Connection ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/** AWS tests a new connection for minutes, and the create does not wait for it. */
const TEST_BOUND_MS = 15 * 60_000;
const TEST_POLL_MS = 10_000;

async function deleteOnceTested(
  what: string,
  send: () => Promise<unknown>,
  onWait: () => void
): Promise<void> {
  const end = Date.now() + TEST_BOUND_MS;
  for (let waited = false; ; waited = true) {
    throwIfDeadlineExpired();
    try {
      await send();
      return;
    } catch (error) {
      const testing =
        error instanceof Error &&
        error.name === 'InvalidInputException' &&
        /^Connection .+ is in progress and cannot be deleted/.test(error.message);
      if (!testing) throw error;
      if (!waited) onWait();
      const sleep = (ms: number): Promise<void> => deadlineRetrySleep(ms, error);
      const pause = Math.min(TEST_POLL_MS, end - Date.now());
      if (!(await waitUnlessInterrupted(sleep, pause, what))) {
        throw new InterruptedWaitError(what);
      }
      if (Date.now() >= end) throw markNonRetryable(error);
    }
  }
}

export async function connectionDelete(
  this: GlueConnectionProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  log.debug(`Deleting Glue Connection ${logicalId}: ${log.value(physicalId)}`);
  // The physical id is a name: check the region before any call, or a same-named connection could
  // be deleted.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );
  // A redacted CatalogId names no catalog, and NotFound below would read as "already deleted".
  const redactedSkip = redactedDeleteAddressSkip(
    this.logger,
    logicalId,
    resourceType,
    redactedDeleteAddressFields({ CatalogId: properties?.['CatalogId'] }),
    context
  );
  if (redactedSkip) return redactedSkip;
  const target = deleteCatalogId(properties);
  if (target.declaredButUnusable) {
    this.logger.debug(
      `Glue Connection ${logicalId}: CatalogId is not a usable value (likely an unresolved ` +
        `intrinsic), so DeleteConnection targets ${describeCatalog(target.catalogId)}.`
    );
  }
  try {
    await deleteOnceTested(
      safeMsg`Glue Connection ${logicalId} delete wait`,
      () =>
        this.getClient().send(
          new DeleteConnectionCommand({
            ConnectionName: physicalId,
            ...(target.catalogId !== undefined && { CatalogId: target.catalogId }),
          })
        ),
      () =>
        this.logger.info(
          safeMsg`Glue Connection ${logicalId}: AWS is still testing the connection and refuses its delete until that ends; waiting (go-to-k/cdkd#9121)`
        )
    );
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      logCatalogScopedDeleteSkip(log, target, 'Connection', logicalId, log.value(physicalId));
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Glue Connection ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found means gone; other errors naming NotFound must not read as "already
    // deleted".
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function connectionGetAttribute(
  this: GlueConnectionProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'Ref' || attributeName === 'Name') {
    return physicalId;
  }
  return undefined;
}

/**
 * GetConnection never returns ValidateCredentials or ValidateForComputeEnvironments, so both are
 * left out of the drift comparison.
 */
export function connectionDriftUnknownPaths(_resourceType: string): string[] {
  return [
    'ConnectionInput.ValidateCredentials',
    'ConnectionInput.ValidateForComputeEnvironments',
    ...CONNECTION_PASSWORD_PATHS,
  ];
}

export async function connectionReadCurrentState(
  this: GlueConnectionProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const catalogId = catalogIdForApi(properties?.['CatalogId']);
  let conn;
  try {
    const resp = await this.getClient().send(
      new GetConnectionCommand({
        Name: physicalId,
        HidePassword: true,
        ...(catalogId !== undefined && { CatalogId: catalogId }),
      })
    );
    conn = resp.Connection;
  } catch (err) {
    if (err instanceof EntityNotFoundException) return notFoundInCatalog(properties);
    throw err;
  }
  if (!conn) return undefined;

  const ci: Record<string, unknown> = {
    Name: conn.Name ?? physicalId,
    ConnectionType: conn.ConnectionType ?? '',
    Description: conn.Description ?? '',
    MatchCriteria: conn.MatchCriteria ?? [],
    ConnectionProperties: conn.ConnectionProperties ?? {},
    SparkProperties: conn.SparkProperties ?? {},
    AthenaProperties: conn.AthenaProperties ?? {},
    PythonProperties: conn.PythonProperties ?? {},
    PhysicalConnectionRequirements: conn.PhysicalConnectionRequirements
      ? pickDefined(conn.PhysicalConnectionRequirements as Record<string, unknown>)
      : {},
  };
  const auth = authenticationConfigurationAsCfn(conn.AuthenticationConfiguration);
  if (auth !== undefined) ci['AuthenticationConfiguration'] = auth;
  const name = conn.Name ?? physicalId;
  return withRecordedCatalogId(
    {
      ConnectionInput: ci,
      ...(await fetchGlueTags(
        this.getClient(),
        this.getStsClient(),
        'connection',
        name,
        catalogId,
        this.logger,
        context
      )),
    },
    properties
  );
}

export async function connectionImport(
  this: GlueConnectionProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicitName =
    input.knownPhysicalId ??
    ((input.properties['ConnectionInput'] as Record<string, unknown> | undefined)?.['Name'] as
      | string
      | undefined);
  if (!explicitName) return null;
  const catalogId = catalogIdForApi(input.properties['CatalogId']);
  try {
    await this.getClient().send(
      new GetConnectionCommand({
        Name: explicitName,
        HidePassword: true,
        ...(catalogId !== undefined && { CatalogId: catalogId }),
      })
    );
    return { physicalId: explicitName, attributes: {} };
  } catch (err) {
    if (err instanceof EntityNotFoundException) return null;
    throw err;
  }
}

function buildConnectionInput(ci: Record<string, unknown>, fallbackName: string): ConnectionInput {
  const result: ConnectionInput = {
    Name: declaredName(ci['Name']) ?? fallbackName,
    ConnectionType: ci['ConnectionType'] as ConnectionInput['ConnectionType'],
    ConnectionProperties:
      (ci['ConnectionProperties'] as ConnectionInput['ConnectionProperties'] | undefined) ?? {},
  };
  if (ci['Description'] !== undefined) result.Description = ci['Description'] as string;
  if (ci['MatchCriteria'] !== undefined) result.MatchCriteria = ci['MatchCriteria'] as string[];
  if (ci['SparkProperties'] !== undefined) {
    result.SparkProperties = ci['SparkProperties'] as Record<string, string>;
  }
  if (ci['AthenaProperties'] !== undefined) {
    result.AthenaProperties = ci['AthenaProperties'] as Record<string, string>;
  }
  if (ci['PythonProperties'] !== undefined) {
    result.PythonProperties = ci['PythonProperties'] as Record<string, string>;
  }
  if (ci['PhysicalConnectionRequirements'] !== undefined) {
    result.PhysicalConnectionRequirements = ci[
      'PhysicalConnectionRequirements'
    ] as ConnectionInput['PhysicalConnectionRequirements'];
  }
  if (ci['AuthenticationConfiguration'] !== undefined) {
    result.AuthenticationConfiguration = ci[
      'AuthenticationConfiguration'
    ] as ConnectionInput['AuthenticationConfiguration'];
  }
  if (ci['ValidateCredentials'] !== undefined) {
    result.ValidateCredentials = ci['ValidateCredentials'] as boolean;
  }
  if (ci['ValidateForComputeEnvironments'] !== undefined) {
    result.ValidateForComputeEnvironments = ci[
      'ValidateForComputeEnvironments'
    ] as ConnectionInput['ValidateForComputeEnvironments'];
  }
  return result;
}

const CONNECTION_LATE_READ_PATHS: readonly string[] = [
  'ConnectionInput.AuthenticationConfiguration',
];

export const connectionMethods = {
  getDriftReadbackKeys: (): readonly string[] => CONNECTION_KEYS,
  getDriftUnknownPaths: connectionDriftUnknownPaths,
  getDriftSendOnlyPaths: (): readonly string[] => CONNECTION_PASSWORD_PATHS,
  canonicalizeDesiredProperties: withoutEmptyNestedName,
  canonicalizeDriftProperties: (resourceType: string, properties: Record<string, unknown>) =>
    withoutConnectionCredentials(withoutEmptyNestedName(resourceType, properties)),
  getDriftLateReadPaths: (): readonly string[] => CONNECTION_LATE_READ_PATHS,
  refuseCreate: connectionCreatePreflight,
};
