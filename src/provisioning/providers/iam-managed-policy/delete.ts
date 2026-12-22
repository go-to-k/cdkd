import type { IAMManagedPolicyProvider } from '../iam-managed-policy-provider.js';
import { GetPolicyCommand, DeletePolicyCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { assertRecordedIdentity, RecordedIdentityError } from '../../recorded-identity.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { declaredPrincipalsOf, policyIdentityToken, type UndeclaredPrincipal } from './shared.js';

class UndeclaredPrincipalsRefusal extends ProvisioningError {
  constructor(message: string, resourceType: string, logicalId: string, physicalId: string) {
    super(message, resourceType, logicalId, physicalId);
    // ProvisioningError pins its prototype; without this `instanceof` fails and the refusal is
    // wrapped again.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'UndeclaredPrincipalsRefusal';
    markNonRetryable(this);
  }
}

const PRINCIPAL_KIND = { Roles: 'role', Users: 'user', Groups: 'group' } as const;

/** The message must avoid phrases the already-deleted classifiers match, or the record is dropped. */
function undeclaredPrincipalsMessage(
  logicalId: string,
  undeclared: readonly UndeclaredPrincipal[]
): string {
  const named = undeclared.map((p) => `${PRINCIPAL_KIND[p.kind]} ${p.name}`).join(', ');
  return (
    `Failed to delete IAM managed policy ${logicalId}: it is still attached to ${named}, ` +
    `which the policy does not list in its Roles / Users / Groups, so nothing was detached ` +
    `and the policy was left in place, as CloudFormation leaves it. Detach the policy from ` +
    `them (DetachRolePolicy / DetachUserPolicy / DetachGroupPolicy) or remove the attachment ` +
    `where it is made (another stack, or a role's ManagedPolicyArns), then re-run.`
  );
}

export async function deleteImpl(
  this: IAMManagedPolicyProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  this.logger.debug(mask(`Deleting IAM managed policy ${logicalId}: ${physicalId}`));
  // Deleting non-default versions does not count as stripped: the record describes only the
  // default one.
  const progress: DeleteProgress = { stripped: false };

  try {
    const readPolicyId = async () =>
      policyIdentityToken(
        (await this.iamClient.send(new GetPolicyCommand({ PolicyArn: physicalId }))).Policy
          ?.PolicyId
      );
    let liveId;
    try {
      liveId = await readPolicyId();
    } catch (error) {
      if (error instanceof NoSuchEntityException) {
        await this.goneOnDelete(logicalId, physicalId, resourceType, context, mask);
        return;
      }
      throw error;
    }
    await assertRecordedIdentity({
      label: 'IAM managed policy',
      resourceType,
      logicalId,
      physicalId,
      liveId,
      reread: readPolicyId,
      context,
    });

    // Refuse over undeclared principals, which others may own; a failed-create orphan's bag has no
    // authority, so detach all.
    const declared =
      context?.detachUndeclaredPrincipals || context?.failedCreateOrphan
        ? undefined
        : declaredPrincipalsOf(_properties);
    const undeclared = await this.detachAllPrincipals(physicalId, progress, declared);
    if (undeclared.length > 0) {
      const refusal = new UndeclaredPrincipalsRefusal(
        mask(undeclaredPrincipalsMessage(logicalId, undeclared)),
        resourceType,
        logicalId,
        physicalId
      );
      throw progress.stripped ? markDeleteStarted(refusal) : refusal;
    }

    await this.deleteAllNonDefaultVersions(physicalId);

    await this.iamClient.send(new DeletePolicyCommand({ PolicyArn: physicalId }));

    this.logger.debug(`Successfully deleted IAM managed policy ${logicalId}`);
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    if (error instanceof UndeclaredPrincipalsRefusal) throw error;
    if (error instanceof NoSuchEntityException) {
      await this.goneOnDelete(logicalId, physicalId, resourceType, context, mask);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapMaskedError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete IAM managed policy ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFound` as already deleted; only the typed NoSuchEntity above
    // means gone.
    const marked =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(failure) : failure;
    throw progress.stripped ? markDeleteStarted(marked) : marked;
  }
}
