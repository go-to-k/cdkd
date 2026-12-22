import { GetWebACLCommand, WAFV2Client } from '@aws-sdk/client-wafv2';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { create, createPreflight } from './wafv2/create.js';
import { update, applyTagDiff } from './wafv2/update.js';
import { deleteImpl } from './wafv2/delete.js';
import { readCurrentState, importImpl } from './wafv2/read-state.js';

const WEB_ACL_ARN =
  /^arn:aws[a-z-]*:wafv2:[a-z0-9-]+:\d{12}:(regional|global)\/webacl\/([^/]+)\/([^/]+)$/;

const WEB_ACL_KEYS: readonly string[] = [
  'AnalyticsConfig',
  'ApplicationConfig',
  'AssociationConfig',
  'CaptchaConfig',
  'ChallengeConfig',
  'CustomResponseBodies',
  'DataProtectionConfig',
  'DefaultAction',
  'Description',
  'MonetizationConfig',
  'Name',
  'OnSourceDDoSProtectionConfig',
  'Rules',
  'Scope',
  'Tags',
  'TokenDomains',
  'VisibilityConfig',
];

export class WAFv2WebACLProvider implements ResourceProvider {
  private wafv2Client?: WAFV2Client;
  private createClient?: WAFV2Client;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('WAFv2WebACLProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::WAFv2::WebACL',
      new Set([
        'Name',
        'Scope',
        'Tags',
        'DefaultAction',
        'Description',
        'Rules',
        'VisibilityConfig',
        'CustomResponseBodies',
        'CaptchaConfig',
        'ChallengeConfig',
        'TokenDomains',
        'AssociationConfig',
        'DataProtectionConfig',
        'OnSourceDDoSProtectionConfig',
        'ApplicationConfig',
        'MonetizationConfig',
        'AnalyticsConfig',
      ]),
    ],
  ]);

  getClient(): WAFV2Client {
    if (!this.wafv2Client) {
      // Build both clients together so they capture the identity active at the same moment.
      this.wafv2Client = new WAFV2Client({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new WAFV2Client({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.wafv2Client;
  }

  /**
   * CreateWebACL has no idempotency token: an SDK replay after a 5xx hits a false duplicate. Never
   * adopt by name.
   */
  getCreateClient(): WAFV2Client {
    this.getClient();
    return this.createClient as WAFV2Client;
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

  /**
   * Thrown messages are persisted, so AWS error text (may name role ARNs) stays out. `build` runs
   * twice: keep it side-effect free.
   */
  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  applyTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, arn, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::WAFv2::WebACL' ? WEB_ACL_KEYS : [];
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::WAFv2::WebACL') return undefined;
    const arn = WEB_ACL_ARN.exec(physicalId);
    const [, scope, name, id] = arn ?? [];
    if (
      !arn ||
      !arnInRegion(physicalId, 'wafv2', context.expectedRegion, /^(?:regional|global)\//)
    ) {
      return undefined;
    }
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const { WebACL } = await client.send(
          new GetWebACLCommand({
            Name: name,
            Id: id,
            Scope: scope === 'global' ? 'CLOUDFRONT' : 'REGIONAL',
          })
        );
        return WebACL?.ARN === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'WAFNonexistentItemException')
    );
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
