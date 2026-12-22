import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import { shownId, DEPENDENCY_MISSING_CLASS } from './shared.js';
import {
  UpdateDistributionCommand,
  DeleteDistributionCommand,
  GetDistributionCommand,
  GetDistributionConfigCommand,
  NoSuchDistribution,
} from '@aws-sdk/client-cloudfront';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markDeleteStarted } from '../../delete-started.js';
import { markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { resolvedResourceTimeoutMs } from '../../resource-timeout-registry.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { logicalIdShown } from '../../composite-id.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export async function deleteImpl(
  this: CloudFrontDistributionProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting CloudFront Distribution ${logicalId}: ${physicalId}`);
  // Set once the disable is accepted, so a refused DeleteDistribution is never read as a whole
  // (serving) survivor.
  let stripped = false;

  try {
    let etag: string;
    let config;
    try {
      const getConfigResponse = await this.cloudFrontClient.send(
        new GetDistributionConfigCommand({ Id: physicalId })
      );
      etag = getConfigResponse.ETag!;
      config = getConfigResponse.DistributionConfig!;
    } catch (error) {
      if (error instanceof NoSuchDistribution) {
        const clientRegion = await this.cloudFrontClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Distribution ${physicalId} does not exist, skipping deletion`);
        return;
      }
      throw error;
    }

    if (config.Enabled) {
      this.logger.debug(`Disabling CloudFront Distribution ${physicalId} before deletion`);
      config.Enabled = false;

      const updateResponse = await this.cloudFrontClient.send(
        new UpdateDistributionCommand({
          Id: physicalId,
          IfMatch: etag,
          DistributionConfig: config,
        })
      );
      stripped = true;
      etag = updateResponse.ETag!;

      // Check Enabled=false as well as Deployed: GetDistribution can briefly return the old
      // (Enabled=true, Deployed) snapshot.
      const disabled = await this.waitForDistributionStable(physicalId, false);
      if (!disabled) {
        this.logger.warn(
          `Distribution ${shownId(physicalId)} disable did not settle (Deployed + disabled) within the wait budget; attempting delete anyway. ` +
            `If it fails with DistributionNotDisabled, retry the destroy or raise the budget with --resource-timeout AWS::CloudFront::Distribution=${commandHole('duration')}.`
        );
      }

      const refreshResponse = await this.cloudFrontClient.send(
        new GetDistributionConfigCommand({ Id: physicalId })
      );
      etag = refreshResponse.ETag!;
    } else {
      // Enabled=false may still be propagating (Status InProgress), and DeleteDistribution rejects
      // until Deployed.
      const settled = await this.waitForDistributionStable(physicalId, false);
      if (!settled) {
        this.logger.warn(
          `Distribution ${shownId(physicalId)} is disabled but its propagation did not settle (Deployed) within the wait budget; attempting delete anyway. ` +
            `If it fails with DistributionNotDisabled, retry the destroy or raise the budget with --resource-timeout AWS::CloudFront::Distribution=${commandHole('duration')}.`
        );
      }

      const refreshResponse = await this.cloudFrontClient.send(
        new GetDistributionConfigCommand({ Id: physicalId })
      );
      etag = refreshResponse.ETag!;
    }

    await this.cloudFrontClient.send(
      new DeleteDistributionCommand({
        Id: physicalId,
        IfMatch: etag,
      })
    );

    this.logger.debug(`Successfully deleted CloudFront Distribution ${logicalId}`);
  } catch (error) {
    if (error instanceof NoSuchDistribution) {
      const clientRegion = await this.cloudFrontClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Distribution ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete CloudFront Distribution ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // A missing-entity error here names a dependency, not this distribution: mark not gone, or a
    // live distribution's record is dropped.
    if (error instanceof Error && DEPENDENCY_MISSING_CLASS.test(error.name)) {
      markNotGone(failure);
    }
    throw stripped ? markDeleteStarted(failure) : failure;
  }
}

/**
 * No wait for Deployed by default, unlike CloudFormation (deliberate): every GetAtt value is
 * already final. --full-wait opts in.
 */
export async function settleDistribution(
  this: CloudFrontDistributionProvider,
  logicalId: string,
  distributionId: string
): Promise<void> {
  if (process.env['CDKD_FULL_WAIT'] === 'true') {
    this.logger.debug(`Waiting for Distribution ${distributionId} to reach Deployed status...`);
    const stable = await this.waitForDistributionStable(distributionId);
    if (!stable) {
      // Warn, don't fail: a timeout only means slow propagation, and auto-rollback would delete a
      // healthy distribution.
      this.logger.warn(
        `CloudFront Distribution ${logicalIdShown(logicalId)} ${isPlainImportValue(distributionId) ? `(${distributionId})` : VALUE_NOT_SHOWN} did not reach Deployed within the wait budget; continuing (propagation finishes in the background). ` +
          `To wait manually: ${pasteableAwsCommand()`aws cloudfront wait distribution-deployed --id ${distributionId}`.render()}. ` +
          `Raise the budget with --resource-timeout AWS::CloudFront::Distribution=${commandHole('duration')}.`
      );
    }
    return;
  }

  // Mention --full-wait only if the command declares it: `cdkd drift --revert` also reaches this
  // and does not.
  const fullWaitHint =
    process.env['CDKD_WAIT_FLAGS_AVAILABLE'] === 'true' ? '; pass --full-wait to wait' : '';
  this.logger.info(
    `CloudFront Distribution ${logicalIdShown(logicalId)} accepted (not waiting for Deployed${fullWaitHint}). ` +
      `To wait manually: ${pasteableAwsCommand()`aws cloudfront wait distribution-deployed --id ${distributionId}`.render()}`
  );
}

/**
 * Returns true when stable or interrupted by SIGINT (no timeout warning), false on budget
 * exhaustion.
 */
export async function waitForDistributionStable(
  this: CloudFrontDistributionProvider,
  distributionId: string,
  expectedEnabled?: boolean
): Promise<boolean> {
  const budgetMs = Math.max(
    20 * 60 * 1000,
    resolvedResourceTimeoutMs('AWS::CloudFront::Distribution') ?? 0
  );
  const deadline = Date.now() + budgetMs;
  let delay = 5000;
  const maxDelay = 10000;
  let interrupted = false;

  const sigintHandler = () => {
    interrupted = true;
  };
  process.on('SIGINT', sigintHandler);

  try {
    while (Date.now() < deadline) {
      if (interrupted) {
        this.logger.debug(`Distribution ${distributionId} wait interrupted by SIGINT, proceeding`);
        return true;
      }

      let response;
      try {
        response = await this.cloudFrontClient.send(
          new GetDistributionCommand({ Id: distributionId })
        );
      } catch (error) {
        // Only NoSuchDistribution may escape: any other throw would fail a mutation that already
        // succeeded and can orphan a created distribution.
        if (error instanceof NoSuchDistribution) throw error;
        this.logger.debug(
          `Distribution ${distributionId} status read failed (${describeAwsFailure(error).detail}); retrying`
        );
      }

      if (response) {
        const status = response.Distribution?.Status;
        const enabled = response.Distribution?.DistributionConfig?.Enabled;

        const enabledMatches = expectedEnabled === undefined || enabled === expectedEnabled;

        if (status === 'Deployed' && enabledMatches) {
          this.logger.debug(
            `Distribution ${distributionId} is stable (Status=Deployed, Enabled=${enabled})`
          );
          return true;
        }

        this.logger.debug(
          `Distribution ${distributionId} status: ${status}, enabled: ${enabled}` +
            (expectedEnabled === undefined ? '' : ` (waiting for Enabled=${expectedEnabled})`)
        );
      }

      const sleepEnd = Date.now() + delay;
      while (Date.now() < sleepEnd && !interrupted) {
        await deadlineSleep(1000);
      }
      delay = Math.min(delay * 1.5, maxDelay);
    }

    if (interrupted) {
      this.logger.debug(`Distribution ${distributionId} wait interrupted by SIGINT, proceeding`);
      return true;
    }

    this.logger.debug(
      `Distribution ${distributionId} did not reach stable state within timeout, proceeding with next step`
    );
    return false;
  } finally {
    process.removeListener('SIGINT', sigintHandler);
  }
}
