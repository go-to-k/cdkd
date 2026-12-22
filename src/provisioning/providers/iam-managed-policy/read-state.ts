import type { IAMManagedPolicyProvider } from '../iam-managed-policy-provider.js';
import {
  GetPolicyCommand,
  GetPolicyVersionCommand,
  ListEntitiesForPolicyCommand,
  ListPolicyTagsCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ReadCurrentStateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { managedPolicyAttributes } from './shared.js';
import { type OwnWriteRemovals, takeOwnWriteRemovals } from '../../own-write-removals.js';
import {
  collectPrincipalsAttachingPolicy,
  withoutSiblingOwned,
} from '../../iam-sibling-managed-policies.js';
import {
  declaredMemberDocument,
  policyDocumentMatchesDeclared,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';
import {
  declaredStringList,
  type OwnWriteMember,
  settleOwnWriteMembers,
  stringListMember,
} from '../../settle-own-write-members.js';

/**
 * Match every partition: a missed AWS-managed ARN gets adopted, and destroy detaches it from every
 * principal.
 */
const AWS_MANAGED_POLICY_ARN_RE = /^arn:aws[a-z0-9-]*:iam::aws:/;

export async function readCurrentState(
  this: IAMManagedPolicyProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Must be taken before the first await.
  const removed =
    context?.afterOwnWrite === true
      ? takeOwnWriteRemovals('AWS::IAM::ManagedPolicy', physicalId)
      : undefined;
  let policy;
  try {
    const resp = await this.iamClient.send(new GetPolicyCommand({ PolicyArn: physicalId }));
    policy = resp.Policy;
  } catch (err) {
    if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!policy) return undefined;

  const result: Record<string, unknown> = {};
  if (policy.PolicyName !== undefined) result['ManagedPolicyName'] = policy.PolicyName;
  result['Description'] = policy.Description ?? '';
  if (policy.Path !== undefined) result['Path'] = policy.Path;

  if (policy.DefaultVersionId) {
    try {
      const doc = await readDefaultVersionDocument.call(this, physicalId, policy.DefaultVersionId);
      if (doc !== undefined) result['PolicyDocument'] = doc;
    } catch (err) {
      if (!(err instanceof NoSuchEntityException)) throw err;
    }
  }

  try {
    Object.assign(result, await readAttachments.call(this, physicalId, properties, context));
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    const collected: Array<{ Key?: string | undefined; Value?: string | undefined }> = [];
    let marker: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const tagsResp = await this.iamClient.send(
        new ListPolicyTagsCommand({
          PolicyArn: physicalId,
          ...(marker ? { Marker: marker } : {}),
        })
      );
      for (const t of tagsResp.Tags ?? []) {
        collected.push({ Key: t.Key, Value: t.Value });
      }
      if (!tagsResp.IsTruncated) break;
      marker = tagsResp.Marker;
    }
    result['Tags'] = normalizeAwsTagsToCfn(collected);
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  if (context?.afterOwnWrite === true && properties !== undefined) {
    await settleOwnWriteMembers(
      result,
      managedPolicyOwnWriteMembers.call(this, physicalId, properties, context, removed),
      this.ownWriteRereadDelaysMs,
      (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::ManagedPolicy', key)
    );
  }
  return result;
}

async function readDefaultVersionDocument(
  this: IAMManagedPolicyProvider,
  physicalId: string,
  versionId: string
): Promise<unknown> {
  const versionResp = await this.iamClient.send(
    new GetPolicyVersionCommand({ PolicyArn: physicalId, VersionId: versionId })
  );
  const doc = versionResp.PolicyVersion?.Document;
  if (typeof doc !== 'string') return undefined;
  try {
    return JSON.parse(decodeURIComponent(doc)) as unknown;
  } catch {
    return doc;
  }
}

async function readAttachments(
  this: IAMManagedPolicyProvider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<Record<'Groups' | 'Roles' | 'Users', string[]>> {
  const groups: string[] = [];
  const roles: string[] = [];
  const users: string[] = [];
  let marker: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const resp = await this.iamClient.send(
      new ListEntitiesForPolicyCommand({
        PolicyArn: physicalId,
        ...(marker ? { Marker: marker } : {}),
      })
    );
    for (const g of resp.PolicyGroups ?? []) if (g.GroupName) groups.push(g.GroupName);
    for (const r of resp.PolicyRoles ?? []) if (r.RoleName) roles.push(r.RoleName);
    for (const u of resp.PolicyUsers ?? []) if (u.UserName) users.push(u.UserName);
    if (!resp.IsTruncated) break;
    marker = resp.Marker;
  }
  const own = (key: 'Groups' | 'Roles' | 'Users', names: string[]): string[] =>
    withoutSiblingOwned(
      names,
      collectPrincipalsAttachingPolicy(physicalId, context, key),
      properties,
      key
    );
  return { Groups: own('Groups', groups), Roles: own('Roles', roles), Users: own('Users', users) };
}

function managedPolicyOwnWriteMembers(
  this: IAMManagedPolicyProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  context: ReadCurrentStateContext,
  removed: OwnWriteRemovals | undefined
): OwnWriteMember<unknown>[] {
  const members: OwnWriteMember<unknown>[] = [];
  const document = declaredMemberDocument(properties['PolicyDocument']);
  if (document !== undefined) {
    members.push({
      key: 'PolicyDocument',
      declared: document,
      matches: (value) => policyDocumentMatchesDeclared(value, document),
      read: async () => {
        const resp = await this.iamClient.send(new GetPolicyCommand({ PolicyArn: physicalId }));
        const versionId = resp.Policy?.DefaultVersionId;
        if (!versionId) return 'failed';
        const value = await readDefaultVersionDocument.call(this, physicalId, versionId);
        return value === undefined ? 'failed' : { value };
      },
    });
  }
  const rounds: Array<Promise<Record<'Groups' | 'Roles' | 'Users', string[]>>> = [];
  const served = { Groups: 0, Roles: 0, Users: 0 };
  for (const key of ['Groups', 'Roles', 'Users'] as const) {
    const declared = declaredStringList(properties[key]);
    const gone = removed?.get(key);
    if (declared === undefined && (gone?.size ?? 0) === 0) continue;
    members.push(
      stringListMember(
        key,
        declared ?? [],
        async () => {
          const round = served[key]++;
          rounds[round] ??= readAttachments.call(this, physicalId, properties, context);
          return { value: (await rounds[round])[key] };
        },
        gone,
        (entry) => entry.toLowerCase()
      )
    );
  }
  return members;
}

/**
 * Scope must stay 'Local': an adopted AWS-managed policy would be detached account-wide on
 * destroy.
 */
export async function importImpl(
  this: IAMManagedPolicyProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'ManagedPolicyName');
  if (explicit) {
    // Refuse AWS-managed ARNs: destroy would detach them from every principal before DeletePolicy
    // fails.
    if (explicit.startsWith('arn:')) {
      if (AWS_MANAGED_POLICY_ARN_RE.test(explicit)) {
        throw new Error(
          `Refusing to import AWS-managed policy ${explicit}: cdkd only adopts customer-managed policies. ` +
            `If you need to attach an AWS-managed policy to a role / user / group, reference it via ManagedPolicyArns on the principal instead.`
        );
      }
      try {
        const resp = await this.iamClient.send(new GetPolicyCommand({ PolicyArn: explicit }));
        return { physicalId: explicit, attributes: managedPolicyAttributes(explicit, resp.Policy) };
      } catch (err) {
        if (err instanceof NoSuchEntityException) return null;
        throw err;
      }
    }
    const byName = await this.findPolicyByName(explicit);
    if (byName) {
      return { physicalId: byName.Arn, attributes: managedPolicyAttributes(byName.Arn, byName) };
    }
    return null;
  }

  // No aws:cdk:path tag lookup: AWS rejects `aws:` tags, so none can match.
  return null;
}
