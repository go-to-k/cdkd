import {
  CancelRotateSecretCommand,
  DescribeSecretCommand,
  RotateSecretCommand,
  type ExternalSecretRotationMetadataItem,
  type RotationRulesType,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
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
import { coerceCfnBoolean, requireConfigObject, requireConfigString } from '../config-shape.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import { secretGoneOrDeleting, secretSlotSurvivor } from './secretsmanager-secret-slot.js';

const TYPE = 'AWS::SecretsManager::RotationSchedule';
type Bag = Record<string, unknown>;

interface RotationRequest {
  secretId: string;
  lambdaArn: string | undefined;
  rules: RotationRulesType | undefined;
  rotateImmediately: boolean;
  hosted: boolean;
  externalRoleArn: string | undefined;
  externalMetadata: ExternalSecretRotationMetadataItem[] | undefined;
}

function optionalString(value: unknown, path: string): string | undefined {
  return value == null ? undefined : requireConfigString(value, '', path);
}

/** `RotationRules` as the API takes it; `AutomaticallyAfterDays` is a number there. */
function rotationRules(value: unknown): RotationRulesType | undefined {
  if (value == null) return undefined;
  const rules = requireConfigObject(value, 'RotationRules');
  const days = rules['AutomaticallyAfterDays'];
  const out: RotationRulesType = {};
  if (days != null) {
    const n = Number(
      requireConfigString(days, '', 'RotationRules.AutomaticallyAfterDays', { coerceNumber: true })
    );
    if (!Number.isInteger(n))
      throw new Error('RotationRules.AutomaticallyAfterDays must be a whole number of days.');
    out.AutomaticallyAfterDays = n;
  }
  const duration = optionalString(rules['Duration'], 'RotationRules.Duration');
  if (duration !== undefined) out.Duration = duration;
  const expression = optionalString(
    rules['ScheduleExpression'],
    'RotationRules.ScheduleExpression'
  );
  if (expression !== undefined) out.ScheduleExpression = expression;
  return out;
}

function externalMetadata(value: unknown): ExternalSecretRotationMetadataItem[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw new Error('ExternalSecretRotationMetadata must be a list.');
  return value.map((item, i) => {
    const entry = requireConfigObject(item, `ExternalSecretRotationMetadata[${i}]`);
    return {
      Key: requireConfigString(entry['Key'], '', `ExternalSecretRotationMetadata[${i}].Key`),
      Value: requireConfigString(entry['Value'], '', `ExternalSecretRotationMetadata[${i}].Value`),
    };
  });
}

/** A record with a hosted rotation function and no `RotationLambdaARN`: it turns no rotation on here. */
function hostedOnly(bag: Bag | undefined): boolean {
  return bag?.['HostedRotationLambda'] != null && bag['RotationLambdaARN'] == null;
}

/**
 * `AWS::SecretsManager::RotationSchedule` on AWS Emulator only
 * (go-to-k/cdkd#8351). The emulator's Cloud Control accepts the type and
 * returns an id, but never turns rotation on. This provider does what
 * CloudFormation's handler does: `RotateSecret` with the declared function,
 * rules and external-rotation settings, rotating at once unless
 * `RotateImmediatelyOnUpdate` is `false` (the API's default, which CDK
 * leaves unset), on create and on every update (`SecretId` is create-only,
 * so a new secret is a replacement); `CancelRotateSecret` on delete. `Ref`
 * is the secret ARN, as on AWS. Real AWS keeps the Cloud Control route.
 *
 * A `HostedRotationLambda` is the rotation function the
 * `AWS::SecretsManager-2024-09-16` transform creates on AWS. The emulator has
 * no such function, so the provider warns and enables nothing unless
 * `RotationLambdaARN` names one too.
 */
export class EmulatorSecretRotationScheduleProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map([
    [
      TYPE,
      new Set([
        'SecretId',
        'RotationLambdaARN',
        'RotationRules',
        'RotateImmediatelyOnUpdate',
        'HostedRotationLambda',
        'ExternalSecretRotationMetadata',
        'ExternalSecretRotationRoleArn',
      ]) as ReadonlySet<string>,
    ],
  ]);

  private readonly logger = getLogger().child('EmulatorSecretRotationScheduleProvider');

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
   * The declared request. A malformed member is refused on the template path.
   * A state-borne bag (a rollback replay, `drift --revert`) cannot be fixed by
   * editing the template, so there the member is warned about and left out:
   * `RotateSecret` keeps the secret's current function, rules and external
   * settings, and does not rotate at once.
   */
  private read(logicalId: string, p: Bag, stateBorne = false): RotationRequest {
    const secretId = requireConfigString(p['SecretId'], '', 'SecretId');
    if (!secretId.trim()) throw new Error(`${TYPE} needs SecretId.`);
    const member = <T>(name: string, fallback: T, readValue: () => T): T => {
      try {
        return readValue();
      } catch (error) {
        if (!stateBorne) throw error;
        this.logger.warn(
          safeMsg`${logicalId}: the recorded ${name} is malformed, so it is left out and the secret keeps its current setting.`
        );
        return fallback;
      }
    };
    return {
      secretId,
      lambdaArn: member('RotationLambdaARN', undefined, () =>
        optionalString(p['RotationLambdaARN'], 'RotationLambdaARN')
      ),
      rules: member('RotationRules', undefined, () => rotationRules(p['RotationRules'])),
      rotateImmediately: member('RotateImmediatelyOnUpdate', false, () => {
        const immediate = p['RotateImmediatelyOnUpdate'];
        const value = immediate == null ? true : coerceCfnBoolean(immediate);
        if (value === undefined)
          throw new Error('RotateImmediatelyOnUpdate must be true or false.');
        return value;
      }),
      hosted: p['HostedRotationLambda'] != null,
      externalRoleArn: member('ExternalSecretRotationRoleArn', undefined, () =>
        optionalString(p['ExternalSecretRotationRoleArn'], 'ExternalSecretRotationRoleArn')
      ),
      externalMetadata: member('ExternalSecretRotationMetadata', undefined, () =>
        externalMetadata(p['ExternalSecretRotationMetadata'])
      ),
    };
  }

  refuseCreate(logicalId: string, _type: string, p: Bag): void {
    this.read(logicalId, p);
  }

  /**
   * Turns rotation on as declared and returns the secret ARN. A hosted
   * rotation function alone has no function to call: a create turns nothing
   * on; an update from a record that turned rotation on (or a delete
   * restoring such a survivor over one) turns rotation off, so the secret
   * never keeps an earlier function's schedule, and otherwise changes nothing.
   */
  private async apply(
    logicalId: string,
    r: RotationRequest,
    op: 'create' | 'update',
    previousTurnedOn = true
  ): Promise<string> {
    const secretId = r.secretId;
    if (r.hosted) {
      const outcome = r.lambdaArn
        ? 'cdkd sets up rotation with RotationLambdaARN alone'
        : op === 'update' && previousTurnedOn
          ? 'cdkd turns rotation off for this secret'
          : 'cdkd does not turn rotation on';
      this.logger.warn(
        safeMsg`${logicalId}: AWS Emulator has no hosted rotation function (HostedRotationLambda, created on AWS by the AWS::SecretsManager-2024-09-16 transform), so ${outcome}. To test rotation in the emulator, deploy a rotation function in the stack and pass its ARN as RotationLambdaARN.`
      );
      if (!r.lambdaArn) {
        if (op === 'update' && previousTurnedOn) {
          const out = await this.client().send(
            new CancelRotateSecretCommand({ SecretId: secretId })
          );
          return out.ARN ?? secretId;
        }
        const { ARN } = await this.client().send(new DescribeSecretCommand({ SecretId: secretId }));
        return ARN ?? secretId;
      }
    }
    const out = await this.client().send(
      new RotateSecretCommand({
        SecretId: secretId,
        ...(r.lambdaArn !== undefined && { RotationLambdaARN: r.lambdaArn }),
        ...(r.rules !== undefined && { RotationRules: r.rules }),
        ...(r.externalRoleArn !== undefined && {
          ExternalSecretRotationRoleArn: r.externalRoleArn,
        }),
        ...(r.externalMetadata !== undefined && {
          ExternalSecretRotationMetadata: r.externalMetadata,
        }),
        RotateImmediately: r.rotateImmediately,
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
    const request = this.read(logicalId, p, context?.replayingState === true);
    try {
      return { physicalId: await this.apply(logicalId, request, 'create'), attributes: {} };
    } catch (error) {
      throw this.wrapCallError('create', context, error, logicalId, request.secretId);
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    _type: string,
    p: Bag,
    previous: Bag,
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
    // `SecretId` is create-only: the update addresses the recorded secret.
    const previousTurnedOn = !hostedOnly(previous);
    const request = { ...this.read(logicalId, p, stateBorne), secretId: physicalId };
    // `drift --revert` restores the configuration from a readback, which
    // never holds the write-only `RotateImmediatelyOnUpdate`: it must not
    // rotate the secret as a side effect (go-to-k/cdkd#6498 on Cloud Control).
    if (context?.desiredFromAwsReadback === true) request.rotateImmediately = false;
    try {
      await this.apply(logicalId, request, 'update', previousTurnedOn);
      return { physicalId, wasReplaced: false, attributes: {} };
    } catch (error) {
      throw this.wrapCallError('update', context, error, logicalId, physicalId);
    }
  }

  /**
   * Turns rotation off. A secret already gone, or scheduled for deletion,
   * rotates no more; a record with only a hosted rotation function turned
   * nothing on. A renamed construct leaves two records on one secret (the
   * new record's create runs first, then the old one's delete; a rollback
   * deletes the new one instead): while another record of the secret
   * outlives the operation, the delete applies THAT record's rotation again,
   * without rotating at once, rather than turning rotation off
   * (`specs/tla/secret-slot`).
   */
  async delete(
    logicalId: string,
    physicalId: string,
    _type: string,
    properties?: Bag,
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
    // A hosted-only record turned nothing on, so its delete changes nothing.
    if (hostedOnly(properties)) return;
    const survivor = secretSlotSurvivor(
      TYPE,
      logicalId,
      physicalId,
      (m) => this.logger.warn(m),
      (bag) => !hostedOnly(bag)
    );
    if (survivor.kind === 'leave') return;
    try {
      if (survivor.kind === 'restore') {
        const request = { ...this.read(survivor.holder, survivor.bag, true), secretId: physicalId };
        request.rotateImmediately = false;
        await this.apply(survivor.holder, request, 'update');
        return;
      }
      await this.client().send(new CancelRotateSecretCommand({ SecretId: physicalId }));
    } catch (error) {
      if (secretGoneOrDeleting(error)) return;
      throw markNotGone(this.wrapCallError('delete', context, error, logicalId, physicalId));
    }
  }

  getDriftReadbackKeys(): readonly string[] {
    return [
      'SecretId',
      'RotationLambdaARN',
      'RotationRules',
      'ExternalSecretRotationRoleArn',
      'ExternalSecretRotationMetadata',
    ];
  }

  /** Write-only: no read returns them. */
  getDriftUnknownPaths(): string[] {
    return ['RotateImmediatelyOnUpdate', 'HostedRotationLambda'];
  }

  /**
   * The rotation the secret has on: none (only `SecretId`) while rotation is
   * off. A schedule set as `ScheduleExpression` reads back with the
   * `AutomaticallyAfterDays` Secrets Manager derives from it; that echo is
   * dropped unless the record declares it (go-to-k/cdkd#6497).
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _type: string,
    properties?: Bag
  ): Promise<Bag | ResourceNotFound | undefined> {
    let secret;
    try {
      secret = await this.client().send(new DescribeSecretCommand({ SecretId: physicalId }));
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
    const result: Bag = { SecretId: properties?.['SecretId'] };
    if (secret.RotationEnabled !== true) return result;
    if (secret.RotationLambdaARN) result['RotationLambdaARN'] = secret.RotationLambdaARN;
    if (secret.ExternalSecretRotationRoleArn) {
      result['ExternalSecretRotationRoleArn'] = secret.ExternalSecretRotationRoleArn;
    }
    if (secret.ExternalSecretRotationMetadata?.length) {
      result['ExternalSecretRotationMetadata'] = secret.ExternalSecretRotationMetadata.map(
        ({ Key, Value }) => ({ Key, Value })
      );
    }
    const live = secret.RotationRules;
    if (live) {
      const rules: Bag = { ...live };
      const recorded = properties?.['RotationRules'];
      const declaresDays =
        recorded !== null &&
        typeof recorded === 'object' &&
        Object.hasOwn(recorded, 'AutomaticallyAfterDays');
      if (rules['ScheduleExpression'] !== undefined && !declaresDays) {
        delete rules['AutomaticallyAfterDays'];
      }
      result['RotationRules'] = rules;
    }
    return result;
  }

  /** go-to-k/cdkd#7977: gone with its secret; a live secret reads `false`. */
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

  /** Adopts the secret only while its rotation is on. */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, 'SecretId');
    if (!id) return null;
    try {
      const secret = await this.client().send(new DescribeSecretCommand({ SecretId: id }));
      if (secret.RotationEnabled !== true) return null;
      return { physicalId: secret.ARN ?? id, attributes: {} };
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return null;
      throw error;
    }
  }
}
