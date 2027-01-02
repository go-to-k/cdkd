import { confirmRecordedIdentity } from '../recorded-identity-read.js';
import { RecordedIdentityError } from '../recorded-identity.js';
import {
  GameLiftClient,
  CreateGameServerGroupCommand,
  DeleteGameServerGroupCommand,
  DescribeGameServerGroupCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateGameServerGroupCommand,
  NotFoundException,
  type BalancingStrategy,
  type CreateGameServerGroupCommandInput,
  type GameServerGroup,
  type GameServerGroupAutoScalingPolicy,
  type GameServerGroupDeleteOption,
  type GameServerGroupInstanceType,
  type GameServerProtectionPolicy,
  type InstanceDefinition,
  type LaunchTemplateSpecification,
} from '@aws-sdk/client-gamelift';
import { getLogger } from '../../utils/logger.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure, verbosePointerTail } from '../../utils/aws-failure-text.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import {
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../import-helpers.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../tag-list.js';
import {
  deleteThenWaitGone,
  statusOrGone,
} from '../cloud-control/write-only-delete-parameters/direct-delete-wait.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { definedAttributes } from '../attribute-map.js';
import { abortableSleep, deferReadiness } from '../deferred-readiness.js';
import { continueAfterDeadline, deadlineSleep } from '../../deployment/resource-deadline.js';
import { failedReadNote, isTransientReadFailure } from '../status-read-again.js';

const READBACK_KEYS: readonly string[] = [
  'BalancingStrategy',
  'GameServerGroupName',
  'GameServerProtectionPolicy',
  'InstanceDefinitions',
  'RoleArn',
  'Tags',
];

const RESOURCE_TYPE = 'AWS::GameLift::GameServerGroup';

/** The sizes CloudFormation creates a group with when the template omits them. */
const DEFAULT_MIN_SIZE = 0;
const DEFAULT_MAX_SIZE = 1;

const DELETE_OPTIONS: ReadonlySet<string> = new Set(['SAFE_DELETE', 'FORCE_DELETE', 'RETAIN']);

/**
 * Applied to the Auto Scaling group at create only; CloudFormation updates do not apply them
 * either.
 */
const CREATE_ONLY_ASG_SETTINGS = [
  'LaunchTemplate',
  'MinSize',
  'MaxSize',
  'AutoScalingPolicy',
  'VpcSubnets',
] as const;

const UPDATED_IN_PLACE = [
  'RoleArn',
  'InstanceDefinitions',
  'BalancingStrategy',
  'GameServerProtectionPolicy',
] as const;

function deleteOptionProblem(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && DELETE_OPTIONS.has(value)) return undefined;
  return `DeleteOption must be one of ${[...DELETE_OPTIONS].join(', ')}`;
}

function arnRegionOf(physicalId: string): string | undefined {
  if (!physicalId.startsWith('arn:')) return undefined;
  const region = physicalId.split(':')[3];
  return region ? region : undefined;
}

function attributesOf(group: GameServerGroup | undefined): Record<string, unknown> {
  return definedAttributes({
    GameServerGroupArn: group?.GameServerGroupArn,
    AutoScalingGroupArn: group?.AutoScalingGroupArn,
  });
}

function isTransientRead(error: unknown): boolean {
  return isTransientReadFailure(error);
}

function cfnNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function readInstanceDefinitions(value: unknown): InstanceDefinition[] | string {
  if (!Array.isArray(value) || value.length === 0) {
    return 'InstanceDefinitions must be a non-empty list';
  }
  const out: InstanceDefinition[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry) || str(entry['InstanceType']) === undefined) {
      return 'every InstanceDefinitions entry must declare an InstanceType string';
    }
    const definition: InstanceDefinition = {
      InstanceType: entry['InstanceType'] as GameServerGroupInstanceType,
    };
    const weight = entry['WeightedCapacity'];
    if (weight !== undefined && weight !== null) {
      if (typeof weight === 'number' && Number.isFinite(weight)) {
        definition.WeightedCapacity = String(weight);
      } else if (typeof weight === 'string' && weight !== '') {
        definition.WeightedCapacity = weight;
      } else {
        return 'InstanceDefinitions[].WeightedCapacity must be a string or a number';
      }
    }
    out.push(definition);
  }
  return out;
}

function readLaunchTemplate(value: unknown): LaunchTemplateSpecification | string {
  if (!isPlainObject(value)) return 'LaunchTemplate must be an object';
  const spec: LaunchTemplateSpecification = {};
  for (const key of ['LaunchTemplateId', 'LaunchTemplateName', 'Version'] as const) {
    const member = value[key];
    if (member === undefined || member === null) continue;
    if (typeof member === 'number' && key === 'Version') {
      spec.Version = String(member);
      continue;
    }
    if (str(member) === undefined) return `LaunchTemplate.${key} must be a non-empty string`;
    spec[key] = member as string;
  }
  return spec;
}

function readAutoScalingPolicy(value: unknown): GameServerGroupAutoScalingPolicy | string {
  if (!isPlainObject(value)) return 'AutoScalingPolicy must be an object';
  const tracking = value['TargetTrackingConfiguration'];
  const target = isPlainObject(tracking) ? cfnNumber(tracking['TargetValue']) : undefined;
  if (target === undefined) {
    return 'AutoScalingPolicy.TargetTrackingConfiguration.TargetValue must be a number';
  }
  const policy: GameServerGroupAutoScalingPolicy = {
    TargetTrackingConfiguration: { TargetValue: target },
  };
  const warmup = value['EstimatedInstanceWarmup'];
  if (warmup !== undefined && warmup !== null) {
    const n = cfnNumber(warmup);
    if (n === undefined) return 'AutoScalingPolicy.EstimatedInstanceWarmup must be a number';
    policy.EstimatedInstanceWarmup = n;
  }
  return policy;
}

function readSubnets(value: unknown): string[] | string {
  if (!Array.isArray(value) || !value.every((s) => str(s) !== undefined)) {
    return 'VpcSubnets must be a list of subnet id strings';
  }
  return value as string[];
}

/**
 * SDK provider because Cloud Control's create handler fails without ever calling
 * CreateGameServerGroup.
 */
export class GameLiftGameServerGroupProvider implements ResourceProvider {
  private client: GameLiftClient | undefined;
  private createClient: GameLiftClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('GameLiftGameServerGroupProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::GameLift::GameServerGroup',
      new Set([
        'GameServerGroupName',
        'RoleArn',
        'InstanceDefinitions',
        'LaunchTemplate',
        'MinSize',
        'MaxSize',
        'AutoScalingPolicy',
        'BalancingStrategy',
        'GameServerProtectionPolicy',
        'VpcSubnets',
        'DeleteOption',
        'Tags',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::GameLift::GameServerGroup',
      new Set([
        'GameServerGroupName',
        'RoleArn',
        'InstanceDefinitions',
        'Tags',
        'DeleteOption',
        ...CREATE_ONLY_ASG_SETTINGS,
      ]),
    ],
  ]);

  groupWait = {
    pollIntervalMs: 5_000,
    timeoutMs: 900_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  getClient(): GameLiftClient {
    if (!this.client) {
      const build = (): GameLiftClient =>
        new GameLiftClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        });
      // Both clients must be built in this one call so they capture the same identity.
      this.client = build();
      this.createClient = withoutServerErrorRetries(build());
    }
    return this.client;
  }

  private getCreateClient(): GameLiftClient {
    this.getClient();
    return this.createClient as GameLiftClient;
  }

  /**
   * AWS error text can quote the caller's identity: throw only its class, log the text masked at
   * debug.
   */
  private wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(failure.detail).message));
    return markRedactedCause(build(mask(failure.summary)));
  }

  private refuse(reason: string, logicalId: string, physicalId?: string): never {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`GameLift game server group ${logicalId}: ${reason}` +
          ` — the group was not ${physicalId === undefined ? 'created' : 'updated'}`,
        RESOURCE_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  private readSize(value: unknown, key: string, fallback: number, logicalId: string): number {
    if (value === undefined || value === null) return fallback;
    const n = cfnNumber(value);
    if (n === undefined) this.refuse(`${key} must be a number`, logicalId);
    return n;
  }

  private createInput(
    properties: Record<string, unknown>,
    logicalId: string
  ): CreateGameServerGroupCommandInput {
    const name = str(properties['GameServerGroupName']);
    if (name === undefined) this.refuse('GameServerGroupName is required', logicalId);
    const roleArn = str(properties['RoleArn']);
    if (roleArn === undefined) this.refuse('RoleArn is required', logicalId);
    const definitions = readInstanceDefinitions(properties['InstanceDefinitions']);
    if (typeof definitions === 'string') this.refuse(definitions, logicalId);
    const minSize = this.readSize(properties['MinSize'], 'MinSize', DEFAULT_MIN_SIZE, logicalId);
    const maxSize = this.readSize(properties['MaxSize'], 'MaxSize', DEFAULT_MAX_SIZE, logicalId);
    if (properties['LaunchTemplate'] === undefined || properties['LaunchTemplate'] === null) {
      this.refuse(
        'LaunchTemplate is required (CloudFormation refuses a group without one)',
        logicalId
      );
    }
    const launchTemplate = readLaunchTemplate(properties['LaunchTemplate']);
    if (typeof launchTemplate === 'string') this.refuse(launchTemplate, logicalId);
    const input: CreateGameServerGroupCommandInput = {
      GameServerGroupName: name,
      RoleArn: roleArn,
      InstanceDefinitions: definitions,
      MinSize: minSize,
      MaxSize: maxSize,
      LaunchTemplate: launchTemplate,
    };
    if (properties['AutoScalingPolicy'] !== undefined && properties['AutoScalingPolicy'] !== null) {
      const policy = readAutoScalingPolicy(properties['AutoScalingPolicy']);
      if (typeof policy === 'string') this.refuse(policy, logicalId);
      input.AutoScalingPolicy = policy;
    }
    if (properties['VpcSubnets'] !== undefined && properties['VpcSubnets'] !== null) {
      const subnets = readSubnets(properties['VpcSubnets']);
      if (typeof subnets === 'string') this.refuse(subnets, logicalId);
      input.VpcSubnets = subnets;
    }
    const balancing = properties['BalancingStrategy'];
    if (balancing !== undefined && balancing !== null) {
      if (str(balancing) === undefined)
        this.refuse('BalancingStrategy must be a string', logicalId);
      input.BalancingStrategy = balancing as BalancingStrategy;
    }
    const protection = properties['GameServerProtectionPolicy'];
    if (protection !== undefined && protection !== null) {
      if (str(protection) === undefined) {
        this.refuse('GameServerProtectionPolicy must be a string', logicalId);
      }
      input.GameServerProtectionPolicy = protection as GameServerProtectionPolicy;
    }
    const deleteOptionRefusal = deleteOptionProblem(properties['DeleteOption']);
    if (deleteOptionRefusal !== undefined) this.refuse(deleteOptionRefusal, logicalId);
    const tags = refuseMalformedDesiredTags(properties['Tags'], RESOURCE_TYPE, logicalId);
    if (tags.length > 0) input.Tags = tags.map((t) => ({ Key: t.Key, Value: t.Value }));
    return input;
  }

  refuseCreate(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): void {
    this.createInput(properties, logicalId);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const input = this.createInput(properties, logicalId);

    this.logger.debug(
      mask(`Creating GameLift game server group ${logicalId}: ${input.GameServerGroupName}`)
    );
    let arn: string | undefined;
    try {
      const response = await this.getCreateClient().send(new CreateGameServerGroupCommand(input));
      arn = response.GameServerGroup?.GameServerGroupArn;
      if (!arn) {
        throw new ProvisioningError(
          safeMsg`CreateGameServerGroup returned no GameServerGroupArn for ${logicalId}`,
          resourceType,
          logicalId
        );
      }
      reportCreatedResource(logicalId, resourceType, arn);
      const createdArn = arn;

      if (process.env['CDKD_NO_WAIT'] === 'true') {
        this.logger.debug(
          mask(`Skipping the ACTIVE wait for game server group ${logicalId} (CDKD_NO_WAIT=true)`)
        );
        deferReadiness(logicalId, resourceType, createdArn, (signal) =>
          this.waitForActive(createdArn, logicalId, this.deadline(), mask, signal)
        );
        return { physicalId: createdArn, attributes: { GameServerGroupArn: createdArn } };
      }
      const group = await this.waitForActive(createdArn, logicalId, this.deadline(), mask);
      return {
        physicalId: createdArn,
        attributes: { ...attributesOf(group), GameServerGroupArn: createdArn },
      };
    } catch (error) {
      if (isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      let thrown =
        error instanceof CdkdError && error instanceof ProvisioningError
          ? error
          : this.wrapMaskedError(
              mask,
              error,
              (text) =>
                new ProvisioningError(
                  `Failed to create GameLift game server group ${logicalId}: ${text}`,
                  resourceType,
                  logicalId,
                  arn,
                  cause
                )
            );
      if (arn !== undefined) {
        thrown = await this.retireFailedCreate(thrown, logicalId, resourceType, arn, mask);
      }
      throw thrown;
    }
  }

  private deadline(): number {
    const timeoutMs = halfTimeoutWaitCapMs(RESOURCE_TYPE, this.groupWait.timeoutMs);
    return Date.now() + timeoutMs;
  }

  /**
   * FORCE_DELETE is safe only because the group was just created and hosts no game server of the
   * user's.
   */
  private async retireFailedCreate(
    thrown: ProvisioningError,
    logicalId: string,
    resourceType: string,
    arn: string,
    mask: MaskerFn
  ): Promise<ProvisioningError> {
    try {
      await continueAfterDeadline(() => this.deleteGroup(arn, 'FORCE_DELETE', mask));
      retractCreatedResource(logicalId, resourceType, arn);
      return thrown;
    } catch (cleanupError) {
      const failure = describeAwsFailure(cleanupError);
      this.logger.debug(
        mask(`Failed to delete game server group ${arn} after its create failed: ${failure.detail}`)
      );
      this.logger.warn(
        mask(
          safeMsg`GameLift game server group ${logicalId} (${arn}) was created but its create failed, and deleting it failed too (${failure.summary}). Delete it before the next deploy: aws gamelift delete-game-server-group --game-server-group-name ${arn} --delete-option FORCE_DELETE`
        )
      );
      return markCreatedBeforeFailure(thrown, logicalId, resourceType, arn);
    }
  }

  private async waitForActive(
    arn: string,
    logicalId: string,
    deadline: number,
    mask: MaskerFn,
    signal?: AbortSignal
  ): Promise<GameServerGroup | undefined> {
    const { pollIntervalMs } = this.groupWait;
    const sleep = (ms: number): Promise<void> => abortableSleep(this.groupWait.sleep, ms, signal);
    const watch = startInterruptWatch(`GameLift game server group ${logicalId} ACTIVE wait`);
    let group: GameServerGroup | undefined;
    let unanswered: unknown;
    try {
      for (;;) {
        try {
          group = (
            await this.getClient().send(
              new DescribeGameServerGroupCommand({ GameServerGroupName: arn })
            )
          ).GameServerGroup;
          unanswered = undefined;
          const status = group?.Status;
          if (status === 'ACTIVE') return group;
          if (status === 'ERROR' || status === 'DELETE_SCHEDULED' || status === 'DELETING') {
            if (group?.StatusReason) {
              this.logger.debug(
                mask(`Game server group ${logicalId} entered ${status}: ${group.StatusReason}`)
              );
            }
            throw markNonRetryable(
              new ProvisioningError(
                safeMsg`GameLift game server group ${logicalId} entered ${status} while activating.` +
                  verbosePointerTail(),
                RESOURCE_TYPE,
                logicalId,
                arn
              )
            );
          }
        } catch (error) {
          if (error instanceof ProvisioningError) throw error;
          if (!isTransientRead(error)) throw error;
          unanswered = error;
          this.logger.debug(
            mask(
              `Game server group ${arn}: status read failed (${describeAwsFailure(error).summary})`
            )
          );
        }
        if (Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`GameLift game server group ${logicalId} was still ${group?.Status ?? 'unreadable'} when its ACTIVE wait ran out${failedReadNote(unanswered)}`,
              RESOURCE_TYPE,
              logicalId,
              arn
            )
          );
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await sleep(pollIntervalMs);
      }
    } finally {
      watch.dispose();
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
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);

    // An unknown DeleteOption would fall back to SAFE_DELETE, removing an Auto Scaling group meant
    // to be kept.
    const deleteOptionRefusal = deleteOptionProblem(properties['DeleteOption']);
    if (deleteOptionRefusal !== undefined) {
      if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
        this.logger.warn(safeMsg`${logicalId} (${resourceType}): ${deleteOptionRefusal}`);
      } else {
        this.refuse(deleteOptionRefusal, logicalId, physicalId);
      }
    }

    const name = properties['GameServerGroupName'];
    const previousName = previousProperties['GameServerGroupName'];
    if (name !== previousName && name !== undefined && previousName !== undefined) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        'GameServerGroupName cannot change on an existing game server group; re-deploy with --replace to create the renamed group and delete the old one'
      );
    }

    const unsettled = (key: string): boolean => context?.unsettledProperties?.has(key) === true;
    // CloudFormation keeps a removed enum's live value, so send nothing for it.
    const changed = (key: string): boolean =>
      properties[key] !== undefined &&
      (unsettled(key) ||
        JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key]));

    const kept = CREATE_ONLY_ASG_SETTINGS.filter(
      (key) => JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])
    );
    if (kept.length > 0) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): ${kept.join(', ')} changed, but GameLift applies it to the group's Auto Scaling group at create only (as CloudFormation does); update the Auto Scaling group directly, or replace the game server group.`
      );
    }

    const desiredTags = refuseMalformedDesiredTags(
      properties['Tags'],
      resourceType,
      logicalId,
      physicalId
    );
    const recordedPlan = planTagDiff(previousProperties['Tags'], desiredTags);
    const plan = unsettled('Tags')
      ? { ...recordedPlan, set: planTagDiff([], desiredTags).set }
      : recordedPlan;
    const warning = tagPlanWarning(plan, resourceType, logicalId);
    if (warning) this.logger.warn(warning);

    try {
      if (UPDATED_IN_PLACE.some(changed)) {
        const roleArn = str(properties['RoleArn']);
        if (roleArn === undefined) this.refuse('RoleArn is required', logicalId, physicalId);
        const definitions = readInstanceDefinitions(properties['InstanceDefinitions']);
        if (typeof definitions === 'string') this.refuse(definitions, logicalId, physicalId);
        for (const key of UPDATED_IN_PLACE) context?.markUnsettled?.(key);
        this.logger.debug(mask(`Updating game server group ${logicalId}: ${physicalId}`));
        const balancing = str(properties['BalancingStrategy']);
        const protection = str(properties['GameServerProtectionPolicy']);
        await this.getClient().send(
          new UpdateGameServerGroupCommand({
            GameServerGroupName: physicalId,
            RoleArn: roleArn,
            InstanceDefinitions: definitions,
            ...(balancing !== undefined && { BalancingStrategy: balancing as BalancingStrategy }),
            ...(protection !== undefined && {
              GameServerProtectionPolicy: protection as GameServerProtectionPolicy,
            }),
          })
        );
      }
      if (plan.remove.length > 0 || plan.set.size > 0) {
        context?.markUnsettled?.('Tags');
        if (plan.remove.length > 0) {
          await this.getClient().send(
            new UntagResourceCommand({ ResourceARN: physicalId, TagKeys: plan.remove })
          );
        }
        if (plan.set.size > 0) {
          await this.getClient().send(
            new TagResourceCommand({
              ResourceARN: physicalId,
              Tags: [...plan.set].map(([Key, Value]) => ({ Key, Value })),
            })
          );
        }
      }
      return { physicalId, wasReplaced: false };
    } catch (error) {
      if (error instanceof CdkdError || isInterruptedWaitError(error)) throw error;
      if (error instanceof NotFoundException) {
        assertRegionMatch(
          await this.getClient().config.region(),
          context?.expectedRegion ?? arnRegionOf(physicalId),
          resourceType,
          logicalId,
          physicalId
        );
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update GameLift game server group ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  private async deleteGroup(
    arn: string,
    option: GameServerGroupDeleteOption | undefined,
    mask: MaskerFn,
    confirm?: () => Promise<{ GameServerGroup?: GameServerGroup | undefined } | undefined>
  ): Promise<void> {
    const status = (): Promise<string | undefined> =>
      statusOrGone(async () => {
        const response = await this.getClient().send(
          new DescribeGameServerGroupCommand({ GameServerGroupName: arn })
        );
        const status = response.GameServerGroup?.Status;
        if (status === 'DELETED') return undefined;
        return { status: status === 'ERROR' ? 'DELETE_FAILED' : status };
      }, ['NotFoundException']);
    await deleteThenWaitGone({
      // The name in the ARN can come from a secret reference.
      what: mask(`GameLift game server group ${arn}`),
      resourceType: RESOURCE_TYPE,
      logger: this.logger,
      remove: async () => {
        const confirmed = (await confirm?.())?.GameServerGroup;
        // Deleting and without the compared ARN: join its wait, as the name is not proven ours.
        if (
          confirmed !== undefined &&
          confirmed.AutoScalingGroupArn === undefined &&
          (confirmed.Status === 'DELETE_SCHEDULED' || confirmed.Status === 'DELETING')
        ) {
          return;
        }
        try {
          await this.getClient().send(
            new DeleteGameServerGroupCommand({
              GameServerGroupName: arn,
              ...(option !== undefined && { DeleteOption: option }),
            })
          );
        } catch (error) {
          // A delete from an interrupted run is refused again while DELETE_SCHEDULED / DELETING:
          // wait for it.
          let current: string | undefined;
          try {
            current = await status();
          } catch {
            throw error;
          }
          if (current === 'DELETE_SCHEDULED' || current === 'DELETING') return;
          throw error;
        }
      },
      status,
    });
  }

  /** Must wait until the group is gone: it holds its name while deleting. */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    this.logger.debug(
      mask(safeMsg`Deleting GameLift game server group ${logicalId}: ${physicalId}`)
    );
    // A client in another region reads a live group as not found, which the wait would take for
    // gone.
    const clientRegion = await this.getClient().config.region();
    for (const expected of new Set([context?.expectedRegion, arnRegionOf(physicalId)])) {
      if (expected === undefined || expected === '') continue;
      assertRegionMatch(clientRegion, expected, resourceType, logicalId, physicalId);
    }
    const declared = properties?.['DeleteOption'];
    const problem = deleteOptionProblem(declared);
    if (problem !== undefined) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): the recorded ${problem}; GameLift's SAFE_DELETE runs instead.`
      );
    }
    const option =
      declared !== undefined && declared !== null && problem === undefined
        ? (declared as GameServerGroupDeleteOption)
        : undefined;
    try {
      await this.deleteGroup(physicalId, option, mask, () =>
        confirmRecordedIdentity({
          label: 'GameLift game server group',
          permission: 'gamelift:DescribeGameServerGroup',
          resourceType,
          logicalId,
          physicalId,
          context,
          read: () =>
            this.getClient().send(
              new DescribeGameServerGroupCommand({ GameServerGroupName: physicalId })
            ),
          // A group already deleting can have lost its Auto Scaling group; the delete joins it.
          identityOf: ({ GameServerGroup: live }) =>
            live?.AutoScalingGroupArn ??
            (live?.Status === 'DELETE_SCHEDULED' || live?.Status === 'DELETING'
              ? (context?.recordedAttributes?.['AutoScalingGroupArn'] as string)
              : undefined),
        })
      );
    } catch (error) {
      if (isInterruptedWaitError(error) || error instanceof RecordedIdentityError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete GameLift game server group ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  getDriftUnknownPaths(_resourceType: string): string[] {
    return [...CREATE_ONLY_ASG_SETTINGS, 'DeleteOption'];
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'GameServerGroupArn') return physicalId;
    const response = await this.getClient().send(
      new DescribeGameServerGroupCommand({ GameServerGroupName: physicalId })
    );
    return attributesOf(response.GameServerGroup)[attributeName];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  async createPendingStatus(physicalId: string): Promise<string | undefined> {
    const { GameServerGroup: group } = await this.getClient().send(
      new DescribeGameServerGroupCommand({ GameServerGroupName: physicalId })
    );
    return group?.Status === 'ACTIVE' ? undefined : (group?.Status ?? 'unknown');
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const group = (
        await this.getClient().send(
          new DescribeGameServerGroupCommand({ GameServerGroupName: physicalId })
        )
      ).GameServerGroup;
      if (!group || group.Status === 'DELETED') return RESOURCE_NOT_FOUND;
      const result: Record<string, unknown> = {};
      if (group.GameServerGroupName !== undefined) {
        result['GameServerGroupName'] = group.GameServerGroupName;
      }
      if (group.RoleArn !== undefined) result['RoleArn'] = group.RoleArn;
      if (group.InstanceDefinitions !== undefined) {
        result['InstanceDefinitions'] = group.InstanceDefinitions.map((d) => ({
          InstanceType: d.InstanceType,
          ...(d.WeightedCapacity !== undefined && { WeightedCapacity: d.WeightedCapacity }),
        }));
      }
      if (group.BalancingStrategy !== undefined) {
        result['BalancingStrategy'] = group.BalancingStrategy;
      }
      if (group.GameServerProtectionPolicy !== undefined) {
        result['GameServerProtectionPolicy'] = group.GameServerProtectionPolicy;
      }
      const tags = await this.getClient().send(
        new ListTagsForResourceCommand({ ResourceARN: group.GameServerGroupArn ?? physicalId })
      );
      result['Tags'] = normalizeAwsTagsToCfn(tags.Tags);
      return result;
    } catch (err) {
      if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }

  private async describeOrUndefined(id: string): Promise<GameServerGroup | undefined> {
    try {
      const group = (
        await this.getClient().send(new DescribeGameServerGroupCommand({ GameServerGroupName: id }))
      ).GameServerGroup;
      const status = group?.Status;
      return status === 'DELETED' || status === 'DELETE_SCHEDULED' || status === 'DELETING'
        ? undefined
        : group;
    } catch (err) {
      if (err instanceof NotFoundException) return undefined;
      throw err;
    }
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'GameServerGroupName');
    if (explicit === undefined) return null;
    const group = await this.describeOrUndefined(explicit);
    if (!group?.GameServerGroupArn) return null;
    return { physicalId: group.GameServerGroupArn, attributes: attributesOf(group) };
  }

  /** DELETED means gone; DELETE_SCHEDULED / DELETING still hold the group and its name. */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== RESOURCE_TYPE) return undefined;
    const rest = /^gameservergroup\/[\w.-]+$/;
    if (!arnInRegion(physicalId, 'gamelift', context.expectedRegion, rest)) return undefined;
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const { GameServerGroup: group } = await client.send(
          new DescribeGameServerGroupCommand({
            GameServerGroupName: physicalId,
          })
        );
        if (group?.GameServerGroupArn !== physicalId) return undefined;
        return group.Status === 'DELETED';
      },
      (error) => errorNamed(error, 'NotFoundException')
    );
  }
}
