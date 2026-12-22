import type { IAMManagedPolicyProvider } from '../iam-managed-policy-provider.js';
import {
  CreatePolicyCommand,
  GetPolicyCommand,
  DeletePolicyCommand,
  type Policy,
} from '@aws-sdk/client-iam';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { generateResourceNameWithFallback } from '../../resource-name.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  ResourceCreateResult,
} from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { iamEntityLeftByThisCreate } from '../iam-replay-adopt.js';
import {
  managedPolicyAttributes,
  policyAfterWiring,
  principalsOf,
  policyIdentityToken,
} from './shared.js';
import { deferIamPropagationSettle } from '../../iam-propagation-settle.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: replacement runs it before deleting the old policy. */
export function createPreflight(
  this: IAMManagedPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  tags: CfnTagEntry[];
  policyDocument: unknown;
  principals: { lists: ReturnType<typeof principalsOf>['lists'] };
} {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const policyDocument = properties['PolicyDocument'];

  if (!policyDocument) {
    throw new ProvisioningError(
      `PolicyDocument is required for IAM managed policy ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const principals = principalsOf(properties);
  if ('malformed' in principals) {
    throw new ProvisioningError(
      `${principals.malformed.join(' / ')} of IAM managed policy ${logicalId} is not a list ` +
        `of IAM names — no managed policy was created or attached`,
      resourceType,
      logicalId
    );
  }
  return { tags, policyDocument, principals };
}

function createSinks(
  this: IAMManagedPolicyProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  context: CreateContext | undefined
): { policyName: string; log: MaskedLogSinks } {
  const policyName = generateResourceNameWithFallback(
    properties['ManagedPolicyName'] as string | undefined,
    logicalId,
    { maxLength: 128 }
  );
  // The derived name no longer matches its secret source, so mask it too; this also covers the
  // name inside the ARN.
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [[properties['ManagedPolicyName'], policyName]]
  );
  return { policyName, log };
}

export async function refuseCreateAfterReads(
  this: IAMManagedPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  const { principals } = createPreflight.call(this, logicalId, resourceType, properties, context);
  const { policyName, log } = createSinks.call(this, logicalId, properties, context);
  try {
    await this.assertAttachTargets(logicalId, policyName, principals.lists);
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create IAM managed policy ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          policyName,
          cause
        )
    );
  }
}

export async function create(
  this: IAMManagedPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const { tags, policyDocument, principals } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  const { policyName, log } = createSinks.call(this, logicalId, properties, context);
  const { value: v } = log;
  log.debug(`Creating IAM managed policy ${logicalId}`);

  const policyDoc =
    typeof policyDocument === 'string' ? policyDocument : JSON.stringify(policyDocument);

  let leftBehindArn: string | undefined;
  let createdPolicyIdentity: string | undefined;
  try {
    // Compare principals before CreatePolicy so a refusal leaves nothing created.
    await this.assertAttachTargets(logicalId, policyName, principals.lists);
    const createParams: {
      PolicyName: string;
      PolicyDocument: string;
      Description?: string;
      Path?: string;
      Tags?: Array<{ Key: string; Value: string }>;
    } = {
      PolicyName: policyName,
      PolicyDocument: policyDoc,
    };

    if (properties['Description']) {
      createParams.Description = properties['Description'] as string;
    }
    if (properties['Path']) {
      createParams.Path = properties['Path'] as string;
    }
    if (tags.length > 0) {
      createParams.Tags = tags;
    }

    const createClient = await this.createClient.get();
    let policy: Policy | undefined;
    let adopted = false;
    try {
      policy = (await createClient.send(new CreatePolicyCommand(createParams))).Policy;
    } catch (createError) {
      // A re-created policy reuses the ARN, so only the PolicyId proves this create made it.
      const expectedArnTail = `:policy${createParams.Path ?? '/'}${policyName}`;
      policy = await iamEntityLeftByThisCreate({
        logicalId,
        resourceType,
        noun: 'managed policy',
        displayName: policyName,
        createError,
        namesThisEntity: (reported) => reported.endsWith(expectedArnTail),
        read: async (reportedArn) =>
          (await this.iamClient.send(new GetPolicyCommand({ PolicyArn: reportedArn }))).Policy,
        identityOf: (live) => policyIdentityToken(live?.PolicyId),
        log,
      });
      if (policy === undefined) throw createError;
      adopted = true;
    }
    const policyArn = policy?.Arn;
    if (!policyArn) {
      throw new ProvisioningError(
        `${adopted ? 'GetPolicy' : 'CreatePolicy'} succeeded but no Arn returned for ${logicalId}`,
        resourceType,
        logicalId,
        policyName
      );
    }
    leftBehindArn = policyArn;
    createdPolicyIdentity = policyIdentityToken(policy?.PolicyId);
    if (!adopted) {
      reportCreatedResource(logicalId, resourceType, policyArn, createdPolicyIdentity);
      log.debug(`Created IAM managed policy: ${v(policyArn)}`);
    }

    try {
      await this.attachToPrincipals(
        policyArn,
        principals.lists.Groups,
        principals.lists.Roles,
        principals.lists.Users,
        log
      );
    } catch (innerError) {
      if (!adopted) {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            await this.detachAllPrincipals(policyArn);
            await this.deleteAllNonDefaultVersions(policyArn);
            await this.iamClient.send(new DeletePolicyCommand({ PolicyArn: policyArn }));
            retractCreatedResource(logicalId, resourceType, policyArn);
            leftBehindArn = undefined;
            log.debug(
              `Cleaned up partially-created managed policy ${logicalId} (${v(policyArn)}) after attachment failure`
            );
          });
        } catch (cleanupError) {
          const aws = pasteableAwsCommand(log.mask);
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up partially-created managed policy ${logicalId} (${v(policyArn)}): `;
          if (cleanupFailure.redacted) log.debug(`${cleanupHead}${v(cleanupFailure.detail)}`);
          log.warn(
            `${cleanupHead}${cleanupFailure.redacted ? `${v(cleanupFailure.summary)} ` : `${v(cleanupFailure.detail)}. `}Manual deletion may be required: detach principals (${aws`aws iam list-entities-for-policy --policy-arn ${policyArn}`.render()}), delete versions (${aws`aws iam list-policy-versions --policy-arn ${policyArn}`.render()} then aws iam delete-policy-version), then ${aws`aws iam delete-policy --policy-arn ${policyArn}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    const attachedAny = [
      principals.lists.Groups,
      principals.lists.Roles,
      principals.lists.Users,
    ].some((names) => (names?.length ?? 0) > 0);
    const readBack = attachedAny
      ? await policyAfterWiring(
          async (arn) =>
            (await this.iamClient.send(new GetPolicyCommand({ PolicyArn: arn }))).Policy,
          policyArn,
          policy,
          ['AttachmentCount'],
          log.debug
        )
      : policy;
    deferIamPropagationSettle(logicalId, resourceType, policyArn);
    return {
      physicalId: policyArn,
      attributes: managedPolicyAttributes(policyArn, readBack),
    };
  } catch (error) {
    const markLeftBehind = <E>(e: E): E =>
      leftBehindArn !== undefined
        ? markCreatedBeforeFailure(e, logicalId, resourceType, leftBehindArn, createdPolicyIdentity)
        : e;
    if (error instanceof CdkdError) {
      markLeftBehind(error);
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(log.mask, error, (text) =>
      markLeftBehind(
        new ProvisioningError(
          `Failed to create IAM managed policy ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          policyName,
          cause
        )
      )
    );
  }
}
