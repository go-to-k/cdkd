import {
  DLMClient,
  CreateLifecyclePolicyCommand,
  UpdateLifecyclePolicyCommand,
  DeleteLifecyclePolicyCommand,
  GetLifecyclePolicyCommand,
  GetLifecyclePoliciesCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
  type CreateLifecyclePolicyCommandInput,
  type CreateLifecyclePolicyCommandOutput,
  type UpdateLifecyclePolicyCommandInput,
  type PolicyDetails,
  type CrossRegionCopyTarget,
  type CrossRegionCopyConfiguration,
  type Exclusions,
} from '@aws-sdk/client-dlm';
import { getLogger } from '../../utils/logger.js';
import { deployReplaceCommand } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { normalizeAwsTagsToCfn } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  type CfnTagEntry,
} from '../tag-list.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  CreateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  AmbiguousCreateLatch,
  RecentIdSet,
  isInsideWindow,
  replayedSendWindow,
  withoutServerErrorRetries,
  type AmbiguousCreateWindow,
} from './ambiguous-create.js';
import { orphanCommandRegionArg, reportPossibleOrphans } from './orphan-report.js';
import { keptOnRemovalWarning } from './dlm-lifecycle-policy/kept-on-removal-warning.js';
import { readLifecyclePolicyAbsence } from './dlm-lifecycle-policy/absence.js';
import { projectDeclaredDriftPair, undeclaredDriftKeys } from '../drift-declared-projection.js';
import {
  DEFAULT_POLICY_SHORTHAND_KEYS,
  DLM_CONFIGURATION_KEYS,
  DLM_FILLED_DEFAULTS,
  KEPT_ON_REMOVAL,
  REPLACE_ONLY_KEYS,
  keptRemovedNames,
  withScheduleDefaults,
} from './dlm-lifecycle-policy/policy-fields.js';
import { withoutRefusedEmptyLists } from '../refused-empty-lists.js';

const createLifecyclePolicyLatch = new AmbiguousCreateLatch('dlm:CreateLifecyclePolicy');
const policiesCreatedByThisProcess = new RecentIdSet();

export function resetLifecyclePolicyCreateRetryStateForTests(): void {
  createLifecyclePolicyLatch.resetForTests();
  policiesCreatedByThisProcess.resetForTests();
}

export class DLMLifecyclePolicyProvider implements ResourceProvider {
  private client: DLMClient | undefined;
  private createClient: DLMClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('DLMLifecyclePolicyProvider');

  /** `build` must pass `error` as `cause`, and runs twice, so it must be free of side effects. */
  private wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const m = maskerOrIdentity(mask);
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
    this.logger.debug(m(build(m(failure.detail)).message));
    const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::DLM::LifecyclePolicy',
      new Set<string>([
        'Description',
        'ExecutionRoleArn',
        'State',
        'PolicyDetails',
        'Tags',
        'DefaultPolicy',
        'CreateInterval',
        'RetainInterval',
        'CopyTags',
        'ExtendDeletion',
        'CrossRegionCopyTargets',
        'Exclusions',
        'PolicyClass',
        'CrossRegionCopyConfiguration',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::DLM::LifecyclePolicy',
      new Set<string>([...KEPT_ON_REMOVAL, 'Tags', ...REPLACE_ONLY_KEYS]),
    ],
  ]);

  private getClient(): DLMClient {
    if (!this.client) {
      this.client = new DLMClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.client;
  }

  /**
   * No SDK retry on 5xx: CreateLifecyclePolicy has no idempotency token, so a replay can create a
   * second policy.
   */
  private getCreateClient(): DLMClient {
    if (!this.createClient) {
      this.createClient = withoutServerErrorRetries(
        new DLMClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.createClient;
  }

  /**
   * Detection only: a matching description is not attribution. GetLifecyclePolicies has no
   * pagination: one call returns every policy in the region.
   */
  private async reportPossibleOrphanPolicies(
    logicalId: string,
    input: CreateLifecyclePolicyCommandInput,
    window: AmbiguousCreateWindow,
    log: MaskedLogSinks
  ): Promise<void> {
    const description = input.Description ?? '';
    const isDefault = input.DefaultPolicy != null;
    const kind = isDefault ? 'a default lifecycle policy' : 'a lifecycle policy';
    const aws = pasteableAwsCommand(log.mask);
    const regionArg = await orphanCommandRegionArg(this.getClient(), aws);
    await reportPossibleOrphans(logicalId, window, log, {
      action: 'CreateLifecyclePolicy',
      service: 'DLM',
      listAction: 'GetLifecyclePolicies',
      subject:
        description === ''
          ? `${kind} with no description`
          : `${kind} described ${log.value(description)}`,
      noun: 'lifecycle policy(ies)',
      list: async () => {
        const page = await this.getClient().send(new GetLifecyclePoliciesCommand({}));
        const ids: string[] = [];
        for (const summary of page.Policies ?? []) {
          const id = summary.PolicyId;
          if (
            !id ||
            (summary.Description ?? '') !== description ||
            (summary.DefaultPolicy === true) !== isDefault ||
            summary.PolicyClass !== input.PolicyClass ||
            policiesCreatedByThisProcess.has(id)
          ) {
            continue;
          }
          let created: Date | undefined;
          let defaultType: string | undefined;
          try {
            const detail = await this.getClient().send(
              new GetLifecyclePolicyCommand({ PolicyId: id })
            );
            created = detail.Policy?.DateCreated;
            defaultType = detail.Policy?.PolicyDetails?.ResourceType;
          } catch (error) {
            if (error instanceof ResourceNotFoundException) continue;
            throw error;
          }
          if (isDefault && defaultType !== undefined && defaultType !== input.DefaultPolicy) {
            continue;
          }
          if (isInsideWindow(created, window)) ids.push(id);
        }
        return { ids, truncated: false };
      },
      inspect: (id) => aws`aws dlm get-lifecycle-policy --policy-id ${id}${regionArg}`.render(),
      remove: (id) => aws`aws dlm delete-lifecycle-policy --policy-id ${id}${regionArg}`.render(),
    });
  }

  private toSdkFields(
    properties: Record<string, unknown>
  ): Omit<UpdateLifecyclePolicyCommandInput, 'PolicyId'> {
    properties = withoutRefusedEmptyLists('AWS::DLM::LifecyclePolicy', properties, 'update');
    return {
      ...(properties['ExecutionRoleArn'] != null && {
        ExecutionRoleArn: properties['ExecutionRoleArn'] as string,
      }),
      ...(properties['Description'] != null && {
        Description: properties['Description'] as string,
      }),
      ...(properties['State'] != null && {
        State: properties['State'] as UpdateLifecyclePolicyCommandInput['State'],
      }),
      ...(properties['PolicyDetails'] != null && {
        PolicyDetails: properties['PolicyDetails'] as PolicyDetails,
      }),
      ...(properties['CreateInterval'] != null && {
        CreateInterval: properties['CreateInterval'] as number,
      }),
      ...(properties['RetainInterval'] != null && {
        RetainInterval: properties['RetainInterval'] as number,
      }),
      ...(properties['CopyTags'] != null && {
        CopyTags: properties['CopyTags'] as boolean,
      }),
      ...(properties['ExtendDeletion'] != null && {
        ExtendDeletion: properties['ExtendDeletion'] as boolean,
      }),
      ...(properties['CrossRegionCopyTargets'] != null && {
        CrossRegionCopyTargets: properties['CrossRegionCopyTargets'] as CrossRegionCopyTarget[],
      }),
      ...(properties['CrossRegionCopyConfiguration'] != null && {
        CrossRegionCopyConfiguration: properties[
          'CrossRegionCopyConfiguration'
        ] as CrossRegionCopyConfiguration,
      }),
      ...(properties['Exclusions'] != null && {
        Exclusions: properties['Exclusions'] as Exclusions,
      }),
    };
  }

  private async fetchPolicyArn(policyId: string): Promise<string> {
    const response = await this.getClient().send(
      new GetLifecyclePolicyCommand({ PolicyId: policyId })
    );
    return response.Policy?.PolicyArn ?? '';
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
  ): { desiredTags: CfnTagEntry[] } {
    return { desiredTags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId) };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating DLM Lifecycle Policy ${logicalId}`);
    const { desiredTags } = this.createPreflight(logicalId, resourceType, properties, context);
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);

    try {
      const tags =
        desiredTags.length > 0
          ? Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]))
          : undefined;
      const input: CreateLifecyclePolicyCommandInput = {
        ...this.toSdkFields(properties),
        ...(properties['DefaultPolicy'] != null && {
          DefaultPolicy: properties[
            'DefaultPolicy'
          ] as CreateLifecyclePolicyCommandInput['DefaultPolicy'],
        }),
        ...(properties['PolicyClass'] != null && {
          PolicyClass: properties[
            'PolicyClass'
          ] as CreateLifecyclePolicyCommandInput['PolicyClass'],
        }),
        ...(tags && { Tags: tags }),
      } as CreateLifecyclePolicyCommandInput;

      const orphanWindow = createLifecyclePolicyLatch.take(logicalId);
      if (orphanWindow !== undefined) {
        await this.reportPossibleOrphanPolicies(logicalId, input, orphanWindow, log);
      }
      const attemptStartMs = Date.now();
      let response: CreateLifecyclePolicyCommandOutput;
      try {
        response = await this.getCreateClient().send(new CreateLifecyclePolicyCommand(input));
      } catch (error) {
        createLifecyclePolicyLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
        throw error;
      }
      if (!response.PolicyId) {
        throw new Error('CreateLifecyclePolicy did not return a PolicyId');
      }
      policiesCreatedByThisProcess.add(response.PolicyId);
      const replayWindow = replayedSendWindow(response, attemptStartMs);
      if (replayWindow !== undefined) {
        await this.reportPossibleOrphanPolicies(logicalId, input, replayWindow, log);
      }

      // Best-effort: failing create() here would make the engine retry it and create a second
      // policy.
      let arn = '';
      try {
        arn = await this.fetchPolicyArn(response.PolicyId);
      } catch (err) {
        log.warn(
          `Created DLM Lifecycle Policy ${response.PolicyId} but could not fetch its ARN: ${log.value(describeAwsFailure(err).detail)}`
        );
      }

      this.logger.debug(
        `Successfully created DLM Lifecycle Policy ${logicalId}: ${response.PolicyId}`
      );
      return {
        physicalId: response.PolicyId,
        attributes: arn ? { Arn: arn } : {},
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create DLM Lifecycle Policy ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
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
    // Must precede the replace-only refusal: a replacement is the wrong advice when the region
    // disagrees.
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    const replaceOnly = REPLACE_ONLY_KEYS.find(
      (key) => JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])
    );
    if (replaceOnly !== undefined) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${replaceOnly} cannot be changed in place; ` +
          `re-run with ${deployReplaceCommand()} to recreate the policy ` +
          `(--replace is a boolean flag and takes no resource id; it applies to every ` +
          `resource in the run whose in-place update is refused)`
      );
    }

    const shorthandSent = DEFAULT_POLICY_SHORTHAND_KEYS.filter((key) => properties[key] != null);
    if (properties['PolicyDetails'] != null && shorthandSent.length > 0) {
      throw new ProvisioningError(
        `Failed to update DLM Lifecycle Policy ${logicalId}: PolicyDetails and ` +
          `${shorthandSent.join(', ')} are both set; DLM takes a default or ` +
          `MultiAvailabilityZone policy's fields either at the top level or inside ` +
          `PolicyDetails, not both`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    this.logger.debug(`Updating DLM Lifecycle Policy ${logicalId} (${physicalId})`);

    try {
      // CloudFormation keeps removed policy members (UpdateLifecyclePolicy merges), so send
      // nothing for them.
      await this.getClient().send(
        new UpdateLifecyclePolicyCommand({
          PolicyId: physicalId,
          ...this.toSdkFields(properties),
          ...(properties['CreateInterval'] != null && {
            CreateInterval: Number(properties['CreateInterval']),
          }),
          ...(properties['RetainInterval'] != null && {
            RetainInterval: Number(properties['RetainInterval']),
          }),
        })
      );

      const keptNames = keptRemovedNames(properties, previousProperties, context);
      if (keptNames.length > 0) {
        this.logger.warn(
          keptOnRemovalWarning(
            logicalId,
            keptNames,
            context?.replayingState ? 'rollback' : 'deploy'
          )
        );
      }

      const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
      const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
      if (tagWarning !== undefined) {
        this.logger.warn(tagWarning);
      }
      const arn = await this.fetchPolicyArn(physicalId);
      const tagsChanged = plan.set.size > 0 || plan.remove.length > 0;
      if (tagsChanged && !arn) {
        this.logger.warn(
          `Skipping tag update for DLM Lifecycle Policy ${physicalId}: GetLifecyclePolicy returned no PolicyArn`
        );
      }
      if (tagsChanged && arn) {
        const removedKeys = plan.remove;
        if (removedKeys.length > 0) {
          await this.getClient().send(
            new UntagResourceCommand({ ResourceArn: arn, TagKeys: removedKeys })
          );
          this.logger.debug(
            `Removed ${removedKeys.length} tag(s) from DLM Lifecycle Policy ${physicalId}`
          );
        }
        const tagsToAdd = Object.fromEntries(plan.set);
        if (Object.keys(tagsToAdd).length > 0) {
          await this.getClient().send(
            new TagResourceCommand({ ResourceArn: arn, Tags: tagsToAdd })
          );
          this.logger.debug(
            `Added/updated ${Object.keys(tagsToAdd).length} tag(s) on DLM Lifecycle Policy ${physicalId}`
          );
        }
      }

      return {
        physicalId,
        wasReplaced: false,
        // Omit `attributes` without an ARN: the map replaces the record, so `{}` would erase the
        // recorded `Arn`.
        ...(arn ? { attributes: { Arn: arn } } : {}),
      };
    } catch (error) {
      if (error instanceof ResourceUpdateNotSupportedError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update DLM Lifecycle Policy ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting DLM Lifecycle Policy ${logicalId}: ${physicalId}`);

    try {
      await this.getClient().send(new DeleteLifecyclePolicyCommand({ PolicyId: physicalId }));
      this.logger.debug(`Successfully deleted DLM Lifecycle Policy ${logicalId}`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`DLM Lifecycle Policy ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete DLM Lifecycle Policy ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found means gone; the delete classifiers read any `NotFound` class name
      // as already deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    if (attributeName === 'Id' || attributeName === 'PolicyId') {
      return physicalId;
    }
    if (attributeName !== 'Arn') {
      throw new ProvisioningError(
        `Unknown attribute ${attributeName} for ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    try {
      return await this.fetchPolicyArn(physicalId);
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        undefined,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to resolve Arn for DLM Lifecycle Policy ${physicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const response = await this.getClient().send(
        new GetLifecyclePolicyCommand({ PolicyId: physicalId })
      );
      const policy = response.Policy;
      if (!policy) return undefined;

      const details = policy.PolicyDetails as Record<string, unknown> | undefined;
      // DLM accepts default-policy fields at top level or in `PolicyDetails`, never both: emit the
      // form the record declares.
      const configuration: Record<string, unknown> = {};
      const isDefault = details !== undefined && policy.DefaultPolicy === true;
      const isShorthand = isDefault || (details !== undefined && policy.PolicyClass !== undefined);
      if (details !== undefined && (!isShorthand || properties?.['PolicyDetails'] != null)) {
        configuration['PolicyDetails'] = details;
      } else if (isShorthand) {
        for (const key of DEFAULT_POLICY_SHORTHAND_KEYS) {
          if (details[key] !== undefined) configuration[key] = details[key];
        }
      }
      if (isDefault && typeof details['ResourceType'] === 'string') {
        configuration['DefaultPolicy'] = details['ResourceType'];
      }
      if (policy.PolicyClass !== undefined) configuration['PolicyClass'] = policy.PolicyClass;

      return {
        ...(policy.Description !== undefined && { Description: policy.Description }),
        ...(policy.State !== undefined && { State: policy.State }),
        ...(policy.ExecutionRoleArn !== undefined && {
          ExecutionRoleArn: policy.ExecutionRoleArn,
        }),
        ...configuration,
        Tags: normalizeAwsTagsToCfn(policy.Tags),
      };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }

  getDriftReadbackKeys(): string[] {
    return ['Description', 'ExecutionRoleArn', 'State', 'Tags'];
  }

  /** DLM returns cross-Region arrays in its own order, so compare them unordered. */
  getDriftUnorderedPaths(_resourceType: string): string[] {
    return [
      'CrossRegionCopyConfiguration.Destinations',
      'PolicyDetails.CrossRegionCopyConfiguration.Destinations',
      'CrossRegionCopyTargets',
      'PolicyDetails.CrossRegionCopyTargets',
      'PolicyDetails.Schedules.CrossRegionCopyRules',
      'PolicyDetails.Actions.CrossRegionCopy',
    ];
  }

  getDriftUnknownPaths(_resourceType: string, properties?: Record<string, unknown>): string[] {
    return undeclaredDriftKeys(DLM_CONFIGURATION_KEYS, properties);
  }

  canonicalizeUnsettledProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    const { PolicyDetails, ...others } = properties;
    return PolicyDetails === undefined
      ? properties
      : { ...others, PolicyDetails: withScheduleDefaults(PolicyDetails) };
  }

  canonicalizeDriftPair(
    _resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    const pair = projectDeclaredDriftPair(
      DLM_CONFIGURATION_KEYS,
      baseline,
      aws,
      properties,
      DLM_FILLED_DEFAULTS
    );
    // Older baselines lack these keys: fill from the record, or a revert is refused as a
    // replace-only change.
    let filled = pair.baseline;
    for (const key of REPLACE_ONLY_KEYS) {
      const declared = properties?.[key];
      if (declared !== undefined && declared !== null && !Object.hasOwn(filled, key)) {
        filled = { ...filled, [key]: declared };
      }
    }
    return Promise.resolve(filled === pair.baseline ? pair : { baseline: filled, aws: pair.aws });
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      try {
        const response = await this.getClient().send(
          new GetLifecyclePolicyCommand({ PolicyId: input.knownPhysicalId })
        );
        return response.Policy?.PolicyId
          ? {
              physicalId: input.knownPhysicalId,
              // Omit a missing Arn rather than store '': an empty string would satisfy Fn::GetAtt
              // and block the fallback.
              attributes: response.Policy.PolicyArn ? { Arn: response.Policy.PolicyArn } : {},
            }
          : null;
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return null;
        throw err;
      }
    }

    // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes, so the tag never exists.
    return null;
  }

  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readLifecyclePolicyAbsence(
      this.getClient(),
      physicalId,
      resourceType,
      context.expectedRegion
    );
  }
}
