import { ACMClient, type DomainValidation } from '@aws-sdk/client-acm';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { hasOwnKey } from '../../utils/own-keys.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type { IdempotencyToken } from './idempotency-token.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { markRedactedCause, relayedNameCollision } from '../../deployment/retryable-errors.js';
import { create, createPreflight, cleanupRequestedCertificate } from './acm-certificate/create.js';
import { update, updateTags } from './acm-certificate/update.js';
import { deleteImpl } from './acm-certificate/delete.js';
import {
  readCurrentState,
  importImpl,
  canonicalizeDriftPair,
} from './acm-certificate/read-state.js';
import { referencedValidationKeys } from './acm-certificate/shared.js';
import {
  waitForCertificateIssued,
  writeValidationRecords,
  renderValidationOptions,
} from './acm-certificate/wait.js';

const ACM_READBACK_KEYS: readonly string[] = [
  'CertificateAuthorityArn',
  'CertificateExport',
  'CertificateTransparencyLoggingPreference',
  'CertificateUsage',
  'DomainName',
  'KeyAlgorithm',
  'RootHierarchyType',
  'SubjectAlternativeNames',
  'Tags',
];

/**
 * ACM always holds these, but DescribeCertificate omits them for about a second after
 * RequestCertificate: absent from a capture means read too early, never unset.
 */
const ACM_LATE_FILLED_KEYS: readonly string[] = ['KeyAlgorithm', 'SubjectAlternativeNames'];

/**
 * Cross-region: CloudFront requires its certificate in us-east-1; this provider uses the stack's
 * region.
 */
export class ACMCertificateProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set([
    'AWS::CertificateManager::Certificate',
  ]);
  acmClient: ACMClient;
  logger: ConsoleLogger = getLogger().child('ACMCertificateProvider');

  readonly maxPollAttempts = Number(process.env['CDKD_ACM_POLL_ATTEMPTS'] ?? 60);
  readonly pollIntervalMs = Number(process.env['CDKD_ACM_POLL_INTERVAL_MS'] ?? 10000);

  /**
   * Thrown messages are persisted, so AWS text goes only to debug, masked; `build` runs twice and
   * must be side-effect free and pass `cause`.
   */
  wrapCaughtError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    const m = mask ?? ((text: string) => text);
    this.logger.debug(m(build(m(failure.detail)).message));
    return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
  }

  constructor() {
    this.acmClient = getAwsClients().acm;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CertificateManager::Certificate',
      new Set([
        'DomainName',
        'ValidationMethod',
        'SubjectAlternativeNames',
        'DomainValidationOptions',
        'CertificateAuthorityArn',
        'CertificateTransparencyLoggingPreference',
        'CertificateExport',
        'KeyAlgorithm',
        'RootHierarchyType',
        'CertificateUsage',
        'Tags',
      ]),
    ],
  ]);

  /**
   * CloudFormation treats removing CertificateTransparencyLoggingPreference as ENABLED; the ACM
   * update call keeps an absent option.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::CertificateManager::Certificate',
      new Map<string, unknown>([['CertificateTransparencyLoggingPreference', 'ENABLED']]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CertificateManager::Certificate',
      new Set([
        'DomainName',
        'ValidationMethod',
        'SubjectAlternativeNames',
        'DomainValidationOptions',
        'CertificateAuthorityArn',
        'CertificateExport',
        'KeyAlgorithm',
        'RootHierarchyType',
        'CertificateUsage',
        'Tags',
      ]),
    ],
  ]);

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

  regionOfArn(arn: string): string {
    return arn.split(':')[3] || '<region>';
  }

  cleanupRequestedCertificate(
    certificateArn: string,
    logicalId: string,
    idempotencyToken: IdempotencyToken,
    maskSecrets: ((text: string) => string) | undefined
  ): Promise<string | undefined> {
    return cleanupRequestedCertificate.call(
      this,
      certificateArn,
      logicalId,
      idempotencyToken,
      maskSecrets
    );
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

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'Arn' || attributeName === 'CertificateArn') return physicalId;
    return undefined;
  }

  getDriftReadbackKeys(
    _resourceType: string,
    observed?: Readonly<Record<string, unknown>>
  ): readonly string[] {
    if (observed === undefined) return ACM_READBACK_KEYS;
    return ACM_READBACK_KEYS.filter(
      (key) => !ACM_LATE_FILLED_KEYS.includes(key) || hasOwnKey(observed, key)
    );
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties);
  }

  getDriftUnknownPaths(_resourceType: string, properties?: Record<string, unknown>): string[] {
    return referencedValidationKeys(properties);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  waitForCertificateIssued(
    certificateArn: string,
    logicalId: string,
    resourceType: string,
    zones?: ReadonlyMap<string, string>,
    signal?: AbortSignal
  ): Promise<void> {
    return waitForCertificateIssued.call(
      this,
      certificateArn,
      logicalId,
      resourceType,
      zones,
      signal
    );
  }

  writeValidationRecords(
    validations: DomainValidation[],
    zones: ReadonlyMap<string, string>,
    written: Map<string, Set<string>>,
    certificateArn: string,
    logicalId: string,
    resourceType: string
  ): Promise<void> {
    return writeValidationRecords.call(
      this,
      validations,
      zones,
      written,
      certificateArn,
      logicalId,
      resourceType
    );
  }

  renderValidationOptions(validations: DomainValidation[]): string | undefined {
    return renderValidationOptions.call(this, validations);
  }

  updateTags(
    certificateArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return updateTags.call(this, certificateArn, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }
}
