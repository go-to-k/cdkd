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
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import {
  wrapMaskedAwsError,
  markRedactedCause,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { markDeleteStarted } from '../delete-started.js';
import { membersHeldBySurvivors } from '../surviving-holders.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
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

/**
 * EC2's answer to `EnableVgwRoutePropagation` while the gateway's VPC
 * attachment is not `attached` yet (measured: it is returned while the
 * attachment reads `attaching`).
 */
const GATEWAY_NOT_ATTACHED = 'Gateway.NotAttached';

/**
 * How long an enable waits out {@link GATEWAY_NOT_ATTACHED}: the same budget
 * the VPCGatewayAttachment create gives the attachment to reach `attached`
 * (`VPN_GATEWAY_ATTACHMENT_WAIT_MS`, measured at ~40 s). A CDK app never
 * meets it — `ec2.Vpc` makes the propagation depend on the attachment, whose
 * create waits for `attached` — but a template without that dependency does,
 * and CloudFormation's handler waits for the attachment there too.
 */
export const VGW_NOT_ATTACHED_WAIT_MS = 10 * 60 * 1000;

/**
 * The route table ids of a `RouteTableIds` value, in order and de-duplicated,
 * or `undefined` when it is not a list of non-empty strings. `undefined` /
 * `null` read as the empty list.
 */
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

/**
 * `AWS::EC2::VPNGatewayRoutePropagation` — route propagation from a virtual
 * private gateway into route tables, synthesized by
 * `new ec2.Vpc(this, 'V', { vpnGateway: true })` and `vpc.enableVpnGateway()`.
 * Cloud Control reports the type `NON_PROVISIONABLE` (go-to-k/cdkd#7236), so
 * this provider is its only route.
 *
 * CloudFormation's semantics, which this follows: the schema has NO
 * create-only property, so every change is an in-place update — a route
 * table added is enabled, one removed is disabled, and a changed
 * `VpnGatewayId` enables the new gateway before disabling the old one. The
 * physical id is an opaque per-resource id (CloudFormation's `Ref` is
 * `<stack>-<logicalId>-<suffix>`); every call is addressed by the recorded
 * `VpnGatewayId` and `RouteTableIds`.
 *
 * Measured: `EnableVgwRoutePropagation` is idempotent and visible on
 * `DescribeRouteTables` at once; `DisableVgwRoutePropagation` succeeds for a
 * table not propagating, and for a gateway that no longer exists, so a delete
 * needs no not-found arm for the gateway. A route table that is gone answers
 * `InvalidRouteTableID.NotFound`: its propagation went with it.
 */
export class EC2VPNGatewayRoutePropagationProvider implements ResourceProvider {
  private logger = getLogger().child('EC2VPNGatewayRoutePropagationProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::EC2::VPNGatewayRoutePropagation', new Set(['RouteTableIds', 'VpnGatewayId'])],
  ]);

  /** Both properties are required; a removal reads as the empty list / none. */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    ['AWS::EC2::VPNGatewayRoutePropagation', new Set(['RouteTableIds', 'VpnGatewayId'])],
  ]);

  private get ec2Client(): EC2Client {
    return getAwsClients().ec2;
  }

  /** Test seam for the not-attached wait. */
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

  /** An AWS-authored failure is named by its class; its text goes to debug. */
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

  /** The desired side, refused before any call when malformed. */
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
   * Enable propagation, waiting out {@link GATEWAY_NOT_ATTACHED} for at most
   * {@link VGW_NOT_ATTACHED_WAIT_MS} while an attachment can still arrive: the
   * gateway lists one `attaching`, or none yet. A gateway whose attachments
   * all read `detached` / `detaching` fails at once (a replaced gateway the
   * attachment moved off), rather than holding the deploy for the whole wait.
   * Ctrl-C ends the wait.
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
          await this.ec2Client.send(
            new EnableVgwRoutePropagationCommand({
              GatewayId: gatewayId,
              RouteTableId: routeTableId,
            })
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

  /**
   * Whether the gateway can still become attached: an attachment reads
   * `attaching`, or it lists none yet (the attachment's create has not been
   * sent). A failed read answers true, so the bounded wait decides.
   */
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

  /** Disable propagation; a route table that is gone took its propagation. */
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

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Every check `create()` makes on the bag before any AWS call, and what it reads. */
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
      // A propagation already enabled stays: the record must exist for the
      // rollback or a later destroy to disable it.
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
    // A malformed desired list would disable every recorded table: refused on
    // every path, before any call.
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
      // Enables first, so no table the template keeps loses its routes.
      for (const routeTableId of enables) {
        throwIfDeadlineExpired();
        await this.enable(gatewayId, routeTableId, logicalId);
      }
      for (const routeTableId of disables) {
        throwIfDeadlineExpired();
        await this.disable(disableGateway, routeTableId);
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
        safeMsg`The state record for VPNGatewayRoutePropagation ${logicalId} holds no usable VpnGatewayId / RouteTableIds, so no route propagation was disabled; the record is kept. Disable it by hand (aws ec2 disable-vgw-route-propagation), then drop the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
      );
      return { outcome: 'skipped', reason: VGW_ROUTE_PROPAGATION_UNADDRESSABLE_SKIP_REASON };
    }
    // `DisableVgwRoutePropagation` answers success for a gateway that is gone,
    // so the region check runs up front rather than on a not-found arm.
    assertRegionMatch(
      context?.expectedRegion ? await this.ec2Client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId
    );
    this.logger.debug(safeMsg`Deleting VPNGatewayRoutePropagation ${logicalId}`);
    // go-to-k/cdkd#7372: `EnableVgwRoutePropagation` succeeds on a table that
    // already propagates the gateway (measured), so a construct renamed (its
    // new logical id created before this one is deleted) leaves two records
    // of one propagation. A table a surviving record names keeps it.
    const held = membersHeldBySurvivors(resourceType, logicalId, (record) => {
      const gateway = record.properties?.['VpnGatewayId'];
      if (typeof gateway !== 'string') return [];
      return (readRouteTableIds(record.properties?.['RouteTableIds']) ?? []).map((table) =>
        propagationKey(gateway, table)
      );
    });
    let disabledAny = false;
    try {
      for (const routeTableId of routeTableIds) {
        const holder = held.get(propagationKey(gatewayId, routeTableId));
        if (holder !== undefined) {
          this.logger.info(
            safeMsg`VPNGatewayRoutePropagation ${logicalId}: ${holder} of this stack also propagates the gateway to ${routeTableId}, so it was left in place`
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

  /**
   * The tables of `routeTableIds` that propagate `gatewayId`. Each table is
   * read on its own: `DescribeRouteTables` answers a missing id with an error
   * that fails the whole call, and a table that is gone propagates nothing.
   */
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

  /**
   * Adopt an existing propagation: only with an explicit physical id
   * (CloudFormation's opaque id, or `--resource`), verified by every template
   * route table propagating the template's gateway.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.resourceType !== TYPE || !input.knownPhysicalId) return null;
    const gatewayId = input.properties['VpnGatewayId'];
    const routeTableIds = readRouteTableIds(input.properties['RouteTableIds']);
    if (typeof gatewayId !== 'string' || gatewayId === '' || !routeTableIds?.length) return null;
    const live = await this.propagatingTables(gatewayId, routeTableIds);
    if (live.length !== routeTableIds.length) return null;
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    // Both keys come from the record's own properties (the read is addressed by them), not AWS.
    return [];
  }

  /**
   * The recorded route tables that still propagate the recorded gateway, in
   * the recorded order. A table propagating the gateway that the record does
   * not name is another owner's, so it is not reported.
   */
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

/** One gateway's propagation to one route table. */
function propagationKey(gatewayId: string, routeTableId: string): string {
  return JSON.stringify([gatewayId, routeTableId]);
}

/** The fixed skip reason of a delete whose record addresses no propagation. */
export const VGW_ROUTE_PROPAGATION_UNADDRESSABLE_SKIP_REASON =
  'the state record holds no usable VpnGatewayId / RouteTableIds';
