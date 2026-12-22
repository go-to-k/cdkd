import type { IAMPolicyProvider } from '../iam-policy-provider.js';
import {
  PutRolePolicyCommand,
  DeleteRolePolicyCommand,
  PutGroupPolicyCommand,
  DeleteGroupPolicyCommand,
  PutUserPolicyCommand,
  DeleteUserPolicyCommand,
  GetGroupPolicyCommand,
  GetRolePolicyCommand,
  GetUserPolicyCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor, recordedGeneratedNameKept } from '../../resource-name.js';
import { createMaskedLogSinks, withDerivedNameMasks } from '../../masked-retry-logger.js';
import type { UpdateContext, ResourceUpdateResult } from '../../../types/resource.js';
import { IAM_POLICY_NAME, readPolicyTargetLists, refusalRepair } from './shared.js';
import { isDriftRevert, revertReplacementRefusal } from '../../revert-no-replace.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import { injectiveKey } from '../../../state/record-keys.js';
import {
  assertInlinePolicyAttachTargets,
  verifyInlinePolicyPrincipals,
} from './principal-identity.js';
import { deferIamPropagationSettle } from '../../iam-propagation-settle.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { prepareRespell, putRespelledInlinePolicy, type PreparedRespell } from './respell.js';

export async function update(
  this: IAMPolicyProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const oldPolicyName = physicalId.includes(':') ? physicalId.split(':')[0] : physicalId;
  // The recorded name is also a mask needle: after secret rotation the old plaintext is in no
  // masker bag.
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [[previousProperties['PolicyName'], oldPolicyName]]
  );
  const { value: v } = log;
  log.debug(`Updating IAM policy ${logicalId}: ${v(physicalId)}`);

  const derivedPolicyName =
    (properties['PolicyName'] as string | undefined) ||
    generatedNameFor('AWS::IAM::Policy', logicalId);
  const newPolicyName =
    oldPolicyName !== undefined &&
    recordedGeneratedNameKept({
      recorded: oldPolicyName,
      derived: derivedPolicyName,
      declaredName: properties['PolicyName'],
      previousDeclaredName: previousProperties['PolicyName'],
    })
      ? oldPolicyName
      : derivedPolicyName;
  if (isDriftRevert(context) && newPolicyName !== oldPolicyName) {
    throw revertReplacementRefusal(
      resourceType,
      logicalId,
      'its PolicyName differs from the name the policy is recorded under'
    );
  }
  // On rollback revert the recorded PolicyName can differ from the physical id's, and some
  // principals hold the policy under it.
  const recordedPolicyName = previousProperties['PolicyName'];
  const oldPolicyNames = [
    ...new Set(
      [oldPolicyName, recordedPolicyName].filter(
        (name): name is string => typeof name === 'string' && IAM_POLICY_NAME.test(name)
      )
    ),
  ];
  const newTargets = readPolicyTargetLists(properties);
  const oldTargets = readPolicyTargetLists(previousProperties);
  if ('malformed' in newTargets || 'malformed' in oldTargets) {
    const which = [
      ...('malformed' in newTargets ? newTargets.malformed.map((k) => `desired ${k}`) : []),
      ...('malformed' in oldTargets ? oldTargets.malformed.map((k) => `recorded ${k}`) : []),
    ];
    throw new ProvisioningError(
      `${which.join(' / ')} of IAM policy ${logicalId} is not a list of IAM names — no ` +
        `inline policy was attached or detached` +
        ('malformed' in newTargets
          ? ` (the desired side is the template's value on a deploy, and the recorded value ` +
            `being restored on a rollback revert or 'cdkd drift --revert')`
          : '') +
        refusalRepair(newTargets, oldTargets, newPolicyName !== oldPolicyName),
      resourceType,
      logicalId,
      physicalId
    );
  }
  const { roles: newRoles, groups: newGroups, users: newUsers } = newTargets;
  const { roles: oldRoles, groups: oldGroups, users: oldUsers } = oldTargets;
  const policyDocument = properties['PolicyDocument'];

  if (!policyDocument) {
    throw new ProvisioningError(
      `PolicyDocument is required for IAM policy ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  const hasTargets =
    (newRoles && newRoles.length > 0) ||
    (newGroups && newGroups.length > 0) ||
    (newUsers && newUsers.length > 0);
  if (!hasTargets) {
    throw new ProvisioningError(
      `At least one of Roles, Groups, or Users is required for IAM policy ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  if (oldPolicyNames.length === 0) {
    const leaving = (
      [
        [oldRoles, newRoles],
        [oldGroups, newGroups],
        [oldUsers, newUsers],
      ] as const
    ).some(([recorded, desired]) => {
      const kept = new Set((desired ?? []).map((p) => p.toLowerCase()));
      return (recorded ?? []).some((p) => !kept.has(p.toLowerCase()));
    });
    if (leaving) {
      throw new ProvisioningError(
        `IAM policy ${logicalId} has no usable recorded policy name (neither the physical id ` +
          `nor the recorded PolicyName is one), so the principals leaving its Roles / Groups / ` +
          `Users cannot be detached — no inline policy was attached or detached. Detach it by ` +
          `hand, or repair the physical id in state.json, and re-run.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  try {
    const policyDoc =
      typeof policyDocument === 'string' ? policyDocument : JSON.stringify(policyDocument);

    const kinds = [
      {
        kind: 'role',
        desired: new Set(newRoles || []),
        recorded: new Set(oldRoles || []),
        put: (name: string, policyName: string, document?: string) =>
          this.iamClient.send(
            new PutRolePolicyCommand({
              RoleName: name,
              PolicyName: policyName,
              PolicyDocument: document ?? policyDoc,
            })
          ),
        remove: (name: string, policyName: string) =>
          this.iamClient.send(
            new DeleteRolePolicyCommand({ RoleName: name, PolicyName: policyName })
          ),
        read: async (name: string, policyName: string) =>
          (
            await this.iamClient.send(
              new GetRolePolicyCommand({ RoleName: name, PolicyName: policyName })
            )
          ).PolicyDocument,
      },
      {
        kind: 'group',
        desired: new Set(newGroups || []),
        recorded: new Set(oldGroups || []),
        put: (name: string, policyName: string, document?: string) =>
          this.iamClient.send(
            new PutGroupPolicyCommand({
              GroupName: name,
              PolicyName: policyName,
              PolicyDocument: document ?? policyDoc,
            })
          ),
        remove: (name: string, policyName: string) =>
          this.iamClient.send(
            new DeleteGroupPolicyCommand({ GroupName: name, PolicyName: policyName })
          ),
        read: async (name: string, policyName: string) =>
          (
            await this.iamClient.send(
              new GetGroupPolicyCommand({ GroupName: name, PolicyName: policyName })
            )
          ).PolicyDocument,
      },
      {
        kind: 'user',
        desired: new Set(newUsers || []),
        recorded: new Set(oldUsers || []),
        put: (name: string, policyName: string, document?: string) =>
          this.iamClient.send(
            new PutUserPolicyCommand({
              UserName: name,
              PolicyName: policyName,
              PolicyDocument: document ?? policyDoc,
            })
          ),
        remove: (name: string, policyName: string) =>
          this.iamClient.send(
            new DeleteUserPolicyCommand({ UserName: name, PolicyName: policyName })
          ),
        read: async (name: string, policyName: string) =>
          (
            await this.iamClient.send(
              new GetUserPolicyCommand({ UserName: name, PolicyName: policyName })
            )
          ).PolicyDocument,
      },
    ] as const;

    // Inline policy names ignore case: removing a case-only old name after the put would delete
    // the new policy.
    const renamedAway = oldPolicyNames.filter(
      (name) => name.toLowerCase() !== newPolicyName.toLowerCase()
    );
    // A leaver whose live identity id is not the recorded one gets a warning, not a refusal: the
    // principal cdkd created is gone, and its inline policy with it.
    const claimAnswers = new Map<string, boolean>();
    const isClaimed = (kind: (typeof kinds)[number]['kind'], name: string, policyName: string) => {
      const key = injectiveKey(kind, name, policyName);
      let answer = claimAnswers.get(key);
      if (answer === undefined) {
        answer = context?.inlinePolicyClaimed?.(kind, name, policyName) === true;
        claimAnswers.set(key, answer);
      }
      return answer;
    };
    const leaving = kinds.flatMap(({ kind, desired, recorded }) => {
      const stays = new Set([...desired].map((name) => name.toLowerCase()));
      return [...recorded]
        .filter((name) => !stays.has(name.toLowerCase()))
        .filter((name) => oldPolicyNames.some((policyName) => !isClaimed(kind, name, policyName)))
        .map((name) => [kind, name] as const);
    });
    const verdicts = await verifyInlinePolicyPrincipals({
      client: this.iamClient,
      principals: leaving,
      policyLogicalId: logicalId,
      physicalId,
      operation: 'update',
    });
    await assertInlinePolicyAttachTargets({
      client: this.iamClient,
      principals: kinds.flatMap(({ kind, desired }) =>
        [...desired].map((name) => [kind, name] as const)
      ),
      policyLogicalId: logicalId,
      physicalId,
    });
    const warned = new Set<string>();
    const settledByVerdict = (kind: (typeof kinds)[number]['kind'], name: string): boolean => {
      const key = injectiveKey(kind, name);
      const verdict = verdicts.get(key);
      if (verdict?.kind === 'mismatch') {
        if (!warned.has(key)) {
          warned.add(key);
          log.warn(
            `IAM policy ${logicalId}: the ${verdict.label} ${verdict.principalLogicalId} leaving ` +
              `its principals is not the one cdkd created (its ${verdict.attribute} differs from ` +
              `the recorded one), so cdkd sent it no removal: the one cdkd created is gone, and ` +
              `its inline policy with it. Leave that ${verdict.label} alone.`
          );
        }
        return true;
      }
      return verdict?.kind === 'gone';
    };
    // gets that delete right before its put (`putRespelledInlinePolicy`).
    const respelled = oldPolicyNames.filter(
      (name) => name !== newPolicyName && name.toLowerCase() === newPolicyName.toLowerCase()
    );
    const recordedDocument = previousProperties['PolicyDocument'];
    // go-to-k/cdkd#8837: every principal's document to put back is found
    // before any principal changes (`prepareRespell`), so a refused read
    // never leaves the rename done on some principals only.
    const prepared = new Map<string, PreparedRespell>();
    for (const { kind, desired, recorded, read } of kinds) {
      const held = new Set([...recorded].map((name) => name.toLowerCase()));
      for (const name of desired) {
        prepared.set(
          injectiveKey(kind, name),
          await prepareRespell({
            oldNames: held.has(name.toLowerCase()) ? respelled : [],
            newName: newPolicyName,
            oldDocument: recordedDocument,
            read: (policyName) => read(name, policyName),
            v,
          })
        );
      }
    }
    for (const { kind, desired, recorded, put, remove } of kinds) {
      for (const name of desired) {
        await putRespelledInlinePolicy({
          what: `IAM policy ${logicalId} respell on ${kind} ${name}`,
          newName: newPolicyName,
          newDocument: policyDoc,
          prepared: prepared.get(injectiveKey(kind, name))!,
          remove: (policyName) => remove(name, policyName),
          put: (policyName, document) => put(name, policyName, document),
          debug: (message) => log.debug(`${message} (${kind} ${v(name)})`),
          warn: (message) => log.warn(`${message} (${kind} ${v(name)})`),
          v,
        });
        log.debug(`Attached inline policy ${v(newPolicyName)} to ${kind} ${v(name)}`);
      }
      // IAM principal names ignore case: a case-only respelling stays listed and must not be
      // treated as a leaver.
      const stays = new Set([...desired].map((name) => name.toLowerCase()));
      for (const name of recorded) {
        for (const policyName of stays.has(name.toLowerCase()) ? renamedAway : oldPolicyNames) {
          if (isClaimed(kind, name, policyName)) {
            log.debug(
              `Kept inline policy ${v(policyName)} on ${kind} ${v(name)}: another resource of this deploy or rollback wrote it`
            );
            continue;
          }
          if (!stays.has(name.toLowerCase()) && settledByVerdict(kind, name)) continue;
          throwIfDeadlineExpired();
          try {
            await remove(name, policyName);
            log.debug(`Removed inline policy ${v(policyName)} from ${kind} ${v(name)}`);
          } catch (error) {
            if (!(error instanceof NoSuchEntityException)) {
              throw error;
            }
          }
        }
      }
    }

    log.debug(`Successfully updated IAM policy ${logicalId}`);

    // A revert keeps the recorded id so a legacy policyName:roleName record is not treated as a
    // replacement.
    const newPhysicalId = isDriftRevert(context) ? physicalId : newPolicyName;

    deferIamPropagationSettle(logicalId, resourceType, newPhysicalId);
    return {
      physicalId: newPhysicalId,
      wasReplaced: false,
      attributes: {
        PolicyName: newPolicyName,
      },
    };
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update IAM policy ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
