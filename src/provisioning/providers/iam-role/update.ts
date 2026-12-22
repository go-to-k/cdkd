import {
  prepareRespell,
  putRespelledInlinePolicy,
  type PreparedRespell,
} from '../iam-policy/respell.js';
import { RecordedIdentityError, RecordedIdentityMismatchError } from '../../recorded-identity.js';
import { verifyOwnIdentityBeforeUpdate } from '../iam-policy/principal-identity.js';
import type { IAMRoleProvider } from '../iam-role-provider.js';
import {
  UpdateRoleCommand,
  UpdateAssumeRolePolicyCommand,
  GetRoleCommand,
  PutRolePolicyCommand,
  DeleteRolePolicyCommand,
  GetRolePolicyCommand,
  AttachRolePolicyCommand,
  DetachRolePolicyCommand,
  TagRoleCommand,
  UntagRoleCommand,
  PutRolePermissionsBoundaryCommand,
  DeleteRolePermissionsBoundaryCommand,
} from '@aws-sdk/client-iam';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import {
  generateResourceNameWithFallback,
  recordedGeneratedNameKept,
} from '../../resource-name.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { clearOwnWriteRemovals, recordOwnWriteRemoval } from '../../own-write-removals.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import {
  createMaskedLogSinks,
  isSecretDerivedValue,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type {
  UpdateContext,
  InlinePolicyClaimed,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { deferIamPropagationSettle } from '../../iam-propagation-settle.js';
import { REVERT_RECREATE_REMEDY } from '../../revert-no-replace.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/** Note each removal only after its call succeeds; the post-write capture waits for it. */
const ROLE_TYPE = 'AWS::IAM::Role';

export async function update(
  this: IAMRoleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const templateProperties: Record<string, unknown> = { ...properties };
  for (const key of context?.removedProperties ?? []) {
    if (this.removalDefaults.get(resourceType)?.has(key) === true) delete templateProperties[key];
  }
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  clearOwnWriteRemovals(ROLE_TYPE, physicalId);
  const derivedRoleName = generateResourceNameWithFallback(
    properties['RoleName'] as string | undefined,
    logicalId,
    { maxLength: 64 }
  );
  // On a revert, also pair the recorded name with the desired value: a truncated secret-derived
  // name holds no copy of the derived needle.
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [
      [properties['RoleName'], derivedRoleName],
      [previousProperties['RoleName'], physicalId],
      ...(context?.desiredFromAwsReadback === true
        ? [[properties['RoleName'], physicalId] as [unknown, string]]
        : []),
    ]
  );
  const { value: v } = log;
  log.debug(`Updating IAM role ${logicalId}: ${v(physicalId)}`);

  // A revert does not reproduce the stack-name/prefix scope, so a derived-name mismatch there is
  // not a rename.
  const revertKeepsName =
    context?.desiredFromAwsReadback === true && derivedRoleName !== physicalId;
  if (revertKeepsName) {
    log.warn(
      `IAM role ${logicalId}: RoleName is not reverted — the role ${v(physicalId)} keeps ` +
        `its name (the reverted properties derive ${v(derivedRoleName)}), since a drift ` +
        `revert never replaces a role. 'cdkd drift' keeps reporting the name until ` +
        `'cdkd drift --accept' records the live one; only a deploy renames the role.`
    );
  }
  const generatedNameKept = recordedGeneratedNameKept({
    recorded: physicalId,
    derived: derivedRoleName,
    declaredName: properties['RoleName'],
    previousDeclaredName: previousProperties['RoleName'],
  });
  if (generatedNameKept) {
    log.debug(
      `IAM role ${logicalId}: keeping its recorded name ${v(physicalId)} (the template names no role)`
    );
  }
  const newRoleName = revertKeepsName || generatedNameKept ? physicalId : derivedRoleName;

  const newPath = (properties['Path'] as string | undefined) || '/';
  const oldPath = (previousProperties['Path'] as string | undefined) || '/';
  // A secret-derived Path is recorded as {{resolve:...}} but passed resolved, so a difference here
  // is not a Path change.
  const pathBehindSecret =
    newRoleName === physicalId &&
    newPath !== oldPath &&
    isSecretDerivedValue(previousProperties['Path'], maskerOrIdentity(undefined));
  let livePath: string | undefined;
  if (pathBehindSecret) {
    try {
      livePath = (await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }))).Role
        ?.Path;
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to read the path of IAM role ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }
  if (pathBehindSecret) {
    // Fail closed, and not as update-not-supported, which --replace would turn into a delete.
    if (livePath === undefined || livePath === '') {
      throw markNonRetryable(
        new ProvisioningError(
          `IAM role ${logicalId}: its Path comes from a secret reference, and IAM returned no ` +
            `path for ${v(physicalId)} to confirm it against. Nothing was changed.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    if (livePath !== newPath) {
      // Neither path is printed: both are secret values.
      log.warn(
        `IAM role ${logicalId}: the secret its Path comes from now resolves to a different ` +
          `path than the role ${v(physicalId)} has. A role cannot move in place, so it keeps ` +
          `its path; the new value takes effect when the template changes the reference, ` +
          `which replaces the role.`
      );
    }
  }
  const pathChanged = newPath !== oldPath && !pathBehindSecret;
  const needsReplacement = newRoleName !== physicalId || pathChanged;

  if (needsReplacement && context?.desiredFromAwsReadback === true) {
    throw markNonRetryable(
      new ProvisioningError(
        `IAM role ${logicalId}: Path cannot be reverted to ${v(newPath)} — a role's Path ` +
          `cannot change in place, and a drift revert never replaces the role ` +
          `${v(physicalId)}. Nothing was changed; ${REVERT_RECREATE_REMEDY}.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  if (needsReplacement && newRoleName === physicalId) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      log.mask(
        `Path changed from ${v(oldPath)} to ${v(newPath)}, and an IAM role cannot move to ` +
          `another path; a replacement under the same name ${v(physicalId)} must delete the ` +
          `role first — re-deploy with --replace, or give the role a new name`
      )
    );
  }

  if (needsReplacement) {
    log.debug(
      `RoleName changed, replacing role: ${v(physicalId)} (RoleName: from ${v(physicalId)} to ${v(newRoleName)})`
    );

    // Keep the rebinding to `properties`: the wiring generator traces the bag into create() by
    // that name.
    properties = templateProperties;
    const createResult = await this.create(logicalId, resourceType, properties, {
      maskSecrets: log.mask,
    });

    let orphanReason: string | undefined;
    try {
      const deleteResult = await this.delete(logicalId, physicalId, resourceType, undefined, {
        maskSecrets: log.mask,
        maskStackSecretNames: context?.maskStackSecretNames,
        stackHoldersStillAttached: true,
        ...(context?.recordedAttributes && {
          recordedAttributes: context.recordedAttributes,
        }),
      });
      if (deleteResult?.outcome === 'skipped') {
        orphanReason = log.mask(
          `old role ${v(physicalId)} was not deleted: ${deleteResult.reason}`
        );
        log.warn(
          `Skipped deleting old role ${v(physicalId)} during replacement: ${deleteResult.reason}. ` +
            `The old role may be orphaned and require manual cleanup.`
        );
      }
    } catch (error) {
      // Do not mark the old role 'kept': delete() may strip it before DeleteRole refuses.
      orphanReason = log.mask(
        error instanceof RecordedIdentityMismatchError
          ? `old role ${v(physicalId)} was not deleted: the role now holding that name is not the one cdkd created (its ${error.attribute} differs from the recorded one), so cdkd left it alone`
          : `old role ${v(physicalId)} could not be deleted: ${safeStringify(error)}`
      );
      if (error instanceof RecordedIdentityMismatchError) log.warn(`${orphanReason}.`);
      else
        log.warn(
          `Failed to delete old role ${v(physicalId)} during replacement: ${v(safeStringify(error))}. ` +
            `The old role may be orphaned and require manual cleanup.`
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

  try {
    const ownRead = await verifyOwnIdentityBeforeUpdate({
      label: 'IAM role',
      resourceType,
      permission: 'iam:GetRole',
      logicalId,
      physicalId,
      recordedAttributes: context?.recordedAttributes,
      read: () => this.iamClient.send(new GetRoleCommand({ RoleName: physicalId })),
      idOf: (response) => response.Role?.RoleId,
    });

    // go-to-k/cdkd#8837: a refused read of a document to put back stops the
    // update before the first write to this role.
    const newInline = properties['Policies'] as
      | Array<{ PolicyName: string; PolicyDocument: unknown }>
      | undefined;
    const oldInline = previousProperties['Policies'] as
      | Array<{ PolicyName: string; PolicyDocument: unknown }>
      | undefined;
    const preparedRespells = await prepareInlineRespells(
      newInline,
      oldInline,
      readRolePolicy.call(this, physicalId),
      v
    );

    const updateParams: {
      RoleName: string;
      Description?: string;
      MaxSessionDuration?: number;
      MaxSigninSessionDuration?: number;
      ResetMaxSigninSessionDuration?: boolean;
    } = {
      RoleName: physicalId,
    };

    // Test against undefined: an explicit empty Description must be sent.
    const descriptionInput = properties['Description'] as string | undefined;
    if (descriptionInput !== undefined) {
      updateParams.Description = descriptionInput;
    }
    const maxSessionDurationInput = properties['MaxSessionDuration'] as number | undefined;
    if (maxSessionDurationInput !== undefined) {
      updateParams.MaxSessionDuration = maxSessionDurationInput;
    }
    // CloudFormation resets a removed MaxSigninSessionDuration; the clear flag and a value cannot
    // share a request.
    const maxSigninInput = properties['MaxSigninSessionDuration'] as number | undefined;
    if (maxSigninInput !== undefined) {
      updateParams.MaxSigninSessionDuration = maxSigninInput;
    } else if (previousProperties['MaxSigninSessionDuration'] !== undefined) {
      updateParams.ResetMaxSigninSessionDuration = true;
    }

    await this.iamClient.send(new UpdateRoleCommand(updateParams));

    const newAssumePolicy = properties['AssumeRolePolicyDocument'];
    const oldAssumePolicy = previousProperties['AssumeRolePolicyDocument'];
    if (newAssumePolicy) {
      const newPolicyStr =
        typeof newAssumePolicy === 'string' ? newAssumePolicy : JSON.stringify(newAssumePolicy);
      const oldPolicyStr = oldAssumePolicy
        ? typeof oldAssumePolicy === 'string'
          ? oldAssumePolicy
          : JSON.stringify(oldAssumePolicy)
        : '';

      if (newPolicyStr !== oldPolicyStr) {
        await this.iamClient.send(
          new UpdateAssumeRolePolicyCommand({
            RoleName: physicalId,
            PolicyDocument: newPolicyStr,
          })
        );
        log.debug(`Updated assume role policy for ${v(physicalId)}`);
      }
    }

    const newBoundary = properties['PermissionsBoundary'] as string | undefined;
    const oldBoundary = previousProperties['PermissionsBoundary'] as string | undefined;
    if (newBoundary !== oldBoundary) {
      if (newBoundary) {
        await this.iamClient.send(
          new PutRolePermissionsBoundaryCommand({
            RoleName: physicalId,
            PermissionsBoundary: newBoundary,
          })
        );
        log.debug(`Set permissions boundary for ${v(physicalId)}: ${v(newBoundary)}`);
      } else if (oldBoundary) {
        await this.iamClient.send(
          new DeleteRolePermissionsBoundaryCommand({
            RoleName: physicalId,
          })
        );
        recordOwnWriteRemoval(ROLE_TYPE, physicalId, 'PermissionsBoundary', oldBoundary);
        log.debug(`Removed permissions boundary from ${v(physicalId)}`);
      }
    }

    await this.updateManagedPolicies(
      physicalId,
      properties['ManagedPolicyArns'] as string[] | undefined,
      previousProperties['ManagedPolicyArns'] as string[] | undefined,
      log
    );

    await this.updateInlinePolicies(
      physicalId,
      newInline,
      oldInline,
      log,
      context?.inlinePolicyClaimed,
      preparedRespells
    );

    await this.updateTags(
      physicalId,
      resourceType,
      logicalId,
      properties['Tags'],
      previousProperties['Tags'],
      log
    );

    log.debug(`Successfully updated IAM role ${logicalId}`);

    const getRoleResponse =
      ownRead ?? (await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId })));

    const attributes = {
      Arn: getRoleResponse.Role?.Arn,
      RoleId: getRoleResponse.Role?.RoleId,
    };

    deferIamPropagationSettle(logicalId, resourceType, physicalId);
    return {
      physicalId,
      wasReplaced: false,
      attributes,
    };
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update IAM role ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function updateManagedPolicies(
  this: IAMRoleProvider,
  roleName: string,
  newPolicies: string[] | undefined,
  oldPolicies: string[] | undefined,
  log: MaskedLogSinks
): Promise<void> {
  const { value: v } = log;
  const newSet = new Set(newPolicies || []);
  const oldSet = new Set(oldPolicies || []);

  for (const policyArn of newSet) {
    if (!oldSet.has(policyArn)) {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new AttachRolePolicyCommand({
          RoleName: roleName,
          PolicyArn: policyArn,
        })
      );
      log.debug(`Attached managed policy ${v(policyArn)}`);
    }
  }

  for (const policyArn of oldSet) {
    if (!newSet.has(policyArn)) {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new DetachRolePolicyCommand({
          RoleName: roleName,
          PolicyArn: policyArn,
        })
      );
      recordOwnWriteRemoval(ROLE_TYPE, roleName, 'ManagedPolicyArns', policyArn);
      log.debug(`Detached managed policy ${v(policyArn)}`);
    }
  }
}

/**
 * IAM holds one inline policy per name ignoring case and keeps the first spelling: a case-only
 * respelling is never a removal.
 */
export function planInlinePolicyNames(
  desired: Iterable<string>,
  recorded: Iterable<string>
): { respelled: string[]; removed: string[] } {
  const fold = (name: unknown): unknown => (typeof name === 'string' ? name.toLowerCase() : name);
  const desiredExact = new Set(desired);
  const desiredFolded = new Set([...desiredExact].map(fold));
  const respelled: string[] = [];
  const removed: string[] = [];
  for (const name of recorded) {
    if (desiredExact.has(name)) continue;
    if (desiredFolded.has(fold(name))) respelled.push(name);
    else removed.push(name);
  }
  return { respelled, removed };
}

export function sameInlinePolicyName(a: string, b: string): boolean {
  return (
    a === b ||
    (typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase())
  );
}

export async function updateInlinePolicies(
  this: IAMRoleProvider,
  roleName: string,
  newPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
  oldPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
  log: MaskedLogSinks,
  claimed?: InlinePolicyClaimed,
  preparedRespells?: Map<string, PreparedRespell>
): Promise<void> {
  const { value: v } = log;
  const newMap = new Map((newPolicies || []).map((p) => [p.PolicyName, p.PolicyDocument]));
  const oldMap = new Map((oldPolicies || []).map((p) => [p.PolicyName, p.PolicyDocument]));
  const plan = planInlinePolicyNames(newMap.keys(), oldMap.keys());

  // listed (`putRespelledInlinePolicy`).
  // go-to-k/cdkd#8837: `update()` prepares them before its first write.
  const prepared =
    preparedRespells ??
    (await prepareInlineRespells(newPolicies, oldPolicies, readRolePolicy.call(this, roleName), v));
  for (const [policyName, policyDoc] of newMap) {
    throwIfDeadlineExpired();
    const policyDocument = typeof policyDoc === 'string' ? policyDoc : JSON.stringify(policyDoc);
    await putRespelledInlinePolicy({
      what: `IAM role ${roleName} inline policy ${policyName} respell`,
      newName: policyName,
      newDocument: policyDocument,
      prepared: prepared.get(policyName)!,
      remove: (name) =>
        this.iamClient.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: name })),
      put: (name, document) =>
        this.iamClient.send(
          new PutRolePolicyCommand({
            RoleName: roleName,
            PolicyName: name,
            PolicyDocument: document,
          })
        ),
      debug: (message) => log.debug(message),
      warn: (message) => log.warn(message),
      v,
    });
    log.debug(`Updated inline policy ${v(policyName)}`);
  }

  for (const policyName of plan.removed) {
    throwIfDeadlineExpired();
    if (claimed?.('role', roleName, policyName) === true) {
      log.debug(
        `Kept inline policy ${v(policyName)} on role ${v(roleName)}: another resource of this deploy or rollback wrote it`
      );
      continue;
    }
    throwIfDeadlineExpired();
    await this.iamClient.send(
      new DeleteRolePolicyCommand({
        RoleName: roleName,
        PolicyName: policyName,
      })
    );
    recordOwnWriteRemoval(ROLE_TYPE, roleName, 'Policies', policyName);
    log.debug(`Deleted inline policy ${v(policyName)}`);
  }
}

/**
 * go-to-k/cdkd#8837: every respelling's document to put back, found by the
 * principal's `update()` before its first write (`prepareRespell`), so a
 * refused read changes nothing on the role, user or group.
 */
export async function prepareInlineRespells(
  newPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
  oldPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
  read: (policyName: string) => Promise<string | undefined>,
  v: (value: string) => string
): Promise<Map<string, PreparedRespell>> {
  const newMap = new Map((newPolicies || []).map((p) => [p.PolicyName, p.PolicyDocument]));
  const oldMap = new Map((oldPolicies || []).map((p) => [p.PolicyName, p.PolicyDocument]));
  const plan = planInlinePolicyNames(newMap.keys(), oldMap.keys());
  const prepared = new Map<string, PreparedRespell>();
  for (const newName of newMap.keys()) {
    const oldNames = plan.respelled.filter((old) => sameInlinePolicyName(old, newName));
    const oldDocument = oldNames[0] === undefined ? undefined : oldMap.get(oldNames[0]);
    prepared.set(newName, await prepareRespell({ oldNames, newName, oldDocument, read, v }));
  }
  // A read can end past the deadline: the principal's writes follow.
  throwIfDeadlineExpired();
  return prepared;
}

/** The live inline policy document of a role (`prepareInlineRespells`). */
export function readRolePolicy(
  this: IAMRoleProvider,
  roleName: string
): (policyName: string) => Promise<string | undefined> {
  return async (name) =>
    (await this.iamClient.send(new GetRolePolicyCommand({ RoleName: roleName, PolicyName: name })))
      .PolicyDocument;
}

export async function updateTags(
  this: IAMRoleProvider,
  roleName: string,
  resourceType: string,
  logicalId: string,
  newTags: unknown,
  oldTags: unknown,
  log: MaskedLogSinks
): Promise<void> {
  const { value: v } = log;
  const plan = planTagDiff(oldTags, newTags);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    log.warn(tagWarning);
  }
  const tagsToRemove = plan.remove;
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));

  if (tagsToRemove.length > 0) {
    throwIfDeadlineExpired();
    await this.iamClient.send(
      new UntagRoleCommand({
        RoleName: roleName,
        TagKeys: tagsToRemove,
      })
    );
    log.debug(`Removed ${tagsToRemove.length} tags from role ${v(roleName)}`);
  }

  if (tagsToAdd.length > 0) {
    throwIfDeadlineExpired();
    await this.iamClient.send(
      new TagRoleCommand({
        RoleName: roleName,
        Tags: tagsToAdd,
      })
    );
    log.debug(`Added/updated ${tagsToAdd.length} tags on role ${v(roleName)}`);
  }
}
