import { IAMClient, type User } from '@aws-sdk/client-iam';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { IamCreateClientCache } from './iam-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type { MaskedLogSinks, MaskerFn } from '../masked-retry-logger.js';
import type { DeleteProgress } from '../delete-started.js';
import type { PreparedRespell } from './iam-policy/respell.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
  InlinePolicyClaimed,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { type UserOrGroupType } from './iam-user-group/shared.js';
import type { PathReplay } from './iam-user-group/path-restore.js';
import {
  wrapMaskedError,
  cleanupFailureText,
  create,
  refuseCreate,
  refuseCreateAfterReads,
  update,
  deleteImpl,
} from './iam-user-group/core.js';
import { createUser } from './iam-user-group/user-create.js';
import {
  updateUser,
  applyUserTagDiff,
  updateUserManagedPolicies,
  updateUserGroups,
  updateUserInlinePolicies,
} from './iam-user-group/user-update.js';
import {
  deleteUser,
  mayHoldAccessKeys,
  forgetKeyListing,
  readLiveGroups,
  removeUserFromAllGroups,
  detachAllUserPolicies,
  deleteAllUserInlinePolicies,
} from './iam-user-group/user-delete.js';
import {
  createGroup,
  updateGroup,
  deleteGroup,
  detachAllGroupPolicies,
  removeAllUsersFromGroup,
  updateGroupManagedPolicies,
  deleteAllGroupInlinePolicies,
  updateGroupInlinePolicies,
} from './iam-user-group/group.js';
import {
  createUserToGroupAddition,
  updateUserToGroupAddition,
  deleteUserToGroupAddition,
} from './iam-user-group/user-to-group-addition.js';
import {
  isSameResource,
  resourceIdentity,
  readIdIfExists,
  getDriftReadbackKeys,
  readCurrentState,
  getDriftUnknownPaths,
  readUserCurrentState,
  readGroupCurrentState,
  collectInlinePolicies,
} from './iam-user-group/read-state.js';
import {
  importImpl,
  importUser,
  importGroup,
  importUserToGroupAddition,
} from './iam-user-group/import.js';
export {
  MEMBERSHIP_NO_PROPERTIES_SKIP_REASON,
  MEMBERSHIP_MISSING_FIELDS_SKIP_REASON,
  MEMBERSHIP_MALFORMED_USERS_SKIP_REASON,
  MEMBERSHIP_SECRET_USER_NOT_MEMBER_SKIP_REASON,
} from './iam-user-group/shared.js';

export class IAMUserGroupProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set([
    'AWS::IAM::User',
    'AWS::IAM::Group',
  ]);
  iamClient: IAMClient;
  /** CreateUser / CreateGroup use this client, which refuses the SDK retry of a 5xx. */
  readonly createClient = new IamCreateClientCache(() => this.iamClient);
  logger: ConsoleLogger = getLogger().child('IAMUserGroupProvider');
  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return wrapMaskedError.call(this, mask, error, build);
  }

  cleanupFailureText(
    head: string,
    cleanupError: unknown,
    log: { mask: MaskerFn; debug: (message: string) => void }
  ): string {
    return cleanupFailureText.call(this, head, cleanupError, log);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::IAM::User',
      new Set([
        'UserName',
        'Path',
        'Tags',
        'LoginProfile',
        'ManagedPolicyArns',
        'Groups',
        'Policies',
        'PermissionsBoundary',
      ]),
    ],
    ['AWS::IAM::Group', new Set(['GroupName', 'Path', 'ManagedPolicyArns', 'Policies'])],
    ['AWS::IAM::UserToGroupAddition', new Set(['GroupName', 'Users'])],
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
  ): void {
    return refuseCreate.call(this, logicalId, resourceType, properties, context);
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

  createUser(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    log: MaskedLogSinks
  ): Promise<ResourceCreateResult> {
    return createUser.call(this, logicalId, resourceType, properties, log);
  }

  updateUser(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    log: MaskedLogSinks,
    claimed: InlinePolicyClaimed | undefined,
    recordedAttributes?: Record<string, unknown>,
    replay?: PathReplay,
    changedProperties?: ReadonlySet<string>
  ): Promise<ResourceUpdateResult> {
    return updateUser.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      log,
      claimed,
      recordedAttributes,
      replay,
      changedProperties
    );
  }

  deleteUser(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteUser.call(this, logicalId, physicalId, resourceType, context);
  }

  mayHoldAccessKeys(userName: string): Promise<boolean> {
    return mayHoldAccessKeys.call(this, userName);
  }

  forgetKeyListing(userName: string): void {
    return forgetKeyListing.call(this, userName);
  }

  readLiveGroups(userName: string): Promise<string[]> {
    return readLiveGroups.call(this, userName);
  }

  removeUserFromAllGroups(
    userName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return removeUserFromAllGroups.call(this, userName, log, progress);
  }

  detachAllUserPolicies(
    userName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return detachAllUserPolicies.call(this, userName, log, progress);
  }

  deleteAllUserInlinePolicies(
    userName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return deleteAllUserInlinePolicies.call(this, userName, log, progress);
  }

  applyUserTagDiff(
    userName: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    log: MaskedLogSinks
  ): Promise<void> {
    return applyUserTagDiff.call(
      this,
      userName,
      resourceType,
      logicalId,
      oldTagsRaw,
      newTagsRaw,
      log
    );
  }

  updateUserManagedPolicies(
    userName: string,
    newPolicies: string[] | undefined,
    oldPolicies: string[] | undefined,
    log: MaskedLogSinks
  ): Promise<void> {
    return updateUserManagedPolicies.call(this, userName, newPolicies, oldPolicies, log);
  }

  updateUserGroups(
    userName: string,
    newGroups: string[] | undefined,
    oldGroups: string[] | undefined,
    log: MaskedLogSinks
  ): Promise<void> {
    return updateUserGroups.call(this, userName, newGroups, oldGroups, log);
  }

  updateUserInlinePolicies(
    userName: string,
    newPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
    oldPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
    log: MaskedLogSinks,
    claimed: InlinePolicyClaimed | undefined,
    preparedRespells?: Map<string, PreparedRespell>
  ): Promise<void> {
    return updateUserInlinePolicies.call(
      this,
      userName,
      newPolicies,
      oldPolicies,
      log,
      claimed,
      preparedRespells
    );
  }

  createGroup(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    log: MaskedLogSinks
  ): Promise<ResourceCreateResult> {
    return createGroup.call(this, logicalId, resourceType, properties, log);
  }

  updateGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    log: MaskedLogSinks,
    claimed: InlinePolicyClaimed | undefined,
    recordedAttributes?: Record<string, unknown>,
    replay?: PathReplay
  ): Promise<ResourceUpdateResult> {
    return updateGroup.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      log,
      claimed,
      recordedAttributes,
      replay
    );
  }

  deleteGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteGroup.call(this, logicalId, physicalId, resourceType, context);
  }

  detachAllGroupPolicies(
    groupName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return detachAllGroupPolicies.call(this, groupName, log, progress);
  }

  removeAllUsersFromGroup(
    groupName: string,
    log: MaskedLogSinks,
    progress: DeleteProgress | undefined,
    users: User[]
  ): Promise<void> {
    return removeAllUsersFromGroup.call(this, groupName, log, progress, users);
  }

  updateGroupManagedPolicies(
    groupName: string,
    newPolicies: string[] | undefined,
    oldPolicies: string[] | undefined,
    log: MaskedLogSinks
  ): Promise<void> {
    return updateGroupManagedPolicies.call(this, groupName, newPolicies, oldPolicies, log);
  }

  deleteAllGroupInlinePolicies(
    groupName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return deleteAllGroupInlinePolicies.call(this, groupName, log, progress);
  }

  updateGroupInlinePolicies(
    groupName: string,
    newPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
    oldPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
    log: MaskedLogSinks,
    claimed: InlinePolicyClaimed | undefined,
    preparedRespells?: Map<string, PreparedRespell>
  ): Promise<void> {
    return updateGroupInlinePolicies.call(
      this,
      groupName,
      newPolicies,
      oldPolicies,
      log,
      claimed,
      preparedRespells
    );
  }

  createUserToGroupAddition(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    log: MaskedLogSinks
  ): Promise<ResourceCreateResult> {
    return createUserToGroupAddition.call(this, logicalId, resourceType, properties, log);
  }

  updateUserToGroupAddition(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    log: MaskedLogSinks
  ): Promise<ResourceUpdateResult> {
    return updateUserToGroupAddition.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      log
    );
  }

  deleteUserToGroupAddition(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteUserToGroupAddition.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      context
    );
  }

  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    return resourceIdentity.call(this, physicalId, resourceType, context);
  }

  readIdIfExists(resourceType: UserOrGroupType, name: string): Promise<string | undefined> {
    return readIdIfExists.call(this, resourceType, name);
  }

  /**
   * ListGroupsForUser returns its own order, not the template's, so Groups compares
   * order-insensitively.
   */
  getDriftUnorderedPaths(resourceType: string): string[] {
    return resourceType === 'AWS::IAM::User' ? ['Groups'] : [];
  }

  getDriftReadbackKeys(resourceType: string): string[] {
    return getDriftReadbackKeys.call(this, resourceType);
  }

  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    return getDriftUnknownPaths.call(this, resourceType, properties);
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: import('../../types/resource.js').ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties, context);
  }

  readUserCurrentState(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: import('../../types/resource.js').ReadCurrentStateContext,
    logicalId?: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUserCurrentState.call(this, physicalId, properties, context, logicalId);
  }

  readGroupCurrentState(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: import('../../types/resource.js').ReadCurrentStateContext,
    logicalId?: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readGroupCurrentState.call(this, physicalId, properties, context, logicalId);
  }

  collectInlinePolicies(
    kind: 'user' | 'group',
    physicalId: string,
    statePolicies: Array<{ PolicyName?: string }>,
    context: import('../../types/resource.js').ReadCurrentStateContext | undefined
  ): Promise<Array<{ PolicyName: string; PolicyDocument: unknown }>> {
    return collectInlinePolicies.call(this, kind, physicalId, statePolicies, context);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  importUser(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importUser.call(this, input);
  }

  importGroup(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importGroup.call(this, input);
  }

  importUserToGroupAddition(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importUserToGroupAddition.call(this, input);
  }
}
