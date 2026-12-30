import type { ELBv2Provider } from '../elbv2-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  CreateListenerCommand,
  DeleteListenerCommand,
  ModifyListenerCommand,
  DescribeListenersCommand,
  ModifyListenerAttributesCommand,
  type Tag,
  type ProtocolEnum,
  type MutualAuthenticationAttributes,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { withRetry } from '../../../deployment/retry.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import { holderShown, survivingHolderOfPhysicalId } from '../../surviving-holders.js';
import type {
  ResourceCreateResult,
  CreateContext,
  RefuseCreateAfterReadsContext,
  ResourceUpdateResult,
  UpdateContext,
  SecretMasker,
} from '../../../types/resource.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';
import {
  keepingStoredOidcSecret,
  refuseSecretlessOidc,
  storedOidcSecretIsFor,
} from './oidc-secret.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { isAmbiguousOutcomeError } from '../../../deployment/retryable-errors.js';
import { isAccessDeniedError } from '../../name-lookup.js';
import { describeAwsFailure, safeStringify } from '../../../utils/aws-failure-text.js';
import {
  foreignHolderRefusal,
  ownAttemptLeft,
  stackRecordHoldingKey,
} from '../../foreign-create-holder.js';
import { hasErrorName, skippedCleanupText, type NameHeldBefore } from '../create-ownership.js';
import {
  RETAIN_REMOVED_ATTRIBUTE,
  MISLEADING_IF_KEPT_ATTRIBUTE,
  LISTENER_LEFT_IN_PLACE_ON_REMOVAL,
  LISTENER_TLS_DOWNGRADE,
  CLEARED_BY_TLS_DOWNGRADE,
  listenerLeftInPlaceWarning,
} from './shared.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';
import { keptFields } from '../../kept-list-members.js';

const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';

export async function listenerPortHeld(
  this: ELBv2Provider,
  loadBalancerArn: string,
  port: number | undefined
): Promise<boolean> {
  return (await listenerOnPort.call(this, loadBalancerArn, port)) !== undefined;
}

export async function listenerOnPort(
  this: ELBv2Provider,
  loadBalancerArn: string,
  port: number | undefined
): Promise<string | undefined> {
  let marker: string | undefined;
  for (let page = 0; page < 100; page++) {
    const response = await this.getClient().send(
      new DescribeListenersCommand({
        LoadBalancerArn: loadBalancerArn,
        ...(marker !== undefined && { Marker: marker }),
      })
    );
    const held = (response.Listeners ?? []).find((l) => l.Port === port);
    if (held) return held.ListenerArn ?? '';
    if (!response.NextMarker) return undefined;
    marker = response.NextMarker;
  }
  throw new Error('DescribeListeners did not finish paging');
}

export async function refuseForeignListener(
  this: ELBv2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets: SecretMasker | undefined,
  replayingState: boolean,
  replaced?: string
): Promise<NameHeldBefore> {
  const loadBalancerArn = properties['LoadBalancerArn'];
  const port = properties['Port'] !== undefined ? Number(properties['Port']) : undefined;
  if (typeof loadBalancerArn !== 'string') return 'unknown';
  let holder: string | undefined;
  try {
    holder = await this.listenerOnPort(loadBalancerArn, port);
  } catch (error) {
    if (hasErrorName(error, ['LoadBalancerNotFoundException'])) return 'free';
    if (isAccessDeniedError(error)) {
      this.logger.warn(
        safeMsg`Listener ${logicalId}: could not read the listeners of its load balancer (${describeAwsFailure(error).summary}), so cdkd cannot tell whether port ${String(port)} holds a listener it does not own; creating anyway. Grant elasticloadbalancing:DescribeListeners to the deploying principal to enable this check.`
      );
      return 'unknown';
    }
    const readFailure = error instanceof Error ? error : new Error(safeStringify(error));
    throw getPriorAttempts(logicalId)?.possiblyLanded() === true
      ? readFailure
      : markRefusedBeforeApplying(readFailure);
  }
  if (holder === undefined) return 'free';
  if (holder !== '' && holder === replaced) return 'held';
  const sibling = stackRecordHoldingKey(
    replayingState,
    (write) => write.resourceType === resourceType && write.physicalId === holder
  );
  if (sibling !== undefined) {
    this.logger.debug(
      safeMsg`Listener ${logicalId}: this stack's ${sibling} holds the listener on port ${String(port)}; creating`
    );
    return 'held';
  }
  if (holder !== '' && (await ownAttemptLeft(logicalId, holder))) return 'held';
  const mask = maskerOrIdentity(maskSecrets);
  throw foreignHolderRefusal(
    mask(
      `Failed to create Listener ${logicalId}: A listener already exists on port ${port} of load ` +
        `balancer ${loadBalancerArn}${holder ? ` (${holder})` : ''}. Nothing was sent: this stack ` +
        `does not own it, and creating over it would record it as this stack's, so a later ` +
        `destroy would delete it. Choose another Port, or delete the existing listener first if ` +
        `it is no longer used.`
    ),
    resourceType,
    logicalId
  );
}

export async function refuseListenerCreateAfterReads(
  this: ELBv2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  listenerCreatePreflight(logicalId, resourceType, properties, context);
  try {
    await this.refuseForeignListener(
      logicalId,
      resourceType,
      properties,
      context?.maskSecrets,
      context?.replayingState === true,
      // Same type only: an id handed over by a Type change could name any object.
      context?.replacedResourceType === resourceType ? context?.replacedPhysicalId : undefined
    );
  } catch (error) {
    throw wrapListenerCreateError(this, context?.maskSecrets, error, logicalId, resourceType);
  }
}

function wrapListenerCreateError(
  provider: ELBv2Provider,
  maskSecrets: SecretMasker | undefined,
  error: unknown,
  logicalId: string,
  resourceType: string
): ProvisioningError {
  // Keep the original error as `cause` (classifiers read its `$metadata`); mask only the message.
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    maskerOrIdentity(maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create Listener ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs it before deleting the old
 * listener.
 */
export function listenerCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { tags: Tag[] } {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  if (context?.replayingState === true) refuseSecretlessOidcOnEmulator(logicalId, '', properties);
  return { tags };
}

function refuseSecretlessOidcOnEmulator(
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>
): void {
  if (!awsEndpointOverrideActive()) return;
  refuseSecretlessOidc(
    LISTENER_TYPE,
    'listener',
    logicalId,
    physicalId,
    properties['DefaultActions']
  );
}

export async function createListener(
  this: ELBv2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker,
  replayingState = false
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Listener ${logicalId}`);
  const { tags } = listenerCreatePreflight(
    logicalId,
    resourceType,
    properties,
    replayingState ? { replayingState: true } : undefined
  );

  let leftBehindArn: string | undefined;
  // A failed CreateListener with no definite answer may still have created the listener.
  let createSent = false;
  try {
    const defaultActions = this.convertActions(
      properties['DefaultActions'] as Array<Record<string, unknown>> | undefined
    );
    const certificates = this.convertCertificates(
      properties['Certificates'] as Array<Record<string, unknown>> | undefined
    );

    const alpnPolicy = properties['AlpnPolicy'] as string[] | undefined;
    const mutualAuth = properties['MutualAuthentication'] as
      | MutualAuthenticationAttributes
      | undefined;

    // On identical settings CreateListener returns the listener already on the port; cleanup must
    // not delete that one.
    const listenerAttributes = this.normalizeAttributes(properties['ListenerAttributes']);
    const heldBefore: NameHeldBefore = await this.refuseForeignListener(
      logicalId,
      resourceType,
      properties,
      maskSecrets,
      replayingState
    );

    createSent = true;
    const response = await this.getClient().send(
      new CreateListenerCommand({
        LoadBalancerArn: properties['LoadBalancerArn'] as string,
        Port: properties['Port'] !== undefined ? Number(properties['Port']) : undefined,
        Protocol: properties['Protocol'] as ProtocolEnum | undefined,
        SslPolicy: properties['SslPolicy'] as string | undefined,
        DefaultActions: defaultActions ?? [],
        ...(certificates && { Certificates: certificates }),
        ...(alpnPolicy && alpnPolicy.length > 0 && { AlpnPolicy: alpnPolicy }),
        ...(mutualAuth !== undefined && { MutualAuthentication: mutualAuth }),
        ...(tags.length > 0 && { Tags: tags }),
      })
    );

    createSent = false;
    const listener = response.Listeners?.[0];
    if (!listener || !listener.ListenerArn) {
      throw new Error('CreateListener did not return Listener ARN');
    }
    const listenerArn = listener.ListenerArn;

    this.logger.debug(`Successfully created Listener ${logicalId}: ${listenerArn}`);
    if (heldBefore === 'free') reportCreatedResource(logicalId, resourceType, listenerArn);

    try {
      if (listenerAttributes.length > 0) {
        const watch = startInterruptWatch(`ELBv2 Listener ${logicalId} attributes`);
        try {
          await withRetry(
            () =>
              this.getClient().send(
                new ModifyListenerAttributesCommand({
                  ListenerArn: listenerArn,
                  Attributes: listenerAttributes,
                })
              ),
            logicalId,
            {
              stopAtResourceDeadline: true,
              logger: this.maskedRetryLogger(maskSecrets),
              isInterrupted: watch.isInterrupted,
              onInterrupted: watch.onInterrupted,
            }
          );
        } finally {
          watch.dispose();
        }
        this.logger.debug(
          `Applied ${listenerAttributes.length} ListenerAttribute(s) for ${logicalId}`
        );
      }
    } catch (innerError) {
      // An interrupt must clean up too: the listener is not in state yet, so keeping it orphans
      // it.
      if (heldBefore !== 'free') {
        this.logger.warn(
          maskerOrIdentity(maskSecrets)(
            skippedCleanupText(
              heldBefore,
              `Listener ${logicalId} (${listenerArn})`,
              pasteableAwsCommand(
                maskSecrets
              )`aws elbv2 delete-listener --listener-arn ${listenerArn}`.render()
            )
          )
        );
        throw markAuxiliaryFailure(innerError, logicalId);
      }
      if (isInterruptedWaitError(innerError)) {
        this.logger.warn(
          maskerOrIdentity(maskSecrets)(
            `Interrupted after creating Listener ${logicalId} (${listenerArn}) but before its ` +
              `attributes were applied. Nothing in cdkd state refers to it, so cdkd is deleting ` +
              `it now — left behind it would fail the next deploy with DuplicateListener and ` +
              `destroy could not reach it. If that delete fails, outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; ` +
              `otherwise remove it yourself: ${pasteableAwsCommand(maskSecrets)`aws elbv2 delete-listener --listener-arn ${listenerArn}`.render()}`
          )
        );
      }
      try {
        await continueAfterDeadline(async () => {
          await this.getClient().send(new DeleteListenerCommand({ ListenerArn: listenerArn }));
          retractCreatedResource(logicalId, resourceType, listenerArn);
          this.logger.debug(
            `Cleaned up partially-created Listener ${logicalId} (${listenerArn}) after attributes-wiring failure`
          );
        });
      } catch (cleanupError) {
        leftBehindArn = listenerArn;
        const listenerCleanupHead = `Failed to clean up partially-created Listener ${logicalId} (${listenerArn}): `;
        this.logger.warn(
          `${listenerCleanupHead}${this.cleanupFailureText(listenerCleanupHead, cleanupError, maskSecrets)} Outside a rollback's re-create, the failed deploy's rollback ` +
            `journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself ` +
            `before the next deploy: ` +
            `${pasteableAwsCommand(maskSecrets)`aws elbv2 delete-listener --listener-arn ${listenerArn}`.render()}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    return {
      physicalId: listenerArn,
      attributes: {
        ListenerArn: listenerArn,
      },
    };
  } catch (error) {
    if (createSent && isAmbiguousOutcomeError(error)) {
      getPriorAttempts(logicalId)?.notePossiblyLanded();
    }
    const thrown = wrapListenerCreateError(this, maskSecrets, error, logicalId, resourceType);
    if (leftBehindArn !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindArn);
    }
    throw thrown;
  }
}

export async function updateListener(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const maskSecrets = context?.maskSecrets;
  const fromReadback = context?.desiredFromAwsReadback === true;
  this.logger.debug(`Updating Listener ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  if (context?.replayingState === true || fromReadback) {
    refuseSecretlessOidcOnEmulator(logicalId, physicalId, properties);
  }

  const removed = context?.removedProperties;
  const desiredProtocol = properties['Protocol'];
  const previousProtocol = previousProperties['Protocol'];
  const tlsDowngrade =
    typeof desiredProtocol === 'string' &&
    typeof previousProtocol === 'string' &&
    LISTENER_TLS_DOWNGRADE.get(previousProtocol) === desiredProtocol;
  const leftInPlaceNames = LISTENER_LEFT_IN_PLACE_ON_REMOVAL.filter(
    (key) =>
      (removed !== undefined
        ? removed.has(key)
        : properties[key] === undefined && previousProperties[key] !== undefined) &&
      !(tlsDowngrade && CLEARED_BY_TLS_DOWNGRADE.has(key))
  );

  try {
    const defaultActions = this.convertActions(
      (properties['DefaultActions'] as Array<Record<string, unknown>> | undefined)?.map((action) =>
        (context?.replayingState === true || fromReadback) &&
        !storedOidcSecretIsFor(action, previousProperties['DefaultActions'], fromReadback)
          ? action
          : keepingStoredOidcSecret(action)
      )
    );
    const certificates = this.convertCertificates(
      properties['Certificates'] as Array<Record<string, unknown>> | undefined
    );

    const alpnPolicy = properties['AlpnPolicy'] as string[] | undefined;
    const mutualAuth = properties['MutualAuthentication'] as
      | MutualAuthenticationAttributes
      | undefined;

    await this.getClient().send(
      new ModifyListenerCommand({
        ListenerArn: physicalId,
        Port: properties['Port'] !== undefined ? Number(properties['Port']) : undefined,
        Protocol: properties['Protocol'] as ProtocolEnum | undefined,
        SslPolicy: properties['SslPolicy'] as string | undefined,
        ...(defaultActions && { DefaultActions: defaultActions }),
        ...(certificates && { Certificates: certificates }),
        ...(alpnPolicy && alpnPolicy.length > 0 && { AlpnPolicy: alpnPolicy }),
        ...(mutualAuth !== undefined && { MutualAuthentication: mutualAuth }),
      })
    );

    const removedMisleadingKeys: string[] = [];
    const submittedAttrs = this.diffAttributeBag(
      'ListenerAttributes',
      logicalId,
      properties['ListenerAttributes'],
      previousProperties['ListenerAttributes'],
      (key) => {
        if (MISLEADING_IF_KEPT_ATTRIBUTE.test(key)) removedMisleadingKeys.push(key);
        return RETAIN_REMOVED_ATTRIBUTE();
      },
      fromReadback,
      maskSecrets
    );
    if (submittedAttrs.length > 0) {
      const watch = startInterruptWatch(`ELBv2 Listener ${logicalId} attributes`);
      try {
        await withRetry(
          () =>
            this.getClient().send(
              new ModifyListenerAttributesCommand({
                ListenerArn: physicalId,
                Attributes: submittedAttrs,
              })
            ),
          logicalId,
          {
            stopAtResourceDeadline: true,
            logger: this.maskedRetryLogger(maskSecrets),
            isInterrupted: watch.isInterrupted,
            onInterrupted: watch.onInterrupted,
          }
        );
      } finally {
        watch.dispose();
      }
      this.logger.debug(
        `Applied ${submittedAttrs.length} ListenerAttributes change(s) for ${logicalId}`
      );
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskSecrets
    );

    this.logger.debug(`Successfully updated Listener ${logicalId}`);
    if (removedMisleadingKeys.length > 0) {
      const mask = maskerOrIdentity(maskSecrets);
      const keys = removedMisleadingKeys.map((key) => mask(key)).join(', ');
      const one = removedMisleadingKeys.length === 1;
      this.logger.warn(
        safeMsg`${logicalId}: ListenerAttributes ${one ? 'key' : 'keys'} ${keys} ${one ? 'is' : 'are'} no longer declared and ${one ? 'keeps its live value' : 'keep their live values'}, as CloudFormation leaves ${one ? 'it' : 'them'}, so the listener may keep sending a CORS response header, or keep writing a request header under its renamed name. To change ${one ? 'it' : 'them'}, declare the value you want and deploy, or set ${one ? 'it' : 'them'} with 'aws elbv2 modify-listener-attributes'.`
      );
    }
    if (leftInPlaceNames.length > 0 && !fromReadback) {
      this.logger.warn(
        listenerLeftInPlaceWarning(
          logicalId,
          leftInPlaceNames,
          context?.replayingState ? 'rollback' : 'deploy'
        )
      );
    }

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        ListenerArn: physicalId,
      },
      ...keptFields(resourceType, properties, fromReadback),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Listener ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteListener(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Listener ${logicalId}: ${physicalId}`);

  // CreateListener can give two logical ids one listener: never delete one that another record
  // holds.
  const holder = survivingHolderOfPhysicalId(resourceType, logicalId, physicalId);
  if (holder !== undefined) {
    this.logger.info(
      safeMsg`Listener ${logicalId}: ${holderShown(holder[0])} names the same listener, so it was left in place`
    );
    return;
  }

  try {
    await this.getClient().send(new DeleteListenerCommand({ ListenerArn: physicalId }));
    this.logger.debug(`Successfully deleted Listener ${logicalId}`);
  } catch (error) {
    if (this.isDeleteTargetGone(error, context, 'ListenerNotFoundException')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logDeleteTargetGone(
        context,
        'Listener',
        physicalId,
        logicalId,
        `Listener ${physicalId} does not exist, skipping deletion`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Listener ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // The wrap names the error class; a `*NotFound*` name here must not read as "already deleted".
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}
