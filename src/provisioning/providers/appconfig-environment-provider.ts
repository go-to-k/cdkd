import {
  AppConfigClient,
  CreateEnvironmentCommand,
  DeleteEnvironmentCommand,
  GetEnvironmentCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateEnvironmentCommand,
  type CreateEnvironmentCommandInput,
  type DeletionProtectionCheck,
  type Monitor,
} from '@aws-sdk/client-appconfig';
import { getLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { clearOnUpdateRemoval } from '../update-removal.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../tag-list.js';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { normalizeAwsTagsToCfn } from '../import-helpers.js';
import { descriptionToSend } from './appconfig-environment-restore.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import {
  claimEnvironment,
  collidedAfterLostAnswer,
  createEnvironmentLatch,
  ownReplayedEnvironment,
} from './appconfig-environment-own-replay.js';

const TYPE = 'AWS::AppConfig::Environment';

const DELETION_PROTECTION_CHECKS: ReadonlySet<string> = new Set([
  'ACCOUNT_DEFAULT',
  'APPLY',
  'BYPASS',
]);

const ENVIRONMENT_KEYS: readonly string[] = [
  'ApplicationId',
  'Description',
  'Monitors',
  'Name',
  'Tags',
];

/**
 * `DeletionProtectionCheck` is write-only, so delete sends it from state. Physical id is Cloud
 * Control's `<appId>|<envId>`.
 */
export class AppConfigEnvironmentProvider implements ResourceProvider {
  private appConfigClient?: AppConfigClient;
  private createClient?: AppConfigClient;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('AppConfigEnvironmentProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::AppConfig::Environment',
      new Set([
        'ApplicationId',
        'Name',
        'Description',
        'Monitors',
        'Tags',
        'DeletionProtectionCheck',
      ]),
    ],
  ]);

  private getClient(): AppConfigClient {
    if (!this.appConfigClient) {
      const build = (): AppConfigClient =>
        new AppConfigClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        });
      // Both clients must be built in this one call so they capture the same identity.
      this.appConfigClient = build();
      this.createClient = withoutServerErrorRetries(build());
    }
    return this.appConfigClient;
  }

  private getCreateClient(): AppConfigClient {
    this.getClient();
    return this.createClient as AppConfigClient;
  }

  private assertType(resourceType: string, logicalId: string, physicalId?: string): void {
    if (resourceType !== TYPE) {
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  private splitId(
    physicalId: string,
    resourceType: string,
    logicalId: string
  ): { applicationId: string; environmentId: string } {
    const idx = physicalId.indexOf('|');
    if (idx <= 0 || idx === physicalId.length - 1 || physicalId.indexOf('|', idx + 1) !== -1) {
      throw markNonRetryable(
        new ProvisioningError(
          `The recorded physical id of ${resourceType} ${logicalId} is not "<ApplicationId>|<EnvironmentId>"`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    return {
      applicationId: physicalId.slice(0, idx),
      environmentId: physicalId.slice(idx + 1),
    };
  }

  private wrapCaughtError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const m = maskerOrIdentity(mask);
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
    this.logger.debug(m(build(m(failure.detail)).message));
    const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  private async environmentArn(applicationId: string, environmentId: string): Promise<string> {
    const region = (await this.getClient().config.region()) || ambientRegion() || 'us-east-1';
    const identity = await getAwsClients().sts.send(new GetCallerIdentityCommand({}));
    if (!identity.Account) throw new Error('Failed to resolve AWS account id from STS');
    const { partition } = derivePartitionAndUrlSuffix(region);
    return `arn:${partition}:appconfig:${region}:${identity.Account}:application/${applicationId}/environment/${environmentId}`;
  }

  private monitorsOf(value: unknown): Monitor[] | undefined {
    if (!Array.isArray(value)) return undefined;
    return value.map((m) => {
      const entry = m as { AlarmArn?: string; AlarmRoleArn?: string };
      return {
        AlarmArn: entry.AlarmArn,
        ...(entry.AlarmRoleArn !== undefined && { AlarmRoleArn: entry.AlarmRoleArn }),
      };
    });
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { tags: ReturnType<typeof refuseMalformedDesiredTags>; applicationId: string; name: string } {
    this.assertType(resourceType, logicalId);
    const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    const applicationId = properties['ApplicationId'] as string | undefined;
    const name = properties['Name'] as string | undefined;
    if (!applicationId || !name) {
      throw markNonRetryable(
        new ProvisioningError(
          `ApplicationId and Name are required for ${resourceType} ${logicalId}`,
          resourceType,
          logicalId
        )
      );
    }
    return { tags, applicationId, name };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { tags, applicationId, name } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    this.logger.debug(safeMsg`Creating AppConfig Environment ${logicalId}`);

    let nextStep = '';
    try {
      const monitors = this.monitorsOf(properties['Monitors']);
      const input: CreateEnvironmentCommandInput & { ApplicationId: string; Name: string } = {
        ApplicationId: applicationId,
        Name: name,
        ...(properties['Description'] !== undefined && {
          Description: properties['Description'] as string,
        }),
        ...(monitors && monitors.length > 0 && { Monitors: monitors }),
        ...(tags.length > 0 && {
          Tags: Object.fromEntries(tags.map((t) => [t.Key, t.Value])),
        }),
      };
      const environmentId = await this.sendCreate(logicalId, input, context, () => {
        nextStep = maskerOrIdentity(context?.maskSecrets)(
          safeMsg` An earlier attempt of this deploy got no definite answer, so it may have made this environment, but cdkd cannot prove that. Check the environment named ${name} in application ${applicationId} (aws appconfig list-environments --application-id ${applicationId}). If it is this stack's, adopt it with ${proseQuoted(cdkdRemedy('cdkd import'))} (--resource ${logicalId}=${applicationId}|<environment id>) or delete it, and deploy again.`
        );
      });
      return {
        physicalId: `${applicationId}|${environmentId}`,
        attributes: { EnvironmentId: environmentId },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create AppConfig Environment ${logicalId}: ${text}${nextStep}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
  }

  private async sendCreate(
    logicalId: string,
    input: CreateEnvironmentCommandInput & { ApplicationId: string; Name: string },
    context: CreateContext | undefined,
    onUnproven: () => void
  ): Promise<string> {
    const carried = createEnvironmentLatch.take(logicalId);
    const attemptStartMs = Date.now();
    try {
      const resp = await this.getCreateClient().send(new CreateEnvironmentCommand(input));
      if (!resp.Id) throw new Error('CreateEnvironment returned no environment id');
      claimEnvironment(input.ApplicationId, resp.Id);
      return resp.Id;
    } catch (createError) {
      const lost = collidedAfterLostAnswer(createError, carried);
      const own = lost
        ? await ownReplayedEnvironment({
            client: this.getClient(),
            sent: input,
            logicalId,
            environmentArn: (id) => this.environmentArn(input.ApplicationId, id),
            debug: (message) => this.logger.debug(maskerOrIdentity(context?.maskSecrets)(message)),
          })
        : undefined;
      if (own === undefined) {
        if (lost) onUnproven();
        createEnvironmentLatch.noteFailure(logicalId, createError, attemptStartMs, carried);
        throw createError;
      }
      this.logger.debug(
        safeMsg`AppConfig environment ${logicalId} was created by an earlier send of this create whose answer was lost: using it`
      );
      return own;
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.assertType(resourceType, logicalId, physicalId);
    this.logger.debug(safeMsg`Updating AppConfig Environment ${logicalId}: ${physicalId}`);
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    const { applicationId, environmentId } = this.splitId(physicalId, resourceType, logicalId);

    try {
      const monitors = clearOnUpdateRemoval(
        this.monitorsOf(properties['Monitors']),
        this.monitorsOf(previousProperties['Monitors']),
        []
      );
      const description = descriptionToSend(
        properties,
        previousProperties,
        context?.replayingState === true
          ? { restoredObservedProperties: context.restoredObservedProperties }
          : undefined,
        (message) => this.logger.warn(message),
        logicalId
      );
      await this.getClient().send(
        new UpdateEnvironmentCommand({
          ApplicationId: applicationId,
          EnvironmentId: environmentId,
          ...(properties['Name'] !== undefined && { Name: properties['Name'] as string }),
          ...(description !== undefined && { Description: description }),
          ...(monitors !== undefined && { Monitors: monitors }),
        })
      );

      const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
      const warning = tagPlanWarning(plan, resourceType, physicalId);
      if (warning) this.logger.warn(warning);
      if (plan.set.size > 0 || plan.remove.length > 0) {
        const arn = await this.environmentArn(applicationId, environmentId);
        if (plan.remove.length > 0) {
          await this.getClient().send(
            new UntagResourceCommand({ ResourceArn: arn, TagKeys: plan.remove })
          );
        }
        if (plan.set.size > 0) {
          await this.getClient().send(
            new TagResourceCommand({ ResourceArn: arn, Tags: Object.fromEntries(plan.set) })
          );
        }
      }

      return {
        physicalId,
        wasReplaced: false,
        attributes: { EnvironmentId: environmentId },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update AppConfig Environment ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.assertType(resourceType, logicalId, physicalId);
    this.logger.debug(safeMsg`Deleting AppConfig Environment ${logicalId}: ${physicalId}`);
    const { applicationId, environmentId } = this.splitId(physicalId, resourceType, logicalId);
    const check = properties?.['DeletionProtectionCheck'];
    const protectionCheck =
      typeof check === 'string' && DELETION_PROTECTION_CHECKS.has(check)
        ? (check as DeletionProtectionCheck)
        : undefined;

    try {
      await this.getClient().send(
        new DeleteEnvironmentCommand({
          ApplicationId: applicationId,
          EnvironmentId: environmentId,
          ...(protectionCheck !== undefined && { DeletionProtectionCheck: protectionCheck }),
        })
      );
      this.logger.debug(safeMsg`Successfully deleted AppConfig Environment ${logicalId}`);
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'ResourceNotFoundException') {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          safeMsg`AppConfig Environment ${physicalId} does not exist, skipping deletion`
        );
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete AppConfig Environment ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /** A failed tag read must throw, not read as "no tags". */
  async readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound> {
    this.assertType(resourceType, logicalId, physicalId);
    const { applicationId, environmentId } = this.splitId(physicalId, resourceType, logicalId);
    const isNotFound = (err: unknown): boolean =>
      (err as { name?: unknown } | null)?.name === 'ResourceNotFoundException';
    let env;
    try {
      env = await this.getClient().send(
        new GetEnvironmentCommand({ ApplicationId: applicationId, EnvironmentId: environmentId })
      );
    } catch (err) {
      if (isNotFound(err)) return RESOURCE_NOT_FOUND;
      throw err;
    }
    const result: Record<string, unknown> = {};
    if (env.ApplicationId !== undefined) result['ApplicationId'] = env.ApplicationId;
    if (env.Name !== undefined) result['Name'] = env.Name;
    if (env.Description !== undefined) result['Description'] = env.Description;
    if (env.Monitors !== undefined && env.Monitors.length > 0) {
      result['Monitors'] = env.Monitors.map((m) => ({
        ...(m.AlarmArn !== undefined && { AlarmArn: m.AlarmArn }),
        ...(m.AlarmRoleArn !== undefined && { AlarmRoleArn: m.AlarmRoleArn }),
      }));
    } else if (Array.isArray(properties?.['Monitors'])) {
      // AWS omits an empty list; reading a declared `[]` back as `[]` still catches out-of-band
      // monitors.
      result['Monitors'] = [];
    }
    try {
      const tags = await this.getClient().send(
        new ListTagsForResourceCommand({
          ResourceArn: await this.environmentArn(applicationId, environmentId),
        })
      );
      result['Tags'] = normalizeAwsTagsToCfn(tags.Tags);
    } catch (err) {
      if (isNotFound(err)) return RESOURCE_NOT_FOUND;
      throw err;
    }
    return result;
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::AppConfig::Environment' ? ENVIRONMENT_KEYS : [];
  }

  getDriftUnknownPaths(): string[] {
    return ['DeletionProtectionCheck'];
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    const parts = physicalId.split('|');
    if (resourceType !== 'AWS::AppConfig::Environment' || parts.length !== 2) return undefined;
    const [applicationId = '', environmentId = ''] = parts;
    if (!/^[A-Za-z0-9]+$/.test(applicationId) || !/^[A-Za-z0-9]+$/.test(environmentId)) {
      return undefined;
    }
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const env = await client.send(
          new GetEnvironmentCommand({ ApplicationId: applicationId, EnvironmentId: environmentId })
        );
        return env.Id === environmentId && env.ApplicationId === applicationId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.resourceType !== TYPE || !input.knownPhysicalId) return null;
    // CloudFormation's physical id is the bare EnvironmentId; cdkd records
    // `<ApplicationId>|<EnvironmentId>`.
    const applicationIdProp = input.properties['ApplicationId'];
    const physicalId =
      !input.knownPhysicalId.includes('|') &&
      typeof applicationIdProp === 'string' &&
      applicationIdProp !== ''
        ? `${applicationIdProp}|${input.knownPhysicalId}`
        : input.knownPhysicalId;
    const { applicationId, environmentId } = this.splitId(
      physicalId,
      input.resourceType,
      input.logicalId
    );
    try {
      await this.getClient().send(
        new GetEnvironmentCommand({ ApplicationId: applicationId, EnvironmentId: environmentId })
      );
    } catch (err) {
      if ((err as { name?: unknown } | null)?.name === 'ResourceNotFoundException') return null;
      throw err;
    }
    return {
      physicalId,
      attributes: { EnvironmentId: environmentId },
    };
  }
}
