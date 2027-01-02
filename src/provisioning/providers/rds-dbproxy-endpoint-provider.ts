import { samePhysicalId } from '../../deployment/replacement-name-holder/name-keys.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { confirmRecordedIdentity } from '../recorded-identity-read.js';
import { RecordedIdentityError } from '../recorded-identity.js';
import {
  RDSClient,
  CreateDBProxyEndpointCommand,
  ModifyDBProxyEndpointCommand,
  DeleteDBProxyEndpointCommand,
  DescribeDBProxyEndpointsCommand,
  ListTagsForResourceCommand,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
  DBProxyEndpointNotFoundFault,
  DBProxyNotFoundFault,
  type DBProxyEndpointTargetRole,
  type EndpointNetworkType,
  type Tag,
} from '@aws-sdk/client-rds';
import { sdkWaitCapMs } from '../resource-timeout-registry.js';
import { getLogger } from '../../utils/logger.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { generatedNameFor } from '../resource-name.js';
import { storedName } from '../stored-name.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
} from '../tag-list.js';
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
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { definedAttributes } from '../attribute-map.js';
import { unchangedBehindSecretReference } from '../secret-reference-immutable.js';
import { namesSameCreateTimeValue } from '../../analyzer/replacement-rules/declared-defaults.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { injectiveKey, injectiveKeyPrefix } from '../../state/record-keys.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import {
  POLL_TIMEOUT_MS,
  pauseBeforeNextPoll,
  waitForDBProxyDeleteGone,
} from './rds-dbproxy/shared.js';
import { endpointSecurityGroupsToSend } from './rds-dbproxy/endpoint-security-groups.js';
import { waitReads } from '../status-read-again.js';

const READBACK_KEYS: readonly string[] = [
  'DBProxyEndpointName',
  'DBProxyName',
  'EndpointNetworkType',
  'Tags',
  'TargetRole',
  'VpcSecurityGroupIds',
  'VpcSubnetIds',
];

export class RDSDBProxyEndpointProvider implements ResourceProvider {
  private rdsClient?: RDSClient;
  private createClient?: RDSClient;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('RDSDBProxyEndpointProvider');
  private readonly attributeCache = new Map<string, unknown>();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::RDS::DBProxyEndpoint',
      new Set([
        'DBProxyEndpointName',
        'DBProxyName',
        'VpcSubnetIds',
        'VpcSecurityGroupIds',
        'TargetRole',
        'EndpointNetworkType',
        'Tags',
      ]),
    ],
  ]);

  private getClient(): RDSClient {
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
  private getCreateClient(): RDSClient {
    this.getClient();
    return this.createClient as RDSClient;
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
  ): {
    tags: ReturnType<typeof refuseMalformedDesiredTags>;
    dbProxyName: string;
    dbProxyEndpointName: string;
    vpcSubnetIds: string[];
  } {
    const tags = refuseMalformedDesiredTags(
      properties['Tags'],
      resourceType,
      logicalId,
      undefined,
      'Tags',
      DBPROXY_TAGS_WHAT,
      DBPROXY_TAG_OPTIONS
    );
    const dbProxyName = properties['DBProxyName'] as string | undefined;
    if (!dbProxyName) {
      throw new ProvisioningError(
        `DBProxyName is required for AWS::RDS::DBProxyEndpoint ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    const dbProxyEndpointName = storedName(
      'AWS::RDS::DBProxyEndpoint',
      (properties['DBProxyEndpointName'] as string | undefined) ||
        generatedNameFor('AWS::RDS::DBProxyEndpoint', logicalId)
    );
    const vpcSubnetIds = properties['VpcSubnetIds'] as string[] | undefined;
    if (!vpcSubnetIds || vpcSubnetIds.length === 0) {
      throw new ProvisioningError(
        `VpcSubnetIds (at least one) is required for AWS::RDS::DBProxyEndpoint ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { tags, dbProxyName, dbProxyEndpointName, vpcSubnetIds };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const { tags, dbProxyName, dbProxyEndpointName, vpcSubnetIds } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );

    const client = this.getClient();
    this.logger.debug(`Creating DBProxyEndpoint ${dbProxyEndpointName} (proxy=${dbProxyName})`);

    try {
      await this.getCreateClient().send(
        new CreateDBProxyEndpointCommand({
          DBProxyName: dbProxyName,
          DBProxyEndpointName: dbProxyEndpointName,
          VpcSubnetIds: vpcSubnetIds,
          VpcSecurityGroupIds: properties['VpcSecurityGroupIds'] as string[] | undefined,
          TargetRole: properties['TargetRole'] as DBProxyEndpointTargetRole | undefined,
          EndpointNetworkType: properties['EndpointNetworkType'] as EndpointNetworkType | undefined,
          Tags: tags.length > 0 ? tags : undefined,
        })
      );
    } catch (error) {
      throw this.wrapCaughtError(error, 'CREATE', resourceType, logicalId, undefined, mask);
    }
    reportCreatedResource(logicalId, resourceType, dbProxyEndpointName);

    let endpoint: string | undefined;
    let arn: string | undefined;
    let isDefault: boolean | undefined;
    let vpcId: string | undefined;
    const deadline = Date.now() + sdkWaitCapMs('AWS::RDS::DBProxyEndpoint', POLL_TIMEOUT_MS);
    let status: string | undefined;
    const reads = waitReads(
      this.logger,
      `DBProxyEndpoint ${dbProxyEndpointName}`,
      'ends-on-interrupt',
      mask
    );
    const watch = startInterruptWatch(
      mask(`DBProxyEndpoint ${dbProxyEndpointName} wait for available`)
    );
    try {
      while (Date.now() < deadline) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        try {
          // Filter by DBProxyEndpointName only: adding DBProxyName returned an empty array during
          // the create poll.
          const describe = await reads.next(() =>
            client.send(
              new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: dbProxyEndpointName })
            )
          );
          const ep = describe?.DBProxyEndpoints?.[0];
          if (describe) status = ep?.Status;
          this.logger.debug(
            `DBProxyEndpoint ${dbProxyEndpointName} poll: status=${status ?? 'not-yet-visible'}`
          );
          if (status === 'available') {
            endpoint = ep?.Endpoint;
            arn = ep?.DBProxyEndpointArn;
            isDefault = ep?.IsDefault;
            vpcId = ep?.VpcId;
            break;
          }
          if (status === 'incompatible-network' || status === 'insufficient-resource-limits') {
            throw new ProvisioningError(
              mask(
                `DBProxyEndpoint ${dbProxyEndpointName} entered terminal failure state: ${status}`
              ),
              resourceType,
              logicalId,
              dbProxyEndpointName
            );
          }
        } catch (error) {
          if (
            error instanceof DBProxyEndpointNotFoundFault ||
            error instanceof DBProxyNotFoundFault
          ) {
            // Not yet visible — keep polling.
          } else if (error instanceof ProvisioningError) {
            throw error;
          } else {
            throw this.wrapCaughtError(
              error,
              'CREATE (poll)',
              resourceType,
              logicalId,
              dbProxyEndpointName,
              mask
            );
          }
        }
        if (!(await pauseBeforeNextPoll(deadline, watch))) break;
      }
      if (!endpoint || !arn) {
        throw new ProvisioningError(
          mask(
            `Timed out waiting for DBProxyEndpoint ${dbProxyEndpointName} to become available (last status: ${status ?? 'unknown'})${reads.note()}`
          ),
          resourceType,
          logicalId,
          dbProxyEndpointName
        );
      }
    } catch (error) {
      markCreatedBeforeFailure(error, logicalId, resourceType, dbProxyEndpointName);
      throw error;
    } finally {
      watch.dispose();
    }

    return {
      physicalId: dbProxyEndpointName,
      attributes: definedAttributes({
        Endpoint: endpoint,
        DBProxyEndpointArn: arn,
        IsDefault: isDefault ?? false,
        VpcId: vpcId,
      }),
    };
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    refuseMalformedDesiredTags(
      properties['Tags'],
      resourceType,
      logicalId,
      physicalId,
      'Tags',
      DBPROXY_TAGS_WHAT,
      DBPROXY_TAG_OPTIONS
    );
    const client = this.getClient();
    // Mask with the recorded name too: after a secret rotation the physical id is the pre-rotation
    // value.
    const { mask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['DBProxyEndpointName'], physicalId]]
    );

    for (const field of [
      'DBProxyName',
      'DBProxyEndpointName',
      'VpcSubnetIds',
      'TargetRole',
      'EndpointNetworkType',
    ]) {
      if (
        JSON.stringify(properties[field]) !== JSON.stringify(previousProperties[field]) &&
        !namesSameCreateTimeValue(
          resourceType,
          field,
          previousProperties[field],
          properties[field]
        ) &&
        !(await unchangedBehindSecretReference({
          resourceType,
          key: field,
          desired: properties[field],
          previous: previousProperties[field],
          physicalName: field === 'DBProxyEndpointName' ? physicalId : undefined,
          maskSecrets: context?.maskSecrets,
        }))
      ) {
        throw new ResourceUpdateNotSupportedError(
          resourceType,
          logicalId,
          `${field} is immutable on AWS::RDS::DBProxyEndpoint — destroy + redeploy to change it`
        );
      }
    }

    const newSG = endpointSecurityGroupsToSend({
      desired: properties['VpcSecurityGroupIds'],
      previous: previousProperties['VpcSecurityGroupIds'],
      replayingState: context?.replayingState === true,
      restoredObservedProperties: context?.restoredObservedProperties,
      logicalId,
      warn: (message) => this.logger.warn(message),
    });
    if (newSG !== undefined) {
      this.logger.debug(`Updating DBProxyEndpoint ${mask(physicalId)} security groups`);
      try {
        await client.send(
          new ModifyDBProxyEndpointCommand({
            DBProxyEndpointName: physicalId,
            VpcSecurityGroupIds: newSG,
          })
        );
      } catch (error) {
        throw this.wrapCaughtError(error, 'UPDATE', resourceType, logicalId, physicalId, mask);
      }
      await this.waitForAvailableAfterModify(physicalId, resourceType, logicalId, mask);
    }

    // Invalidate before applyTagDiff so the ARN it caches survives for the next update().
    this.invalidateAttributeCache(physicalId);

    await this.applyTagDiff(
      physicalId,
      previousProperties['Tags'],
      properties['Tags'],
      resourceType,
      logicalId,
      mask
    );

    return { physicalId, wasReplaced: false };
  }

  private async waitForAvailableAfterModify(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    mask: MaskerFn
  ): Promise<void> {
    const client = this.getClient();
    const deadline = Date.now() + sdkWaitCapMs('AWS::RDS::DBProxyEndpoint', POLL_TIMEOUT_MS);
    let status: string | undefined;
    const reads = waitReads(
      this.logger,
      `DBProxyEndpoint ${physicalId}`,
      'ends-on-interrupt',
      mask
    );
    const watch = startInterruptWatch(mask(`DBProxyEndpoint ${physicalId} wait after modify`));
    try {
      while (Date.now() < deadline) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        try {
          const describe = await reads.next(() =>
            client.send(new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId }))
          );
          const ep = describe?.DBProxyEndpoints?.[0];
          if (describe && !ep) {
            throw new ProvisioningError(
              mask(`DBProxyEndpoint ${physicalId} was not found while waiting for it after modify`),
              resourceType,
              logicalId,
              physicalId
            );
          }
          if (ep) status = ep.Status;
        } catch (error) {
          if (error instanceof ProvisioningError) throw error;
          throw this.wrapCaughtError(
            error,
            'UPDATE (poll)',
            resourceType,
            logicalId,
            physicalId,
            mask
          );
        }
        if (status === 'available') return;
        if (status === 'incompatible-network' || status === 'insufficient-resource-limits') {
          throw new ProvisioningError(
            mask(
              `DBProxyEndpoint ${physicalId} entered terminal failure state after modify: ${status}`
            ),
            resourceType,
            logicalId,
            physicalId
          );
        }
        if (!(await pauseBeforeNextPoll(deadline, watch))) break;
      }
    } finally {
      watch.dispose();
    }
    throw new ProvisioningError(
      mask(
        `Timed out waiting for DBProxyEndpoint ${physicalId} to become available after modify (last status: ${status ?? 'unknown'})${reads.note()}`
      ),
      resourceType,
      logicalId,
      physicalId
    );
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const client = this.getClient();
    const mask = maskerOrIdentity(context?.maskSecrets);

    this.logger.debug(mask(`Deleting DBProxyEndpoint ${physicalId}`));

    try {
      await confirmRecordedIdentity({
        label: 'RDS DB proxy endpoint',
        permission: 'rds:DescribeDBProxyEndpoints',
        resourceType,
        logicalId,
        physicalId,
        context,
        read: () =>
          client.send(new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })),
        identityOf: (live) => live.DBProxyEndpoints?.[0]?.DBProxyEndpointArn,
      });
      throwIfDeadlineExpired();
      await client.send(new DeleteDBProxyEndpointCommand({ DBProxyEndpointName: physicalId }));
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      if (error instanceof DBProxyEndpointNotFoundFault || error instanceof DBProxyNotFoundFault) {
        const clientRegion = await client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          mask(`DBProxyEndpoint ${physicalId} or parent already gone, treating as success`)
        );
        return;
      }
      throw this.wrapDeleteError(error, 'DELETE', resourceType, logicalId, physicalId, mask);
    }

    await waitForDBProxyDeleteGone({
      what: `DBProxyEndpoint ${physicalId}`,
      resourceType,
      logicalId,
      physicalId,
      readStatus: async () => {
        try {
          const out = await client.send(
            new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
          );
          return out.DBProxyEndpoints?.[0]?.Status ?? 'unknown';
        } catch (error) {
          if (
            error instanceof DBProxyEndpointNotFoundFault ||
            error instanceof DBProxyNotFoundFault
          ) {
            return undefined;
          }
          throw error;
        }
      },
      logger: this.logger,
      mask,
    });
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    // injectiveKey: a printable separator could collide and serve one resource's cached attribute
    // for another.
    const cacheKey = injectiveKey(physicalId, attributeName);
    const cached = this.attributeCache.get(cacheKey);
    if (cached !== undefined) return cached;

    if (
      attributeName !== 'Endpoint' &&
      attributeName !== 'DBProxyEndpointArn' &&
      attributeName !== 'IsDefault' &&
      attributeName !== 'VpcId'
    ) {
      this.logger.warn(
        `Unknown attribute ${attributeName} for AWS::RDS::DBProxyEndpoint, returning undefined`
      );
      return undefined;
    }

    try {
      const describe = await this.getClient().send(
        new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
      );
      const ep = describe.DBProxyEndpoints?.[0];
      if (!ep) return undefined;
      const map: Record<string, unknown> = {
        Endpoint: ep.Endpoint,
        DBProxyEndpointArn: ep.DBProxyEndpointArn,
        IsDefault: ep.IsDefault ?? false,
        VpcId: ep.VpcId,
      };
      const value = map[attributeName];
      if (value !== undefined) this.attributeCache.set(cacheKey, value);
      return value;
    } catch (error) {
      if (error instanceof DBProxyEndpointNotFoundFault || error instanceof DBProxyNotFoundFault) {
        return undefined;
      }
      throw error;
    }
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'DBProxyEndpointName');
    if (explicit) {
      return this.buildImportResult(explicit);
    }

    return null;
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  async createPendingStatus(physicalId: string): Promise<string | undefined> {
    const { DBProxyEndpoints: endpoints } = await this.getClient().send(
      new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
    );
    const status = endpoints?.[0]?.Status;
    return status === 'available' ? undefined : (status ?? 'unknown');
  }

  async readCurrentState(physicalId: string): Promise<Record<string, unknown> | ResourceNotFound> {
    const client = this.getClient();
    let ep: unknown;
    try {
      const describe = await client.send(
        new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
      );
      ep = describe.DBProxyEndpoints?.[0];
      if (!ep) return RESOURCE_NOT_FOUND;
    } catch (error) {
      if (error instanceof DBProxyEndpointNotFoundFault || error instanceof DBProxyNotFoundFault) {
        return RESOURCE_NOT_FOUND;
      }
      throw error;
    }
    const e = ep as {
      DBProxyEndpointName?: string;
      DBProxyEndpointArn?: string;
      DBProxyName?: string;
      VpcSubnetIds?: string[];
      VpcSecurityGroupIds?: string[];
      TargetRole?: string;
      EndpointNetworkType?: string;
    };
    const result: Record<string, unknown> = {
      DBProxyEndpointName: e.DBProxyEndpointName,
      DBProxyName: e.DBProxyName,
      VpcSubnetIds: e.VpcSubnetIds ?? [],
      VpcSecurityGroupIds: e.VpcSecurityGroupIds ?? [],
      TargetRole: e.TargetRole ?? 'READ_WRITE',
      ...(e.EndpointNetworkType !== undefined && { EndpointNetworkType: e.EndpointNetworkType }),
    };

    if (e.DBProxyEndpointArn) {
      try {
        const tagResp = await client.send(
          new ListTagsForResourceCommand({ ResourceName: e.DBProxyEndpointArn })
        );
        result['Tags'] = normalizeAwsTagsToCfn(tagResp.TagList ?? []);
      } catch (error) {
        if (
          !(error instanceof DBProxyEndpointNotFoundFault) &&
          !(error instanceof DBProxyNotFoundFault)
        ) {
          throw error;
        }
        this.logger.debug(
          `ListTagsForResource failed for ${physicalId}: ${describeAwsFailure(error).detail}`
        );
        result['Tags'] = [];
      }
    } else {
      result['Tags'] = [];
    }

    return result;
  }

  private async applyTagDiff(
    physicalId: string,
    oldTags: unknown,
    newTags: unknown,
    resourceType: string,
    logicalId: string,
    maskSecrets?: MaskerFn
  ): Promise<void> {
    const plan = planTagDiff(oldTags, newTags, DBPROXY_TAG_OPTIONS);

    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    if (plan.set.size === 0 && plan.remove.length === 0) return;

    const client = this.getClient();
    const arnCacheKey = injectiveKey(physicalId, 'DBProxyEndpointArn');
    let arn = this.attributeCache.get(arnCacheKey) as string | undefined;
    if (!arn) {
      try {
        const describe = await client.send(
          new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
        );
        arn = describe.DBProxyEndpoints?.[0]?.DBProxyEndpointArn;
        if (arn) this.attributeCache.set(arnCacheKey, arn);
      } catch (error) {
        this.logger.debug(
          maskerOrIdentity(maskSecrets)(
            `Skipping tag diff for ${maskerOrIdentity(maskSecrets)(physicalId)} (no ARN): ${describeAwsFailure(error).detail}`
          )
        );
        return;
      }
    }
    if (!arn) return;

    const toRemove = plan.remove;
    const toAdd: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));

    if (toRemove.length > 0) {
      try {
        await client.send(
          new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: toRemove })
        );
      } catch (error) {
        throw this.wrapCaughtError(
          error,
          'UPDATE (remove tags)',
          resourceType,
          logicalId,
          physicalId,
          maskerOrIdentity(maskSecrets)
        );
      }
    }
    if (toAdd.length > 0) {
      try {
        await client.send(new AddTagsToResourceCommand({ ResourceName: arn, Tags: toAdd }));
      } catch (error) {
        throw this.wrapCaughtError(
          error,
          'UPDATE (add tags)',
          resourceType,
          logicalId,
          physicalId,
          maskerOrIdentity(maskSecrets)
        );
      }
    }
  }

  private async buildImportResult(physicalId: string): Promise<ResourceImportResult> {
    try {
      const describe = await this.getClient().send(
        new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
      );
      const ep = describe.DBProxyEndpoints?.[0];
      // Omit unresolved attributes: an empty string counts as a hit and shadows the Fn::GetAtt
      // fallback.
      return {
        physicalId,
        attributes: {
          ...(ep?.Endpoint && { Endpoint: ep.Endpoint }),
          ...(ep?.DBProxyEndpointArn && { DBProxyEndpointArn: ep.DBProxyEndpointArn }),
          ...(ep && { IsDefault: ep.IsDefault ?? false }),
          ...(ep?.VpcId && { VpcId: ep.VpcId }),
        },
      };
    } catch {
      return { physicalId, attributes: {} };
    }
  }

  private invalidateAttributeCache(physicalId: string): void {
    const encodedPrefix = injectiveKeyPrefix(physicalId);
    for (const key of this.attributeCache.keys()) {
      if (key.startsWith(encodedPrefix)) this.attributeCache.delete(key);
    }
  }

  private wrapCaughtError(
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
  private wrapDeleteError(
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
    if (resourceType !== 'AWS::RDS::DBProxyEndpoint') return undefined;
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(physicalId)) return undefined;
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const { DBProxyEndpoints } = await client.send(
          new DescribeDBProxyEndpointsCommand({
            DBProxyEndpointName: physicalId,
          })
        );
        return samePhysicalId(
          'AWS::RDS::DBProxyEndpoint',
          DBProxyEndpoints?.[0]?.DBProxyEndpointName,
          physicalId
        )
          ? false
          : undefined;
      },
      (error) => errorNamed(error, 'DBProxyEndpointNotFoundFault')
    );
  }
}
