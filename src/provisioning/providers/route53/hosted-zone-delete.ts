import type { Route53Provider } from '../route53-provider.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  DeleteHostedZoneCommand,
  GetHostedZoneCommand,
  type GetHostedZoneCommandOutput,
  UpdateHostedZoneFeaturesCommand,
} from '@aws-sdk/client-route-53';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export async function deleteHostedZone(
  this: Route53Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Route 53 hosted zone ${logicalId}: ${physicalId}`);
  const progress: DeleteProgress = { stripped: false };

  let changeId: string | undefined;
  try {
    await this.deleteQueryLoggingConfigForZone(physicalId, logicalId, progress);

    // AWS rejects DeleteHostedZone unless Accelerated Recovery is DISABLED.
    await this.ensureAcceleratedRecoveryDisabledForDelete(physicalId, logicalId, progress);

    changeId = changeIdOf(
      await this.getClient().send(new DeleteHostedZoneCommand({ Id: physicalId }))
    );
    this.logger.debug(`Successfully deleted hosted zone ${logicalId}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'NoSuchHostedZone') {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Hosted zone ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure =
      error instanceof ProvisioningError
        ? error
        : this.wrapDeleteError(
            context?.maskSecrets,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to delete hosted zone ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                physicalId,
                cause
              )
          );
    throw progress.stripped ? markDeleteStarted(failure) : failure;
  }

  await waitForRoute53ChangeInsync(
    this.getClient(),
    changeId,
    `hosted zone ${logicalId} deletion`,
    createMaskedLogSinks(this.logger, context?.maskSecrets)
  );
}

/**
 * The *_HOSTED_ZONE_LOCKED states are transient: wait through them. AWS rejects a disable while
 * ENABLING.
 */
export async function ensureAcceleratedRecoveryDisabledForDelete(
  this: Route53Provider,
  physicalId: string,
  logicalId: string,
  progress: DeleteProgress
): Promise<void> {
  const client = this.getClient();
  const pollIntervalMs = Number.parseInt(
    process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] ?? '15000',
    10
  );
  const timeoutMs = sdkWaitCapMs(
    'AWS::Route53::HostedZone',
    Number.parseInt(process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] ?? '600000', 10)
  );

  const readStatus = async (): Promise<string | undefined> => {
    try {
      const resp = await client.send(new GetHostedZoneCommand({ Id: physicalId }));
      return resp.HostedZone?.Features?.AcceleratedRecoveryStatus;
    } catch (err) {
      if (err instanceof Error && err.name === 'NoSuchHostedZone') return undefined;
      throw err;
    }
  };

  const deadline = Date.now() + timeoutMs;

  const TERMINAL_FAILED = new Set<string>(['ENABLE_FAILED', 'DISABLE_FAILED']);

  const waitFor = async (
    targets: ReadonlySet<string>,
    label: string
  ): Promise<string | undefined> => {
    const reads = waitReads(this.logger, `Hosted zone ${physicalId}`, 'ends-on-interrupt');
    while (Date.now() < deadline) {
      const read = await reads.answer(readStatus);
      const status = read?.value;
      if (read && (status === undefined || targets.has(status))) return status;
      if (status !== undefined && TERMINAL_FAILED.has(status)) {
        throw new ProvisioningError(
          `Cannot delete hosted zone ${logicalId} (${physicalId}): AcceleratedRecoveryStatus transitioned to '${status}' while waiting for ${label} — operator must resolve before destroy can proceed`,
          'AWS::Route53::HostedZone',
          logicalId,
          physicalId
        );
      }
      this.logger.debug(
        `Polling AcceleratedRecoveryStatus for ${physicalId}: ${status} (waiting for ${label}, will re-poll in ~${pollIntervalMs}ms)`
      );
      const sliceEnd = Math.min(Date.now() + pollIntervalMs, deadline);
      while (Date.now() < sliceEnd) {
        const tick = Math.min(1000, sliceEnd - Date.now());
        if (tick <= 0) break;
        await deadlineSleep(tick);
      }
    }
    // The message holds pasteable commands: show logical id and zone id only when plain.
    throw new ProvisioningError(
      `Timed out after ${timeoutMs}ms waiting for AcceleratedRecoveryStatus to reach ${label} on hosted zone ${logicalIdShown(logicalId)} ${isPlainImportValue(physicalId) ? `(${physicalId})` : VALUE_NOT_SHOWN}${reads.note()}; re-run ${proseQuoted(cdkdRemedy('cdkd state destroy'), '`')} or disable manually via ${pasteableAwsCommand()`aws route53 update-hosted-zone-features --hosted-zone-id ${physicalId} --no-enable-accelerated-recovery`.render()}`,
      'AWS::Route53::HostedZone',
      logicalId,
      physicalId
    );
  };

  let current = await readStatus();
  if (current === undefined || current === 'DISABLED') return;

  if (TERMINAL_FAILED.has(current)) {
    throw new ProvisioningError(
      `Cannot delete hosted zone ${logicalId} (${physicalId}): AcceleratedRecoveryStatus is '${current}' — operator must resolve before destroy can proceed`,
      'AWS::Route53::HostedZone',
      logicalId,
      physicalId
    );
  }

  if (current === 'ENABLING' || current === 'ENABLING_HOSTED_ZONE_LOCKED') {
    this.logger.debug(
      `Hosted zone ${physicalId} is ${current} (an enabling phase); waiting for it to settle before issuing disable`
    );
    current = await waitFor(new Set(['ENABLED', 'DISABLED']), 'ENABLED or DISABLED');
    if (current === undefined || current === 'DISABLED') return;
  }

  if (current === 'ENABLED') {
    this.logger.debug(
      `Hosted zone ${physicalId} is ENABLED; issuing UpdateHostedZoneFeatures(false) before delete`
    );
    await client.send(
      new UpdateHostedZoneFeaturesCommand({
        HostedZoneId: physicalId,
        EnableAcceleratedRecovery: false,
      })
    );
    progress.stripped = true;
  } else if (current === 'DISABLING' || current === 'DISABLING_HOSTED_ZONE_LOCKED') {
    this.logger.debug(
      `Hosted zone ${physicalId} AcceleratedRecovery is already ${current} (a disabling phase); waiting for settle`
    );
  }

  const settled = await waitFor(new Set(['DISABLED']), 'DISABLED');
  this.logger.debug(
    `Hosted zone ${physicalId} AcceleratedRecoveryStatus settled to ${settled ?? 'undefined (zone gone)'}`
  );
}

export async function waitForAcceleratedRecoveryFeatureSettled(
  this: Route53Provider,
  zoneId: string,
  logicalId: string,
  resourceType: string,
  enabled: boolean,
  freshZone = false
): Promise<void> {
  const verb = enabled ? 'enable' : 'disable';
  await this.waitForAcceleratedRecoveryMutable(zoneId, logicalId, resourceType, {
    blocked: `the hosted zone ${logicalId} can be deployed`,
    retry: `after the ${verb} of Accelerated Recovery (hosted zone ${logicalId}); re-run the deploy once the transition settles`,
    settledAt: enabled ? 'ENABLED' : 'DISABLED',
    freshZone,
  });
}

/**
 * Route 53 refuses record changes while Accelerated Recovery transitions. Do not disable it here;
 * only wait.
 */
export async function waitForAcceleratedRecoveryMutable(
  this: Route53Provider,
  zoneId: string,
  logicalId: string,
  resourceType: string,
  purpose: {
    blocked: string;
    retry: string;
    settledAt?: 'ENABLED' | 'DISABLED';
    freshZone?: boolean;
  } = {
    blocked: `the record set ${logicalId} can be deleted`,
    retry: `(record set ${logicalId}); re-run the destroy once the transition settles`,
  }
): Promise<void> {
  const client = this.getClient();
  const parsedInterval = Number.parseInt(
    process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] ?? '15000',
    10
  );
  const pollIntervalMs =
    Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval : 15000;
  const parsedTimeout = Number.parseInt(
    process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] ?? '600000',
    10
  );
  const timeoutMs = sdkWaitCapMs(
    'AWS::Route53::HostedZone',
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 600000
  );
  const deadline = Date.now() + timeoutMs;
  // Fail only on this direction's *_FAILED. After a change to an existing zone, wait for a
  // transition first: early reads can show a stale pre-call failure.
  const TERMINAL_FAILED = new Set<string>(
    purpose.settledAt === 'ENABLED'
      ? ['ENABLE_FAILED']
      : purpose.settledAt === 'DISABLED'
        ? ['DISABLE_FAILED']
        : ['ENABLE_FAILED', 'DISABLE_FAILED']
  );
  const MUTABLE = new Set<string>(
    purpose.settledAt !== undefined ? [purpose.settledAt] : ['ENABLED', 'DISABLED']
  );
  let sawTransition = purpose.settledAt === undefined || purpose.freshZone === true;
  let lastStatus: string | undefined;

  const reads = waitReads(this.logger, `Hosted zone ${zoneId}`, 'ends-on-interrupt');
  while (Date.now() < deadline) {
    let status: string | undefined;
    let resp: GetHostedZoneCommandOutput | undefined;
    try {
      resp = await reads.next(() => client.send(new GetHostedZoneCommand({ Id: zoneId })));
      status = resp?.HostedZone?.Features?.AcceleratedRecoveryStatus;
    } catch (err) {
      if (
        err instanceof Error &&
        err.name === 'NoSuchHostedZone' &&
        purpose.settledAt === undefined
      ) {
        return;
      }
      throw err;
    }
    if (resp === undefined) {
      status = lastStatus;
    } else if (status === undefined) {
      if (purpose.settledAt !== 'ENABLED') return;
    } else if (MUTABLE.has(status)) {
      return;
    }
    lastStatus = status;
    if (status?.includes('ING') === true) sawTransition = true;
    if (status !== undefined && sawTransition && TERMINAL_FAILED.has(status)) {
      throw new ProvisioningError(
        `Cannot mutate hosted zone ${zoneId}: AcceleratedRecoveryStatus is '${status}' — operator must resolve before ${purpose.blocked}`,
        resourceType,
        logicalId,
        zoneId
      );
    }
    this.logger.debug(
      `Polling AcceleratedRecoveryStatus for ${zoneId}: ${status} (waiting for a mutable state, will re-poll in ~${pollIntervalMs}ms)`
    );
    const sliceEnd = Math.min(Date.now() + pollIntervalMs, deadline);
    while (Date.now() < sliceEnd) {
      const tick = Math.min(1000, sliceEnd - Date.now());
      if (tick <= 0) break;
      await deadlineSleep(tick);
    }
  }
  throw new ProvisioningError(
    `Timed out after ${timeoutMs}ms waiting for AcceleratedRecoveryStatus to reach a mutable state on hosted zone ${zoneId} ${purpose.retry}${purpose.settledAt !== undefined ? ` (last status: ${lastStatus ?? 'none'})` : ''}${reads.note()}`,
    resourceType,
    logicalId,
    zoneId
  );
}
