import { maskerOrIdentity } from '../masked-retry-logger.js';
import {
  RDSClient,
  DeregisterDBProxyTargetsCommand,
  DescribeDBProxyTargetGroupsCommand,
  DescribeDBProxyTargetsCommand,
  DBProxyNotFoundFault,
  DBProxyTargetGroupNotFoundFault,
} from '@aws-sdk/client-rds';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import type {
  CreateContext,
  ResourceNotFound,
  UpdateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { isAuxiliaryFailure, markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { retractCreatedResource } from '../created-resource-sink.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type { TargetListKind } from './rds-dbproxy-targetgroup/shared.js';
import { create, createPreflight } from './rds-dbproxy-targetgroup/create.js';
import { update } from './rds-dbproxy-targetgroup/update.js';
import { deleteImpl } from './rds-dbproxy-targetgroup/delete.js';
import { readCurrentState, importImpl } from './rds-dbproxy-targetgroup/read-state.js';

export {
  MALFORMED_TARGETS_SKIP_REASON,
  NON_DEFAULT_GROUP_SKIP_REASON,
} from './rds-dbproxy-targetgroup/shared.js';

export class RDSDBProxyTargetGroupProvider implements ResourceProvider {
  rdsClient?: RDSClient;
  createClient?: RDSClient;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('RDSDBProxyTargetGroupProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::RDS::DBProxyTargetGroup',
      new Set([
        'DBProxyName',
        'TargetGroupName',
        'DBClusterIdentifiers',
        'DBInstanceIdentifiers',
        'ConnectionPoolConfigurationInfo',
        'Tags',
      ]),
    ],
  ]);

  getClient(): RDSClient {
    if (!this.rdsClient) {
      const build = (): RDSClient =>
        new RDSClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        });
      // Both clients must be built in this one call so they capture the same identity.
      this.rdsClient = build();
      this.createClient = withoutServerErrorRetries(build());
    }
    return this.rdsClient;
  }

  /** For `RegisterDBProxyTargets`, which refuses a target its own earlier send registered. */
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

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- attribute resolution does not need AWS calls
  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    switch (attributeName) {
      case 'TargetGroupArn':
        return physicalId;
      case 'TargetGroupName':
        return 'default';
      default:
        this.logger.warn(
          `Unknown attribute ${attributeName} for AWS::RDS::DBProxyTargetGroup, returning undefined`
        );
        return undefined;
    }
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  getDriftReadbackKeys(): string[] {
    return [
      'ConnectionPoolConfigurationInfo',
      'DBClusterIdentifiers',
      'DBInstanceIdentifiers',
      'Tags',
    ];
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType, properties);
  }

  async retireRegistrationAfterFailedCreate(
    original: ProvisioningError,
    dbProxyName: string,
    targetGroupName: string,
    dbClusterIdentifiers: string[] | undefined,
    dbInstanceIdentifiers: string[] | undefined,
    maskSecrets: ((text: string) => string) | undefined,
    leftBehind?: {
      logicalId: string;
      resourceType: string;
      physicalId: string;
    }
  ): Promise<ProvisioningError> {
    const clusters = dbClusterIdentifiers?.length ? dbClusterIdentifiers : undefined;
    const instances = dbInstanceIdentifiers?.length ? dbInstanceIdentifiers : undefined;
    if (!clusters && !instances) return original;
    try {
      await this.getClient().send(
        new DeregisterDBProxyTargetsCommand({
          DBProxyName: dbProxyName,
          TargetGroupName: targetGroupName,
          DBClusterIdentifiers: clusters,
          DBInstanceIdentifiers: instances,
        })
      );
      if (leftBehind) {
        retractCreatedResource(
          leftBehind.logicalId,
          leftBehind.resourceType,
          leftBehind.physicalId
        );
      }
      return original;
    } catch (cleanupError) {
      const aws = pasteableAwsCommand(maskSecrets);
      let targets = aws``;
      if (clusters) {
        targets = aws`${targets} --db-cluster-identifiers`;
        for (const id of clusters) targets = aws`${targets} ${id}`;
      }
      if (instances) {
        targets = aws`${targets} --db-instance-identifiers`;
        for (const id of instances) targets = aws`${targets} ${id}`;
      }
      const cleanupFailure = describeAwsFailure(cleanupError);
      if (cleanupFailure.redacted) {
        this.logger.debug(
          maskerOrIdentity(maskSecrets)(
            `Deregistering the targets a failed create registered failed: ${cleanupFailure.detail}`
          )
        );
      }
      original.message +=
        ` The targets this create registered are still registered and could not be ` +
        `deregistered (${maskerOrIdentity(maskSecrets)(cleanupFailure.summary).replace(/\.$/, '')}). Manual cleanup: ` +
        aws`aws rds deregister-db-proxy-targets --db-proxy-name ${dbProxyName} --target-group-name ${targetGroupName}${targets}`.render();
      if (leftBehind) {
        markCreatedBeforeFailure(
          original,
          leftBehind.logicalId,
          leftBehind.resourceType,
          leftBehind.physicalId
        );
      }
      return original;
    }
  }

  /**
   * Without targetGroupName (recorded name is not `default`), a group NotFound proves nothing:
   * only a missing proxy counts. Otherwise either one missing counts.
   */
  async proxyConfirmedGone(
    dbProxyName: string,
    targetGroupName: string | undefined,
    resourceType: string,
    logicalId: string,
    physicalId: string,
    context: DeleteContext | undefined
  ): Promise<boolean> {
    try {
      await this.getClient().send(
        new DescribeDBProxyTargetGroupsCommand({
          DBProxyName: dbProxyName,
          ...(targetGroupName !== undefined ? { TargetGroupName: targetGroupName } : {}),
        })
      );
      return false;
    } catch (error) {
      if (
        error instanceof DBProxyNotFoundFault ||
        (targetGroupName !== undefined && error instanceof DBProxyTargetGroupNotFoundFault)
      ) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        const mask = maskerOrIdentity(context?.maskSecrets);
        this.logger.debug(
          mask(
            `${mask(dbProxyName)}/${targetGroupName === undefined ? '*' : mask(targetGroupName)} is already gone; the record needs no deregistration`
          )
        );
        return true;
      }
      this.logger.debug(
        safeMsg`Could not confirm whether the proxy of DB proxy target group ${logicalId} still exists (${error instanceof Error ? error.name : 'unknown error'}); keeping the skip`
      );
      return false;
    }
  }

  async readLiveTargets(
    dbProxyName: string,
    targetGroupName: string
  ): Promise<Record<TargetListKind, string[]>> {
    const live: Record<TargetListKind, string[]> = {
      DBClusterIdentifiers: [],
      DBInstanceIdentifiers: [],
    };
    let marker: string | undefined;
    do {
      const targetsResp = await this.getClient().send(
        new DescribeDBProxyTargetsCommand({
          DBProxyName: dbProxyName,
          TargetGroupName: targetGroupName,
          ...(marker ? { Marker: marker } : {}),
        })
      );
      for (const target of targetsResp.Targets ?? []) {
        const id = target.RdsResourceId;
        if (!id) continue;
        if (target.Type === 'TRACKED_CLUSTER') {
          live.DBClusterIdentifiers.push(id);
        } else if (target.Type === 'RDS_INSTANCE' && !target.TrackedClusterId) {
          // A cluster member is its own RDS_INSTANCE target with TrackedClusterId; it is not a
          // DBInstanceIdentifiers entry.
          live.DBInstanceIdentifiers.push(id);
        }
      }
      marker = targetsResp.Marker;
    } while (marker);
    return live;
  }

  wrapError(
    error: unknown,
    op: string,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    mask: (text: string) => string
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
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }
}
