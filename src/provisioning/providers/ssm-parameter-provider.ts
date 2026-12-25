import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { clientDefaultsFor, type CredentialConfig } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { getAccountInfo } from '../../deployment/intrinsic-function-resolver.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { refuseMalformedDesiredTags, tagMapAsList, type CfnTagEntry } from '../tag-list.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { create, createPreflight } from './ssm-parameter/create.js';
import { update } from './ssm-parameter/update.js';
import { deleteImpl } from './ssm-parameter/delete.js';
import { readCurrentState } from './ssm-parameter/read-state.js';
import { refuseUnwritableParameterId, importImpl } from './ssm-parameter/import.js';

const SSM_PARAMETER_READBACK_KEYS: readonly string[] = [
  'DataType',
  'Policies',
  'Tags',
  'Type',
  'Value',
];

export class SSMParameterProvider implements ResourceProvider {
  ssmClient: SSMClient;
  private createClient: Promise<SSMClient> | undefined;
  private readonly credentialConfig: CredentialConfig;
  logger: ConsoleLogger = getLogger().child('SSMParameterProvider');

  /**
   * build must pass error as cause and runs twice, so keep it side-effect-free; a method so
   * gen-update-wrap-coverage sees the wrap.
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

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SSM::Parameter',
      new Set([
        'Name',
        'Type',
        'Value',
        'Description',
        'Tags',
        'AllowedPattern',
        'Tier',
        'Policies',
        'DataType',
      ]),
    ],
  ]);

  /**
   * A removed Description, AllowedPattern, Tier, DataType or Policies is kept, as CloudFormation
   * keeps it.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SSM::Parameter',
      new Set([
        'Name',
        'Type',
        'Value',
        'Description',
        'Tags',
        'AllowedPattern',
        'Tier',
        'Policies',
        'DataType',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.ssmClient = awsClients.ssm;
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
  }

  /**
   * PutParameter has no idempotency token: an SDK retry of a succeeded 5xx would fail
   * ParameterAlreadyExists, so 5xx is not retried here.
   */
  getCreateClient(): Promise<SSMClient> {
    const shared = this.ssmClient;
    if (!(shared instanceof SSMClient)) return Promise.resolve(shared);
    this.createClient ??= shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(
          new SSMClient({ ...clientDefaultsFor(this.credentialConfig), region })
        ),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  static userTags(tags: CfnTagEntry[]): CfnTagEntry[] {
    return tags.filter((t) => !t.Key.startsWith('aws:'));
  }

  static desiredSsmTags(
    raw: unknown,
    resourceType: string,
    logicalId: string,
    physicalId?: string
  ): CfnTagEntry[] {
    return SSMParameterProvider.userTags(
      refuseMalformedDesiredTags(
        tagMapAsList(raw),
        resourceType,
        logicalId,
        physicalId,
        'Tags',
        'a map of tag keys to scalar values or a list of tags with a non-empty string Key and a scalar Value'
      )
    );
  }

  /**
   * Never throws: it runs after PutParameter committed, so a failure must only omit Arn, not fail
   * the create.
   */
  async buildParameterArn(name: string, mask: MaskerFn): Promise<string | undefined> {
    try {
      return await this.buildParameterArnUnguarded(name);
    } catch (error) {
      const failure = describeAwsFailure(error);
      const head = `Could not build the Arn attribute for SSM parameter ${displaySafe(mask(name))}: `;
      if (failure.redacted) this.logger.debug(mask(`${head}${mask(failure.detail)}`));
      this.logger.warn(
        mask(
          `${head}${failure.redacted ? `${failure.summary} ` : `${failure.detail}. `}` +
            `The parameter itself is ` +
            `unaffected; the Arn is NOT recorded, so an Fn::GetAtt on it will fail until a later ` +
            `deploy records it.`
        )
      );
      return undefined;
    }
  }

  /**
   * Do not guard against an ARN name here: PutParameter rejects ARNs, and import() refuses them at
   * the boundary.
   */
  private async buildParameterArnUnguarded(name: string): Promise<string | undefined> {
    const region = await this.ssmClient.config.region();
    const accountInfo = await getAccountInfo(region);
    const { partition } = derivePartitionAndUrlSuffix(accountInfo.region);
    // A hierarchical name already starts with '/', which is the ARN separator.
    const qualifiedName = name.startsWith('/') ? name.slice(1) : name;
    // Canonicalize the region: an upper-cased one yields an ARN that matches no IAM policy and
    // persists in state.
    return `arn:${partition}:ssm:${canonicalizeRegion(accountInfo.region)}:${accountInfo.accountId}:parameter/${qualifiedName}`;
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
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return SSM_PARAMETER_READBACK_KEYS;
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType);
  }

  refuseUnwritableParameterId(input: ResourceImportInput, explicit: string): void {
    return refuseUnwritableParameterId.call(this, input, explicit);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::SSM::Parameter') return undefined;
    if (physicalId === '' || physicalId.includes(':')) return undefined;
    return readAbsenceInRegion(
      this.ssmClient,
      context.expectedRegion,
      async () => {
        const { Parameter } = await this.ssmClient.send(
          new GetParameterCommand({ Name: physicalId, WithDecryption: false })
        );
        return Parameter?.Name === undefined || Parameter.Name === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ParameterNotFound')
    );
  }
}

export const SSM_CLEAR_POLICIES = '[{}]';

/**
 * drift --revert replays parsed Policies as an array, which AWS rejects: re-serialize it, and omit
 * an empty one.
 */
export function ssmPoliciesParameter(policies: unknown): string | undefined {
  if (policies === undefined || policies === null || policies === '') return undefined;
  if (typeof policies === 'string') return policies;
  if (Array.isArray(policies)) return policies.length === 0 ? undefined : JSON.stringify(policies);
  return JSON.stringify(policies);
}
