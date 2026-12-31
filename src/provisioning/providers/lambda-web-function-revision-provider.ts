import {
  LambdaWebClient,
  ListWebFunctionRevisionsCommand,
  CreateWebFunctionRevisionCommand,
  GetWebFunctionRevisionCommand,
  DeleteWebFunctionRevisionCommand,
  ResourceNotFoundException,
  type BuildConfig,
  type ServiceConfig,
  type TelemetryConfig,
  type LoggingConfig,
  type CreateWebFunctionRevisionRequest,
  type GetWebFunctionRevisionResponse,
  type CreateWebFunctionRevisionResponse,
} from '@aws-sdk/client-lambda-web';
import { readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion, isResourceNotFound } from './orphan-absence-ids.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../masked-retry-logger.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  AmbiguousCreateLatch,
  RecentIdSet,
  isInsideWindow,
  replayedSendWindow,
  withoutServerErrorRetries,
  type AmbiguousCreateWindow,
} from './ambiguous-create.js';
import {
  collectOrphanIds,
  orphanCommandRegionArg,
  reportPossibleOrphans,
} from './orphan-report.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { markNotGone } from '../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../import-helpers.js';
import { logicalIdShown } from '../composite-id.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { definedAttributes } from '../attribute-map.js';
import { coerceCfnInteger } from '../config-shape.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  parseWebFunctionChildArn,
  recordedFunctionNameSpelling,
  projectOntoRecorded,
  isPlainRecord,
  sleep,
  LAMBDA_WEB_POLL_INTERVAL_MS,
  LAMBDA_WEB_MAX_POLL_ATTEMPTS,
} from './lambda-web-function-arns.js';
import { continueAfterDeadline } from '../../deployment/resource-deadline.js';
import { readsStatusAgain, waitReads } from '../status-read-again.js';

/**
 * CreateWebFunctionRevision has no idempotency token: a replay adds a second revision.
 * Module-scoped: one process can build several providers.
 */
const createRevisionLatch = new AmbiguousCreateLatch('lambda-web:CreateWebFunctionRevision');
const revisionsCreatedByThisProcess = new RecentIdSet();

export function resetWebFunctionRevisionCreateRetryStateForTests(): void {
  createRevisionLatch.resetForTests();
  revisionsCreatedByThisProcess.resetForTests();
}

const WEB_FUNCTION_REVISION_KEYS: readonly string[] = ['FunctionName'];

/**
 * CreateWebFunctionRevision returns Pending and endpoints refuse a Pending revision, so create
 * waits for Active even with --no-wait.
 */
export class LambdaWebFunctionRevisionProvider implements ResourceProvider {
  private client: LambdaWebClient;
  private createClient: Promise<LambdaWebClient> | undefined;
  private logger = getLogger().child('LambdaWebFunctionRevisionProvider');

  constructor() {
    this.client = getAwsClients().lambdaWeb;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::WebFunctionRevision',
      new Set(['FunctionName', 'Description', 'KmsKeyArn', 'BuildConfig', 'ServiceConfig']),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::Lambda::WebFunctionRevision',
      new Map([
        ['FunctionArn', 'AWS-managed read-only attribute'],
        ['RevisionId', 'AWS-managed read-only attribute'],
        ['RevisionArn', 'AWS-managed read-only attribute (primaryIdentifier / physical id)'],
        ['State', 'AWS-managed read-only attribute'],
        ['StateReason', 'AWS-managed read-only attribute'],
        ['CreatedAt', 'AWS-managed read-only attribute'],
      ]),
    ],
  ]);

  getMinResourceTimeoutMs(): number {
    return LAMBDA_WEB_MAX_POLL_ATTEMPTS * LAMBDA_WEB_POLL_INTERVAL_MS;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.buildCreateInput(logicalId, resourceType, properties, context);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(safeMsg`Creating Lambda web function revision ${logicalId}`);
    const input = this.buildCreateInput(logicalId, resourceType, properties, context);
    // Built per call, never cached on the provider, which serves concurrent resources.
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);

    let createdArn: string | undefined;
    try {
      const orphanWindow = createRevisionLatch.take(logicalId);
      if (orphanWindow !== undefined) {
        await this.reportPossibleRevisionOrphans(logicalId, orphanWindow, log, input.functionName!);
      }
      const createClient = await this.getCreateClient();
      const attemptStartMs = Date.now();
      let response: CreateWebFunctionRevisionResponse;
      try {
        response = await createClient.send(new CreateWebFunctionRevisionCommand(input));
      } catch (error) {
        createRevisionLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
        throw error;
      }
      createdArn = response.revisionArn;
      if (createdArn) {
        revisionsCreatedByThisProcess.add(createdArn);
        // Report before any wait.
        reportCreatedResource(logicalId, resourceType, createdArn);
      }
      const replayWindow = replayedSendWindow(response, attemptStartMs);
      if (replayWindow !== undefined) {
        await this.reportPossibleRevisionOrphans(logicalId, replayWindow, log, input.functionName!);
      }
      if (!createdArn || !response.revisionId) {
        throw new ProvisioningError(
          `CreateWebFunctionRevision succeeded but returned no revision ARN for ${logicalIdShown(logicalId)}`,
          resourceType,
          logicalId
        );
      }
      const active = await this.waitForActive(
        input.functionName!,
        createdArn,
        logicalId,
        resourceType,
        log.mask
      );
      return { physicalId: createdArn, attributes: buildAttributes(active) };
    } catch (error) {
      const thrown = this.wrapError('create', logicalId, resourceType, undefined, error, log.mask);
      let leftBehindArn = createdArn;
      if (leftBehindArn) {
        try {
          const revisionArn = leftBehindArn;
          await continueAfterDeadline(() =>
            this.delete(
              logicalId,
              revisionArn,
              resourceType,
              undefined,
              context?.maskSecrets ? { maskSecrets: context.maskSecrets } : undefined
            )
          );
          retractCreatedResource(logicalId, resourceType, leftBehindArn);
          leftBehindArn = undefined;
        } catch (cleanupError) {
          log.warn(
            safeMsg`Failed to delete partially-created Lambda web function revision ${logicalId}: ${describeAwsFailure(cleanupError).detail}. The failed deploy records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}, or delete it by hand`
          );
        }
      }
      if (leftBehindArn) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindArn);
        // Must stay non-retryable: the create sends no name or token, so a retry makes another
        // revision.
        markNonRetryable(thrown);
      }
      throw thrown;
    }
  }

  private getCreateClient(): Promise<LambdaWebClient> {
    this.createClient ??= this.client.config.region().then(
      (region) =>
        withoutServerErrorRetries(new LambdaWebClient({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  /** The suggested commands use Cloud Control because every AWS CLI carries it. */
  private async reportPossibleRevisionOrphans(
    logicalId: string,
    window: AmbiguousCreateWindow,
    log: MaskedLogSinks,
    functionName: string
  ): Promise<void> {
    const aws = pasteableAwsCommand(log.mask);
    const regionArg = await orphanCommandRegionArg(this.client, aws);
    await reportPossibleOrphans(logicalId, window, log, {
      action: 'CreateWebFunctionRevision',
      service: 'Lambda',
      listAction: 'ListWebFunctionRevisions',
      subject: `a revision of web function ${log.value(functionName)}`,
      noun: 'revision(s)',
      list: () =>
        collectOrphanIds(
          async (token) => {
            const page = await this.client.send(
              new ListWebFunctionRevisionsCommand({
                functionName,
                ...(token && { nextToken: token }),
              })
            );
            return { items: page.revisions ?? [], next: page.nextToken };
          },
          (item) =>
            item.revisionArn &&
            isInsideWindow(item.createdAt, window) &&
            !revisionsCreatedByThisProcess.has(item.revisionArn)
              ? item.revisionArn
              : undefined
        ),
      inspect: (id) =>
        aws`aws cloudcontrol get-resource --type-name AWS::Lambda::WebFunctionRevision --identifier ${id}${regionArg}`.render(),
      remove: (id) =>
        aws`aws cloudcontrol delete-resource --type-name AWS::Lambda::WebFunctionRevision --identifier ${id}${regionArg}`.render(),
    });
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    return Promise.reject(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        'A Lambda web function revision is immutable — every property is create-only and there is no update API, so any change creates a new revision. cdkd normally classifies such a change as a replacement, so reaching this path is unexpected; re-run the deploy.'
      )
    );
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(safeMsg`Deleting Lambda web function revision ${logicalId}`);
    const parts = parseWebFunctionChildArn(physicalId, 'revision');
    if (!parts) {
      throw new ProvisioningError(
        `Cannot delete Lambda web function revision ${logicalIdShown(logicalId)}: its recorded id is not a revision ARN`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    try {
      try {
        await this.client.send(
          new DeleteWebFunctionRevisionCommand({
            functionName: parts.functionArn,
            revisionId: physicalId,
          })
        );
      } catch (error) {
        if (error instanceof ResourceNotFoundException) {
          assertRegionMatch(
            await this.client.config.region(),
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(
            safeMsg`Lambda web function revision ${logicalId} does not exist, skipping deletion`
          );
          return;
        }
        throw error;
      }
      await this.waitForGone(parts.functionArn, physicalId, logicalId);
    } catch (error) {
      const thrown = this.wrapError(
        'delete',
        logicalId,
        resourceType,
        physicalId,
        error,
        context?.maskSecrets
      );
      // Only the typed not-found above means gone; a wrapped class name containing NotFound must
      // not read as already deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    const parts = parseWebFunctionChildArn(physicalId, 'revision');
    if (attributeName === 'RevisionArn') return physicalId;
    if (attributeName === 'RevisionId' && parts) return parts.childId;
    if (attributeName === 'FunctionArn' && parts) return parts.functionArn;
    if (!parts) return undefined;
    const resp = await this.client.send(
      new GetWebFunctionRevisionCommand({ functionName: parts.functionArn, revisionId: physicalId })
    );
    return buildAttributes(resp)[attributeName];
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const arn = input.knownPhysicalId;
    if (!arn) return null;
    const parts = parseWebFunctionChildArn(arn, 'revision');
    if (!parts) {
      throw new Error(
        `--resource override for ${logicalIdShown(input.logicalId)} must be a Lambda web function revision ARN ` +
          `(got ${isPlainImportValue(arn) ? `'${arn}'` : VALUE_NOT_SHOWN}); use the arn:...:web-function/<name>/revision/<id> ARN.`
      );
    }
    try {
      const resp = await this.client.send(
        new GetWebFunctionRevisionCommand({ functionName: parts.functionArn, revisionId: arn })
      );
      return { physicalId: arn, attributes: buildAttributes(resp) };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return null;
      throw error;
    }
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::WebFunctionRevision') return undefined;
    const parts = parseWebFunctionChildArn(physicalId, 'revision');
    if (!parts || !arnInRegion(physicalId, 'lambda', context.expectedRegion, /^web-function\//)) {
      return undefined;
    }
    const probe = async (): Promise<boolean | undefined> => {
      const resp = await this.client.send(
        new GetWebFunctionRevisionCommand({
          functionName: parts.functionArn,
          revisionId: physicalId,
        })
      );
      return resp.revisionArn === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(this.client, context.expectedRegion, probe, isResourceNotFound);
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const parts = parseWebFunctionChildArn(physicalId, 'revision');
    if (!parts) return undefined;
    let resp: GetWebFunctionRevisionResponse;
    try {
      resp = await this.client.send(
        new GetWebFunctionRevisionCommand({
          functionName: parts.functionArn,
          revisionId: physicalId,
        })
      );
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
    const live: Record<string, unknown> = {
      FunctionName: recordedFunctionNameSpelling(
        properties?.['FunctionName'],
        resp.functionArn ?? parts.functionArn
      ),
    };
    if (resp.description !== undefined) live['Description'] = resp.description;
    if (resp.kmsKeyArn !== undefined) live['KmsKeyArn'] = resp.kmsKeyArn;
    if (resp.buildConfig) live['BuildConfig'] = buildConfigToCfn(resp.buildConfig);
    if (resp.serviceConfig) live['ServiceConfig'] = serviceConfigToCfn(resp.serviceConfig);
    if (!properties) return live;
    const out: Record<string, unknown> = { FunctionName: live['FunctionName'] };
    for (const key of ['Description', 'KmsKeyArn', 'BuildConfig', 'ServiceConfig']) {
      if (key in live) out[key] = projectOntoRecorded(properties[key], live[key]);
    }
    return out;
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::Lambda::WebFunctionRevision' ? WEB_FUNCTION_REVISION_KEYS : [];
  }

  private buildCreateInput(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): CreateWebFunctionRevisionRequest {
    const fail = (message: string): never => {
      throw new ProvisioningError(
        `${message} for Lambda web function revision ${logicalIdShown(logicalId)}`,
        resourceType,
        logicalId
      );
    };
    const functionName = properties['FunctionName'];
    if (typeof functionName !== 'string' || functionName === '')
      fail('FunctionName must be a non-empty string');

    const build = properties['BuildConfig'];
    if (!isPlainRecord(build)) fail('BuildConfig must be an object');
    const code = (build as Record<string, unknown>)['CodeConfig'];
    const s3 = isPlainRecord(code) ? code['S3Object'] : undefined;
    if (!isPlainRecord(s3) || typeof s3['Bucket'] !== 'string' || typeof s3['Key'] !== 'string') {
      fail('BuildConfig.CodeConfig.S3Object.Bucket and .Key are required strings');
    }
    const runtimeConfig = (build as Record<string, unknown>)['RuntimeConfig'];
    const runtime = isPlainRecord(runtimeConfig) ? runtimeConfig['Runtime'] : undefined;
    if (typeof runtime !== 'string') fail('BuildConfig.RuntimeConfig.Runtime is a required string');

    const service = properties['ServiceConfig'];
    if (!isPlainRecord(service) || typeof service['ExecutionRoleArn'] !== 'string') {
      fail('ServiceConfig.ExecutionRoleArn is a required string');
    }

    const s3Object = s3 as Record<string, unknown>;
    const buildConfig: BuildConfig = {
      codeConfig: {
        s3Object: {
          bucket: s3Object['Bucket'] as string,
          key: s3Object['Key'] as string,
          ...(typeof s3Object['VersionId'] === 'string'
            ? { versionId: s3Object['VersionId'] }
            : {}),
        },
      },
      runtimeConfig: { runtime: runtime as string },
    };

    const input: CreateWebFunctionRevisionRequest = {
      functionName: functionName as string,
      buildConfig,
      serviceConfig: this.buildServiceConfig(service as Record<string, unknown>, fail, context),
    };
    if (typeof properties['Description'] === 'string')
      input.description = properties['Description'];
    if (typeof properties['KmsKeyArn'] === 'string') input.kmsKeyArn = properties['KmsKeyArn'];
    return input;
  }

  private buildServiceConfig(
    service: Record<string, unknown>,
    fail: (message: string) => never,
    context?: CreateContext
  ): ServiceConfig {
    const out: ServiceConfig = { executionRoleArn: service['ExecutionRoleArn'] as string };
    const integer = (
      key: 'TimeoutSeconds' | 'MaxConcurrencyPerEnvironment'
    ): number | undefined => {
      const raw = service[key];
      if (raw === undefined) return undefined;
      const n = coerceCfnInteger(raw);
      if (n !== undefined) return n;
      const message = `ServiceConfig.${key} must be an integer`;
      if (context?.replayingState) {
        this.logger.warn(safeMsg`${message}; omitting it while replaying a state record`);
        return undefined;
      }
      return fail(message);
    };
    const timeoutSeconds = integer('TimeoutSeconds');
    if (timeoutSeconds !== undefined) out.timeoutSeconds = timeoutSeconds;
    const maxConcurrencyPerEnvironment = integer('MaxConcurrencyPerEnvironment');
    if (maxConcurrencyPerEnvironment !== undefined) {
      out.maxConcurrencyPerEnvironment = maxConcurrencyPerEnvironment;
    }
    if (typeof service['EgressNetworkConnectorArn'] === 'string') {
      out.egressNetworkConnectorArn = service['EgressNetworkConnectorArn'];
    }
    const env = service['EnvironmentVariables'];
    if (env !== undefined) {
      if (isPlainRecord(env) && Object.values(env).every((v) => typeof v === 'string')) {
        out.environmentVariables = { ...(env as Record<string, string>) };
      } else if (context?.replayingState) {
        this.logger.warn(
          safeMsg`ServiceConfig.EnvironmentVariables must be an object of string values; omitting it while replaying a state record`
        );
      } else {
        fail('ServiceConfig.EnvironmentVariables must be an object of string values');
      }
    }
    const telemetry = service['TelemetryConfig'];
    if (isPlainRecord(telemetry)) {
      const telemetryConfig: TelemetryConfig = {};
      const logging = telemetry['LoggingConfig'];
      if (isPlainRecord(logging)) {
        const loggingConfig: LoggingConfig = {};
        if (typeof logging['LogGroup'] === 'string') loggingConfig.logGroup = logging['LogGroup'];
        if (typeof logging['ApplicationLogLevel'] === 'string') {
          loggingConfig.applicationLogLevel = logging[
            'ApplicationLogLevel'
          ] as LoggingConfig['applicationLogLevel'];
        }
        if (typeof logging['SystemLogLevel'] === 'string') {
          loggingConfig.systemLogLevel = logging[
            'SystemLogLevel'
          ] as LoggingConfig['systemLogLevel'];
        }
        telemetryConfig.loggingConfig = loggingConfig;
      }
      out.telemetryConfig = telemetryConfig;
    }
    return out;
  }

  private async waitForActive(
    functionName: string,
    revisionArn: string,
    logicalId: string,
    resourceType: string,
    mask: ((text: string) => string) | undefined
  ): Promise<GetWebFunctionRevisionResponse> {
    const reads = waitReads(
      this.logger,
      `Lambda web function revision ${logicalIdShown(logicalId)}`,
      'ends-on-interrupt',
      mask
    );
    for (let attempt = 1; attempt <= LAMBDA_WEB_MAX_POLL_ATTEMPTS; attempt++) {
      const resp = await reads.next(() =>
        this.client.send(
          new GetWebFunctionRevisionCommand({ functionName, revisionId: revisionArn })
        )
      );
      if (resp === undefined) {
        await sleep(LAMBDA_WEB_POLL_INTERVAL_MS);
        continue;
      }
      if (resp.state === 'Active') return resp;
      if (resp.state === 'Failed') {
        const errors = (resp.errors ?? [])
          .map((e) => `${e.errorCode ?? ''} ${e.errorMessage ?? ''}`.trim())
          .filter((e) => e !== '');
        const reasonText =
          resp.stateReason || errors.length > 0
            ? `${resp.stateReason || 'no reason given'}` +
              (errors.length > 0 ? ` (${errors.join('; ')})` : '')
            : undefined;
        throw this.wrapStatusReasonError(
          mask,
          { code: resp.errors?.find((e) => e.errorCode)?.errorCode, message: reasonText },
          (text, cause) =>
            new ProvisioningError(
              `Lambda web function revision ${logicalIdShown(logicalId)} entered Failed: ${text}`,
              resourceType,
              logicalId,
              revisionArn,
              cause
            )
        );
      }
      await sleep(LAMBDA_WEB_POLL_INTERVAL_MS);
    }
    throw new Error(
      `Lambda web function revision ${logicalIdShown(logicalId)} did not become Active within ` +
        `${(LAMBDA_WEB_MAX_POLL_ATTEMPTS * LAMBDA_WEB_POLL_INTERVAL_MS) / 1000}s${reads.note()}.`
    );
  }

  private async waitForGone(
    functionName: string,
    revisionArn: string,
    logicalId: string
  ): Promise<void> {
    for (let attempt = 1; attempt <= LAMBDA_WEB_MAX_POLL_ATTEMPTS; attempt++) {
      try {
        await this.client.send(
          new GetWebFunctionRevisionCommand({ functionName, revisionId: revisionArn })
        );
      } catch (error) {
        if (error instanceof ResourceNotFoundException) return;
        if (!readsStatusAgain(error, this.logger, `Lambda web function revision ${logicalId}`))
          throw error;
      }
      await sleep(LAMBDA_WEB_POLL_INTERVAL_MS);
    }
    throw new Error(
      `Lambda web function revision ${logicalIdShown(logicalId)} was not fully deleted within ` +
        `${(LAMBDA_WEB_MAX_POLL_ATTEMPTS * LAMBDA_WEB_POLL_INTERVAL_MS) / 1000}s.`
    );
  }

  /** `build` runs twice: it must stay a side-effect-free constructor call that threads `cause`. */
  private wrapStatusReasonError(
    mask: ((text: string) => string) | undefined,
    reason: { code?: string | undefined; message?: string | undefined },
    build: (text: string, cause: Error | undefined) => ProvisioningError
  ): ProvisioningError {
    const text = describeAwsStatusReason(reason, 'no reason given');
    if (!text.redacted) return build(text.detail, undefined);
    const m = mask ?? ((value: string) => value);
    const cause = new Error(text.detail);
    this.logger.debug(m(build(m(text.detail), cause).message));
    return markRedactedCause(build(m(text.summary), cause));
  }

  /**
   * Thrown messages are persisted and AWS text can name role ARNs, so an AWS failure's message
   * carries only its error class.
   */
  private wrapError(
    operation: string,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    error: unknown,
    mask: ((text: string) => string) | undefined
  ): ProvisioningError {
    if (error instanceof ProvisioningError) return error;
    const cause = error instanceof Error ? error : undefined;
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `Failed to ${operation} Lambda web function revision ${logicalIdShown(logicalId)}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    const m = mask ?? ((text: string) => text);
    this.logger.debug(m(build(m(failure.detail)).message));
    return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
  }
}

function buildAttributes(resp: {
  revisionArn?: string | undefined;
  revisionId?: string | undefined;
  functionArn?: string | undefined;
  state?: string | undefined;
  stateReason?: string | undefined;
  createdAt?: Date | undefined;
}): Record<string, unknown> {
  return definedAttributes({
    RevisionArn: resp.revisionArn,
    RevisionId: resp.revisionId,
    FunctionArn: resp.functionArn,
    State: resp.state,
    StateReason: resp.stateReason,
    CreatedAt: resp.createdAt?.toISOString(),
  });
}

function buildConfigToCfn(config: BuildConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const s3 =
    config.codeConfig && 's3Object' in config.codeConfig ? config.codeConfig.s3Object : undefined;
  if (s3) {
    const S3Object: Record<string, unknown> = { Bucket: s3.bucket, Key: s3.key };
    if (s3.versionId !== undefined) S3Object['VersionId'] = s3.versionId;
    out['CodeConfig'] = { S3Object };
  }
  if (config.runtimeConfig) out['RuntimeConfig'] = { Runtime: config.runtimeConfig.runtime };
  return out;
}

function serviceConfigToCfn(config: ServiceConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { ExecutionRoleArn: config.executionRoleArn };
  if (config.timeoutSeconds !== undefined) out['TimeoutSeconds'] = config.timeoutSeconds;
  if (config.maxConcurrencyPerEnvironment !== undefined) {
    out['MaxConcurrencyPerEnvironment'] = config.maxConcurrencyPerEnvironment;
  }
  if (config.egressNetworkConnectorArn !== undefined) {
    out['EgressNetworkConnectorArn'] = config.egressNetworkConnectorArn;
  }
  if (config.environmentVariables !== undefined) {
    out['EnvironmentVariables'] = { ...config.environmentVariables };
  }
  const logging = config.telemetryConfig?.loggingConfig;
  if (logging) {
    const LoggingConfig: Record<string, unknown> = {};
    if (logging.logGroup !== undefined) LoggingConfig['LogGroup'] = logging.logGroup;
    if (logging.applicationLogLevel !== undefined)
      LoggingConfig['ApplicationLogLevel'] = logging.applicationLogLevel;
    if (logging.systemLogLevel !== undefined)
      LoggingConfig['SystemLogLevel'] = logging.systemLogLevel;
    out['TelemetryConfig'] = { LoggingConfig };
  }
  return out;
}
