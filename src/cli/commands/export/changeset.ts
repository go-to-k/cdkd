import { randomUUID } from 'node:crypto';
import { displayAwsMessage, safeMsg } from '../../../utils/display-safe.js';
import {
  CreateChangeSetCommand,
  DescribeChangeSetCommand,
  DescribeStackEventsCommand,
  ExecuteChangeSetCommand,
  DeleteChangeSetCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  GetTemplateCommand,
  UpdateStackCommand,
  waitUntilChangeSetCreateComplete,
  waitUntilStackImportComplete,
  waitUntilStackUpdateComplete,
  waitUntilStackDeleteComplete,
  type ResourceToImport,
  type Parameter,
  type Tag,
} from '@aws-sdk/client-cloudformation';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import {
  CFN_TEMPLATE_BODY_LIMIT,
  CFN_TEMPLATE_URL_LIMIT,
  findLargeInlineResources,
  uploadCfnTemplate,
  type CfnUploadS3ClientOpts,
} from '../../upload-cfn-template.js';
import { stringifyCfnTemplate, type TemplateFormat } from '../../yaml-cfn.js';
import { quotedOrNotShown, rowIdent, safeDetail, secretImportIdentifierValues } from './render.js';
import { maskSecretSegmentsDeep } from '../../../provisioning/secret-physical-id.js';
import { type ImportPlanEntry } from './plan-types.js';

export interface ChangeSetUploadOpts {
  stateBucket: string;
  s3ClientOpts?: CfnUploadS3ClientOpts;
}

/** On `kind: 'url'` the caller must run `cleanup` in a `finally` to delete the transient S3 object. */
export async function selectChangeSetTemplateSource(
  template: Record<string, unknown>,
  templateBody: string,
  uploadOpts: ChangeSetUploadOpts | undefined,
  stackName: string,
  phaseLabel: string,
  templateFormat: TemplateFormat = 'json'
): Promise<
  | { kind: 'inline'; templateBody: string; cleanup: () => Promise<void> }
  | { kind: 'url'; templateUrl: string; cleanup: () => Promise<void> }
> {
  const logger = getLogger();
  if (templateBody.length <= CFN_TEMPLATE_BODY_LIMIT) {
    return { kind: 'inline', templateBody, cleanup: async () => undefined };
  }
  if (templateBody.length > CFN_TEMPLATE_URL_LIMIT) {
    const offenders = findLargeInlineResources(template);
    let detail = '';
    if (offenders.length > 0) {
      const lines = offenders
        .slice(0, 10)
        .map(
          (o) =>
            `  - ${rowIdent(o.logicalId)} (${rowIdent(o.resourceType)}): ` +
            `~${o.approxBytes} bytes`
        );
      detail = `\nLargest inline payloads (move these to lambda.Code.fromAsset or split into nested stacks):\n${lines.join('\n')}`;
      if (offenders.length > 10) {
        detail += `\n  (and ${offenders.length - 10} more above the 4096-byte threshold)`;
      }
    }
    throw new Error(
      `${phaseLabel} template is ${templateBody.length} bytes, over the ` +
        `${CFN_TEMPLATE_URL_LIMIT}-byte CloudFormation TemplateURL limit. Templates that ` +
        `large cannot be submitted to CloudFormation — shrink inline payloads (e.g. ` +
        `inline Lambda Code.ZipFile larger than ~4 KB → switch to lambda.Code.fromAsset) ` +
        `or split the stack into nested AWS::CloudFormation::Stack resources.${detail}`
    );
  }
  if (!uploadOpts) {
    throw new Error(
      `${phaseLabel} template is ${templateBody.length} bytes, over the inline ` +
        `${CFN_TEMPLATE_BODY_LIMIT}-byte TemplateBody limit, but no upload bucket was ` +
        `provided to selectChangeSetTemplateSource — pass uploadOpts to enable the ` +
        `TemplateURL upload path.`
    );
  }
  logger.info(
    `  Template is ${templateBody.length} bytes (over ${CFN_TEMPLATE_BODY_LIMIT} inline limit) — ` +
      `uploading to state bucket ${quotedOrNotShown(uploadOpts.stateBucket)}.`
  );
  const uploaded = await uploadCfnTemplate({
    bucket: uploadOpts.stateBucket,
    body: templateBody,
    stackName,
    format: templateFormat,
    ...(uploadOpts.s3ClientOpts && { s3ClientOpts: uploadOpts.s3ClientOpts }),
  });
  return { kind: 'url', templateUrl: uploaded.url, cleanup: uploaded.cleanup };
}

export async function runTemplateUploadCleanup(
  cleanup: () => Promise<void>,
  bucket: string
): Promise<void> {
  const logger = getLogger();
  try {
    await cleanup();
  } catch (cleanupErr) {
    const msg = describeAwsFailure(cleanupErr).detail;
    logger.warn(
      `Failed to delete temporary template upload from ${quotedOrNotShown(bucket)}. ` +
        `Clean up manually under prefix 'cdkd-migrate-tmp/'. Cause: ${safeDetail(msg)}`
    );
  }
}

export async function executeImportChangeSet(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  template: Record<string, unknown>,
  plan: ImportPlanEntry[],
  parameters: Parameter[],
  templateFormat: TemplateFormat = 'json',
  uploadOpts?: ChangeSetUploadOpts,
  interrupt?: ImportChangeSetInterrupt
): Promise<void> {
  const resourcesToImport: ResourceToImport[] = plan.map((entry) => ({
    ResourceType: entry.resourceType,
    LogicalResourceId: entry.logicalId,
    ResourceIdentifier: entry.resourceIdentifier,
  }));
  await submitImportChangeSet(
    cfnClient,
    stackName,
    template,
    resourcesToImport,
    parameters,
    templateFormat,
    uploadOpts,
    interrupt
  );
}

export interface ImportChangeSetInterrupt {
  interrupted: () => boolean;
  executing?: () => void;
}

export class ImportChangeSetInterruptedError extends Error {
  readonly retire: RetiredImportChangeSet;
  constructor(retire: RetiredImportChangeSet) {
    super('Interrupted before the IMPORT change set was executed');
    this.retire = retire;
    this.name = 'ImportChangeSetInterruptedError';
    Object.setPrototypeOf(this, ImportChangeSetInterruptedError.prototype);
  }
}

export type RetiredImportChangeSet =
  | { outcome: 'not-created' }
  | { outcome: 'deleted' }
  | { outcome: 'change-set-left'; detail: string }
  | { outcome: 'stack-left'; detail: string };

/**
 * Also deletes the REVIEW_IN_PROGRESS stack, which outlives its change set and blocks a re-run.
 * Never throws.
 */
async function retireImportChangeSet(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  changeSetName: string
): Promise<RetiredImportChangeSet> {
  const detail = (err: unknown): string => displayAwsMessage(describeAwsFailure(err).detail);
  try {
    await cfnClient.send(
      new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
    );
  } catch (err) {
    return { outcome: 'change-set-left', detail: detail(err) };
  }
  try {
    const desc = await cfnClient.send(new DescribeStacksCommand({ StackName: stackName }));
    if (desc?.Stacks?.[0]?.StackStatus === 'REVIEW_IN_PROGRESS') {
      await cfnClient.send(new DeleteStackCommand({ StackName: stackName }));
      await waitUntilStackDeleteComplete(
        { client: cfnClient, maxWaitTime: 60, minDelay: 2, maxDelay: 5 },
        { StackName: stackName }
      ).catch(() => undefined);
    }
  } catch (err) {
    return { outcome: 'stack-left', detail: detail(err) };
  }
  return { outcome: 'deleted' };
}

export async function submitImportChangeSet(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  template: Record<string, unknown>,
  resourcesToImport: ResourceToImport[],
  parameters: Parameter[],
  templateFormat: TemplateFormat = 'json',
  uploadOpts?: ChangeSetUploadOpts,
  interrupt?: ImportChangeSetInterrupt
): Promise<void> {
  const logger = getLogger();
  const changeSetName = `cdkd-migrate-${Date.now()}`;
  const templateBody = stringifyCfnTemplate(template, templateFormat);
  // CFn failure text can quote submitted identifiers, some of them credentials: mask every reason.
  const secrets = secretImportIdentifierValues(
    resourcesToImport.map((r) => ({
      resourceType: r.ResourceType,
      resourceIdentifier: r.ResourceIdentifier,
    }))
  );

  logger.info(
    `Creating IMPORT changeset '${changeSetName}' for stack ${quotedOrNotShown(stackName)} ` +
      `(${resourcesToImport.length} resource(s), ${templateBody.length} bytes)...`
  );

  const source = await selectChangeSetTemplateSource(
    template,
    templateBody,
    uploadOpts,
    stackName,
    'Filtered phase-1 IMPORT',
    templateFormat
  );
  try {
    if (interrupt?.interrupted()) {
      throw new ImportChangeSetInterruptedError({ outcome: 'not-created' });
    }
    try {
      await cfnClient.send(
        new CreateChangeSetCommand({
          StackName: stackName,
          ChangeSetName: changeSetName,
          ChangeSetType: 'IMPORT',
          ...(source.kind === 'inline'
            ? { TemplateBody: source.templateBody }
            : { TemplateURL: source.templateUrl }),
          ResourcesToImport: resourcesToImport,
          ...(parameters.length > 0 && { Parameters: parameters }),
          Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
        })
      );
    } catch (err) {
      const msg = describeAwsFailure(err).detail;
      throw new Error(
        `Failed to create IMPORT changeset: ${displayAwsMessage(maskSecretSegmentsDeep(msg, secrets))}`
      );
    }

    try {
      await waitUntilChangeSetCreateComplete(
        { client: cfnClient, maxWaitTime: 600, minDelay: 2, maxDelay: 5 },
        { StackName: stackName, ChangeSetName: changeSetName }
      );
    } catch (err) {
      try {
        const desc = await cfnClient.send(
          new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
        );
        const reason = desc.StatusReason ?? 'unknown';
        await retireImportChangeSet(cfnClient, stackName, changeSetName);
        throw new Error(
          `IMPORT changeset FAILED: ${displayAwsMessage(maskSecretSegmentsDeep(reason, secrets))}`
        );
      } catch (innerErr) {
        if (innerErr instanceof Error && innerErr.message.startsWith('IMPORT changeset FAILED')) {
          throw innerErr;
        }
        throw withSecretsMasked(err, secrets);
      }
    }

    if (interrupt?.interrupted()) {
      throw new ImportChangeSetInterruptedError(
        await retireImportChangeSet(cfnClient, stackName, changeSetName)
      );
    }

    logger.info(`Executing IMPORT changeset...`);
    interrupt?.executing?.();
    try {
      await cfnClient.send(
        new ExecuteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
      );
      await waitUntilStackImportComplete(
        { client: cfnClient, maxWaitTime: 3600, minDelay: 5, maxDelay: 10 },
        { StackName: stackName }
      );
    } catch (err) {
      const failureSummary = await collectImportFailureSummary(cfnClient, stackName, secrets).catch(
        () => ''
      );
      await cfnClient
        .send(new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName }))
        .catch(() => {});
      if (failureSummary) {
        throw new Error(`IMPORT changeset failed:\n${failureSummary}`, {
          cause: withSecretsMasked(err, secrets),
        });
      }
      throw withSecretsMasked(err, secrets);
    }
  } finally {
    await runTemplateUploadCleanup(source.cleanup, uploadOpts?.stateBucket ?? '');
  }
}

/**
 * SDK waiter errors carry the polled response, which can quote secrets; printing an Error prints
 * its own properties too.
 */
function withSecretsMasked(err: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0 || !(err instanceof Error)) return err;
  const message = maskSecretSegmentsDeep(err.message, secrets);
  const stack =
    typeof err.stack === 'string' ? maskSecretSegmentsDeep(err.stack, secrets) : undefined;
  let sealed = false;
  const fields = err as unknown as Record<string, unknown>;
  for (const key of ['message', 'stack', ...Object.keys(fields)]) {
    if (!Object.hasOwn(fields, key)) continue;
    try {
      fields[key] =
        key === 'message'
          ? message
          : key === 'stack'
            ? stack
            : maskSecretSegmentsDeep(fields[key], secrets);
    } catch {
      try {
        delete fields[key];
      } catch {
        sealed = true;
      }
    }
  }
  // A prototype getter's `message` / `stack` is not rewritten above; rethrow `err` only if it now
  // reads masked.
  if (err.message !== message || (stack !== undefined && err.stack !== stack)) sealed = true;
  if (!sealed) return err;
  const fresh = new Error(message);
  fresh.name = maskSecretSegmentsDeep(String(err.name), secrets);
  if (stack !== undefined) fresh.stack = stack;
  return fresh;
}

async function collectImportFailureSummary(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  secrets: readonly string[]
): Promise<string> {
  const resp = await cfnClient.send(new DescribeStackEventsCommand({ StackName: stackName }));
  const events = resp.StackEvents ?? [];
  const failures: { logicalId: string; type: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (!e.ResourceStatus || !e.ResourceStatus.endsWith('FAILED')) continue;
    if (!e.LogicalResourceId) continue;
    if (seen.has(e.LogicalResourceId)) continue;
    seen.add(e.LogicalResourceId);
    failures.push({
      logicalId: e.LogicalResourceId,
      type: e.ResourceType ?? '<unknown>',
      reason: e.ResourceStatusReason ?? '<no reason reported>',
    });
    if (failures.length >= 5) break;
  }
  if (failures.length === 0) return '';
  return failures
    .map(
      (f) =>
        `  - ${rowIdent(f.logicalId)} (${rowIdent(f.type)}): ${displayAwsMessage(maskSecretSegmentsDeep(f.reason, secrets))}`
    )
    .join('\n');
}

/**
 * Nesting rejects IMPORT_COMPLETE stacks; this update flips it. Tag must be unique; re-send
 * Parameters and stack tags (the update replaces tags).
 */
export async function flipStackToUpdateComplete(
  cfnClient: AwsClients['cloudFormation'],
  cfnStackName: string,
  parameters: Parameter[],
  stackTags: Readonly<Record<string, string>> = {}
): Promise<void> {
  await updateStackTagsOnly(cfnClient, cfnStackName, parameters, [
    ...cfnTagList(stackTags),
    {
      Key: 'cdkd:nested-export-flip',
      Value: `${new Date().toISOString()}-${randomUUID().slice(0, 8)}`,
    },
  ]);
}

export function cfnTagList(tags: Readonly<Record<string, string>>): Tag[] {
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}

/** REPLACES the stack's tag set. UsePreviousTemplate needs every Parameter re-supplied. */
async function updateStackTagsOnly(
  cfnClient: AwsClients['cloudFormation'],
  cfnStackName: string,
  parameters: Parameter[],
  tags: Tag[]
): Promise<void> {
  await cfnClient.send(
    new UpdateStackCommand({
      StackName: cfnStackName,
      UsePreviousTemplate: true,
      ...(parameters.length > 0 && { Parameters: parameters }),
      Tags: tags,
      // Capabilities are not inherited from the previous template.
      Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
    })
  );
  await waitUntilStackUpdateComplete(
    { client: cfnClient, maxWaitTime: 1800, minDelay: 5, maxDelay: 10 },
    { StackName: cfnStackName }
  );
}

/** Separate step: a stack-creating IMPORT change set refuses stack tags. Never throws. */
export async function applyExportedStackTags(
  cfnClient: AwsClients['cloudFormation'],
  cfnStackName: string,
  parameters: Parameter[],
  stackTags: Readonly<Record<string, string>> | undefined
): Promise<void> {
  if (stackTags === undefined || Object.keys(stackTags).length === 0) return;
  const logger = getLogger();
  logger.info(
    safeMsg`Setting the stack tags of CloudFormation stack ${quotedOrNotShown(cfnStackName)}...`
  );
  try {
    await updateStackTagsOnly(cfnClient, cfnStackName, parameters, cfnTagList(stackTags));
  } catch (err) {
    logger.warn(
      safeMsg`The stack tags of CloudFormation stack ${quotedOrNotShown(cfnStackName)} were not set: ` +
        safeMsg`${displayAwsMessage(describeAwsFailure(err).detail)}. The export itself completed; ` +
        `the next 'cdk deploy' of the stack sets them.`
    );
  }
}

/**
 * Read CFn's stored template, not cdk.out: the parent's nested-stack IMPORT must match what AWS
 * has.
 */
export async function fetchCfnStackTemplate(
  cfnClient: AwsClients['cloudFormation'],
  cfnStackName: string
): Promise<string> {
  const resp = await cfnClient.send(
    new GetTemplateCommand({ StackName: cfnStackName, TemplateStage: 'Processed' })
  );
  if (!resp.TemplateBody) {
    throw new Error(
      `CFn GetTemplate returned no body for stack ${quotedOrNotShown(cfnStackName)}. ` +
        `The just-IMPORTed child stack may be in an unexpected state; ` +
        `check the CloudFormation console.`
    );
  }
  return resp.TemplateBody;
}

const NO_CHANGES_REASON = /didn't contain changes|No updates are to be performed/;

export class Phase2InterruptedError extends Error {
  constructor() {
    super('Interrupted before the phase-2 UPDATE was executed');
    this.name = 'Phase2InterruptedError';
    Object.setPrototypeOf(this, Phase2InterruptedError.prototype);
  }
}

export function isPhase2InterruptError(err: unknown): boolean {
  return (
    err instanceof Phase2InterruptedError || (err instanceof Error && err.name === 'AbortError')
  );
}

/** A 4xx after an SDK retry is not a refusal: an earlier attempt may have executed the change set. */
function isRefusedRequest(err: unknown): boolean {
  const meta = (err as { $metadata?: { httpStatusCode?: unknown; attempts?: unknown } } | null)
    ?.$metadata;
  const status = meta?.httpStatusCode;
  return typeof status === 'number' && status >= 400 && status < 500 && meta?.attempts === 1;
}

/**
 * The delete is the proof it never ran (CFn refuses once executing); an AVAILABLE read is only a
 * snapshot.
 */
async function retireUnexecutedChangeSet(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  changeSetName: string
): Promise<boolean> {
  try {
    const desc = await cfnClient.send(
      new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
    );
    if (desc.ExecutionStatus !== 'AVAILABLE') return false;
    await cfnClient.send(
      new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
    );
    return true;
  } catch {
    return false;
  }
}

export async function executeUpdateChangeSet(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  template: Record<string, unknown>,
  parameters: Parameter[],
  templateFormat: TemplateFormat = 'json',
  uploadOpts?: ChangeSetUploadOpts,
  /**
   * `phase2Sent` is true from just before ExecuteChangeSet; false again only if CFn refuses the
   * request outright.
   */
  phase2Opts: { abortSignal?: AbortSignal; progress?: { phase2Sent: boolean } } = {}
): Promise<void> {
  const logger = getLogger();
  const { abortSignal } = phase2Opts;
  const stopIfInterrupted = (): void => {
    if (abortSignal?.aborted) throw new Phase2InterruptedError();
  };
  stopIfInterrupted();
  const changeSetName = `cdkd-phase2-${Date.now()}`;
  const templateBody = stringifyCfnTemplate(template, templateFormat);

  logger.info(
    `Creating UPDATE changeset '${changeSetName}' for phase 2 ` +
      `(${templateBody.length} bytes)...`
  );

  const source = await selectChangeSetTemplateSource(
    template,
    templateBody,
    uploadOpts,
    stackName,
    'Phase-2 UPDATE',
    templateFormat
  );

  try {
    try {
      await cfnClient.send(
        new CreateChangeSetCommand({
          StackName: stackName,
          ChangeSetName: changeSetName,
          ChangeSetType: 'UPDATE',
          ...(source.kind === 'inline'
            ? { TemplateBody: source.templateBody }
            : { TemplateURL: source.templateUrl }),
          ...(parameters.length > 0 && { Parameters: parameters }),
          Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
        })
      );
    } catch (err) {
      const msg = describeAwsFailure(err).detail;
      throw new Error(`Failed to create UPDATE changeset: ${displayAwsMessage(msg)}`);
    }

    try {
      await waitUntilChangeSetCreateComplete(
        { client: cfnClient, maxWaitTime: 600, minDelay: 2, maxDelay: 5 },
        { StackName: stackName, ChangeSetName: changeSetName }
      );
    } catch (err) {
      try {
        const desc = await cfnClient.send(
          new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
        );
        const reason = desc.StatusReason ?? 'unknown';
        await cfnClient
          .send(new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName }))
          .catch(() => {});
        if (NO_CHANGES_REASON.test(reason)) {
          logger.info('The stack already matches the template; nothing to update.');
          return;
        }
        throw new Error(`UPDATE changeset FAILED: ${displayAwsMessage(reason)}`);
      } catch (innerErr) {
        if (innerErr instanceof Error && innerErr.message.startsWith('UPDATE changeset FAILED')) {
          throw innerErr;
        }
        throw err;
      }
    }

    logger.info(`Executing UPDATE changeset...`);
    try {
      stopIfInterrupted();
      if (phase2Opts.progress) phase2Opts.progress.phase2Sent = true;
      try {
        await cfnClient.send(
          new ExecuteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName })
        );
      } catch (err) {
        if (
          phase2Opts.progress &&
          (isRefusedRequest(err) ||
            (await retireUnexecutedChangeSet(cfnClient, stackName, changeSetName)))
        ) {
          phase2Opts.progress.phase2Sent = false;
        }
        throw err;
      }
      await waitUntilStackUpdateComplete(
        {
          client: cfnClient,
          maxWaitTime: 3600,
          minDelay: 5,
          maxDelay: 10,
          ...(abortSignal && { abortSignal }),
        },
        { StackName: stackName }
      );
    } catch (err) {
      await cfnClient
        .send(new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: changeSetName }))
        .catch(() => {});
      throw err;
    }
  } finally {
    await runTemplateUploadCleanup(source.cleanup, uploadOpts?.stateBucket ?? '');
  }
}
