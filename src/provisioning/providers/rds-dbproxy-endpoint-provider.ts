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

const READBACK_KEYS: readonly string[] = [
  'DBProxyEndpointName',
  'DBProxyName',
  'EndpointNetworkType',
  'Tags',
  'TargetRole',
  'VpcSecurityGroupIds',
  'VpcSubnetIds',
];

/**
 * AWS RDS DBProxyEndpoint Provider
 *
 * Implements resource provisioning for `AWS::RDS::DBProxyEndpoint` — the
 * additional read/write or read-only endpoint that can be attached to a
 * parent DBProxy.
 *
 * **Why a dedicated SDK provider** (per `feedback_dedicated_provider_over_special_case.md`):
 * completes the RDS DBProxy family started in PR #387 (`DBProxyTargetGroup`)
 * and PR #394 (`DBProxy`). Keeps the whole family on one codebase so create /
 * update / delete handling stays consistent across the parent + endpoints +
 * target-group children.
 *
 * **Lifecycle**:
 * - `create`: validates required fields (`DBProxyName` / `VpcSubnetIds`),
 *   issues `CreateDBProxyEndpointCommand`, then polls `DescribeDBProxyEndpoints`
 *   until `Status === 'available'`. Returns `physicalId = DBProxyEndpointName`
 *   plus `Endpoint` / `DBProxyEndpointArn` / `IsDefault` / `VpcId` in
 *   `attributes`.
 * - `update`: `ModifyDBProxyEndpointCommand` for the one mutable field
 *   (`VpcSecurityGroupIds` → SDK input `VpcSecurityGroupIds`), then polls
 *   until `Status === 'available'` again, as create does. A removed
 *   `VpcSecurityGroupIds` keeps the live groups, as CloudFormation does
 *   (go-to-k/cdkd#7506, `rds-dbproxy/endpoint-security-groups.ts`). A
 *   `DBProxyEndpointName` change is refused as immutable. Tags diff via separate
 *   `AddTagsToResource` / `RemoveTagsFromResource` calls. DBProxyName /
 *   VpcSubnetIds / TargetRole / EndpointNetworkType are immutable on AWS
 *   (`EndpointNetworkType` is create-only in the CFn schema and
 *   `ModifyDBProxyEndpoint` has no such member; go-to-k/cdkd#2762).
 * - `delete`: `DeleteDBProxyEndpointCommand`, then polls until
 *   `DBProxyEndpointNotFoundFault`. Idempotent on NotFound (region-match
 *   gated). `DBProxyNotFoundFault` also idempotent — if the parent DBProxy
 *   is already gone via CASCADE, the endpoint is too.
 * - `getAttribute`: `Endpoint` / `DBProxyEndpointArn` / `IsDefault` / `VpcId`
 *   via `DescribeDBProxyEndpoints`, cached per `(physicalId, attribute)`.
 * - `import`: explicit `--resource <id>=<DBProxyEndpointName>` or the
 *   template's `DBProxyEndpointName` property (issue #1134 removed the
 *   unreachable `aws:cdk:path` tag walk).
 *
 * **physicalId** = DBProxyEndpointName (matches CFn `primaryIdentifier`).
 */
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
      // Built together with the create client, so both capture the identity
      // active at this ONE call (issue #4639).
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
   * The client `CreateDBProxyEndpoint` goes through: SDK retries on, except a 5xx
   * (`withoutServerErrorRetries`, issue #4639). Separate so every other call
   * keeps the full SDK retry.
   *
   * `CreateDBProxyEndpoint` carries no idempotency token and the proxy endpoint name is unique per
   * account and region, so the SDK's own replay of a 5xx whose request had
   * succeeded collides with what the first send made, and that "already
   * exists" surfaced from the engine's FIRST attempt as a name somebody else
   * holds. Refused here, the 5xx reaches the deploy engine's retry, which
   * marks the create as possibly replayed (`withRetry`, #3978). Nothing is
   * adopted on that collision: a name is not attribution
   * (`docs/provider-rules.md`, "Adopt only on EXACT attribution").
   */
  private getCreateClient(): RDSClient {
    this.getClient();
    return this.createClient as RDSClient;
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /**
   * `create()`'s pre-flight: every check it makes on the bag before any AWS
   * call, and the reads the create then uses. It makes no call, so a
   * destroy-then-create replacement runs it BEFORE deleting the old endpoint
   * (`refuseCreate`, go-to-k/cdkd#7627).
   */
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
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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
    const dbProxyEndpointName =
      (properties['DBProxyEndpointName'] as string | undefined) ??
      generatedNameFor('AWS::RDS::DBProxyEndpoint', logicalId);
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
    // go-to-k/cdkd#5511: reported before the available poll.
    reportCreatedResource(logicalId, resourceType, dbProxyEndpointName);

    let endpoint: string | undefined;
    let arn: string | undefined;
    let isDefault: boolean | undefined;
    let vpcId: string | undefined;
    // go-to-k/cdkd#8731: an explicit larger --resource-timeout raises it.
    const deadline = Date.now() + sdkWaitCapMs('AWS::RDS::DBProxyEndpoint', POLL_TIMEOUT_MS);
    let status: string | undefined;
    // go-to-k/cdkd#6517: Ctrl-C ends the wait, and so does what the resource
    // deadline leaves, so the timeout below is what fails the resource.
    const watch = startInterruptWatch(
      mask(`DBProxyEndpoint ${dbProxyEndpointName} wait for available`)
    );
    try {
      while (Date.now() < deadline) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        try {
          // NOTE: filter by DBProxyEndpointName only — passing both
          // `DBProxyName` AND `DBProxyEndpointName` returned an empty array
          // during the create poll on real AWS (eventual-consistency-window
          // bug observed 2026-05-16 rds-aurora integ). The endpoint name is
          // already a unique identifier per region.
          const describe = await client.send(
            new DescribeDBProxyEndpointsCommand({
              DBProxyEndpointName: dbProxyEndpointName,
            })
          );
          const ep = describe.DBProxyEndpoints?.[0];
          status = ep?.Status;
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
            `Timed out waiting for DBProxyEndpoint ${dbProxyEndpointName} to become available (last status: ${status ?? 'unknown'})`
          ),
          resourceType,
          logicalId,
          dbProxyEndpointName
        );
      }
    } catch (error) {
      // go-to-k/cdkd#4583: CreateDBProxyEndpoint returned, so the endpoint
      // exists under `dbProxyEndpointName` (the id delete() takes); name it
      // for --revert-failed.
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
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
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
    // The physical id IS the endpoint name, which can be secret-derived. Paired
    // with the RECORDED name (go-to-k/cdkd#4339): after a secret rotation the
    // physical id is the PRE-rotation value, which this deploy's masker never
    // resolved, and a previous side still spelling `{{resolve:` makes it a
    // needle. The guard below keeps the deploy's own masker; every message of
    // this update reads this one.
    const { mask } = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[previousProperties['DBProxyEndpointName'], physicalId]]
    );

    // Defensive: reject diffs in immutable fields. Replacement-rules.ts
    // SHOULD have routed those to a CREATE+DELETE replacement upstream, but
    // we double-check here so a missing rule entry doesn't silently corrupt
    // state (the PR #387 round 1 blocker class). A secret-derived value is
    // recorded as its `{{resolve:...}}` reference and handed here resolved,
    // which is no change; the physical id IS the endpoint name
    // (go-to-k/cdkd#4275).
    for (const field of [
      'DBProxyName',
      'DBProxyEndpointName',
      'VpcSubnetIds',
      'TargetRole',
      'EndpointNetworkType',
    ]) {
      if (
        JSON.stringify(properties[field]) !== JSON.stringify(previousProperties[field]) &&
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

    // AWS only allows VpcSecurityGroupIds + NewDBProxyEndpointName on
    // ModifyDBProxyEndpoint. TargetRole / VpcSubnetIds / DBProxyName /
    // EndpointNetworkType are immutable (rejected above). A removed list sends
    // nothing, as CloudFormation keeps the live groups; only a rollback revert
    // puts back the restored record's observed list (go-to-k/cdkd#7506).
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
      // ModifyDBProxyEndpoint returns while the endpoint is `modifying`. Wait
      // for `available`, as create() does and as Cloud Control's update
      // handler does (go-to-k/cdkd#6490): the next modify, or a delete, is
      // refused while it is still `modifying`.
      await this.waitForAvailableAfterModify(physicalId, resourceType, logicalId, mask);
    }

    // Invalidate attribute cache BEFORE applyTagDiff so the ARN warm-up
    // applyTagDiff performs survives across the update() call boundary
    // (PR #400 review M1: previously evicting after applyTagDiff wasted
    // the warm-up the next update() pays a Describe to re-create).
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

  /**
   * Polls `DescribeDBProxyEndpoints` until the endpoint reports `available`
   * after a `ModifyDBProxyEndpoint`, bounded by the same cap as create() and
   * by what the resource deadline leaves (go-to-k/cdkd#6517). A missing
   * endpoint, a terminal failure state or the cap is a `ProvisioningError`;
   * Ctrl-C ends it with the interrupt watch's error. The DBProxy provider's
   * update waits the same way.
   */
  private async waitForAvailableAfterModify(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    mask: MaskerFn
  ): Promise<void> {
    const client = this.getClient();
    // go-to-k/cdkd#8731: an explicit larger --resource-timeout raises it.
    const deadline = Date.now() + sdkWaitCapMs('AWS::RDS::DBProxyEndpoint', POLL_TIMEOUT_MS);
    let status: string | undefined;
    const watch = startInterruptWatch(mask(`DBProxyEndpoint ${physicalId} wait after modify`));
    try {
      while (Date.now() < deadline) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        try {
          const describe = await client.send(
            new DescribeDBProxyEndpointsCommand({ DBProxyEndpointName: physicalId })
          );
          const ep = describe.DBProxyEndpoints?.[0];
          // No endpoint is the answer DBProxyEndpointNotFoundFault gives: fail
          // now instead of waiting out the deadline.
          if (!ep) {
            throw new ProvisioningError(
              mask(`DBProxyEndpoint ${physicalId} was not found while waiting for it after modify`),
              resourceType,
              logicalId,
              physicalId
            );
          }
          status = ep.Status;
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
        `Timed out waiting for DBProxyEndpoint ${physicalId} to become available after modify (last status: ${status ?? 'unknown'})`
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
      await client.send(new DeleteDBProxyEndpointCommand({ DBProxyEndpointName: physicalId }));
    } catch (error) {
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

    // go-to-k/cdkd#6522: the shared post-delete wait, bounded by the resource
    // deadline. Outside the try: its only throw is its own marked error.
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
          // An answer with no status keeps the wait going (`unknown`).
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
    // ENCODED, not separated (go-to-k/cdkd#3496). A PRINTABLE separator here,
    // and both halves are unchecked: `physicalId` comes from a state record
    // that `parseStateBody` casts, and `attributeName` is template text. The
    // cache is read BEFORE the attribute switch below, so a hit answers
    // whatever was asked -- one AWS::RDS::DBProxyEndpoint's attribute served for
    // another's `Fn::GetAtt`.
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

    // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so
    // that tag never exists on a real resource and the walk could not match
    // (issue #1134). Auto-mode import resolves ids from CloudFormation's
    // `DescribeStackResources` or the template's physical-name property; a
    // DB proxy endpoint reaching here needs an explicit `--resource` override.
    return null;
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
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
      // A gone parent proxy takes its endpoints with it.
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
      // Omitted when AWS reports none: the drift comparator ignores a key
      // state does not hold, and an endpoint created without the property
      // records none (go-to-k/cdkd#2762).
      ...(e.EndpointNetworkType !== undefined && { EndpointNetworkType: e.EndpointNetworkType }),
    };

    if (e.DBProxyEndpointArn) {
      try {
        const tagResp = await client.send(
          new ListTagsForResourceCommand({ ResourceName: e.DBProxyEndpointArn })
        );
        result['Tags'] = normalizeAwsTagsToCfn(tagResp.TagList ?? []);
      } catch (error) {
        // go-to-k/cdkd#6759: only an endpoint (or its proxy) gone between the
        // calls keeps the `[]`; any other failure throws, so `cdkd drift`
        // reports the endpoint not compared rather than "has no tags".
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
    // The physical id is a name that can be secret-derived (go-to-k/cdkd#4275).
    maskSecrets?: MaskerFn
  ): Promise<void> {
    // Both sides are read through `planTagDiff` (go-to-k/cdkd#3994): an
    // unreadable record untags nothing.
    const plan = planTagDiff(oldTags, newTags, DBPROXY_TAG_OPTIONS);

    // Reviewer minor fix: skip the ARN-resolution Describe entirely when
    // there is no tag diff to apply.
    // Warned before the short-circuit, so a hidden recorded key is reported
    // without the ARN Describe, and a missing ARN cannot swallow the warning.
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    if (plan.set.size === 0 && plan.remove.length === 0) return;

    const client = this.getClient();
    // The SAME key `getAttribute` builds for this attribute, so the two share
    // ONE cache entry. Spelling it a second way here is what go-to-k/cdkd#3496's
    // first cut did: the key moved and this reader did not, leaving two copies
    // of one ARN in one Map and an extra Describe per update.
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
      // Only include keys the read-back actually resolved. Persisting `''`
      // is worse than omitting: the intrinsic resolver treats any
      // non-undefined flat attribute as a hit, so an empty string shadows
      // constructAttribute's fallback and Fn::GetAtt resolves to ''.
      // `IsDefault` is a genuine boolean, so `false` is a real value and is
      // kept whenever the endpoint was found at all.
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
      // Describe failed — we know nothing about the attributes. Return an
      // empty map rather than a set of empty-string placeholders.
      return { physicalId, attributes: {} };
    }
  }

  private invalidateAttributeCache(physicalId: string): void {
    // The prefix of the ENCODED key, not of the old separated one. This scan is
    // the reader go-to-k/cdkd#3496's first cut broke: the keys became
    // `["proxy-1","Endpoint"]` while this still tested `proxy-1:`, so it matched
    // NOTHING and every post-update `Fn::GetAtt` read the pre-update value. It
    // was silent — no test covered it and every gate stayed green.
    //
    // DERIVED from the encoder, never re-spelled here — re-spelling is exactly
    // what broke this scan. {@link injectiveKeyPrefix} carries why it is exact.
    const encodedPrefix = injectiveKeyPrefix(physicalId);
    for (const key of this.attributeCache.keys()) {
      if (key.startsWith(encodedPrefix)) this.attributeCache.delete(key);
    }
  }

  /**
   * The failure wrap this provider's create, update, delete and tag catches
   * throw.
   *
   * An AWS-authored failure reaches the message as its CLASS plus the
   * `--verbose` pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an RDS `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}); this provider marks
   * no post-create call auxiliary, so nothing gates it. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, go-to-k/cdkd#4339); a non-`Error` throw is withheld
   * like an AWS one, unstamped (it has no chain). A delete catch tests
   * not-found by type before it wraps.
   */
  private wrapCaughtError(
    error: unknown,
    op: string,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    // AWS can quote a secret-derived name, the pre-rotation one included
    // (go-to-k/cdkd#4339). Absent means unmasked.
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
   * {@link wrapCaughtError} for a delete catch. The wrap names an AWS failure
   * by its CLASS, and the delete classifiers read `NotFound` in a message as
   * "already deleted": a class naming ANOTHER object's not-found (the typed
   * not-found of this resource returned before the wrap) is marked
   * `markNotGone`, so the record is kept (go-to-k/cdkd#2319).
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

  /**
   * go-to-k/cdkd#7977: whether no proxy endpoint has the name `physicalId`
   * (`DescribeDBProxyEndpoints` DBProxyEndpointNotFoundFault; the id names no proxy).
   */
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
        return DBProxyEndpoints?.[0]?.DBProxyEndpointName === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'DBProxyEndpointNotFoundFault')
    );
  }
}
