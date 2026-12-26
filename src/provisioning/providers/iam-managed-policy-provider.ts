import {
  IAMClient,
  GetPolicyCommand,
  DeletePolicyVersionCommand,
  ListPolicyVersionsCommand,
  ListEntitiesForPolicyCommand,
  ListPoliciesCommand,
  TagPolicyCommand,
  UntagPolicyCommand,
  AttachGroupPolicyCommand,
  DetachGroupPolicyCommand,
  AttachRolePolicyCommand,
  DetachRolePolicyCommand,
  AttachUserPolicyCommand,
  DetachUserPolicyCommand,
  NoSuchEntityException,
  type Policy,
} from '@aws-sdk/client-iam';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';
import { clearOwnWriteRemovals, recordOwnWriteRemoval } from '../own-write-removals.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { IamCreateClientCache } from './iam-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { planTagDiff, tagPlanWarning } from '../tag-list.js';
import { type MaskedLogSinks, type MaskerFn } from '../masked-retry-logger.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  ReadCurrentStateContext,
  UpdateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isAuxiliaryFailure } from '../auxiliary-failure.js';
import { type DeleteProgress } from '../delete-started.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { create, createPreflight, refuseCreateAfterReads } from './iam-managed-policy/create.js';
import { update } from './iam-managed-policy/update.js';
import { deleteImpl } from './iam-managed-policy/delete.js';
import { readCurrentState, importImpl } from './iam-managed-policy/read-state.js';
import {
  MANAGED_POLICY_READ_BACK_KEYS,
  managedPolicyAttributes,
} from './iam-managed-policy/shared.js';
import {
  policyIdentityToken,
  type DeclaredPrincipals,
  type UndeclaredPrincipal,
} from './iam-managed-policy/shared.js';
import {
  assertInlinePolicyAttachTargets,
  MANAGED_POLICY_OWNER,
  verifyInlinePolicyPrincipals,
} from './iam-policy/principal-identity.js';
import { injectiveKey } from '../../state/record-keys.js';
import { diffPrincipalNames } from '../iam-policy-targets.js';
import type { InlinePolicyPrincipalKind } from '../../types/resource.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

const MANAGED_POLICY_TYPE = 'AWS::IAM::ManagedPolicy';

type PrincipalLists = Readonly<
  Partial<Record<'Groups' | 'Roles' | 'Users', readonly string[] | undefined>>
>;

function principalPairs(
  lists: PrincipalLists
): Array<readonly [InlinePolicyPrincipalKind, string]> {
  return [
    ...(lists.Groups ?? []).map((n) => ['group', n] as const),
    ...(lists.Roles ?? []).map((n) => ['role', n] as const),
    ...(lists.Users ?? []).map((n) => ['user', n] as const),
  ];
}

const CUSTOMER_POLICY_ARN_RE =
  /^(arn:aws[a-z0-9-]*:iam::\d{12}):policy\/(?:[!-~]{0,510}\/)?([\w+=,.@-]{1,128})$/;

const IAM_MANAGED_POLICY_READBACK_KEYS: readonly string[] = [
  'Description',
  'Groups',
  'ManagedPolicyName',
  'Path',
  'PolicyDocument',
  'Roles',
  'Users',
];

export class IAMManagedPolicyProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::IAM::ManagedPolicy']);
  iamClient: IAMClient;
  /** CreatePolicy must use this client, which does not SDK-retry a 5xx. */
  readonly createClient = new IamCreateClientCache(() => this.iamClient);
  logger: ConsoleLogger = getLogger().child('IAMManagedPolicyProvider');
  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  /**
   * Never quote AWS text: it is persisted and can name the caller ARN. `build` runs twice, so it
   * must be side-effect free.
   */
  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    // No "already exists" relay for post-create failures: it would read as the resource just
    // created.
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    return markRedactedCause(build(`${mask(failure.summary)}${relay}`));
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::IAM::ManagedPolicy',
      new Set([
        'ManagedPolicyName',
        'Description',
        'Path',
        'PolicyDocument',
        'Groups',
        'Roles',
        'Users',
        // Tags is not a CloudFormation property; kept so dropping it from an old record untags the
        // policy.
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.iamClient = awsClients.iam;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreateAfterReads(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: RefuseCreateAfterReadsContext
  ): Promise<void> {
    return refuseCreateAfterReads.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  async goneOnDelete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    mask: MaskerFn
  ): Promise<void> {
    const clientRegion = await this.iamClient.config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
    if (context?.failedCreateOrphan === true) {
      this.logger.info(
        mask(
          safeMsg`  IAM managed policy ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        )
      );
    } else {
      this.logger.debug(mask(`Managed policy ${physicalId} does not exist, skipping deletion`));
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'PolicyArn') return physicalId;
    if ((MANAGED_POLICY_READ_BACK_KEYS as readonly string[]).includes(attributeName)) {
      const resp = await this.iamClient.send(new GetPolicyCommand({ PolicyArn: physicalId }));
      return managedPolicyAttributes(physicalId, resp.Policy)[attributeName];
    }
    return undefined;
  }

  /** ListEntitiesForPolicy lists in entity-id order, not template order. */
  getDriftUnorderedPaths(resourceType: string): string[] {
    return resourceType === 'AWS::IAM::ManagedPolicy' ? ['Roles', 'Users', 'Groups'] : [];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return IAM_MANAGED_POLICY_READBACK_KEYS;
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties, context);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    if (resourceType !== MANAGED_POLICY_TYPE) return 'unknown';
    const journaled = CUSTOMER_POLICY_ARN_RE.exec(journaledPhysicalId);
    const recorded = CUSTOMER_POLICY_ARN_RE.exec(record.physicalId);
    if (journaled === null || recorded === null) return 'unknown';
    if (journaledPhysicalId === record.physicalId) return 'same';
    if (journaled[1] !== recorded[1]) return 'unknown';
    if (journaled[2]!.toLowerCase() === recorded[2]!.toLowerCase()) return 'unknown';
    const clientRegion = await this.iamClient.config.region();
    if (clientRegion !== context.expectedRegion) return 'unknown';
    const recordId = await this.readPolicyIdIfExists(record.physicalId);
    if (recordId === undefined) return 'unknown';
    const journaledId = await this.readPolicyIdIfExists(journaledPhysicalId);
    if (journaledId === undefined) return 'different';
    return journaledId === recordId ? 'same' : 'different';
  }

  async resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    if (resourceType !== MANAGED_POLICY_TYPE || !CUSTOMER_POLICY_ARN_RE.test(physicalId)) {
      return undefined;
    }
    const clientRegion = await this.iamClient.config.region();
    if (clientRegion !== context.expectedRegion) return undefined;
    const id = await this.readPolicyIdIfExists(physicalId);
    return id === undefined ? RESOURCE_NOT_FOUND : id;
  }

  /** Only NoSuchEntity means gone; a failed or mismatched read must throw. */
  private async readPolicyIdIfExists(policyArn: string): Promise<string | undefined> {
    let answeredArn: string | undefined;
    let id: string | undefined;
    try {
      const response = await this.iamClient.send(new GetPolicyCommand({ PolicyArn: policyArn }));
      answeredArn = response.Policy?.Arn;
      id = response.Policy?.PolicyId;
    } catch (error) {
      if (error instanceof NoSuchEntityException) return undefined;
      throw error;
    }
    if (answeredArn !== policyArn) {
      throw new Error('IAM answered for another managed policy than the one asked for');
    }
    const token = policyIdentityToken(id);
    if (token === undefined) throw new Error('IAM returned no PolicyId');
    return token;
  }

  async assertAttachTargets(
    logicalId: string,
    physicalId: string,
    lists: PrincipalLists
  ): Promise<void> {
    await assertInlinePolicyAttachTargets({
      client: this.iamClient,
      principals: principalPairs(lists),
      policyLogicalId: logicalId,
      physicalId,
      owner: MANAGED_POLICY_OWNER,
    });
  }

  async comparePrincipalChanges(
    logicalId: string,
    policyArn: string,
    desired: PrincipalLists,
    recorded: PrincipalLists,
    log: MaskedLogSinks
  ): Promise<ReadonlySet<string>> {
    const diffs = {
      Groups: diffPrincipalNames(desired.Groups, recorded.Groups),
      Roles: diffPrincipalNames(desired.Roles, recorded.Roles),
      Users: diffPrincipalNames(desired.Users, recorded.Users),
    };
    const added = principalPairs({
      Groups: diffs.Groups.added,
      Roles: diffs.Roles.added,
      Users: diffs.Users.added,
    });
    const leaving = principalPairs({
      Groups: diffs.Groups.removed,
      Roles: diffs.Roles.removed,
      Users: diffs.Users.removed,
    });
    const verdicts = await verifyInlinePolicyPrincipals({
      client: this.iamClient,
      principals: leaving,
      policyLogicalId: logicalId,
      physicalId: policyArn,
      operation: 'update',
      owner: MANAGED_POLICY_OWNER,
    });
    await assertInlinePolicyAttachTargets({
      client: this.iamClient,
      principals: added,
      policyLogicalId: logicalId,
      physicalId: policyArn,
      owner: MANAGED_POLICY_OWNER,
    });
    const strangers = new Set<string>();
    for (const [key, verdict] of verdicts) {
      if (verdict.kind !== 'mismatch') continue;
      strangers.add(key);
      log.warn(
        `IAM managed policy ${logicalId}: the ${verdict.label} ${verdict.principalLogicalId} ` +
          `leaving its principals is not the one cdkd created (its ${verdict.attribute} differs ` +
          `from the recorded one), so cdkd sent it no detach. Leave that ${verdict.label} alone.`
      );
    }
    return strangers;
  }

  async attachToPrincipals(
    policyArn: string,
    groups: string[] | undefined,
    roles: string[] | undefined,
    users: string[] | undefined,
    log: MaskedLogSinks
  ): Promise<void> {
    const { value: v } = log;
    if (groups && Array.isArray(groups)) {
      for (const groupName of groups) {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new AttachGroupPolicyCommand({ GroupName: groupName, PolicyArn: policyArn })
        );
        log.debug(`Attached ${v(policyArn)} to group ${v(groupName)}`);
      }
    }
    if (roles && Array.isArray(roles)) {
      for (const roleName of roles) {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new AttachRolePolicyCommand({ RoleName: roleName, PolicyArn: policyArn })
        );
        log.debug(`Attached ${v(policyArn)} to role ${v(roleName)}`);
      }
    }
    if (users && Array.isArray(users)) {
      for (const userName of users) {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new AttachUserPolicyCommand({ UserName: userName, PolicyArn: policyArn })
        );
        log.debug(`Attached ${v(policyArn)} to user ${v(userName)}`);
      }
    }
  }

  async updatePrincipals(
    policyArn: string,
    newGroups: string[] | undefined,
    oldGroups: string[] | undefined,
    newRoles: string[] | undefined,
    oldRoles: string[] | undefined,
    newUsers: string[] | undefined,
    oldUsers: string[] | undefined,
    log: MaskedLogSinks,
    strangers: ReadonlySet<string> = new Set()
  ): Promise<void> {
    const { value: v } = log;
    clearOwnWriteRemovals(MANAGED_POLICY_TYPE, policyArn);
    const groups = diffPrincipalNames(newGroups, oldGroups);
    const roles = diffPrincipalNames(newRoles, oldRoles);
    const users = diffPrincipalNames(newUsers, oldUsers);
    for (const g of groups.added) {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new AttachGroupPolicyCommand({ GroupName: g, PolicyArn: policyArn })
      );
      log.debug(`Attached ${v(policyArn)} to group ${v(g)}`);
    }
    for (const g of groups.removed) {
      throwIfDeadlineExpired();
      if (strangers.has(injectiveKey('group', g))) continue;
      try {
        await this.iamClient.send(
          new DetachGroupPolicyCommand({ GroupName: g, PolicyArn: policyArn })
        );
        log.debug(`Detached ${v(policyArn)} from group ${v(g)}`);
      } catch (err) {
        if (!(err instanceof NoSuchEntityException)) throw err;
      }
      recordOwnWriteRemoval(MANAGED_POLICY_TYPE, policyArn, 'Groups', g);
    }

    for (const r of roles.added) {
      throwIfDeadlineExpired();
      await this.iamClient.send(new AttachRolePolicyCommand({ RoleName: r, PolicyArn: policyArn }));
      log.debug(`Attached ${v(policyArn)} to role ${v(r)}`);
    }
    for (const r of roles.removed) {
      throwIfDeadlineExpired();
      if (strangers.has(injectiveKey('role', r))) continue;
      try {
        await this.iamClient.send(
          new DetachRolePolicyCommand({ RoleName: r, PolicyArn: policyArn })
        );
        log.debug(`Detached ${v(policyArn)} from role ${v(r)}`);
      } catch (err) {
        if (!(err instanceof NoSuchEntityException)) throw err;
      }
      recordOwnWriteRemoval(MANAGED_POLICY_TYPE, policyArn, 'Roles', r);
    }

    for (const u of users.added) {
      throwIfDeadlineExpired();
      await this.iamClient.send(new AttachUserPolicyCommand({ UserName: u, PolicyArn: policyArn }));
      log.debug(`Attached ${v(policyArn)} to user ${v(u)}`);
    }
    for (const u of users.removed) {
      throwIfDeadlineExpired();
      if (strangers.has(injectiveKey('user', u))) continue;
      try {
        await this.iamClient.send(
          new DetachUserPolicyCommand({ UserName: u, PolicyArn: policyArn })
        );
        log.debug(`Detached ${v(policyArn)} from user ${v(u)}`);
      } catch (err) {
        if (!(err instanceof NoSuchEntityException)) throw err;
      }
      recordOwnWriteRemoval(MANAGED_POLICY_TYPE, policyArn, 'Users', u);
    }
  }

  async readLivePrincipals(
    policyArn: string
  ): Promise<{ Groups: string[]; Roles: string[]; Users: string[] }> {
    const live = { Groups: [] as string[], Roles: [] as string[], Users: [] as string[] };
    let marker: string | undefined;
    do {
      const resp = await this.iamClient.send(
        new ListEntitiesForPolicyCommand({
          PolicyArn: policyArn,
          ...(marker && { Marker: marker }),
        })
      );
      for (const g of resp.PolicyGroups ?? []) if (g.GroupName) live.Groups.push(g.GroupName);
      for (const r of resp.PolicyRoles ?? []) if (r.RoleName) live.Roles.push(r.RoleName);
      for (const u of resp.PolicyUsers ?? []) if (u.UserName) live.Users.push(u.UserName);
      marker = resp.IsTruncated ? resp.Marker : undefined;
    } while (marker);
    return live;
  }

  /**
   * If any principal is undeclared, detach nothing, or the kept record would claim attachments AWS
   * no longer holds.
   */
  async detachAllPrincipals(
    policyArn: string,
    progress?: DeleteProgress,
    declared?: DeclaredPrincipals
  ): Promise<UndeclaredPrincipal[]> {
    const attached: UndeclaredPrincipal[] = [];
    try {
      let marker: string | undefined;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const resp = await this.iamClient.send(
          new ListEntitiesForPolicyCommand({
            PolicyArn: policyArn,
            ...(marker ? { Marker: marker } : {}),
          })
        );
        for (const g of resp.PolicyGroups ?? []) {
          if (g.GroupName) attached.push({ kind: 'Groups', name: g.GroupName });
        }
        for (const r of resp.PolicyRoles ?? []) {
          if (r.RoleName) attached.push({ kind: 'Roles', name: r.RoleName });
        }
        for (const u of resp.PolicyUsers ?? []) {
          if (u.UserName) attached.push({ kind: 'Users', name: u.UserName });
        }
        if (!resp.IsTruncated) break;
        marker = resp.Marker;
      }
    } catch (err) {
      if (err instanceof NoSuchEntityException) return [];
      throw err;
    }
    const undeclared = declared
      ? attached.filter((p) => !declared[p.kind].has(p.name.toLowerCase()))
      : [];
    if (undeclared.length > 0) return undeclared;
    for (const p of attached) {
      throwIfDeadlineExpired();
      try {
        if (p.kind === 'Groups') {
          await this.iamClient.send(
            new DetachGroupPolicyCommand({ GroupName: p.name, PolicyArn: policyArn })
          );
        } else if (p.kind === 'Roles') {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new DetachRolePolicyCommand({ RoleName: p.name, PolicyArn: policyArn })
          );
        } else {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new DetachUserPolicyCommand({ UserName: p.name, PolicyArn: policyArn })
          );
        }
        if (progress) progress.stripped = true;
      } catch (err) {
        if (!(err instanceof NoSuchEntityException)) throw err;
      }
    }
    return [];
  }

  async deleteAllNonDefaultVersions(policyArn: string): Promise<void> {
    try {
      let marker: string | undefined;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        throwIfDeadlineExpired();
        const resp = await this.iamClient.send(
          new ListPolicyVersionsCommand({
            PolicyArn: policyArn,
            ...(marker ? { Marker: marker } : {}),
          })
        );
        for (const v of resp.Versions ?? []) {
          throwIfDeadlineExpired();
          if (v.IsDefaultVersion) continue;
          if (!v.VersionId) continue;
          try {
            await this.iamClient.send(
              new DeletePolicyVersionCommand({ PolicyArn: policyArn, VersionId: v.VersionId })
            );
          } catch (err) {
            if (!(err instanceof NoSuchEntityException)) throw err;
          }
        }
        if (!resp.IsTruncated) break;
        marker = resp.Marker;
      }
    } catch (err) {
      if (err instanceof NoSuchEntityException) return;
      throw err;
    }
  }

  async ensureVersionCapacity(policyArn: string, log: MaskedLogSinks): Promise<void> {
    const { value: v } = log;
    const resp = await this.iamClient.send(new ListPolicyVersionsCommand({ PolicyArn: policyArn }));
    const versions = resp.Versions ?? [];
    if (versions.length < 5) return;
    const nonDefault = versions
      .filter((v) => !v.IsDefaultVersion && v.VersionId)
      .sort((a, b) => (a.CreateDate?.getTime() ?? 0) - (b.CreateDate?.getTime() ?? 0));
    const victim = nonDefault[0];
    if (!victim?.VersionId) return;
    await this.iamClient.send(
      new DeletePolicyVersionCommand({ PolicyArn: policyArn, VersionId: victim.VersionId })
    );
    log.debug(`Pruned oldest non-default version ${v(victim.VersionId)} of ${v(policyArn)}`);
  }

  async updateTags(
    policyArn: string,
    resourceType: string,
    logicalId: string,
    newTags: unknown,
    oldTags: unknown,
    log: MaskedLogSinks
  ): Promise<void> {
    const plan = planTagDiff(oldTags, newTags);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      log.warn(tagWarning);
    }
    const tagsToRemove = plan.remove;
    const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));

    if (tagsToRemove.length > 0) {
      await this.iamClient.send(
        new UntagPolicyCommand({ PolicyArn: policyArn, TagKeys: tagsToRemove })
      );
    }
    if (tagsToAdd.length > 0) {
      await this.iamClient.send(new TagPolicyCommand({ PolicyArn: policyArn, Tags: tagsToAdd }));
    }
  }

  async findPolicyByName(policyName: string): Promise<(Policy & { Arn: string }) | undefined> {
    let marker: string | undefined;
    do {
      const resp = await this.iamClient.send(
        new ListPoliciesCommand({ Scope: 'Local', ...(marker ? { Marker: marker } : {}) })
      );
      for (const p of resp.Policies ?? []) {
        if (p.PolicyName === policyName && p.Arn) return { ...p, Arn: p.Arn };
      }
      marker = resp.IsTruncated ? resp.Marker : undefined;
    } while (marker);
    return undefined;
  }
}
