import {
  S3Client,
  PutBucketPolicyCommand,
  DeleteBucketPolicyCommand,
  GetBucketPolicyCommand,
  NoSuchBucket,
} from '@aws-sdk/client-s3';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getCurrentStackName } from '../resource-name/stack-scope.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { getLogger } from '../../utils/logger.js';
import {
  sendsNoPolicy,
  sentPolicyDocument,
  serializeResourcePolicy,
} from '../emulator-secure-transport.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  isAmbiguousOutcomeError,
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../deployment/prior-attempt-scope.js';
import { policyContentKey } from '../policy-document-content.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { isS3BucketName, ownPolicyHolder } from '../s3-bucket-policy-helpers.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';
import { settleBucketPolicyRead } from './s3-bucket-policy-own-write.js';
import { readBucketPolicyAbsence } from './s3-bucket-policy-absence.js';
import {
  IAM_UNIQUE_ID_RE,
  OAI_USER_ARN_RE,
  buildSiblingOaiCanonicalMap,
  extractStatements,
  findTemplateCanonicalUser,
  hasTemplateMatchedUniqueId,
  resolveOaiCanonicalUserId,
} from './s3-bucket-policy-oai.js';
export { clearOaiCanonicalUserIdCacheForTest } from './s3-bucket-policy-oai.js';
import { markNotGone } from '../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { logicalIdShown } from '../composite-id.js';
import {
  isPlainImportValue,
  refusalTypeShown,
  isPlainImportJson,
  importRemedyCommand,
  remedyLogicalId,
  VALUE_NOT_SHOWN,
} from '../import-helpers.js';
import { cdkdRemedy, commandHole, proseQuoted } from '../../utils/pasteable-command.js';

/** S3 may still return a bucket policy that a delete removed seconds ago. */
const POLICY_RECHECKS = 3;
const POLICY_RECHECK_DELAY_MS = 5_000;

type ExistingBucketPolicy =
  | { kind: 'absent' }
  | { kind: 'present'; policy: string }
  | { kind: 'unreadable'; error: unknown };

import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ReadCurrentStateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export class S3BucketPolicyProvider implements ResourceProvider {
  private s3Client: S3Client;
  private logger = getLogger().child('S3BucketPolicyProvider');
  protected ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;
  protected transientUniqueIdRereadDelaysMs: readonly number[] = [2000, 3000, 4000];
  sleep = (ms: number): Promise<void> => deadlineSleep(ms);
  // PutBucketPolicy replaces the whole policy, so a replay converges.
  readonly idempotentCreateTypes: ReadonlySet<string> = new Set(['AWS::S3::BucketPolicy']);

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::S3::BucketPolicy', new Set(['Bucket', 'PolicyDocument'])],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.s3Client = awsClients.s3;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { bucketName: string; policyDocument: unknown } {
    const bucketName = properties['Bucket'] as string | undefined;
    const policyDocument = properties['PolicyDocument'];

    if (!bucketName) {
      throw new ProvisioningError(
        `Bucket is required for S3 bucket policy ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    if (!policyDocument) {
      throw new ProvisioningError(
        `PolicyDocument is required for S3 bucket policy ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { bucketName, policyDocument };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating S3 bucket policy ${logicalId}`);

    const { bucketName, policyDocument } = this.refuseCreate(
      logicalId,
      resourceType,
      properties,
      context
    );

    const mask = context?.maskSecrets ?? ((t: string) => t);
    const policyDoc = serializeResourcePolicy(policyDocument, resourceType, logicalId);

    // PutBucketPolicy REPLACES the bucket's policy: without this look a create silently drops
    // another owner's statements.
    let existing: ExistingBucketPolicy;
    try {
      existing = await this.probeExistingPolicy(bucketName);
    } catch (error) {
      throw this.wrapOperationError(
        'create',
        logicalId,
        resourceType,
        bucketName,
        error,
        context?.maskSecrets
      );
    }
    await this.decideOnExistingPolicy(
      logicalId,
      resourceType,
      bucketName,
      policyDoc ??
        (typeof policyDocument === 'string' ? policyDocument : JSON.stringify(policyDocument)),
      existing,
      context?.replayingState === true,
      mask
    );
    if (policyDoc === undefined) {
      if (existing.kind === 'present') {
        try {
          await this.s3Client.send(new DeleteBucketPolicyCommand({ Bucket: bucketName }));
        } catch (error) {
          if ((error as { name?: string }).name !== 'NoSuchBucketPolicy') {
            throw this.wrapOperationError(
              'create',
              logicalId,
              resourceType,
              bucketName,
              error,
              context?.maskSecrets
            );
          }
        }
      }
      return { physicalId: bucketName, attributes: {} };
    }

    try {
      await this.s3Client.send(
        new PutBucketPolicyCommand({
          Bucket: bucketName,
          Policy: policyDoc,
        })
      );

      this.logger.debug(`Successfully created S3 bucket policy ${logicalId}`);

      return {
        physicalId: bucketName,
        attributes: {},
      };
    } catch (error) {
      // An ambiguous Put may have landed: record it so an engine retry may accept the policy it
      // finds.
      if (isAmbiguousOutcomeError(error)) getPriorAttempts(logicalId)?.notePossiblyLanded();
      throw this.wrapOperationError(
        'create',
        logicalId,
        resourceType,
        bucketName,
        error,
        context?.maskSecrets
      );
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating S3 bucket policy ${logicalId}: ${physicalId}`);
    // Keep ahead of the required-property checks, so a region mismatch is reported as such, before
    // any call.
    assertRegionMatch(
      context?.expectedRegion ? await this.s3Client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );

    const bucketName = properties['Bucket'] as string | undefined;
    const policyDocument = properties['PolicyDocument'];

    if (!bucketName) {
      throw new ProvisioningError(
        `Bucket is required for S3 bucket policy ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    if (!policyDocument) {
      throw new ProvisioningError(
        `PolicyDocument is required for S3 bucket policy ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    try {
      const policyDoc = serializeResourcePolicy(policyDocument, resourceType, logicalId);

      if (policyDoc === undefined) {
        try {
          await this.s3Client.send(new DeleteBucketPolicyCommand({ Bucket: bucketName }));
        } catch (error) {
          if ((error as { name?: string }).name !== 'NoSuchBucketPolicy') throw error;
        }
      } else {
        await this.s3Client.send(
          new PutBucketPolicyCommand({
            Bucket: bucketName,
            Policy: policyDoc,
          })
        );
      }

      this.logger.debug(`Successfully updated S3 bucket policy ${logicalId}`);

      return {
        physicalId: bucketName,
        wasReplaced: false,
        attributes: {},
      };
    } catch (error) {
      throw this.wrapOperationError(
        'update',
        logicalId,
        resourceType,
        physicalId,
        error,
        context?.maskSecrets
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
    this.logger.debug(`Deleting S3 bucket policy ${logicalId}: ${physicalId}`);

    try {
      try {
        await this.s3Client.send(
          new DeleteBucketPolicyCommand({
            Bucket: physicalId,
          })
        );
        this.logger.debug(`Successfully deleted S3 bucket policy ${logicalId}`);
      } catch (error) {
        if (error instanceof NoSuchBucket) {
          const clientRegion = await this.s3Client.config.region();
          assertRegionMatch(
            clientRegion,
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(`Bucket ${physicalId} does not exist, skipping policy deletion`);
          return;
        }
        if (
          error instanceof Error &&
          (error.name === 'NoSuchBucketPolicy' || error.message.includes('does not have'))
        ) {
          const clientRegion = await this.s3Client.config.region();
          assertRegionMatch(
            clientRegion,
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(`Bucket policy for ${physicalId} does not exist, skipping`);
          return;
        }
        throw error;
      }
    } catch (error) {
      throw this.wrapOperationError(
        'delete',
        logicalId,
        resourceType,
        physicalId,
        error,
        context?.maskSecrets
      );
    }
  }

  /**
   * AccessDenied is `unreadable`, never `absent`: a role may hold s3:PutBucketPolicy without
   * s3:GetBucketPolicy.
   */
  private async probeExistingPolicy(bucketName: string): Promise<ExistingBucketPolicy> {
    try {
      const resp = await this.s3Client.send(new GetBucketPolicyCommand({ Bucket: bucketName }));
      return resp.Policy ? { kind: 'present', policy: resp.Policy } : { kind: 'absent' };
    } catch (error) {
      const name =
        error !== null && typeof error === 'object'
          ? (error as { name?: unknown }).name
          : undefined;
      if (name === 'NoSuchBucketPolicy' || name === 'NoSuchBucket') return { kind: 'absent' };
      if (name === 'AccessDenied') return { kind: 'unreadable', error };
      throw error;
    }
  }

  private async decideOnExistingPolicy(
    logicalId: string,
    resourceType: string,
    bucketName: string,
    policyDoc: string,
    existing: ExistingBucketPolicy,
    replayingState: boolean,
    mask: (text: string) => string
  ): Promise<void> {
    if (existing.kind === 'absent') return;
    const bucketShown = mask(bucketName);
    if (existing.kind === 'unreadable') {
      const failure = describeAwsFailure(existing.error);
      this.logger.debug(
        safeMsg`S3 bucket policy ${logicalId}: GetBucketPolicy on ${bucketShown} failed: ${mask(failure.detail)}`
      );
      this.logger.warn(
        safeMsg`S3 bucket policy ${logicalId}: could not read the policy bucket ${bucketShown} already holds (${mask(failure.summary)}), so cdkd cannot tell whether this create replaces a policy it does not own; creating it anyway. Grant s3:GetBucketPolicy to the deploying principal to enable this check.`
      );
      return;
    }
    if (replayingState) {
      this.logger.warn(
        safeMsg`S3 bucket policy ${logicalId}: the rollback replay restores the recorded policy on bucket ${bucketShown}, replacing the policy attached there since.`
      );
      return;
    }
    const lookup = getPriorAttempts(logicalId);
    const ownAttemptMayHaveLanded = lookup?.possiblyLanded() === true;
    const refuse = (text: string): never => {
      const refusal = markNonRetryable(
        new ProvisioningError(
          mask(
            `Failed to create S3 bucket policy ${logicalId}: The bucket policy already exists on ` +
              `bucket ${bucketShown}. ${text}` +
              (ownAttemptMayHaveLanded
                ? ' An earlier attempt of this create got no definite answer from AWS, but the ' +
                  'policy the bucket holds differs from the one it sent.'
                : '')
          ),
          resourceType,
          logicalId,
          bucketName
        )
      );
      // Mark refused-before-applying only if no earlier Put may have landed, else the journal
      // loses its evidence.
      throw ownAttemptMayHaveLanded ? refusal : markRefusedBeforeApplying(refusal);
    };

    const holderId = ownPolicyHolder(logicalId, bucketName);
    const holder = holderId === undefined ? undefined : logicalIdShown(holderId);
    if (holder !== undefined) {
      refuse(
        `This stack's ${holder} already holds the policy on that bucket: a BucketPolicy ` +
          `construct moved or renamed gets a new logical id, which is created before the old ` +
          `one is deleted. Nothing was sent. ` +
          (getCurrentStackName()?.includes('~') === true
            ? 'Deploy'
            : `Move the record with ${proseQuoted(cdkdRemedy('cdkd refactor'))}, or deploy`) +
          ` the removal of ${holder} first. Do not delete or import the existing policy: the ` +
          `removal of ${holder} would then delete it, leaving the bucket with no policy.`
      );
    }

    let livePolicy = existing.policy;
    for (let recheck = 0; ; recheck++) {
      if (
        await this.isOwnLeftover(
          logicalId,
          bucketName,
          policyDoc,
          livePolicy,
          ownAttemptMayHaveLanded,
          lookup,
          bucketShown,
          mask
        )
      ) {
        return;
      }
      if (recheck >= POLICY_RECHECKS) break;
      await this.sleep(POLICY_RECHECK_DELAY_MS);
      let again: ExistingBucketPolicy;
      try {
        again = await this.probeExistingPolicy(bucketName);
      } catch (error) {
        this.logger.debug(
          safeMsg`S3 bucket policy ${logicalId}: re-reading the policy on ${bucketShown} failed: ${mask(describeAwsFailure(error).detail)}`
        );
        break;
      }
      if (again.kind === 'absent') return;
      if (again.kind === 'unreadable') break;
      livePolicy = again.policy;
    }

    const bucketArg =
      bucketShown === bucketName && isS3BucketName(bucketName) ? bucketName : '<bucketName>';
    const stackName = getCurrentStackName();
    const importArm =
      stackName !== undefined && stackName.includes('~')
        ? ''
        : `, or merge its statements into this resource's PolicyDocument and adopt it into the ` +
          `stack with ${proseQuoted(importRemedyCommand(stackName, `${remedyLogicalId(logicalId)}=${bucketArg}`))}`;
    refuse(
      `cdkd does not overwrite it: PutBucketPolicy replaces the whole policy, so the ` +
        `statements its owner attached (a log-delivery service's grant, for example) would be ` +
        `dropped, and CloudFormation refuses this create the same way. Nothing was sent. Either ` +
        `remove the existing policy if nothing relies on it ('aws s3api delete-bucket-policy ` +
        `--bucket ${bucketArg}')${importArm}, then re-deploy.`
    );
  }

  private async isOwnLeftover(
    logicalId: string,
    bucketName: string,
    policyDoc: string,
    livePolicy: string,
    ownAttemptMayHaveLanded: boolean,
    lookup: ReturnType<typeof getPriorAttempts>,
    bucketShown: string,
    mask: (text: string) => string
  ): Promise<boolean> {
    const partition = await this.bucketPartition();
    if (
      ownAttemptMayHaveLanded &&
      (await this.livePolicyKey(livePolicy, policyDoc, true, partition)) ===
        policyContentKey(policyDoc, partition)
    ) {
      this.logger.debug(
        safeMsg`S3 bucket policy ${logicalId}: an earlier attempt of this create attached the policy; re-sending it`
      );
      return true;
    }
    if (lookup === undefined) return false;
    let attempts: ReadonlyArray<Record<string, unknown>>;
    try {
      attempts = await lookup.attempts();
    } catch (error) {
      this.logger.debug(
        safeMsg`S3 bucket policy ${logicalId}: rollback journal read failed: ${mask(describeAwsFailure(error).detail)}`
      );
      return false;
    }
    for (const bag of attempts) {
      const attempted = sentPolicyDocument(bag['PolicyDocument']);
      if (bag['Bucket'] !== bucketName || attempted == null) continue;
      // An earlier deploy's bare id is a deleted IAM user's, not the OAI's transient form: compare
      // as is.
      if (
        (await this.livePolicyKey(livePolicy, attempted, false, partition)) ===
        policyContentKey(attempted, partition)
      ) {
        this.logger.info(
          safeMsg`S3 bucket policy ${logicalId}: the policy on bucket ${bucketShown} is the one this stack's rollback journal shows an earlier deploy of it attempted; replacing it`
        );
        return true;
      }
    }
    return false;
  }

  private async livePolicyKey(
    livePolicy: string,
    reference: unknown,
    afterOwnWrite: boolean,
    partition: string
  ): Promise<string> {
    let live: unknown;
    let ref: unknown = reference;
    try {
      live = JSON.parse(livePolicy) as unknown;
      if (typeof ref === 'string') ref = JSON.parse(ref) as unknown;
    } catch {
      return policyContentKey(livePolicy, partition);
    }
    const siblings: NonNullable<ReadCurrentStateContext['siblings']> = {};
    for (const [id, record] of getStackRecords()?.live() ?? []) {
      siblings[id] = {
        resourceType: record.resourceType,
        physicalId: record.physicalId,
        properties: {},
        ...(record.attributes !== undefined && { attributes: record.attributes }),
      };
    }
    await this.normalizeOaiPrincipals(live, { PolicyDocument: ref }, { siblings }, afterOwnWrite);
    return policyContentKey(live, partition);
  }

  private async bucketPartition(): Promise<string> {
    return derivePartitionAndUrlSuffix(await this.s3Client.config.region()).partition;
  }

  /**
   * AWS error text names the caller's ARN and thrown messages are persisted: throw only the class,
   * log text to debug.
   */
  private wrapOperationError(
    operation: 'create' | 'update' | 'delete',
    logicalId: string,
    resourceType: string,
    physicalId: string,
    error: unknown,
    maskSecrets: ((text: string) => string) | undefined
  ): ProvisioningError {
    const mask = maskSecrets ?? ((t: string) => t);
    const cause = error instanceof Error ? error : undefined;
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `Failed to ${operation} S3 bucket policy ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    const stamped = cause !== undefined ? markRedactedCause(wrapped) : wrapped;
    return operation === 'delete' && cause !== undefined && cause.name.includes('NotFound')
      ? markNotGone(stamped)
      : stamped;
  }

  readResourceAbsence(physicalId: string, resourceType: string): Promise<boolean | undefined> {
    return readBucketPolicyAbsence(this.s3Client, physicalId, resourceType);
  }

  getDriftReadbackKeys = (): readonly string[] => ['PolicyDocument'];

  async readCurrentState(
    physicalId: string,
    logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const read = () => this.readPolicyOnce(physicalId, properties, context);
    const delaysMs = this.ownWriteRereadDelaysMs;
    const partition = context?.afterOwnWrite === true ? await this.bucketPartition() : undefined;
    const options = { logicalId, properties, context, delaysMs, partition, logger: this.logger };
    let first = await read();
    if (context?.afterOwnWrite !== true) {
      first = await this.outwaitTransientUniqueId(first, read, properties);
    }
    return settleBucketPolicyRead(first, read, options);
  }

  /**
   * Within seconds of PutBucketPolicy an OAI grant can read as a bare unique id; a deleted IAM
   * user's id stays bare.
   */
  private async outwaitTransientUniqueId(
    first: Record<string, unknown> | ResourceNotFound | undefined,
    read: () => Promise<Record<string, unknown> | ResourceNotFound | undefined>,
    properties: Record<string, unknown> | undefined
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let answer = first;
    for (const delayMs of this.transientUniqueIdRereadDelaysMs) {
      if (
        typeof answer !== 'object' ||
        !hasTemplateMatchedUniqueId(answer['PolicyDocument'], properties)
      ) {
        return answer;
      }
      await this.sleep(delayMs);
      let next: Record<string, unknown> | ResourceNotFound | undefined;
      try {
        next = await read();
      } catch {
        return answer;
      }
      if (next === undefined) return answer;
      answer = next;
    }
    return answer;
  }

  private async readPolicyOnce(
    physicalId: string,
    properties: Record<string, unknown> | undefined,
    context: ReadCurrentStateContext | undefined
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let policyJson: string | undefined;
    try {
      const resp = await this.s3Client.send(new GetBucketPolicyCommand({ Bucket: physicalId }));
      policyJson = resp.Policy;
    } catch (err) {
      if (err instanceof NoSuchBucket) return RESOURCE_NOT_FOUND;
      const e = err as { name?: string };
      if (e.name === 'NoSuchBucketPolicy') {
        if (properties !== undefined && sendsNoPolicy(properties['PolicyDocument'])) {
          return { ...properties };
        }
        return RESOURCE_NOT_FOUND;
      }
      throw err;
    }
    if (!policyJson) return undefined;

    const result: Record<string, unknown> = { Bucket: physicalId };
    let policyDoc: unknown;
    try {
      policyDoc = JSON.parse(policyJson) as unknown;
    } catch {
      result['PolicyDocument'] = policyJson;
      return result;
    }

    await this.normalizeOaiPrincipals(
      policyDoc,
      properties,
      context,
      context?.afterOwnWrite === true
    );
    result['PolicyDocument'] = policyDoc;
    return result;
  }

  /**
   * S3 renders a deleted IAM user's grant as a bare id too: map bare ids to the template OAI only
   * after cdkd's own write.
   */
  private async normalizeOaiPrincipals(
    policyDoc: unknown,
    templateProps: Record<string, unknown> | undefined,
    context: ReadCurrentStateContext | undefined,
    afterOwnWrite: boolean
  ): Promise<void> {
    const stmts = extractStatements(policyDoc);
    if (stmts.length === 0) return;
    const templateStmts = extractStatements(templateProps?.['PolicyDocument']);
    const siblingCanonicalById = buildSiblingOaiCanonicalMap(context);

    for (const stmt of stmts) {
      const principal = stmt['Principal'];
      if (!principal || typeof principal !== 'object' || Array.isArray(principal)) continue;
      const awsPrincipal = (principal as Record<string, unknown>)['AWS'];
      if (typeof awsPrincipal !== 'string') continue;

      const arnMatch = OAI_USER_ARN_RE.exec(awsPrincipal);
      if (arnMatch) {
        const oaiId = arnMatch[1]!;
        const canonical =
          siblingCanonicalById.get(oaiId) ??
          (await resolveOaiCanonicalUserId(oaiId, (message) => this.logger.debug(message)));
        if (canonical) stmt['Principal'] = { CanonicalUser: canonical };
        continue;
      }

      if (afterOwnWrite && IAM_UNIQUE_ID_RE.test(awsPrincipal)) {
        const tmplCanonical = findTemplateCanonicalUser(stmt, templateStmts);
        if (tmplCanonical) stmt['Principal'] = { CanonicalUser: tmplCanonical };
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId && isS3BucketName(input.knownPhysicalId)) {
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }

    const bucket = input.properties['Bucket'];
    if (typeof bucket === 'string' && isS3BucketName(bucket)) {
      return { physicalId: bucket, attributes: {} };
    }

    // Logical id and values are shown only when plain: the line carries a pasteable command (shell
    // injection).
    const knownNote = input.knownPhysicalId
      ? ` Got knownPhysicalId=${isPlainImportValue(input.knownPhysicalId) ? `'${input.knownPhysicalId}'` : VALUE_NOT_SHOWN} (not a valid S3 bucket name; CloudFormation returns the policy resource NAME for AWS::S3::BucketPolicy, which is not the operational identifier).`
      : '';
    const bucketNote =
      bucket !== undefined
        ? ` Properties.Bucket${isPlainImportJson(bucket) ? `=${JSON.stringify(bucket)}` : ` ${VALUE_NOT_SHOWN}`} did not resolve to a literal bucket name (intrinsic-valued entries like {Ref: '<Bucket>'} are not resolved at import time).`
        : ' Properties.Bucket is missing.';
    throw new Error(
      `Cannot determine bucket name for ${refusalTypeShown(input.resourceType)} ${logicalIdShown(input.logicalId)}.${knownNote}${bucketNote} ` +
        `Re-run with --resource ${remedyLogicalId(input.logicalId)}=${commandHole('bucketName')} ` +
        `(e.g. my-bucket-12345) to point cdkd at the bucket this policy is attached to.`
    );
  }
}
