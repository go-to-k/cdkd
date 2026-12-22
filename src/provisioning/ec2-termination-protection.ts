import {
  DescribeInstanceAttributeCommand,
  ModifyInstanceAttributeCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import type { Logger } from '../types/config.js';
import {
  observeThenDisableProtection,
  type ProtectionFlipRecord,
  type ProtectionGuardSite,
} from './providers/deletion-protection-compensation.js';
import { pasteableAwsCommand } from './replacement-protection-advice.js';

type DebugLogger = { debug(message: string): void };

/**
 * The DisableApiTermination flip-off propagates late (terminate can 400 for ~25s), so callers
 * re-flip and retry the delete.
 */

export const TERMINATION_PROTECTION_MAX_ATTEMPTS = 5;

export async function disableInstanceApiTermination(
  client: EC2Client,
  instanceId: string,
  logger: DebugLogger
): Promise<boolean> {
  try {
    await client.send(
      new ModifyInstanceAttributeCommand({
        InstanceId: instanceId,
        DisableApiTermination: { Value: false },
      })
    );
    logger.debug(`Disabled DisableApiTermination on EC2 Instance ${instanceId} before deletion`);
    return true;
  } catch (flipError) {
    logger.debug(
      `Could not disable DisableApiTermination on ${instanceId}: ${describeAwsFailure(flipError).detail}`
    );
    return false;
  }
}

export function isTerminationProtectionPropagationError(message: string): boolean {
  return /may not be terminated|disableApiTermination/i.test(message);
}

export async function observeThenDisableInstanceApiTermination(
  client: EC2Client,
  instanceId: string,
  flip: ProtectionFlipRecord,
  logger: Logger
): Promise<boolean> {
  let observedOn = false;
  try {
    await observeThenDisableProtection({
      flip,
      logger,
      physicalId: instanceId,
      guardName: 'DisableApiTermination',
      observe: async () => {
        const response = await client.send(
          new DescribeInstanceAttributeCommand({
            InstanceId: instanceId,
            Attribute: 'disableApiTermination',
          })
        );
        observedOn = response.DisableApiTermination?.Value === true;
        return observedOn;
      },
      disable: async () => {
        if (!(await disableInstanceApiTermination(client, instanceId, logger))) {
          throw new Error('the DisableApiTermination flip-off was not accepted');
        }
      },
    });
  } catch {
    // The flip-off was not accepted: nothing recorded, the delete proceeds.
  }
  return observedOn;
}

export async function reDisableInstanceApiTermination(
  client: EC2Client,
  instanceId: string,
  flip: ProtectionFlipRecord,
  observedOn: boolean,
  logger: Logger
): Promise<void> {
  if ((await disableInstanceApiTermination(client, instanceId, logger)) && observedOn) {
    flip.flippedOffByThisRun = true;
  }
}

export async function reEnableInstanceApiTermination(
  client: EC2Client,
  instanceId: string
): Promise<void> {
  await client.send(
    new ModifyInstanceAttributeCommand({
      InstanceId: instanceId,
      DisableApiTermination: { Value: true },
    })
  );
}

export function ec2InstanceProtectionSite(
  instanceId: string,
  region: string | undefined
): ProtectionGuardSite {
  return {
    subject: 'EC2 Instance',
    guardName: 'DisableApiTermination',
    noun: 'instance',
    isNotFound: (error) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'InvalidInstanceID.NotFound',
    notFoundMeaning:
      'EC2 answered InvalidInstanceID.NotFound. That most commonly means the instance is ' +
      'gone, and it can also mean it is not in this region or account.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const restore = aws`aws ec2 modify-instance-attribute --instance-id ${instanceId}${regionArg} --disable-api-termination`;
      return {
        check:
          aws`aws ec2 describe-instance-attribute --instance-id ${instanceId}${regionArg} --attribute disableApiTermination`.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
  };
}
