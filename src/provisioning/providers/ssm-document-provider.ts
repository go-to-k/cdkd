import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  SSMClient,
  AddTagsToResourceCommand,
  CreateDocumentCommand,
  DeleteDocumentCommand,
  DescribeDocumentCommand,
  GetDocumentCommand,
  RemoveTagsFromResourceCommand,
  UpdateDocumentCommand,
  UpdateDocumentDefaultVersionCommand,
  type CreateDocumentCommandInput,
  type DocumentDescription,
  type UpdateDocumentCommandInput,
} from '@aws-sdk/client-ssm';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure, verbosePointerTail } from '../../utils/aws-failure-text.js';
import {
  boundPrintingBags,
  getCurrentResourceSecrets,
} from '../../deployment/resource-secrets-scope.js';
import { hasMaskableValues } from '../../deployment/secret-redaction.js';
import { redactedAwsCause } from '../../utils/local-aws-failure.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { clientDefaultsFor, type CredentialConfig } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
  markRedactedCause,
  markRefusedForGood,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { resolveExplicitPhysicalId, normalizeAwsTagsToCfn } from '../import-helpers.js';
import { generatedNameFor } from '../resource-name.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../tag-list.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  DocumentContentError,
  NEW_VERSION_PROPERTIES,
  REPLACE_METHOD_PROPERTIES,
  attachmentsParameter,
  documentContent,
  isNewVersionUpdate,
  readContent,
  readRequires,
  requiresParameter,
} from './ssm-document/shape.js';

import {
  immutablePropertyChange,
  isStateBorneUpdate,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../immutable-property-guard.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  deadlineRetrySleep,
} from '../../deployment/resource-deadline.js';

const RESOURCE_TYPE = 'AWS::SSM::Document';

export const SSM_DOCUMENT_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'Name' },
  { key: 'DocumentType', awsDefault: 'Command' },
];

const DOCUMENT_NAME = /^[a-zA-Z0-9_\-.]{3,128}$/;

const userTags = <T extends { Key: string }>(tags: T[]): T[] =>
  tags.filter((t) => !t.Key.startsWith('aws:'));

const isUnset = (value: unknown): boolean => value === undefined || value === null || value === '';

/** Not Attachments: whether AWS compares them, or keeps removed ones, was not measured. */
const VERSION_METADATA = ['DocumentFormat', 'TargetType', 'VersionName'] as const;

/** Only version metadata changed, and the live version has every declared value of it. */
function holdsVersionChanges(
  live: DocumentDescription,
  changes: readonly string[],
  properties: Record<string, unknown>
): boolean {
  return (
    changes.every((change) => VERSION_METADATA.some((known) => known === change)) &&
    VERSION_METADATA.every(
      (key) => isUnset(properties[key]) || live[key] === String(properties[key])
    )
  );
}

/** Undefined when AWS gives no SHA-256: an old document can have a Sha1 hash. */
function holdsSentContent(
  live: DocumentDescription,
  input: UpdateDocumentCommandInput
): boolean | undefined {
  if (live.Hash === undefined || (live.HashType ?? 'Sha256') !== 'Sha256') return undefined;
  const hash = createHash('sha256')
    .update(input.Content ?? '')
    .digest('hex');
  return live.Hash === hash;
}

/** What keeps a version from being the one this update asks for; empty when it is that version. */
function versionMismatches(
  version: DocumentDescription,
  input: UpdateDocumentCommandInput,
  sameContent: boolean
): string[] {
  const out: string[] = [];
  if (!sameContent) out.push('Content');
  if (
    version.DocumentFormat !== undefined &&
    version.DocumentFormat !== (input.DocumentFormat ?? 'JSON')
  ) {
    out.push('DocumentFormat');
  }
  // Every version reads the document's current TargetType, and an omitted one keeps it.
  if (input.TargetType !== undefined && version.TargetType !== input.TargetType) {
    out.push('TargetType');
  }
  // AWS returns names only, never the source, so equal attachments cannot be proven.
  if (input.Attachments !== undefined || (version.AttachmentsInformation ?? []).length > 0) {
    out.push('Attachments');
  }
  if (version.Status === 'Failed' || version.Status === 'Deleting') {
    out.push(`Status (${version.Status})`);
  }
  return out;
}

/** Per leaf: the masker matches a very short secret only as a whole value. */
function holdsSecret(value: unknown, mask: MaskerFn): boolean {
  if (typeof value === 'string') return mask(value) !== value;
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value).some((entry) => holdsSecret(entry, mask))
  );
}

/** The masker misses a very short secret inside a longer text, and AWS's text quotes names. */
const secretsBound = (): boolean => boundPrintingBags().some((bag) => hasMaskableValues(bag));

const isDocumentNotFound = (error: unknown): boolean => errorNamed(error, 'InvalidDocument');

/**
 * Not Cloud Control: its read model holds Requires: [] for dropped requirements, which makes every
 * update fail.
 */
export class SSMDocumentProvider implements ResourceProvider {
  private ssmClient: SSMClient;
  private logger = getLogger().child('SSMDocumentProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SSM::Document',
      new Set([
        'Name',
        'DocumentType',
        'Content',
        'DocumentFormat',
        'TargetType',
        'VersionName',
        'Requires',
        'Attachments',
        'Tags',
        'UpdateMethod',
      ]),
    ],
  ]);

  /** cfn-verdict: ssm-document-new-version-removal). A removed `UpdateMethod` */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::SSM::Document',
      new Set([
        'Name',
        'DocumentType',
        'Content',
        'DocumentFormat',
        'TargetType',
        'VersionName',
        'Requires',
        'Attachments',
        'Tags',
        'UpdateMethod',
      ]),
    ],
  ]);

  statusWait = {
    pollIntervalMs: 1_000,
    timeoutMs: 300_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  private readonly credentialConfig: CredentialConfig;

  constructor() {
    const awsClients = getAwsClients();
    this.ssmClient = awsClients.ssm;
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
  }

  private createClient: Promise<SSMClient> | undefined;

  /**
   * CreateDocument has no idempotency token: an SDK retry of a succeeded 5xx would fail
   * DocumentAlreadyExists.
   */
  private getCreateClient(): Promise<SSMClient> {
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

  private wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(failure.detail).message));
    return markRedactedCause(
      build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
    );
  }

  private content(
    properties: Record<string, unknown>,
    logicalId: string,
    physicalId?: string
  ): string {
    try {
      return documentContent(properties['Content'], properties['DocumentFormat']);
    } catch (error) {
      if (!(error instanceof DocumentContentError)) throw error;
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`SSM document ${logicalId}: ${error.message}`,
          RESOURCE_TYPE,
          logicalId,
          physicalId,
          error
        )
      );
    }
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>
  ): { content: string; tags: Array<{ Key: string; Value: string }> } {
    if (properties['Content'] === undefined || properties['Content'] === null) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`Content is required for SSM document ${logicalId}`,
          RESOURCE_TYPE,
          logicalId
        )
      );
    }
    const declaredName = properties['Name'];
    if (declaredName !== undefined && declaredName !== null && typeof declaredName !== 'string') {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`Name of SSM document ${logicalId} must be a string`,
          RESOURCE_TYPE,
          logicalId
        )
      );
    }
    const content = this.content(properties, logicalId);
    const tags = userTags(refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId));
    return { content, tags };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const { content, tags } = this.createPreflight(logicalId, resourceType, properties);
    const name =
      (properties['Name'] as string | undefined) ||
      generatedNameFor('AWS::SSM::Document', logicalId);

    this.logger.debug(mask(`Creating SSM document ${logicalId}: ${name}`));

    let created = false;
    try {
      const input: CreateDocumentCommandInput = { Name: name, Content: content };
      for (const key of ['DocumentType', 'DocumentFormat', 'TargetType', 'VersionName'] as const) {
        const value = properties[key];
        if (value !== undefined && value !== null && value !== '') {
          input[key] = String(value) as never;
        }
      }
      const requires = requiresParameter(properties['Requires']);
      if (requires !== undefined) input.Requires = requires;
      const attachments = attachmentsParameter(properties['Attachments']);
      if (attachments !== undefined) input.Attachments = attachments;
      if (tags.length > 0) input.Tags = tags;

      const createClient = await this.getCreateClient();
      const response = await createClient.send(new CreateDocumentCommand(input));
      created = true;
      reportCreatedResource(logicalId, resourceType, name);

      const description = response.DocumentDescription;
      if (description?.Status !== 'Active') {
        await this.waitForActive(name, description?.DocumentVersion, logicalId, 'create', mask);
      }
      return { physicalId: name, attributes: {} };
    } catch (error) {
      if (isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      let thrown =
        error instanceof CdkdError
          ? (error as ProvisioningError)
          : this.wrapMaskedError(
              mask,
              error,
              (text) =>
                new ProvisioningError(
                  `Failed to create SSM document ${logicalId}: ${text}`,
                  resourceType,
                  logicalId,
                  created ? name : undefined,
                  cause
                )
            );
      if (created) {
        thrown = await continueAfterDeadline(() =>
          this.retireFailedCreate(thrown, logicalId, resourceType, name, mask)
        );
      }
      throw thrown;
    }
  }

  private async retireFailedCreate(
    thrown: ProvisioningError,
    logicalId: string,
    resourceType: string,
    name: string,
    mask: MaskerFn
  ): Promise<ProvisioningError> {
    try {
      await this.ssmClient.send(new DeleteDocumentCommand({ Name: name, Force: true }));
      retractCreatedResource(logicalId, resourceType, name);
      return thrown;
    } catch (cleanupError) {
      if (isDocumentNotFound(cleanupError)) {
        retractCreatedResource(logicalId, resourceType, name);
        return thrown;
      }
      const failure = describeAwsFailure(cleanupError);
      this.logger.debug(
        mask(`Failed to delete SSM document ${name} after its create failed: ${failure.detail}`)
      );
      this.logger.warn(
        mask(
          safeMsg`SSM document ${logicalId} (${name}) was created but its create failed, and deleting it failed too (${failure.summary}). Delete it before the next deploy: aws ssm delete-document --name ${name} --force`
        )
      );
      return markCreatedBeforeFailure(thrown, logicalId, resourceType, name);
    }
  }

  private async waitForActive(
    name: string,
    version: string | undefined,
    logicalId: string,
    operation: 'create' | 'update',
    mask: MaskerFn
  ): Promise<DocumentDescription | undefined> {
    const { pollIntervalMs, sleep } = this.statusWait;
    const timeoutMs = halfTimeoutWaitCapMs(RESOURCE_TYPE, this.statusWait.timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const watch = startInterruptWatch(`SSM document ${logicalId} ${operation} wait`);
    try {
      for (;;) {
        let document: DocumentDescription | undefined;
        try {
          document = (
            await this.ssmClient.send(
              new DescribeDocumentCommand({
                Name: name,
                ...(version !== undefined ? { DocumentVersion: version } : {}),
              })
            )
          ).Document;
        } catch (error) {
          if (!isThrottlingError(error) && !isTransientServerError(error)) throw error;
          if (Date.now() >= deadline) throw error;
          this.logger.debug(mask(`SSM document ${name}: status read failed transiently`));
          if (watch.isInterrupted()) throw watch.onInterrupted();
          await deadlineRetrySleep(pollIntervalMs, error, (ms) => sleep(ms));
          continue;
        }
        const status = document?.Status;
        if (status === undefined || status === 'Active') return document;
        if (status === 'Failed') {
          // StatusInformation can quote document content: log it at debug only, never in the
          // thrown message.
          if (document?.StatusInformation) {
            this.logger.debug(
              mask(`SSM document ${logicalId} version failed: ${document.StatusInformation}`)
            );
          }
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`SSM document ${logicalId} reached status Failed after the ${operation}.` +
                verbosePointerTail(),
              RESOURCE_TYPE,
              logicalId,
              name
            )
          );
        }
        if (Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`SSM document ${logicalId} was still ${status} ${Math.round(timeoutMs / 1000)}s after the ${operation} call`,
              RESOURCE_TYPE,
              logicalId,
              name
            )
          );
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        this.logger.debug(mask(`SSM document ${name} status: ${status}, waiting`));
        await sleep(pollIntervalMs);
      }
    } finally {
      watch.dispose();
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
    return warnImmutablesKeptOnRevert(
      SSM_DOCUMENT_IMMUTABLE_PROPERTIES,
      properties,
      previousProperties,
      context,
      { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
      () =>
        this.updateDocument(
          logicalId,
          physicalId,
          resourceType,
          properties,
          previousProperties,
          context
        )
    );
  }

  private async updateDocument(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.ssmClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    // Use changedProperties when given: previous is the redacted state record, so secret-fed
    // values would compare as changed.
    const changedSet = context?.changedProperties;
    const changed = (key: string): boolean =>
      changedSet !== undefined
        ? changedSet.has(key)
        : !isDeepStrictEqual(properties[key], previousProperties[key]);

    const createOnly = SSM_DOCUMENT_IMMUTABLE_PROPERTIES.filter((spec) =>
      properties[spec.key] !== undefined && previousProperties[spec.key] !== undefined
        ? changed(spec.key)
        : immutablePropertyChange(spec, properties, previousProperties, context) !== undefined
    ).map((spec) => spec.key);
    // UpdateMethod only tells a deploy to replace: a revert goes back over an in-place change.
    const inPlace = isNewVersionUpdate(properties) || isStateBorneUpdate(context);
    const versionChanges = (inPlace ? NEW_VERSION_PROPERTIES : REPLACE_METHOD_PROPERTIES).filter(
      changed
    );
    if (createOnly.length > 0 || (!inPlace && versionChanges.length > 0)) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`SSM document ${logicalId}: a change to ${[...createOnly, ...(inPlace ? [] : versionChanges)].join(', ')} replaces the document` +
            (createOnly.length === 0 ? ' unless UpdateMethod is NewVersion' : '') +
            ', so it cannot be updated in place',
          RESOURCE_TYPE,
          logicalId,
          physicalId
        )
      );
    }
    if (
      versionChanges.length > 0 &&
      context?.desiredFromAwsReadback === true &&
      context.declaredSetProperties?.has('Attachments') === true &&
      isUnset(properties['Attachments'])
    ) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`SSM document ${logicalId}: Systems Manager does not return the source of Attachments, so a version made from what it returns would have none. Make the version the last deploy left the default again: aws ssm update-document-default-version`,
          RESOURCE_TYPE,
          logicalId,
          physicalId
        )
      );
    }
    if (inPlace && changed('Requires')) {
      this.logger.warn(
        mask(
          safeMsg`SSM document ${logicalId}: Requires changed, but a document's requirements cannot be updated in place; the live document keeps its previous Requires, as CloudFormation leaves it. Replace the document to change them.`
        )
      );
    }

    const desiredTags = userTags(
      refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId)
    );
    const content =
      versionChanges.length > 0 ? this.content(properties, logicalId, physicalId) : '';

    try {
      const plan = changed('Tags')
        ? planTagDiff(previousProperties['Tags'], desiredTags)
        : planTagDiff(desiredTags, desiredTags);
      const warning = tagPlanWarning(plan, resourceType, logicalId);
      if (warning !== undefined) this.logger.warn(warning);
      const remove = plan.remove.filter((key) => !key.startsWith('aws:'));
      if (remove.length > 0) {
        await this.ssmClient.send(
          new RemoveTagsFromResourceCommand({
            ResourceType: 'Document',
            ResourceId: physicalId,
            TagKeys: remove,
          })
        );
      }
      if (plan.set.size > 0) {
        await this.ssmClient.send(
          new AddTagsToResourceCommand({
            ResourceType: 'Document',
            ResourceId: physicalId,
            Tags: [...plan.set].map(([Key, Value]) => ({ Key, Value })),
          })
        );
      }

      if (versionChanges.length > 0) {
        this.logger.debug(
          mask(`Updating SSM document ${logicalId}: ${physicalId} (${versionChanges.join(', ')})`)
        );
        const input: UpdateDocumentCommandInput = {
          Name: physicalId,
          Content: content,
          DocumentVersion: '$LATEST',
        };
        for (const key of ['DocumentFormat', 'TargetType', 'VersionName'] as const) {
          const value = properties[key];
          if (!isUnset(value)) input[key] = String(value) as never;
        }
        const attachments = attachmentsParameter(properties['Attachments']);
        if (attachments !== undefined) input.Attachments = attachments;
        const removed = versionChanges.filter((key) => isUnset(properties[key]));
        const sent = await this.sendNewVersion(input, properties, logicalId, mask, (latest) =>
          holdsVersionChanges(latest, versionChanges, properties)
        );
        if (sent === 'unchanged') {
          if (removed.length > 0) {
            this.logger.warn(
              mask(
                safeMsg`SSM document ${logicalId}: the removal of ${removed.join(', ')} changed nothing: Systems Manager makes no new version when nothing else changes, so the live document keeps the previous values, as CloudFormation leaves it. Change Content in the same deploy to make a version without a removed VersionName.`
              )
            );
          }
          return { physicalId, wasReplaced: false };
        }
        const description = sent;
        const version = description?.DocumentVersion;
        if (description?.Status !== 'Active') {
          // With no version in the answer, wait on $LATEST, never the (already Active) default.
          await this.waitForActive(physicalId, version ?? '$LATEST', logicalId, 'update', mask);
        }
        if (version !== undefined && version !== description?.DefaultVersion) {
          await this.ssmClient.send(
            new UpdateDocumentDefaultVersionCommand({ Name: physicalId, DocumentVersion: version })
          );
        }
      }
      // No attributes: the type has none, and a returned map replaces the recorded one.
      return {
        physicalId,
        wasReplaced: false,
        ...(versionChanges.length === 0 && { leftOutProperties: ['Content'] }),
      };
    } catch (error) {
      if (error instanceof CdkdError || isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update SSM document ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /**
   * DuplicateDocumentContent compares with $LATEST: if it is not the default, an earlier attempt
   * failed to promote it, so take it up. 'unchanged': the default version has the sent content, as
   * far as its hash tells, and every declared value, or only a removal is missing, which
   * CloudFormation completes with the values kept
   * (cfn-verdict: ssm-document-new-version-removal).
   */
  private async sendNewVersion(
    input: UpdateDocumentCommandInput,
    properties: Record<string, unknown>,
    logicalId: string,
    mask: MaskerFn,
    defaultIsEnough: (latest: DocumentDescription) => boolean
  ): Promise<DocumentDescription | undefined | 'unchanged'> {
    try {
      return (await this.ssmClient.send(new UpdateDocumentCommand(input))).DocumentDescription;
    } catch (error) {
      if (errorNamed(error, 'DuplicateDocumentVersionName')) {
        return this.takeNamedVersion(error, input, properties, logicalId, mask);
      }
      if (!errorNamed(error, 'DuplicateDocumentContent')) throw error;
      let latest: DocumentDescription | undefined;
      try {
        latest = (
          await this.ssmClient.send(
            new DescribeDocumentCommand({ Name: input.Name, DocumentVersion: '$LATEST' })
          )
        )?.Document;
      } catch {
        throw error;
      }
      if (latest?.DocumentVersion === undefined) throw error;
      const isDefault = latest.DocumentVersion === latest.DefaultVersion;
      const sameContent = holdsSentContent(latest, input);
      if (isDefault && sameContent !== false && defaultIsEnough(latest)) return 'unchanged';
      const mismatches = versionMismatches(latest, input, sameContent === true);
      if (isDefault || latest.VersionName !== input.VersionName || mismatches.length > 0) {
        if (!isDefault && input.VersionName === undefined && mismatches.length > 0) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`SSM document ${logicalId}: version ${latest.DocumentVersion}, which is not the default, already has this Content, but cdkd cannot confirm it is the version being deployed (${mismatches.join(', ')}). Change Content.`,
              RESOURCE_TYPE,
              logicalId,
              input.Name,
              error instanceof Error && !secretsBound() ? error : undefined
            )
          );
        }
        return this.takeNamedVersion(error, input, properties, logicalId, mask, latest);
      }
      this.logger.debug(
        mask(
          `SSM document ${logicalId}: version ${latest.DocumentVersion} already holds this content and is not the default; promoting it (an earlier update stopped before it did)`
        )
      );
      return latest;
    }
  }

  /**
   * A version name is never reusable, so a rollback finds its version already there. AWS reports
   * DuplicateDocumentContent instead when $LATEST also has the sent content.
   */
  private async takeNamedVersion(
    refusal: unknown,
    input: UpdateDocumentCommandInput,
    properties: Record<string, unknown>,
    logicalId: string,
    mask: MaskerFn,
    latest?: DocumentDescription
  ): Promise<DocumentDescription> {
    if (input.VersionName === undefined) throw refusal;
    const secretFed =
      hasMaskableValues(getCurrentResourceSecrets()) ||
      holdsSecret(
        NEW_VERSION_PROPERTIES.map((key) => properties[key]),
        mask
      );
    const hidden = secretFed || secretsBound();
    const shownName = hidden ? 'its VersionName' : safeMsg`VersionName ${input.VersionName}`;
    let named: DocumentDescription | undefined;
    let sameContent = false;
    try {
      named = (
        await this.ssmClient.send(
          new DescribeDocumentCommand({ Name: input.Name, VersionName: input.VersionName })
        )
      )?.Document;
      if (named?.DocumentVersion === undefined || named.VersionName !== input.VersionName) {
        throw refusal;
      }
      sameContent =
        holdsSentContent(named, input) === true ||
        (await this.versionReadsAs(input.Name, named.DocumentVersion, properties['Content']));
    } catch (readError) {
      if (!hidden) throw refusal;
      const absent = readError === refusal || isDocumentNotFound(readError);
      const reason = absent
        ? 'no version has its VersionName. Change Content as well.'
        : 'cdkd could not read the version that has its VersionName. Allow ssm:DescribeDocument and ssm:GetDocument, or declare another VersionName and Content.';
      throw new ProvisioningError(
        safeMsg`SSM document ${logicalId}: Systems Manager refused the update (${refusal instanceof Error ? refusal.name : 'unknown error'}), and ${reason}`,
        RESOURCE_TYPE,
        logicalId,
        input.Name,
        redactedAwsCause(refusal, 'Systems Manager refused the update')
      );
    }
    const mismatches = versionMismatches(named, input, sameContent);
    if (mismatches.length > 0) {
      const wayOut =
        latest === undefined
          ? 'Systems Manager never reuses a version name: declare another VersionName.'
          : 'The latest version already has this Content, so another VersionName alone is refused too: change Content as well' +
            (latest.VersionName === undefined || named.DocumentVersion === latest.DocumentVersion
              ? '.'
              : ", or declare that version's own VersionName.");
      const error = markNonRetryable(
        new ProvisioningError(
          mask(
            safeMsg`SSM document ${logicalId}: ${shownName} is already used by version ${named.DocumentVersion}, which cdkd cannot confirm is the version being deployed (${mismatches.join(', ')}). ${wayOut}`
          ),
          RESOURCE_TYPE,
          logicalId,
          input.Name,
          refusal instanceof Error && !hidden ? refusal : undefined
        )
      );
      // A re-run may read the recorded version of a referenced secret, or find the version gone.
      throw named.Status === 'Deleting' || secretFed ? error : markRefusedForGood(error);
    }
    this.logger.debug(
      mask(
        safeMsg`SSM document ${logicalId}: version ${named.DocumentVersion} already has ${shownName} and this content; making it the default`
      )
    );
    return named;
  }

  /** An object Content has no text of its own: a string one or CloudFormation spelled the version. */
  private async versionReadsAs(
    name: string | undefined,
    version: string,
    declaredContent: unknown
  ): Promise<boolean> {
    if (declaredContent === null || typeof declaredContent !== 'object') return false;
    const body = await this.ssmClient.send(
      new GetDocumentCommand({ Name: name, DocumentVersion: version })
    );
    return isDeepStrictEqual(readContent(body.Content, body.DocumentFormat), declaredContent);
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(safeMsg`Deleting SSM document ${logicalId}: ${physicalId}`);
    const mask = maskerOrIdentity(context?.maskSecrets);
    assertRegionMatch(
      context?.expectedRegion ? await this.ssmClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-delete'
    );
    try {
      await this.ssmClient.send(new DeleteDocumentCommand({ Name: physicalId, Force: true }));
    } catch (error) {
      if (isDocumentNotFound(error)) {
        const clientRegion = await this.ssmClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(safeMsg`SSM document ${physicalId} does not exist, skipping`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete SSM document ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      throw markNotGone(failure);
    }
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== RESOURCE_TYPE) return undefined;
    if (!DOCUMENT_NAME.test(physicalId)) return undefined;
    const client = this.ssmClient;
    const probe = async (): Promise<boolean | undefined> => {
      const resp = await client.send(new DescribeDocumentCommand({ Name: physicalId }));
      return resp.Document?.Name === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(client, context.expectedRegion, probe, isDocumentNotFound);
  }

  getDriftReadbackKeys(): string[] {
    return [
      'Content',
      'DocumentFormat',
      'DocumentType',
      'Name',
      'Requires',
      'Tags',
      'TargetType',
      'VersionName',
    ];
  }

  async createPendingStatus(physicalId: string): Promise<string | undefined> {
    const { Document: document } = await this.ssmClient.send(
      new DescribeDocumentCommand({ Name: physicalId })
    );
    return document?.Status === 'Active' ? undefined : (document?.Status ?? 'unknown');
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const document = (
        await this.ssmClient.send(new DescribeDocumentCommand({ Name: physicalId }))
      ).Document;
      if (document === undefined) return undefined;
      const body = await this.ssmClient.send(
        new GetDocumentCommand({
          Name: physicalId,
          ...(document.DocumentVersion !== undefined
            ? { DocumentVersion: document.DocumentVersion }
            : {}),
        })
      );
      const result: Record<string, unknown> = {};
      if (document.Name !== undefined) result['Name'] = document.Name;
      if (document.DocumentType !== undefined) result['DocumentType'] = document.DocumentType;
      if (document.DocumentFormat !== undefined) result['DocumentFormat'] = document.DocumentFormat;
      if (document.TargetType !== undefined) result['TargetType'] = document.TargetType;
      if (document.VersionName !== undefined) result['VersionName'] = document.VersionName;
      const content = readContent(body.Content, body.DocumentFormat ?? document.DocumentFormat);
      if (content !== undefined) result['Content'] = content;
      result['Requires'] = readRequires(document.Requires);
      result['Tags'] = normalizeAwsTagsToCfn(document.Tags);
      return result;
    } catch (err) {
      if (isDocumentNotFound(err)) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }

  getDriftUnknownPaths(_resourceType: string): string[] {
    return ['Attachments', 'UpdateMethod'];
  }

  /** Never adopt an Amazon-owned document: a later destroy would try to delete it. */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'Name');
    if (!explicit) return null;
    try {
      const document = (await this.ssmClient.send(new DescribeDocumentCommand({ Name: explicit })))
        .Document;
      if (document?.Name !== explicit || !/^\d{12}$/.test(document.Owner ?? '')) return null;
      return { physicalId: explicit, attributes: {} };
    } catch (err) {
      if (isDocumentNotFound(err)) return null;
      throw err;
    }
  }
}
