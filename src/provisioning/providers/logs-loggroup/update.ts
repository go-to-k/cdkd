import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import {
  AssociateKmsKeyCommand,
  DisassociateKmsKeyCommand,
  DeleteIndexPolicyCommand,
  PutBearerTokenAuthenticationCommand,
  PutIndexPolicyCommand,
  PutLogGroupDeletionProtectionCommand,
  PutRetentionPolicyCommand,
  DeleteRetentionPolicyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  PutDataProtectionPolicyCommand,
  DeleteDataProtectionPolicyCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { plainIdentOr } from '../../../utils/display-safe.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
} from '../../masked-retry-logger.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../../tag-list.js';
import { isTruthyCfnBoolean } from '../../data-delete-intent.js';
import { toCfnInteger, toFiniteNumber } from '../../dynamodb-warm-throughput.js';
import { renderDisableCommand, UNNAMEABLE_ID_CLAUSE } from '../../replacement-protection-advice.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { applyResourcePolicy } from './resource-policy.js';
import { isAbsentRetention, assertUsableRetention } from './shared.js';

export async function update(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  callerContext?: UpdateContext
): Promise<ResourceUpdateResult> {
  // The log group name can be secret-derived; after a rotation the masker never resolved the old
  // id, so all masking uses this derived-name context.
  const context: UpdateContext = {
    ...callerContext,
    maskSecrets: withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, callerContext?.maskSecrets),
      [[previousProperties['LogGroupName'], physicalId]]
    ).mask,
  };
  try {
    return await this.applyUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const mask = maskerOrIdentity(context?.maskSecrets);
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update log group ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyUpdate(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(
    `Updating log group ${logicalId}: ${maskerOrIdentity(context?.maskSecrets)(physicalId)}`
  );

  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  // Refuse a class change before any mutation, so nothing is half-applied; an absent LogGroupClass
  // means STANDARD.
  const normalizeClass = (v: unknown): string =>
    typeof v === 'string' && v.length > 0 ? v : 'STANDARD';
  const prevClass = normalizeClass(previousProperties['LogGroupClass']);
  const nextClass = normalizeClass(properties['LogGroupClass']);
  if (prevClass !== nextClass) {
    const replaceFlags = '--replace --force-stateful-recreation';

    // Read the recorded bag: this refusal precedes any protection flip. Claim nothing about the
    // replacement; update() cannot see UpdateReplacePolicy.
    const deletionProtected = isTruthyCfnBoolean(previousProperties['DeletionProtectionEnabled']);
    // The state.json physical id is untrusted: put it in a pasteable command only through
    // renderDisableCommand.
    const disableCommand = renderDisableCommand({
      before: 'aws logs put-log-group-deletion-protection --log-group-identifier',
      identifier: physicalId,
      after: '--no-deletion-protection-enabled',
      maskSecrets: maskerOrIdentity(context?.maskSecrets),
    });
    const disableStep = disableCommand
      ? `Then disable deletion protection — \`${disableCommand}\`, or via the console — and re-deploy with ${replaceFlags}`
      : `${UNNAMEABLE_ID_CLAUSE} Then re-deploy with ${replaceFlags}`;
    const remedy = deletionProtected
      ? `cdkd's recorded properties for this log group carry DeletionProtectionEnabled, so ${replaceFlags} alone will NOT succeed while AWS still has it on: the replacement normally deletes the log group, AWS refuses that delete while protection is on, and cdkd deploy has no --remove-protection flag to clear it (only cdkd destroy and cdkd state destroy act on one). Read "Deletion protection blocks a replacement" at https://cdkd.dev/cli-deploy-safety/#deletion-protection-blocks-a-replacement-and-deploy-cannot-clear-it BEFORE you disable anything: whether disabling helps at all, and what the flag ends up as, depend on your UpdateReplacePolicy and on whether the deploy completes — neither of which this refusal can see. ${disableStep} to delete + recreate the log group under the new class (its stored log events are lost). Setting DeletionProtectionEnabled: false in the template does NOT clear it in the same deploy: this refusal fires before that property is applied, so that route needs its own deploy with the LogGroupClass change reverted. Or revert the LogGroupClass change and keep the current class.`
      : `Re-deploy with ${replaceFlags} to delete + recreate the log group under the new class (its stored log events are lost), or revert the LogGroupClass change.`;
    // Never print a class value that is not a plain identifier: quoting does not make it safe to
    // paste.
    const shownClass = (c: string): string =>
      plainIdentOr(c, 'a class value that is not a plain identifier');
    throw new ResourceUpdateNotSupportedError(
      'AWS::Logs::LogGroup',
      logicalId,
      `the LogGroupClass (from ${shownClass(prevClass)} to ${shownClass(nextClass)}) cannot be changed after creation. ${remedy} Note --force-stateful-recreation has NO per-resource granularity: it clears the data guard for every replacement target in the run`
    );
  }

  // Validate retention before any mutation; gate on the RAW value changing, since toCfnInteger
  // maps many unusable values and absent alike to undefined.
  const rawRetention = properties['RetentionInDays'];
  const rawPreviousRetention = previousProperties['RetentionInDays'];
  const renderedRetention = JSON.stringify(rawRetention);
  const sameRawRetention =
    Object.is(rawRetention, rawPreviousRetention) ||
    (renderedRetention !== undefined &&
      renderedRetention !== 'null' &&
      renderedRetention === JSON.stringify(rawPreviousRetention));
  let retentionInDays = toCfnInteger(rawRetention);
  const oldRetentionInDays = toCfnInteger(rawPreviousRetention);
  // Absent/blank (0 only on a readback) removes retention; other values like false, null, [] are
  // refused, except as downgraded on a state replay.
  // cfn-verdict: logs-retention-in-days-shape-update (dated in scripts/cfn-verdicts.ts, #8006)
  const desiredFromAwsReadback = context?.desiredFromAwsReadback === true;
  if (!sameRawRetention && !isAbsentRetention(rawRetention, desiredFromAwsReadback)) {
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
          `${refusal.message}. This update replays a cdkd state record (rollback) written ` +
            `by a cdkd that read the value as ${legacyReading} and applied it, so the ` +
            `retention is RESTORED as ${legacyReading} days rather than refused. Fix the ` +
            `template spelling and re-deploy.`
        );
      } else {
        this.logger.warn(
          `${refusal.message}. This update replays a cdkd state record (rollback), so the ` +
            `value is read as the "no retention" the record meant rather than refused: the ` +
            `log group's retention policy is REMOVED, which is what the cdkd that wrote the ` +
            `record left in place. Re-apply it by hand (aws logs put-retention-policy) or fix ` +
            `the template and re-deploy.`
        );
      }
    }
  }

  const newKmsKeyId = properties['KmsKeyId'] as string | undefined;
  const oldKmsKeyId = previousProperties['KmsKeyId'] as string | undefined;
  if (newKmsKeyId !== oldKmsKeyId) {
    if (newKmsKeyId) {
      await this.logsClient.send(
        new AssociateKmsKeyCommand({
          logGroupName: physicalId,
          kmsKeyId: newKmsKeyId,
        })
      );
    } else {
      await this.logsClient.send(
        new DisassociateKmsKeyCommand({
          logGroupName: physicalId,
        })
      );
    }
    this.logger.debug(
      `Updated KMS key association for log group ${maskerOrIdentity(context?.maskSecrets)(physicalId)}`
    );
  }

  // A truthy, non-blank previous value that does not coerce means AWS retention is unknown, so
  // removing the property must still send the delete.
  const previousRetentionUnknown =
    !sameRawRetention &&
    Boolean(rawPreviousRetention) &&
    !isAbsentRetention(rawPreviousRetention, false) &&
    oldRetentionInDays === undefined;
  if (retentionInDays !== oldRetentionInDays || previousRetentionUnknown) {
    if (retentionInDays !== undefined && retentionInDays > 0) {
      await this.logsClient.send(
        new PutRetentionPolicyCommand({
          logGroupName: physicalId,
          retentionInDays,
        })
      );
    } else {
      await this.logsClient.send(
        new DeleteRetentionPolicyCommand({
          logGroupName: physicalId,
        })
      );
    }
  }

  if (
    JSON.stringify(properties['DataProtectionPolicy']) !==
    JSON.stringify(previousProperties['DataProtectionPolicy'])
  ) {
    if (properties['DataProtectionPolicy']) {
      const policyDocument =
        typeof properties['DataProtectionPolicy'] === 'string'
          ? properties['DataProtectionPolicy']
          : JSON.stringify(properties['DataProtectionPolicy']);
      await this.logsClient.send(
        new PutDataProtectionPolicyCommand({
          logGroupIdentifier: physicalId,
          policyDocument,
        })
      );
    } else {
      await this.logsClient.send(
        new DeleteDataProtectionPolicyCommand({
          logGroupIdentifier: physicalId,
        })
      );
    }
  }

  if (properties['DeletionProtectionEnabled'] !== previousProperties['DeletionProtectionEnabled']) {
    const next = properties['DeletionProtectionEnabled'];
    if (next !== undefined) {
      await this.logsClient.send(
        new PutLogGroupDeletionProtectionCommand({
          logGroupIdentifier: physicalId,
          deletionProtectionEnabled: next as boolean,
        })
      );
    } else {
      await this.logsClient.send(
        new PutLogGroupDeletionProtectionCommand({
          logGroupIdentifier: physicalId,
          deletionProtectionEnabled: false,
        })
      );
    }
  }

  if (
    properties['BearerTokenAuthenticationEnabled'] !==
    previousProperties['BearerTokenAuthenticationEnabled']
  ) {
    const next = properties['BearerTokenAuthenticationEnabled'];
    if (next !== undefined) {
      await this.logsClient.send(
        new PutBearerTokenAuthenticationCommand({
          logGroupIdentifier: physicalId,
          bearerTokenAuthenticationEnabled: next as boolean,
        })
      );
    } else {
      await this.logsClient.send(
        new PutBearerTokenAuthenticationCommand({
          logGroupIdentifier: physicalId,
          bearerTokenAuthenticationEnabled: false,
        })
      );
    }
  }

  const newFieldIndex = properties['FieldIndexPolicies'] as unknown[] | undefined;
  const oldFieldIndex = previousProperties['FieldIndexPolicies'] as unknown[] | undefined;
  if (JSON.stringify(newFieldIndex) !== JSON.stringify(oldFieldIndex)) {
    if (newFieldIndex && newFieldIndex.length > 0) {
      if (newFieldIndex.length > 1) {
        this.logger.debug(
          `Log group ${maskerOrIdentity(context?.maskSecrets)(physicalId)} declares ${newFieldIndex.length} FieldIndexPolicies; AWS only supports one log-group-level field index policy. Applying the first.`
        );
      }
      const first = newFieldIndex[0];
      const policyDocument = typeof first === 'string' ? first : JSON.stringify(first);
      await this.logsClient.send(
        new PutIndexPolicyCommand({
          logGroupIdentifier: physicalId,
          policyDocument,
        })
      );
    } else {
      try {
        await this.logsClient.send(
          new DeleteIndexPolicyCommand({ logGroupIdentifier: physicalId })
        );
      } catch (err) {
        if (!(err instanceof ResourceNotFoundException)) throw err;
      }
    }
  }

  await applyResourcePolicy(
    this,
    async () => (await this.buildArn(physicalId)).replace(/:\*$/, ''),
    properties['ResourcePolicyDocument'],
    previousProperties['ResourcePolicyDocument']
  );

  const tagPlan = planTagDiff(previousProperties['Tags'], properties['Tags']);
  const tagWarning = tagPlanWarning(tagPlan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(maskerOrIdentity(context?.maskSecrets)(tagWarning));
  }
  if (tagPlan.remove.length > 0 || tagPlan.set.size > 0) {
    // The tagging APIs take the log-group ARN without the trailing `:*`.
    const arn = (await this.buildArn(physicalId)).replace(/:\*$/, '');
    if (tagPlan.remove.length > 0) {
      await this.logsClient.send(
        new UntagResourceCommand({
          resourceArn: arn,
          tagKeys: tagPlan.remove,
        })
      );
    }
    if (tagPlan.set.size > 0) {
      await this.logsClient.send(
        new TagResourceCommand({
          resourceArn: arn,
          tags: Object.fromEntries(tagPlan.set),
        })
      );
    }
    this.logger.debug(
      `Updated tags for log group ${maskerOrIdentity(context?.maskSecrets)(physicalId)}`
    );
  }

  return {
    physicalId,
    wasReplaced: false,
    attributes: await this.createdAttributes(physicalId),
  };
}
