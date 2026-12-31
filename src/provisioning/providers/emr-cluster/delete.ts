import type { EMRClusterProvider } from '../emr-cluster-provider.js';
import {
  TerminateJobFlowsCommand,
  DescribeClusterCommand,
  SetTerminationProtectionCommand,
  InvalidRequestException,
  type Cluster,
} from '@aws-sdk/client-emr';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  type ProtectionFlipRecord,
} from '../deletion-protection-compensation.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CREATE_READY_STATES, TERMINAL_STATES, emrClusterProtectionSite } from './shared.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import {
  isTransientReadFailure,
  failedReadNote,
  type FailedReads,
} from '../../status-read-again.js';

export async function deleteImpl(
  this: EMRClusterProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => this.deleteOnce(logicalId, physicalId, resourceType, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: emrClusterProtectionSite(physicalId, context?.expectedRegion),
      reEnable: async () => {
        await this.getClient().send(
          new SetTerminationProtectionCommand({
            JobFlowIds: [physicalId],
            TerminationProtected: true,
          })
        );
      },
    },
  });
}

export async function deleteOnce(
  this: EMRClusterProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting EMR Cluster ${logicalId}: ${physicalId}`);

  let current: Cluster | undefined;
  try {
    const resp = await this.getClient().send(new DescribeClusterCommand({ ClusterId: physicalId }));
    current = resp.Cluster;
  } catch (error) {
    if (error instanceof InvalidRequestException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  EMR cluster ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`EMR Cluster ${physicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to describe EMR Cluster ${logicalId} before deletion: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }

  const currentState = current?.Status?.State;
  if (currentState && TERMINAL_STATES.has(currentState)) {
    if (context?.failedCreateOrphan === true) {
      this.logger.info(
        safeMsg`  EMR cluster ${physicalId} (${logicalId}), which a failed deploy created, is already ${currentState}; nothing to delete`
      );
    } else {
      this.logger.debug(`EMR Cluster ${physicalId} already ${currentState}, skipping deletion`);
    }
    return;
  }

  if (currentState === 'TERMINATING') {
    assertRegionMatch(
      await this.getClient().config.region(),
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId
    );
    flip.deleteAccepted = true;
    this.logger.debug(safeMsg`EMR Cluster ${physicalId} is already terminating; waiting for it`);
    await this.waitForClusterTerminated(physicalId, logicalId, resourceType, context?.maskSecrets);
    return;
  }

  try {
    if (context?.removeProtection) {
      await observeThenDisableProtection({
        flip,
        logger: this.logger,
        physicalId,
        mask: context?.maskSecrets,
        guardName: 'TerminationProtected',
        observe: () => Promise.resolve(current?.TerminationProtected === true),
        disable: async () => {
          await this.getClient().send(
            new SetTerminationProtectionCommand({
              JobFlowIds: [physicalId],
              TerminationProtected: false,
            })
          );
        },
      });
      this.logger.debug(
        `Disabled termination protection on EMR Cluster ${physicalId} before deletion`
      );
    }

    await this.getClient().send(new TerminateJobFlowsCommand({ JobFlowIds: [physicalId] }));
    // Terminate accepted: a later wait failure must not re-enable termination protection.
    flip.deleteAccepted = true;
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to terminate EMR Cluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }

  await this.waitForClusterTerminated(physicalId, logicalId, resourceType, context?.maskSecrets);

  this.logger.debug(`Successfully deleted EMR Cluster ${logicalId}`);
}

export async function describeForPoll(
  this: EMRClusterProvider,
  clusterId: string,
  transientState: FailedReads
): Promise<Cluster | undefined> {
  try {
    const response = await this.getClient().send(
      new DescribeClusterCommand({ ClusterId: clusterId })
    );
    transientState.count = 0;
    transientState.error = undefined;
    return response.Cluster;
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    // Use `.detail`, not `.summary`: the substring test matches AWS's own wording.
    const msg = describeAwsFailure(error).detail;
    const transient =
      isTransientReadFailure(error) ||
      name === 'ThrottlingException' ||
      name === 'InternalServerException' ||
      name === 'InternalServerError' ||
      name === 'TimeoutError' ||
      /rate exceeded|too many requests|throttl|timed? ?out|ECONNRESET|EPIPE|socket hang up/i.test(
        msg
      );
    if (transient) {
      transientState.count += 1;
      transientState.error = error;
      this.logger.debug(
        `Transient DescribeCluster error while polling ${clusterId} (${transientState.count} in a row): ${msg} — retrying`
      );
      return undefined;
    }
    throw error;
  }
}

export async function waitForClusterReady(
  this: EMRClusterProvider,
  clusterId: string,
  logicalId: string,
  resourceType: string,
  mask?: MaskerFn
): Promise<Cluster> {
  const startTime = Date.now();
  const transientState: FailedReads = { count: 0 };

  while (Date.now() - startTime < sdkWaitCapMs('AWS::EMR::Cluster', this.maxWaitMs)) {
    const cluster = await this.describeForPoll(clusterId, transientState);
    const state = cluster?.Status?.State;

    if (cluster && state && CREATE_READY_STATES.has(state)) return cluster;

    if (state && TERMINAL_STATES.has(state)) {
      const reason = cluster?.Status?.StateChangeReason;
      throw this.wrapStatusReasonError(
        mask,
        { code: reason?.Code, message: reason?.Message },
        'no state-change reason reported',
        (text, cause) =>
          new ProvisioningError(
            `EMR Cluster ${clusterId} entered terminal state ${state} during creation: ${text}`,
            resourceType,
            logicalId,
            clusterId,
            cause
          )
      );
    }

    this.logger.debug(`EMR Cluster ${clusterId} state: ${state ?? 'unknown'}, waiting...`);
    await deadlineSleep(this.pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for EMR Cluster ${clusterId} to reach WAITING/RUNNING (${Math.round(sdkWaitCapMs('AWS::EMR::Cluster', this.maxWaitMs) / 60000)} min)${failedReadNote(transientState.error)}`,
    resourceType,
    logicalId,
    clusterId
  );
}

export async function waitForClusterTerminated(
  this: EMRClusterProvider,
  clusterId: string,
  logicalId: string,
  resourceType: string,
  mask?: MaskerFn
): Promise<void> {
  const startTime = Date.now();
  const transientState: FailedReads = { count: 0 };

  while (Date.now() - startTime < sdkWaitCapMs('AWS::EMR::Cluster', this.maxWaitMs)) {
    let cluster: Cluster | undefined;
    try {
      cluster = await this.describeForPoll(clusterId, transientState);
    } catch (error) {
      if (error instanceof InvalidRequestException) return;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to poll EMR Cluster ${clusterId} termination: ${text}`,
            resourceType,
            logicalId,
            clusterId,
            cause
          )
      );
    }

    const state = cluster?.Status?.State;
    if (state && TERMINAL_STATES.has(state)) {
      if (state === 'TERMINATED_WITH_ERRORS') {
        // AWS reason text names role ARNs and the account id: code at warn, text only at debug.
        const m = maskerOrIdentity(mask);
        const head = `EMR Cluster ${clusterId} terminated with errors: `;
        const stateReason = cluster?.Status?.StateChangeReason;
        const reason = describeAwsStatusReason(
          { code: stateReason?.Code, message: stateReason?.Message },
          'no state-change reason reported'
        );
        if (reason.redacted) this.logger.debug(m(`${head}${m(reason.detail)}`));
        this.logger.warn(
          m(`${head}${m(reason.summary)} (the cluster is gone and no longer bills)`)
        );
      }
      return;
    }

    this.logger.debug(
      `EMR Cluster ${clusterId} state: ${state ?? 'unknown'}, waiting for termination...`
    );
    await deadlineSleep(this.pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for EMR Cluster ${clusterId} termination (${Math.round(sdkWaitCapMs('AWS::EMR::Cluster', this.maxWaitMs) / 60000)} min) — verify and terminate it manually to stop billing`,
    resourceType,
    logicalId,
    clusterId
  );
}
