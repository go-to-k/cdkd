import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  GlueClient,
  CreateCrawlerCommand,
  UpdateCrawlerCommand,
  DeleteCrawlerCommand,
  GetCrawlerCommand,
  StartCrawlerScheduleCommand,
  StopCrawlerScheduleCommand,
  StopCrawlerCommand,
  EntityNotFoundException,
  CrawlerRunningException,
} from '@aws-sdk/client-glue';
import { STSClient } from '@aws-sdk/client-sts';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  createMaskedLogSinks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import {
  type CreateContext,
  type ResourceCreateResult,
  type ResourceUpdateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type UpdateContext,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { markNotGone } from '../../not-gone.js';
import { generatedNameFor } from '../../resource-name.js';
import type { GlueCrawlerProvider } from '../glue-provider.js';
import {
  wrapGlueError,
  newGlueClients,
  glueOperationSinks,
  secretNamePairs,
  previousNamePairs,
} from './names.js';
import {
  desiredGlueTags,
  applyGlueTagDiff,
  CRAWLER_STOP_MAX_ATTEMPTS,
  sleep,
  CRAWLER_STOP_POLL_INTERVAL_MS,
  pickDefined,
  fetchGlueTags,
  buildGlueResourceArn,
} from './shared.js';
import {
  toSdkCrawlerTargets,
  buildCrawlerCommonFields,
  toCfnCrawlerTargets,
} from './crawler-targets.js';
import { crawlerReadResourceAbsence } from './absence.js';
import { CRAWLER_KEYS } from './readback-keys.js';

/**
 * UpdateCrawler keeps a field it is not sent, and CloudFormation keeps its own properties too
 * (LineageConfiguration is not one): send no reset.
 */
export const CRAWLER_LEFT_IN_PLACE_ON_REMOVAL = [
  'DatabaseName',
  'Description',
  'Classifiers',
  'TablePrefix',
  'Schedule',
  'SchemaChangePolicy',
  'RecrawlPolicy',
  'LineageConfiguration',
  'LakeFormationConfiguration',
  'Configuration',
  'CrawlerSecurityConfiguration',
] as const;

/**
 * LineageConfiguration is not a CloudFormation property, so the CloudFormation claim must not
 * cover it.
 */
const crawlerLeftInPlaceWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  const cfnKeeps = names.includes('LineageConfiguration')
    ? ''
    : `, as CloudFormation leaves ${one ? 'it' : 'them'}`;
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::Glue::Crawler): ${subject} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored; UpdateCrawler keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::Glue::Crawler): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value${cfnKeeps}; UpdateCrawler keeps a setting it is not sent. Declare the intended value explicitly to change it.`;
};

/** Must match the keys UpdateCrawler sends (`Role`, `Targets`, `buildCrawlerCommonFields`). */
const CRAWLER_UPDATE_KEYS = [
  'Role',
  'Targets',
  'Classifiers',
  'Configuration',
  'CrawlerSecurityConfiguration',
  'DatabaseName',
  'Description',
  'LakeFormationConfiguration',
  'LineageConfiguration',
  'RecrawlPolicy',
  'Schedule',
  'SchemaChangePolicy',
  'TablePrefix',
] as const;

export function crawlerWrapMaskedError(
  this: GlueCrawlerProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  return wrapGlueError(mask, (message) => this.logger.debug(message), error, build);
}

export function crawlerGetClient(this: GlueCrawlerProvider): GlueClient {
  if (!this.client) {
    ({ client: this.client, createClient: this.createClient } = newGlueClients(
      this.providerRegion
    ));
  }
  return this.client;
}

export function crawlerGetCreateClient(this: GlueCrawlerProvider): GlueClient {
  this.getClient();
  return this.createClient as GlueClient;
}

export function crawlerGetStsClient(this: GlueCrawlerProvider): STSClient {
  if (!this.stsClient) {
    this.stsClient = new STSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.stsClient;
}

export function crawlerCreatePreflight(
  this: GlueCrawlerProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  const name =
    (properties['Name'] as string | undefined) ?? generatedNameFor('AWS::Glue::Crawler', logicalId);
  const role = properties['Role'] as string | undefined;
  const targets = properties['Targets'] as Record<string, unknown> | undefined;
  if (!role) {
    throw new ProvisioningError(
      `Role is required for Glue Crawler ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  if (!targets) {
    throw new ProvisioningError(
      `Targets is required for Glue Crawler ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const tags = desiredGlueTags(properties['Tags'], resourceType, logicalId);
  return { name, role, targets, tags };
}

export async function crawlerCreate(
  this: GlueCrawlerProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    secretNamePairs([properties['Name']])
  );
  const { value: v } = log;
  log.debug(`Creating Glue Crawler ${logicalId}`);
  const { name, role, targets, tags } = crawlerCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  try {
    await this.getCreateClient().send(
      new CreateCrawlerCommand({
        Name: name,
        Role: role,
        Targets: toSdkCrawlerTargets(targets),
        ...buildCrawlerCommonFields(properties),
        ...(tags && { Tags: tags }),
      })
    );
    log.debug(`Successfully created Glue Crawler ${logicalId}: ${v(name)}`);
    return { physicalId: name, attributes: {} };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Glue Crawler ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function crawlerUpdate(
  this: GlueCrawlerProvider,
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
    previousNamePairs(physicalId, [previousProperties?.['Name']])
  );
  const { value: v } = log;
  log.debug(`Updating Glue Crawler ${logicalId}: ${v(physicalId)}`);
  desiredGlueTags(properties['Tags'], resourceType, logicalId, physicalId);
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  try {
    const updateInput = {
      Name: physicalId,
      ...(properties['Role'] !== undefined && { Role: properties['Role'] as string }),
      ...(properties['Targets'] !== undefined && {
        Targets: toSdkCrawlerTargets(properties['Targets'] as Record<string, unknown>),
      }),
      ...buildCrawlerCommonFields(properties),
    };
    for (const key of CRAWLER_UPDATE_KEYS) {
      if (JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])) {
        markUnsettled(key);
      }
    }
    try {
      await this.getClient().send(new UpdateCrawlerCommand(updateInput));
    } catch (err) {
      if (err instanceof CrawlerRunningException) {
        log.debug(`Glue Crawler ${v(physicalId)} is running; stopping before update and retrying`);
        await this.stopCrawlerAndWait(physicalId, log);
        await this.getClient().send(new UpdateCrawlerCommand(updateInput));
      } else {
        throw err;
      }
    }

    await applyGlueTagDiff(
      this.getClient(),
      () => this.resourceArn(physicalId),
      previousProperties['Tags'],
      properties['Tags'],
      resourceType,
      logicalId,
      log.warn,
      {
        forceUpsert: context?.unsettledProperties?.has('Tags') === true,
        beforeWrite: () => markUnsettled('Tags'),
      }
    );

    if (!context?.desiredFromAwsReadback) {
      const removed = context?.removedProperties;
      const leftInPlace: string[] = [];
      for (const key of CRAWLER_LEFT_IN_PLACE_ON_REMOVAL) {
        const gone =
          removed !== undefined
            ? removed.has(key)
            : properties[key] === undefined && previousProperties?.[key] !== undefined;
        if (gone) leftInPlace.push(key);
      }
      if (leftInPlace.length > 0) {
        log.warn(
          crawlerLeftInPlaceWarning(
            logicalId,
            leftInPlace,
            context?.replayingState ? 'rollback' : 'deploy'
          )
        );
      }
    }

    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Glue Crawler ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function crawlerDelete(
  this: GlueCrawlerProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  const { value: v } = log;
  log.debug(`Deleting Glue Crawler ${logicalId}: ${v(physicalId)}`);
  // The physical id is a name: check the region before any call, or a same-named crawler could be
  // deleted.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );
  try {
    await this.getClient().send(new DeleteCrawlerCommand({ Name: physicalId }));
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      log.debug(`Glue Crawler ${v(physicalId)} does not exist, skipping deletion`);
      return;
    }
    let failure: unknown = error;
    if (error instanceof CrawlerRunningException) {
      log.debug(`Glue Crawler ${v(physicalId)} is running; stopping before delete and retrying`);
      try {
        await this.stopCrawlerAndWait(physicalId, log);
        await this.getClient().send(new DeleteCrawlerCommand({ Name: physicalId }));
        return;
      } catch (retryError) {
        if (retryError instanceof EntityNotFoundException) {
          log.debug(`Glue Crawler ${v(physicalId)} does not exist, skipping deletion`);
          return;
        }
        failure = retryError;
      }
    }
    const cause = failure instanceof Error ? failure : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      failure,
      (text) =>
        new ProvisioningError(
          `Failed to delete Glue Crawler ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found means gone; other errors naming NotFound must not read as "already
    // deleted".
    throw failure instanceof Error && failure.name.includes('NotFound')
      ? markNotGone(thrown)
      : thrown;
  }
}

export async function stopCrawlerAndWait(
  this: GlueCrawlerProvider,
  physicalId: string,
  log: Pick<MaskedLogSinks, 'debug' | 'value'> = {
    debug: (message) => this.logger.debug(message),
    value: (value) => String(value),
  }
): Promise<void> {
  try {
    await this.getClient().send(new StopCrawlerCommand({ Name: physicalId }));
  } catch (err) {
    log.debug(
      `StopCrawler for ${log.value(physicalId)} returned ${
        err instanceof Error ? err.name : safeStringify(err)
      }; continuing to wait`
    );
  }
  for (let attempt = 0; attempt < CRAWLER_STOP_MAX_ATTEMPTS; attempt++) {
    try {
      const cur = await this.getClient().send(new GetCrawlerCommand({ Name: physicalId }));
      const state = cur.Crawler?.State;
      if (state !== 'RUNNING' && state !== 'STOPPING') return;
    } catch (err) {
      if (err instanceof EntityNotFoundException) return;
    }
    await sleep(CRAWLER_STOP_POLL_INTERVAL_MS);
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function crawlerGetAttribute(
  this: GlueCrawlerProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'Ref' || attributeName === 'Name') {
    return physicalId;
  }
  return undefined;
}

export async function crawlerReadCurrentState(
  this: GlueCrawlerProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  _properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let crawler;
  try {
    const resp = await this.getClient().send(new GetCrawlerCommand({ Name: physicalId }));
    crawler = resp.Crawler;
  } catch (err) {
    if (err instanceof EntityNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!crawler) return undefined;

  const result: Record<string, unknown> = {
    Name: crawler.Name ?? physicalId,
    Role: crawler.Role ?? '',
    Targets: crawler.Targets
      ? toCfnCrawlerTargets(pickDefined(crawler.Targets as Record<string, unknown>))
      : {},
    DatabaseName: crawler.DatabaseName ?? '',
    Description: crawler.Description ?? '',
    Schedule: crawler.Schedule?.ScheduleExpression
      ? { ScheduleExpression: crawler.Schedule.ScheduleExpression }
      : {},
    Classifiers: crawler.Classifiers ?? [],
    TablePrefix: crawler.TablePrefix ?? '',
    SchemaChangePolicy: crawler.SchemaChangePolicy
      ? pickDefined(crawler.SchemaChangePolicy as Record<string, unknown>)
      : {},
    RecrawlPolicy: crawler.RecrawlPolicy
      ? pickDefined(crawler.RecrawlPolicy as Record<string, unknown>)
      : {},
    LineageConfiguration: crawler.LineageConfiguration
      ? pickDefined(crawler.LineageConfiguration as Record<string, unknown>)
      : {},
    LakeFormationConfiguration: crawler.LakeFormationConfiguration
      ? pickDefined(crawler.LakeFormationConfiguration as Record<string, unknown>)
      : {},
    Configuration: crawler.Configuration ?? '',
    CrawlerSecurityConfiguration: crawler.CrawlerSecurityConfiguration ?? '',
  };
  Object.assign(
    result,
    await fetchGlueTags(
      this.getClient(),
      this.getStsClient(),
      'crawler',
      crawler.Name ?? physicalId,
      this.cachedAccountId,
      this.logger,
      context
    )
  );
  return result;
}

export async function crawlerStartSchedule(
  this: GlueCrawlerProvider,
  physicalId: string
): Promise<void> {
  await this.getClient().send(new StartCrawlerScheduleCommand({ CrawlerName: physicalId }));
}

export async function crawlerStopSchedule(
  this: GlueCrawlerProvider,
  physicalId: string
): Promise<void> {
  await this.getClient().send(new StopCrawlerScheduleCommand({ CrawlerName: physicalId }));
}

export function crawlerResourceArn(this: GlueCrawlerProvider, physicalId: string): Promise<string> {
  return buildGlueResourceArn(
    this.getClient(),
    this.getStsClient(),
    'crawler',
    physicalId,
    this.cachedAccountId
  );
}

export async function crawlerImport(
  this: GlueCrawlerProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicitName = input.knownPhysicalId ?? (input.properties['Name'] as string | undefined);
  if (!explicitName) return null;
  try {
    await this.getClient().send(new GetCrawlerCommand({ Name: explicitName }));
    return { physicalId: explicitName, attributes: {} };
  } catch (err) {
    if (err instanceof EntityNotFoundException) return null;
    throw err;
  }
}

export const crawlerMethods = {
  getDriftReadbackKeys: (): readonly string[] => CRAWLER_KEYS,
  stopCrawlerAndWait,
  refuseCreate: crawlerCreatePreflight,
  readResourceAbsence: crawlerReadResourceAbsence,
};
