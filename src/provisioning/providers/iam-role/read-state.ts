import type { IAMRoleProvider } from '../iam-role-provider.js';
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  ListRolePoliciesCommand,
  ListAttachedRolePoliciesCommand,
  ListRoleTagsCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { definedAttributes } from '../../attribute-map.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ResourceIdentityVerdict,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { collectInlinePolicyNamesManagedBySiblings } from '../iam-role-provider.js';
import {
  collectManagedPolicyArnsAttachedBySiblings,
  withoutSiblingAttachedArns,
} from '../../iam-sibling-managed-policies.js';
import { isRoleName, roleIdentityToken } from './shared.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { type OwnWriteRemovals, takeOwnWriteRemovals } from '../../own-write-removals.js';
import {
  declaredMemberDocument,
  type MemberRead,
  policyDocumentMatchesDeclared,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';
import {
  type OwnWriteMember,
  principalOwnWriteMembers,
  settleOwnWriteMembers,
} from '../../settle-own-write-members.js';

/**
 * Resolve a single `Fn::GetAtt` attribute for an existing IAM role.
 *
 * CloudFormation's `AWS::IAM::Role` exposes `Arn` and `RoleId`; both are
 * available from the `GetRole` response. See:
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-iam-role.html#aws-resource-iam-role-return-values
 *
 * Used by `cdkd orphan` to live-fetch attribute values that need to be
 * substituted into sibling references.
 */
export async function getAttribute(
  this: IAMRoleProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  try {
    const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
    switch (attributeName) {
      case 'Arn':
        return resp.Role?.Arn;
      case 'RoleId':
        return resp.Role?.RoleId;
      default:
        return undefined;
    }
  } catch (err) {
    if (err instanceof NoSuchEntityException) return undefined;
    throw err;
  }
}

/**
 * go-to-k/cdkd#4606: whether the role a failed CREATE journaled is the one
 * the record under the same logical id holds (a fix-forward that created a
 * new role there under another name).
 *
 * Both ids must be role NAMES (the physical id this provider records);
 * anything else is `'unknown'`, and so are two names differing only in
 * case: IAM treats those as one role, and this check does not decide on
 * IAM's case rules. Equal names are `'same'` without a read: whatever role
 * holds the name now is the record's, and deleting by that name would
 * delete it. A role name is unique per account (case-insensitively) and a
 * role cannot be renamed. After the region check the record's role must
 * read back (else `'unknown'`); the journaled one is `'same'` when it reads
 * back under the record's `RoleId`, `'different'` under another, and
 * `'different'` when IAM reports it gone: the record's role answers to its
 * own, other, name. Any other read failure throws, which the caller reads
 * as `'unknown'`.
 */
export async function isSameResource(
  this: IAMRoleProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::IAM::Role') return 'unknown';
  if (!isRoleName(journaledPhysicalId) || !isRoleName(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
  const clientRegion = await this.iamClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordRoleId = await this.readRoleIdIfExists(record.physicalId);
  if (recordRoleId === undefined) return 'unknown';
  const journaledRoleId = await this.readRoleIdIfExists(journaledPhysicalId);
  if (journaledRoleId === undefined) return 'different';
  // Unreachable as 'same' while the names differ beyond case; kept so the
  // verdict rests on AWS's answer.
  return journaledRoleId === recordRoleId ? 'same' : 'different';
}

/**
 * go-to-k/cdkd#4655 / #4606: the role's `RoleId`
 * ({@link roleIdentityToken}). A role re-created under the name answers
 * with another one, so the settle keeps it rather than deleting it as the
 * failed CREATE's orphan. A failed CREATE's own token comes from its
 * CreateRole response, on the failure's mark (`markCreatedBeforeFailure`);
 * this is the live read.
 *
 * `undefined` for another type, an id that is not a role name, or a client
 * in another region than `expectedRegion` (IAM is global, but the check
 * keeps every identity read on the stack's own client). `RESOURCE_NOT_FOUND`
 * only on `NoSuchEntityException`; any other failure, a response naming
 * another role, and one with no `RoleId` throw.
 */
export async function resourceIdentity(
  this: IAMRoleProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::IAM::Role' || !isRoleName(physicalId)) return undefined;
  const clientRegion = await this.iamClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const roleId = await this.readRoleIdIfExists(physicalId);
  return roleId === undefined ? RESOURCE_NOT_FOUND : roleId;
}

/**
 * The role's `RoleId`, or `undefined` when `GetRole` answers
 * `NoSuchEntityException`. Any other failure, a response naming another
 * role, and one with no `RoleId` throw: "could not read" never reads as
 * "gone".
 */
export async function readRoleIdIfExists(
  this: IAMRoleProvider,
  roleName: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.iamClient.send(new GetRoleCommand({ RoleName: roleName }));
  } catch (error) {
    if (error instanceof NoSuchEntityException) return undefined;
    throw error;
  }
  if (response.Role?.RoleName !== roleName) {
    throw new Error('GetRole answered for another role than the one asked for');
  }
  const roleId = roleIdentityToken(response.Role.RoleId);
  if (roleId === undefined) throw new Error('GetRole returned no RoleId');
  return roleId;
}

/**
 * Read the AWS-current IAM role configuration in CFn-property shape.
 *
 * Issues `GetRole` for the top-level role configuration and
 * `ListRolePolicies` + `ListAttachedRolePolicies` for inline / managed
 * policy *names*. AWS URL-decodes `AssumeRolePolicyDocument` for us
 * when it surfaces — we re-parse it as JSON so the comparator can match
 * against state's already-parsed object.
 *
 * Coverage and shape decisions:
 *  - `RoleName`, `Description`, `MaxSessionDuration`,
 *    `MaxSigninSessionDuration`, `Path` — straight from `Role.*`.
 *  - `PermissionsBoundary` — emitted as `'' ` placeholder when AWS has
 *    none, so a console-side ADD on a role that was deployed without a
 *    boundary surfaces as drift. (The drift comparator's top-level walk
 *    is state-keys-only; without the always-emit placeholder a fresh
 *    `PermissionsBoundary` on the AWS side would never enter
 *    `observedProperties` and the comparator would silently ignore it.)
 *  - `AssumeRolePolicyDocument` — `Role.AssumeRolePolicyDocument` is a
 *    URL-encoded JSON string; we URL-decode + JSON-parse so cdkd state's
 *    object form compares cleanly. (Both shapes — string and object — are
 *    accepted by `create()`, but state typically stores the parsed object
 *    after intrinsic resolution.)
 *  - `ManagedPolicyArns` — array of ARN strings from
 *    `ListAttachedRolePolicies`, minus the ARN of a sibling
 *    `AWS::IAM::ManagedPolicy` attached via its `Roles` (go-to-k/cdkd#6324)
 *    unless the role's own template declares it too.
 *  - `Policies` — inline policies surfaced as `[{PolicyName, PolicyDocument}]`.
 *    `ListRolePolicies` for names + `GetRolePolicy` per name for the
 *    body (URL-decoded + JSON-parsed). Ordering is reconciled against
 *    state's `Policies` array (when supplied via the `properties`
 *    parameter) so a state-vs-AWS positional compare doesn't fire false
 *    drift purely from `ListRolePolicies` returning lexicographic order;
 *    AWS-only policies (added via console) are appended at the end so
 *    they still surface as drift via length / content mismatch.
 *  - `Tags` is surfaced via `ListRoleTags` (paginated). CDK's `aws:*`
 *    auto-tags are filtered out by `normalizeAwsTagsToCfn` so they don't
 *    fire false-positive drift; always emitted (even when empty) so a
 *    console-side tag ADD on an originally-untagged role surfaces as
 *    drift on the v3 observedProperties baseline.
 *
 * On the capture right after cdkd's own write (`context.afterOwnWrite`,
 * go-to-k/cdkd#6609) each declared member that disagrees is re-read alone
 * ({@link roleOwnWriteMembers}); every other read takes the first answer.
 *
 * Returns `RESOURCE_NOT_FOUND` when the role is gone (`NoSuchEntityException`).
 */
export async function readCurrentState(
  this: IAMRoleProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // go-to-k/cdkd#6609: what the write removed, taken before the first await
  // (`own-write-removals.ts`).
  const removed =
    context?.afterOwnWrite === true
      ? takeOwnWriteRemovals('AWS::IAM::Role', physicalId)
      : undefined;
  let role;
  try {
    const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
    role = resp.Role;
  } catch (err) {
    if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!role) return undefined;

  const result: Record<string, unknown> = {};

  if (role.RoleName !== undefined) result['RoleName'] = role.RoleName;
  result['Description'] = role.Description ?? '';
  if (role.MaxSessionDuration !== undefined) {
    result['MaxSessionDuration'] = role.MaxSessionDuration;
  }
  // go-to-k/cdkd#8318: an UNSET MaxSigninSessionDuration reads back as the
  // current MaxSessionDuration, so GetRole cannot tell unset from set. Read
  // only where the template declares it: on an undeclared role a
  // MaxSessionDuration change would otherwise report a phantom drift whose
  // revert pins the value. Hence it is not in `getDriftReadbackKeys` either.
  if (
    properties?.['MaxSigninSessionDuration'] !== undefined &&
    role.MaxSigninSessionDuration !== undefined
  ) {
    result['MaxSigninSessionDuration'] = role.MaxSigninSessionDuration;
  }
  if (role.Path !== undefined) result['Path'] = role.Path;
  Object.assign(result, roleDocumentMembers(role));

  // ManagedPolicyArns — string[] of attached managed policy ARNs.
  try {
    result['ManagedPolicyArns'] = await readManagedPolicyArns.call(
      this,
      physicalId,
      properties,
      context
    );
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    result['Policies'] = await readInlinePolicies.call(this, physicalId, properties, context);
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  // Tags via ListRoleTags. Paginated — small page sizes are fine since
  // IAM enforces a 50-tag-per-role limit, but we still iterate Marker for
  // forward-compat.
  try {
    const collected: Array<{ Key?: string | undefined; Value?: string | undefined }> = [];
    let marker: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const tagsResp = await this.iamClient.send(
        new ListRoleTagsCommand({
          RoleName: physicalId,
          ...(marker ? { Marker: marker } : {}),
        })
      );
      if (tagsResp.Tags) {
        for (const t of tagsResp.Tags) {
          collected.push({ Key: t.Key, Value: t.Value });
        }
      }
      if (!tagsResp.IsTruncated) break;
      marker = tagsResp.Marker;
    }
    const tags = normalizeAwsTagsToCfn(collected);
    result['Tags'] = tags;
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  if (context?.afterOwnWrite === true && properties !== undefined) {
    await settleOwnWriteMembers(
      result,
      roleOwnWriteMembers.call(this, physicalId, properties, context, removed),
      this.ownWriteRereadDelaysMs,
      (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::Role', key)
    );
  }
  return result;
}

/**
 * The role's `PermissionsBoundary` and `AssumeRolePolicyDocument` from one
 * `GetRole` answer.
 *
 *  - `PermissionsBoundary` — emitted as `''` placeholder when AWS has none,
 *    so a console-side ADD on a role deployed without a boundary surfaces as
 *    drift (the comparator's top-level walk is state-keys-only). AWS returns
 *    the nested `{ PermissionsBoundaryArn, PermissionsBoundaryType }`; cdkd
 *    state stores the bare ARN string (the CFn input shape).
 *  - `AssumeRolePolicyDocument` — URL-encoded JSON; URL-decoded and parsed
 *    so the comparator matches state's already-resolved object form, the raw
 *    string when that fails.
 */
function roleDocumentMembers(role: {
  PermissionsBoundary?: { PermissionsBoundaryArn?: string | undefined } | undefined;
  AssumeRolePolicyDocument?: string | undefined;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {
    PermissionsBoundary: role.PermissionsBoundary?.PermissionsBoundaryArn ?? '',
  };
  if (role.AssumeRolePolicyDocument) {
    try {
      out['AssumeRolePolicyDocument'] = JSON.parse(
        decodeURIComponent(role.AssumeRolePolicyDocument)
      ) as unknown;
    } catch {
      out['AssumeRolePolicyDocument'] = role.AssumeRolePolicyDocument;
    }
  }
  return out;
}

/**
 * The attached managed policy ARNs (`ListAttachedRolePolicies`), minus the
 * ARN of a sibling `AWS::IAM::ManagedPolicy` attached via its `Roles`
 * (go-to-k/cdkd#6324) unless the role's own template declares it too.
 */
async function readManagedPolicyArns(
  this: IAMRoleProvider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<string[]> {
  const attached = await this.iamClient.send(
    new ListAttachedRolePoliciesCommand({ RoleName: physicalId })
  );
  const arns = (attached.AttachedPolicies ?? [])
    .map((p) => p.PolicyArn)
    .filter((arn): arn is string => !!arn);
  return withoutSiblingAttachedArns(
    arns,
    collectManagedPolicyArnsAttachedBySiblings(physicalId, context, 'Roles'),
    properties
  );
}

/**
 * Inline policies, `[{PolicyName, PolicyDocument}]`: `ListRolePolicies` for
 * the names, `GetRolePolicy` per name for the body (URL-decoded and parsed).
 * Ordered by state's `Policies` so a positional compare does not fire on
 * `ListRolePolicies`' lexicographic order; AWS-only entries (console adds)
 * tail-append so they still surface as drift. Capped by IAM's
 * 10-inline-policies-per-role limit; paginated for forward-compat anyway.
 */
async function readInlinePolicies(
  this: IAMRoleProvider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<Array<{ PolicyName: string; PolicyDocument: unknown }>> {
  const policyNames: string[] = [];
  let policyMarker: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const listResp = await this.iamClient.send(
      new ListRolePoliciesCommand({
        RoleName: physicalId,
        ...(policyMarker ? { Marker: policyMarker } : {}),
      })
    );
    for (const name of listResp.PolicyNames ?? []) policyNames.push(name);
    if (!listResp.IsTruncated) break;
    policyMarker = listResp.Marker;
  }

  // Issue #323: filter out inline policies that are managed by a
  // SEPARATE `AWS::IAM::Policy` resource attached via `Roles: [role]`.
  // CDK's `iam.Policy({ roles: [r] })` (and L2 helpers like
  // `taskRole.addToPolicy(...)` / `bucket.grantRead(role)` /
  // `ContainerImage.fromEcrRepository(repo)`'s execution-role grant)
  // creates a separate `AWS::IAM::Policy` resource — which AWS
  // implements via `iam:PutRolePolicy`, so those inline policies
  // appear in `ListRolePolicies` output. Without this filter every
  // such Role fires false drift (state.Policies = [] vs aws =
  // [{...DefaultPolicy*}]).
  const managedByOtherResource = collectInlinePolicyNamesManagedBySiblings(
    physicalId,
    context,
    'Roles'
  );
  const filteredNames = policyNames.filter((n) => !managedByOtherResource.has(n));

  // Fetch every body in parallel (max 10; well under any IAM rate limit).
  const bodies = new Map<string, unknown>();
  await Promise.all(
    filteredNames.map(async (name) => {
      const resp = await this.iamClient.send(
        new GetRolePolicyCommand({ RoleName: physicalId, PolicyName: name })
      );
      if (!resp.PolicyDocument) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(decodeURIComponent(resp.PolicyDocument));
      } catch {
        parsed = resp.PolicyDocument;
      }
      bodies.set(name, parsed);
    })
  );

  const statePolicies =
    (properties?.['Policies'] as Array<{ PolicyName?: string }> | undefined) ?? [];
  const remaining = new Set(bodies.keys());
  const inline: Array<{ PolicyName: string; PolicyDocument: unknown }> = [];
  for (const sp of statePolicies) {
    const name = sp?.PolicyName;
    if (typeof name !== 'string') continue;
    if (bodies.has(name)) {
      inline.push({ PolicyName: name, PolicyDocument: bodies.get(name) });
      remaining.delete(name);
    }
  }
  for (const name of [...remaining].sort()) {
    inline.push({ PolicyName: name, PolicyDocument: bodies.get(name) });
  }
  return inline;
}

/**
 * The members a post-write capture settles on a role (go-to-k/cdkd#6609):
 * each is a separate IAM call (`UpdateAssumeRolePolicy`,
 * `Put`/`DeleteRolePermissionsBoundary`, `Attach`/`DetachRolePolicy`,
 * `Put`/`DeleteRolePolicy`), and IAM is documented as eventually consistent,
 * so the read right after can still show what the write replaced. Only a
 * member the template declares is settled; each re-read is the member's own
 * call.
 */
function roleOwnWriteMembers(
  this: IAMRoleProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  context: ReadCurrentStateContext,
  removed: OwnWriteRemovals | undefined
): OwnWriteMember<unknown>[] {
  const members: OwnWriteMember<unknown>[] = [];
  const getRoleMember = (key: string) => async (): Promise<MemberRead<unknown>> => {
    const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
    if (!resp.Role) return 'failed';
    const value = roleDocumentMembers(resp.Role)[key];
    return value === undefined ? 'failed' : { value };
  };
  // go-to-k/cdkd#8318: a declared MaxSigninSessionDuration is settled too, so
  // the baseline never keeps the value the UpdateRole just replaced.
  const signin = properties['MaxSigninSessionDuration'];
  if (typeof signin === 'number') {
    members.push({
      key: 'MaxSigninSessionDuration',
      declared: signin,
      matches: (value) => value === signin,
      read: async (): Promise<MemberRead<unknown>> => {
        const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
        const value = resp.Role?.MaxSigninSessionDuration;
        return value === undefined ? 'failed' : { value };
      },
    });
  }
  const trust = declaredMemberDocument(properties['AssumeRolePolicyDocument']);
  if (trust !== undefined) {
    members.push({
      key: 'AssumeRolePolicyDocument',
      declared: trust,
      matches: (value) => policyDocumentMatchesDeclared(value, trust),
      read: getRoleMember('AssumeRolePolicyDocument'),
    });
  }
  members.push(
    ...principalOwnWriteMembers(
      properties,
      {
        boundary: getRoleMember('PermissionsBoundary'),
        managedPolicyArns: async () => ({
          value: await readManagedPolicyArns.call(this, physicalId, properties, context),
        }),
        policies: async () => ({
          value: await readInlinePolicies.call(this, physicalId, properties, context),
        }),
      },
      removed
    )
  );
  return members;
}

/**
 * Adopt an existing IAM role into cdkd state.
 *
 * Lookup order:
 *  1. `--resource` override or `Properties.RoleName` → use directly,
 *     verify via `GetRole`.
 */
export async function importImpl(
  this: IAMRoleProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'RoleName');
  if (explicit) {
    try {
      const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: explicit }));
      // Issue #3627: the same map `create()` records. The resolver's
      // `RoleId` arm refuses the reference without it (issue #4077), and its `Arn` arm
      // ignores a non-`/` `Path`.
      return {
        physicalId: explicit,
        attributes: definedAttributes({ Arn: resp.Role?.Arn, RoleId: resp.Role?.RoleId }),
      };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so that
  // tag never exists on a real resource and the walk could not match (issue
  // #1134). Auto-mode import resolves ids from CloudFormation's
  // DescribeStackResources or the template's physical-name property; a role
  // reaching here needs an explicit `--resource` override.
  return null;
}
