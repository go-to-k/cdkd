import { Command, Option } from 'commander';
import {
  commonOptions,
  regionOption,
  stateOptions,
  stackOptions,
  parseStackRegion,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { withErrorHandling, CdkdError } from '../../utils/error-handler.js';
import {
  UNRENDERABLE,
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../../utils/display-safe.js';
import { LockManager } from '../../state/lock-manager.js';
import { ledgerForStack } from '../../provisioning/providers/create-token-ledger.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { setAwsClients, AwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
  stackRegionResolver,
} from '../region-options.js';
import { resolveStateBucketWithDefault } from '../config-loader.js';

async function forceUnlockCommand(
  stackArgs: string[],
  options: {
    stateBucket?: string;
    statePrefix: string;
    stack?: string;
    stackRegion?: string;
    region?: string;
    profile?: string;
    roleArn?: string;
    verbose: boolean;
  }
): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const stackPatterns = stackArgs.length > 0 ? stackArgs : options.stack ? [options.stack] : [];
  if (stackPatterns.length === 0) {
    throw new Error('Stack name is required. Usage: cdkd force-unlock <stack-name>');
  }

  const awsClients = new AwsClients({
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;
  const stateBucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );

  const failures: string[] = [];

  try {
    const stateConfig = {
      bucket: stateBucket,
      prefix: options.statePrefix,
    };
    const lockManager = new LockManager(awsClients.s3, stateConfig);
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig);
    const regionForLock = stackRegionResolver({
      effective: effectiveRegion,
      probe: {
        stateExistsOwnedBy: async (name, r, regionlessOwner) =>
          (await lockManager.isLocked(name, r)) ||
          (await stateBackend.stateExistsOwnedBy(name, r, regionlessOwner)),
      },
      logger,
    });

    for (const stackName of stackPatterns) {
      let regionsToTry: (string | undefined)[];
      if (options.stackRegion) {
        regionsToTry = [options.stackRegion];
      } else {
        const refs = await stateBackend.listStacks();
        const matched = refs.filter((r) => r.stackName === stackName);
        if (matched.length === 0) {
          // An inferred region yields to a lock written under the old us-east-1 default, or the
          // unlock misses it.
          regionsToTry = [await regionForLock(stackName)];
        } else {
          regionsToTry = matched.map((r) => r.region);
        }
      }

      for (const r of regionsToTry) {
        const where = r
          ? `${displayStackName(stackName)} (${displayIdent(r)})`
          : `${displayStackName(stackName)} (legacy lock key)`;
        logger.info(`Force-unlocking stack: ${where}`);
        try {
          // Record the lease horizon in the create-token ledger BEFORE the lock goes; a failed
          // write is retried once and never blocks the delete.
          let ledgerError: unknown;
          let recorded = false;
          await lockManager.forceReleaseLock(stackName, r, async (horizon) => {
            if (r === undefined) return;
            const ledger = ledgerForStack(stateBackend, stackName, r);
            for (let attempt = 0; attempt < 2 && !recorded; attempt++) {
              try {
                await ledger.noteAbandoned(horizon);
                recorded = true;
              } catch (error) {
                ledgerError = error;
              }
            }
          });
          logger.info(`✓ Lock released for stack: ${where}`);
          if (!recorded && ledgerError !== undefined) {
            logger.warn(
              safeMsg`Lock released, but the create-token ledger of ${where} could not record when the ` +
                safeMsg`abandoned run stopped: ${describeAwsFailure(ledgerError).summary}. ` +
                `A later deploy may take back a resource of those names that another deployment ` +
                `creates.`
            );
          }
        } catch (error) {
          const message = describeAwsFailure(error).detail;
          if (message.includes('No lock found') || message.includes('NoSuchKey')) {
            logger.info(`No lock found for stack: ${where}`);
          } else {
            const detail = displaySafe(message, { asciiOnly: true }) || UNRENDERABLE;
            logger.error(`Failed to unlock stack ${where}: ${detail}`);
            failures.push(`${where}: ${detail}`);
          }
        }
      }
    }
  } finally {
    awsClients.destroy();
  }

  if (failures.length > 0) {
    throw new CdkdError(
      `Failed to release ${failures.length} lock(s):\n` +
        failures.map((f) => `  - ${f}`).join('\n'),
      'FORCE_UNLOCK_FAILED'
    );
  }
}

export function createForceUnlockCommand(): Command {
  const cmd = new Command('force-unlock')
    .description('Force-release a stale lock on a stack')
    .argument('[stacks...]', 'Stack name(s) to unlock')
    .addOption(
      new Option(
        '--stack-region <region>',
        'Stack region whose lock to release (use when the same stack name has locks in multiple regions). ' +
          'Defaults to all regions where the stack has state.'
      ).argParser(parseStackRegion)
    )
    .action(withErrorHandling(forceUnlockCommand));

  [...commonOptions, ...stateOptions, ...stackOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
