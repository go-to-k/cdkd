import {
  RunInstancesCommand,
  TerminateInstancesCommand,
  DescribeInstancesCommand,
  AssociateIamInstanceProfileCommand,
  DescribeIamInstanceProfileAssociationsCommand,
  ModifyInstanceAttributeCommand,
  waitUntilInstanceRunning,
  type DescribeInstancesCommandOutput,
  type _InstanceType,
} from '@aws-sdk/client-ec2';
import { sdkWaitCapMs, sdkWaiterSeconds } from '../../resource-timeout-registry.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { coerceCfnBoolean, replayWarn, requireConfigString } from '../../config-shape.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { pasteableAwsCommand, WITHHELD_AWS_COMMAND } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { deferReadiness } from '../../deferred-readiness.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  continueAfterDeadline,
  deadlineWaiterConfig,
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { waitReads } from '../../status-read-again.js';
import {
  INSTANCE_STATE_POLL_MS,
  INSTANCE_STATE_WAIT_CAP_MS,
  describedInstanceAttributes,
  instanceSsmAssociationEntries,
  instanceVolumeEntries,
  isRecordedStandIn,
} from './instance-support.js';
import type { EC2Provider } from '../ec2-provider.js';

/** Must make no AWS call: replacement runs it before terminating the old instance. */
export function createInstancePreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
) {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const fromLaunchTemplate = properties['LaunchTemplate'] != null;
  const imageId = properties['ImageId'] as string | undefined;
  if (!imageId && !fromLaunchTemplate) {
    throw new ProvisioningError(
      `ImageId is required for EC2 Instance ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const instanceType =
    fromLaunchTemplate && properties['InstanceType'] === undefined
      ? undefined
      : requireConfigString(
          properties['InstanceType'],
          't3.micro',
          'AWS::EC2::Instance InstanceType',
          replayWarn(this.logger, context)
        );

  const blockDeviceMappings = this.buildBlockDeviceMappings(
    properties,
    logicalId,
    replayWarn(this.logger, context).onUnusable
  );
  const launchOnlyOptions = this.buildLaunchOnlyInstanceOptions(
    properties,
    resourceType,
    logicalId
  );

  // A replayed state record can hold a stand-in (unresolved reference or redaction mask), which
  // must never be sent.
  let ssmAssociations = instanceSsmAssociationEntries(properties['SsmAssociations']);
  let skippedSsmAssociations = false;
  if (ssmAssociations.length > 0 && isRecordedStandIn(properties['SsmAssociations'])) {
    if (context?.replayingState !== true) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType}.SsmAssociations holds a recorded stand-in (an unresolved {{resolve:...}} reference or the redaction mask), not a value cdkd can send. The instance ${logicalId} was not launched; deploy from the template so the value resolves.`,
          resourceType,
          logicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the state being restored records SsmAssociations with a stand-in parameter (an unresolved {{resolve:...}} reference or the redaction mask), so the instance is launched without its SSM association; deploy from the template to create it.`
    );
    ssmAssociations = [];
    skippedSsmAssociations = true;
  }
  return {
    desiredTags,
    imageId,
    instanceType,
    blockDeviceMappings,
    launchOnlyOptions,
    ssmAssociations,
    skippedSsmAssociations,
  };
}

/** The note of the last failed read when AWS answered none within the wait's limit. */
async function describeLaunchedInstance(
  provider: EC2Provider,
  logicalId: string,
  instanceId: string
): Promise<DescribeInstancesCommandOutput | string> {
  const reads = waitReads(provider.logger, `EC2 Instance ${logicalId}`, 'ends-on-interrupt');
  const capAt = Date.now() + sdkWaitCapMs('AWS::EC2::Instance', INSTANCE_STATE_WAIT_CAP_MS);
  for (;;) {
    const response = await reads.next(() =>
      provider.whileLaunchedInstanceNotVisible(logicalId, instanceId, () =>
        provider.ec2Client.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }))
      )
    );
    if (response !== undefined) return response;
    const remaining = Math.min(enclosingDeadlineRemainingMs(), capAt - Date.now());
    if (remaining <= 0) return reads.note();
    const slept = await sleepWithinDeadline(Math.min(INSTANCE_STATE_POLL_MS, remaining), (ms) =>
      provider.sleep(ms)
    );
    if (!slept) return reads.note();
  }
}

export async function createInstance(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating EC2 Instance ${logicalId}`);
  const {
    desiredTags,
    imageId,
    instanceType,
    blockDeviceMappings,
    launchOnlyOptions,
    ssmAssociations,
    skippedSsmAssociations,
  } = this.createInstancePreflight(logicalId, resourceType, properties, context);

  let leftBehindId: string | undefined;
  let volumeAttachIssued = false;
  let createdAssociationId: string | undefined;
  try {
    const securityGroupIds = properties['SecurityGroupIds'] as string[] | undefined;
    const securityGroups = properties['SecurityGroups'] as string[] | undefined;
    const iamInstanceProfile = this.normalizeIamInstanceProfile(properties['IamInstanceProfile']);

    const networkInterfaces = this.buildNetworkInterfaces(properties);

    // Release the token only once termination is accepted or create succeeded: EC2 replays it ~24h,
    // even for a terminated instance.
    const runInstancesToken = acquireIdempotencyToken({
      scope: 'RunInstances',
      logicalId,
    });

    // CloudFormation propagates tags to volumes at launch only, so update() sends nothing for this
    // flag.
    const propagateToVolumes =
      coerceCfnBoolean(properties['PropagateTagsToVolumeOnCreation']) === true;
    const { response, tagsApplied } = await this.sendTaggedCreate(
      logicalId,
      'instance',
      desiredTags,
      (TagSpecifications) =>
        this.ec2Client.send(
          new RunInstancesCommand({
            ...(TagSpecifications && {
              TagSpecifications: propagateToVolumes
                ? [
                    ...TagSpecifications,
                    ...TagSpecifications.map((spec) => ({
                      ...spec,
                      ResourceType: 'volume' as const,
                    })),
                  ]
                : TagSpecifications,
            }),
            ClientToken: runInstancesToken.value,
            ...(imageId && { ImageId: imageId }),
            ...(instanceType !== undefined && { InstanceType: instanceType as _InstanceType }),
            KeyName: (properties['KeyName'] as string) ?? undefined,
            NetworkInterfaces: networkInterfaces,
            SecurityGroupIds: securityGroupIds ?? undefined,
            SecurityGroups: securityGroups ?? undefined,
            SubnetId: (properties['SubnetId'] as string) ?? undefined,
            UserData: (properties['UserData'] as string) ?? undefined,
            MinCount: 1,
            MaxCount: 1,
            IamInstanceProfile: iamInstanceProfile
              ? { Arn: iamInstanceProfile.arn, Name: iamInstanceProfile.name }
              : undefined,
            BlockDeviceMappings: blockDeviceMappings,
            DisableApiTermination: coerceCfnBoolean(properties['DisableApiTermination']),
            EbsOptimized: coerceCfnBoolean(properties['EbsOptimized']),
            Monitoring: this.buildRunInstancesMonitoring(properties),
            MetadataOptions: this.buildMetadataOptions(properties),
            CreditSpecification: this.buildCreditSpecification(properties),
            Placement: this.buildPlacement(properties),
            ...launchOnlyOptions,
          })
        )
    );

    const instance = response.Instances?.[0];
    if (!instance?.InstanceId) {
      throw new Error('No instance ID returned from RunInstances');
    }

    const instanceId = instance.InstanceId;
    let unread: ProvisioningError | undefined;
    // A rollback's re-create records no instance it leaves, so the next one would launch a second.
    const keepsUnread = context?.replayingState !== true;
    reportCreatedResource(logicalId, resourceType, instanceId);

    try {
      // Retry not-found here: applyTags only warns on failure, which would leave the instance
      // untagged.
      if (!tagsApplied)
        await this.applyTags(
          instanceId,
          desiredTags,
          logicalId,
          maskerOrIdentity(context?.maskSecrets),
          (call) => this.whileLaunchedInstanceNotVisible(logicalId, instanceId, call)
        );

      // Volumes and SsmAssociations wait even under --no-wait: a `pending` instance cannot take
      // them.
      const volumes = instanceVolumeEntries(properties['Volumes']);
      const waitsForRunning =
        process.env['CDKD_NO_WAIT'] !== 'true' || volumes.length > 0 || ssmAssociations.length > 0;
      if (waitsForRunning) {
        this.logger.debug(`Waiting for instance ${instanceId} to be running...`);
        await waitUntilInstanceRunning(
          deadlineWaiterConfig({
            client: this.ec2Client,
            maxWaitTime: sdkWaiterSeconds('AWS::EC2::Instance', 300_000, 2),
            minDelay: 2,
            maxDelay: 5,
          }),
          { InstanceIds: [instanceId] }
        );
      } else {
        this.logger.debug(
          `Instance ${instanceId} launched (skipping running-state wait per --no-wait)`
        );
        deferReadiness(logicalId, resourceType, instanceId, (signal) =>
          waitUntilInstanceRunning(
            deadlineWaiterConfig(
              {
                client: this.ec2Client,
                maxWaitTime: sdkWaiterSeconds('AWS::EC2::Instance', 300_000, 2),
                minDelay: 2,
                maxDelay: 5,
              },
              signal
            ),
            { InstanceIds: [instanceId] }
          )
        );
      }

      // RunInstances can silently launch without a profile while a new one propagates; a `pending`
      // instance cannot be associated.
      if (iamInstanceProfile) {
        if (!waitsForRunning) {
          const aws = pasteableAwsCommand(context?.maskSecrets);
          const profileRef = iamInstanceProfile.arn ?? iamInstanceProfile.name ?? '';
          // cdkd-profile-display: a DIFFERENT SUBJECT that shares the word.
          // `profileRef` is an `AWS::IAM::InstanceProfile` name or ARN out of
          // the user's own CloudFormation template, not the `--profile <name>`
          // CLI argument go-to-k/cdkd#3377 is about. It reaches this line
          // through the same template-rendering path every other resource
          // property does, and is governed by that path's rules rather than
          // by the CLI-argument ones.
          this.logger.warn(
            `Skipped the IAM instance profile association check for ${logicalId} (${instanceId}) ` +
              `because --no-wait leaves the instance in 'pending', where AssociateIamInstanceProfile ` +
              `is rejected. RunInstances associates the profile asynchronously and can complete with ` +
              `NO profile attached when the profile was created moments earlier. Verify with: ` +
              `${aws`aws ec2 describe-iam-instance-profile-associations --filters Name=instance-id,Values=${instanceId}`.render()}` +
              ` — and if it is missing, re-associate with: ` +
              // A `,` inside shorthand Arn=<value> starts another CLI key, so withhold the
              // command.
              (profileRef.includes(',')
                ? WITHHELD_AWS_COMMAND
                : aws`aws ec2 associate-iam-instance-profile --instance-id ${instanceId} --iam-instance-profile ${iamInstanceProfile.arn ? aws`Arn=${profileRef}` : aws`Name=${profileRef}`}`.render())
          );
        } else {
          await this.ensureIamInstanceProfileAssociated(
            instanceId,
            iamInstanceProfile.arn,
            iamInstanceProfile.name,
            logicalId
          );
        }
      }

      if (coerceCfnBoolean(properties['SourceDestCheck']) === false) {
        await this.whileLaunchedInstanceNotVisible(logicalId, instanceId, () =>
          this.ec2Client.send(
            new ModifyInstanceAttributeCommand({
              InstanceId: instanceId,
              SourceDestCheck: { Value: false },
            })
          )
        );
      }

      for (const volume of volumes) {
        throwIfDeadlineExpired();
        await this.attachInstanceVolume(logicalId, instanceId, resourceType, volume, () => {
          volumeAttachIssued = true;
        });
      }

      for (const entry of ssmAssociations) {
        createdAssociationId = await this.createInstanceSsmAssociation(
          logicalId,
          instanceId,
          entry,
          maskerOrIdentity(context?.maskSecrets),
          true
        );
      }

      const describeResponse = await describeLaunchedInstance(this, logicalId, instanceId);
      if (typeof describeResponse === 'string') {
        unread = markNonRetryable(
          new ProvisioningError(
            safeMsg`EC2 Instance ${logicalId} (${instanceId}) was launched, but cdkd could not read it back${describeResponse}.${keepsUnread ? ' The instance was left running.' : ''}`,
            resourceType,
            logicalId,
            instanceId
          )
        );
        throw unread;
      }
      const runningInstance = describeResponse.Reservations?.[0]?.Instances?.[0];

      if (propagateToVolumes && !tagsApplied && desiredTags.length > 0) {
        // CloudFormation propagates tags only to launch-created volumes, not to declared Volumes.
        const declaredVolumeIds = new Set(volumes.map((v) => v.VolumeId));
        const volumeIds = (runningInstance?.BlockDeviceMappings ?? [])
          .map((m) => m.Ebs?.VolumeId)
          .filter(
            (id): id is string => typeof id === 'string' && id !== '' && !declaredVolumeIds.has(id)
          );
        if (volumeIds.length === 0) {
          this.logger.warn(
            safeMsg`${logicalId}: PropagateTagsToVolumeOnCreation is set, but the launch went out without tags (the tagged RunInstances was refused) and DescribeInstances reported no attached volume for ${instanceId} yet (under --no-wait the instance may still be pending), so its volumes were not tagged. Tag them with ec2:CreateTags once they are attached.`
          );
        }
        for (const volumeId of volumeIds) {
          throwIfDeadlineExpired();
          await this.applyTags(
            volumeId,
            desiredTags,
            logicalId,
            maskerOrIdentity(context?.maskSecrets)
          );
        }
      }

      const attributes = describedInstanceAttributes(instanceId, runningInstance, {
        waited: waitsForRunning,
      });

      this.logger.debug(`Successfully created EC2 Instance ${logicalId}: ${instanceId}`);

      runInstancesToken.release();
      if (skippedSsmAssociations) {
        const { SsmAssociations: _skipped, ...effectiveProperties } = properties;
        return { physicalId: instanceId, attributes, effectiveProperties };
      }
      return { physicalId: instanceId, attributes };
    } catch (innerError) {
      if (unread !== undefined && keepsUnread) {
        // Nothing is wrong with the instance: rollback takes it, or the user keeps it.
        leftBehindId = instanceId;
        throw innerError;
      }
      if (createdAssociationId !== undefined) {
        try {
          await continueAfterDeadline(() => this.deleteSsmAssociationById(createdAssociationId!));
        } catch (associationError) {
          const head = `Could not delete the SSM association ${createdAssociationId} of the partially-created EC2 Instance ${logicalId} (${instanceId}): `;
          this.logger.warn(
            safeMsg`${head}${this.warnFailureSentence(head, associationError, maskerOrIdentity(context?.maskSecrets))}`
          );
        }
      }
      try {
        await continueAfterDeadline(() =>
          this.ec2Client.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }))
        );
        // An attached volume stays `in-use` until termination finishes, blocking rollback from
        // deleting it.
        const terminated = volumeAttachIssued
          ? await continueAfterDeadline(() =>
              this.waitForFailedLaunchTerminated(logicalId, instanceId)
            )
          : undefined;
        if (terminated !== undefined && terminated !== 'terminated') {
          this.logger.warn(
            safeMsg`Instance ${instanceId} of ${logicalId} was not seen terminated after its failed create (${terminated}); a volume it held may still be attached for a moment.`
          );
        }
        retractCreatedResource(logicalId, resourceType, instanceId);
        // If terminate fails, keep the token so a retry gets this instance instead of launching a
        // second.
        runInstancesToken.release();
        this.logger.debug(
          `Terminate requested for partially-created EC2 Instance ${logicalId} (${instanceId}) after wiring failure (${terminated === undefined ? 'not waiting for terminated state' : `termination wait: ${terminated}`})`
        );
      } catch (cleanupError) {
        leftBehindId = instanceId;
        const cleanupHead = `Failed to terminate partially-created EC2 Instance ${logicalId} (${instanceId}): `;
        this.logger.warn(
          `${cleanupHead}${this.warnFailureSentence(cleanupHead, cleanupError, maskerOrIdentity(context?.maskSecrets))} THE INSTANCE IS STILL RUNNING AND BILLING. Manual termination required: ${pasteableAwsCommand(context?.maskSecrets)`aws ec2 terminate-instances --instance-ids ${instanceId}`.render()}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }
  } catch (error) {
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            maskerOrIdentity(context?.maskSecrets),
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create EC2 Instance ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                error instanceof Error ? error : undefined
              )
          );
    if (leftBehindId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindId);
    }
    throw thrown;
  }
}

export function normalizeIamInstanceProfile(
  this: EC2Provider,
  raw: unknown
): { arn?: string; name?: string } | undefined {
  if (raw == null) return undefined;
  if (typeof raw === 'string') {
    const value = raw.trim();
    if (value === '') return undefined;
    return value.startsWith('arn:') ? { arn: value } : { name: value };
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const arn = typeof obj['Arn'] === 'string' ? (obj['Arn'] as string) : undefined;
    const name = typeof obj['Name'] === 'string' ? (obj['Name'] as string) : undefined;
    if (!arn && !name) return undefined;
    const normalized: { arn?: string; name?: string } = {};
    if (arn) normalized.arn = arn;
    if (name) normalized.name = name;
    return normalized;
  }
  return undefined;
}

export async function ensureIamInstanceProfileAssociated(
  this: EC2Provider,
  instanceId: string,
  arn: string | undefined,
  name: string | undefined,
  logicalId: string
): Promise<void> {
  if (!arn && !name) return;

  if (await this.isInstanceProfileAssociated(instanceId)) {
    this.logger.debug(
      `IAM instance profile already associated with instance ${instanceId} (${logicalId})`
    );
    return;
  }

  this.logger.debug(
    `IAM instance profile not bound at launch for instance ${instanceId} (${logicalId}); ` +
      `associating ${arn ?? name} explicitly`
  );

  const notConfirmed = (why: string): ProvisioningError =>
    new ProvisioningError(
      `The IAM instance profile association of EC2 Instance ${logicalId} (${instanceId}) ` +
        `${why}; the association is not confirmed`,
      'AWS::EC2::Instance',
      logicalId,
      instanceId
    );
  const watch = startInterruptWatch(`EC2 Instance ${logicalId} IAM instance profile association`);
  const checkpoint = (): void => {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    if (enclosingDeadlineRemainingMs() <= 0) {
      throw markNonRetryable(notConfirmed('did not read associated before the resource timeout'));
    }
  };
  const pause = async (ms: number): Promise<void> => {
    await sleepWithinDeadline(Math.max(0, Math.min(ms, enclosingDeadlineRemainingMs())), (t) =>
      this.sleep(t)
    );
  };
  const maxAttempts = 10;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      throwIfDeadlineExpired();
      checkpoint();
      try {
        await this.ec2Client.send(
          new AssociateIamInstanceProfileCommand({
            InstanceId: instanceId,
            IamInstanceProfile: { Arn: arn, Name: name },
          })
        );
        this.logger.debug(
          `AssociateIamInstanceProfile issued for instance ${instanceId} (${logicalId}) ` +
            `on attempt ${attempt}`
        );
        break;
      } catch (error) {
        // Use .detail, not .summary: the includes tests need AWS's own wording.
        const msg = describeAwsFailure(error).detail;
        if (msg.includes('IncorrectState') || msg.includes('already associated')) {
          this.logger.debug(
            `IAM instance profile already associated with instance ${instanceId} (${logicalId})`
          );
          break;
        }
        if (this.isInstanceProfilePropagationError(msg) && attempt < maxAttempts) {
          this.logger.debug(
            `IAM instance profile not yet propagated for instance ${instanceId} ` +
              `(associate attempt ${attempt}/${maxAttempts}: ${msg}), retrying in ${attempt}s...`
          );
          await pause(attempt * 1000);
          continue;
        }
        throw error;
      }
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      checkpoint();
      if (await this.isInstanceProfileAssociated(instanceId)) {
        this.logger.debug(
          `IAM instance profile is now associated with instance ${instanceId} (${logicalId})`
        );
        return;
      }
      if (attempt < maxAttempts) {
        this.logger.debug(
          `Waiting for IAM instance profile association to reach 'associated' for ` +
            `instance ${instanceId} (${logicalId}) (poll ${attempt}/${maxAttempts})...`
        );
        await pause(attempt * 1000);
      }
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    notConfirmed(`did not read associated within the propagation window (${maxAttempts} reads)`)
  );
}

/** Only `associated` counts: a launch-time association can sit in `associating` forever. */
export async function isInstanceProfileAssociated(
  this: EC2Provider,
  instanceId: string
): Promise<boolean> {
  try {
    const assoc = await this.ec2Client.send(
      new DescribeIamInstanceProfileAssociationsCommand({
        Filters: [{ Name: 'instance-id', Values: [instanceId] }],
      })
    );
    return assoc.IamInstanceProfileAssociations?.some((a) => a.State === 'associated') ?? false;
  } catch (err) {
    this.logger.debug(
      `DescribeIamInstanceProfileAssociations failed for ${instanceId}: ` +
        `${describeAwsFailure(err).detail}`
    );
    return false;
  }
}

export function isInstanceProfilePropagationError(this: EC2Provider, msg: string): boolean {
  return (
    msg.includes('Invalid IAM Instance Profile') ||
    msg.includes('NoSuchEntity') ||
    msg.includes('not authorized') ||
    (msg.includes('InvalidParameterValue') && msg.includes('instance profile'))
  );
}

export const instanceCreateMethods = {
  createInstancePreflight,
  createInstance,
  normalizeIamInstanceProfile,
  ensureIamInstanceProfileAssociated,
  isInstanceProfileAssociated,
  isInstanceProfilePropagationError,
};
