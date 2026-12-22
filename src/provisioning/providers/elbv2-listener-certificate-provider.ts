import { randomBytes } from 'node:crypto';
import {
  ElasticLoadBalancingV2Client,
  AddListenerCertificatesCommand,
  RemoveListenerCertificatesCommand,
  DescribeListenerCertificatesCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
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
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { safeMsg } from '../../utils/display-safe.js';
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
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerCertificate';

/** The SDK's name for ELBv2's `ListenerNotFound` answer. */
const LISTENER_NOT_FOUND = 'ListenerNotFoundException';

/** One certificate on one listener. */
function certificateKey(listenerArn: string, certificateArn: string): string {
  return JSON.stringify([listenerArn, certificateArn]);
}

/**
 * The `CertificateArn`s of a `Certificates` list, in order and de-duplicated,
 * or `undefined` when the value is not a list of `{ CertificateArn: string }`
 * (a non-empty string each). `undefined` / `null` read as the empty list.
 */
export function readCertificateArns(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const arns: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
    const arn = (entry as Record<string, unknown>)['CertificateArn'];
    if (typeof arn !== 'string' || arn === '') return undefined;
    if (!arns.includes(arn)) arns.push(arn);
  }
  return arns;
}

/**
 * `AWS::ElasticLoadBalancingV2::ListenerCertificate` — the extra (non-default)
 * certificates of an HTTPS / TLS listener, synthesized by
 * `listener.addCertificates(...)` and by a listener given more than one
 * certificate. Cloud Control reports the type `NON_PROVISIONABLE`
 * (go-to-k/cdkd#7236), so this provider is its only route.
 *
 * CloudFormation's semantics, which this follows:
 *
 * - `ListenerArn` is create-only: a change replaces the resource (a create on
 *   the new listener, then a delete from the old one).
 * - `Certificates` is mutable: an update adds the certificates the template
 *   now names and removes the ones it no longer names, nothing else.
 * - The physical id is an opaque per-resource id (CloudFormation's `Ref` is
 *   `<stack>-<logicalId>-<suffix>`). Nothing reads it back: every call is
 *   addressed by the recorded `ListenerArn` and `Certificates`.
 *
 * `AddListenerCertificates` takes ONE certificate per call (measured: "Up to
 * '1' certificate ARNs can be specified"), and re-adding a present one
 * succeeds. `RemoveListenerCertificates` never removes the listener's DEFAULT
 * certificate (that is the Listener's own `Certificates`), even when the same
 * ARN was also added here: it removes only the non-default entry (measured),
 * so a delete cannot strip the listener's default certificate.
 */
export class ELBv2ListenerCertificateProvider implements ResourceProvider {
  private elbv2Client?: ElasticLoadBalancingV2Client;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('ELBv2ListenerCertificateProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::ElasticLoadBalancingV2::ListenerCertificate', new Set(['ListenerArn', 'Certificates'])],
  ]);

  /**
   * Every removable property's removal is handled by `update()`: `Certificates`
   * removed reads as the empty list and removes every recorded certificate,
   * and `ListenerArn` is required and create-only.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    ['AWS::ElasticLoadBalancingV2::ListenerCertificate', new Set(['ListenerArn', 'Certificates'])],
  ]);

  private getClient(): ElasticLoadBalancingV2Client {
    if (!this.elbv2Client) {
      this.elbv2Client = new ElasticLoadBalancingV2Client({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.elbv2Client;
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

  /** The desired `Certificates`, refused before any call when malformed. */
  private desiredArns(
    properties: Record<string, unknown>,
    logicalId: string,
    physicalId?: string
  ): string[] {
    const arns = readCertificateArns(properties['Certificates']);
    if (arns === undefined) {
      throw new ProvisioningError(
        `Certificates of ListenerCertificate ${logicalId} is not a list of { CertificateArn } ` +
          `entries — no certificate was added to or removed from the listener`,
        TYPE,
        logicalId,
        physicalId
      );
    }
    return arns;
  }

  private requireListenerArn(
    properties: Record<string, unknown>,
    logicalId: string,
    physicalId?: string
  ): string {
    const listenerArn = properties['ListenerArn'];
    if (typeof listenerArn !== 'string' || listenerArn === '') {
      throw new ProvisioningError(
        `ListenerArn is required for ListenerCertificate ${logicalId}`,
        TYPE,
        logicalId,
        physicalId
      );
    }
    return listenerArn;
  }

  private async addCertificate(listenerArn: string, certificateArn: string): Promise<void> {
    await this.getClient().send(
      new AddListenerCertificatesCommand({
        ListenerArn: listenerArn,
        Certificates: [{ CertificateArn: certificateArn }],
      })
    );
  }

  private async removeCertificate(listenerArn: string, certificateArn: string): Promise<void> {
    await this.getClient().send(
      new RemoveListenerCertificatesCommand({
        ListenerArn: listenerArn,
        Certificates: [{ CertificateArn: certificateArn }],
      })
    );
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
   * destroy-then-create replacement runs it before deleting the old
   * certificates (`refuseCreate`, go-to-k/cdkd#7627).
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { listenerArn: string; certificates: string[] } {
    this.assertType(resourceType, logicalId);
    const listenerArn = this.requireListenerArn(properties, logicalId);
    const certificates = this.desiredArns(properties, logicalId);
    if (certificates.length === 0) {
      throw new ProvisioningError(
        `Certificates is required for ListenerCertificate ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { listenerArn, certificates };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { listenerArn, certificates } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    const physicalId = `${logicalId}-${randomBytes(6).toString('hex')}`;
    this.logger.debug(safeMsg`Creating ListenerCertificate ${logicalId}`);

    let added = false;
    try {
      for (const certificateArn of certificates) {
        throwIfDeadlineExpired();
        await this.addCertificate(listenerArn, certificateArn);
        added = true;
      }
      this.logger.debug(safeMsg`Successfully created ListenerCertificate ${logicalId}`);
      return { physicalId, attributes: {} };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create ListenerCertificate ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
      // A certificate already added stays on the listener: the record must
      // exist for the rollback or a later destroy to remove it.
      if (added) markCreatedBeforeFailure(thrown, logicalId, resourceType, physicalId);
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
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const listenerArn = this.requireListenerArn(properties, logicalId, physicalId);
    // A malformed desired list would remove every recorded certificate:
    // refused on every path, before any call.
    const desired = this.desiredArns(properties, logicalId, physicalId);
    const recorded = readCertificateArns(previousProperties['Certificates']);
    const previousListener = previousProperties['ListenerArn'];
    // ListenerArn is create-only, so the diff replaces on a change; a record
    // naming another listener (or none) is met with adds alone.
    const sameListener = previousListener === listenerArn;
    if (recorded === undefined || !sameListener) {
      this.logger.warn(
        safeMsg`ListenerCertificate ${logicalId}: the recorded ${recorded === undefined ? 'Certificates is not a list of { CertificateArn } entries' : 'ListenerArn is not the template one'}, so only the template's certificates are added; a certificate the record named is not removed.`
      );
    }
    const removals =
      recorded === undefined || !sameListener ? [] : recorded.filter((a) => !desired.includes(a));
    const additions =
      recorded === undefined || !sameListener
        ? desired
        : desired.filter((a) => !recorded.includes(a));
    this.logger.debug(
      safeMsg`Updating ListenerCertificate ${logicalId}: ${additions.length} to add, ${removals.length} to remove`
    );

    try {
      // Adds first, so no certificate the template keeps is ever missing.
      for (const certificateArn of additions) {
        throwIfDeadlineExpired();
        await this.addCertificate(listenerArn, certificateArn);
      }
      for (const certificateArn of removals) {
        throwIfDeadlineExpired();
        await this.removeCertificate(listenerArn, certificateArn);
      }
      return { physicalId, wasReplaced: false, attributes: {} };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update ListenerCertificate ${logicalId}: ${text}`,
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
    const listenerArn = properties?.['ListenerArn'];
    const certificates = readCertificateArns(properties?.['Certificates']);
    if (typeof listenerArn !== 'string' || listenerArn === '' || certificates === undefined) {
      // No call can be addressed: the record is kept, never read as deleted.
      this.logger.warn(
        safeMsg`The state record for ListenerCertificate ${logicalId} holds no usable ListenerArn / Certificates, so no certificate was removed from the listener; the record is kept. Remove the certificates by hand (aws elbv2 remove-listener-certificates), then drop the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
      );
      return { outcome: 'skipped', reason: LISTENER_CERTIFICATE_UNADDRESSABLE_SKIP_REASON };
    }
    this.logger.debug(safeMsg`Deleting ListenerCertificate ${logicalId}`);
    // go-to-k/cdkd#7372: `AddListenerCertificates` succeeds on a certificate
    // the listener already holds, so a construct renamed (its new logical id
    // created before this one is deleted) leaves two records of one
    // certificate. A certificate a surviving record names stays.
    const held = membersHeldBySurvivors(resourceType, logicalId, (record) => {
      const listener = record.properties?.['ListenerArn'];
      if (typeof listener !== 'string') return [];
      return (readCertificateArns(record.properties?.['Certificates']) ?? []).map((arn) =>
        certificateKey(listener, arn)
      );
    });
    let removedAny = false;
    try {
      for (const certificateArn of certificates) {
        const holder = held.get(certificateKey(listenerArn, certificateArn));
        if (holder !== undefined) {
          this.logger.info(
            maskerOrIdentity(context?.maskSecrets)(
              safeMsg`ListenerCertificate ${logicalId}: ${holder} of this stack also adds ${certificateArn} to the listener, so it was left in place`
            )
          );
          continue;
        }
        throwIfDeadlineExpired();
        await this.removeCertificate(listenerArn, certificateArn);
        removedAny = true;
      }
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === LISTENER_NOT_FOUND) {
        // The listener is gone, and its certificate list with it.
        assertRegionMatch(
          await this.getClient().config.region(),
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete ListenerCertificate ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      throw removedAny ? markDeleteStarted(failure) : failure;
    }
  }

  /**
   * The listener's non-default certificates, paginated, or `undefined` when
   * the listener does not exist.
   */
  private async readListenerCertificates(listenerArn: string): Promise<Set<string> | undefined> {
    const arns = new Set<string>();
    let marker: string | undefined;
    do {
      let resp;
      try {
        resp = await this.getClient().send(
          new DescribeListenerCertificatesCommand({
            ListenerArn: listenerArn,
            ...(marker ? { Marker: marker } : {}),
          })
        );
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === LISTENER_NOT_FOUND) return undefined;
        throw error;
      }
      for (const cert of resp.Certificates ?? []) {
        if (cert.IsDefault !== true && typeof cert.CertificateArn === 'string') {
          arns.add(cert.CertificateArn);
        }
      }
      marker = resp.NextMarker;
    } while (marker);
    return arns;
  }

  /**
   * Adopt an existing ListenerCertificate: only with an explicit physical id
   * (CloudFormation's opaque id, or `--resource`), verified by the template's
   * listener holding every certificate the template names. The resource has
   * no AWS-side id or tags to look it up by.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.resourceType !== TYPE || !input.knownPhysicalId) return null;
    const listenerArn = input.properties['ListenerArn'];
    const wanted = readCertificateArns(input.properties['Certificates']);
    if (typeof listenerArn !== 'string' || listenerArn === '' || !wanted?.length) return null;
    const live = await this.readListenerCertificates(listenerArn);
    if (live === undefined || !wanted.every((arn) => live.has(arn))) return null;
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    // None: the read echoes ListenerArn and filters the template's own Certificates, so nothing is AWS-sourced.
    return [];
  }

  /**
   * The recorded certificates the listener still holds as non-default
   * certificates, in the recorded order. A certificate the listener holds that
   * the record does not name is another owner's (a sibling ListenerCertificate
   * or the console), so it is not reported.
   */
  async readCurrentState(
    _physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (resourceType !== TYPE) return undefined;
    const listenerArn = properties?.['ListenerArn'];
    const recorded = readCertificateArns(properties?.['Certificates']);
    if (typeof listenerArn !== 'string' || listenerArn === '' || recorded === undefined) {
      return undefined;
    }
    const live = await this.readListenerCertificates(listenerArn);
    if (live === undefined) return RESOURCE_NOT_FOUND;
    return {
      ListenerArn: listenerArn,
      Certificates: recorded.filter((arn) => live.has(arn)).map((arn) => ({ CertificateArn: arn })),
    };
  }
}

/** The fixed skip reason of a delete whose record addresses no certificate. */
export const LISTENER_CERTIFICATE_UNADDRESSABLE_SKIP_REASON =
  'the state record holds no usable ListenerArn / Certificates';
