import { samePhysicalId } from '../../deployment/replacement-name-holder/name-keys.js';
import { DescribeDBProxiesCommand, RDSClient } from '@aws-sdk/client-rds';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteContext } from '../region-check.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { injectiveKeyPrefix } from '../../state/record-keys.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { create, createPreflight } from './rds-dbproxy/create.js';
import {
  update,
  waitForAvailableAfterModify,
  warnOnRetainedRemovals,
  removedRetained,
  applyTagDiff,
} from './rds-dbproxy/update.js';
import { deleteImpl } from './rds-dbproxy/delete.js';
import {
  getAttribute,
  importImpl,
  readCurrentState,
  buildImportResult,
} from './rds-dbproxy/read-state.js';

export class RDSDBProxyProvider implements ResourceProvider {
  private rdsClient?: RDSClient;
  private createClient?: RDSClient;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('RDSDBProxyProvider');
  readonly attributeCache = new Map<string, unknown>();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::RDS::DBProxy',
      new Set([
        'DBProxyName',
        'EngineFamily',
        'Auth',
        'RoleArn',
        'VpcSubnetIds',
        'VpcSecurityGroupIds',
        'RequireTLS',
        'IdleClientTimeout',
        'DebugLogging',
        'DefaultAuthScheme',
        'EndpointNetworkType',
        'TargetConnectionNetworkType',
        'Tags',
      ]),
    ],
  ]);

  getClient(): RDSClient {
    if (!this.rdsClient) {
      // Both clients must be built in this one call so they capture the same identity.
      this.rdsClient = new RDSClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new RDSClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.rdsClient;
  }

  /**
   * No idempotency token: an SDK replay of a 5xx can collide with its own create, so 5xx goes to
   * the engine's retry instead.
   */
  getCreateClient(): RDSClient {
    this.getClient();
    return this.createClient as RDSClient;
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
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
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

  waitForAvailableAfterModify(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    mask: (s: string) => string
  ): Promise<void> {
    return waitForAvailableAfterModify.call(this, physicalId, resourceType, logicalId, mask);
  }

  warnOnRetainedRemovals(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): void {
    return warnOnRetainedRemovals.call(
      this,
      logicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  removedRetained(
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): string[] {
    return removedRetained.call(this, properties, previousProperties, context);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return D_B_PROXY_READBACK_KEYS;
  }
  async createPendingStatus(physicalId: string): Promise<string | undefined> {
    const { DBProxies: proxies } = await this.getClient().send(
      new DescribeDBProxiesCommand({ DBProxyName: physicalId })
    );
    const status = proxies?.[0]?.Status;
    return status === 'available' ? undefined : (status ?? 'unknown');
  }

  readCurrentState(physicalId: string): Promise<Record<string, unknown> | ResourceNotFound> {
    return readCurrentState.call(this, physicalId);
  }

  applyTagDiff(
    physicalId: string,
    oldTags: unknown,
    newTags: unknown,
    resourceType: string,
    logicalId: string,
    maskSecrets?: MaskerFn
  ): Promise<void> {
    return applyTagDiff.call(
      this,
      physicalId,
      oldTags,
      newTags,
      resourceType,
      logicalId,
      maskSecrets
    );
  }

  buildImportResult(physicalId: string): Promise<ResourceImportResult> {
    return buildImportResult.call(this, physicalId);
  }

  invalidateAttributeCache(physicalId: string): void {
    // injectiveKeyPrefix: the prefix must be derived from the key encoder, never re-spelled.
    const encodedPrefix = injectiveKeyPrefix(physicalId);
    for (const key of this.attributeCache.keys()) {
      if (key.startsWith(encodedPrefix)) this.attributeCache.delete(key);
    }
  }

  wrapCaughtError(
    error: unknown,
    op: string,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    mask: MaskerFn = maskerOrIdentity(undefined)
  ): ProvisioningError {
    const cause = error instanceof Error ? error : undefined;
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `${op} failed for ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  /**
   * Delete classifiers read `NotFound` in a message as already deleted: another object's not-found
   * must be marked markNotGone.
   */
  wrapDeleteError(
    error: unknown,
    op: string,
    resourceType: string,
    logicalId: string,
    physicalId: string,
    mask: MaskerFn
  ): ProvisioningError {
    const thrown = this.wrapCaughtError(error, op, resourceType, logicalId, physicalId, mask);
    return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::RDS::DBProxy') return undefined;
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(physicalId)) return undefined;
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const { DBProxies } = await client.send(
          new DescribeDBProxiesCommand({ DBProxyName: physicalId })
        );
        return samePhysicalId('AWS::RDS::DBProxy', DBProxies?.[0]?.DBProxyName, physicalId)
          ? false
          : undefined;
      },
      (error) => errorNamed(error, 'DBProxyNotFoundFault')
    );
  }
}

const D_B_PROXY_READBACK_KEYS = [
  'Auth',
  'DBProxyName',
  'DebugLogging',
  'DefaultAuthScheme',
  'EndpointNetworkType',
  'EngineFamily',
  'IdleClientTimeout',
  'RequireTLS',
  'RoleArn',
  'Tags',
  'TargetConnectionNetworkType',
  'VpcSecurityGroupIds',
  'VpcSubnetIds',
] as const;
