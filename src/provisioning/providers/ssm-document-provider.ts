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
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../immutable-property-guard.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  deadlineRetrySleep,
} from '../../deployment/resource-deadline.js';

const RESOURCE_TYPE = 'AWS::SSM::Document';

/**
 * The document properties AWS fixes at creation (go-to-k/cdkd#8092). A
 * document created without a `DocumentType` is a `Command` document.
 */
export const SSM_DOCUMENT_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'Name' },
  { key: 'DocumentType', awsDefault: 'Command' },
];

/** A document name as CreateDocument takes one (the schema's `Name` pattern). */
const DOCUMENT_NAME = /^[a-zA-Z0-9_\-.]{3,128}$/;

/** `aws:`-prefixed tag keys are reserved: AWS refuses a caller setting or removing them. */
const userTags = <T extends { Key: string }>(tags: T[]): T[] =>
  tags.filter((t) => !t.Key.startsWith('aws:'));

/**
 * Whether `latest` is the version `input` would create: its `Hash` is the
 * SHA-256 hex of the exact `Content` string sent (measured us-east-1,
 * 2026-12-11, compact and indented JSON alike), and its `TargetType` /
 * `VersionName` are the ones sent.
 */
function isSentVersion(latest: DocumentDescription, input: UpdateDocumentCommandInput): boolean {
  const hash = createHash('sha256')
    .update(input.Content ?? '')
    .digest('hex');
  return (
    (latest.HashType === undefined || latest.HashType === 'Sha256') &&
    latest.Hash === hash &&
    // An omitted TargetType keeps the previous one (measured), so only a sent one is compared.
    (input.TargetType === undefined || latest.TargetType === input.TargetType) &&
    latest.VersionName === input.VersionName
  );
}

/** Systems Manager's not-found for a document name: `InvalidDocument`. */
const isDocumentNotFound = (error: unknown): boolean => errorNamed(error, 'InvalidDocument');

/**
 * SDK Provider for AWS::SSM::Document (go-to-k/cdkd#8052).
 *
 * CreateDocument / UpdateDocument + UpdateDocumentDefaultVersion /
 * DeleteDocument / AddTagsToResource + RemoveTagsFromResource, as
 * CloudFormation's handler calls them. The physical id is the document NAME
 * (the schema's primary identifier and what `Ref` returns); the type has no
 * `Fn::GetAtt` attribute.
 *
 * An SDK provider rather than Cloud Control: Cloud Control applies an update
 * on top of its read model, and for a document AWS drops a declared
 * `Requires` from (a `Command` document's) that model holds `Requires: []`.
 * Every update then fails: `[]` breaks the schema's `minItems: 1`, and any
 * other value, or none, is a `Requires` change the handler refuses as
 * create-only. CloudFormation's handler compares against the previous
 * TEMPLATE instead, so a `Tags` or `Content` change applies; this provider
 * does the same with the previous state record.
 *
 * Update semantics are the handler's:
 * - A `Tags` change is applied by tag calls under either `UpdateMethod`.
 * - Under the default `UpdateMethod: Replace` a change to `Content`,
 *   `Attachments`, `VersionName`, `DocumentFormat`, `TargetType` or `Requires`
 *   replaces the document (the diff's `ssmDocumentChangeReplaces`), so it
 *   does not reach `update()`; one that does is refused.
 * - Under `NewVersion` a change to any of the first five creates a new
 *   document version (UpdateDocument on `$LATEST`) and makes it the default.
 *   A `Requires` change is not applied (no API updates it): the handler
 *   ignores it, and this provider says so.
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

  /**
   * Issue #1160: every property's removal is handled. `Name` and
   * `DocumentType` are create-only (a removal replaces the document);
   * `Content` is required. A removed `Tags` entry is untagged. A removed
   * `Content` / `Attachments` / `VersionName` / `DocumentFormat` /
   * `TargetType` / `Requires` replaces the document under the default
   * `UpdateMethod` (the diff's rule); under `NewVersion` the new version is
   * sent without it, as CloudFormation's handler sends it (Systems Manager
   * then keeps the previous `TargetType` / `DocumentFormat` and refuses an
   * otherwise unchanged version as duplicate content, which CloudFormation
   * fails the same way: the #8040 A/B, us-east-1;
   * cfn-verdict: ssm-document-new-version-removal). A removed `UpdateMethod`
   * changes nothing on AWS: it only steers the next update.
   */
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

  /** How long create / update wait for a document version to leave Creating / Updating. */
  statusWait = {
    pollIntervalMs: 1_000,
    timeoutMs: 300_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  /** The credential half of the `AwsClients` `ssmClient` came from (#4639). */
  private readonly credentialConfig: CredentialConfig;

  constructor() {
    const awsClients = getAwsClients();
    this.ssmClient = awsClients.ssm;
    // A test double may carry no `credentialConfig`: degrade to `{}`, as
    // `ambientCredentialConfig` does.
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
  }

  private createClient: Promise<SSMClient> | undefined;

  /**
   * The client CreateDocument goes through: SDK retries on, except a 5xx
   * (`withoutServerErrorRetries`, issue #4639). CreateDocument carries no
   * idempotency token and a document name is unique per account and region,
   * so the SDK's own replay of a 5xx whose request had succeeded would fail
   * `DocumentAlreadyExists` against the document the first send made. Built
   * in the shared client's region and with the credentials of the SAME
   * `AwsClients` it came from, as `SSMParameterProvider.getCreateClient` is.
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

  /**
   * Wrap a caught failure into the thrown error, keeping the caller's identity
   * out of its message (go-to-k/cdkd#2319): an AWS-authored failure is named
   * by its CLASS, AWS's text goes to debug through the masker. A taken
   * document name is restated ({@link relayedNameCollision}).
   */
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

  /** The request's `Content`, or a non-retryable refusal naming why it cannot be built. */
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

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties);
  }

  /** Every check `create()` makes on the bag before any AWS call. */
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
    // CloudFormation generates a name when the template gives none (`Name` is
    // optional); both routes use the one rule.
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
      reportCreatedResource(logicalId, resourceType, name); // go-to-k/cdkd#5511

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

  /**
   * A document CreateDocument made whose create then failed (its version
   * reached `Failed`, or the wait ran out) is deleted here, so it is not left
   * live with no state record (go-to-k/cdkd#2169). When that delete fails too,
   * the error names the survivor for the failed-CREATE journal.
   */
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

  /**
   * Poll `DescribeDocument` for `version` until it leaves `Creating` /
   * `Updating`, as CloudFormation's handler does: a document version is
   * usable only once `Active`, and `Failed` is an outcome the deploy must
   * report. A throttled or transient-5xx read keeps polling. Returns the last
   * description.
   */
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
          // StatusInformation can quote the document's content back, so it
          // goes to debug, never into the thrown message (go-to-k/cdkd#2319).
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
    // go-to-k/cdkd#8115: a drift --revert baseline omitting Name / DocumentType.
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
    // The physical id is the document NAME: a client in another region than
    // the state record would update a same-named document cdkd does not
    // manage (go-to-k/cdkd#2613). Refused before any call.
    assertRegionMatch(
      context?.expectedRegion ? await this.ssmClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    // go-to-k/cdkd#5112: on a deploy the engine names the changed keys,
    // compared template to template. The previous bag is the REDACTED state
    // record (a `{{resolve:...}}` token, `***`), so comparing it with the
    // resolved desired bag would call an unchanged secret-fed Content changed.
    // Rollback, `drift --revert` and direct calls compare the two bags.
    const changedSet = context?.changedProperties;
    const changed = (key: string): boolean =>
      changedSet !== undefined
        ? changedSet.has(key)
        : !isDeepStrictEqual(properties[key], previousProperties[key]);

    // Name and DocumentType are create-only: the diff replaces the document
    // on their change, so one reaching here is a caller's mistake.
    // A REMOVED one moves too on the template path (go-to-k/cdkd#8092): a
    // generated name is another document, and a removed DocumentType is
    // `Command`. A state-borne bag may simply not carry the key.
    // Two declared values go through `changed` (a secret-fed name is no
    // change); one absent side goes through the shared guard.
    const createOnly = SSM_DOCUMENT_IMMUTABLE_PROPERTIES.filter((spec) =>
      properties[spec.key] !== undefined && previousProperties[spec.key] !== undefined
        ? changed(spec.key)
        : immutablePropertyChange(spec, properties, previousProperties, context) !== undefined
    ).map((spec) => spec.key);
    const newVersion = isNewVersionUpdate(properties);
    const versionChanges = (newVersion ? NEW_VERSION_PROPERTIES : REPLACE_METHOD_PROPERTIES).filter(
      changed
    );
    if (createOnly.length > 0 || (!newVersion && versionChanges.length > 0)) {
      // CloudFormation replaces the document on these (its handler reports
      // them `NotUpdatable`); the diff replaces it too, so this is a guard.
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`SSM document ${logicalId}: a change to ${[...createOnly, ...(newVersion ? [] : versionChanges)].join(', ')} replaces the document` +
            (createOnly.length === 0 ? ' unless UpdateMethod is NewVersion' : '') +
            ', so it cannot be updated in place',
          RESOURCE_TYPE,
          logicalId,
          physicalId
        )
      );
    }
    if (newVersion && changed('Requires')) {
      // No Systems Manager API changes a document's requirements, and
      // CloudFormation's handler ignores the change under NewVersion.
      this.logger.warn(
        mask(
          safeMsg`SSM document ${logicalId}: Requires changed, but a document's requirements cannot be updated in place (UpdateMethod NewVersion); the live document keeps its previous Requires, as CloudFormation leaves it. Replace the document to change them.`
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
          if (value !== undefined && value !== null && value !== '') {
            input[key] = String(value) as never;
          }
        }
        const attachments = attachmentsParameter(properties['Attachments']);
        if (attachments !== undefined) input.Attachments = attachments;
        const description = await this.sendNewVersion(input, logicalId, mask);
        const version = description?.DocumentVersion;
        if (description?.Status !== 'Active') {
          // No version in the answer: wait on `$LATEST`, never the (Active) default.
          await this.waitForActive(physicalId, version ?? '$LATEST', logicalId, 'update', mask);
        }
        // The new version becomes the default, as CloudFormation's handler
        // makes it once the version is Active.
        if (version !== undefined && version !== description?.DefaultVersion) {
          await this.ssmClient.send(
            new UpdateDocumentDefaultVersionCommand({ Name: physicalId, DocumentVersion: version })
          );
        }
      }
      // No `attributes`: the type has none, and the map REPLACES the record.
      return { physicalId, wasReplaced: false };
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
   * `UpdateDocument`'s new version. A `DuplicateDocumentContent` answer means
   * `$LATEST` already holds this content and metadata: Systems Manager
   * compares the request with `$LATEST`, not the default version (measured
   * us-east-1, 2026-12-11: re-sending the latest version's content failed,
   * the default version's succeeded). When `$LATEST` is not the default, an
   * earlier attempt created it and failed before promoting it (its wait or
   * `UpdateDocumentDefaultVersion`), so that version is taken up and the
   * update goes on to wait and promote it; a re-send would otherwise fail on
   * every later deploy. When `$LATEST` is the default, nothing is left to do
   * and the refusal stands, as CloudFormation fails the same request
   * (cfn-verdict: ssm-document-new-version-removal).
   */
  private async sendNewVersion(
    input: UpdateDocumentCommandInput,
    logicalId: string,
    mask: MaskerFn
  ): Promise<DocumentDescription | undefined> {
    try {
      return (await this.ssmClient.send(new UpdateDocumentCommand(input))).DocumentDescription;
    } catch (error) {
      if (!errorNamed(error, 'DuplicateDocumentContent')) throw error;
      let latest: DocumentDescription | undefined;
      try {
        latest = (
          await this.ssmClient.send(
            new DescribeDocumentCommand({ Name: input.Name, DocumentVersion: '$LATEST' })
          )
        )?.Document;
      } catch {
        // Unreadable: the refusal itself is the outcome to report.
        throw error;
      }
      if (
        latest?.DocumentVersion === undefined ||
        latest.DocumentVersion === latest.DefaultVersion ||
        !isSentVersion(latest, input)
      ) {
        throw error;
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
   * `DeleteDocument` with `Force`, as CloudFormation's handler sends it (some
   * document types, such as `ApplicationConfigurationSchema`, need it). No
   * wait: the document reads `InvalidDocument` at once and its name is free
   * for a new document right away (measured us-east-1, 2026-12-11).
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(safeMsg`Deleting SSM document ${logicalId}: ${physicalId}`);
    const mask = maskerOrIdentity(context?.maskSecrets);
    // The physical id is the document NAME, the same in every region: a
    // client in another region than the record would delete a same-named
    // document cdkd does not manage. Refused before the call.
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
      // Only the typed not-found above means this document is gone.
      throw markNotGone(failure);
    }
  }

  /** go-to-k/cdkd#7977: whether no document is named `physicalId`. */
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(): string[] {
    // Attachments and UpdateMethod are never read back.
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

  /**
   * The document's DEFAULT version as `DescribeDocument` / `GetDocument`
   * report it, in CloudFormation's property shape. `Content` is parsed back
   * for a JSON or YAML document. `Requires` is what AWS kept (`[]` for a
   * `Command` document, whose declared requirements AWS drops); `Attachments`
   * is not readable back (AWS reports only each attachment's name and hash),
   * and `UpdateMethod` is write-only, so neither is emitted.
   */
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

  /**
   * The properties {@link readCurrentState} cannot read back: AWS reports only
   * each attachment's name and hash, never its source, and `UpdateMethod` is a
   * write-only directive for the next update.
   */
  getDriftUnknownPaths(_resourceType: string): string[] {
    return ['Attachments', 'UpdateMethod'];
  }

  /**
   * Adopt an existing document into cdkd state: the `--resource` override or
   * `Properties.Name`, verified by `DescribeDocument`. A document AWS owns
   * (`Owner: Amazon`, such as `AWS-RunShellScript`) is not adopted: a later
   * destroy would try to delete it. A name addresses only the caller's own
   * documents or AWS's, never one another account shares (that takes its ARN).
   *
   * No lookup without a name: CDK puts no `aws:cdk:path` tag on a document,
   * so nothing tells this stack's document from another's.
   */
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
