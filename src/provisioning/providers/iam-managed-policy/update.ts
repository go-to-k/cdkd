import { RecordedIdentityMismatchError } from '../../recorded-identity.js';
import type { IAMManagedPolicyProvider } from '../iam-managed-policy-provider.js';
import { CreatePolicyVersionCommand, GetPolicyCommand } from '@aws-sdk/client-iam';
import { RecordedIdentityError } from '../../recorded-identity.js';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  generateResourceNameWithFallback,
  recordedGeneratedNameKept,
} from '../../resource-name.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { createMaskedLogSinks, withDerivedNameMasks } from '../../masked-retry-logger.js';
import type { UpdateContext, ResourceUpdateResult } from '../../../types/resource.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  diffPrincipalNames,
  holdsSecretDerivedEntry,
  onlySecretDerived,
  recordedPrincipalsRepair,
  SECRET_DERIVED_READ_LIVE,
} from '../../iam-policy-targets.js';
import {
  MANAGED_POLICY_READ_BACK_KEYS,
  managedPolicyAttributes,
  policyAfterWiring,
  principalsOf,
  PRINCIPAL_NAMES,
  type ManagedPolicyReadBack,
} from './shared.js';
import { deferIamPropagationSettle } from '../../iam-propagation-settle.js';
import { REVERT_RECREATE_REMEDY } from '../../revert-no-replace.js';

export async function update(
  this: IAMManagedPolicyProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const derivedPolicyName = generateResourceNameWithFallback(
    properties['ManagedPolicyName'] as string | undefined,
    logicalId,
    { maxLength: 128 }
  );
  const oldPolicyName = derivePolicyNameFromArn(physicalId);
  // Pair the recorded name with the previous value it came from, and on a drift revert with the
  // desired one too; either may be a secret.
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [
      [properties['ManagedPolicyName'], derivedPolicyName],
      [previousProperties['ManagedPolicyName'], oldPolicyName],
      // Pair the recorded name with the desired value only on a revert: on a template rename it is
      // not derived from it, so masking would needlessly hide it.
      ...(context?.desiredFromAwsReadback === true
        ? [[properties['ManagedPolicyName'], oldPolicyName] as [unknown, string]]
        : []),
      [previousProperties['Path'], recordedNonRootPath(physicalId)],
    ]
  );
  const { value: v } = log;
  log.debug(`Updating IAM managed policy ${logicalId}: ${v(physicalId)}`);
  // Revert keeps the recorded name: derivation runs outside the deploy's prefix scope, and a new
  // name would REPLACE the live policy.
  const revertKeepsName =
    context?.desiredFromAwsReadback === true && derivedPolicyName !== oldPolicyName;
  if (revertKeepsName) {
    log.warn(
      `IAM managed policy ${logicalId}: ManagedPolicyName is not reverted — the policy ` +
        `${v(oldPolicyName)} keeps its name (the reverted properties derive ` +
        `${v(derivedPolicyName)}), since a drift revert never replaces a policy. 'cdkd drift' ` +
        `keeps reporting the name until 'cdkd drift --accept' records the live one; only a ` +
        `deploy renames the policy.`
    );
  }
  const generatedNameKept = recordedGeneratedNameKept({
    recorded: oldPolicyName,
    derived: derivedPolicyName,
    declaredName: properties['ManagedPolicyName'],
    previousDeclaredName: previousProperties['ManagedPolicyName'],
  });
  if (generatedNameKept) {
    log.debug(
      `IAM managed policy ${logicalId}: keeping its recorded name ${v(oldPolicyName)} (the template names no policy)`
    );
  }
  const newPolicyName = revertKeepsName || generatedNameKept ? oldPolicyName : derivedPolicyName;
  const newPrincipals = principalsOf(properties);
  const oldPrincipals = principalsOf(previousProperties);
  // A redacted recorded list with a well-formed desired side is read from IAM, ADD-only, not
  // refused.
  const liveKinds =
    !('malformed' in newPrincipals) && onlySecretDerived(oldPrincipals)
      ? oldPrincipals.malformed
      : [];
  if (liveKinds.length === 0 && ('malformed' in newPrincipals || 'malformed' in oldPrincipals)) {
    const which = [
      ...('malformed' in newPrincipals ? newPrincipals.malformed.map((k) => `desired ${k}`) : []),
      ...('malformed' in oldPrincipals ? oldPrincipals.malformed.map((k) => `recorded ${k}`) : []),
    ];
    throw new ProvisioningError(
      `${which.join(' / ')} of IAM managed policy ${logicalId} is not a list of IAM names — ` +
        `no managed policy was attached, detached or replaced` +
        ('malformed' in oldPrincipals
          ? `: ${recordedPrincipalsRepair(
              oldPrincipals.malformed,
              oldPrincipals.secretDerived,
              PRINCIPAL_NAMES,
              SECRET_DERIVED_READ_LIVE
            )}`
          : ''),
      resourceType,
      logicalId,
      physicalId
    );
  }
  const newPath = (properties['Path'] as string | undefined) || '/';
  const oldPath = (previousProperties['Path'] as string | undefined) || '/';
  const newDescription = properties['Description'] as string | undefined;
  const oldDescription = previousProperties['Description'] as string | undefined;

  // A secret-derived Path/Description is state's {{resolve:}} reference vs. a resolved value; that
  // is no change, not a replacement.
  const pathChanged =
    newPath !== oldPath &&
    !(await unchangedBehindSecretReference({
      resourceType,
      key: 'Path',
      desired: newPath,
      previous: previousProperties['Path'],
      physicalName: derivePolicyPathFromArn(physicalId),
    }));
  const descriptionChanged =
    (newDescription ?? '') !== (oldDescription ?? '') &&
    !(await unchangedBehindSecretReference({
      resourceType,
      key: 'Description',
      desired: newDescription,
      previous: oldDescription,
      maskSecrets: context?.maskSecrets,
    }));
  const needsReplacement = newPolicyName !== oldPolicyName || pathChanged || descriptionChanged;

  if (needsReplacement && context?.desiredFromAwsReadback === true) {
    throw markNonRetryable(
      new ProvisioningError(
        `IAM managed policy ${logicalId}: ${pathChanged ? 'Path' : 'Description'} ` +
          `cannot be reverted — it cannot change in place, and a drift revert never replaces ` +
          `the policy ${v(physicalId)}. Nothing was changed; ${REVERT_RECREATE_REMEDY}.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  if (needsReplacement) {
    await context?.beforeReplace?.('create-first');
    const reason =
      newPolicyName !== oldPolicyName ? 'ManagedPolicyName' : pathChanged ? 'Path' : 'Description';
    log.debug(`${reason} changed, replacing managed policy: ${v(physicalId)} (${reason} mutation)`);

    // Forward only maskSecrets: replayingState is never passed, so create's pre-flight refusals
    // still fire on a rollback replay.
    const createResult = await this.create(logicalId, resourceType, properties, {
      maskSecrets: log.mask,
    });
    let orphanReason: string | undefined;
    try {
      await context?.beforeOldDelete?.({
        physicalId: createResult.physicalId,
        attributes: createResult.attributes,
      });
      const deleteResult = await this.delete(
        logicalId,
        physicalId,
        resourceType,
        previousProperties,
        {
          maskSecrets: log.mask,
          detachUndeclaredPrincipals: true,
          supersededCopy: true,
          ...(context?.recordedAttributes && { recordedAttributes: context.recordedAttributes }),
        }
      );
      if (deleteResult?.outcome === 'skipped') {
        orphanReason = log.mask(
          `old managed policy ${v(physicalId)} was not deleted: ${deleteResult.reason}`
        );
        log.warn(
          `Skipped deleting old managed policy ${v(physicalId)} during replacement: ${deleteResult.reason}. ` +
            `The old policy may be orphaned and require manual cleanup.`
        );
      }
    } catch (error) {
      // delete() detaches before DeletePolicy can refuse, so never report the old policy as kept
      // whole.
      orphanReason = log.mask(
        error instanceof RecordedIdentityMismatchError
          ? `old managed policy ${v(physicalId)} was not deleted: the managed policy now holding that name is not the one cdkd created (its ${error.attribute} differs from the recorded one), so cdkd left it alone`
          : `old managed policy ${v(physicalId)} could not be deleted: ${safeStringify(error)}`
      );
      if (error instanceof RecordedIdentityMismatchError) log.warn(`${orphanReason}.`);
      else
        log.warn(
          `Failed to delete old managed policy ${v(physicalId)} during replacement: ${v(safeStringify(error))}. ` +
            `The old policy may be orphaned and require manual cleanup.`
        );
    }

    const base = {
      physicalId: createResult.physicalId,
      wasReplaced: true as const,
      ...(createResult.attributes ? { attributes: createResult.attributes } : {}),
    };
    return orphanReason !== undefined
      ? { ...base, outcome: 'partial' as const, reason: orphanReason }
      : base;
  }

  // IAM's list includes attachments made elsewhere: use it only to decide what to add, never to
  // detach.
  const oldLists = { ...oldPrincipals.lists };
  if (liveKinds.length > 0) {
    let live: Record<'Groups' | 'Roles' | 'Users', string[]>;
    try {
      live = await this.readLivePrincipals(physicalId);
    } catch (error) {
      throw new ProvisioningError(
        `the recorded ${liveKinds.join(' / ')} of IAM managed policy ${logicalId} is ` +
          `secret-derived and the policy's attachments could not be read from IAM — no ` +
          `managed policy was attached or detached`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
    const unmatched: string[] = [];
    for (const kind of liveKinds) {
      const desired = new Set((newPrincipals.lists[kind] ?? []).map((n) => n.toLowerCase()));
      oldLists[kind] = live[kind].filter((name) => desired.has(name.toLowerCase()));
      if (live[kind].some((name) => !desired.has(name.toLowerCase()))) unmatched.push(kind);
    }
    if (unmatched.length > 0) {
      log.warn(
        `The recorded ${unmatched.join(' / ')} of IAM managed policy ${logicalId} is ` +
          `secret-derived, and IAM lists attachments the template does not name: cdkd ` +
          `detaches none of them, since IAM's list includes attachments made elsewhere. Detach ` +
          `by hand any that this list used to name.`
      );
    }
  }

  let createdVersionId: string | undefined;
  try {
    const strangers = await this.comparePrincipalChanges(
      logicalId,
      physicalId,
      newPrincipals.lists,
      oldLists,
      log
    );
    const newDocument = properties['PolicyDocument'];
    const oldDocument = previousProperties['PolicyDocument'];
    if (newDocument) {
      const newDocStr = typeof newDocument === 'string' ? newDocument : JSON.stringify(newDocument);
      const oldDocStr = oldDocument
        ? typeof oldDocument === 'string'
          ? oldDocument
          : JSON.stringify(oldDocument)
        : '';
      if (newDocStr !== oldDocStr) {
        await this.ensureVersionCapacity(physicalId, log);
        const versionResponse = await this.iamClient.send(
          new CreatePolicyVersionCommand({
            PolicyArn: physicalId,
            PolicyDocument: newDocStr,
            SetAsDefault: true,
          })
        );
        createdVersionId = versionResponse?.PolicyVersion?.VersionId;
        log.debug(`Updated PolicyDocument for ${v(physicalId)}`);
      }
    }

    await this.updatePrincipals(
      physicalId,
      newPrincipals.lists.Groups,
      oldLists.Groups,
      newPrincipals.lists.Roles,
      oldLists.Roles,
      newPrincipals.lists.Users,
      oldLists.Users,
      log,
      strangers
    );

    await this.updateTags(
      physicalId,
      resourceType,
      logicalId,
      properties['Tags'],
      previousProperties['Tags'],
      log
    );

    // attributes REPLACES the record, so carry over unchanged values.
    const recorded = context?.recordedAttributes;
    const recordedString = (key: string): string | undefined => {
      const value = recorded?.[key];
      return typeof value === 'string' && value !== '' && !holdsSecretDerivedEntry(value)
        ? value
        : undefined;
    };
    const recordedNumber = (key: string): number | undefined => {
      const value = recorded?.[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    };
    const recordedDate = (key: string): Date | undefined => {
      const value = recordedString(key);
      if (value === undefined || !ISO_TIMESTAMP.test(value)) return undefined;
      return new Date(value);
    };
    const carried: ManagedPolicyReadBack = {
      PolicyId: recordedString('PolicyId'),
      DefaultVersionId: createdVersionId ?? recordedString('DefaultVersionId'),
      AttachmentCount: recordedNumber('AttachmentCount'),
      PermissionsBoundaryUsageCount: recordedNumber('PermissionsBoundaryUsageCount'),
      IsAttachable:
        typeof recorded?.['IsAttachable'] === 'boolean' ? recorded['IsAttachable'] : undefined,
      CreateDate: recordedDate('CreateDate'),
      UpdateDate: recordedDate('UpdateDate'),
    };
    const versionMoved = createdVersionId !== undefined;
    const attachmentsMoved = principalListsDiffer(newPrincipals.lists, oldLists);
    const reRead =
      versionMoved ||
      attachmentsMoved ||
      (recorded !== undefined &&
        MANAGED_POLICY_READ_BACK_KEYS.some((key) => carried[key] === undefined));
    const readBack = reRead
      ? await policyAfterWiring(
          async (arn) =>
            (await this.iamClient.send(new GetPolicyCommand({ PolicyArn: arn }))).Policy,
          physicalId,
          carried,
          [
            ...(attachmentsMoved ? (['AttachmentCount'] as const) : []),
            ...(versionMoved ? (['UpdateDate'] as const) : []),
          ],
          log.debug
        )
      : carried;
    deferIamPropagationSettle(logicalId, resourceType, physicalId);
    return {
      physicalId,
      wasReplaced: false,
      attributes: managedPolicyAttributes(physicalId, readBack),
    };
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update IAM managed policy ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

function derivePolicyNameFromArn(arn: string): string {
  const ix = arn.lastIndexOf('/');
  return ix >= 0 ? arn.slice(ix + 1) : arn;
}

function derivePolicyPathFromArn(arn: string): string | undefined {
  const marker = ':policy/';
  const at = arn.indexOf(marker);
  if (at < 0) return undefined;
  const resource = arn.slice(at + marker.length - 1);
  return resource.slice(0, resource.lastIndexOf('/') + 1);
}

function recordedNonRootPath(arn: string): string | undefined {
  const path = derivePolicyPathFromArn(arn);
  return path === '/' ? undefined : path;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function principalListsDiffer(
  desired: Partial<Record<'Groups' | 'Roles' | 'Users', string[] | undefined>>,
  previous: Partial<Record<'Groups' | 'Roles' | 'Users', string[] | undefined>>
): boolean {
  return (['Groups', 'Roles', 'Users'] as const).some((kind) => {
    const { added, removed } = diffPrincipalNames(desired[kind], previous[kind]);
    return added.length > 0 || removed.length > 0;
  });
}
