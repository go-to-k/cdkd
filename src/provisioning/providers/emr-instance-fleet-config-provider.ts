import { EMRClient, type InstanceFleet, type InstanceFleetConfig } from '@aws-sdk/client-emr';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import type {
  CreateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceProvider,
  ResourceCreateResult,
  ResourceNotFound,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { markRedactedCause, relayedNameCollision } from '../../deployment/retryable-errors.js';
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  LEFT_IN_PLACE_ON_REMOVAL,
  CAPACITIES,
  addInstanceFleetLatch,
  fleetsCreatedByThisProcess,
} from './emr-instance-fleet-config/shared.js';
import {
  create,
  createPreflight,
  toInstanceFleetConfig,
} from './emr-instance-fleet-config/create.js';
import { update } from './emr-instance-fleet-config/update.js';
import { deleteImpl } from './emr-instance-fleet-config/delete.js';
import { importImpl, readCurrentState } from './emr-instance-fleet-config/read-state.js';
import {
  targetCapacities,
  waitForFleetReady,
  findFleetForPoll,
} from './emr-instance-fleet-config/wait.js';
import { type FailedReads } from '../status-read-again.js';

export function resetEMRInstanceFleetCreateRetryStateForTests(): void {
  addInstanceFleetLatch.resetForTests();
  fleetsCreatedByThisProcess.resetForTests();
}

const INSTANCE_FLEET_CONFIG_KEYS: readonly string[] = [
  'InstanceFleetType',
  'InstanceTypeConfigs',
  'LaunchSpecifications',
  'Name',
  'ResizeSpecifications',
  'TargetOnDemandCapacity',
  'TargetSpotCapacity',
];

/**
 * No `isSameResource` on purpose: no call reads a fleet by id alone, and `'different'` would drop
 * a journaled fleet.
 */
export class EMRInstanceFleetConfigProvider implements ResourceProvider {
  private client: EMRClient | undefined;
  private createClient: EMRClient | undefined;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('EMRInstanceFleetConfigProvider');

  readonly pollIntervalMs: number;
  readonly maxWaitMs: number;

  constructor(options?: { pollIntervalMs?: number; maxWaitMs?: number }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  /**
   * AWS state reasons can name role ARNs: keep the text out of the message. `build` runs twice and
   * must thread `cause`.
   */
  wrapStatusReasonError(
    mask: MaskerFn | undefined,
    reason: { code?: string | undefined; message?: string | undefined } | undefined,
    fallback: string,
    build: (text: string, cause: Error | undefined) => ProvisioningError
  ): ProvisioningError {
    const text = describeAwsStatusReason(reason, fallback);
    if (!text.redacted) return build(text.detail, undefined);
    const m = maskerOrIdentity(mask);
    const cause = new Error(text.detail);
    this.logger.debug(m(build(m(text.detail), cause).message));
    return markRedactedCause(build(m(text.summary), cause));
  }

  // AWS error text can name role ARNs and is persisted: keep it out of the message. `build` runs
  // twice and must pass `error` as `cause`.
  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    const m = maskerOrIdentity(mask);
    this.logger.debug(m(build(m(failure.detail)).message));
    return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
  }

  /** AWS error text names the caller's role ARN: only its class at warn, full text masked at debug. */
  cleanupFailureText(head: string, error: unknown, mask: MaskerFn | undefined): string {
    const m = maskerOrIdentity(mask);
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return m(failure.detail);
    this.logger.debug(m(`${head}${m(failure.detail)}`));
    return m(failure.summary);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EMR::InstanceFleetConfig',
      new Set([
        'ClusterId',
        'InstanceFleetType',
        'InstanceTypeConfigs',
        'LaunchSpecifications',
        'Name',
        'ResizeSpecifications',
        'TargetOnDemandCapacity',
        'TargetSpotCapacity',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EMR::InstanceFleetConfig',
      new Set([
        'ClusterId',
        'InstanceFleetType',
        'LaunchSpecifications',
        'Name',
        ...CAPACITIES,
        ...LEFT_IN_PLACE_ON_REMOVAL,
      ]),
    ],
  ]);

  getClient(): EMRClient {
    if (!this.client) {
      this.client = new EMRClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.client;
  }

  getCreateClient(): EMRClient {
    if (!this.createClient) {
      this.createClient = withoutServerErrorRetries(
        new EMRClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.createClient;
  }

  getMinResourceTimeoutMs(): number {
    // One poll past the ceiling, so the internal wait times out before the engine's non-cancelling
    // deadline.
    return this.maxWaitMs + this.pollIntervalMs;
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): string {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  toInstanceFleetConfig(properties: Record<string, unknown>): InstanceFleetConfig {
    return toInstanceFleetConfig.call(this, properties);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    // The CFn schema renamed `Id` to `InstanceFleetId`; older aws-cdk-lib templates still read
    // `Id`.
    if (attributeName === 'Id' || attributeName === 'InstanceFleetId') return physicalId;
    return undefined;
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::EMR::InstanceFleetConfig' ? INSTANCE_FLEET_CONFIG_KEYS : [];
  }

  targetCapacities(properties: Record<string, unknown>): { onDemand: number; spot: number } {
    return targetCapacities.call(this, properties);
  }

  waitForFleetReady(
    clusterId: string,
    fleetId: string,
    logicalId: string,
    resourceType: string,
    target: { onDemand: number; spot: number },
    previous: { onDemand: number; spot: number },
    toleratesStaleFailedState?: boolean,
    mask?: MaskerFn
  ): Promise<void> {
    return waitForFleetReady.call(
      this,
      clusterId,
      fleetId,
      logicalId,
      resourceType,
      target,
      previous,
      toleratesStaleFailedState,
      mask
    );
  }

  findFleetForPoll(
    clusterId: string,
    fleetId: string,
    transientState: FailedReads,
    maxConsecutiveTransient?: number
  ): Promise<InstanceFleet | undefined> {
    return findFleetForPoll.call(this, clusterId, fleetId, transientState, maxConsecutiveTransient);
  }
}
