import type { IAMClient } from '@aws-sdk/client-iam';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type { DeleteContext } from '../region-check.js';
import type { MaskedLogSinks, MaskerFn } from '../masked-retry-logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import type { AttachedPrincipals } from './iam-policy/shared.js';
import {
  create,
  createPreflight,
  detachPartialPolicy,
  refuseCreateAfterReads,
} from './iam-policy/create.js';
import { update } from './iam-policy/update.js';
import { deleteImpl } from './iam-policy/delete.js';
import { readCurrentState, decodePolicyDocument, importImpl } from './iam-policy/read-state.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';

export {
  POLICY_NAME_SKIP_REASON,
  POLICY_NO_TARGET_SKIP_REASON,
  POLICY_MALFORMED_TARGET_SKIP_REASON,
  POLICY_SECRET_PRINCIPAL_LACKS_GRANT_SKIP_REASON,
} from './iam-policy/shared.js';

const POLICY_READBACK_KEYS = ['PolicyDocument', 'PolicyName'] as const;

export class IAMPolicyProvider implements ResourceProvider {
  iamClient: IAMClient;
  logger: ConsoleLogger = getLogger().child('IAMPolicyProvider');

  /**
   * Never quote AWS error text in the thrown message (persisted; names the caller). build runs
   * twice, so keep it side-effect-free.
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
    return markRedactedCause(
      build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
    );
  }

  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::IAM::Policy', new Set(['PolicyName', 'PolicyDocument', 'Roles', 'Groups', 'Users'])],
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

  detachPartialPolicy(
    logicalId: string,
    policyName: string,
    attached: AttachedPrincipals,
    sinks: MaskedLogSinks,
    maskSecrets: MaskerFn | undefined
  ): Promise<void> {
    return detachPartialPolicy.call(this, logicalId, policyName, attached, sinks, maskSecrets);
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

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return POLICY_READBACK_KEYS;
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

  decodePolicyDocument(raw: string | undefined): unknown {
    return decodePolicyDocument.call(this, raw);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
