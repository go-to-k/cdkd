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

/**
 * Update an IAM role
 */
/**
 * go-to-k/cdkd#6609: each removal below is noted once its call succeeds
 * (`own-write-removals.ts`), so the capture right after waits for it.
 */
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
  // The re-create below takes the template bag: a reset is an UPDATE value,
  // so a key the caller injected one for (#1160) is taken back out. Defensive
  // since #5004: the only reset left is Description '', which create() skips
  // anyway because it sends Description only when truthy.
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
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  // go-to-k/cdkd#6609: a note an earlier update that threw left behind.
  clearOwnWriteRemovals(ROLE_TYPE, physicalId);
  const derivedRoleName = generateResourceNameWithFallback(
    properties['RoleName'] as string | undefined,
    logicalId,
    { maxLength: 64 }
  );
  // Issue #2177 -- see `create()`, including the derived-name needles. The
  // recorded name is paired with the PREVIOUS value it was derived from, and
  // with the DESIRED one too: on a `drift --revert` the previous side is an
  // AWS readback (never secret-derived) while the desired bag re-resolved the
  // secret the recorded name was built from, and a truncated recorded name
  // contains no copy of the derived needle (issue #4023).
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [
      [properties['RoleName'], derivedRoleName],
      [previousProperties['RoleName'], physicalId],
      // Only on a revert: on a template-path rename the recorded name is
      // NOT derived from the desired value, and masking it would hide the
      // old name for no reason.
      ...(context?.desiredFromAwsReadback === true
        ? [[properties['RoleName'], physicalId] as [unknown, string]]
        : []),
    ]
  );
  const { value: v } = log;
  log.debug(`Updating IAM role ${logicalId}: ${v(physicalId)}`);

  // Issue #4023: `cdkd drift --revert` keeps the recorded name. The name is
  // derived in the CALLER's stack-name / prefix scope, which a revert does
  // not reproduce, and its desired bag can carry the template's pre-prefix
  // name (a legacy `--prefix-user-supplied-names` stack with no observed
  // baseline) — so a mismatch there is not a rename the user asked for, and
  // the replacement arm below would create a role under the derived name and
  // delete the live one. A role cannot be renamed in place anyway.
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
  // go-to-k/cdkd#5064, #8263: a role no template ever named keeps its recorded
  // name, whatever produced it (a CloudFormation migration included), never a
  // replacement.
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

  // Check if immutable properties changed (requires replacement)
  // RoleName and Path are immutable - cannot be changed after creation
  const newPath = (properties['Path'] as string | undefined) || '/';
  const oldPath = (previousProperties['Path'] as string | undefined) || '/';
  // A secret-derived Path is recorded as its `{{resolve:...}}` reference and
  // handed here resolved (go-to-k/cdkd#4275). The template did not change it:
  // a changed reference is a replacement the engine plans before any update.
  // So it is never a Path change here — refusing it would let `--replace`'s
  // fallback delete and re-create the role on an unrelated update. A secret
  // ROTATED under the reference is not applied, as CloudFormation keeps a
  // create-only value its template did not change; the live path is read to
  // say so. A rename needs no Path evidence, so it reads nothing.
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
    // No live path means the role cannot be shown to be the recorded one:
    // fail closed, and NOT as update-not-supported, which `--replace` would
    // turn into a delete.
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

  // Issue #4023: the replacement arm re-derives the name inside `create()`,
  // so on a revert it would still create under the derived name and delete
  // the recorded role. A revert restores the recorded resource and never
  // replaces it: refuse before any call.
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

  // Issue #4739: the re-create below asks for `newRoleName`, which a Path-only
  // change leaves equal to the live role's name, and IAM role names are unique
  // whatever the path, so CreateRole could only fail `EntityAlreadyExists`.
  // The registry classifies a Path change as a replacement, so a deploy never
  // routes one here; a caller that still does gets the update-not-supported
  // refusal, which the engine's fallback turns into a delete-first replacement
  // under `--replace`, before any call.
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
    // Only a rename reaches here: a Path-only change was refused above.
    log.debug(
      `RoleName changed, replacing role: ${v(physicalId)} (RoleName: from ${v(physicalId)} to ${v(newRoleName)})`
    );

    // Create new role. The masker is forwarded (issue #2177) and NOTHING
    // else: this context never carries `replayingState`, so a create-side
    // pre-flight refusal would still fire on a rollback replay (see
    // `CreateContext`).
    // Rebound rather than passed by its own name, so the wiring generator
    // still traces the bag into `create()`.
    properties = templateProperties;
    const createResult = await this.create(logicalId, resourceType, properties, {
      maskSecrets: log.mask,
    });

    // Delete old role with full cleanup (managed policies, inline policies, instance profiles)
    // What the inner delete left behind, if anything (issue #1819). The new
    // role already exists, so the replacement cannot be aborted — the honest
    // outcome is "updated, and the old role survives", which is what the
    // update's `'partial'` arm says. Before that channel existed this was a
    // `logger.warn` and the deploy exited 0 with the old role alive and no
    // longer in cdkd state.
    let orphanReason: string | undefined;
    try {
      // The OLD name can be secret-derived too (go-to-k/cdkd#2007).
      // go-to-k/cdkd#6655: the old record's ids, so a stranger holding the
      // old name is refused rather than deleted.
      const deleteResult = await this.delete(logicalId, physicalId, resourceType, undefined, {
        maskSecrets: log.mask,
        maskStackSecretNames: context?.maskStackSecretNames, // go-to-k/cdkd#6772
        // go-to-k/cdkd#6770: the stack's profile still holds the old role
        // here; its own update points it at the new one afterwards.
        stackHoldersStillAttached: true,
        ...(context?.recordedAttributes && {
          recordedAttributes: context.recordedAttributes,
        }),
      });
      // Issue #1778: a SKIP is a non-throwing "I did not address this
      // resource", so it sails straight past the catch below — the one path
      // that would have told the user the old role is still there.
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
      // No `oldResourceSurvivor: 'kept'` (go-to-k/cdkd#4911): `delete()`
      // strips the role before `DeleteRole` refuses, so it is not whole.
      // `error` is `delete()`'s wrap, which names an AWS failure by its class
      // (go-to-k/cdkd#2319): this reason is persisted as a RESOURCE_SKIPPED.
      // go-to-k/cdkd#6655: a stranger under the old name is no survivor of
      // this stack; its refusal's own `cdkd state orphan` remedy would name
      // the NEW record, so it is not quoted.
      orphanReason = log.mask(
        error instanceof RecordedIdentityMismatchError
          ? `old role ${v(physicalId)} was not deleted: the role now holding that name is not the one cdkd created (its ${error.attribute} differs from the recorded one), so cdkd left it alone`
          : `old role ${v(physicalId)} could not be deleted: ${safeStringify(error)}`
      );
      // On a mismatch the refusal's own remedy and "clean it up by hand" both
      // point at the wrong resource: say only what happened.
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
    // The old physical id travels in the reason: state now points at the NEW
    // role and nothing else downstream still knows the one that survived.
    return orphanReason !== undefined
      ? { ...base, outcome: 'partial' as const, reason: orphanReason }
      : base;
  }

  try {
    // go-to-k/cdkd#6722: every write below is by name, so a recorded RoleId
    // is compared first, on the read this update makes for its attributes
    // (moved before the writes, not added): a same-named role re-created out
    // of band refuses with nothing sent. `undefined`: nothing read here.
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

    // Update role properties (Description, MaxSessionDuration, MaxSigninSessionDuration)
    const updateParams: {
      RoleName: string;
      Description?: string;
      MaxSessionDuration?: number;
      MaxSigninSessionDuration?: number;
      ResetMaxSigninSessionDuration?: boolean;
    } = {
      RoleName: physicalId,
    };

    // A REMOVED field arrives as its `removalDefaults` reset (issue
    // #1160); a field that was never set stays absent (no spurious
    // reset). An explicit user-supplied '' Description passes through
    // too — the `!== undefined` behavior that fixed the `cdkd drift
    // --revert` "reverted but re-detected" symptom; a truthy gate would
    // silently drop the empty string.
    const descriptionInput = properties['Description'] as string | undefined;
    if (descriptionInput !== undefined) {
      updateParams.Description = descriptionInput;
    }
    const maxSessionDurationInput = properties['MaxSessionDuration'] as number | undefined;
    if (maxSessionDurationInput !== undefined) {
      updateParams.MaxSessionDuration = maxSessionDurationInput;
    }
    // Unlike MaxSessionDuration, CloudFormation RESETS a removed
    // MaxSigninSessionDuration (A/B in go-to-k/cdkd#8318), so a removal sends
    // the documented clear flag; the two members cannot share a request.
    // A declared value is sent on every update, as MaxSessionDuration is, so
    // an update also repairs a live value changed out of band. An UNSET value
    // reads back as MaxSessionDuration, so `readCurrentState` reports the key
    // only where the template declares it, and a `drift --revert` bag never
    // carries an undeclared one to pin here.
    const maxSigninInput = properties['MaxSigninSessionDuration'] as number | undefined;
    if (maxSigninInput !== undefined) {
      updateParams.MaxSigninSessionDuration = maxSigninInput;
    } else if (previousProperties['MaxSigninSessionDuration'] !== undefined) {
      updateParams.ResetMaxSigninSessionDuration = true;
    }

    await this.iamClient.send(new UpdateRoleCommand(updateParams));

    // Update AssumeRolePolicyDocument if changed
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

    // Update PermissionsBoundary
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
        // Removed -> delete. CloudFormation resets it too (measured, #7506).
        await this.iamClient.send(
          new DeleteRolePermissionsBoundaryCommand({
            RoleName: physicalId,
          })
        );
        recordOwnWriteRemoval(ROLE_TYPE, physicalId, 'PermissionsBoundary', oldBoundary);
        log.debug(`Removed permissions boundary from ${v(physicalId)}`);
      }
    }

    // Update managed policies
    await this.updateManagedPolicies(
      physicalId,
      properties['ManagedPolicyArns'] as string[] | undefined,
      previousProperties['ManagedPolicyArns'] as string[] | undefined,
      log
    );

    // Update inline policies
    await this.updateInlinePolicies(
      physicalId,
      newInline,
      oldInline,
      log,
      context?.inlinePolicyClaimed,
      preparedRespells
    );

    // Update tags
    await this.updateTags(
      physicalId,
      resourceType,
      logicalId,
      properties['Tags'],
      previousProperties['Tags'],
      log
    );

    log.debug(`Successfully updated IAM role ${logicalId}`);

    // Get updated role info: no write above changes its Arn or RoleId.
    const getRoleResponse =
      ownRead ?? (await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId })));

    const attributes = {
      Arn: getRoleResponse.Role?.Arn,
      RoleId: getRoleResponse.Role?.RoleId,
    };

    // A custom resource downstream waits for IAM to propagate this write.
    deferIamPropagationSettle(logicalId, resourceType, physicalId);
    return {
      physicalId,
      wasReplaced: false,
      attributes,
    };
  } catch (error) {
    // The identity refusals: already worded (no AWS text) and marked.
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    // Redacted or masked RAW, and stamped, as in `create()` (`wrapMaskedError`).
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

/**
 * Update managed policies attached to role
 */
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

  // Attach new policies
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

  // Detach removed policies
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
 * go-to-k/cdkd#6874: how an inline-policy name change reaches IAM, which
 * holds ONE inline policy per name ignoring case on a principal and keeps the
 * spelling it was first put under (measured us-east-1, 2026-11-23: a
 * `PutRolePolicy` of `casepol` over `CasePol` replaces the document and
 * `CasePol` stays listed). A recorded name the desired list holds only in
 * another case is that same policy, so it is never a removal: deleting it
 * after the put deleted the policy just written. CloudFormation deletes the
 * old spelling FIRST and then puts the new one, so the new spelling is listed
 * (CloudTrail, same A/B); `respelled` are those old spellings, deleted before
 * the puts, and `removed` the recorded names no desired name matches in any
 * case.
 */
export function planInlinePolicyNames(
  desired: Iterable<string>,
  recorded: Iterable<string>
): { respelled: string[]; removed: string[] } {
  // A malformed (non-string) name is compared as is, as before: the put or
  // delete that carries it fails on AWS's side.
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

/** Whether two inline policy names are one IAM policy (case ignored; go-to-k/cdkd#6874). */
export function sameInlinePolicyName(a: string, b: string): boolean {
  return (
    a === b ||
    (typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase())
  );
}

/**
 * Update inline policies
 */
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

  // Add or update policies. go-to-k/cdkd#6874: a name respelled only in
  // case is the same policy, so its old spelling is deleted right before the
  // put of the new one, as CloudFormation does, and the new spelling is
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

  // Delete removed policies
  // go-to-k/cdkd#4225: a name another resource has ALREADY written onto
  // this role in the same run is not removed. Set by a rollback revert,
  // where the policy that took this name over may have been put back
  // before this principal's own revert drops it.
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

/**
 * Update tags on the role. Both sides are read through `planTagDiff`
 * (go-to-k/cdkd#3994): an unreadable record untags nothing.
 */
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
