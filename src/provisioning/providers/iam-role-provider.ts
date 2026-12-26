import { IAMClient } from '@aws-sdk/client-iam';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { IamCreateClientCache } from './iam-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteContext } from '../region-check.js';
import { type MaskedLogSinks, type MaskerFn } from '../masked-retry-logger.js';
import { type DeleteProgress } from '../delete-started.js';
import { type PreparedRespell } from './iam-policy/respell.js';
import type {
  CreateContext,
  UpdateContext,
  InlinePolicyClaimed,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { wrapMaskedError } from './iam-role/shared.js';
import { create, createPreflight } from './iam-role/create.js';
import {
  update,
  updateManagedPolicies,
  updateInlinePolicies,
  updateTags,
} from './iam-role/update.js';
import {
  deleteImpl,
  detachAllManagedPolicies,
  deleteAllInlinePolicies,
  removeFromStackOwnInstanceProfiles,
} from './iam-role/delete.js';
import {
  getAttribute,
  isSameResource,
  resourceIdentity,
  readRoleIdIfExists,
  readCurrentState,
  importImpl,
} from './iam-role/read-state.js';

const ROLE_KEYS: readonly string[] = [
  'AssumeRolePolicyDocument',
  'Description',
  'ManagedPolicyArns',
  'MaxSessionDuration',
  // MaxSigninSessionDuration is omitted: it is read only where declared.
  'Path',
  'PermissionsBoundary',
  'Policies',
  'RoleName',
  'Tags',
];

export class IAMRoleProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::IAM::Role']);
  iamClient: IAMClient;
  readonly createClient = new IamCreateClientCache(() => this.iamClient);
  logger: ConsoleLogger = getLogger().child('IAMRoleProvider');
  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return wrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::IAM::Role',
      new Set([
        'RoleName',
        'AssumeRolePolicyDocument',
        'Description',
        'MaxSessionDuration',
        'MaxSigninSessionDuration',
        'Path',
        'PermissionsBoundary',
        'ManagedPolicyArns',
        'Policies',
        'Tags',
      ]),
    ],
  ]);

  /**
   * UpdateRole treats an absent field as no change; CFn resets a removed Description but keeps a
   * removed MaxSessionDuration.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    ['AWS::IAM::Role', new Map<string, unknown>([['Description', '']])],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::IAM::Role',
      new Set([
        'RoleName',
        'Path',
        'AssumeRolePolicyDocument',
        'PermissionsBoundary',
        'ManagedPolicyArns',
        'Policies',
        'Tags',
        'MaxSessionDuration',
        'MaxSigninSessionDuration',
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
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  detachAllManagedPolicies(
    roleName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return detachAllManagedPolicies.call(this, roleName, log, progress);
  }

  deleteAllInlinePolicies(
    roleName: string,
    log: MaskedLogSinks,
    progress?: DeleteProgress
  ): Promise<void> {
    return deleteAllInlinePolicies.call(this, roleName, log, progress);
  }

  removeFromStackOwnInstanceProfiles(
    roleName: string,
    log: MaskedLogSinks,
    progress: DeleteProgress | undefined,
    holders: readonly string[]
  ): Promise<void> {
    return removeFromStackOwnInstanceProfiles.call(this, roleName, log, progress, holders);
  }

  updateManagedPolicies(
    roleName: string,
    newPolicies: string[] | undefined,
    oldPolicies: string[] | undefined,
    log: MaskedLogSinks
  ): Promise<void> {
    return updateManagedPolicies.call(this, roleName, newPolicies, oldPolicies, log);
  }

  updateInlinePolicies(
    roleName: string,
    newPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
    oldPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
    log: MaskedLogSinks,
    claimed?: InlinePolicyClaimed,
    preparedRespells?: Map<string, PreparedRespell>
  ): Promise<void> {
    return updateInlinePolicies.call(
      this,
      roleName,
      newPolicies,
      oldPolicies,
      log,
      claimed,
      preparedRespells
    );
  }

  updateTags(
    roleName: string,
    resourceType: string,
    logicalId: string,
    newTags: unknown,
    oldTags: unknown,
    log: MaskedLogSinks
  ): Promise<void> {
    return updateTags.call(this, roleName, resourceType, logicalId, newTags, oldTags, log);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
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

  readRoleIdIfExists(roleName: string): Promise<string | undefined> {
    return readRoleIdIfExists.call(this, roleName);
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: import('../../types/resource.js').ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType, properties, context);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::IAM::Role' ? ROLE_KEYS : [];
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}

const STANDALONE_POLICY_SIBLINGS: Record<
  'Roles' | 'Users' | 'Groups',
  { type: string; field: string }
> = {
  Roles: { type: 'AWS::IAM::RolePolicy', field: 'RoleName' },
  Users: { type: 'AWS::IAM::UserPolicy', field: 'UserName' },
  Groups: { type: 'AWS::IAM::GroupPolicy', field: 'GroupName' },
};

/** The returned set's has() ignores case, as IAM does; iteration yields names as written. */
export function collectInlinePolicyNamesManagedBySiblings(
  targetPhysicalId: string,
  context: import('../../types/resource.js').ReadCurrentStateContext | undefined,
  attachmentField: 'Roles' | 'Users' | 'Groups'
): ReadonlySet<string> {
  const result = new Set<string>();
  const folded = new Set<string>();
  const add = result.add.bind(result);
  result.add = (name: string) => {
    folded.add(name.toLowerCase());
    return add(name);
  };
  result.has = (name: string) => typeof name === 'string' && folded.has(name.toLowerCase());
  const siblings = context?.siblings;
  if (!siblings) return result;
  const target = targetPhysicalId.toLowerCase();
  const isTarget = (value: unknown): boolean =>
    typeof value === 'string' && value.toLowerCase() === target;
  const standalone = STANDALONE_POLICY_SIBLINGS[attachmentField];
  for (const sibling of Object.values(siblings)) {
    if (sibling.resourceType === standalone.type) {
      const name = sibling.properties['PolicyName'];
      if (isTarget(sibling.properties[standalone.field]) && typeof name === 'string') {
        result.add(name);
      }
      continue;
    }
    if (sibling.resourceType !== 'AWS::IAM::Policy') continue;
    const attachments = sibling.properties[attachmentField];
    if (!Array.isArray(attachments)) continue;
    if (!attachments.some(isTarget)) continue;
    const name = sibling.properties['PolicyName'];
    if (typeof name === 'string') result.add(name);
  }
  return result;
}
