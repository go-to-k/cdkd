import {
  IAMClient,
  CreateInstanceProfileCommand,
  DeleteInstanceProfileCommand,
  GetInstanceProfileCommand,
  AddRoleToInstanceProfileCommand,
  RemoveRoleFromInstanceProfileCommand,
  UntagInstanceProfileCommand,
  NoSuchEntityException,
  type InstanceProfile,
  type Tag,
} from '@aws-sdk/client-iam';
import { getLogger } from '../../utils/logger.js';
import { definedAttributes } from '../attribute-map.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { IamCreateClientCache } from './iam-create-client.js';
import { acceptingOwnReplay } from './ambiguous-create.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markDeleteStarted } from '../delete-started.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { assertRecordedIdentity, RecordedIdentityError } from '../recorded-identity.js';
import { generateResourceNameWithFallback } from '../resource-name.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import { iamEntityLeftByThisCreate } from './iam-replay-adopt.js';
import { verifyOwnIdentityBeforeUpdate } from './iam-policy/principal-identity.js';
import {
  compareProfileRoleWrites,
  planProfileRoleChanges,
  swapProfileRoles,
} from './iam-instance-profile-roles.js';
import { instanceProfileReadbackKeys } from './iam-instance-profile-readback-keys.js';
import { readPrincipalLists } from '../iam-policy-targets.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { safeMsg } from '../../utils/display-safe.js';
import { OWN_WRITE_REREAD_DELAYS_MS, warnUnsettledMember } from '../settle-after-own-write.js';
import {
  declaredStringList,
  settleOwnWriteMembers,
  stringListMember,
} from '../settle-own-write-members.js';

import { RECREATE_MARKER_TAG_KEY } from '../../deployment/rollback-executor/recreate-marker-tag.js';
import { clearOwnWriteRemovals, takeOwnWriteRemovals } from '../own-write-removals.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';

const INSTANCE_PROFILE_TYPE = 'AWS::IAM::InstanceProfile';

function isInstanceProfileName(id: string): boolean {
  return /^[\w+=,.@-]{1,128}$/.test(id);
}

function instanceProfileIdentityToken(id: string | undefined): string | undefined {
  return typeof id === 'string' && id !== '' ? id : undefined;
}

export class IAMInstanceProfileProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::IAM::InstanceProfile']);
  private iamClient: IAMClient;
  /** CreateInstanceProfile must use this client, which does not SDK-retry a 5xx. */
  private readonly createClient = new IamCreateClientCache(() => this.iamClient);
  private logger = getLogger().child('IAMInstanceProfileProvider');
  protected ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  /**
   * Never quote AWS text: it is persisted and can name the caller ARN. `build` runs twice, so it
   * must be side-effect free.
   */
  private wrapMaskedError(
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
    ['AWS::IAM::InstanceProfile', new Set(['InstanceProfileName', 'Path', 'Roles'])],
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
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): string[] | undefined {
    const principals = readPrincipalLists({ Roles: properties['Roles'] });
    if ('malformed' in principals) {
      throw new ProvisioningError(
        `Roles of IAM instance profile ${logicalId} is not a list of IAM role names — no ` +
          `instance profile was created`,
        resourceType,
        logicalId
      );
    }
    return principals.lists.Roles;
  }

  async refuseCreateAfterReads(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: RefuseCreateAfterReadsContext
  ): Promise<void> {
    const { instanceProfileName, log } = this.createSinks(logicalId, properties, context);
    const roles = this.createPreflight(logicalId, resourceType, properties, context);
    await this.compareCreateRoles(logicalId, resourceType, instanceProfileName, roles, log);
  }

  private createSinks(
    logicalId: string,
    properties: Record<string, unknown>,
    context: CreateContext | undefined
  ): { instanceProfileName: string; log: MaskedLogSinks } {
    const instanceProfileName = generateResourceNameWithFallback(
      properties['InstanceProfileName'] as string | undefined,
      logicalId,
      { maxLength: 128 }
    );
    // The derived physical name no longer matches the secret it came from, so add it as a mask
    // needle.
    const log = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [[properties['InstanceProfileName'], instanceProfileName]]
    );
    return { instanceProfileName, log };
  }

  private async compareCreateRoles(
    logicalId: string,
    resourceType: string,
    instanceProfileName: string,
    roles: string[] | undefined,
    log: MaskedLogSinks
  ): Promise<void> {
    try {
      await compareProfileRoleWrites({
        client: this.iamClient,
        logicalId,
        physicalId: instanceProfileName,
        added: roles ?? [],
        removed: [],
        warn: (message) => log.warn(message),
      });
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create IAM instance profile ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            instanceProfileName,
            cause
          )
      );
    }
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { instanceProfileName, log } = this.createSinks(logicalId, properties, context);
    const { value: v } = log;
    log.debug(`Creating IAM instance profile ${logicalId}`);
    const path = (properties['Path'] as string | undefined) || '/';
    const roles = this.createPreflight(logicalId, resourceType, properties, context);
    await this.compareCreateRoles(logicalId, resourceType, instanceProfileName, roles, log);

    const marker = context?.replayingState === true ? recreateMarkerTags(properties['Tags']) : [];
    let leftBehind = false;
    let createdProfileIdentity: string | undefined;
    try {
      const createClient = await this.createClient.get();
      let profile: InstanceProfile | undefined;
      let adopted = false;
      try {
        profile = (
          await createClient.send(
            new CreateInstanceProfileCommand({
              InstanceProfileName: instanceProfileName,
              Path: path,
              ...(marker.length > 0 && { Tags: marker }),
            })
          )
        ).InstanceProfile;
      } catch (createError) {
        profile = await iamEntityLeftByThisCreate({
          logicalId,
          resourceType,
          noun: 'instance profile',
          displayName: instanceProfileName,
          createError,
          namesThisEntity: (reported) => reported === instanceProfileName,
          read: async () =>
            (
              await this.iamClient.send(
                new GetInstanceProfileCommand({ InstanceProfileName: instanceProfileName })
              )
            ).InstanceProfile,
          identityOf: (live) => instanceProfileIdentityToken(live?.InstanceProfileId),
          log,
        });
        if (profile === undefined) throw createError;
        adopted = true;
      }
      leftBehind = true;
      createdProfileIdentity = instanceProfileIdentityToken(profile?.InstanceProfileId);
      if (!adopted) {
        reportCreatedResource(logicalId, resourceType, instanceProfileName, createdProfileIdentity);
        log.debug(`Created IAM instance profile: ${v(instanceProfileName)}`);
      }

      const attachedRoles: string[] = [];
      // Re-adding an attached role fails with LimitExceeded; IAM role names are case-insensitive.
      const heldRoles = new Set(profile?.Roles?.map((role) => role.RoleName?.toLowerCase()));
      try {
        if (roles && Array.isArray(roles)) {
          for (const roleName of roles) {
            throwIfDeadlineExpired();
            if (heldRoles.has(roleName.toLowerCase())) continue;
            await acceptingOwnReplay(
              new AddRoleToInstanceProfileCommand({
                InstanceProfileName: instanceProfileName,
                RoleName: roleName,
              }),
              (command) => this.iamClient.send(command),
              // A profile holds one role, and this create has added none yet.
              (error) => error.name === 'LimitExceededException' && attachedRoles.length === 0
            );
            attachedRoles.push(roleName);
            log.debug(`Added role ${v(roleName)} to instance profile ${v(instanceProfileName)}`);
          }
        }
      } catch (innerError) {
        if (!adopted) {
          try {
            await continueAfterDeadline(async () => {
              for (const roleName of attachedRoles) {
                throwIfDeadlineExpired();
                try {
                  await this.iamClient.send(
                    new RemoveRoleFromInstanceProfileCommand({
                      InstanceProfileName: instanceProfileName,
                      RoleName: roleName,
                    })
                  );
                } catch (err) {
                  if (!(err instanceof NoSuchEntityException)) throw err;
                }
              }
              await this.iamClient.send(
                new DeleteInstanceProfileCommand({ InstanceProfileName: instanceProfileName })
              );
              retractCreatedResource(logicalId, resourceType, instanceProfileName);
              leftBehind = false;
              log.debug(
                `Cleaned up partially-created IAM instance profile ${logicalId} (${v(instanceProfileName)}) after wiring failure`
              );
            });
          } catch (cleanupError) {
            // Build commands through the masker so a secret name is withheld; quote the `<name>`
            // hole, or the shell reads redirections.
            const aws = pasteableAwsCommand(log.mask);
            const cleanupFailure = describeAwsFailure(cleanupError);
            const cleanupHead = `Failed to clean up partially-created IAM instance profile ${logicalId} (${v(instanceProfileName)}): `;
            if (cleanupFailure.redacted) log.debug(`${cleanupHead}${v(cleanupFailure.detail)}`);
            log.warn(
              `${cleanupHead}${cleanupFailure.redacted ? `${v(cleanupFailure.summary)} ` : `${v(cleanupFailure.detail)}. `}Manual deletion may be required before the next deploy: remove every role (${aws`aws iam remove-role-from-instance-profile --instance-profile-name ${instanceProfileName} --role-name '<name>'`.render()}) then ${aws`aws iam delete-instance-profile --instance-profile-name ${instanceProfileName}`.render()}`
            );
          }
        }
        throw markAuxiliaryFailure(innerError, logicalId);
      }

      log.debug(
        `Successfully created IAM instance profile ${logicalId}: ${v(instanceProfileName)}`
      );

      return {
        physicalId: instanceProfileName,
        attributes: {
          Arn: profile?.Arn,
          ...definedAttributes({ InstanceProfileId: createdProfileIdentity }),
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapMaskedError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create IAM instance profile ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            instanceProfileName,
            cause
          )
      );
      if (leftBehind) {
        markCreatedBeforeFailure(
          thrown,
          logicalId,
          resourceType,
          instanceProfileName,
          createdProfileIdentity
        );
      }
      throw thrown;
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    const log = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [
        [properties['InstanceProfileName'], physicalId],
        [previousProperties['InstanceProfileName'], physicalId],
      ]
    );
    const { value: v } = log;
    log.debug(`Updating IAM instance profile ${logicalId}: ${v(physicalId)}`);
    clearOwnWriteRemovals(INSTANCE_PROFILE_TYPE, physicalId);

    const roles = await planProfileRoleChanges({
      client: this.iamClient,
      properties,
      previousProperties,
      context,
      logicalId,
      resourceType,
      physicalId,
      warn: (message) => log.warn(message),
    });

    try {
      const ownRead = await verifyOwnIdentityBeforeUpdate({
        label: 'IAM instance profile',
        resourceType,
        permission: 'iam:GetInstanceProfile',
        logicalId,
        physicalId,
        recordedAttributes: context?.recordedAttributes,
        read: () =>
          this.iamClient.send(new GetInstanceProfileCommand({ InstanceProfileName: physicalId })),
        idOf: (response) =>
          response.InstanceProfile?.InstanceProfileName?.toLowerCase() === physicalId.toLowerCase()
            ? response.InstanceProfile.InstanceProfileId
            : undefined,
      });
      const skipRemoval = await compareProfileRoleWrites({
        client: this.iamClient,
        logicalId,
        physicalId,
        added: roles.added,
        removed: roles.removed,
        warn: (message) => log.warn(message),
      });
      await swapProfileRoles({
        client: this.iamClient,
        logicalId,
        physicalId,
        roles,
        skipRemoval,
        holdsRole: (roleName, error) => this.holdsRole(physicalId, roleName, error),
        log,
      });

      if (
        recreateMarkerTags(previousProperties['Tags']).length > 0 &&
        recreateMarkerTags(properties['Tags']).length === 0
      ) {
        await this.iamClient.send(
          new UntagInstanceProfileCommand({
            InstanceProfileName: physicalId,
            TagKeys: [RECREATE_MARKER_TAG_KEY],
          })
        );
      }

      log.debug(`Successfully updated IAM instance profile ${logicalId}`);
      const getResponse =
        ownRead ??
        (await this.iamClient.send(
          new GetInstanceProfileCommand({ InstanceProfileName: physicalId })
        ));

      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          Arn: getResponse.InstanceProfile?.Arn,
          ...definedAttributes({
            InstanceProfileId: instanceProfileIdentityToken(
              getResponse.InstanceProfile?.InstanceProfileId
            ),
          }),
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
            `Failed to update IAM instance profile ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  private async holdsRole(profileName: string, roleName: string, error: unknown): Promise<boolean> {
    const name = (error as { name?: unknown } | null)?.name;
    if (name !== 'LimitExceededException' && name !== 'EntityAlreadyExistsException') return false;
    try {
      const response = await this.iamClient.send(
        new GetInstanceProfileCommand({ InstanceProfileName: profileName })
      );
      return (response.InstanceProfile?.Roles ?? []).some(
        (r) => r.RoleName?.toLowerCase() === roleName.toLowerCase()
      );
    } catch {
      return false;
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    log.debug(`Deleting IAM instance profile ${logicalId}: ${physicalId}`);
    let stripped = false;

    try {
      let roles: string[] = [];
      try {
        const readProfile = async () => {
          const response = await this.iamClient.send(
            new GetInstanceProfileCommand({ InstanceProfileName: physicalId })
          );
          roles =
            response.InstanceProfile?.Roles?.map((r) => r.RoleName).filter(
              (name): name is string => !!name
            ) || [];
          // Compare ignoring case: profile names are case-insensitive and an imported record may
          // differ in case.
          return response.InstanceProfile?.InstanceProfileName?.toLowerCase() ===
            physicalId.toLowerCase()
            ? response.InstanceProfile.InstanceProfileId
            : undefined;
        };
        await assertRecordedIdentity({
          label: 'IAM instance profile',
          resourceType,
          logicalId,
          physicalId,
          liveId: await readProfile(),
          reread: readProfile,
          context,
        });
      } catch (error) {
        if (error instanceof NoSuchEntityException) {
          const clientRegion = await this.iamClient.config.region();
          assertRegionMatch(
            clientRegion,
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logGoneOnDelete(logicalId, physicalId, context, log);
          return;
        }
        throw error;
      }

      for (const roleName of roles) {
        throwIfDeadlineExpired();
        try {
          await this.iamClient.send(
            new RemoveRoleFromInstanceProfileCommand({
              InstanceProfileName: physicalId,
              RoleName: roleName,
            })
          );
          stripped = true;
          log.debug(`Removed role ${roleName} from instance profile ${physicalId}`);
        } catch (error) {
          if (!(error instanceof NoSuchEntityException)) {
            throw error;
          }
        }
      }

      await this.iamClient.send(
        new DeleteInstanceProfileCommand({ InstanceProfileName: physicalId })
      );

      log.debug(`Successfully deleted IAM instance profile ${logicalId}`);
    } catch (error) {
      if (error instanceof NoSuchEntityException) {
        const clientRegion = await this.iamClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logGoneOnDelete(logicalId, physicalId, context, log);
        return;
      }
      if (error instanceof RecordedIdentityError) throw error;
      const cause = error instanceof Error ? error : undefined;
      const { mask } = log;
      const failure = this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            mask(`Failed to delete IAM instance profile ${logicalId}: ${text}`),
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      const marked =
        error instanceof Error && error.name.includes('NotFound') ? markNotGone(failure) : failure;
      throw stripped ? markDeleteStarted(marked) : marked;
    }
  }

  private logGoneOnDelete(
    logicalId: string,
    physicalId: string,
    context: DeleteContext | undefined,
    log: MaskedLogSinks
  ): void {
    if (context?.failedCreateOrphan === true) {
      this.logger.info(
        safeMsg`  IAM instance profile ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
      );
    } else {
      log.debug(`Instance profile ${log.value(physicalId)} does not exist, skipping deletion`);
    }
  }

  async isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    if (resourceType !== INSTANCE_PROFILE_TYPE) return 'unknown';
    if (!isInstanceProfileName(journaledPhysicalId) || !isInstanceProfileName(record.physicalId)) {
      return 'unknown';
    }
    if (journaledPhysicalId === record.physicalId) return 'same';
    if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
    const clientRegion = await this.iamClient.config.region();
    if (clientRegion !== context.expectedRegion) return 'unknown';
    const recordId = await this.readIdIfExists(record.physicalId);
    if (recordId === undefined) return 'unknown';
    const journaledId = await this.readIdIfExists(journaledPhysicalId);
    if (journaledId === undefined) return 'different';
    return journaledId === recordId ? 'same' : 'different';
  }

  async resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    if (resourceType !== INSTANCE_PROFILE_TYPE || !isInstanceProfileName(physicalId)) {
      return undefined;
    }
    const clientRegion = await this.iamClient.config.region();
    if (clientRegion !== context.expectedRegion) return undefined;
    const id = await this.readIdIfExists(physicalId);
    return id === undefined ? RESOURCE_NOT_FOUND : id;
  }

  /** Only NoSuchEntity means gone; a failed or mismatched read must throw. */
  private async readIdIfExists(name: string): Promise<string | undefined> {
    let answeredName: string | undefined;
    let id: string | undefined;
    try {
      const response = await this.iamClient.send(
        new GetInstanceProfileCommand({ InstanceProfileName: name })
      );
      answeredName = response.InstanceProfile?.InstanceProfileName;
      id = response.InstanceProfile?.InstanceProfileId;
    } catch (error) {
      if (error instanceof NoSuchEntityException) return undefined;
      throw error;
    }
    if (answeredName !== name) {
      throw new Error('IAM answered for another instance profile than the one asked for');
    }
    const token = instanceProfileIdentityToken(id);
    if (token === undefined) throw new Error('IAM returned no InstanceProfileId');
    return token;
  }

  readonly getDriftReadbackKeys = instanceProfileReadbackKeys;

  async readCurrentState(
    physicalId: string,
    logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    // Must be taken before the first await.
    const removed =
      context?.afterOwnWrite === true
        ? takeOwnWriteRemovals(INSTANCE_PROFILE_TYPE, physicalId)?.get('Roles')
        : undefined;
    let profile;
    try {
      const resp = await this.iamClient.send(
        new GetInstanceProfileCommand({ InstanceProfileName: physicalId })
      );
      profile = resp.InstanceProfile;
    } catch (err) {
      if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
      throw err;
    }
    if (!profile) return undefined;

    const result: Record<string, unknown> = {};
    if (profile.InstanceProfileName !== undefined) {
      result['InstanceProfileName'] = profile.InstanceProfileName;
    }
    if (profile.Path !== undefined) result['Path'] = profile.Path;
    result['Roles'] = profileRoleNames(profile);
    if (recreateMarkerTags(properties?.['Tags']).length > 0) {
      result['Tags'] = recreateMarkerTags(profile.Tags);
    }

    const declared =
      context?.afterOwnWrite === true ? declaredStringList(properties?.['Roles']) : undefined;
    if (declared !== undefined || (removed?.size ?? 0) > 0) {
      await settleOwnWriteMembers(
        result,
        [
          stringListMember(
            'Roles',
            declared ?? [],
            async () => {
              const resp = await this.iamClient.send(
                new GetInstanceProfileCommand({ InstanceProfileName: physicalId })
              );
              return resp.InstanceProfile
                ? { value: profileRoleNames(resp.InstanceProfile) }
                : 'failed';
            },
            removed,
            (entry) => entry.toLowerCase()
          ),
        ],
        this.ownWriteRereadDelaysMs,
        (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::InstanceProfile', key)
      );
    }
    return result;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'InstanceProfileName');
    if (explicit) {
      try {
        const resp = await this.iamClient.send(
          new GetInstanceProfileCommand({ InstanceProfileName: explicit })
        );
        return {
          physicalId: explicit,
          attributes: definedAttributes({
            Arn: resp.InstanceProfile?.Arn,
            InstanceProfileId: instanceProfileIdentityToken(
              resp.InstanceProfile?.InstanceProfileId
            ),
          }),
        };
      } catch (err) {
        if (err instanceof NoSuchEntityException) return null;
        throw err;
      }
    }

    // No aws:cdk:path tag lookup: AWS rejects `aws:` tags, so none can match.
    return null;
  }
}

/** The type has no `Tags` property: the only tag cdkd sends, reads or removes is its own marker. */
function recreateMarkerTags(tags: unknown): Tag[] {
  return Array.isArray(tags)
    ? tags.filter((tag: Tag | undefined) => tag?.Key === RECREATE_MARKER_TAG_KEY)
    : [];
}

function profileRoleNames(profile: {
  Roles?: Array<{ RoleName?: string | undefined }> | undefined;
}): string[] {
  return (profile.Roles ?? []).map((r) => r.RoleName).filter((n): n is string => !!n);
}
