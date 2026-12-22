import {
  DeleteResourcePolicyCommand,
  DescribeSecretCommand,
  GetResourcePolicyCommand,
  PutResourcePolicyCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { isDeepStrictEqual } from 'node:util';
import {
  RESOURCE_NOT_FOUND,
  type CreateContext,
  type ResourceCreateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ResourceProvider,
  type ResourceUpdateResult,
  type UpdateContext,
} from '../../types/resource.js';
import { wrapMaskedAwsError } from '../../deployment/retryable-errors.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { coerceCfnBoolean, requireConfigString } from '../config-shape.js';
import {
  sendsNoPolicy,
  sentPolicyDocument,
  serializeResourcePolicy,
} from '../emulator-secure-transport.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import { secretGoneOrDeleting, secretSlotSurvivor } from './secretsmanager-secret-slot.js';

const TYPE = 'AWS::SecretsManager::ResourcePolicy';
type Bag = Record<string, unknown>;

function parsePolicy(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The AWS Emulator's Cloud Control accepts this type but never attaches the policy. */
export class EmulatorSecretResourcePolicyProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map([
    [TYPE, new Set(['SecretId', 'ResourcePolicy', 'BlockPublicPolicy']) as ReadonlySet<string>],
  ]);

  private readonly logger = getLogger().child('EmulatorSecretResourcePolicyProvider');

  private client(): SecretsManagerClient {
    return getAwsClients().secretsManager;
  }

  private wrapCallError(
    op: 'create' | 'update' | 'delete',
    context: CreateContext | UpdateContext | DeleteContext | undefined,
    error: unknown,
    logicalId: string,
    physicalId: string
  ): ProvisioningError {
    return wrapMaskedAwsError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to ${op} ${logicalId}: ${text}`,
          TYPE,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }

  /**
   * Undeclared BlockPublicPolicy is true, as in CloudFormation (not the API); a revert readback
   * never has it, so leave it out there.
   */
  private read(
    logicalId: string,
    p: Bag,
    stateBorne = false,
    fromReadback = false
  ): { secretId: string; blockPublicPolicy: boolean | undefined } {
    const secretId = requireConfigString(p['SecretId'], '', 'SecretId');
    if (!secretId.trim()) throw new Error(`${TYPE} needs SecretId.`);
    if (p['ResourcePolicy'] == null) throw new Error(`${TYPE} needs ResourcePolicy.`);
    const declared = p['BlockPublicPolicy'];
    if (declared == null && fromReadback) return { secretId, blockPublicPolicy: undefined };
    const parsed = declared == null ? true : coerceCfnBoolean(declared);
    if (parsed === undefined) {
      if (!stateBorne) throw new Error(`BlockPublicPolicy must be true or false.`);
      this.logger.warn(
        safeMsg`${logicalId}: the recorded BlockPublicPolicy is not true or false, so public policies are blocked, as CloudFormation does by default.`
      );
    }
    return { secretId, blockPublicPolicy: parsed ?? true };
  }

  refuseCreate(logicalId: string, _type: string, p: Bag): void {
    this.read(logicalId, p);
  }

  private async apply(
    logicalId: string,
    secretId: string,
    p: Bag,
    blockPublicPolicy: boolean | undefined
  ): Promise<string> {
    const policy = serializeResourcePolicy(p['ResourcePolicy'], TYPE, logicalId);
    if (policy === undefined) {
      const out = await this.client().send(new DeleteResourcePolicyCommand({ SecretId: secretId }));
      return out.ARN ?? secretId;
    }
    const out = await this.client().send(
      new PutResourcePolicyCommand({
        SecretId: secretId,
        ResourcePolicy: policy,
        ...(blockPublicPolicy !== undefined && { BlockPublicPolicy: blockPublicPolicy }),
      })
    );
    return out.ARN ?? secretId;
  }

  async create(
    logicalId: string,
    _type: string,
    p: Bag,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { secretId, blockPublicPolicy } = this.read(
      logicalId,
      p,
      context?.replayingState === true
    );
    try {
      return {
        physicalId: await this.apply(logicalId, secretId, p, blockPublicPolicy),
        attributes: {},
      };
    } catch (error) {
      throw this.wrapCallError('create', context, error, logicalId, secretId);
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    _type: string,
    p: Bag,
    _previous: Bag,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.client().config.region() : undefined,
      context?.expectedRegion,
      TYPE,
      logicalId,
      physicalId,
      'pre-update'
    );
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    const { blockPublicPolicy } = this.read(
      logicalId,
      p,
      stateBorne,
      context?.desiredFromAwsReadback === true
    );
    try {
      await this.apply(logicalId, physicalId, p, blockPublicPolicy);
      return { physicalId, wasReplaced: false, attributes: {} };
    } catch (error) {
      throw this.wrapCallError('update', context, error, logicalId, physicalId);
    }
  }

  /**
   * Another record on the same secret may outlive the delete (renamed construct): restore its
   * policy instead of removing it.
   */
  async delete(
    logicalId: string,
    physicalId: string,
    _type: string,
    _properties?: Bag,
    context?: DeleteContext
  ): Promise<void> {
    try {
      assertRegionMatch(
        context?.expectedRegion ? await this.client().config.region() : undefined,
        context?.expectedRegion,
        TYPE,
        logicalId,
        physicalId,
        'pre-delete'
      );
    } catch (error) {
      throw markNotGone(error);
    }
    const survivor = secretSlotSurvivor(TYPE, logicalId, physicalId, (m) => this.logger.warn(m));
    if (survivor.kind === 'leave') return;
    try {
      if (survivor.kind === 'restore') {
        const { blockPublicPolicy } = this.read(survivor.holder, survivor.bag, true);
        await this.apply(survivor.holder, physicalId, survivor.bag, blockPublicPolicy);
        return;
      }
      await this.client().send(new DeleteResourcePolicyCommand({ SecretId: physicalId }));
    } catch (error) {
      if (secretGoneOrDeleting(error)) return;
      throw markNotGone(this.wrapCallError('delete', context, error, logicalId, physicalId));
    }
  }

  getDriftReadbackKeys(): readonly string[] {
    return ['SecretId', 'ResourcePolicy'];
  }

  getDriftUnknownPaths(): string[] {
    return ['BlockPublicPolicy'];
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _type: string,
    properties?: Bag
  ): Promise<Bag | ResourceNotFound | undefined> {
    let text: string | undefined;
    try {
      ({ ResourcePolicy: text } = await this.client().send(
        new GetResourcePolicyCommand({ SecretId: physicalId })
      ));
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
    const result: Bag = { SecretId: properties?.['SecretId'] };
    const recorded = properties?.['ResourcePolicy'];
    if (text === undefined) {
      if (sendsNoPolicy(recorded)) result['ResourcePolicy'] = recorded;
      return result;
    }
    const live = parsePolicy(text);
    if (live === undefined) {
      result['ResourcePolicy'] = text;
      return result;
    }
    const sent = sentPolicyDocument(
      typeof recorded === 'string' ? (parsePolicy(recorded) ?? recorded) : recorded
    );
    result['ResourcePolicy'] =
      recorded !== undefined && isDeepStrictEqual(live, sent) ? recorded : live;
    return result;
  }

  async readResourceAbsence(
    physicalId: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (type !== TYPE) return undefined;
    if (!arnInRegion(physicalId, 'secretsmanager', context.expectedRegion, /^secret:[^:]+$/)) {
      return undefined;
    }
    const sm = this.client();
    return readAbsenceInRegion(
      sm,
      context.expectedRegion,
      async () => {
        const { ARN } = await sm.send(new DescribeSecretCommand({ SecretId: physicalId }));
        return ARN === undefined || ARN === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, 'SecretId');
    if (!id) return null;
    try {
      const out = await this.client().send(new GetResourcePolicyCommand({ SecretId: id }));
      if (parsePolicy(out.ResourcePolicy) === undefined) return null;
      return { physicalId: out.ARN ?? id, attributes: {} };
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return null;
      throw error;
    }
  }
}
