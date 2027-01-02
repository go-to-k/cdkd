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

const LISTENER_NOT_FOUND = 'ListenerNotFoundException';

function certificateKey(listenerArn: string, certificateArn: string): string {
  return JSON.stringify([listenerArn, certificateArn]);
}

function declaredCertificates(properties: Record<string, unknown>): string[] {
  const listener = properties['ListenerArn'];
  if (typeof listener !== 'string') return [];
  return (readCertificateArns(properties['Certificates']) ?? []).map((arn) =>
    certificateKey(listener, arn)
  );
}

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
 * AddListenerCertificates takes one certificate per call; Remove never strips the listener's
 * default certificate.
 */
export class ELBv2ListenerCertificateProvider implements ResourceProvider {
  private elbv2Client?: ElasticLoadBalancingV2Client;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('ELBv2ListenerCertificateProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::ElasticLoadBalancingV2::ListenerCertificate', new Set(['ListenerArn', 'Certificates'])],
  ]);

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
  ): { listenerArn: string; certificates: string[] } {
    this.assertType(resourceType, logicalId);
    const listenerArn = this.requireListenerArn(properties, logicalId);
    const certificates = this.desiredArns(properties, logicalId);
    if (properties['Certificates'] == null) {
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
        await inMemberTurn(
          TYPE,
          certificateKey(listenerArn, certificateArn),
          () => this.addCertificate(listenerArn, certificateArn),
          logicalId
        );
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
    // A malformed desired list would remove every recorded certificate: refuse it on every path.
    const desired = this.desiredArns(properties, logicalId, physicalId);
    const recorded = readCertificateArns(previousProperties['Certificates']);
    const previousListener = previousProperties['ListenerArn'];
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
      // Adds go first, so no certificate the template keeps is ever missing.
      for (const certificateArn of additions) {
        throwIfDeadlineExpired();
        await inMemberTurn(
          TYPE,
          certificateKey(listenerArn, certificateArn),
          () => this.addCertificate(listenerArn, certificateArn),
          logicalId
        );
      }
      for (const certificateArn of removals) {
        throwIfDeadlineExpired();
        const key = certificateKey(listenerArn, certificateArn);
        await inMemberTurn(TYPE, key, async () => {
          const holder = memberHeldElsewhere(TYPE, logicalId, key, declaredCertificates);
          if (holder === undefined) await this.removeCertificate(listenerArn, certificateArn);
          else this.logKept(logicalId, holder, certificateArn, context?.maskSecrets);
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
      this.logger.warn(
        safeMsg`The state record for ListenerCertificate ${logicalId} holds no usable ListenerArn / Certificates, so no certificate was removed from the listener. ` +
          safeMsg`${
            recordNamesAnother(context)
              ? SKIPPED_OTHER_COPY_REMEDY
              : safeMsg`The record is kept. Remove the certificates by hand (aws elbv2 remove-listener-certificates), then drop the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
          }`
      );
      return { outcome: 'skipped', reason: LISTENER_CERTIFICATE_UNADDRESSABLE_SKIP_REASON };
    }
    this.logger.debug(safeMsg`Deleting ListenerCertificate ${logicalId}`);
    // Add succeeds on a certificate already held, so two records can share one: keep any
    // certificate a surviving record names.
    const held = membersHeldBySurvivors(resourceType, logicalId, (record) =>
      declaredCertificates(record.properties ?? {})
    );
    let removedAny = false;
    try {
      for (const certificateArn of certificates) {
        const holder = held.get(certificateKey(listenerArn, certificateArn));
        if (holder !== undefined) {
          this.logKept(logicalId, holder, certificateArn, context?.maskSecrets);
          continue;
        }
        throwIfDeadlineExpired();
        await this.removeCertificate(listenerArn, certificateArn);
        removedAny = true;
      }
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === LISTENER_NOT_FOUND) {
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

  private logKept(
    logicalId: string,
    holder: string,
    certificateArn: string,
    maskSecrets: MaskerFn | undefined
  ): void {
    this.logger.info(
      maskerOrIdentity(maskSecrets)(
        safeMsg`ListenerCertificate ${logicalId}: ${holderShown(holder)} also adds ${certificateArn} to the listener, so it was left in place`
      )
    );
  }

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

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.resourceType !== TYPE || !input.knownPhysicalId) return null;
    const listenerArn = input.properties['ListenerArn'];
    const wanted = readCertificateArns(input.properties['Certificates']);
    if (
      typeof listenerArn !== 'string' ||
      listenerArn === '' ||
      isRedactedRecordedValue(listenerArn)
    ) {
      throw unknownParentError(input, {
        noun: 'listener',
        property: 'ListenerArn',
        shape: 'a listener ARN',
        lookedUpBy: ['ListenerArn', 'Certificates'],
      });
    }
    if (wanted === undefined || wanted.some(isRedactedRecordedValue)) {
      throw unknownParentError(input, {
        noun: 'certificate',
        property: 'Certificates',
        shape: 'a list of certificate ARNs',
        lookedUpBy: ['ListenerArn', 'Certificates'],
      });
    }
    if (input.properties['Certificates'] == null) return null;
    const live = await this.readListenerCertificates(listenerArn);
    if (live === undefined || !wanted.every((arn) => live.has(arn))) return null;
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

export const LISTENER_CERTIFICATE_UNADDRESSABLE_SKIP_REASON =
  'the state record holds no usable ListenerArn / Certificates';
