import { randomBytes } from 'node:crypto';
import {
  EC2Client,
  EnableVgwRoutePropagationCommand,
  DisableVgwRoutePropagationCommand,
  DescribeRouteTablesCommand,
  DescribeVpnGatewaysCommand,
} from '@aws-sdk/client-ec2';
import { getLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { unknownParentError } from '../import-helpers.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import {
  wrapMaskedAwsError,
  markRedactedCause,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { markDeleteStarted } from '../delete-started.js';
import { holderShown, memberHeldElsewhere, membersHeldBySurvivors } from '../surviving-holders.js';
import { inMemberTurn } from '../member-turn.js';
import {
  recordNamesAnother,
  SKIPPED_OTHER_COPY_REMEDY,
  stateOrphanRecordRemedy,
} from '../state-orphan-remedy.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { safeMsg } from '../../utils/display-safe.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import type {
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceDeleteResult,
} from '../../types/resource.js';
import {
  deadlineSleep,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../deployment/resource-deadline.js';

const TYPE = 'AWS::EC2::VPNGatewayRoutePropagation';

const GATEWAY_NOT_ATTACHED = 'Gateway.NotAttached';

export const VGW_NOT_ATTACHED_WAIT_MS = 10 * 60 * 1000;

export function readRouteTableIds(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || id === '') return undefined;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export class EC2VPNGatewayRoutePropagationProvider implements ResourceProvider {
  private logger = getLogger().child('EC2VPNGatewayRoutePropagationProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::EC2::VPNGatewayRoutePropagation', new Set(['RouteTableIds', 'VpnGatewayId'])],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    ['AWS::EC2::VPNGatewayRoutePropagation', new Set(['RouteTableIds', 'VpnGatewayId'])],
  ]);

  private get ec2Client(): EC2Client {
    return getAwsClients().ec2;
  }

  protected sleep(ms: number): Promise<void> {
    return deadlineSleep(ms);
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

  private wrapCaughtError(
    mask: MaskerFn | undefined,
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

  private desired(
    properties: Record<string, unknown>,
    logicalId: string,
    physicalId?: string
  ): { gatewayId: string; routeTableIds: string[] } {
    const gatewayId = properties['VpnGatewayId'];
    if (typeof gatewayId !== 'string' || gatewayId === '') {
      throw new ProvisioningError(
        `VpnGatewayId is required for VPNGatewayRoutePropagation ${logicalId}`,
        TYPE,
        logicalId,
        physicalId
      );
    }
    const routeTableIds = readRouteTableIds(properties['RouteTableIds']);
    if (routeTableIds === undefined) {
      throw new ProvisioningError(
        `RouteTableIds of VPNGatewayRoutePropagation ${logicalId} is not a list of route table ` +
          `ids — no route propagation was enabled or disabled`,
        TYPE,
        logicalId,
        physicalId
      );
    }
    return { gatewayId, routeTableIds };
  }

  /**
   * Wait only while an attachment can still arrive: one is attaching, or none is listed yet. If
   * all are detached or detaching, fail at once.
   */
  private async enable(gatewayId: string, routeTableId: string, logicalId: string): Promise<void> {
    const started = Date.now();
    let delay = 2000;
    let watch: ReturnType<typeof startInterruptWatch> | undefined;
    try {
      for (;;) {
        throwIfDeadlineExpired();
        if (watch?.isInterrupted()) throw watch.onInterrupted();
        try {
          await inMemberTurn(
            TYPE,
            propagationKey(gatewayId, routeTableId),
            () =>
              this.ec2Client.send(
                new EnableVgwRoutePropagationCommand({
                  GatewayId: gatewayId,
                  RouteTableId: routeTableId,
                })
              ),
            logicalId
          );
          return;
        } catch (error) {
          const name = (error as { name?: unknown } | null)?.name;
          if (name !== GATEWAY_NOT_ATTACHED || Date.now() - started >= VGW_NOT_ATTACHED_WAIT_MS) {
            throw error;
          }
          if (!(await this.attachmentMayArrive(gatewayId))) throw error;
          watch ??= startInterruptWatch(`VPNGatewayRoutePropagation ${logicalId}`);
          if (watch.isInterrupted()) throw watch.onInterrupted();
          this.logger.debug(
            safeMsg`VPNGatewayRoutePropagation ${logicalId}: the gateway is not attached yet, retrying`
          );
          await deadlineRetrySleep(delay, error, (ms) => this.sleep(ms));
          delay = Math.min(delay * 2, 10000);
        }
      }
    } finally {
      watch?.dispose();
    }
  }

  private async attachmentMayArrive(gatewayId: string): Promise<boolean> {
    let states: string[];
    try {
      const resp = await this.ec2Client.send(
        new DescribeVpnGatewaysCommand({ VpnGatewayIds: [gatewayId] })
      );
      states = (resp.VpnGateways?.[0]?.VpcAttachments ?? []).map((a) => String(a.State));
    } catch {
      return true;
    }
    return states.length === 0 || states.some((st) => st === 'attaching' || st === 'attached');
  }

  private async disable(gatewayId: string, routeTableId: string): Promise<void> {
    try {
      await this.ec2Client.send(
        new DisableVgwRoutePropagationCommand({
          GatewayId: gatewayId,
          RouteTableId: routeTableId,
        })
      );
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'InvalidRouteTableID.NotFound') return;
      throw error;
    }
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
  ): { gatewayId: string; routeTableIds: string[] } {
    this.assertType(resourceType, logicalId);
    const desired = this.desired(properties, logicalId);
    if (desired.routeTableIds.length === 0) {
      throw new ProvisioningError(
        `RouteTableIds is required for VPNGatewayRoutePropagation ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return desired;
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { gatewayId, routeTableIds } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    const physicalId = `${logicalId}-${randomBytes(6).toString('hex')}`;
    this.logger.debug(safeMsg`Creating VPNGatewayRoutePropagation ${logicalId}`);
    let enabled = false;
    try {
      for (const routeTableId of routeTableIds) {
        throwIfDeadlineExpired();
        await this.enable(gatewayId, routeTableId, logicalId);
        enabled = true;
      }
      return { physicalId, attributes: {} };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create VPNGatewayRoutePropagation ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
      // An enabled propagation stays recorded on failure so rollback or destroy can disable it.
      if (enabled) markCreatedBeforeFailure(thrown, logicalId, resourceType, physicalId);
      throw thrown;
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
    assertRegionMatch(
      context?.expectedRegion ? await this.ec2Client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    // A malformed desired list would disable every recorded table, so refuse before any call.
    const { gatewayId, routeTableIds } = this.desired(properties, logicalId, physicalId);
    const recordedGateway = previousProperties['VpnGatewayId'];
    const recordedTables = readRouteTableIds(previousProperties['RouteTableIds']);
    const usableRecord =
      typeof recordedGateway === 'string' && recordedGateway !== '' && recordedTables !== undefined;
    if (!usableRecord) {
      this.logger.warn(
        safeMsg`VPNGatewayRoutePropagation ${logicalId}: the recorded VpnGatewayId / RouteTableIds is not usable, so only the template's route tables are enabled; a propagation the record named is not disabled.`
      );
    }
    const gatewayMoved = usableRecord && recordedGateway !== gatewayId;
    const enables =
      !usableRecord || gatewayMoved
        ? routeTableIds
        : routeTableIds.filter((id) => !recordedTables.includes(id));
    const disables: string[] = !usableRecord
      ? []
      : gatewayMoved
        ? recordedTables
        : recordedTables.filter((id) => !routeTableIds.includes(id));
    const disableGateway = usableRecord ? recordedGateway : gatewayId;

    try {
      // Enable before disable, so no kept table loses its routes.
      for (const routeTableId of enables) {
        throwIfDeadlineExpired();
        await this.enable(gatewayId, routeTableId, logicalId);
      }
      for (const routeTableId of disables) {
        throwIfDeadlineExpired();
        const member = propagationKey(disableGateway, routeTableId);
        await inMemberTurn(resourceType, member, async () => {
          const holder = memberHeldElsewhere(resourceType, logicalId, member, declaredPropagations);
          if (holder === undefined) return this.disable(disableGateway, routeTableId);
          this.logger.info(
            safeMsg`VPNGatewayRoutePropagation ${logicalId}: ${holderShown(holder)} also propagates the gateway to ${routeTableId}, so it was left in place`
          );
        });
      }
      return { physicalId, wasReplaced: false, attributes: {} };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update VPNGatewayRoutePropagation ${logicalId}: ${text}`,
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
  ): Promise<void | ResourceDeleteResult> {
    this.assertType(resourceType, logicalId, physicalId);
    const gatewayId = properties?.['VpnGatewayId'];
    const routeTableIds = readRouteTableIds(properties?.['RouteTableIds']);
    if (typeof gatewayId !== 'string' || gatewayId === '' || routeTableIds === undefined) {
      this.logger.warn(
        safeMsg`The state record for VPNGatewayRoutePropagation ${logicalId} holds no usable VpnGatewayId / RouteTableIds, so no route propagation was disabled. ` +
          safeMsg`${
            recordNamesAnother(context)
              ? SKIPPED_OTHER_COPY_REMEDY
              : safeMsg`The record is kept. Disable it by hand (aws ec2 disable-vgw-route-propagation), then drop the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
          }`
      );
      return { outcome: 'skipped', reason: VGW_ROUTE_PROPAGATION_UNADDRESSABLE_SKIP_REASON };
    }
    // DisableVgwRoutePropagation succeeds for a gateway that is gone, so check the region up
    // front.
    assertRegionMatch(
      context?.expectedRegion ? await this.ec2Client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId
    );
    this.logger.debug(safeMsg`Deleting VPNGatewayRoutePropagation ${logicalId}`);
    // Enable is idempotent, so two records can share one propagation; never disable one a
    // surviving record names.
    const held = membersHeldBySurvivors(resourceType, logicalId, (record) =>
      declaredPropagations(record.properties ?? {})
    );
    let disabledAny = false;
    try {
      for (const routeTableId of routeTableIds) {
        const holder = held.get(propagationKey(gatewayId, routeTableId));
        if (holder !== undefined) {
          this.logger.info(
            safeMsg`VPNGatewayRoutePropagation ${logicalId}: ${holderShown(holder)} also propagates the gateway to ${routeTableId}, so it was left in place`
          );
          continue;
        }
        throwIfDeadlineExpired();
        await this.disable(gatewayId, routeTableId);
        disabledAny = true;
      }
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete VPNGatewayRoutePropagation ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      throw disabledAny ? markDeleteStarted(failure) : failure;
    }
  }

  /** Read each table separately: one missing id fails the whole DescribeRouteTables call. */
  private async propagatingTables(gatewayId: string, routeTableIds: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const routeTableId of routeTableIds) {
      let resp;
      try {
        resp = await this.ec2Client.send(
          new DescribeRouteTablesCommand({ RouteTableIds: [routeTableId] })
        );
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === 'InvalidRouteTableID.NotFound') continue;
        throw error;
      }
      const table = resp.RouteTables?.[0];
      if ((table?.PropagatingVgws ?? []).some((p) => p.GatewayId === gatewayId)) {
        out.push(routeTableId);
      }
    }
    return out;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.resourceType !== TYPE || !input.knownPhysicalId) return null;
    const gatewayId = input.properties['VpnGatewayId'];
    const routeTableIds = readRouteTableIds(input.properties['RouteTableIds']);
    if (typeof gatewayId !== 'string' || gatewayId === '' || isRedactedRecordedValue(gatewayId)) {
      throw unknownParentError(input, {
        noun: 'VPN gateway',
        property: 'VpnGatewayId',
        shape: 'a gateway id (vgw-...)',
        lookedUpBy: ['VpnGatewayId', 'RouteTableIds'],
      });
    }
    if (routeTableIds === undefined || routeTableIds.some(isRedactedRecordedValue)) {
      throw unknownParentError(input, {
        noun: 'route table',
        property: 'RouteTableIds',
        shape: 'a list of route table ids (rtb-...)',
        lookedUpBy: ['VpnGatewayId', 'RouteTableIds'],
      });
    }
    if (routeTableIds.length === 0) return null;
    const live = await this.propagatingTables(gatewayId, routeTableIds);
    if (live.length !== routeTableIds.length) return null;
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return [];
  }

  async readCurrentState(
    _physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (resourceType !== TYPE) return undefined;
    const gatewayId = properties?.['VpnGatewayId'];
    const recorded = readRouteTableIds(properties?.['RouteTableIds']);
    if (typeof gatewayId !== 'string' || gatewayId === '' || !recorded?.length) return undefined;
    return {
      VpnGatewayId: gatewayId,
      RouteTableIds: await this.propagatingTables(gatewayId, recorded),
    };
  }
}

function declaredPropagations(properties: Record<string, unknown>): string[] {
  const gateway = properties['VpnGatewayId'];
  if (typeof gateway !== 'string') return [];
  return (readRouteTableIds(properties['RouteTableIds']) ?? []).map((table) =>
    propagationKey(gateway, table)
  );
}

function propagationKey(gatewayId: string, routeTableId: string): string {
  return JSON.stringify([gatewayId, routeTableId]);
}

export const VGW_ROUTE_PROPAGATION_UNADDRESSABLE_SKIP_REASON =
  'the state record holds no usable VpnGatewayId / RouteTableIds';
