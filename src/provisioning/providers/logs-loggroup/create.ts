import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  CreateLogGroupCommand,
  DeleteLogGroupCommand,
  PutBearerTokenAuthenticationCommand,
  PutIndexPolicyCommand,
  PutRetentionPolicyCommand,
  PutDataProtectionPolicyCommand,
  ResourceAlreadyExistsException,
} from '@aws-sdk/client-cloudwatch-logs';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import { toCfnInteger, toFiniteNumber } from '../../dynamodb-warm-throughput.js';
import { renderDisableCommand } from '../../replacement-protection-advice.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { isAbsentRetention, assertUsableRetention } from './shared.js';
import { licensedNameHolder } from '../../licensed-name-holder.js';
import { createLogGroupLatch, logGroupCreateClient, ownReplayedGroup } from './own-replay.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

function wrapLogGroupCreateError(
  provider: LogsLogGroupProvider,
  error: unknown,
  logicalId: string,
  resourceType: string,
  logGroupName: string,
  context: CreateContext | undefined
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  const mask = maskerOrIdentity(context?.maskSecrets);
  return provider.wrapCaughtError(
    mask,
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create log group ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        logGroupName,
        cause
      )
  );
}

interface LogGroupCreatePreflight {
  logGroupName: string;
  desiredTags: CfnTagEntry[];
  retentionInDays: number | undefined;
}

export function createPreflight(
  this: LogsLogGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): LogGroupCreatePreflight {
  const logGroupName =
    (properties['LogGroupName'] as string | undefined) ||
    (this.generatedCreateName(resourceType, logicalId, properties) as string);
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  try {
    const retentionInDays = createRetention.call(
      this,
      logicalId,
      resourceType,
      properties,
      context
    );
    return { logGroupName, desiredTags, retentionInDays };
  } catch (error) {
    throw wrapLogGroupCreateError(this, error, logicalId, resourceType, logGroupName, context);
  }
}

function createRetention(
  this: LogsLogGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: CreateContext | undefined
): number | undefined {
  // Coerce with toCfnInteger, not Number(): CloudFormation rejects spellings such as '0x1e' that
  // Number() accepts.
  const rawRetention = properties['RetentionInDays'];
  let retentionInDays = toCfnInteger(rawRetention);
  // On a state replay, forward a positive Number() reading: such records were sent that way, and
  // skipping it silently drops retention.
  if (!isAbsentRetention(rawRetention, false)) {
    try {
      assertUsableRetention(rawRetention, retentionInDays, logicalId, resourceType);
    } catch (refusal) {
      if (context?.replayingState !== true || !(refusal instanceof ProvisioningError)) {
        throw refusal;
      }
      const legacyReading = toFiniteNumber(rawRetention);
      if (legacyReading !== undefined && Number.isInteger(legacyReading) && legacyReading > 0) {
        retentionInDays = legacyReading;
        this.logger.warn(
          `${refusal.message}. This create replays a cdkd state record (rollback) written ` +
            `by a cdkd that read the value as ${legacyReading} and applied it, so the ` +
            `retention is RESTORED as ${legacyReading} days rather than refused. Fix the ` +
            `template spelling and re-deploy.`
        );
      } else {
        this.logger.warn(
          `${refusal.message}. This create replays a cdkd state record (rollback), so the ` +
            `retention is SKIPPED rather than refused: the log group is re-created with no ` +
            `retention policy. Re-apply it by hand (aws logs put-retention-policy) or fix the ` +
            `template and re-deploy.`
        );
      }
    }
  }
  return retentionInDays;
}

export async function create(
  this: LogsLogGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating log group ${logicalId}`);

  const { logGroupName, desiredTags, retentionInDays } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let leftBehind = false;
  try {
    const createParams: import('@aws-sdk/client-cloudwatch-logs').CreateLogGroupCommandInput = {
      logGroupName,
    };
    if (properties['KmsKeyId']) createParams.kmsKeyId = properties['KmsKeyId'] as string;
    if (properties['LogGroupClass']) {
      createParams.logGroupClass = properties[
        'LogGroupClass'
      ] as import('@aws-sdk/client-cloudwatch-logs').LogGroupClass;
    }
    if (properties['DeletionProtectionEnabled'] !== undefined) {
      createParams.deletionProtectionEnabled = properties['DeletionProtectionEnabled'] as boolean;
    }
    if (desiredTags.length > 0) {
      createParams.tags = Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]));
    }

    // Clean up only a group this create made: deleting a pre-existing one destroys its logs.
    // Refuse a taken name unless it is the licensed holder or this create's own.
    let createdNewLogGroup = false;
    const carried = createLogGroupLatch.take(logicalId);
    const attemptStartMs = Date.now();
    try {
      await (
        await logGroupCreateClient(this.logsClient)
      ).send(new CreateLogGroupCommand(createParams));
      createdNewLogGroup = true;
      leftBehind = true;
      reportCreatedResource(logicalId, resourceType, logGroupName);
    } catch (createError) {
      if (!(createError instanceof ResourceAlreadyExistsException)) {
        createLogGroupLatch.noteFailure(logicalId, createError, attemptStartMs, carried);
        throw createError;
      }
      const shownName = maskerOrIdentity(context?.maskSecrets)(logGroupName);
      if (licensedNameHolder() === logGroupName) {
        this.logger.debug(
          safeMsg`Log group ${shownName} already exists and is this stack's own: taking it back`
        );
      } else if (
        await ownReplayedGroup.call(
          this,
          logGroupName,
          createError,
          carried,
          attemptStartMs,
          shownName
        )
      ) {
        createdNewLogGroup = true;
        leftBehind = true;
        reportCreatedResource(logicalId, resourceType, logGroupName);
        this.logger.debug(
          safeMsg`Log group ${shownName} was created by an earlier attempt of this create whose answer was lost: using it`
        );
      } else {
        throw createError;
      }
    }

    try {
      if (retentionInDays !== undefined && retentionInDays > 0) {
        await this.logsClient.send(
          new PutRetentionPolicyCommand({
            logGroupName,
            retentionInDays,
          })
        );
      }

      if (properties['DataProtectionPolicy']) {
        const policyDocument =
          typeof properties['DataProtectionPolicy'] === 'string'
            ? properties['DataProtectionPolicy']
            : JSON.stringify(properties['DataProtectionPolicy']);
        await this.logsClient.send(
          new PutDataProtectionPolicyCommand({
            logGroupIdentifier: logGroupName,
            policyDocument,
          })
        );
      }

      // CloudWatch Logs allows one log-group-level index policy, so only the first entry is
      // applied.
      const fieldIndexPolicies = properties['FieldIndexPolicies'] as unknown[] | undefined;
      if (fieldIndexPolicies && fieldIndexPolicies.length > 0) {
        if (fieldIndexPolicies.length > 1) {
          this.logger.debug(
            `Log group ${logicalId} declares ${fieldIndexPolicies.length} FieldIndexPolicies; AWS only supports one log-group-level field index policy. Applying the first.`
          );
        }
        const first = fieldIndexPolicies[0];
        const policyDocument = typeof first === 'string' ? first : JSON.stringify(first);
        await this.logsClient.send(
          new PutIndexPolicyCommand({
            logGroupIdentifier: logGroupName,
            policyDocument,
          })
        );
      }

      if (properties['BearerTokenAuthenticationEnabled'] !== undefined) {
        await this.logsClient.send(
          new PutBearerTokenAuthenticationCommand({
            logGroupIdentifier: logGroupName,
            bearerTokenAuthenticationEnabled: properties[
              'BearerTokenAuthenticationEnabled'
            ] as boolean,
          })
        );
      }
    } catch (innerError) {
      if (createdNewLogGroup) {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            await this.logsClient.send(new DeleteLogGroupCommand({ logGroupName }));
            leftBehind = false;
            retractCreatedResource(logicalId, resourceType, logGroupName);
            this.logger.debug(
              `Cleaned up partially-created log group ${displaySafe(logicalId)} (${displaySafe(logGroupName)}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          // Mask the name before displaySafe, which rewrites characters the masker matches on.
          const mask = maskerOrIdentity(context?.maskSecrets);
          const deleteCommand = renderDisableCommand({
            before: 'aws logs delete-log-group --log-group-name',
            identifier: logGroupName,
            maskSecrets: mask,
          });
          const manualStep = deleteCommand
            ? `Outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself before the next deploy: ${deleteCommand}`
            : `Outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself before the next deploy, via the console: the log ` +
              'group name cannot be reproduced safely on a command line.';
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up partially-created log group ${displaySafe(logicalId)} (${displaySafe(mask(logGroupName))}): `;
          if (cleanupFailure.redacted) {
            this.logger.debug(mask(`${cleanupHead}${cleanupFailure.detail}`));
          }
          this.logger.warn(
            mask(
              `${cleanupHead}${cleanupFailure.redacted ? `${cleanupFailure.summary} ` : `${cleanupFailure.detail}. `}${manualStep}`
            )
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    this.logger.debug(`Successfully created log group ${logicalId}: ${logGroupName}`);

    return {
      physicalId: logGroupName,
      attributes: await this.createdAttributes(logGroupName),
    };
  } catch (error) {
    const thrown = wrapLogGroupCreateError(
      this,
      error,
      logicalId,
      resourceType,
      logGroupName,
      context
    );
    if (leftBehind) markCreatedBeforeFailure(thrown, logicalId, resourceType, logGroupName);
    throw thrown;
  }
}
